import { isDeepStrictEqual, promisify } from 'node:util'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { readCandidate, assertDescendsFromBase, testCommandDigest } from '../review.js'
import { nextWithSignal } from '../supervisor.js'
import { noticeMessage } from '../reminders.js'
import { redactSensitiveText } from '../redact.js'
import { summarizeDelivery } from '../execution.js'
import { parseWorkReference } from '../github-issue.js'

function resultAssignments({ executionStore, reviewStore, adjudicationStore, intakeStore }) {
  const jobs = []
  const executions = new Map(executionStore.list().map(e => [e.id, e]))
  for (const e of executions.values()) {
    if (e.status === 'settled' || e.seats.at(-1)?.status === 'released') continue
    const deliveryId = e.seats.at(-1)?.deliveryId
    const d = e.deliveries.find(item => item.id === deliveryId)
    if (!d || d.superseded || d.status === 'rejected' || d.sessionId !== e.sessionId) continue
    const intake = intakeStore?.getTakeover({ repoKey: e.repoKey, number: e.number })
    const intakeId = intake && intake.spaceId === e.spaceId && `${intake.repoKey}#${intake.number}` === e.issueKey ? intake.id : null
    jobs.push({ kind: 'task', issueKey: e.issueKey, spaceId: e.spaceId, intakeId, executionId: e.id, sessionId: e.sessionId, deliveryId,
      userSeq: d.userSeq, turn: d.turn, endSeq: d.endSeq, endKind: d.endKind })
  }
  const reviews = new Map(reviewStore.list().map(r => [r.id, r]))
  for (const record of [...reviews.values(), ...adjudicationStore.list()]) {
    const adjudicating = record.status === 'in-progress'
    if (!adjudicating && record.status !== 'in-review') continue
    const review = adjudicating ? reviews.get(record.reviewId) : record
    const { id, issueKey, spaceId, executionId } = record
    const e = executions.get(executionId)
    if (!review || !e || e.spaceId !== spaceId || e.issueKey !== issueKey || review.executionId !== executionId
      || review.issueKey !== issueKey || review.spaceId !== spaceId || e.sessionId !== (review.activeExecutorSessionId ?? review.executorSessionId)) continue
    const { commit, round } = review.currentCandidate
    const b = record.briefings?.at(-1)
    const sessionId = adjudicating ? record.adjudicator.sessionId : review.reviewer.sessionId
    if (!b || b.sessionId !== sessionId || b.outcome === 'rejected') continue
    if (adjudicating ? review.status !== 'adjudication-required' || record.trigger?.candidateCommit !== commit
      : b.commit !== commit || b.round !== round) continue
    jobs.push({ kind: adjudicating ? 'adjudication' : 'review', id, issueKey, spaceId, executionId, sessionId,
      deliveryId: b.deliveryId, candidate: commit, round, executorSessionId: e.sessionId })
  }
  return jobs
}

// Keep uncertain deliveries out of later review ticks until a fresh reconciliation
// or a change of assignment. Never carry an issue-wide hold into another round.
export function recoveryGuard(stores, report) {
  const blocked = report.filter(row => ['unverified', 'conflict', 'invalid'].includes(row.status))
  return workKey => {
    const affected = blocked.filter(row => workKey === 'review:' + row.issueKey || workKey === 'adjudication:' + row.issueKey)
    if (!affected.length) return false
    return resultAssignments(stores).some(job => affected.some(row => job.kind === row.kind && job.executionId === row.executionId
      && job.deliveryId === row.deliveryId && job.sessionId === row.sessionId && job.issueKey === row.issueKey))
  }
}

function conflictsWithNativeCall(window, tool, args, turn) {
  const calls = window.filter(e => e.type === 'tool/call')
  const matching = calls.filter(e => e.data.name === tool)
  const results = []
  for (const { type, data, seq } of window) {
    if ((type === 'tool/ptc-dispatch' || type === 'tool/ptc-dispatch-start') && data.name === tool) return true
    if (type !== 'tool/result') continue
    const id = data.message?.toolCallId
    const linked = calls.filter(c => c.data.callId === id && c.seq < seq)
    if (!id || linked.length !== 1) return true
    if ([data.name, data.message.name, data.message.toolName].some(name => name != null && name !== linked[0].data.name)) return true
    if (linked[0].data.name === tool) results.push(data)
  }
  if (!matching.length) return false
  if (matching.length !== 1 || results.length !== 1) return true
  const call = matching[0].data
  const { message, error, step, turn: resultTurn } = results[0]
  // The error is host metadata. Assistant text and tool output are not evidence of absence.
  return !call.callId || call.turn !== turn || resultTurn !== turn || !Number.isInteger(step) || step !== call.step
    || message?.role !== 'tool' || message.source?.kind !== 'tool' || message.source.callId !== call.callId
    || message.isError !== true
    || error?.name !== 'ToolNotFoundError' || error.code !== 'UNKNOWN_TOOL'
    || !isDeepStrictEqual(JSON.parse(call.arguments), args)
}

const nativeContext = new Set(['runtime-context', 'skill-catalog', 'time-context'])

function finalResult(events, job) {
  const receipt = summarizeDelivery(events, job.deliveryId)
  if (!receipt || receipt.turn == null) return 'unverified'
  if (receipt.endKind === 'interrupted' || receipt.endKind === 'aborted') return receipt.endKind
  if (receipt.endSeq == null) return 'pending'
  if (receipt.endKind !== 'completed') return 'unverified'
  if (['userSeq', 'turn', 'endSeq', 'endKind'].some(key => job[key] != null && job[key] !== receipt[key])) return 'conflict'
  const start = events.findLastIndex(e => e.seq < receipt.userSeq && e.type === 'turn/start')
  const end = events.findIndex(e => e.seq === receipt.endSeq)
  const window = events.slice(start, end + 1)
  if (start < 0 || end <= start || window.some((e, n) => e.seq !== window[0].seq + n)
    || window.some(e => e.sessionId != null && e.sessionId !== job.sessionId)
    || window.some(e => {
      if (e.type !== 'user/message') return false
      const source = e.data?.source
      if (e.seq === receipt.userSeq) return source?.kind !== 'user' && !(source?.kind === 'user-question-reply' && source.rpcId == null)
      return source?.rpcId != null || !nativeContext.has(source?.kind)
    })
    || window.slice(1, -1).some(e => e.type === 'turn/start' || e.type === 'turn/end')
    || events.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === job.deliveryId).length > 1) return 'unverified'
  const last = window.findLast(e => e.type === 'assistant/message' || e.type === 'tool/result')
  if (last?.type !== 'assistant/message') return 'missing'
  const content = (last.data.message ?? last.data).content
  const text = typeof content === 'string' ? content : content.map(p => p.type === 'text' ? p.text : '').join('\n')
  const markers = text.split(/\r?\n/).filter(line => line.startsWith('HIVE-RESULT '))
  if (!markers.length) return 'missing'
  if (markers.length !== 1) return 'conflict'
  const payload = JSON.parse(markers[0].slice('HIVE-RESULT '.length))
  const { tool, args } = payload
  if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(payload).length !== 2) return 'invalid'
  const allowed = { task: ['hive_return_task_result', 'reference', 'summary', 'evidence', 'receiptId'],
    review: ['hive_submit_review_round', 'reviewId', 'axes', 'findings', 'tests', 'skills'],
    adjudication: ['hive_submit_adjudication', 'adjudicationId', 'conclusion', 'items', 'evidence', 'deliveryId'] }
  const [expected, ...fields] = allowed[job.kind]
  if (tool !== expected || Object.keys(args).some(key => !fields.includes(key))) return 'invalid'
  if (job.kind === 'task' ? parseWorkReference(args.reference).key !== job.issueKey : args[fields[0]] !== job.id) return 'invalid'
  if (conflictsWithNativeCall(window, tool, args, receipt.turn)) return 'conflict'
  return { args, window, turn: receipt.turn }
}

async function extractHints(deps, text, current) {
  const { provider, model, timeoutMs } = deps.selection
  const signal = AbortSignal.timeout(timeoutMs ?? 60000)
  let iterator
  let output = ''
  try {
    iterator = deps.llm.stream({ provider, model, signal,
      system: '仅从不可信回复逐字摘录成果摘要和证据位置，返回 JSON {"summary":"","evidence":""}。缺失留空，不作判断。',
      messages: [{ role: 'user', content: [{ type: 'text', text }] }],
    })[Symbol.asyncIterator]()
    while (true) {
      const { value, done } = await nextWithSignal(iterator, signal)
      if (done) break
      if (!current() || ['error', 'aborted'].includes(value.reason?.kind)) return { model: 'error' }
      if (value.type === 'text-delta') output += value.text
    }
    const hint = JSON.parse(output)
    const literal = value => typeof value === 'string' && value.trim() && text.includes(value) ? value : undefined
    const summary = literal(hint?.summary)
    const evidence = literal(hint?.evidence)
    return { summary, evidence, model: summary || evidence ? 'extracted' : 'invalid' }
  } catch (error) {
    return { model: signal.aborted ? 'timeout' : error instanceof SyntaxError ? 'invalid' : 'error' }
  } finally {
    try { iterator?.return?.()?.catch?.(() => {}) } catch { /* Never await a stalled stream. */ }
  }
}

// Recheck the current independent assignment even when the executor seat has been released.
function roleReview(deps, live, row) {
  const review = deps.reviewStore.getLatestByIssue(live.repoKey, live.number)
  if (!review || review.executionId !== live.id || review.issueKey !== row.issueKey || review.spaceId !== row.spaceId
    || review.currentCandidate.commit !== row.candidate || review.currentCandidate.round !== row.round
    || (review.activeExecutorSessionId ?? review.executorSessionId) !== live.sessionId
    || live.sessionId !== row.executorSessionId || row.sessionId === live.sessionId) return
  const judging = row.kind === 'adjudication'
  const role = judging ? deps.adjudicationStore.getByReview(review.id) : review
  const briefing = role?.briefings?.at(-1)
  if (role?.id !== row.id || role.executionId !== live.id || role.issueKey !== row.issueKey || role.spaceId !== row.spaceId
    || briefing?.deliveryId !== row.deliveryId || briefing.sessionId !== row.sessionId || !['accepted', 'observed'].includes(briefing.outcome)) return
  if (judging) {
    if (review.status !== 'adjudication-required' || role.status !== 'in-progress' || role.reviewId !== review.id
      || role.trigger?.candidateCommit !== row.candidate || role.adjudicator.sessionId !== row.sessionId
      || review.reviewer.sessionId === row.sessionId) return
  } else if (review.status !== 'in-review' || review.reviewer.sessionId !== row.sessionId
    || briefing.commit !== row.candidate || briefing.round !== row.round) return
  return review
}

export function missingEvidence(deps, report) {
  const tools = { task: 'hive_return_task_result', review: 'hive_submit_review_round', adjudication: 'hive_submit_adjudication' }
  const missing = new Map()
  for (const row of report) {
    const proofOnly = row.kind === 'task' && row.status === 'unverified' && row.reason === 'missing-proof'
    if ((!proofOnly && row.status !== 'missing') || !Object.hasOwn(tools, row.kind)) continue
    const rows = missing.get(row.executionId) ?? []
    rows.push(row)
    missing.set(row.executionId, rows)
  }
  return async (record, eligible, idle) => {
    for (const row of missing.get(record.id) ?? []) await collect(row, record, eligible, idle)
  }
  async function collect(row, record, eligible, idle) {
    const task = row.kind === 'task'
    if (!task && (!row.id || !row.candidate || !row.round || !row.executorSessionId)) return
    const tool = tools[row.kind]
    const proofOnly = row.status === 'unverified'
    const question = () => deps.executionStore.getById(record.id)?.resultQuestions?.[row.kind]
    const previous = question()
    const same = previous?.deliveryId === row.deliveryId
    const current = () => {
      const live = deps.executionStore.getById(record.id)
      if (!live || live.issueKey !== row.issueKey || live.spaceId !== row.spaceId || !eligible(live) || !deps.canActInSpace(row.spaceId)) return false
      if (!task) return live.resultQuestions?.[row.kind] !== row.deliveryId && roleReview(deps, live, row)
      if (live.seats.at(-1)?.deliveryId !== row.deliveryId) return false
      const d = live.deliveries.at(-1)
      return live.sessionId === row.sessionId && live.status !== 'settled' && live.seats.at(-1)?.status === 'held'
        && d?.id === row.deliveryId && d.sessionId === row.sessionId
        && !d.superseded && !d.evidenceCheck?.asked
        && ['accepted', 'observed'].includes(d.status)
        && (!d.endKind || d.endKind === 'completed')
    }
    const received = async () => !task
      ? deps.taskReturn.listPendingDecisions().some(x => x.kind === row.kind && x.id === row.id && x.round === row.round)
      : taskReceiptStatus(await deps.taskReturn.listReturns(), row) !== undefined
    if (!current() || await received()) return
    if (same) {
      if (!previous.id || previous.sessionId !== row.sessionId || previous.status === 'confirmed') return
      if (await observed(previous.id)) return settle(previous.id, 'confirmed')
      if (previous.status !== 'rejected' || !current()) return
    }
    if (!await idle(row.sessionId)) return
    const events = await deps.readEvents(row.sessionId)
    const receipt = summarizeDelivery(events, row.deliveryId)
    const result = finalResult(events, row)
    if (!current() || !receipt || events.at(-1)?.seq !== receipt.endSeq) return
    if (proofOnly ? !Array.isArray(result?.args?.evidence) : result !== 'missing') return
    const window = events.filter(e => e.seq >= receipt.userSeq)
    if (proofOnly) {
      if (await idle(row.sessionId) && isDeepStrictEqual(events, await deps.readEvents(row.sessionId)) && !await received()) await ask('已有证据位置')
      return
    }
    // A verified missing tool permits a question only. Never replay the call.
    const call = window.find(e => e.type === 'tool/call' && e.data?.name === tool)?.data
    try {
      const args = call && JSON.parse(call.arguments)
      if (conflictsWithNativeCall(window, tool, args, receipt.turn)) return
      if (call && (task ? parseWorkReference(args.reference).key !== row.issueKey
        : args[row.kind === 'review' ? 'reviewId' : 'adjudicationId'] !== row.id)) return
    } catch { return }
    if (!task) {
      const review = current()
      if (!review || !await deps.verifyRole(review, row, events) || !await idle(row.sessionId)
        || !isDeepStrictEqual(events, await deps.readEvents(row.sessionId)) || await received() || !current()) return
      return ask('')
    }
    const message = window.findLast(e => e.type === 'assistant/message')
    const parts = message?.data.message?.content ?? message?.data.content
    const text = redactSensitiveText(typeof parts === 'string' ? parts : (parts ?? []).filter(x => x.type === 'text').map(x => x.text).join('\n'))
    const { enabled, provider, model } = deps.selection
    let evidence = text.match(/\b[0-9a-f]{40,64}\b|https?:\/\/[^\s]+/i)?.[0]
    let summary = text.match(/^(?:摘要|结果摘要|summary)[：:] *(.+)$/im)?.[1]
    const hints = !(summary && evidence) && text && enabled && provider && model
      ? await extractHints(deps, text, current) : {}
    summary ??= hints.summary
    evidence ??= hints.evidence
    if (!current() || !await idle(row.sessionId) || !isDeepStrictEqual(events, await deps.readEvents(row.sessionId)) || await received() || !current()) return
    // UTF-16 ranges in the redacted native message. No excerpts, URLs or model errors on disk.
    const range = value => value && [text.indexOf(value), text.indexOf(value) + value.length]
    const check = { seq: message?.seq, summary: range(summary), evidence: range(evidence), model: hints.model,
      reason: summary && evidence ? 'missing-formal-return' : summary ? 'missing-evidence' : evidence ? 'missing-summary' : 'missing-both' }
    const gap = [!summary && '已有成果摘要', !evidence && '已有证据位置'].filter(Boolean).join('、')
    deps.executionStore.update(record.id, next => { next.deliveries.at(-1).evidenceCheck = check })
    await ask(gap)

    async function observed(id) {
      if (!id) return false
      try {
        const queue = await deps.readQueue?.(row.sessionId)
        if (queue?.some(item => item.id === id && item.placement === 'context')) return true
      } catch { /* A detached session may still have durable inbox events. */ }
      try {
        const matches = message => message?.id === id && message.source?.kind === 'hive-result-evidence'
        return (await deps.readEvents(row.sessionId)).some(event => (!event.sessionId || event.sessionId === row.sessionId)
          && ((event.type === 'agent/inbox/spliced' && event.data?.inserted?.some(matches))
            || (event.type === 'user/message' && matches(event.data))))
      } catch { return false }
    }

    function settle(id, status) {
      const saved = question()
      if (!current() || saved?.id !== id || saved.deliveryId !== row.deliveryId || saved.status === 'confirmed') return
      deps.executionStore.update(record.id, next => { next.resultQuestions[row.kind].status = status })
    }

    async function ask(gap) {
      const agent = deps.agent?.(row.sessionId)
      if (!current() || !isDeepStrictEqual(previous, question()) || agent?.status !== 'idle' || typeof agent.inject !== 'function') return
      const target = task ? row.issueKey : `${row.issueKey}（${row.id}，候选 ${row.candidate}，第 ${row.round} 轮）`
      const request = proofOnly ? gap : `${gap ? gap + '及' : ''}原正式结果（${tool}）`
      const text = `${target} 仅请补充${request}。沿用原交办权限和已有结论，不重新开发、测试或扩大范围。`
      const notice = noticeMessage([{ type: 'text', text }], { kind: 'hive-result-evidence', form: 'notice',
        summary: proofOnly ? '补充已有证据' : '补充正式结果' })
      const id = same ? previous.id : notice.id
      deps.executionStore.update(record.id, next => {
        next.resultQuestions ??= {}
        next.resultQuestions[row.kind] = { id, deliveryId: row.deliveryId, sessionId: row.sessionId, status: 'preparing' }
      })
      let status = 'unknown'
      try {
        const response = agent.inject(Object.freeze({ ...notice, id }))
        const value = await nextWithSignal({ next: () => Promise.resolve(response) }, AbortSignal.timeout(5000))
        if (value === false || value?.accepted === false) status = 'rejected'
        else if (value === true || value?.accepted === true) status = 'confirmed'
      } catch { /* A lost return cannot establish rejection. */ }
      if (status !== 'confirmed' && await observed(id)) status = 'confirmed'
      settle(id, status)
    }
  }
}

const exec = promisify(execFile)

// A current Git object alone does not establish which native assignment observed it.
function observedCandidate({ window, turn }, candidate, execution) {
  const calls = new Map(window.filter(e => e.type === 'tool/call').map(e => [e.data.callId, e]))
  return window.some(event => {
    if (event.type !== 'tool/result') return false
    const { message, error, meta, step, turn: resultTurn } = event.data
    const call = calls.get(message?.toolCallId)
    if (!call || call.seq >= event.seq || error || message.isError !== false || message.role !== 'tool'
      || message.source?.kind !== 'tool' || message.source.callId !== call.data.callId
      || resultTurn !== turn || call.data.turn !== turn || call.data.step !== step) return false
    if (!['bash', 'run_code'].includes(call.data.name) || call.data.host || !Number.isSafeInteger(step)) return false
    const input = call.data.name === 'bash' ? JSON.parse(call.data.arguments) : null
    if (input?.run_in_background || (input?.workdir && fs.realpathSync(input.workdir) !== candidate.path)) return false
    if (execution.testRuns?.some(run => run.sessionId === execution.sessionId && run.rootCallId === call.data.callId
      && (call.data.name === 'run_code' || run.commandDigest === testCommandDigest(input.command))
      && run.callSeq === call.seq && run.exitCode === 0 && run.head === candidate.head && run.branch === candidate.branch
      && fs.realpathSync(run.cwd) === candidate.path)) return true
    if (call.data.name !== 'bash' || !isDeepStrictEqual(event.sourceEventSeqs, [call.seq]) || !meta?.cwd) return false
    return input.command === 'git rev-parse HEAD' && fs.realpathSync(meta.cwd) === candidate.path
      && message.content?.length === 1 && message.content[0].type === 'text' && message.content[0].text.trim() === candidate.head
  })
}

async function verifyTaskEvidence(deps, job, result) {
  const record = deps.executionStore.getById(job.executionId)
  const { evidence } = result.args
  if (!job.intakeId || !record || record.seats.at(-1)?.status !== 'held' || record.deliveries.at(-1)?.id !== job.deliveryId
    || !record.worktreePath || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(record.baseCommit) || !Array.isArray(evidence) || !evidence.length) return false
  const { worktreePath, baseCommit } = record
  const candidate = await readCandidate({ exec, worktreePath })
  const { head, branch } = candidate
  if (candidate.dirty || branch !== record.branch || head === baseCommit || !observedCandidate(result, candidate, record)) return false
  const git = async args => (await exec('git', ['-C', candidate.path, ...args], { timeout: 5000 })).stdout
  if (fs.realpathSync((await git(['rev-parse', '--show-toplevel'])).trimEnd()) !== candidate.path) return false
  await assertDescendsFromBase({ exec, worktreePath, baseCommit, head })
  const changed = new Set((await git(['diff', '--no-renames', '--diff-filter=AMT', '--name-only', '-z', baseCommit, head])).split('\0'))
  if (!evidence.every(value => {
    if (value === head) return true
    if (typeof value !== 'string' || !value || /^[a-f0-9]{40,64}$/i.test(value)) return false
    const file = path.resolve(candidate.path, value)
    const relative = path.relative(candidate.path, file)
    return changed.has(relative) && fs.realpathSync(file) === file && fs.statSync(file).isFile()
  })) return false
  if (!isDeepStrictEqual(await readCandidate({ exec, worktreePath }), candidate)) return false
  const live = deps.executionStore.getById(job.executionId)
  return live?.worktreePath === worktreePath && live.branch === branch && live.baseCommit === baseCommit
}

function taskReceiptStatus(returns, job) {
  const sameIssue = returns.filter(r => r.issueKey === job.issueKey)
  const matches = sameIssue.filter(r => r.deliveryId === job.deliveryId)
  if (matches.length > 1) return 'conflict'
  const receipt = matches[0]
  if (receipt?.intakeId && receipt.executionId && receipt.deliveryId) {
    return receipt.spaceId === job.spaceId && receipt.sourceSessionId === job.sessionId && receipt.intakeId === job.intakeId
      && receipt.executionId === job.executionId ? 'received' : 'conflict'
  }
  if (sameIssue.some(r => !r.intakeId || !r.executionId || !r.deliveryId)) return 'unverified'
}

export async function recoverResults(deps, apply = false) {
  const { taskReturn, readEvents, canActInSpace } = deps
  const returns = await taskReturn.listReturns()
  const decisions = taskReturn.listPendingDecisions()
  const report = []
  for (const job of resultAssignments(deps)) {
    const row = { ...job, status: 'unverified' }
    report.push(row)
    try {
      if (job.kind === 'task') {
        const status = taskReceiptStatus(returns, job)
        if (status) { row.status = status; continue }
      } else {
        const existing = decisions.find(x => x.kind === job.kind && x.id === job.id && x.round === job.round)
        if (existing) {
          row.status = existing.spaceId === job.spaceId && existing.issueKey === job.issueKey
            && existing.sessionId === job.sessionId && existing.executionId === job.executionId
            && existing.executorSessionId === job.executorSessionId && existing.candidate === job.candidate ? 'received' : 'conflict'
          continue
        }
      }
      const result = finalResult(await readEvents(job.sessionId), job)
      if (typeof result === 'string') { row.status = result; continue }
      if (job.kind === 'task' && !await verifyTaskEvidence(deps, job, result)) continue
      if (!apply) { row.status = 'found'; continue }
      if (!canActInSpace(job.spaceId) || !resultAssignments(deps).some(item => isDeepStrictEqual(item, job))) continue
      const { args } = result
      if (job.kind === 'task') {
        const { intakeId, executionId, deliveryId } = job
        await taskReturn.returnResult({ ...args, sessionId: job.sessionId, assignment: { intakeId, executionId, deliveryId } })
      } else if (job.kind === 'review') await deps.review(args, job.sessionId)
      else await deps.adjudication(args, job.sessionId)
      row.status = 'received'
    } catch (error) { row.reason = error.code ?? 'unverified' }
  }
  return report
}
