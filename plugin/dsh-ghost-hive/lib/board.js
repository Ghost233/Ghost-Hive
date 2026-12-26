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
import { collectReadyQueue, partitionReadyQueue } from './ready-queue.js'
import { recordHasObservedDelivery, recordHasUnknownDelivery, releasesSeat, hasRejectedDelivery } from './scheduler.js'
import { heldFromExecutions } from './capacity.js'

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

function currentWorkOf(status, execution, queueEntry) {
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
    case 'settled': return { code: 'settled' }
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
 */
export function boardQueueOf(intakes, executions, sources = {}) {
  const executionByKey = new Map(executions.map(record => [String(record.issueKey), record]))
  const statusByKey = new Map(intakes.map(record => {
    const key = `${record.repoKey}#${record.number}`
    return [key, deriveStatus(record, executionByKey.get(key), sources)]
  }))
  const waitingStatuses = new Set(['queued', 'pending', 'taken-over'])
  const entries = collectReadyQueue(intakes, {
    ...sources, executionOf: (repoKey, number) => executionByKey.get(`${repoKey}#${number}`),
  })
  const queue = partitionReadyQueue(entries.filter(entry => waitingStatuses.has(statusByKey.get(entry.key))))
  const queueByKey = new Map()
  for (const partition of ['dispatchable', 'waitingAuthorization', 'held']) {
    for (const entry of queue[partition]) {
      queueByKey.set(entry.key, { ...entry, partition })
      if (entry.startRequested && statusByKey.get(entry.key) === 'taken-over') statusByKey.set(entry.key, 'queued')
    }
  }
  return { executionByKey, statusByKey, queue, queueByKey }
}

export function buildBoardSnapshot({ spaces = [], intakes = [], executions = [], capacitySnapshot = null, sessionStates = null, nowMs = Date.now(), supervisionStatus = null, seatExecutions = null, queueSources = {} } = {}) {
  const now = new Date(nowMs)
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const { executionByKey, statusByKey, queue, queueByKey } = boardQueueOf(intakes, executions, queueSources)

  const live = sessionStates instanceof Map
  const rows = []
  let completedToday = 0
  for (const record of intakes) {
    const key = `${record.repoKey}#${record.number}`
    const execution = executionByKey.get(key) ?? null
    const seat = latestSeatOf(execution)
    const queueEntry = queueByKey.get(key) ?? null
    const status = statusByKey.get(key)
    // Completion evidence: a verifiably CLOSED issue (checked via the GitHub
    // state recorded at intake) with its occurrence time. A settled/released
    // seat only proves the round stopped and never counts here.
    if (record?.issueState === 'CLOSED') {
      const closedAt = Date.parse(record.issueClosedAt)
      if (!Number.isFinite(closedAt)) completedToday = null
      else if (completedToday !== null && closedAt >= dayStart && closedAt <= nowMs) completedToday += 1
    }
    const rootKey = rootKeyOf(record)
    const lineage = Array.isArray(execution?.sessions) ? execution.sessions : []
    const stateOf = id => (live ? sessionStates.get(id) ?? null : null)
    const currentState = execution?.sessionId ? stateOf(execution.sessionId) : null
    const active = live ? lineage.filter(entry => { const state = stateOf(entry.sessionId); return state !== null && state.status !== 'idle' }).length : null
    const actionable = ACTIONABLE.has(status)
    rows.push({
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
      status,
      currentWork: currentWorkOf(status, execution, queueEntry),
      progress: progressOf(record),
      // Execution model comes from the native registered session only; the
      // manager's startIntent/takeover model is never shown here.
      model: currentState?.model ?? null,
      members: { total: lineage.length, active, live },
      runtime: runtimeOf(execution, seat, nowMs),
      latestProgress: latestProgressOf(record),
      takenOverAt: record?.takeover?.takenOverAt ?? null,
      queueRank: queueEntry?.partition === 'dispatchable' ? queueEntry.rank : null,
      queuePartition: queueEntry?.partition ?? null,
      actionable,
      // T43b hand-off target: the space manager session claimed at takeover, or
      // null when no trusted target exists. Derived from persisted evidence only.
      manager: managerSessionOf(record),
      // T43c board controls (停止/继续) act on the native session only; the row
      // exposes these evidence fields so the UI can render the two controls.
      // Still read-only: nothing here is written by the board itself.
      sessionId: execution?.sessionId ?? null,
      seat: seat?.status ?? null,
      manualGate: execution?.manualGate ?? null,
      // A requested/delivered board continue means a user-initiated round may
      // still be in flight even when no seat is held (T43c race window).
      boardContinue: execution?.boardContinue ?? null,
    })
  }
  rows.sort((a, b) => (a.spaceId === b.spaceId
    ? a.iteration === b.iteration
      ? a.repoKey === b.repoKey ? a.number - b.number : String(a.repoKey).localeCompare(String(b.repoKey))
      : String(a.iteration ?? '').localeCompare(String(b.iteration ?? ''))
    : String(a.spaceId).localeCompare(String(b.spaceId))))

  const heldSeats = heldFromExecutions(seatExecutions ?? executions).length
  const occupancy = capacitySnapshot && Number.isSafeInteger(capacitySnapshot.occupied)
    ? { occupied: capacitySnapshot.occupied, capacity: Number.isSafeInteger(capacitySnapshot.capacity) ? capacitySnapshot.capacity : null, paused: capacitySnapshot.paused === true, source: 'capacity' }
    : { occupied: heldSeats, capacity: null, paused: false, source: 'seats' }
  const knownStates = live ? [...sessionStates.values()] : []
  const activeMembers = {
    total: executions.reduce((sum, record) => sum + (Array.isArray(record.sessions) ? record.sessions.length : 0), 0),
    active: live ? [...new Set(executions.flatMap(record => (Array.isArray(record.sessions) ? record.sessions : []).map(entry => entry.sessionId)))].filter(id => { const state = sessionStates.get(id); return state !== undefined && state.status !== 'idle' }).length : null,
    live,
    registered: knownStates.length,
  }

  return {
    generatedAt: now.toISOString(),
    spaces: spaces.map(space => ({ id: space.id, name: space.name, color: space.color ?? null, icon: space.icon ?? null, multiRepoMode: space.multiRepoMode === true })),
    rows,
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
