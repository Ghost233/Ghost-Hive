// Ghost Hive task-board derivation (T42a / Q65-69).
//
// Pure, read-only projection: the board NEVER persists its own state and NEVER
// lists ordinary DSH sessions. Every row comes from an intake (takeover) record,
// and every metric comes from connected evidence: intake records, execution seat
// records, the shared ready queue, the live capacity entry and native session
// facts (running status / registered model). Where no evidence exists the board
// reports null/unknown and the UI shows 未知 — never a fabricated number or
// percentage. A released seat proves a round settled, NOT issue completion, so it
// never feeds 今日完成.
import { preparationFailure } from './events.js'
import { collectReadyQueue, partitionReadyQueue } from './ready-queue.js'
import { recordHasObservedDelivery, recordHasUnknownDelivery, releasesSeat, hasRejectedDelivery } from './scheduler.js'
import { heldFromExecutions } from './capacity.js'
import { hasParticipantResourceHold, RESOURCE_WAIT_KIND } from './exclusive-resources.js'
import { summarizeCoordinationSession } from './coordination/main-issue-session.js'
import { classifyHivePendingRow } from './inbox/user-pending.js'
import { COUNT_BASIS, checklistSummaryOf, summarizeParticipation, workRecordsForIssue, nextStepsOf, safeHttpUrl } from './task-detail.js'

export const BOARD_SUPERVISION_UNAVAILABLE = 'unavailable'

function latestSeatOf(execution) {
  const seat = execution?.seats?.at(-1)
  if (!seat || typeof seat.acquiredAt !== 'string') return null
  return seat
}

function runtimeOf(execution, seat, nowMs) {
  if (!execution || !seat) return null
  const startedAt = typeof execution.createdAt === 'string' ? Date.parse(execution.createdAt) : NaN
  const acquiredAt = Date.parse(seat.acquiredAt)
  const from = Number.isFinite(acquiredAt) ? acquiredAt : startedAt
  if (!Number.isFinite(from)) return null
  if (seat.status === 'held') return { startedAt: new Date(from).toISOString(), ms: Math.max(0, nowMs - from) }
  const releasedAt = typeof seat.releasedAt === 'string' ? Date.parse(seat.releasedAt) : NaN
  if (!Number.isFinite(releasedAt)) return null
  return { startedAt: new Date(from).toISOString(), ms: Math.max(0, releasedAt - from) }
}

function progressOf(record) {
  const items = Array.isArray(record?.plan?.items) ? record.plan.items : null
  if (!items) return null
  const included = items.filter(item => item?.included === true && item?.role !== 'evidence')
  const ready = included.filter(item => item?.executableScope === 'ready')
  // Absolute counts of PLAN readiness only: they are checkable against the
  // stored plan and never claim acceptance passed (Q69).
  return { included: included.length, ready: ready.length }
}

// The persisted plan's root issue key is the only trusted iteration identity in
// this version: children carry parentKey, roots carry their own plan. The full
// repoKey#number key keeps same-number issues across repositories apart.
function rootKeyOf(record) {
  if (typeof record?.parentKey === 'string' && record.parentKey.trim() !== '') return record.parentKey
  if (record?.plan && Array.isArray(record.plan.items)) return `${record.repoKey}#${record.number}`
  return null
}

function deriveStatus(record, execution, sources) {
  if (record?.issueState === 'CLOSED') return 'closed'
  const seat = latestSeatOf(execution)
  if (execution && seat?.status === 'held') {
    if (execution.status === 'waiting-input') return 'waiting-input'
    if (execution.status === 'waiting-verification') return 'waiting-verification'
    return 'running'
  }
  if (execution) {
    if (preparationFailure(record, execution)) return 'blocked'
    if (recordHasObservedDelivery(execution)) return 'settled'
    if (execution.autoResendBlocked === true || hasRejectedDelivery(execution) || recordHasUnknownDelivery(execution)) return 'blocked'
    if (releasesSeat(execution)) return 'settled'
  }
  if (record.coordinationOnly || sources.isBusinessCandidate?.(record) === false) return 'taken-over'
  if (record?.startIntent?.requested === true) {
    return record?.queue?.ready === true ? 'queued' : 'pending'
  }
  return 'taken-over'
}

// Keep queue membership independent of the labels shown on the board.
function displayStatus(status, record, execution) {
  if (['closed', 'running', 'waiting-input', 'waiting-verification'].includes(status)) return status
  if (execution?.manualGate?.active && execution.manualGate.reason === 'stopped') return 'stopped'
  if (status === 'settled') {
    const latest = execution.deliveries?.at(-1)
    if (latest?.status === 'rejected' || latest?.status === 'unknown' || execution.status === 'failed') return 'blocked'
    if (latest?.endKind === 'aborted' || latest?.endKind === 'interrupted') return 'aborted'
    if (latest?.endKind && latest.endKind !== 'completed') return 'blocked'
    if (!latest?.endKind && !releasesSeat(execution)) return 'waiting-verification'
  }
  const { after, blockers } = record.queue ?? {}
  if (status === 'pending' && after && blockers?.includes(`等待 ${after} 成功交付并通过独立审查`)) return 'waiting-dependency'
  return status
}

function roundWork(status, execution, review) {
  if (!execution?.id || review?.executionId !== execution.id) return { code: status }
  if (review.status === 'fix-requested') {
    const run = execution.testRuns?.at(-1)
    const candidate = review.currentCandidate?.commit
    // A different tested HEAD is evidence of a commit, never of resubmission or acceptance.
    if (candidate && run?.head && execution.sessionId && run.sessionId === execution.sessionId
      && run.head !== candidate && run.head !== execution.baseCommit && execution.testRuns.some(test => test.head === candidate)
      && run.branch === execution.branch && run.cwd === execution.worktreePath && run.exitCode === 0
      && !review.rounds?.some(round => round.candidateCommit === run.head)) return { code: 'awaiting-resubmission' }
  }
  if (['fix-requested', 'in-review', 'passed', 'adjudication-required'].includes(review.status)) return { code: review.status }
  return { code: status }
}

function currentWorkOf(status, execution, queueEntry, record, review) {
  switch (status) {
    case 'running': return { code: 'running', branch: execution?.branch ?? null, worktreePath: execution?.worktreePath ?? null }
    case 'waiting-input': return { code: 'waiting-input' }
    case 'waiting-verification': return { code: 'waiting-verification' }
    case 'queued': {
      // Only the formally dispatchable partition has a real rank; held entries
      // wait on conditions and never present themselves as queued work.
      if (queueEntry && queueEntry.partition !== 'dispatchable') {
        return { code: 'held', reason: queueEntry.dispatchReason ?? queueEntry.holdReason ?? null }
      }
      return { code: 'queued', rank: queueEntry?.rank ?? null }
    }
    case 'pending': return { code: 'pending' }
    case 'waiting-dependency': return { code: status, after: record.queue.after }
    case 'stopped':
    case 'aborted':
    case 'settled': return roundWork(status, execution, review)
    case 'blocked': return { code: 'blocked' }
    case 'closed': return { code: 'closed' }
    default: return { code: 'taken-over' }
  }
}

// T43b (Q8、70): the board hand-off locates ONLY the owning space manager.
// The one trusted manager identity is the intake record's claimed main session
// (where the user commanded the takeover; the store enforces one main session
// per space). The repository owner session (#31 仓库负责人) is NEVER a space
// manager target, and anything else — the current session, other spaces'
// sessions, ordinary DSH sessions — is never a hand-off target either. A row
// without a claimed main session reports a null manager so the UI can say so.
function managerSessionOf(record) {
  if (typeof record?.mainSessionId === 'string' && record.mainSessionId.trim() !== '') {
    return { sessionId: record.mainSessionId, source: 'main-session' }
  }
  return null
}

const ACTIONABLE = new Set(['taken-over', 'waiting-input', 'blocked'])
const DEVICE_HOLD_CODES = new Set(['waiting-device', 'device-queued', 'device-queue'])

function nonEmptyText(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

function isDeviceQueued(record, execution, queueEntry) {
  if (execution?.status === 'waiting-device' || execution?.status === 'device-queued') return true
  if (execution?.deviceQueue?.waiting === true || execution?.deviceQueue?.queued === true) return true
  if (record?.deviceQueue?.waiting === true || record?.deviceQueue?.queued === true) return true
  if (record?.queue?.waitingResource === 'device' || record?.queue?.resource === 'device') return true
  if (DEVICE_HOLD_CODES.has(nonEmptyText(record?.queue?.hold) ?? '')) return true
  if (execution?.waitingFor === 'device' || DEVICE_HOLD_CODES.has(nonEmptyText(execution?.waitingReason) ?? '')) return true
  const holdReason = nonEmptyText(queueEntry?.holdReason)
  return holdReason !== null && (holdReason.includes('设备排队') || holdReason.includes('waiting-device') || holdReason.includes('device-queued'))
}

function isInternalRework(record, execution, queueEntry) {
  if (record?.queue?.rework === true || record?.rework === true || record?.rework?.active === true) return true
  if (execution?.internalRework === true || execution?.rework === true || execution?.rework?.active === true) return true
  return queueEntry?.lane === 'rework' || queueEntry?.lane === 'blocking-rework'
}

function suppressionOf(record, execution, queueEntry, status, resourceQueued) {
  if (status === 'closed') return null
  if (record?.hold?.active === true || record?.deferred === true || record?.deferred?.active === true || record?.queue?.deferred === true || execution?.deferred === true || execution?.deferred?.active === true) {
    return { code: 'deferred', detail: nonEmptyText(record?.hold?.reason) ?? nonEmptyText(record?.deferred?.reason) ?? nonEmptyText(record?.queue?.hold) ?? '已明确暂缓' }
  }
  if (resourceQueued || isDeviceQueued(record, execution, queueEntry)) {
    const dev = nonEmptyText(execution?.deviceQueue?.device) ?? nonEmptyText(record?.deviceQueue?.device)
    return { code: 'device-queue', detail: dev ? `设备排队中：${dev}` : '等待设备排队释放' }
  }
  const holdCode = nonEmptyText(record?.queue?.hold)
  if (holdCode !== null) {
    return { code: 'deferred', detail: nonEmptyText(queueEntry?.holdReason) ?? holdCode }
  }
  if (status !== 'waiting-input' && isInternalRework(record, execution, queueEntry)) {
    return { code: 'internal-rework', detail: '团队内部返工处理中，暂无需用户介入' }
  }
  if (status === 'queued' || status === 'pending') {
    return { code: 'queued', detail: queueEntry?.partition === 'waitingAuthorization' ? '等待队列前置授权' : '已在队列等待调度' }
  }
  return null
}

function reviewSummaryOf(review) {
  if (!review) return null
  const lastRound = Array.isArray(review.rounds) && review.rounds.length > 0 ? review.rounds.at(-1) : null
  return {
    id: review.id ?? null,
    status: review.status ?? null,
    round: lastRound?.round ?? null,
    verdict: lastRound?.verdict ?? (review.status === 'passed' ? 'pass' : review.status ?? null),
    roundsCount: Array.isArray(review.rounds) ? review.rounds.length : 0,
    findingsCount: Array.isArray(lastRound?.findings) ? lastRound.findings.length : 0,
  }
}

function boardDeliveryOf(executionPrs, review, record, key) {
  const prRow = Array.isArray(executionPrs)
    ? executionPrs.filter(item => item?.spaceId === record.spaceId && item?.issueKey === key && item?.status === 'created').at(-1) ?? null
    : null
  if (!prRow && !review) return null
  return {
    prNumber: prRow?.verification?.number ?? prRow?.pr?.number ?? null,
    prUrl: safeHttpUrl(prRow?.verification?.url ?? prRow?.pr?.url),
    prStatus: nonEmptyText(prRow?.status),
    reviewId: review?.id ?? null,
    reviewStatus: review?.status ?? null,
    reviewVerdict: review?.verdict ?? null,
    reviewRound: review?.round ?? null,
    findingsCount: review?.findingsCount ?? 0,
  }
}

function participationFor(participations, spaceId, issueKey) {
  if (!participations) return null
  if (participations instanceof Map) return participations.get(spaceIssueId(spaceId, issueKey)) ?? null
  if (Array.isArray(participations)) {
    return participations.find(entry => entry?.spaceId === spaceId && entry?.issueKey === issueKey) ?? null
  }
  return null
}

function controlsOf({ record, execution, seat, deferred, canActSpace }) {
  const hasSession = typeof execution?.sessionId === 'string' && execution.sessionId !== ''
  const closed = record?.issueState === 'CLOSED'
  const stopActive = hasSession && (seat?.status === 'held' || execution?.boardContinue?.status === 'requested' || execution?.boardContinue?.status === 'delivered')
  const stopAllowed = stopActive && !closed
  const stopReason = stopAllowed
    ? null
    : closed ? '工单已关闭，无法停止'
      : !hasSession ? '暂无可定位的受管执行会话'
        : '当前无运行中的受管轮次'

  const spaceAuthorized = typeof canActSpace === 'function' ? canActSpace(record.spaceId) !== false : true
  let continueReason = null
  if (closed) continueReason = '工单已关闭，无法继续'
  else if (record?.scope?.state === 'cancelled') continueReason = '工单接管范围已撤销，无法继续'
  else if (deferred) continueReason = '工单已明确暂缓，取消暂缓前不可继续'
  else if (record?.startIntent?.requested !== true) continueReason = '工单尚未获得开工授权，请在主管会话确认'
  else if (!spaceAuthorized) continueReason = '当前空间已暂停管理，暂不可继续'
  else if (!hasSession) continueReason = '暂无可定位的受管执行会话'
  else if (execution?.manualGate?.active !== true) continueReason = '工单未处于人工停止门闩状态'
  return {
    cancel: { allowed: !closed && record?.scope?.state !== 'cancelled', reason: closed ? '工单已关闭' : null },
    stop: { allowed: stopAllowed, reason: stopReason },
    continue: { allowed: continueReason === null, reason: continueReason },
  }
}

const TODO_CLASS_ORDER = { 'business-choice': 0, 'native-approval': 1, 'user-question': 2 }

function spaceIssueId(spaceId, issueKey) {
  return JSON.stringify([spaceId ?? null, issueKey ?? null])
}

function historyEntryKey(spaceId, issueKey, scope, index, seen) {
  const adjustmentId = nonEmptyText(scope?.adjustmentId)
  const base = adjustmentId
    ? `${spaceId ?? ''}:${issueKey}:${adjustmentId}`
    : `${spaceId ?? ''}:${issueKey}:${nonEmptyText(scope?.cancelledAt) ?? ''}#${index}`
  let candidate = base
  let suffix = 1
  while (seen.has(candidate)) {
    suffix += 1
    candidate = `${base}:${suffix}`
  }
  seen.add(candidate)
  return candidate
}

function cancelledRowFromScope(row, scope, { historyKey, isHistorical }) {
  const base = isHistorical
    ? {
        ...row,
        model: null,
        members: { total: 0, active: null, live: false },
        participation: null,
        nextSteps: [],
        delivery: null,
        runtime: null,
        latestProgress: null,
        queueRank: null,
        queuePartition: null,
        suppressionReason: null,
        review: null,
        // Never project the new/active execution session as an older cancellation's session.
        sessionId: nonEmptyText(scope?.sessionId),
        seat: null,
        manualGate: null,
        boardContinue: null,
      }
    : {
        ...row,
        sessionId: nonEmptyText(scope?.sessionId) ?? row.sessionId ?? null,
      }
  return {
    ...base,
    status: 'cancelled',
    actionable: false,
    controls: {},
    currentWork: { code: 'cancelled' },
    adjustmentId: nonEmptyText(scope?.adjustmentId),
    historyKey,
    cancelledAt: scope?.cancelledAt ?? null,
    cancelReason: scope?.reason ?? null,
    github: scope?.github ?? 'skipped',
    githubReason: scope?.githubReason ?? null,
  }
}

function appendCancelledRows(cancelledRows, row, record) {
  const seenAdjustmentIds = new Set()
  const seenHistoryKeys = new Set()
  const isCurrentCancelled = record.scope?.state === 'cancelled'
  if (isCurrentCancelled) {
    const currentAdjustmentId = nonEmptyText(record.scope.adjustmentId)
    if (currentAdjustmentId) seenAdjustmentIds.add(currentAdjustmentId)
    const historyKey = historyEntryKey(record.spaceId, row.key, record.scope, 0, seenHistoryKeys)
    cancelledRows.push(cancelledRowFromScope(row, record.scope, { historyKey, isHistorical: false }))
  }
  const history = Array.isArray(record.cancellationHistory) ? record.cancellationHistory : []
  history.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return
    if (entry.state !== undefined && entry.state !== 'cancelled') return
    const adjustmentId = nonEmptyText(entry.adjustmentId)
    if (adjustmentId) {
      if (seenAdjustmentIds.has(adjustmentId)) return
      seenAdjustmentIds.add(adjustmentId)
    }
    const historyKey = historyEntryKey(record.spaceId, row.key, entry, index + (isCurrentCancelled ? 1 : 0), seenHistoryKeys)
    cancelledRows.push(cancelledRowFromScope(row, entry, { historyKey, isHistorical: true }))
  })
  return isCurrentCancelled
}

function listOfParticipations(source) {
  if (source instanceof Map) return [...source.values()]
  return Array.isArray(source) ? source : []
}

function userPendingBySpaceIssue(pendingItems) {
  const byKey = new Map()
  for (const item of Array.isArray(pendingItems) ? pendingItems : []) {
    if (!item || typeof item !== 'object') continue
    const spaceId = nonEmptyText(item.spaceId)
    const issueKey = nonEmptyText(item.issueKey)
    if (spaceId === null || issueKey === null) continue
    const classification = classifyHivePendingRow(item)
    if (classification !== 'business-choice' && classification !== 'native-approval') continue
    const id = spaceIssueId(spaceId, issueKey)
    const list = byKey.get(id) ?? []
    list.push({ item, classification })
    byKey.set(id, list)
  }
  for (const list of byKey.values()) {
    list.sort((a, b) => (TODO_CLASS_ORDER[a.classification] ?? 9) - (TODO_CLASS_ORDER[b.classification] ?? 9))
  }
  return byKey
}

function todoFromEvidence(record, execution, status, pendingMatches, failure) {
  if (pendingMatches.length > 0) {
    const { item, classification } = pendingMatches[0]
    const decision = item.pendingDecision && typeof item.pendingDecision === 'object' ? item.pendingDecision : {}
    return {
      classification,
      source: 'inbox-pending',
      pendingId: nonEmptyText(item.id),
      reason: nonEmptyText(decision.question) ?? nonEmptyText(item.question) ?? nonEmptyText(item.major?.change) ?? nonEmptyText(item.reason) ?? null,
      impact: nonEmptyText(decision.impact) ?? nonEmptyText(item.impact) ?? null,
      recommendation: nonEmptyText(decision.recommendation) ?? nonEmptyText(item.recommendation) ?? null,
      sessionId: nonEmptyText(item.sessionId) ?? execution?.sessionId ?? null,
    }
  }
  if (failure) return {
    classification: 'user-question', source: 'preparation-failed', pendingId: failure.id,
    reason: '开工准备失败 · ' + failure.code, impact: '尚未派发执行',
    recommendation: '排除阻塞后，前往收件箱重新检查并继续', sessionId: null,
  }
  if (status === 'waiting-input') {
    return {
      classification: 'user-question',
      source: 'waiting-input',
      pendingId: null,
      reason: nonEmptyText(execution?.waitReason) ?? nonEmptyText(record?.waitReason) ?? nonEmptyText(execution?.reason) ?? null,
      impact: nonEmptyText(execution?.impact) ?? nonEmptyText(record?.impact) ?? null,
      recommendation: nonEmptyText(execution?.recommendation) ?? nonEmptyText(record?.recommendation) ?? null,
      sessionId: execution?.sessionId ?? null,
    }
  }
  return null
}

// Plain takeover and progress-query log entries are bookkeeping, not substantive
// progress; they never satisfy 最近实质进展 (Q69).
const SUBSTANTIVE_ACTIVITY = new Set(['start-requested'])

function latestProgressOf(record) {
  const activity = Array.isArray(record?.activity) ? record.activity : []
  const last = [...activity].reverse().find(entry => SUBSTANTIVE_ACTIVITY.has(entry?.type) && typeof entry?.at === 'string')
  if (!last) return null
  return { type: last.type, at: last.at }
}

/**
 * Build the board snapshot from connected evidence only.
 *
 * @param spaces persisted spaces (binding info for display grouping)
 * @param intakes intake (takeover) records — the ONLY row source; ordinary DSH sessions never appear
 * @param executions persisted execution seat records
 * @param capacitySnapshot live backfill snapshot { capacity, occupied } or null when the capacity entry is absent
 * @param sessionStates Map sessionId -> { status, model } for native sessions registered this run, or null when unavailable
 * @param nowMs current time in ms
 * @param seatExecutions FULL execution records for the occupancy fallback. Archived
 *               or removed spaces stay in this list: a hidden space never releases
 *               its real held seats. Defaults to `executions`.
 * @param seatParticipations FULL participation records for the occupancy fallback.
 *               Defaults to `participations`. Hidden spaces never leak into rows.
 */
export function boardQueueOf(intakes, executions, sources = {}) {
  const executionByKey = new Map()
  const executionByScopedKey = new Map()
  const executionByUnscopedKey = new Map()
  for (const record of executions) {
    const key = String(record.issueKey)
    executionByKey.set(key, record)
    if (nonEmptyText(record.spaceId) !== null) executionByScopedKey.set(spaceIssueId(record.spaceId, key), record)
    else executionByUnscopedKey.set(key, record)
  }
  const executionFor = (spaceId, key) => executionByScopedKey.get(spaceIssueId(spaceId, key)) ?? executionByUnscopedKey.get(key) ?? null
  const statusByKey = new Map()
  const statusByScopedKey = new Map()
  for (const record of intakes) {
    const key = `${record.repoKey}#${record.number}`
    const status = deriveStatus(record, executionFor(record.spaceId, key), sources)
    statusByKey.set(key, status)
    statusByScopedKey.set(spaceIssueId(record.spaceId, key), status)
  }
  const waitingStatuses = new Set(['queued', 'pending', 'taken-over'])
  const entries = collectReadyQueue(intakes, {
    ...sources, executionOf: (repoKey, number) => executionByKey.get(`${repoKey}#${number}`),
  })
  const queue = partitionReadyQueue(entries.filter(entry => waitingStatuses.has(statusByKey.get(entry.key))))
  const queueByKey = new Map()
  for (const partition of ['dispatchable', 'waitingAuthorization', 'held']) {
    for (const entry of queue[partition]) {
      queueByKey.set(entry.key, { ...entry, partition })
      if (entry.startRequested && statusByKey.get(entry.key) === 'taken-over') {
        statusByKey.set(entry.key, 'queued')
        for (const record of intakes) {
          const key = `${record.repoKey}#${record.number}`
          if (key === entry.key && statusByScopedKey.get(spaceIssueId(record.spaceId, key)) === 'taken-over') {
            statusByScopedKey.set(spaceIssueId(record.spaceId, key), 'queued')
          }
        }
      }
    }
  }
  return { executionByKey, executionFor, statusByKey, statusByScopedKey, queue, queueByKey }
}

export function buildBoardSnapshot({ spaces = [], intakes = [], executions = [], capacitySnapshot = null, sessionStates = null, nowMs = Date.now(), supervisionStatus = null, seatExecutions = null, seatParticipations = null, exclusiveResourceStore = null, isSessionWaiting = null, isExcludedSession = null, isParticipantHeld = null, occupancyUnknown = false, queueSources = {}, reviews = [], executionPrs = [], pendingItems = [], participations = [], workRecords = [], canActSpace = null } = {}) {
  const now = new Date(nowMs)
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const { executionFor, statusByScopedKey, queue, queueByKey } = boardQueueOf(intakes, executions, queueSources)

  const live = sessionStates instanceof Map
  const pendingByKey = userPendingBySpaceIssue(pendingItems)
  const rows = []
  const cancelledRows = []
  const userTodos = []
  const seenTodoKeys = new Set()
  const suppressedItems = []
  const suppressed = { deferred: 0, deviceQueue: 0, internalRework: 0, queued: 0 }
  const cancelledRoots = new Set(intakes.filter(r => r.scope?.state === 'cancelled')
    .map(r => spaceIssueId(r.spaceId, `${r.repoKey}#${r.number}`)))
  let completedToday = 0
  for (const record of intakes) {
    const key = `${record.repoKey}#${record.number}`
    const scopedId = spaceIssueId(record.spaceId, key)
    const execution = executionFor(record.spaceId, key)
    const seat = latestSeatOf(execution)
    const queueEntry = queueByKey.get(key) ?? null
    const status = statusByScopedKey.get(scopedId)
    const visibleStatus = displayStatus(status, record, execution)
    // Completion evidence: a verifiably CLOSED issue (checked via the GitHub
    // state recorded at intake) with its occurrence time. A settled/released
    // seat only proves the round stopped and never counts here.
    if (record?.issueState === 'CLOSED' && record.scope?.state !== 'cancelled') {
      const closedAt = Date.parse(record.issueClosedAt)
      if (!Number.isFinite(closedAt)) completedToday = null
      else if (completedToday !== null && closedAt >= dayStart && closedAt <= nowMs) completedToday += 1
    }
    const rootKey = rootKeyOf(record)
    const lineage = Array.isArray(execution?.sessions) ? execution.sessions : []
    const stateOf = id => (live ? sessionStates.get(id) ?? null : null)
    const currentState = execution?.sessionId ? stateOf(execution.sessionId) : null
    const active = live ? lineage.filter(entry => { const state = stateOf(entry.sessionId); return state !== null && state.status !== 'idle' }).length : null
    const participationEntry = participationFor(participations, record.spaceId, key)
    const waiting = execution?.safeWait
    // A participant's automatic wait must not hide a separate question for the user.
    const resourceQueued = !pendingByKey.get(scopedId)?.length && (
      (waiting?.kind === RESOURCE_WAIT_KIND && waiting.active === true)
      || (status !== 'waiting-input' && Array.isArray(participationEntry?.assignments) && participationEntry.assignments.some(a =>
        a?.status !== 'cancelled' && a?.waitState === 'waiting' && a.resourceWait?.kind === RESOURCE_WAIT_KIND && a.resourceWait.active === true))
    )
    const parentStopped = record.parentKey && cancelledRoots.has(spaceIssueId(record.spaceId, record.parentKey)) && status !== 'closed'
    const suppression = parentStopped && seat?.status !== 'held'
      ? { code: 'deferred', detail: '主单已取消，子单保留，暂停新派发与继续' }
      : suppressionOf(record, execution, queueEntry, status, resourceQueued)
    const deferred = suppression?.code === 'deferred' || record?.hold?.active === true || nonEmptyText(record?.queue?.hold) !== null || record?.deferred === true || record?.deferred?.active === true
    const actionable = ACTIONABLE.has(status) && suppression === null
    const latestReview = Array.isArray(reviews) ? reviews.findLast(item => item?.spaceId === record.spaceId && item?.issueKey === key) : null
    const review = reviewSummaryOf(latestReview)
    const controls = controlsOf({ record, execution, seat, deferred, canActSpace })
    if (parentStopped) controls.continue = { allowed: false, reason: suppression?.detail ?? '主单已取消' }
    const manager = managerSessionOf(record)
    const checklist = checklistSummaryOf(typeof record?.bodyExcerpt === 'string' && record.bodyExcerpt.trim() !== '' ? { excerpt: record.bodyExcerpt, truncated: record.bodyTruncated === true } : null)
    const progress = progressOf(record)
    const scopedWorkRecords = workRecordsForIssue(workRecords, record.spaceId, key)
    const participation = summarizeParticipation(participationEntry, { spaceId: record.spaceId, issueKey: key, execution, sessionStates })
    const nextSteps = nextStepsOf({ workRecords: scopedWorkRecords, participation, blockers: null, review })
    const delivery = boardDeliveryOf(executionPrs, review, record, key)
    const failure = preparationFailure(record, execution)
    const row = {
      key,
      spaceId: record.spaceId,
      spaceName: record.spaceName ?? null,
      // Iteration identity: the trusted full root issue key from the persisted
      // plan tree, null for standalone issues without a plan.
      iteration: rootKey,
      repoKey: record.repoKey,
      host: record.host ?? null,
      owner: record.owner ?? null,
      repo: record.repo ?? null,
      number: record.number,
      title: record.title,
      url: record.url,
      issueState: record.issueState ?? null,
      status: visibleStatus,
      currentWork: parentStopped && seat?.status !== 'held' ? { code: 'held', reason: suppression.detail } : failure ? { code: 'preparation-failed', reason: failure.code } : currentWorkOf(visibleStatus, execution, queueEntry, record, latestReview),
      progress,
      document: {
        checklist,
        plan: progress ? { ready: progress.ready, included: progress.included, source: 'saved-plan-snapshot', representsCompletion: false } : null,
      },
      // Execution model comes from the native registered session only; the
      // manager's startIntent/takeover model is never shown here.
      model: currentState?.model ?? null,
      members: { total: lineage.length, active, live },
      participation,
      nextSteps,
      delivery,
      runtime: runtimeOf(execution, seat, nowMs),
      latestProgress: latestProgressOf(record),
      takenOverAt: record?.takeover?.takenOverAt ?? null,
      queueRank: queueEntry?.partition === 'dispatchable' ? queueEntry.rank : null,
      queuePartition: queueEntry?.partition ?? null,
      actionable,
      suppressionReason: suppression?.code ?? null,
      review,
      controls,
      // T43b hand-off target: the space manager session claimed at takeover, or
      // null when no trusted target exists. Derived from persisted evidence only.
      manager,
      coordinationSession: summarizeCoordinationSession(record, intakes),
      // T43c board controls (停止/继续) act on the native session only; the row
      // exposes these evidence fields so the UI can render the two controls.
      // Still read-only: nothing here is written by the board itself.
      sessionId: execution?.sessionId ?? null,
      seat: seat?.status ?? null,
      manualGate: execution?.manualGate ?? null,
      // A requested/delivered board continue means a user-initiated round may
      // still be in flight even when no seat is held (T43c race window).
      boardContinue: execution?.boardContinue ?? null,
    }
    if (appendCancelledRows(cancelledRows, row, record)) continue
    rows.push(row)
    const hardSuppressed = suppression?.code === 'deferred' || suppression?.code === 'device-queue'
    const pendingMatches = status === 'closed' ? [] : (pendingByKey.get(scopedId) ?? [])
    const todoEvidence = (status === 'closed' || hardSuppressed) ? null : todoFromEvidence(record, execution, status, pendingMatches, failure)
    if (hardSuppressed) {
      if (suppression.code === 'deferred') suppressed.deferred += 1
      else suppressed.deviceQueue += 1
      suppressedItems.push({ spaceId: record.spaceId, key, number: record.number, title: record.title, url: record.url, reason: suppression.code, detail: suppression.detail })
    } else if (todoEvidence !== null) {
      if (!seenTodoKeys.has(scopedId)) {
        seenTodoKeys.add(scopedId)
        userTodos.push({
          key,
          repoKey: record.repoKey,
          number: record.number,
          spaceId: record.spaceId,
          spaceName: record.spaceName ?? null,
          status,
          classification: todoEvidence.classification,
          source: todoEvidence.source,
          pendingId: todoEvidence.pendingId,
          issue: { key, repoKey: record.repoKey, number: record.number, title: record.title, url: record.url },
          reason: todoEvidence.reason,
          impact: todoEvidence.impact,
          recommendation: todoEvidence.recommendation,
          sessionId: todoEvidence.sessionId,
          seat: seat?.status ?? null,
          manualGate: execution?.manualGate ?? null,
          boardContinue: execution?.boardContinue ?? null,
          manager,
          review,
          controls,
        })
      }
    } else if (suppression !== null) {
      if (suppression.code === 'internal-rework') suppressed.internalRework += 1
      else if (suppression.code === 'queued') suppressed.queued += 1
      suppressedItems.push({ spaceId: record.spaceId, key, number: record.number, title: record.title, url: record.url, reason: suppression.code, detail: suppression.detail })
    }
  }
  rows.sort((a, b) => (a.spaceId === b.spaceId
    ? a.iteration === b.iteration
      ? a.repoKey === b.repoKey ? a.number - b.number : String(a.repoKey).localeCompare(String(b.repoKey))
      : String(a.iteration ?? '').localeCompare(String(b.iteration ?? ''))
    : String(a.spaceId).localeCompare(String(b.spaceId))))

  let occupancy
  if (capacitySnapshot && Number.isSafeInteger(capacitySnapshot.occupied)) {
    occupancy = {
      occupied: capacitySnapshot.occupied,
      capacity: Number.isSafeInteger(capacitySnapshot.capacity) ? capacitySnapshot.capacity : null,
      paused: capacitySnapshot.paused === true,
      source: 'capacity',
    }
  } else if (occupancyUnknown === true) {
    occupancy = { occupied: null, capacity: null, paused: false, source: 'unknown' }
  } else {
    const fallbackParticipations = seatParticipations !== null
      ? listOfParticipations(seatParticipations)
      : listOfParticipations(participations)
    let activeResources = null
    let resourceReadable = true
    if (exclusiveResourceStore) {
      if (typeof exclusiveResourceStore.listActive !== 'function') {
        resourceReadable = false
      } else {
        try {
          const list = exclusiveResourceStore.listActive()
          if (Array.isArray(list)) activeResources = list
          else resourceReadable = false
        } catch {
          resourceReadable = false
        }
      }
    }
    if (!resourceReadable) {
      occupancy = { occupied: null, capacity: null, paused: false, source: 'unknown' }
    } else {
      const resourceView = activeResources ? { listActive: () => activeResources } : null
      const heldCheck = typeof isParticipantHeld === 'function'
        ? isParticipantHeld
        : (assignment, issueRecord) => hasParticipantResourceHold(assignment, {
            exclusiveResourceStore: resourceView,
            issueKey: issueRecord?.issueKey ?? null,
            spaceId: issueRecord?.spaceId ?? null,
          })
      const heldSeats = heldFromExecutions(seatExecutions ?? executions, {
        participations: fallbackParticipations,
        isSessionWaiting,
        isExcludedSession,
        isParticipantHeld: heldCheck,
      }).length
      occupancy = { occupied: heldSeats, capacity: null, paused: false, source: 'seats' }
    }
  }
  const knownStates = live ? [...sessionStates.values()] : []
  const activeMembers = {
    total: executions.reduce((sum, record) => sum + (Array.isArray(record.sessions) ? record.sessions.length : 0), 0),
    active: live ? [...new Set(executions.flatMap(record => (Array.isArray(record.sessions) ? record.sessions : []).map(entry => entry.sessionId)))].filter(id => { const state = sessionStates.get(id); return state !== undefined && state.status !== 'idle' }).length : null,
    live,
    registered: knownStates.length,
  }

  userTodos.sort((a, b) => (TODO_CLASS_ORDER[a.classification] ?? 9) - (TODO_CLASS_ORDER[b.classification] ?? 9) || String(a.spaceId).localeCompare(String(b.spaceId)) || String(a.key).localeCompare(String(b.key)))
  const suppressedTotal = suppressed.deferred + suppressed.deviceQueue + suppressed.internalRework + suppressed.queued

  return {
    generatedAt: now.toISOString(),
    spaces: spaces.map(space => ({ id: space.id, name: space.name, color: space.color ?? null, icon: space.icon ?? null, multiRepoMode: space.multiRepoMode === true })),
    rows,
    cancelledRows: cancelledRows.sort((a, b) =>
      String(b.cancelledAt ?? '').localeCompare(String(a.cancelledAt ?? ''))
      || String(b.adjustmentId ?? '').localeCompare(String(a.adjustmentId ?? ''))
      || String(a.historyKey ?? '').localeCompare(String(b.historyKey ?? ''))),
    userTodos,
    todoSummary: {
      userTodoCount: userTodos.length,
      suppressedTotal,
      suppressed,
    },
    suppressedItems,
    countBasis: COUNT_BASIS,
    supervision: supervisionStatus ?? { status: BOARD_SUPERVISION_UNAVAILABLE, label: '未接入', reason: 'no-production-service', detail: '生产监督服务未接入' },
    metrics: {
      occupancy,
      activeMembers,
      queue: { dispatchable: queue.dispatchable.length, waitingAuthorization: queue.waitingAuthorization.length, held: queue.held.length },
      pending: rows.filter(row => row.actionable).length,
      completedToday,
      supervision: supervisionStatus?.status ?? BOARD_SUPERVISION_UNAVAILABLE,
    },
  }
}

export default buildBoardSnapshot
