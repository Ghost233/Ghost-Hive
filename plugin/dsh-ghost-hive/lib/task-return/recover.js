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

// A settled turn grants no execution or return authority. Only its pinned,
// unfinished question can cross a normal seat release.
function releasedQuestion(record, intake) {
  const seat = record.seats.at(-1)
  const delivery = record.deliveries.at(-1)
  const q = record.resultQuestions?.task
  return record.status === 'settled' && seat?.status === 'released' && seat.releaseReason?.startsWith('settled:')
    && seat.evidence?.gate?.settled === true && seat.evidence.deliveryId === delivery?.id
    && q?.id && ['preparing', 'unknown', 'rejected'].includes(q.status)
    && q.executionId === record.id && q.sessionId === record.sessionId && q.seatId === seat.id
    && q.deliveryId === seat.deliveryId && delivery?.id === q.deliveryId && delivery.sessionId === q.sessionId
    && !delivery.superseded && delivery.status === 'observed' && delivery.endKind === 'completed'
    && Number.isSafeInteger(q.endSeq) && q.endSeq === delivery.endSeq && q.candidate && q.worktreePath === record.worktreePath
    && q.branch === record.branch && q.baseCommit === record.baseCommit
    && q.intakeId && intake?.id === q.intakeId && intake.takeover?.state === 'taken-over'
    && intake.spaceId === record.spaceId && `${intake.repoKey}#${intake.number}` === record.issueKey
}

function resultAssignments({ executionStore, reviewStore, adjudicationStore, intakeStore }) {
  const jobs = []
  const executions = new Map(executionStore.list().map(e => [e.id, e]))
  for (const e of executions.values()) {
    const released = e.status === 'settled' || e.seats.at(-1)?.status === 'released'
    if (released && !e.resultQuestions?.task) continue
    const deliveryId = e.seats.at(-1)?.deliveryId
    const d = e.deliveries.find(item => item.id === deliveryId)
    if (!d || d.superseded || d.status === 'rejected' || d.sessionId !== e.sessionId) continue
    const intake = intakeStore?.getTakeover({ repoKey: e.repoKey, number: e.number })
    const intakeId = intake && intake.spaceId === e.spaceId && `${intake.repoKey}#${intake.number}` === e.issueKey ? intake.id : null
    if (released && !releasedQuestion(e, intake)) continue
    jobs.push({ kind: 'task', ...(released && { questionOnly: true }), issueKey: e.issueKey, spaceId: e.spaceId, intakeId, executionId: e.id, sessionId: e.sessionId, deliveryId,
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
      const authorized = row.questionOnly
        ? same && previous.proofOnly === proofOnly && previous.intakeId === row.intakeId
          && releasedQuestion(live, deps.intakeStore.getTakeover({ repoKey: live.repoKey, number: live.number }))
        : live.status !== 'settled' && live.seats.at(-1)?.status === 'held'
      return authorized && live.sessionId === row.sessionId
        && d?.id === row.deliveryId && d.sessionId === row.sessionId
        && !d.superseded && !d.evidenceCheck?.asked
        && ['accepted', 'observed'].includes(d.status)
        && (!d.endKind || d.endKind === 'completed')
    }
    const received = async () => !task
      ? deps.taskReturn.listPendingDecisions().some(x => x.kind === row.kind && x.id === row.id && x.round === row.round)
      : taskReceiptStatus(await deps.taskReturn.listReturns(), row) !== undefined
    if (!current() || await received()) return
    let pin
    if (same && (!previous.id || previous.sessionId !== row.sessionId || previous.status === 'confirmed')) return
    if (task && record.worktreePath && row.intakeId) {
      const candidate = await readCandidate({ exec, worktreePath: record.worktreePath })
      if (!candidate.dirty && candidate.branch === record.branch) {
        pin = { candidate: candidate.head, branch: record.branch, worktreePath: record.worktreePath, baseCommit: record.baseCommit,
          executionId: record.id, seatId: record.seats.at(-1).id, intakeId: row.intakeId, proofOnly }
      }
      if (!current() || (row.questionOnly && pin?.candidate !== previous.candidate)) return
    }
    if (same) {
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
    if (row.questionOnly) {
      // Reuse the original gap instead of asking the model to reassess completed work.
      const check = record.deliveries.at(-1).evidenceCheck
      if (!check) return
      return ask([!check.summary && '已有成果摘要', !check.evidence && '已有证据位置'].filter(Boolean).join('、'))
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
      if (row.questionOnly) {
        const candidate = await readCandidate({ exec, worktreePath: record.worktreePath })
        if (candidate.dirty || candidate.head !== previous.candidate || candidate.branch !== previous.branch
          || !await idle(row.sessionId) || !isDeepStrictEqual(events, await deps.readEvents(row.sessionId)) || await received()) return
      }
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
        next.resultQuestions[row.kind] = { ...pin, endSeq: receipt.endSeq, id, deliveryId: row.deliveryId, sessionId: row.sessionId, status: 'preparing' }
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
  const calls = new Map()
  const starts = new Map()
  const nested = new Map()
  const reports = new Map()
  let confirmed = false
  const here = cwd => typeof cwd === 'string' && path.isAbsolute(cwd) && fs.realpathSync(cwd) === candidate.path
  const headCommand = /^git[ \t]+(?:rev-parse[ \t]+(?:--verify[ \t]+)?HEAD|(?:log[ \t]+-1|show[ \t]+-s)[ \t]+--(?:pretty=)?format=%H(?:[ \t]+HEAD)?)$/
  for (const event of window) {
    const { type, data, seq } = event
    if (type === 'tool/call') {
      if (!data.callId || calls.has(data.callId)) return null
      calls.set(data.callId, event)
    } else if (type === 'tool/ptc-dispatch-start') {
      if (!data.subCallId || starts.has(data.subCallId)) return null
      starts.set(data.subCallId, event)
    } else if (type === 'tool/ptc-dispatch') {
      const start = starts.get(data.subCallId)
      const root = calls.get(data.rootCallId)
      if (!start || !root || root.data.name !== 'run_code' || root.seq >= start.seq || start.seq >= seq
        || data.parentCallId !== root.data.callId || start.data.rootCallId !== data.rootCallId
        || start.data.parentCallId !== data.parentCallId || start.data.name !== data.name
        || !isDeepStrictEqual(start.data.arguments, data.arguments) || nested.has(data.subCallId)
        || [start.data, data].some(d => d.host || (d.turn != null && d.turn !== turn) || (d.step != null && d.step !== root.data.step))) return null
      nested.set(data.subCallId, data)
    } else if (type === 'tool/result') {
      const { message, step } = data
      const id = message?.toolCallId
      const call = calls.get(id)
      if (!call || call.seq >= seq || message.role !== 'tool' || message.source?.kind !== 'tool' || message.source.callId !== id
        || data.turn !== turn || call.data.turn !== turn || call.data.step !== step || !Number.isSafeInteger(step)) return null
      calls.delete(id)
      if (!['bash', 'read', 'run_code'].includes(call.data.name)) continue
      if (call.data.host || !isDeepStrictEqual(event.sourceEventSeqs, [call.seq])) return null
      if (data.error || message.isError !== false) continue
      // run_code text is model-controlled. Only inspect the paired native child receipts.
      const items = call.data.name === 'run_code' ? [...nested.values()].filter(d => d.rootCallId === id)
        : [{ ...call.data, content: message.content, isError: message.isError, meta: data.meta }]
      for (const item of items) {
        if (!['bash', 'read'].includes(item.name)) continue
        const input = typeof item.arguments === 'string' ? JSON.parse(item.arguments) : item.arguments
        const { meta, content } = item
        const text = content?.length === 1 && content[0].type === 'text' ? content[0].text : null
        if (item.name === 'read') {
          if (!item.error && item.isError === false && text && input.file_path) reports.set(path.resolve(candidate.path, input.file_path), text)
          continue
        }
        const query = headCommand.test(input.command?.trim())
        if (item.error || item.isError !== false || input.run_in_background || input.sandbox_permissions || meta?.signal
          || meta?.aborted || meta?.timedOut || meta?.stopped || meta?.jobId || (meta?.exitCode != null && meta.exitCode !== 0)
          || (input.workdir && !here(input.workdir)) || (meta?.cwd && !here(meta.cwd))) {
          if (query) return null
          continue
        }
        if (execution.testRuns?.some(run => run.sessionId === execution.sessionId && run.rootCallId === id && run.callSeq === call.seq
          && run.commandDigest === testCommandDigest(input.command) && run.exitCode === 0 && run.head === candidate.head
          && run.branch === candidate.branch && here(run.cwd))) confirmed = true
        if (query && text && meta?.cwd) {
          if (text.trim() !== candidate.head) return null
          confirmed = true
        } else if (!query && text?.trim() === candidate.head) return null
      }
    }
  }
  return { confirmed, reports }
}

async function verifyTaskEvidence(deps, job, result) {
  const record = deps.executionStore.getById(job.executionId)
  if (!job.intakeId || !record || record.deliveries.at(-1)?.id !== job.deliveryId) return false
  if (job.questionOnly) {
    if (!record.resultQuestions?.task?.proofOnly || !releasedQuestion(record, deps.intakeStore.getTakeover(record))) return false
    return await verifyCandidateEvidence(deps, job, result, record) === 'missing-proof' ? 'missing-proof' : false
  }
  if (record.seats.at(-1)?.status !== 'held') return false
  return verifyCandidateEvidence(deps, job, result, record)
}

async function verifyCandidateEvidence(deps, job, result, record) {
  const { evidence } = result.args
  if (!record.worktreePath || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(record.baseCommit) || !Array.isArray(evidence) || !evidence.length) return false
  const { worktreePath, baseCommit } = record
  const candidate = await readCandidate({ exec, worktreePath })
  const { head, branch } = candidate
  if (candidate.dirty || branch !== record.branch || head === baseCommit) return false
  const observed = observedCandidate(result, candidate, record)
  if (!observed) return false
  const git = async args => (await exec('git', ['-C', candidate.path, ...args], { timeout: 5000 })).stdout
  if (fs.realpathSync((await git(['rev-parse', '--show-toplevel'])).trimEnd()) !== candidate.path) return false
  await assertDescendsFromBase({ exec, worktreePath, baseCommit, head })
  const changed = new Set((await git(['diff', '--no-renames', '--diff-filter=AMT', '--name-only', '-z', baseCommit, head])).split('\0'))
  let missing = !observed.confirmed
  for (const value of evidence) {
    if (typeof value !== 'string' || !value.trim()) return false
    if (value === head) continue
    if (/^[a-f0-9]{40,64}$/i.test(value)) return false
    if (/^https?:\/\//i.test(value)) {
      const url = new URL(value)
      if (url.username || url.password || url.port || /[\s\\]/u.test(value) || /^github\.com\./i.test(url.hostname)) return false
      const suffix = decodeURIComponent(url.search + url.hash)
      if (redactSensitiveText(suffix) !== suffix || /(?:signature|credential|sig|auth)=/i.test(suffix)) return false
      if (url.hostname === 'github.com') {
        const repo = /^https:\/\/github\.com\/([a-z0-9_.-]+\/[a-z0-9_.-]+)\/([^?#]+)(?:\?(?:pr|check_run_id|check_suite_id)=[1-9]\d*)?(?:#[a-z0-9_:-]+)?$/i.exec(value)
        if (!repo || ('github.com/' + repo[1]).toLowerCase() !== record.repoKey.toLowerCase()) return false
        const route = repo[2]
        const commit = /^commit\/([a-f0-9]{40}|[a-f0-9]{64})\/?$/i.exec(route)
        if (commit) {
          if (url.search || url.hash || commit[1].toLowerCase() !== head) return false
        } else {
          // Local Git proves a commit, but cannot attest a remote run, review or discussion.
          const run = /^actions\/runs\/[1-9]\d*(?:\/(?:job|attempts|artifacts)\/[1-9]\d*)?\/?$/
          const discussion = /^(?:issues|discussions|pull)\/[1-9]\d*(?:\/(?:files|checks|commits))?\/?$/
          if (!run.test(route) && !discussion.test(route)) return false
          missing = true
        }
      } else missing = true
      continue
    }
    const file = path.resolve(worktreePath, value)
    const relative = path.relative(file.startsWith(candidate.path + path.sep) ? candidate.path : path.resolve(worktreePath), file)
    if (!relative || relative.startsWith('..' + path.sep) || relative === '..' || relative.split(path.sep)[0] === '.git') return false
    const canonical = path.join(candidate.path, relative)
    if (fs.realpathSync(file) !== canonical || !fs.statSync(file).isFile()) return false
    if (changed.has(relative)) continue
    const receipt = observed.reports.get(file) ?? observed.reports.get(canonical)
    if (!receipt) {
      if (await git(['--literal-pathspecs', 'ls-files', '-z', '--', relative])) return false
      missing = true
      continue
    }
    // A report outside the committed diff must match the original read and identify this candidate.
    if (fs.statSync(file).size !== Buffer.byteLength(receipt) || fs.readFileSync(file, 'utf8') !== receipt
      || !receipt.split(/[^a-f0-9]+/i).includes(head)) return false
  }
  if (!isDeepStrictEqual(await readCandidate({ exec, worktreePath }), candidate)) return false
  const live = deps.executionStore.getById(job.executionId)
  if (live?.worktreePath !== worktreePath || live.branch !== branch || live.baseCommit !== baseCommit) return false
  return missing ? 'missing-proof' : true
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
      if (job.kind === 'task') {
        const proof = await verifyTaskEvidence(deps, job, result)
        if (proof === 'missing-proof') row.reason = proof
        if (proof !== true) continue
      }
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
