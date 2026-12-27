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

/**
 * Held seats from persisted execution records: only the latest seat, only while
 * held. Resources travel with the seat so exclusive conflicts are explicit.
 */
export function heldFromExecutions(executions) {
  const held = []
  for (const record of Array.isArray(executions) ? executions : []) {
    const seat = record?.seats?.at(-1)
    const issueKey = textOf(record?.issueKey)
    if (!issueKey || seat?.status !== 'held') continue
    held.push({
      leaseId: textOf(seat.id),
      slotId: textOf(seat.slotId),
      issueKey,
      spaceId: textOf(record.spaceId),
      resources: resourcesOf(seat),
    })
  }
  return held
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
  const occupiedByIssue = new Map()
  for (const lease of Array.isArray(held) ? held : []) {
    const issueKey = issueKeyOf(lease)
    if (!issueKey || occupiedByIssue.has(issueKey)) continue
    occupiedByIssue.set(issueKey, { ...lease, issueKey, resources: resourcesOf(lease) })
  }
  const owners = new Map()
  for (const [issueKey, lease] of occupiedByIssue) {
    for (const resource of lease.resources) if (!owners.has(resource)) owners.set(resource, issueKey)
  }
  const occupied = occupiedByIssue.size
  const free = Math.max(0, seats - occupied)
  const granted = []
  const skipped = []
  const covered = []
  const seated = new Set(occupiedByIssue.keys())
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    const issueKey = issueKeyOf(candidate)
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
    if (seated.has(issueKey) || (collaborationOf && seated.has(collaborationOf))) {
      covered.push({ ...base, covers: seated.has(issueKey) ? issueKey : collaborationOf })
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
      resources,
      expiresAt: null,
    }
    granted.push({ ...candidate, key: base.key, issueKey, spaceId: base.spaceId, slot })
    seated.add(issueKey)
    for (const resource of resources) if (!owners.has(resource)) owners.set(resource, issueKey)
  }
  return {
    capacity: seats,
    occupied,
    free,
    inUse: occupied + granted.length,
    remaining: Math.max(0, seats - occupied - granted.length),
    backfilled: granted.length,
    held: [...occupiedByIssue.values()],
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
