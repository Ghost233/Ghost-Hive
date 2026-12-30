// Global capacity and dynamic backfill for Ghost Hive (T20b).
// Every Hive space shares one seat pool. A seat is an explicit lease: occupancy
// comes only from held seats, never from an agent being idle, and lowering the
// limit never preempts running work. This module plans; the durable seat record
// stays in the execution store.

// Issue #218 separates global development and review/adjudication capacity.
export const DEFAULT_DEVELOPMENT_CAPACITY = 4
export const DEFAULT_REVIEW_CAPACITY = 2
export const DEFAULT_CAPACITY = DEFAULT_DEVELOPMENT_CAPACITY
export const MAX_CAPACITY = 10000

export class CapacityError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'CapacityError'
    this.code = code
  }
}

export function normalizeCapacity(value, fallback = DEFAULT_CAPACITY) {
  if (value === undefined || value === null) return fallback
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_CAPACITY) {
    throw new CapacityError('CAPACITY_INVALID', '容量必须是 0 到 ' + MAX_CAPACITY + ' 的整数：' + String(value))
  }
  return value
}

export function normalizeReviewCapacity(value) {
  return normalizeCapacity(value, DEFAULT_REVIEW_CAPACITY)
}

function textOf(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function issueKeyOf(entry) {
  return textOf(entry?.issueKey) ?? textOf(entry?.key)
}

function resourcesOf(entry) {
  const list = Array.isArray(entry?.resources) ? entry.resources : []
  return [...new Set(list.map(textOf).filter(Boolean))]
}

const WAITING_OR_SLEEPING_STATUSES = new Set(['sleeping', 'dormant', 'waiting'])
const ACTIVE_PARTICIPANT_STATUSES = new Set(['assigned', 'dispatching', 'dispatch-unknown'])

/** Unknown delivery receipts always keep their seat conservatively and block re-dispatch. */
export function hasUnknownDeliveryReceipt(record) {
  return Array.isArray(record?.deliveries) && record.deliveries.some(delivery => delivery?.status === 'unknown')
}

/**
 * Pure waiting-input means the runtime gate explicitly proved pending input
 * with NO running work (no active turn/root/child/job/compaction/queue) and NO
 * unknown delivery receipt. Never release by the waiting-input label alone.
 */
export function isPureWaitingExecution(record) {
  if (!record || record.status !== 'waiting-input') return false
  if (hasUnknownDeliveryReceipt(record)) return false
  if (record.running === true || record.runningWork === true) return false
  return record.pureWaitingInput === true
}

function isWaitingOrSleeping(entry, statusValue, isSessionWaiting, issueKey) {
  if (statusValue === 'waiting-verification' || entry?.status === 'dispatching' || entry?.status === 'dispatch-unknown' || hasUnknownDeliveryReceipt(entry)) {
    return false
  }
  if (entry?.running === true || entry?.runningWork === true) return false
  if (statusValue === 'waiting-input') {
    return entry?.pureWaitingInput === true
  }
  if (WAITING_OR_SLEEPING_STATUSES.has(statusValue)) return true
  if (entry?.safeWait?.active === true) return true
  if (entry?.registeredWait?.active === true) return true
  const sessionId = textOf(entry?.sessionId)
  return Boolean(sessionId && typeof isSessionWaiting === 'function' && isSessionWaiting(sessionId, entry, issueKey) === true)
}

export function leaseOccupancyKey(lease) {
  const sessionId = textOf(lease?.sessionId)
  if (sessionId) return 'session:' + sessionId
  const issueKey = issueKeyOf(lease)
  return issueKey ? 'issue:' + issueKey : null
}

/**
 * Deduplicate held leases by active sessionId when present (falling back to
 * issueKey for legacy seat-only records), merging exclusive resources.
 */
export function uniqueHeldLeases(held) {
  const unique = new Map()
  for (const lease of Array.isArray(held) ? held : []) {
    const key = leaseOccupancyKey(lease)
    const issueKey = issueKeyOf(lease)
    if (!key || !issueKey) continue
    const resources = resourcesOf(lease)
    const existing = unique.get(key)
    if (existing) {
      const merged = [...new Set([...existing.resources, ...resources])]
      existing.resources = merged
      continue
    }
    unique.set(key, {
      ...lease,
      issueKey,
      sessionId: textOf(lease?.sessionId),
      resources,
    })
  }
  return unique
}

/**
 * Held seats from persisted execution records (plus optional formal
 * participation records): only active non-waiting, non-sleeping sessions count,
 * review/adjudication sessions are excluded, and multiple issues sharing one
 * session occupy exactly one slot.
 */
export function heldFromExecutions(executions, { participations = [], isSessionWaiting = null, isExcludedSession = null, isParticipantHeld = null } = {}) {
  const raw = []
  for (const record of Array.isArray(executions) ? executions : []) {
    const seat = record?.seats?.at(-1)
    const issueKey = textOf(record?.issueKey)
    if (!issueKey || seat?.status !== 'held') continue
    if (isWaitingOrSleeping(record, record?.status, isSessionWaiting, issueKey)) continue
    const sessionId = textOf(record?.sessionId)
    if (sessionId && typeof isExcludedSession === 'function' && isExcludedSession(sessionId) === true) continue
    raw.push({
      leaseId: textOf(seat.id),
      slotId: textOf(seat.slotId),
      issueKey,
      spaceId: textOf(record.spaceId),
      sessionId,
      kind: 'execution',
      resources: resourcesOf(seat),
    })
  }
  for (const issueRecord of Array.isArray(participations) ? participations : []) {
    const issueKey = textOf(issueRecord?.issueKey)
    if (!issueKey) continue
    const spaceId = textOf(issueRecord?.spaceId)
    for (const assignment of Array.isArray(issueRecord?.assignments) ? issueRecord.assignments : []) {
      if (assignment?.kind !== 'participant') continue
      const active = ACTIVE_PARTICIPANT_STATUSES.has(assignment?.status)
      const retained = !active
        && (assignment?.status === 'reported' || assignment?.status === 'waiting')
        && typeof isParticipantHeld === 'function'
        && isParticipantHeld(assignment, issueRecord) === true
      if (!active && !retained) continue
      const sessionId = textOf(assignment?.sessionId)
      if (!sessionId) continue
      if (!retained && isWaitingOrSleeping(assignment, assignment?.waitState, isSessionWaiting, issueKey)) continue
      if (typeof isExcludedSession === 'function' && isExcludedSession(sessionId) === true) continue
      const assignmentId = textOf(assignment?.assignmentId) ?? sessionId
      raw.push({
        leaseId: assignmentId,
        slotId: 'participant-' + assignmentId,
        issueKey,
        spaceId,
        sessionId,
        kind: 'participant',
        resources: [],
      })
    }
  }
  return [...uniqueHeldLeases(raw).values()]
}

/**
 * Why a candidate may not take a seat, or null. Readiness, authorization and
 * dependency release are explicit controlled fields from the ready queue; issue
 * titles or bodies can never grant them, and a hold always wins.
 */
function candidateGate(candidate) {
  if (candidate?.ready !== true) return 'not-ready'
  if (textOf(candidate?.holdReason)) return 'held'
  if (candidate?.authorized === false || candidate?.startRequested === false) return 'unauthorized'
  if (candidate?.dependenciesReady === false || (candidate?.dependenciesMissing?.length ?? 0) > 0) return 'dependencies'
  // Only the authorized queue's explicit confirmation may grant a seat. A bare
  // start intent or an object that merely lacks a field is never ready.
  if (candidate?.dispatchable !== true) return 'unauthorized'
  return null
}

/**
 * Grant seats to the highest-ordered eligible candidates. The caller passes the
 * one global ready order; this function never reorders and never reserves a
 * seat per space or repository. One issue holds at most one seat, a resource
 * conflict skips only that item, and a release backfills exactly as many items
 * as are free.
 */
export function planCapacity({ capacity = DEFAULT_CAPACITY, held = [], candidates = [] } = {}) {
  const seats = normalizeCapacity(capacity)
  const occupiedByKey = uniqueHeldLeases(held)
  const owners = new Map()
  const seatedIssues = new Set()
  const seatedSessions = new Set()
  for (const lease of occupiedByKey.values()) {
    seatedIssues.add(lease.issueKey)
    if (lease.sessionId) seatedSessions.add(lease.sessionId)
    for (const resource of lease.resources) if (!owners.has(resource)) owners.set(resource, lease.issueKey)
  }
  const occupied = occupiedByKey.size
  const free = Math.max(0, seats - occupied)
  const granted = []
  const skipped = []
  const covered = []
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    const issueKey = issueKeyOf(candidate)
    const sessionId = textOf(candidate?.sessionId)
    const base = { key: textOf(candidate?.key) ?? issueKey, issueKey, spaceId: textOf(candidate?.spaceId) }
    if (!issueKey) {
      skipped.push({ ...base, reason: 'invalid', detail: '缺少工单键' })
      continue
    }
    const gate = candidateGate(candidate)
    if (gate) {
      skipped.push({ ...base, reason: gate })
      continue
    }
    const collaborationOf = textOf(candidate?.collaborationOf)
    if (seatedIssues.has(issueKey) || (collaborationOf && seatedIssues.has(collaborationOf))) {
      covered.push({ ...base, covers: seatedIssues.has(issueKey) ? issueKey : collaborationOf })
      continue
    }
    if (sessionId && seatedSessions.has(sessionId)) {
      covered.push({ ...base, covers: sessionId })
      continue
    }
    const resources = resourcesOf(candidate)
    const conflict = resources.find(resource => owners.has(resource))
    if (conflict) {
      skipped.push({ ...base, reason: 'exclusive', detail: '独占资源 ' + conflict + ' 已被 ' + owners.get(conflict) + ' 占用' })
      continue
    }
    if (granted.length >= free) {
      skipped.push({ ...base, reason: 'capacity', detail: '已占 ' + (occupied + granted.length) + '/' + seats + ' 席' })
      continue
    }
    const slot = {
      slotId: textOf(candidate?.slotId) ?? ('slot-' + issueKey),
      status: 'granted',
      spaceId: base.spaceId,
      issueKey,
      ...(sessionId ? { sessionId } : {}),
      resources,
      expiresAt: null,
    }
    granted.push({ ...candidate, key: base.key, issueKey, spaceId: base.spaceId, slot })
    seatedIssues.add(issueKey)
    if (sessionId) seatedSessions.add(sessionId)
    for (const resource of resources) if (!owners.has(resource)) owners.set(resource, issueKey)
  }
  return {
    capacity: seats,
    occupied,
    free,
    inUse: occupied + granted.length,
    remaining: Math.max(0, seats - occupied - granted.length),
    backfilled: granted.length,
    held: [...occupiedByKey.values()],
    granted,
    skipped,
    covered,
  }
}

/**
 * Scheduler view over the durable execution seats. A capacity change moves only
 * the limit: held seats keep running and are released by their own lifecycle.
 */
export function openCapacityLedger({ executionStore, capacity = DEFAULT_CAPACITY } = {}) {
  if (!executionStore || typeof executionStore.list !== 'function') {
    throw new CapacityError('EXECUTION_STORE_REQUIRED', '容量台账需要执行登记存储。')
  }
  let limit = normalizeCapacity(capacity)
  const held = () => heldFromExecutions(executionStore.list())
  const snapshot = () => {
    const leases = held()
    return { capacity: limit, occupied: leases.length, free: Math.max(0, limit - leases.length), held: leases }
  }
  return {
    get capacity() { return limit },
    setCapacity(next) {
      limit = normalizeCapacity(next)
      return snapshot()
    },
    held,
    snapshot,
    plan(candidates) {
      return planCapacity({ capacity: limit, held: held(), candidates })
    },
  }
}
