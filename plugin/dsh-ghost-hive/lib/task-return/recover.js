import { isDeepStrictEqual } from 'node:util'
import { summarizeDelivery } from '../execution.js'
import { parseWorkReference } from '../github-issue.js'

function resultAssignments({ executionStore, reviewStore, adjudicationStore }) {
  const jobs = []
  const executions = new Map(executionStore.list().map(e => [e.id, e]))
  for (const e of executions.values()) {
    if (e.status === 'settled' || e.seats.at(-1)?.status === 'released') continue
    const deliveryId = e.seats.at(-1)?.deliveryId
    const d = e.deliveries.find(item => item.id === deliveryId)
    if (!d || d.superseded || d.status === 'rejected' || d.sessionId !== e.sessionId) continue
    jobs.push({ kind: 'task', issueKey: e.issueKey, spaceId: e.spaceId, executionId: e.id, sessionId: e.sessionId, deliveryId,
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
  return args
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
      const existing = job.kind === 'task' ? returns.find(x => x.issueKey === job.issueKey)
        : decisions.find(x => x.kind === job.kind && x.id === job.id && x.round === job.round)
      if (existing) {
        row.status = existing.spaceId === job.spaceId && existing.issueKey === job.issueKey
          && (job.kind === 'task' ? existing.sourceSessionId === job.sessionId
            && (!existing.executionId || existing.executionId === job.executionId) && (!existing.deliveryId || existing.deliveryId === job.deliveryId)
            : existing.sessionId === job.sessionId && existing.executionId === job.executionId
              && existing.executorSessionId === job.executorSessionId && existing.candidate === job.candidate) ? 'received' : 'conflict'
        continue
      }
      const args = finalResult(await readEvents(job.sessionId), job)
      if (typeof args === 'string') { row.status = args; continue }
      if (!apply) { row.status = 'found'; continue }
      if (!canActInSpace(job.spaceId) || !resultAssignments(deps).some(item => isDeepStrictEqual(item, job))) continue
      if (job.kind === 'task') await taskReturn.returnResult({ ...args, sessionId: job.sessionId })
      else if (job.kind === 'review') await deps.review(args, job.sessionId)
      else await deps.adjudication(args, job.sessionId)
      row.status = 'received'
    } catch (error) { row.reason = error.code ?? 'unverified' }
  }
  return report
}
