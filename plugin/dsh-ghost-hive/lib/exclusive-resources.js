// Host-wide cross-space exclusive resource coordination ledger (#267).
// Coordinates acquire, query, release, fair waiting and backfill across all
// Hive spaces on one Host without becoming a device-management platform,
// polling models, or supervising external tools.
//
// Extension seams preserved for downstream work:
// - resourceIds is always a canonical sorted unique array (#268 atomic group acquisition).
// - holdState ('active' | 'manual-hold'), holdReason, holdSince and recovery carry non-preemptable holds (#269).
// - No timeout-based forced preemption; release and recovery default to preserveData=true.
import { randomUUID } from 'node:crypto'
import { openReceiptFile } from './receipt-file.js'

export class ExclusiveResourceError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ExclusiveResourceError'
    this.code = code
  }
}

export const RESOURCE_WAIT_KIND = 'resource'

export function hasUnknownResourceWakeReceipt(assignment) {
  const receipts = assignment?.resourceWakeReceipts
  return Boolean(receipts && typeof receipts === 'object'
    && Object.values(receipts).some(receipt => !['delivered', 'rejected'].includes(receipt?.status)))
}

export function hasActiveResourceWait(assignment) {
  const wait = assignment?.resourceWait
  return Boolean(wait?.active === true || (wait?.resolvedAt && !wait.consumedAt))
}

export function hasParticipantResourceHold(assignment, { exclusiveResourceStore = null, issueKey = null, spaceId = null, includeWaiting = false } = {}) {
  if (hasUnknownResourceWakeReceipt(assignment)) return true
  if (!exclusiveResourceStore || typeof exclusiveResourceStore.listActive !== 'function') return false
  const sessionId = assignment?.sessionId
  if (!nonEmptyString(sessionId)) return false
  let resources
  try {
    resources = exclusiveResourceStore.listActive()
  } catch {
    // Fail closed when the resource ledger cannot be read.
    return true
  }
  const assignmentId = nonEmptyString(assignment?.assignmentId) ? assignment.assignmentId : null
  return resources.some(entry =>
    entry.sessionId === sessionId
    && (!issueKey || entry.issueKey === issueKey)
    && (!spaceId || entry.spaceId === spaceId)
    && entry.ownerKind !== 'execution'
    && (!entry.assignmentId || !assignmentId || entry.assignmentId === assignmentId)
    && (entry.status === 'held' || (includeWaiting && entry.status === 'waiting')))
}

const ENTRY_STATUS = new Set(['held', 'waiting', 'released', 'cancelled'])
const HOLD_STATE = new Set(['active', 'manual-hold'])
const RECOVERY_STATE = new Set(['protected', 'blocked', 'recovered'])
const OWNER_KINDS = new Set(['execution', 'participant'])
const SCHEME_PREFIX_RE = /^([A-Za-z][A-Za-z0-9+._-]*):(.*)$/
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const MAX_RESOURCE_ID_LENGTH = 200

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function optionalText(value, maxLen = 500) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed.slice(0, maxLen)
}

function normalizePriority(value) {
  if (value === undefined || value === null) return 0
  if (!Number.isSafeInteger(value) || value < 0 || value > 1_000_000) {
    throw new ExclusiveResourceError('RESOURCE_PRIORITY_INVALID', '优先级必须是 0 到 1000000 的整数。')
  }
  return value
}

function normalizeExplicitOrder(value) {
  if (value === undefined || value === null) return null
  if (!Number.isSafeInteger(value) || value < 0 || value > 1_000_000) {
    throw new ExclusiveResourceError('RESOURCE_ORDER_INVALID', '指定顺序必须是 0 到 1000000 的整数。')
  }
  return value
}

/**
 * Canonical host-wide stable resource identifier. Never prefixed by spaceId so
 * two spaces on the same Host serialize on the exact same physical device.
 * Lowercases an optional scheme prefix (e.g. Android:RF8M123 -> android:RF8M123)
 * while preserving the case of the device identifier itself.
 */
export function normalizeResourceId(raw) {
  if (typeof raw !== 'string') {
    throw new ExclusiveResourceError('RESOURCE_ID_INVALID', '独占资源标识必须是非空字符串。')
  }
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.length > MAX_RESOURCE_ID_LENGTH || CONTROL_CHAR_RE.test(trimmed)) {
    throw new ExclusiveResourceError('RESOURCE_ID_INVALID', '独占资源标识无效：不能为空、超长或包含控制字符。')
  }
  const match = SCHEME_PREFIX_RE.exec(trimmed)
  if (match) {
    const rest = match[2].trim()
    if (rest === '') {
      throw new ExclusiveResourceError('RESOURCE_ID_INVALID', '独占资源标识缺少设备编号：' + trimmed)
    }
    return match[1].toLowerCase() + ':' + rest
  }
  return trimmed
}

/** Canonical unique sorted array of resource IDs (seam for #268 multi-resource groups). */
export function normalizeResourceIds(input) {
  const list = Array.isArray(input) ? input : [input]
  if (list.length === 0) {
    throw new ExclusiveResourceError('RESOURCE_ID_INVALID', '至少需要一个独占资源标识。')
  }
  return [...new Set(list.map(normalizeResourceId))].sort()
}

function sameResourceSet(left, right) {
  return left.length === right.length && left.every((id, index) => id === right[index])
}

function resolveRequestedResourceIds({ resourceId, resourceIds: rawIds }) {
  const hasSingle = resourceId !== undefined && resourceId !== null
  const hasGroup = rawIds !== undefined && rawIds !== null
  if (hasSingle && hasGroup) {
    throw new ExclusiveResourceError('RESOURCE_ID_INVALID', '请勿同时提供 resourceId 和 resourceIds。')
  }
  if (!hasSingle && !hasGroup) {
    throw new ExclusiveResourceError('RESOURCE_ID_INVALID', '至少需要一个独占资源标识。')
  }
  return normalizeResourceIds(hasGroup ? rawIds : resourceId)
}

function resolveOptionalResourceFilter({ resourceId, resourceIds: rawIds }) {
  const hasGroup = rawIds !== undefined && rawIds !== null
  const hasSingle = resourceId !== undefined && resourceId !== null && (typeof resourceId !== 'string' || resourceId.trim() !== '')
  if (hasSingle && hasGroup) {
    throw new ExclusiveResourceError('RESOURCE_ID_INVALID', '请勿同时提供 resourceId 和 resourceIds。')
  }
  if (hasGroup) return { mode: 'group', ids: normalizeResourceIds(rawIds) }
  if (hasSingle) return { mode: 'single', ids: [normalizeResourceId(resourceId)] }
  return { mode: 'none', ids: null }
}

function matchesExpected(entry, expected) {
  if (!expected) return true
  if (entry.spaceId !== expected.spaceId) return false
  if (entry.issueKey !== expected.issueKey) return false
  if (entry.sessionId !== expected.sessionId) return false
  if (!sameResourceSet(entry.resourceIds, expected.resourceIds ?? [])) return false
  if ((entry.holdState ?? 'active') !== (expected.holdState ?? 'active')) return false
  if ((entry.holdSince ?? null) !== (expected.holdSince ?? null)) return false
  if (expected.readySequence !== undefined && entry.readySequence !== expected.readySequence) return false
  if (expected.acquiredAt !== undefined && (entry.acquiredAt ?? null) !== (expected.acquiredAt ?? null)) return false
  return true
}

/**
 * Deterministic fair queue order across spaces:
 * 1) explicit priority descending (>0 beats ordinary 0)
 * 2) explicit order ascending (specified beats unspecified)
 * 3) durable monotonic readySequence ascending (FIFO across spaces)
 * 4) enqueuedAt ascending, then requestId ascending
 */
export function compareResourceWaiters(left, right) {
  const leftPriority = Number.isSafeInteger(left?.priority) ? left.priority : 0
  const rightPriority = Number.isSafeInteger(right?.priority) ? right.priority : 0
  if (leftPriority !== rightPriority) return rightPriority - leftPriority

  const leftOrder = Number.isSafeInteger(left?.explicitOrder) ? left.explicitOrder : Number.POSITIVE_INFINITY
  const rightOrder = Number.isSafeInteger(right?.explicitOrder) ? right.explicitOrder : Number.POSITIVE_INFINITY
  if (leftOrder !== rightOrder) return leftOrder - rightOrder

  const leftSeq = Number.isSafeInteger(left?.readySequence) ? left.readySequence : Number.MAX_SAFE_INTEGER
  const rightSeq = Number.isSafeInteger(right?.readySequence) ? right.readySequence : Number.MAX_SAFE_INTEGER
  if (leftSeq !== rightSeq) return leftSeq - rightSeq

  const leftAt = String(left?.enqueuedAt ?? '')
  const rightAt = String(right?.enqueuedAt ?? '')
  if (leftAt !== rightAt) return leftAt < rightAt ? -1 : 1

  const leftId = String(left?.requestId ?? '')
  const rightId = String(right?.requestId ?? '')
  return leftId === rightId ? 0 : (leftId < rightId ? -1 : 1)
}

function invalid(reason) {
  throw new ExclusiveResourceError('RESOURCE_STORE_INVALID', 'dsh-ghost-hive: invalid exclusive resource store (' + reason + ')')
}

function validateEntry(entry, index) {
  if (!entry || typeof entry !== 'object') invalid('entry ' + index)
  if (!nonEmptyString(entry.requestId)) invalid('entry ' + index + ' requestId')
  if (!Array.isArray(entry.resourceIds) || entry.resourceIds.length === 0 || entry.resourceIds.some(id => !nonEmptyString(id))) {
    invalid('entry ' + index + ' resourceIds')
  }
  if (!ENTRY_STATUS.has(entry.status)) invalid('entry ' + index + ' status')
  if (!HOLD_STATE.has(entry.holdState ?? 'active')) invalid('entry ' + index + ' holdState')
  if (!nonEmptyString(entry.spaceId)) invalid('entry ' + index + ' spaceId')
  if (!nonEmptyString(entry.issueKey)) invalid('entry ' + index + ' issueKey')
  if (!nonEmptyString(entry.sessionId)) invalid('entry ' + index + ' sessionId')
  if (entry.ownerKind !== undefined && entry.ownerKind !== null && !OWNER_KINDS.has(entry.ownerKind)) invalid('entry ' + index + ' ownerKind')
  if (entry.assignmentId !== undefined && entry.assignmentId !== null && !nonEmptyString(entry.assignmentId)) invalid('entry ' + index + ' assignmentId')
  if (!Number.isSafeInteger(entry.readySequence) || entry.readySequence < 1) invalid('entry ' + index + ' readySequence')
  if (!nonEmptyString(entry.enqueuedAt)) invalid('entry ' + index + ' enqueuedAt')
}

function validateDocument(document) {
  if (!document || document.version !== 1 || !Array.isArray(document.entries)) invalid('unsupported format')
  if (!Number.isSafeInteger(document.sequence) || document.sequence < 0) invalid('invalid sequence')
  const ids = new Set()
  const heldResources = new Set()
  for (let index = 0; index < document.entries.length; index += 1) {
    const entry = document.entries[index]
    validateEntry(entry, index)
    if (ids.has(entry.requestId)) invalid('duplicate requestId')
    ids.add(entry.requestId)
    if (entry.status === 'held') {
      for (const id of entry.resourceIds) {
        if (heldResources.has(id)) invalid('overlapping held resource ' + id)
        heldResources.add(id)
      }
    }
  }
  return document
}

function publicEntry(entry, position = null) {
  return {
    requestId: entry.requestId,
    resourceIds: [...entry.resourceIds],
    resourceId: entry.resourceIds[0],
    status: entry.status,
    holdState: entry.holdState ?? 'active',
    holdReason: entry.holdReason ?? null,
    holdSince: entry.holdSince ?? null,
    recovery: entry.recovery ? structuredClone(entry.recovery) : null,
    spaceId: entry.spaceId,
    issueKey: entry.issueKey,
    sessionId: entry.sessionId,
    ownerKind: entry.ownerKind ?? null,
    assignmentId: entry.assignmentId ?? null,
    reason: entry.reason ?? null,
    priority: entry.priority ?? 0,
    explicitOrder: entry.explicitOrder ?? null,
    readySequence: entry.readySequence,
    enqueuedAt: entry.enqueuedAt,
    acquiredAt: entry.acquiredAt ?? null,
    releasedAt: entry.releasedAt ?? null,
    releaseReason: entry.releaseReason ?? null,
    preserveData: entry.preserveData !== false,
    appDataAction: entry.appDataAction ?? 'preserve',
    lastSkipReason: entry.lastSkipReason ?? null,
    lastSkipAt: entry.lastSkipAt ?? null,
    ...(position !== null ? { position } : {}),
  }
}

function buildResourceView(entries, resourceId) {
  const holderEntry = entries.find(item => item.status === 'held' && item.resourceIds.includes(resourceId)) ?? null
  const waiters = entries
    .filter(item => item.status === 'waiting' && item.resourceIds.includes(resourceId))
    .sort(compareResourceWaiters)
  return {
    resourceId,
    holder: holderEntry ? publicEntry(holderEntry) : null,
    queue: waiters.map((item, index) => publicEntry(item, index + 1)),
  }
}

// Keep the full ledger and scheduler evidence internal to the service.
const CROSS_SPACE_RECONCILE_REASON = {
  'manual-hold': '该资源当前处于其他空间的人工暂留保护中，保留占用。',
  'manual-hold-unverified': '该资源当前处于其他空间的人工暂留保护中，待持有空间核实确认后才可交还。',
  'active-jobs': '该资源当前仍有活跃后台任务，保留占用。',
  'subtree-running': '该资源当前仍有在跑子会话，保留占用。',
  'controller-active': '该资源原控制方仍活跃，保留占用。',
  'pending-input': '该资源原控制方仍有待答复项，保留占用。',
  'queue-non-empty': '该资源原控制方仍有排队输入，保留占用。',
  'open-turn': '该资源原控制方回合尚未结束，保留占用。',
  'jobs-unreadable': '后台任务状态暂时不可读，保留占用。',
  'list-unreadable': '原生会话列表暂时不可读，保留占用。',
  'controller-unreadable': '原控制方状态暂时不可读，保留占用。',
  'agent-unknown': '原控制方在线状态暂时未知，保留占用。',
  'state-changed': '核实期间资源状态已变化，保留当前占用。',
  'commit-cancelled': '核实已中止，保留占用。',
  'owner-not-found': '已核实原持有会话不存在，已安全回收并保留应用数据。',
  'controller-dormant': '已核实原持有会话休眠且无活跃操作，已安全回收并保留应用数据。',
}

export function redactExclusiveResourceResult(result, { spaceId, explicitQuery = false, visibleResourceIds = null }) {
  if (!result || typeof result !== 'object') return result
  const ownSpace = entry => entry?.spaceId === spaceId
  const idsOf = entry => Array.isArray(entry?.resourceIds) ? entry.resourceIds : (entry?.resourceId ? [entry.resourceId] : [])
  const project = (entry, ids) => {
    if (!entry || ownSpace(entry)) return entry
    const resourceIds = idsOf(entry).filter(id => ids.includes(id))
    return {
      redacted: true,
      status: entry.status,
      resourceIds,
      ...(resourceIds.length ? { resourceId: resourceIds[0] } : {}),
      ...(Number.isSafeInteger(entry.position) ? { position: entry.position } : {}),
    }
  }
  const visibleIds = visibleResourceIds !== null ? [...visibleResourceIds] : idsOf(result)
  const relevant = entry => ownSpace(entry) || idsOf(entry).some(id => visibleIds.includes(id))
  const projectReconcile = item => {
    if (!item || ownSpace(item)) return item
    const resourceIds = idsOf(item).filter(id => visibleIds.includes(id))
    const code = item.code ?? item.recovery?.code ?? (item.reclaimed ? 'owner-not-found' : null)
    const base = {
      resourceId: resourceIds[0] ?? null,
      resourceIds,
      redacted: true,
      ...(item.holdState ? { holdState: item.holdState } : {}),
      ...(item.state ? { state: item.state } : {}),
      ...(code ? { code } : {}),
      reason: CROSS_SPACE_RECONCILE_REASON[code] ?? '该资源当前由其他空间占用，已按保护规则处理。',
    }
    if (item.reclaimed === true) {
      return {
        ...base,
        reclaimed: true,
        preserveData: true,
        appDataAction: 'preserve',
      }
    }
    return base
  }
  const projectBackfill = ({ backfilled, skipped, participantWakes, wake }) => {
    const visibleWakes = Array.isArray(participantWakes)
      ? participantWakes.filter(ownSpace).map(({ spaceId: _spaceId, ...entry }) => entry)
      : []
    const visibleSkips = Array.isArray(skipped)
      ? skipped.flatMap(entry => {
          if (ownSpace(entry) || (!entry?.spaceId && ['hive-disabled', 'paused'].includes(entry?.reason))) return [entry]
          if (!relevant(entry)) return []
          return [{ ...project({ ...entry, status: 'waiting' }, visibleIds), blocking: entry.blocking === true }]
        })
      : []
    return {
      backfilled: Array.isArray(backfilled) ? backfilled.filter(relevant).map(entry => project(entry, visibleIds)) : [],
      skipped: visibleSkips,
      ...(visibleWakes.length ? { participantWakes: visibleWakes } : {}),
      ...(wake ? { wake: { triggered: true } } : {}),
    }
  }
  if (Array.isArray(result.resources)) {
    return {
      mine: Array.isArray(result.mine) ? result.mine.filter(ownSpace) : [],
      resources: result.resources
        .filter(row => explicitQuery || ownSpace(row.holder) || row.queue.some(ownSpace))
        .map(row => ({
          resourceId: row.resourceId,
          holder: project(row.holder, [row.resourceId]),
          queue: row.queue.map(entry => project(entry, [row.resourceId])),
        })),
    }
  }
  if (Array.isArray(result.reclaimed) && Array.isArray(result.blocked) && Array.isArray(result.kept)) {
    const { reclaimed, kept, blocked, backfilled, skipped, participantWakes, wake, ...rest } = result
    return {
      ...rest,
      reclaimed: reclaimed.filter(relevant).map(projectReconcile),
      kept: kept.filter(relevant).map(projectReconcile),
      blocked: blocked.filter(relevant).map(projectReconcile),
      ...projectBackfill({ backfilled, skipped, participantWakes, wake }),
    }
  }
  if (Array.isArray(result.backfilled)) {
    const { backfilled, skipped, participantWakes, wake, ...released } = result
    return {
      ...released,
      ...projectBackfill({ backfilled, skipped, participantWakes, wake }),
    }
  }
  if (!Array.isArray(result.conflicts)) return result
  const conflicts = result.conflicts.map(({ resourceId, holder }) => ({ resourceId, holder: project(holder, [resourceId]) }))
  return { ...result, conflicts, holder: conflicts[0]?.holder ?? null }
}

export function openExclusiveResourceStore(filePath, { beforeWrite, now = () => new Date().toISOString() } = {}) {
  const file = openReceiptFile(filePath, { version: 1, sequence: 0, entries: [] }, ExclusiveResourceError)
  let document = validateDocument(file.document)

  function commit(next) {
    validateDocument(next)
    beforeWrite?.()
    file.persist(next)
    document = next
  }

  function activeHolderMap(entries) {
    const map = new Map()
    for (const entry of entries) {
      if (entry.status !== 'held') continue
      for (const id of entry.resourceIds) map.set(id, entry)
    }
    return map
  }

  function queuePositionOf(entries, requestId, resourceIds) {
    let maxPosition = 1
    for (const id of resourceIds) {
      const waiters = entries
        .filter(item => item.status === 'waiting' && item.resourceIds.includes(id))
        .sort(compareResourceWaiters)
      const idx = waiters.findIndex(item => item.requestId === requestId)
      if (idx >= 0 && idx + 1 > maxPosition) maxPosition = idx + 1
    }
    return maxPosition
  }

  function listConflicts(entries, resourceIds) {
    const holders = activeHolderMap(entries)
    const conflicts = []
    for (const id of resourceIds) {
      const holder = holders.get(id)
      if (holder) conflicts.push({ resourceId: id, holder })
    }
    return conflicts
  }

  function formatConflictFields(conflicts) {
    return {
      holder: conflicts[0] ? publicEntry(conflicts[0].holder) : null,
      conflicts: conflicts.map(item => ({ resourceId: item.resourceId, holder: publicEntry(item.holder) })),
      blockingResourceIds: conflicts.map(item => item.resourceId),
    }
  }

  function findBlockingWaiter(entries, resourceIds, candidate) {
    const held = activeHolderMap(entries)
    const blockers = entries
      .filter(item => item.status === 'waiting'
        && item.lastSkipBlocking === true
        && item.resourceIds.some(id => resourceIds.includes(id))
        && !item.resourceIds.some(id => held.has(id))
        && compareResourceWaiters(item, candidate) < 0)
      .sort(compareResourceWaiters)
    return blockers[0] ?? null
  }

  function isSameOwner(entry, { spaceId, issueKey, sessionId }) {
    return entry.spaceId === spaceId && entry.issueKey === issueKey && entry.sessionId === sessionId
  }

  function request({ resourceId, resourceIds: rawIds, spaceId, issueKey, sessionId, ownerKind = null, assignmentId = null, reason = null, priority = 0, explicitOrder = null, preserveData = true, canGrantNow = null } = {}) {
    const resourceIds = resolveRequestedResourceIds({ resourceId, resourceIds: rawIds })
    if (!nonEmptyString(spaceId)) throw new ExclusiveResourceError('RESOURCE_OWNER_INVALID', '申请独占资源需要有效 spaceId。')
    if (!nonEmptyString(issueKey)) throw new ExclusiveResourceError('RESOURCE_OWNER_INVALID', '申请独占资源需要有效 issueKey。')
    if (!nonEmptyString(sessionId)) throw new ExclusiveResourceError('RESOURCE_OWNER_INVALID', '申请独占资源需要有效 sessionId。')
    const normOwnerKind = ownerKind === undefined || ownerKind === null ? null : String(ownerKind).trim()
    if (normOwnerKind !== null && !OWNER_KINDS.has(normOwnerKind)) {
      throw new ExclusiveResourceError('RESOURCE_OWNER_INVALID', '申请独占资源的 ownerKind 无效。')
    }
    const normAssignmentId = optionalText(assignmentId, 128)
    const owner = { spaceId: spaceId.trim(), issueKey: issueKey.trim(), sessionId: sessionId.trim() }
    const normPriority = normalizePriority(priority)
    const normOrder = normalizeExplicitOrder(explicitOrder)
    const normReason = optionalText(reason)
    const keepData = preserveData !== false
    const at = now()

    const existingHeld = document.entries.find(item => item.status === 'held' && isSameOwner(item, owner) && sameResourceSet(item.resourceIds, resourceIds)
      && (normOwnerKind === null || !item.ownerKind || item.ownerKind === normOwnerKind)
      && (normAssignmentId === null || !item.assignmentId || item.assignmentId === normAssignmentId))
    if (existingHeld) {
      return {
        status: 'held',
        duplicate: true,
        requestId: existingHeld.requestId,
        resourceId: resourceIds[0],
        resourceIds: [...resourceIds],
        spaceId: owner.spaceId,
        issueKey: owner.issueKey,
        sessionId: owner.sessionId,
        preserveData: existingHeld.preserveData !== false,
        appDataAction: existingHeld.appDataAction ?? 'preserve',
        entry: publicEntry(existingHeld),
      }
    }

    const existingWait = document.entries.find(item => item.status === 'waiting' && isSameOwner(item, owner) && sameResourceSet(item.resourceIds, resourceIds)
      && (normOwnerKind === null || !item.ownerKind || item.ownerKind === normOwnerKind)
      && (normAssignmentId === null || !item.assignmentId || item.assignmentId === normAssignmentId))
    if (existingWait) {
      const position = queuePositionOf(document.entries, existingWait.requestId, resourceIds)
      const conflicts = listConflicts(document.entries, resourceIds)
      return {
        status: 'waiting',
        duplicate: true,
        requestId: existingWait.requestId,
        resourceId: resourceIds[0],
        resourceIds: [...resourceIds],
        spaceId: owner.spaceId,
        issueKey: owner.issueKey,
        sessionId: owner.sessionId,
        position,
        blockReason: existingWait.lastSkipReason ?? null,
        ...formatConflictFields(conflicts),
        preserveData: existingWait.preserveData !== false,
        appDataAction: existingWait.appDataAction ?? 'preserve',
        entry: publicEntry(existingWait, position),
      }
    }

    const conflicts = listConflicts(document.entries, resourceIds)
    const blockingWaiter = conflicts.length > 0
      ? null
      : findBlockingWaiter(document.entries, resourceIds, {
          priority: normPriority,
          explicitOrder: normOrder,
          readySequence: document.sequence + 1,
          enqueuedAt: at,
          requestId: '',
        })
    const grantGate = conflicts.length > 0
      ? { allowed: false, reason: 'exclusive', blocking: false }
      : blockingWaiter
        ? { allowed: false, reason: 'queued-behind-waiter', blocking: false }
        : (typeof canGrantNow === 'function' ? canGrantNow({ resourceIds, ...owner, ownerKind: normOwnerKind, assignmentId: normAssignmentId, priority: normPriority, explicitOrder: normOrder }) : { allowed: true })
    const granted = conflicts.length === 0 && !blockingWaiter && grantGate?.allowed === true

    const next = structuredClone(document)
    next.sequence += 1
    const entry = {
      requestId: 'res-req-' + randomUUID(),
      resourceIds,
      status: granted ? 'held' : 'waiting',
      holdState: 'active',
      holdReason: null,
      holdSince: null,
      recovery: null,
      spaceId: owner.spaceId,
      issueKey: owner.issueKey,
      sessionId: owner.sessionId,
      ownerKind: normOwnerKind,
      assignmentId: normAssignmentId,
      reason: normReason,
      priority: normPriority,
      explicitOrder: normOrder,
      readySequence: next.sequence,
      enqueuedAt: at,
      acquiredAt: granted ? at : null,
      releasedAt: null,
      releaseReason: null,
      preserveData: keepData,
      appDataAction: keepData ? 'preserve' : 'caller-managed',
      lastSkipReason: granted ? null : (grantGate?.reason ?? (conflicts.length > 0 ? 'exclusive' : null)),
      lastSkipAt: granted ? null : at,
      lastSkipBlocking: granted ? false : (conflicts.length === 0 && !blockingWaiter && grantGate?.blocking === true),
    }
    next.entries.push(entry)
    commit(next)

    if (granted) {
      return {
        status: 'held',
        duplicate: false,
        requestId: entry.requestId,
        resourceId: resourceIds[0],
        resourceIds: [...resourceIds],
        spaceId: owner.spaceId,
        issueKey: owner.issueKey,
        sessionId: owner.sessionId,
        preserveData: entry.preserveData,
        appDataAction: entry.appDataAction,
        entry: publicEntry(entry),
      }
    }

    const position = queuePositionOf(document.entries, entry.requestId, resourceIds)
    return {
      status: 'waiting',
      duplicate: false,
      requestId: entry.requestId,
      resourceId: resourceIds[0],
      resourceIds: [...resourceIds],
      spaceId: owner.spaceId,
      issueKey: owner.issueKey,
      sessionId: owner.sessionId,
      position,
      blockReason: entry.lastSkipReason,
      ...formatConflictFields(conflicts),
      preserveData: entry.preserveData,
      appDataAction: entry.appDataAction,
      entry: publicEntry(entry, position),
    }
  }

  function query({ resourceId = null, resourceIds: rawIds = null, requestId = null, sessionId = null, spaceId = null } = {}) {
    const filter = resolveOptionalResourceFilter({ resourceId, resourceIds: rawIds })
    const normReq = optionalText(requestId, 128)
    const mine = (sessionId || spaceId)
      ? document.entries
          .filter(item => (item.status === 'held' || item.status === 'waiting')
            && (!sessionId || item.sessionId === sessionId)
            && (!spaceId || item.spaceId === spaceId)
            && (!normReq || item.requestId === normReq)
            && (filter.mode === 'none' || item.resourceIds.some(id => filter.ids.includes(id))))
          .map(item => publicEntry(item, item.status === 'waiting' ? queuePositionOf(document.entries, item.requestId, item.resourceIds) : null))
      : []
    const allIds = filter.mode !== 'none'
      ? filter.ids
      : normReq
        ? [...new Set(mine.flatMap(item => item.resourceIds))].sort()
        : [...new Set(document.entries.filter(item => item.status === 'held' || item.status === 'waiting').flatMap(item => item.resourceIds))].sort()
    const resources = allIds.map(id => buildResourceView(document.entries, id))
    return { resources, mine }
  }

  function release({ resourceId = null, resourceIds: rawIds = null, requestId = null, spaceId, sessionId, issueKey = null, reason = null, allowSpaceManager = false, preserveData = true } = {}) {
    if (!nonEmptyString(spaceId)) throw new ExclusiveResourceError('RESOURCE_RELEASE_FORBIDDEN', '释放资源需要有效所属空间 spaceId。')
    if (!nonEmptyString(sessionId)) throw new ExclusiveResourceError('RESOURCE_RELEASE_FORBIDDEN', '释放资源需要有效会话 sessionId。')
    const normSpace = spaceId.trim()
    const normSession = sessionId.trim()
    const normIssue = optionalText(issueKey, 200)
    const normFilter = resolveOptionalResourceFilter({ resourceId, resourceIds: rawIds })
    const normReq = optionalText(requestId, 128)
    if (normFilter.mode === 'none' && !normReq) {
      throw new ExclusiveResourceError('RESOURCE_ID_INVALID', '释放独占资源需要 resourceId、resourceIds 或 requestId。')
    }

    const activeMatches = document.entries.filter(item => {
      if (item.status !== 'held' && item.status !== 'waiting') return false
      if (normReq && item.requestId !== normReq) return false
      if (normFilter.mode === 'single' && !item.resourceIds.includes(normFilter.ids[0])) return false
      if (normFilter.mode === 'group' && !sameResourceSet(item.resourceIds, normFilter.ids)) return false
      return true
    })
    if (activeMatches.length === 0) {
      return {
        released: false,
        reason: 'not-found',
        resourceId: normFilter.ids ? normFilter.ids[0] : null,
        ...(normFilter.ids ? { resourceIds: [...normFilter.ids] } : {}),
        requestId: normReq,
        preserveData: true,
        appDataAction: 'preserve',
      }
    }
    // When only resourceId is passed (no requestId), prefer the active holder so
    // a cross-space release attempt never silently cancels the caller's wait.
    // Callers cancel a waiting request explicitly via requestId (or when idle).
    const activeHolder = !normReq ? activeMatches.find(item => item.status === 'held') : null
    const target = activeHolder
      ?? activeMatches.find(item => item.spaceId === normSpace && item.sessionId === normSession && (!normIssue || item.issueKey === normIssue))
      ?? activeMatches.find(item => item.spaceId === normSpace)
      ?? activeMatches[0]

    if (target.spaceId !== normSpace) {
      throw new ExclusiveResourceError('RESOURCE_RELEASE_FORBIDDEN', '无权释放其他空间占用的独占资源（不属于当前空间）。')
    }
    const isHolder = target.sessionId === normSession && (!normIssue || target.issueKey === normIssue)
    if (!isHolder && allowSpaceManager !== true) {
      throw new ExclusiveResourceError('RESOURCE_RELEASE_FORBIDDEN', '无权释放其他会话持有的独占资源。')
    }
    if (target.status === 'held' && (target.holdState ?? 'active') !== 'active') {
      throw new ExclusiveResourceError('RESOURCE_HOLD_PROTECTED', '资源当前处于受保护暂留状态（' + target.holdState + '），不能直接释放。')
    }

    const at = now()
    const keepData = preserveData !== false
    const next = structuredClone(document)
    const mutable = next.entries.find(item => item.requestId === target.requestId)
    const wasHeld = mutable.status === 'held'
    mutable.status = wasHeld ? 'released' : 'cancelled'
    mutable.releasedAt = at
    mutable.releaseReason = optionalText(reason) ?? (wasHeld ? 'holder-released' : 'wait-cancelled')
    mutable.preserveData = keepData
    mutable.appDataAction = keepData ? 'preserve' : 'caller-managed'
    commit(next)

    return {
      released: true,
      cancelledWait: !wasHeld,
      requestId: mutable.requestId,
      resourceId: mutable.resourceIds[0],
      resourceIds: [...mutable.resourceIds],
      spaceId: mutable.spaceId,
      issueKey: mutable.issueKey,
      sessionId: mutable.sessionId,
      preserveData: mutable.preserveData,
      appDataAction: mutable.appDataAction,
      entry: publicEntry(mutable),
    }
  }

  function findOwnedHeldTarget({ resourceId = null, resourceIds: rawIds = null, requestId = null, spaceId, sessionId, issueKey = null }, actionLabel) {
    if (!nonEmptyString(spaceId) || !nonEmptyString(sessionId)) {
      throw new ExclusiveResourceError('RESOURCE_HOLD_FORBIDDEN', actionLabel + '需要有效 spaceId 和 sessionId。')
    }
    const normSpace = spaceId.trim()
    const normSession = sessionId.trim()
    const normIssue = optionalText(issueKey, 200)
    const normFilter = resolveOptionalResourceFilter({ resourceId, resourceIds: rawIds })
    const normReq = optionalText(requestId, 128)
    if (normFilter.mode === 'none' && !normReq) {
      throw new ExclusiveResourceError('RESOURCE_ID_INVALID', actionLabel + '需要 resourceId、resourceIds 或 requestId。')
    }
    const activeMatches = document.entries.filter(item => {
      if (item.status !== 'held' && item.status !== 'waiting') return false
      if (normReq && item.requestId !== normReq) return false
      if (normFilter.mode === 'single' && !item.resourceIds.includes(normFilter.ids[0])) return false
      if (normFilter.mode === 'group' && !sameResourceSet(item.resourceIds, normFilter.ids)) return false
      return true
    })
    if (activeMatches.length === 0) {
      throw new ExclusiveResourceError('RESOURCE_NOT_FOUND', '未找到可' + actionLabel + '的活动独占资源。')
    }
    const target = (!normReq ? activeMatches.find(item => item.status === 'held') : null)
      ?? activeMatches.find(item => item.spaceId === normSpace && item.sessionId === normSession && (!normIssue || item.issueKey === normIssue))
      ?? activeMatches[0]
    if (target.spaceId !== normSpace || target.sessionId !== normSession || (normIssue && target.issueKey !== normIssue)) {
      throw new ExclusiveResourceError('RESOURCE_HOLD_FORBIDDEN', '无权' + actionLabel + '其他空间或会话持有的独占资源。')
    }
    if (target.status !== 'held') {
      throw new ExclusiveResourceError('RESOURCE_HOLD_INVALID', '只有已持有独占资源的会话才能' + actionLabel + '。')
    }
    return target
  }

  function holdResult(entry, extra) {
    return {
      ...extra,
      requestId: entry.requestId,
      resourceId: entry.resourceIds[0],
      resourceIds: [...entry.resourceIds],
      spaceId: entry.spaceId,
      issueKey: entry.issueKey,
      sessionId: entry.sessionId,
      holdState: entry.holdState ?? 'active',
      holdReason: entry.holdReason ?? null,
      holdSince: entry.holdSince ?? null,
      preserveData: entry.preserveData !== false,
      appDataAction: entry.appDataAction ?? 'preserve',
      entry: publicEntry(entry),
    }
  }

  function hold(args = {}) {
    const target = findOwnedHeldTarget(args, '设为人工暂留')
    const at = now()
    const nextReason = optionalText(args.reason) ?? target.holdReason ?? '等待人工操作（不可抢占）'
    const already = (target.holdState ?? 'active') === 'manual-hold'
    if (already && target.holdReason === nextReason) {
      return holdResult(target, { held: true, duplicate: true })
    }
    const next = structuredClone(document)
    const mutable = next.entries.find(item => item.requestId === target.requestId)
    mutable.holdState = 'manual-hold'
    mutable.holdReason = nextReason
    mutable.holdSince = mutable.holdSince ?? at
    commit(next)
    return holdResult(mutable, { held: true, duplicate: already })
  }

  function unhold(args = {}) {
    const target = findOwnedHeldTarget(args, '解除人工暂留')
    if ((target.holdState ?? 'active') === 'active') {
      return holdResult(target, { unheld: true, changed: false })
    }
    const next = structuredClone(document)
    const mutable = next.entries.find(item => item.requestId === target.requestId)
    mutable.holdState = 'active'
    mutable.holdReason = null
    mutable.holdSince = null
    if (mutable.recovery?.code === 'manual-hold') mutable.recovery = null
    commit(next)
    return holdResult(mutable, { unheld: true, changed: true })
  }

  function recordRecovery({ requestId, state, code, reason, evidence = null, expected = null } = {}) {
    if (!RECOVERY_STATE.has(state) || state === 'recovered') {
      throw new ExclusiveResourceError('RESOURCE_RECOVERY_INVALID', '恢复核实状态无效：' + String(state))
    }
    const current = document.entries.find(item => item.requestId === requestId && item.status === 'held')
    if (!current) return { recorded: false, reason: 'not-found', requestId }
    if (!matchesExpected(current, expected)) {
      return { recorded: false, reason: 'stale-snapshot', requestId, entry: publicEntry(current) }
    }
    const normCode = optionalText(code, 80) ?? state
    const normReason = optionalText(reason) ?? state
    const prev = current.recovery
    if (prev && prev.state === state && prev.code === normCode && prev.reason === normReason
      && JSON.stringify(prev.evidence ?? null) === JSON.stringify(evidence ?? null)) {
      return { recorded: false, reason: 'unchanged', requestId, entry: publicEntry(current) }
    }
    const next = structuredClone(document)
    const mutable = next.entries.find(item => item.requestId === requestId)
    mutable.recovery = {
      state,
      code: normCode,
      reason: normReason,
      checkedAt: now(),
      evidence: evidence ? structuredClone(evidence) : null,
    }
    commit(next)
    return { recorded: true, requestId, entry: publicEntry(mutable) }
  }

  function reclaim({ requestId, releaseReason, code = 'owner-not-found', reason = null, evidence = null, expected = null } = {}) {
    const current = document.entries.find(item => item.requestId === requestId && item.status === 'held')
    if (!current) return { reclaimed: false, reason: 'not-found', requestId }
    if (!matchesExpected(current, expected)) {
      return { reclaimed: false, reason: 'stale-snapshot', requestId, entry: publicEntry(current) }
    }
    if ((current.holdState ?? 'active') === 'manual-hold' && evidence?.manualOperationEndedConfirmed !== true) {
      return { reclaimed: false, reason: 'manual-hold-protected', requestId, entry: publicEntry(current) }
    }
    const at = now()
    const normReleaseReason = optionalText(releaseReason, 120) ?? 'recovery-owner-not-found'
    const normReason = optionalText(reason) ?? normReleaseReason
    const recovery = {
      state: 'recovered',
      code: optionalText(code, 80) ?? 'owner-not-found',
      reason: normReason,
      checkedAt: at,
      evidence: evidence ? structuredClone(evidence) : null,
    }
    const next = structuredClone(document)
    const mutable = next.entries.find(item => item.requestId === requestId)
    mutable.status = 'released'
    mutable.releasedAt = at
    mutable.releaseReason = normReleaseReason
    // Recovery never clears app data.
    mutable.preserveData = true
    mutable.appDataAction = 'preserve'
    mutable.recovery = recovery
    commit(next)
    return {
      reclaimed: true,
      requestId: mutable.requestId,
      resourceId: mutable.resourceIds[0],
      resourceIds: [...mutable.resourceIds],
      spaceId: mutable.spaceId,
      issueKey: mutable.issueKey,
      sessionId: mutable.sessionId,
      releaseReason: mutable.releaseReason,
      preserveData: true,
      appDataAction: 'preserve',
      recovery: structuredClone(recovery),
      entry: publicEntry(mutable),
    }
  }

  /**
   * Re-evaluate waiting requests in strict priority + FIFO order across all
   * spaces. Grants atomically only when all resourceIds in the entry are free
   * AND canGrant(entry) confirms current pause/lifecycle/authorization/capacity.
   * A blocking failure (e.g. capacity full or paused) holds that resource queue
   * in order so lower-priority waiters cannot jump ahead; non-blocking failures
   * (e.g. paused space or revoked authorization) skip only that waiter.
   */
  function backfill({ canGrant = () => ({ allowed: true }) } = {}) {
    const waiters = document.entries
      .filter(item => item.status === 'waiting')
      .sort(compareResourceWaiters)
    if (waiters.length === 0) return { granted: [], skipped: [] }

    const next = structuredClone(document)
    const held = activeHolderMap(next.entries)
    const blockedResources = new Set()
    const reservedNewSessions = new Set()
    const granted = []
    const skipped = []
    let changed = false
    const at = now()

    for (const snapshot of waiters) {
      const entry = next.entries.find(item => item.requestId === snapshot.requestId)
      if (!entry || entry.status !== 'waiting') continue
      if (entry.resourceIds.some(id => held.has(id))) {
        if (entry.lastSkipBlocking === true) {
          entry.lastSkipBlocking = false
          changed = true
        }
        continue
      }
      if (entry.resourceIds.some(id => blockedResources.has(id))) continue

      const decision = typeof canGrant === 'function'
        ? canGrant(publicEntry(entry), { reservedNewSessions: new Set(reservedNewSessions), granted: [...granted] })
        : { allowed: true }
      if (decision?.allowed === true) {
        entry.status = 'held'
        entry.holdState = 'active'
        entry.acquiredAt = at
        entry.lastSkipReason = null
        entry.lastSkipAt = null
        entry.lastSkipBlocking = false
        for (const id of entry.resourceIds) held.set(id, entry)
        if (decision.shared !== true) reservedNewSessions.add(entry.sessionId)
        granted.push(publicEntry(entry))
        changed = true
      } else {
        const reason = optionalText(decision?.reason, 120) ?? 'blocked'
        const blocking = decision?.blocking === true
        if (entry.lastSkipReason !== reason || entry.lastSkipBlocking !== blocking) {
          entry.lastSkipReason = reason
          entry.lastSkipAt = at
          entry.lastSkipBlocking = blocking
          changed = true
        }
        skipped.push({ requestId: entry.requestId, resourceIds: [...entry.resourceIds], spaceId: entry.spaceId, issueKey: entry.issueKey, sessionId: entry.sessionId, reason, blocking })
        if (blocking) {
          for (const id of entry.resourceIds) blockedResources.add(id)
        }
      }
    }

    if (changed) commit(next)
    return { granted, skipped }
  }

  function isSessionWaitingOnly(sessionId) {
    if (!nonEmptyString(sessionId)) return false
    let waiting = false
    for (const entry of document.entries) {
      if (entry.sessionId !== sessionId) continue
      if (entry.status === 'held') return false
      if (entry.status === 'waiting') waiting = true
    }
    return waiting
  }

  function conflictForCandidate({ spaceId = null, issueKey = null, sessionId = null, resources = [] } = {}) {
    if (!Array.isArray(resources) || resources.length === 0) return null
    const holders = activeHolderMap(document.entries)
    for (const raw of resources) {
      let id
      try { id = normalizeResourceId(raw) } catch { continue }
      const holder = holders.get(id)
      if (!holder) continue
      const sameOwner = (sessionId && holder.sessionId === sessionId)
        || (spaceId && issueKey && holder.spaceId === spaceId && holder.issueKey === issueKey)
      if (!sameOwner) {
        return {
          resourceId: id,
          requestId: holder.requestId,
          holderSpaceId: holder.spaceId,
          holderIssueKey: holder.issueKey,
          holderSessionId: holder.sessionId,
        }
      }
    }
    return null
  }

  function getRequest(requestId) {
    const entry = document.entries.find(item => item.requestId === requestId)
    return entry ? publicEntry(entry) : null
  }

  return {
    request,
    query,
    release,
    hold,
    unhold,
    recordRecovery,
    reclaim,
    backfill,
    getRequest,
    isSessionWaitingOnly,
    conflictForCandidate,
    listActive() {
      return document.entries
        .filter(item => item.status === 'held' || item.status === 'waiting')
        .map(item => publicEntry(item))
    },
  }
}
