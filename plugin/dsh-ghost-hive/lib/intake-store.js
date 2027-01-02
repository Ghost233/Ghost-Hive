import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { baselineFromIssue, receiptHasEvidence, sameBaselineContent } from './external-change.js'
import { HISTORY_RETENTION_MS, isHistoryExpired } from './retention.js'
import { isLegacyManagerStandaloneCandidate, validateStandaloneMetadata, validateStandaloneOwnerHandoff } from './standalone/model.js'
import { repositoryKey } from './multi-repo.js'
import { validateCoordinationSession, isMainIssueRoot, activeCoordinationSessionId } from './coordination/main-issue-session.js'

// Activity ids are the stable part of an event id (`repoKey#number/activity/<id>`).
// Legacy entries were addressed by array index, so the first cleanup persists that
// pre-prune index before deleting anything; new entries use a namespace that can
// never collide with an old numeric value, even after deletions.
const newActivityId = () => 'e-' + randomUUID()
function appendActivity(record, entry) {
  record.activity.push({ ...entry, id: typeof entry.id === 'string' && entry.id !== '' ? entry.id : newActivityId() })
}

export class IntakeStoreError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'IntakeStoreError'
    this.code = code
  }
}

const DECISIONS = new Set(['continue', 'wait-for-confirmation', 'pause-verify'])

function validateBaseline(baseline) {
  if (!baseline || baseline.version !== 1 || typeof baseline.capturedAt !== 'string'
    || typeof baseline.title !== 'string' || typeof baseline.body !== 'string'
    || typeof baseline.bodyTruncated !== 'boolean' || !['OPEN', 'CLOSED'].includes(baseline.state)
    || !Array.isArray(baseline.labels) || !baseline.labels.every(label => typeof label === 'string')
    || !Array.isArray(baseline.subIssues) || !baseline.subIssues.every(item => item && typeof item.key === 'string')) {
    throw new Error('dsh-ghost-hive: invalid intake baseline')
  }
  if (baseline.blockedBy !== undefined) {
    const blocked = baseline.blockedBy
    if (!blocked || !Array.isArray(blocked.known) || !blocked.known.every(key => typeof key === 'string')
      || typeof blocked.unresolved !== 'number' || typeof blocked.truncated !== 'boolean') {
      throw new Error('dsh-ghost-hive: invalid intake baseline dependencies')
    }
  }
}

function validateExternalReview(review) {
  if (!review || review.version !== 1 || typeof review.checkedAt !== 'string'
    || typeof review.requestedKey !== 'string' || !DECISIONS.has(review.decision)
    || typeof review.fingerprint !== 'string' || !Array.isArray(review.targets) || !Array.isArray(review.items)) {
    throw new Error('dsh-ghost-hive: invalid external review')
  }
}

function validateHold(hold) {
  if (!hold || typeof hold.active !== 'boolean' || typeof hold.code !== 'string'
    || typeof hold.reason !== 'string' || typeof hold.at !== 'string') {
    throw new Error('dsh-ghost-hive: invalid intake hold')
  }
}

function validateCloseReceipt(receipt) {
  if (!receipt || receipt.source !== 'hive' || typeof receipt.issueKey !== 'string'
    || typeof receipt.eventId !== 'string' || receipt.eventId.trim() === ''
    || typeof receipt.actorLogin !== 'string' || typeof receipt.closedAt !== 'string') {
    throw new Error('dsh-ghost-hive: invalid close receipt')
  }
  if (!receiptHasEvidence(receipt)) throw new Error('dsh-ghost-hive: close receipt requires saved evidence')
}

function validatePlanItemReplan(item) {
  if (item.iterationKey !== undefined && typeof item.iterationKey !== 'string') throw new Error('dsh-ghost-hive: invalid plan iteration key')
  if (item.requirementRevision !== undefined && (!Number.isSafeInteger(item.requirementRevision) || item.requirementRevision < 1)) throw new Error('dsh-ghost-hive: invalid plan requirement revision')
  if (item.requirementDigest !== undefined && item.requirementDigest !== null && typeof item.requirementDigest !== 'string') throw new Error('dsh-ghost-hive: invalid plan requirement digest')
  if (item.invalidated !== undefined) {
    const entry = item.invalidated
    if (!entry || typeof entry.at !== 'string' || !Number.isSafeInteger(entry.revision) || typeof entry.reason !== 'string') throw new Error('dsh-ghost-hive: invalid plan invalidation')
  }
  if (item.replanBlocked !== undefined) {
    if (!Array.isArray(item.replanBlocked)) throw new Error('dsh-ghost-hive: invalid plan replan block list')
    for (const entry of item.replanBlocked) {
      if (!entry || typeof entry.upstreamKey !== 'string' || !Number.isSafeInteger(entry.requiredRevision) || typeof entry.reason !== 'string') throw new Error('dsh-ghost-hive: invalid plan replan block')
    }
  }
}

function validateReplans(replans) {
  if (!Array.isArray(replans)) throw new Error('dsh-ghost-hive: invalid intake replans')
  for (const entry of replans) {
    if (!entry || typeof entry.id !== 'string' || typeof entry.at !== 'string' || typeof entry.sessionId !== 'string'
      || !Array.isArray(entry.direct) || !Array.isArray(entry.dependents)) throw new Error('dsh-ghost-hive: invalid intake replan entry')
  }
}

/**
 * Refresh one intake record's issue lifecycle from a live read-only snapshot.
 * The updatedAt guard is monotonic: an older or failed read never rolls the
 * known state back, and an unchanged state adds no activity entry.
 */
function applyIssueSnapshot(target, issueSnapshot, { now, sessionId }) {
  if (!target || !issueSnapshot) return false
  const observedAt = Date.parse(issueSnapshot.updatedAt)
  const previousAt = Date.parse(target.issueUpdatedAt)
  if ((issueSnapshot.state !== 'OPEN' && issueSnapshot.state !== 'CLOSED')
    || !Number.isFinite(observedAt) || (Number.isFinite(previousAt) && observedAt <= previousAt)) return false
  target.issueUpdatedAt = issueSnapshot.updatedAt
  if (target.issueState === issueSnapshot.state) return false
  target.issueState = issueSnapshot.state
  target.activity.push({ type: 'issue-state-refreshed', at: now, sessionId, state: issueSnapshot.state })
  return true
}

function validateDocument(document) {
  if (!document || document.version !== 1 || !Array.isArray(document.intakes)) {
    throw new Error('dsh-ghost-hive: unsupported intake store format')
  }
  const keys = new Set()
  const ids = new Set()
  for (const record of document.intakes) {
    if (!record || typeof record.id !== 'string' || ids.has(record.id)
      || typeof record.spaceId !== 'string' || typeof record.repoKey !== 'string'
      || !Number.isSafeInteger(record.number) || record.number <= 0
      || typeof record.url !== 'string' || typeof record.title !== 'string'
      || !record.takeover || record.takeover.state !== 'taken-over'
      || !record.startIntent || typeof record.startIntent.requested !== 'boolean'
      || !Array.isArray(record.activity)) {
      throw new Error('dsh-ghost-hive: invalid intake record')
    }
    if (record.parentKey !== undefined && record.parentKey !== null && typeof record.parentKey !== 'string') {
      throw new Error('dsh-ghost-hive: invalid intake parent key')
    }
    if (record.directParentKey !== undefined && record.directParentKey !== null && typeof record.directParentKey !== 'string') {
      throw new Error('dsh-ghost-hive: invalid intake direct parent key')
    }
    if (record.plan !== undefined && (!record.plan || record.plan.version !== 1 || !Array.isArray(record.plan.items))) {
      throw new Error('dsh-ghost-hive: invalid intake plan')
    }
    if (record.coordinationSession !== undefined) validateCoordinationSession(record.coordinationSession)
    if (record.standalone !== undefined) validateStandaloneMetadata(record.standalone, { repoKey: record.repoKey })
    if (record.dependencyVerifications !== undefined && !Array.isArray(record.dependencyVerifications)) {
      throw new Error('dsh-ghost-hive: invalid intake dependency verifications')
    }
    if (record.adjustments !== undefined) {
      if (!Array.isArray(record.adjustments)) throw new Error('dsh-ghost-hive: invalid intake adjustments')
      for (const adjustment of record.adjustments) {
        if (!adjustment || typeof adjustment.id !== 'string' || typeof adjustment.at !== 'string'
          || typeof adjustment.action !== 'string' || !Array.isArray(adjustment.targets)) {
          throw new Error('dsh-ghost-hive: invalid intake adjustment entry')
        }
      }
    }
    if (record.cancellationHistory !== undefined && (!Array.isArray(record.cancellationHistory)
      || record.cancellationHistory.some(entry => entry?.state !== 'cancelled' || !Number.isFinite(Date.parse(entry.cancelledAt))))) {
      throw new Error('dsh-ghost-hive: invalid cancellation history')
    }
    if (record.scope !== undefined && (!record.scope || !['active', 'cancelled'].includes(record.scope.state))) {
      throw new Error('dsh-ghost-hive: invalid intake scope state')
    }
    if (record.plan) {
      for (const item of record.plan.items) {
        if (item && item.scopeHistory !== undefined && !Array.isArray(item.scopeHistory)) {
          throw new Error('dsh-ghost-hive: invalid intake plan scope history')
        }
        if (item) validatePlanItemReplan(item)
      }
    }
    if (record.baseline !== undefined) validateBaseline(record.baseline)
    if (record.externalReview !== undefined) validateExternalReview(record.externalReview)
    if (record.hold !== undefined) validateHold(record.hold)
    if (record.closeReceipt !== undefined) validateCloseReceipt(record.closeReceipt)
    if (record.replans !== undefined) validateReplans(record.replans)
    if (record.worktreeMode !== undefined && record.worktreeMode !== null && record.worktreeMode !== 'worktree' && record.worktreeMode !== 'no-worktree') {
      throw new Error('dsh-ghost-hive: invalid intake worktree mode')
    }
    if (record.workKind !== undefined && record.workKind !== null && !['verification', 'investigation', 'code'].includes(record.workKind)) {
      throw new Error('dsh-ghost-hive: invalid intake work kind')
    }
    if (record.verificationTarget !== undefined && record.verificationTarget !== null && (typeof record.verificationTarget !== 'object' || Array.isArray(record.verificationTarget))) {
      throw new Error('dsh-ghost-hive: invalid intake verification target')
    }
    for (const entry of record.activity) {
      if (entry?.id !== undefined && (typeof entry.id !== 'string' || entry.id === '')) {
        throw new Error('dsh-ghost-hive: invalid intake activity id')
      }
    }
    const key = `${record.repoKey}#${record.number}`
    if (keys.has(key)) throw new Error('dsh-ghost-hive: duplicate issue intake')
    ids.add(record.id)
    keys.add(key)
    if (record.researchDeliveries !== undefined) {
      if (!Array.isArray(record.researchDeliveries)) throw new Error('dsh-ghost-hive: invalid research deliveries')
      const digests = new Set()
      for (const delivery of record.researchDeliveries) {
        if (!delivery || typeof delivery.id !== 'string' || typeof delivery.digest !== 'string'
          || !/^[0-9a-f]{64}$/.test(delivery.digest) || typeof delivery.deliveredAt !== 'string'
          || typeof delivery.sessionId !== 'string' || typeof delivery.markdown !== 'string'
          || !Array.isArray(delivery.findings) || !Array.isArray(delivery.pendingDecisions)
          || !['not-posted', 'posted', 'unverified'].includes(delivery.remote?.state)
          || (delivery.remote?.state === 'posted' && typeof delivery.remote.commentUrl !== 'string')
          || (delivery.remote?.state === 'unverified' && (typeof delivery.remote.reason !== 'string' || typeof delivery.remote.attemptedAt !== 'string'))) {
          throw new Error('dsh-ghost-hive: invalid research delivery')
        }
        if (digests.has(delivery.digest)) throw new Error('dsh-ghost-hive: duplicate research delivery')
        digests.add(delivery.digest)
      }
    }
  }
  if (document.planHandoffs !== undefined) {
    if (!Array.isArray(document.planHandoffs)) throw new Error('dsh-ghost-hive: invalid plan handoff ledger')
    const planIds = new Set()
    for (const handoff of document.planHandoffs) {
      if (!handoff || typeof handoff.planId !== 'string' || typeof handoff.spaceId !== 'string'
        || typeof handoff.registeredAt !== 'string' || typeof handoff.mainSessionId !== 'string'
        || !handoff.plan || handoff.plan.version !== 1 || !Array.isArray(handoff.plan.items)
        || !Array.isArray(handoff.issueKeys) || handoff.issueKeys.some(key => typeof key !== 'string')
        || planIds.has(handoff.planId)) throw new Error('dsh-ghost-hive: invalid plan handoff ledger')
      planIds.add(handoff.planId)
    }
  }
  if (document.confirmationSkips !== undefined) {
    if (!Array.isArray(document.confirmationSkips)) throw new Error('dsh-ghost-hive: invalid confirmation skip ledger')
    const ids = new Set()
    for (const skip of document.confirmationSkips) {
      if (!skip || typeof skip.id !== 'string' || skip.id === '' || ids.has(skip.id)
        || typeof skip.spaceId !== 'string' || skip.spaceId === ''
        || typeof skip.issueKey !== 'string' || !/^[^/\s#]+\/[^/\s#]+\/[^/\s#]+#[1-9]\d*$/.test(skip.issueKey)
        || (skip.planId !== null && typeof skip.planId !== 'string')
        || typeof skip.mainSessionId !== 'string' || skip.mainSessionId === ''
        || !skip.source || skip.source.kind !== 'native-user-turn'
        || !Number.isSafeInteger(skip.source.userSeq) || skip.source.userSeq <= 0
        || typeof skip.source.sessionId !== 'string' || skip.source.sessionId !== skip.mainSessionId
        || typeof skip.source.text !== 'string' || typeof skip.source.registeredAt !== 'string'
        || !['active', 'consumed', 'superseded'].includes(skip.status)
        || typeof skip.registeredAt !== 'string'
        || (skip.status === 'consumed' && typeof skip.consumedAt !== 'string')
        || (skip.status === 'superseded' && typeof skip.supersededAt !== 'string')) {
        throw new Error('dsh-ghost-hive: invalid confirmation skip ledger')
      }
      ids.add(skip.id)
    }
  }
  return document
}

export function changedIntakeKeys(result) {
  const keys = new Set(result?.heldKeys ?? [])
  const changed = [result?.record ?? result?.root ?? result, ...(result?.records ?? [])]
  for (const adjustment of result?.adjustments ?? []) {
    if (adjustment.changed) changed.push(...(adjustment.targets ?? []))
  }
  for (const row of changed) {
    if (row?.repoKey && Number.isSafeInteger(row.number)) keys.add(intakeRecordKey(row))
  }
  return [...keys]
}

export function intakeRecordKey(record) {
  return record.repoKey + '#' + record.number
}

/** Whether a saved plan makes this record the owner of other execution tickets. */
function planOwnsOtherTickets(plan, selfKey) {
  return Array.isArray(plan?.items) && plan.items.some(item =>
    item?.key && item.key !== selfKey && item.role !== 'root' && item.role !== 'gap' && item.role !== 'evidence')
}

/**
 * One execution ticket belongs to at most one main issue (Q77). Returns a manager-verifiable
 * conflict when an existing record cannot be reused by rootKey; mutates nothing.
 */
function ownershipConflictFor(next, space, rootKey, existing) {
  if (!existing) return null
  const existingKey = intakeRecordKey(existing)
  const ownerRecord = existing.parentKey
    ? next.intakes.find(item => item.spaceId === existing.spaceId && intakeRecordKey(item) === existing.parentKey)
    : null
  if (existing.spaceId !== space.id) {
    const ownerKey = existing.parentKey ?? existingKey
    return {
      code: 'SPACE_OWNERSHIP_CONFLICT',
      kind: existing.parentKey ? 'cross-space-iteration' : 'cross-space-standalone',
      key: existingKey,
      requestedBy: rootKey,
      ownerKey,
      ownerTitle: ownerRecord?.title ?? existing.title ?? null,
      ownerSpaceId: existing.spaceId,
      ownerSpaceName: existing.spaceName ?? null,
      existingParentKey: existing.parentKey ?? null,
      reason: `工单 ${existingKey} 已由空间「${existing.spaceName ?? existing.spaceId}」接管（归属 ${ownerKey}）；不得跨空间重派，需管理者核实。`,
    }
  }
  if (existing.parentKey && existing.parentKey !== rootKey) {
    return {
      code: 'OWNERSHIP_CONFLICT',
      kind: 'owned-by-other-iteration',
      key: existingKey,
      requestedBy: rootKey,
      ownerKey: existing.parentKey,
      ownerTitle: ownerRecord?.title ?? null,
      ownerSpaceId: existing.spaceId,
      ownerSpaceName: existing.spaceName ?? null,
      existingParentKey: existing.parentKey,
      reason: `工单 ${existingKey} 已归属主单 ${existing.parentKey}，不能被 ${rootKey} 再次纳入；不重派、不复制权限、不新建工作树，需管理者核实。`,
    }
  }
  if (!existing.parentKey) {
    if (existing.scope?.state === 'cancelled') {
      return {
        code: 'OWNERSHIP_CONFLICT',
        kind: 'cancelled-owner-preserved',
        key: existingKey,
        requestedBy: rootKey,
        ownerKey: existingKey,
        ownerTitle: existing.title ?? null,
        ownerSpaceId: existing.spaceId,
        ownerSpaceName: existing.spaceName ?? null,
        existingParentKey: null,
        reason: `工单 ${existingKey} 的接管范围已取消或被替换，原归属与现场保留；在管理者核实前不能被 ${rootKey} 重新纳入。`,
      }
    }
    if (planOwnsOtherTickets(existing.plan, existingKey)) {
      return {
        code: 'OWNERSHIP_CONFLICT',
        kind: 'existing-main-plan',
        key: existingKey,
        requestedBy: rootKey,
        ownerKey: existingKey,
        ownerTitle: existing.title ?? null,
        ownerSpaceId: existing.spaceId,
        ownerSpaceName: existing.spaceName ?? null,
        existingParentKey: null,
        reason: `工单 ${existingKey} 已有自己的执行主单计划，不能被 ${rootKey} 纳入为子单；需管理者核实。`,
      }
    }
  }
  return null
}

function ownershipConflictError(conflict) {
  const error = new IntakeStoreError(conflict.code, conflict.reason)
  error.conflict = conflict
  error.ownerKey = conflict.ownerKey
  error.ownerSpaceId = conflict.ownerSpaceId
  return error
}

function markPlanItemOwnershipConflict(item, conflict, now) {
  if (!item) return
  item.included = false
  item.role = 'gap'
  item.summary = false
  item.reason = conflict.reason
  item.missing = [...new Set([...(item.missing ?? []), conflict.reason])]
  item.ownershipConflict = { ...conflict, recordedAt: now }
  item.executableScope = 'unresolved'
  if (item.queue) item.queue = { ...item.queue, ready: false, readyAt: null }
}

/** Adopt an independent single ticket into its first owning main while preserving its record. */
function adoptStandaloneRecord(record, { rootKey, directParentKey = null, role = 'child', now, sessionId }) {
  const selfKey = intakeRecordKey(record)
  record.parentKey = rootKey
  record.directParentKey = directParentKey ?? rootKey
  record.role = role
  const previousStandalone = record.standalone
  if (previousStandalone) {
    record.mainSessionId = sessionId
    delete record.standalone
  }
  // A single ticket may have a root-only plan (e.g. dependencies). Its own iteration plan is
  // superseded by the owning main's plan so no stale plan can later claim scheduling rights.
  if (record.plan && !planOwnsOtherTickets(record.plan, selfKey)) delete record.plan
  appendActivity(record, {
    type: 'ownership-adopted',
    ...(previousStandalone ? { previousStandalone } : {}),
    at: now,
    sessionId,
    issueKey: selfKey,
    parentKey: rootKey,
    iterationKey: rootKey,
  })
  record.updatedAt = now
}

/** Store-level guard for research drafts and publish receipts: recorded main session, or standalone initiator/bound owner. */
function canDeliverResearch(existing, sessionId) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) return false
  const standalone = existing.standalone
  if (!standalone) return existing.mainSessionId === sessionId
  if (standalone.ownerSessionId === sessionId) return true
  return standalone.initiatedBy?.kind === 'ordinary-main' && standalone.initiatedBy.sessionId === sessionId
}

export function openIntakeStore(filePath, { beforeWrite } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  let document
  if (fs.existsSync(filePath)) {
    document = validateDocument(JSON.parse(fs.readFileSync(filePath, 'utf8')))
  } else {
    document = { version: 1, intakes: [] }
    persist(document)
  }

  function persist(next) {
    beforeWrite?.()
    const temp = `${filePath}.${process.pid}.tmp`
    fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, filePath)
  }

  function commit(next) {
    validateDocument(next)
    persist(next)
    document = next
  }

  function commitTakeover(next, retake) {
    // Keep the intake cancelled until the old execution is safely archived. A retry
    // uses the same cancellation id if the second durable write fails.
    if (retake) {
      validateDocument(next)
      retake.retire()
    }
    commit(next)
  }

  function find(repoKey, number) {
    return document.intakes.find(item => item.repoKey === repoKey && item.number === number)
  }

  function queueSnapshot(queue, previous, now) {
    if (!queue) return previous ?? null
    const ready = queue.ready === true
    const manualPriority = previous?.manualPriority
      ?? (typeof queue.manualPriority === 'number' && Number.isFinite(queue.manualPriority) ? queue.manualPriority : 0)
    const unlockCount = typeof queue.unlockCount === 'number' && Number.isFinite(queue.unlockCount)
      ? queue.unlockCount
      : (previous?.unlockCount ?? 0)
    return {
      ready,
      readyAt: ready ? (previous?.ready === true && previous.readyAt ? previous.readyAt : now) : null,
      ...(queue.after || previous?.after ? { after: queue.after ?? previous.after } : {}),
      blockers: [...(queue.blockers ?? [])],
      manualPriority,
      unlockCount,
      resume: Boolean(queue.resume || previous?.resume),
      ...(queue.rework === true || previous?.rework === true ? { rework: true } : {}),
      ...(queue.blockingDelivery === true || previous?.blockingDelivery === true ? { blockingDelivery: true } : {}),
      ...(queue.waitingRelease === true || previous?.waitingRelease === true ? { waitingRelease: true } : {}),
      ...(Number.isSafeInteger(queue.managerOrder) ? { managerOrder: queue.managerOrder } : Number.isSafeInteger(previous?.managerOrder) ? { managerOrder: previous.managerOrder } : {}),
      ...(Number.isSafeInteger(queue.ownerOrder) ? { ownerOrder: queue.ownerOrder } : Number.isSafeInteger(previous?.ownerOrder) ? { ownerOrder: previous.ownerOrder } : {}),
    }
  }

  function findIn(documentValue, ref) {
    return documentValue.intakes.find(item => item.repoKey === ref.repoKey && item.number === ref.number) ?? null
  }

  function findPlanItem(root, key) {
    return root.plan?.items?.find(item => item.key === key) ?? null
  }

  /** Iteration roots whose current plan still authorizes this issue. */
  function iterationRootsIncluding(documentValue, spaceId, issueKey) {
    const roots = []
    for (const record of documentValue.intakes) {
      if (record.spaceId !== spaceId || !record.plan) continue
      if (record.plan.items.some(item => item.key === issueKey && item.included && item.cancelled !== true)) {
        roots.push(record.repoKey + '#' + record.number)
      }
    }
    return roots
  }

  /** Keep adjustment-owned plan state when a repeated takeover rebuilds the plan from GitHub. */
  function mergePlan(previous, incoming) {
    if (!previous || previous.version !== 1 || !Array.isArray(previous.items)) return structuredClone(incoming)
    const merged = structuredClone(incoming)
    // Owner-split grants and real Hive split receipts are local plan state and must survive
    // repeated takeovers / expansion continuation that rebuild the GitHub-derived items.
    for (const field of ['ownerSplitAuthorization', 'ownerSplitAuthorizations', 'ownerSplits']) {
      if (merged[field] === undefined && previous[field] !== undefined) merged[field] = structuredClone(previous[field])
    }
    const indexByKey = new Map(merged.items.map((item, index) => [item.key, index]))
    for (const oldItem of previous.items) {
      if (!oldItem?.key) continue
      const index = indexByKey.get(oldItem.key)
      if (index === undefined) {
        if (oldItem.cancelled || (oldItem.scopeHistory?.length ?? 0) > 0) merged.items.push(structuredClone(oldItem))
        continue
      }
      const fresh = merged.items[index]
      if (oldItem.cancelled) {
        merged.items[index] = {
          ...fresh,
          included: false,
          cancelled: true,
          cancelReason: oldItem.cancelReason ?? '用户取消当前迭代范围',
          ...(oldItem.replacementKey ? { replacementKey: oldItem.replacementKey } : {}),
          ...(oldItem.closeReason ? { closeReason: oldItem.closeReason } : {}),
          ...(oldItem.countedAsCompleted === false ? { countedAsCompleted: false } : {}),
          scopeHistory: structuredClone(oldItem.scopeHistory ?? []),
          executableScope: 'cancelled',
        }
      } else if (oldItem.included && (fresh.role === 'child' || fresh.role === 'summary') && (oldItem.scopeHistory?.length ?? 0) > 0) {
        merged.items[index] = { ...fresh, included: true, scopeHistory: structuredClone(oldItem.scopeHistory), relation: oldItem.relation }
      }
      // Keep local replan state across a repeated takeover of the same iteration;
      // iterationKey always follows the rebuilding root. A changed requirement is
      // not absorbed here: the baseline merge elsewhere refuses it.
      for (const field of ['requirementRevision', 'requirementDigest', 'invalidated', 'replanBlocked']) {
        if (oldItem[field] !== undefined) merged.items[index][field] = structuredClone(oldItem[field])
      }
      // Local execution->summary kind conversion is a Hive ledger fact and must
      // survive a GitHub-derived plan rebuild (before sub-issues exist on GitHub).
      if (oldItem.convertedKind === 'summary' && oldItem.cancelled !== true) {
        const cur = merged.items[index]
        merged.items[index] = {
          ...cur,
          summary: true,
          role: cur.role === 'root' ? 'root' : 'summary',
          executableScope: 'summary',
          queue: { ...(cur.queue ?? {}), ready: false, readyAt: null },
          convertedKind: 'summary',
          kindBefore: structuredClone(oldItem.kindBefore ?? null),
        }
      }
    }
    return merged
  }

  function ensureActiveRecord(next, { space, ref, issue, sessionId, model, rootKey, adjustmentId, now, role = 'child', parentKey = rootKey, directParentKey = null }) {
    let record = findIn(next, ref)
    if (record) {
      if (record.scope?.source === 'board' && record.scope.state === 'cancelled') throw new IntakeStoreError('ISSUE_CANCELLED', '已从看板取消的工单不可自动重新加入。')
      const conflict = ownershipConflictFor(next, space, rootKey, record)
      if (conflict) throw ownershipConflictError(conflict)
      if (!record.parentKey) {
        adoptStandaloneRecord(record, { rootKey, directParentKey: directParentKey ?? parentKey, role, now, sessionId })
      } else if (directParentKey && !record.directParentKey) {
        record.directParentKey = directParentKey
      }
    } else {
      const created = upsert(next, { space, ref, issue, sessionId, model, startRequested: false, parentKey, directParentKey, role, claimMainSession: false })
      record = next.intakes.find(item => item.id === created.record.id)
    }
    // Q77: one execution ticket belongs to one owning main. Reusing this record never grants a
    // second main shared scheduling rights; directParentKey only tracks the hierarchy parent.
    if (record.scope?.state !== 'active') {
      record.scope = { state: 'active', activatedAt: now, adjustmentId }
    }
    record.activity.push({ type: 'scope-appended', at: now, sessionId, adjustmentId, issueKey: ref.key, iterationKey: rootKey, parentKey: record.parentKey ?? rootKey, id: newActivityId() })
    record.updatedAt = now
    return record
  }

  function cancelRecord(next, { ref, sessionId, adjustmentId, reason, replacementKey, now, rootKey }) {
    const record = findIn(next, ref)
    if (!record) return { record: null, outcome: 'missing', activeRoots: [] }
    // Q77: only the recorded owning main may cancel or replace its child. A losing plan's
    // mention (legacy shared shape) can never mutate the real owner's record or scope.
    if (record.parentKey && record.parentKey !== rootKey) {
      return { record, outcome: 'deferred', activeRoots: [record.parentKey] }
    }
    const activeRoots = iterationRootsIncluding(next, record.spaceId, ref.key)
    // Another iteration still authorizes this ticket: leave its record and scope byte-identical.
    if (activeRoots.length > 0) return { record, outcome: 'deferred', activeRoots }
    record.scope = {
      state: 'cancelled',
      cancelledAt: now,
      adjustmentId,
      reason,
      ...(replacementKey ? { replacementKey } : {}),
    }
    record.activity.push({ type: 'scope-cancelled', at: now, sessionId, adjustmentId, reason, iterationKey: rootKey, ...(replacementKey ? { replacementKey } : {}), id: newActivityId() })
    record.updatedAt = now
    return { record, outcome: 'cancelled', activeRoots: [] }
  }

  function appendPlanItem(root, change, { adjustmentId, now, sessionId }) {
    const item = findPlanItem(root, change.ref.key)
    if (item) {
      if (item.included && item.cancelled !== true) return { changed: false, item }
      item.scopeHistory = [...(item.scopeHistory ?? []), { at: now, action: 'append', sessionId, adjustmentId, includedBefore: Boolean(item.included), cancelledBefore: Boolean(item.cancelled) }]
      const relation = item.relation
      const revision = item.requirementRevision
      const digest = item.requirementDigest
      Object.assign(item, structuredClone(change.item))
      item.requirementRevision = Number.isSafeInteger(revision) ? revision : 1
      item.requirementDigest = digest ?? null
      item.relation = relation ?? change.item.relation
      item.included = true
      item.cancelled = false
      delete item.cancelReason
      delete item.replacementKey
      item.reason = null
      item.executableScope = item.summary === true || item.role === 'summary'
        ? 'summary'
        : (item.readiness?.readyToStart ? 'ready' : 'takeover-blocked')
      return { changed: true, item }
    }
    const created = {
      ...structuredClone(change.item),
      iterationKey: root.repoKey + '#' + root.number,
      requirementRevision: Number.isSafeInteger(change.item.requirementRevision) ? change.item.requirementRevision : 1,
      scopeHistory: [{ at: now, action: 'append', sessionId, adjustmentId, includedBefore: false, cancelledBefore: false }],
    }
    root.plan.items.push(created)
    return { changed: true, item: created }
  }

  function cancelPlanItem(root, { ref, adjustmentId, now, sessionId, reason, replacementKey }) {
    const item = findPlanItem(root, ref.key)
    if (!item || !item.included) throw new IntakeStoreError('TARGET_NOT_IN_SCOPE', `${ref.key} 不在当前迭代的执行清单中，无法取消。`)
    item.scopeHistory = [...(item.scopeHistory ?? []), { at: now, action: 'cancel', sessionId, adjustmentId, includedBefore: true, reason, ...(replacementKey ? { replacementKey } : {}) }]
    item.included = false
    item.cancelled = true
    item.cancelReason = reason
    if (replacementKey) item.replacementKey = replacementKey
    item.executableScope = 'cancelled'
    return item
  }

  function appendAdjustment(root, { action, adjustmentId, now, sessionId, targets, change, extra = {}, notification }) {
    const adjustment = {
      id: adjustmentId,
      at: now,
      sessionId,
      action,
      targets,
      change,
      ...extra,
      notification: { intent: notification, delivered: false, deliveryTask: 'T59b/#83' },
    }
    root.adjustments = [...(root.adjustments ?? []), adjustment]
    root.activity.push({ type: 'scope-adjustment', at: now, sessionId, adjustmentId, action, targets: targets.map(target => target.key) })
    return adjustment
  }

  /** Persist direct-user owner-split grants per (repoKey, grantedForKey), keeping legacy fields readable. */
  function storeOwnerSplitGrant(record, grant) {
    if (!record || !grant || typeof grant !== 'object') return false
    let changed = false
    const sameSlot = value => Boolean(value && value.repoKey === grant.repoKey && value.grantedForKey === grant.grantedForKey)
    for (const target of [record.plan, record].filter(Boolean)) {
      if (target.plan && target.plan !== record.plan) continue
      const list = Array.isArray(target.ownerSplitAuthorizations) ? structuredClone(target.ownerSplitAuthorizations) : []
      const legacy = target.ownerSplitAuthorization ?? null
      if (legacy && !list.some(grantEntry => grantEntry?.id === legacy.id || sameSlot(grantEntry))) list.push(structuredClone(legacy))
      const index = list.findIndex(sameSlot)
      if (index >= 0) {
        if (list[index]?.id !== grant.id || JSON.stringify(list[index]) !== JSON.stringify(grant)) {
          list[index] = structuredClone(grant)
          changed = true
        }
      } else {
        list.push(structuredClone(grant))
        changed = true
      }
      if (JSON.stringify(target.ownerSplitAuthorizations) !== JSON.stringify(list)) {
        target.ownerSplitAuthorizations = list
        changed = true
      }
      if (!target.ownerSplitAuthorization) {
        target.ownerSplitAuthorization = structuredClone(grant)
        changed = true
      } else if (sameSlot(target.ownerSplitAuthorization) && target.ownerSplitAuthorization.id !== grant.id) {
        target.ownerSplitAuthorization = structuredClone(grant)
        changed = true
      }
    }
    return changed
  }

  // Bind a start request to the exact native user/message and its turn/start
  // sequence observed by intake.js while the real user turn was open. The
  // authorization layer never has to rediscover authority from unrelated history.
  function normalizeStartSource(source) {
    if (!source || typeof source !== 'object') return null
    const userSeq = Number.isSafeInteger(source.userSeq) ? source.userSeq : null
    const turnSeq = Number.isSafeInteger(source.turnSeq) ? source.turnSeq : null
    const turn = Number.isSafeInteger(source.turn) ? source.turn : null
    return userSeq === null ? null : { userSeq, turnSeq, turn, ...(source.intentProof ? { intentProof: source.intentProof } : {}), ...(source.managerProof ? { managerProof: source.managerProof } : {}) }
  }

  function sameStartSource(left, right) {
    return Boolean(left && right
      && left.userSeq === right.userSeq && left.turnSeq === right.turnSeq && left.turn === right.turn
      && (left.managerProof ?? null) === (right.managerProof ?? null))
  }

  function canBackfillLegacyStandalone(next, { space, ref, record, standalone, sessionId, plan = null, hasActiveExecution = false }) {
    if (!standalone || standalone.initiatedBy?.kind !== 'space-manager') return false
    if (standalone.repoKey !== ref.repoKey || standalone.repoKey !== record.repoKey) return false
    if (!space?.multiRepoMode || !space.coordinationRepo) return false
    if (standalone.initiatedBy.sessionId !== sessionId || standalone.initiatedBy.workspaceId !== space.coordinationRepo.workspaceId) return false
    const repo = space.businessRepos?.find(item => item.workspaceId === standalone.workspaceId && repositoryKey(item) === ref.repoKey) ?? null
    if (!repo || repo.owner?.id !== standalone.ownerId) return false
    const hasChildren = next.intakes.some(item => item.spaceId === space.id && (item.parentKey === ref.key || item.directParentKey === ref.key))
    return isLegacyManagerStandaloneCandidate({
      space,
      repo,
      sessionId,
      existing: record,
      hasPlan: Boolean(plan),
      hasParent: false,
      hasChildren,
      hasActiveExecution,
    })
  }

  /** Upsert one intake into a cloned document. Commit-time main-session invariant applies to every record. */
  // Only an explicit new native takeover reaches this path. Discovery, retries and
  // checkpoint expansion keep using the ordinary (non-reviving) upsert contract.
  function renewCancelled(next, { space, ref, issue, sessionId, startSource, retake, standalone, plan, hasActiveExecution = false }) {
    if (!retake) return
    const record = findIn(next, ref)
    const scope = record?.scope
    const source = normalizeStartSource(startSource)
    if (!record || record.spaceId !== space.id || record.id !== retake.intakeId || scope?.state !== 'cancelled'
      || scope.source !== 'board' || scope.adjustmentId !== retake.adjustmentId || !source || issue.state !== 'OPEN') {
      throw new IntakeStoreError('RETAKE_CHANGED', '取消记录或接管指令已变化，请重新确认。')
    }
    const now = new Date().toISOString()
    const prior = record.startIntent
    if (prior?.sessionId === sessionId && prior.source?.userSeq >= source.userSeq
      || record.takeover.sessionId === sessionId && record.takeover.source?.userSeq >= source.userSeq) {
      throw new IntakeStoreError('STALE_RETAKE', '旧指令不能恢复已取消的工单，请重新发送接管指令。')
    }
    const owner = record.parentKey ? next.intakes.find(r => r.spaceId === space.id && `${r.repoKey}#${r.number}` === record.parentKey) : record
    if (!owner || (record.parentKey && (owner.scope?.state === 'cancelled' || owner.issueState === 'CLOSED'))) {
      throw new IntakeStoreError('OWNER_INACTIVE', '所属主单已取消或关闭，请先重新接管主单。')
    }
    const item = findPlanItem(owner, ref.key)
    if (record.parentKey && (!item || !retake.child || item.replacementKey)) throw new IntakeStoreError('OWNER_CHANGED', '请在原主单核实子单归属。')
    if (item) {
      item.scopeHistory = [...(item.scopeHistory ?? []), { at: now, action: 'append', sessionId, adjustmentId: scope.adjustmentId, cancelledBefore: true }]
      Object.assign(item, retake.child, { included: true, cancelled: false })
      delete item.cancelReason
      owner.updatedAt = now
    }
    record.cancellationHistory = [...(record.cancellationHistory ?? []), { ...scope, intakeId: record.id, takeover: record.takeover, startIntent: prior, queue: record.queue, sessionId: retake.sessionId }]
    record.id = `intake-${randomUUID()}`
    record.scope = { state: 'active', activatedAt: now, adjustmentId: scope.adjustmentId }
    record.takeover = { state: 'taken-over', takenOverAt: now, sessionId, source, model: retake.model }
    record.startIntent = { requested: false, requestedAt: null, sessionId: null, model: null }
    record.updatedAt = now
    record.issueState = issue.state
    record.issueClosedAt = null
    if (standalone && (record.standalone || canBackfillLegacyStandalone(next, { space, ref, record, standalone, sessionId, plan, hasActiveExecution }))) {
      record.standalone = { ...structuredClone(standalone), createdAt: now }
    } else if (record.standalone) {
      delete record.standalone.ownerHandoff
    }
    if (!plan && record.plan && !record.plan.items.some(i => i.key !== ref.key && i.included)) delete record.plan
    delete record.queue
    // Invalidate the previous round's batch evidence without losing the historical plan.
    const renewed = new Set([ref.key])
    if (!record.parentKey) {
      for (const child of next.intakes) {
        if (child.spaceId !== space.id || child.parentKey !== ref.key || child.scope?.state === 'cancelled') continue
        renewed.add(`${child.repoKey}#${child.number}`)
        child.startIntent = { requested: false, requestedAt: null, sessionId: null, model: null }
        child.updatedAt = now
      }
    }
    for (const handoff of next.planHandoffs ?? []) {
      if (handoff.spaceId !== space.id) continue
      const removed = handoff.issueKeys.filter(key => renewed.has(key))
      if (removed.length) handoff.supersededKeys = [...new Set([...(handoff.supersededKeys ?? []), ...removed])]
    }
    for (const skip of next.confirmationSkips ?? []) {
      if (skip.spaceId === space.id && renewed.has(skip.issueKey) && skip.status === 'active') Object.assign(skip, { status: 'superseded', supersededAt: now })
    }
    appendActivity(record, { type: 'takeover', at: now, sessionId, model: retake.model, adjustmentId: scope.adjustmentId })
  }

  function upsert(next, { space, ref, issue, sessionId, model = null, startRequested = false, startSource = null, startSessionId = sessionId, parentKey = null, directParentKey = null, role = 'root', plan = null, queue = null, claimMainSession = true, standalone = null, ownerSplitAuthorization = null, origin = null, worktreeMode = null, workKind = null, verificationTarget = null, hasActiveExecution = false }) {
    const recordedMain = next.intakes.find(record => record.spaceId === space.id && record.mainSessionId)?.mainSessionId
    if (claimMainSession && recordedMain && recordedMain !== sessionId) {
      throw new IntakeStoreError('MAIN_SESSION_MISMATCH', `空间「${space.name}」的总管主会话已记录为 ${recordedMain}，请在该主会话中操作，避免从另一普通会话改认主会话。`)
    }
    const existing = next.intakes.find(item => item.repoKey === ref.repoKey && item.number === ref.number)
    const now = new Date().toISOString()
    if (existing) {
      if (existing.spaceId !== space.id) {
        throw new IntakeStoreError('SPACE_OWNERSHIP_CONFLICT', `工单 ${ref.owner}/${ref.repo}#${ref.number} 已由空间「${existing.spaceName}」接管。`)
      }
      if (existing.scope?.source === 'board' && existing.scope.state === 'cancelled') throw new IntakeStoreError('ISSUE_CANCELLED', '该工单已从看板取消，不重复接管。')
      let startRecorded = false
      // A fresh explicit user turn may bind a legacy unbound record, or replace an
      // old binding that was revoked/superseded. Repeating the identical current
      // turn is idempotent. Without a current native turn source, never invent one
      // from history; existing stop/forbidden gates remain independent of this field.
      const source = normalizeStartSource(startSource)
      const previousSource = existing.startIntent?.source ?? null
      const sameBoundTurn = existing.startIntent?.requested === true && source !== null && previousSource !== null
        && existing.startIntent.sessionId === startSessionId
        && previousSource.userSeq === source.userSeq && previousSource.turnSeq === source.turnSeq && previousSource.turn === source.turn
      if (startRequested && (!existing.startIntent.requested || (source !== null && !sameBoundTurn))) {
        existing.startIntent = { requested: true, requestedAt: now, sessionId: startSessionId, model, ...(source ? { source } : {}) }
        appendActivity(existing, { type: 'start-requested', at: now, sessionId: startSessionId, model })
        existing.updatedAt = now
        startRecorded = true
      }
      if (directParentKey && !existing.directParentKey) existing.directParentKey = directParentKey
      const freshBaseline = baselineFromIssue(issue)
      // A repeat takeover refreshes a matching baseline (or fills a legacy one), but never absorbs an
      // external change: a differing read keeps the old baseline so the next check must classify it.
      if (!existing.baseline || sameBaselineContent(existing.baseline, freshBaseline)) existing.baseline = freshBaseline
      if (claimMainSession && !existing.mainSessionId) existing.mainSessionId = sessionId
      const observedAt = Date.parse(issue.updatedAt)
      const previousObservation = Date.parse(existing.issueUpdatedAt)
      if (Number.isFinite(observedAt) && (!Number.isFinite(previousObservation) || observedAt >= previousObservation)) {
        existing.issueState = issue.state
        existing.issueUpdatedAt = issue.updatedAt
        existing.issueClosedAt = issue.state === 'CLOSED' ? issue.closedAt ?? null : null
      }
      if (plan) existing.plan = mergePlan(existing.plan, plan)
      // The first handoff keeps its initiator; only the current owner-session
      // snapshot may be refreshed for the same owner identity.
      if (existing.standalone && standalone && standalone.repoKey === existing.standalone.repoKey
        && standalone.ownerId === existing.standalone.ownerId && standalone.ownerSessionId
        && standalone.ownerSessionId !== existing.standalone.ownerSessionId) {
        existing.standalone.ownerSessionId = standalone.ownerSessionId
        delete existing.standalone.ownerHandoff
      } else if (!existing.standalone && startRecorded && source !== null
        && canBackfillLegacyStandalone(next, { space, ref, record: existing, standalone, sessionId, plan, hasActiveExecution })) {
        const previousTakeover = existing.takeover
        existing.standalone = { ...structuredClone(standalone), createdAt: now }
        existing.takeover = { state: 'taken-over', takenOverAt: now, sessionId, source, model }
        appendActivity(existing, {
          type: 'standalone-backfilled',
          at: now,
          sessionId,
          ownerId: standalone.ownerId,
          repoKey: existing.repoKey,
          previousTakeover: structuredClone(previousTakeover),
        })
        existing.updatedAt = now
      }
      if (ownerSplitAuthorization) storeOwnerSplitGrant(existing, ownerSplitAuthorization)
      if (worktreeMode !== null && worktreeMode !== undefined) {
        if (existing.worktreeMode !== worktreeMode) {
          existing.worktreeMode = worktreeMode
          appendActivity(existing, { type: 'worktree-mode-updated', at: now, sessionId, mode: worktreeMode })
          existing.updatedAt = now
        }
        if (workKind !== null && workKind !== undefined) existing.workKind = workKind
        else if (worktreeMode === 'worktree') existing.workKind = 'code'
      } else if (workKind !== null && workKind !== undefined) {
        existing.workKind = workKind
      }
      if (verificationTarget !== null && verificationTarget !== undefined) {
        existing.verificationTarget = structuredClone(verificationTarget)
        existing.updatedAt = now
      }
      if (queue) existing.queue = queueSnapshot(queue, existing.queue ?? null, now)
      return { record: structuredClone(existing), created: false, startRecorded }
    }

    const snapshot = queueSnapshot(queue, null, now)
    const boundSource = normalizeStartSource(startSource)
    const record = {
      id: `intake-${randomUUID()}`,
      spaceId: space.id,
      spaceName: space.name,
      mainSessionId: claimMainSession ? sessionId : (recordedMain ?? null),
      ...(space.multiRepoMode && space.coordinationRepo && repositoryKey(space.coordinationRepo) === ref.repoKey ? { coordinationOnly: true } : {}),
      repoKey: ref.repoKey,
      host: ref.host,
      owner: ref.owner,
      repo: ref.repo,
      number: ref.number,
      url: issue.url,
      title: issue.title,
      issueState: issue.state,
      labels: issue.labels,
      bodyExcerpt: issue.bodyExcerpt,
      bodyTruncated: issue.bodyTruncated,
      issueUpdatedAt: issue.updatedAt,
      issueClosedAt: issue.state === 'CLOSED' ? issue.closedAt ?? null : null,
      baseline: baselineFromIssue(issue),
      parentKey: parentKey ?? null,
      directParentKey: directParentKey ?? null,
      role,
      ...(plan ? { plan: structuredClone(plan) } : {}),
      ...(standalone ? { standalone: { ...structuredClone(standalone), createdAt: now } } : {}),
      ...(snapshot ? { queue: snapshot } : {}),
      ...(origin && typeof origin === 'object' ? { origin: structuredClone(origin) } : {}),
      ...(worktreeMode !== null && worktreeMode !== undefined ? { worktreeMode } : {}),
      ...(workKind !== null && workKind !== undefined ? { workKind } : {}),
      ...(verificationTarget !== null && verificationTarget !== undefined ? { verificationTarget: structuredClone(verificationTarget) } : {}),
      takeover: { state: 'taken-over', takenOverAt: now, sessionId, model },
      startIntent: startRequested
        ? { requested: true, requestedAt: now, sessionId: startSessionId, model, ...(boundSource ? { source: boundSource } : {}) }
        : { requested: false, requestedAt: null, sessionId: null, model: null },
      activity: [
        { type: 'takeover', at: now, sessionId, model, id: newActivityId() },
        ...(startRequested ? [{ type: 'start-requested', at: now, sessionId: startSessionId, model, id: newActivityId() }] : []),
      ],
      createdAt: now,
      updatedAt: now,
    }
    if (ownerSplitAuthorization) storeOwnerSplitGrant(record, ownerSplitAuthorization)
    next.intakes.push(record)
    return { record: structuredClone(record), created: true, startRecorded: Boolean(startRequested) }
  }

  return {
    refreshManagerOrder(isPassed) {
      let next
      for (const [index, item] of document.intakes.entries()) {
        if (!item.queue?.after || item.scope?.state === 'cancelled') continue
        const wait = `等待 ${item.queue.after} 成功交付并通过独立审查`
        const passed = isPassed(item)
        const waiting = item.queue.blockers.includes(wait)
        if ((waiting && passed) || (!waiting && !passed)) {
          next ??= structuredClone(document)
          const q = next.intakes[index].queue
          q.blockers = passed ? q.blockers.filter(message => message !== wait) : [...q.blockers, wait]
          q.ready = passed && q.blockers.length === 0 && !item.hold?.active && item.issueState === 'OPEN'
          q.readyAt = q.ready ? new Date().toISOString() : null
        }
      }
      if (next) commit(next)
    },
    listTakeovers() {
      return structuredClone(document.intakes)
    },
    getTakeover(ref) {
      const record = find(ref.repoKey, ref.number)
      return record ? structuredClone(record) : undefined
    },
    // Explicit board cancellation is terminal for this intake, including roots and standalone issues.
    cancelIssue({ spaceId, repoKey, number, intakeId, reason, closeGitHub }) {
      const next = structuredClone(document)
      const ref = { repoKey, number, key: `${repoKey}#${number}` }
      const record = findIn(next, ref)
      if (!record || record.spaceId !== spaceId || record.id !== intakeId) throw new IntakeStoreError('INTAKE_CHANGED', '工单归属已变化，请刷新。')
      if (record.scope?.state === 'cancelled' || record.issueState === 'CLOSED') throw new IntakeStoreError('ISSUE_INACTIVE', '工单已取消或关闭。')
      const rootKey = record.parentKey ?? ref.key
      const now = new Date().toISOString()
      const change = { ref, reason, now, rootKey, adjustmentId: `adjust-${randomUUID()}`, sessionId: 'ui:user' }
      for (const key of iterationRootsIncluding(next, spaceId, ref.key)) {
        if (key !== rootKey && key !== ref.key) throw new IntakeStoreError('OWNERSHIP_CONFLICT', '另一个迭代仍包含该工单，需先核实归属。')
        const root = next.intakes.find(r => r.spaceId === spaceId && `${r.repoKey}#${r.number}` === key)
        cancelPlanItem(root, change)
        root.updatedAt = now
      }
      const result = cancelRecord(next, change)
      if (result.outcome !== 'cancelled') throw new IntakeStoreError('OWNERSHIP_CONFLICT', '工单仍在其他迭代中。')
      // Unknown is persisted before any network write. Retries never replay a lost close receipt.
      record.scope.source = 'board'
      record.scope.github = closeGitHub ? 'unknown' : 'skipped'
      record.startIntent.requested = false
      if (record.queue) Object.assign(record.queue, { ready: false, readyAt: null, resume: false })
      commit(next)
      return structuredClone(record)
    },
    recordCancellationClose({ repoKey, number, intakeId, adjustmentId, github, reason }) {
      const next = structuredClone(document)
      const record = findIn(next, { repoKey, number })
      if (!record || record.id !== intakeId || record.scope?.state !== 'cancelled' || record.scope.adjustmentId !== adjustmentId || record.scope.github !== 'unknown') {
        throw new IntakeStoreError('INTAKE_CHANGED', '原取消记录已变化，需核对远端结果。')
      }
      const at = new Date().toISOString()
      record.scope.github = github
      record.scope.githubReason = reason
      record.updatedAt = at
      appendActivity(record, { type: 'cancellation-close', at, sessionId: 'ui:user', adjustmentId, github, reason })
      commit(next)
    },
    /**
     * Persist the confirmation evidence for a real per-repository handoff separately
     * from intake ownership. Only absent ticket records are created, each as an
     * independent root. Existing roots/children, their real plans and start consents
     * are left byte-identical; confirmation never rewrites the ownership tree.
     */
    registerPlanHandoff({ space, plan, entries = [], sessionId, model = null, startSource = null }) {
      if (!space?.id || !plan?.planId || !Array.isArray(plan.items) || !Array.isArray(plan.handoff?.ownerEnvelopes)) {
        throw new IntakeStoreError('INVALID_PLAN_HANDOFF', '缺少真实按仓交办计划，无法登记确认依据。')
      }
      const next = structuredClone(document)
      const recordedMain = next.intakes.find(record => record.spaceId === space.id && record.mainSessionId)?.mainSessionId
      if (recordedMain && recordedMain !== sessionId) {
        throw new IntakeStoreError('MAIN_SESSION_MISMATCH', `空间「${space.name}」的总管主会话已记录为 ${recordedMain}。`)
      }
      const now = new Date().toISOString()
      const issueKeys = [...new Set(entries.map(entry => entry.ref.key))].sort()
      const boundSource = normalizeStartSource(startSource)
      const handoff = {
        planId: plan.planId, spaceId: space.id, mainSessionId: sessionId,
        registeredAt: now, issueKeys, plan: structuredClone(plan),
        ...(boundSource ? { source: boundSource } : {}),
      }
      next.planHandoffs = [...(next.planHandoffs ?? []).filter(item => item.planId !== plan.planId), handoff]
      const records = []
      const createdKeys = []
      const existingKeys = []
      const foreignKeys = []
      for (const { ref, issue } of entries) {
        const existing = next.intakes.find(item => item.repoKey === ref.repoKey && item.number === ref.number)
        if (existing) {
          if (existing.spaceId === space.id) { existingKeys.push(ref.key); records.push(structuredClone(existing)) }
          else foreignKeys.push(ref.key)
          continue
        }
        if (!issue) throw new IntakeStoreError('ISSUE_REQUIRED', `缺少 ${ref.key} 的工单快照，无法登记交办。`)
        const result = upsert(next, {
          space, ref, issue, sessionId, model, startRequested: true,
          queue: { ready: true, blockers: [] }, claimMainSession: true,
        })
        createdKeys.push(ref.key)
        records.push(result.record)
      }
      commit(next)
      return { handoff: structuredClone(handoff), records, createdKeys, existingKeys, foreignKeys }
    },
    /** Latest handoff containing this ticket in this space; evidence only, never ownership. */
    getPlanHandoff({ spaceId, issueKey } = {}) {
      const handoffs = document.planHandoffs ?? []
      for (let index = handoffs.length - 1; index >= 0; index -= 1) {
        const handoff = handoffs[index]
        if (handoff?.spaceId === spaceId && handoff.issueKeys?.includes(issueKey) && !handoff.supersededKeys?.includes(issueKey)) return structuredClone(handoff)
      }
      return undefined
    },
    /** #146: persisted one-shot skip of owner confirmation for an explicitly named ticket in the current native user turn. */
    registerConfirmationSkip({ spaceId, issueKey, planId = null, mainSessionId, userSeq, turnSeq = null, turn = null, text = '' } = {}) {
      if (typeof spaceId !== 'string' || spaceId === '' || typeof issueKey !== 'string'
        || !/^[^/\s#]+\/[^/\s#]+\/[^/\s#]+#[1-9]\d*$/.test(issueKey)
        || typeof mainSessionId !== 'string' || mainSessionId === ''
        || !Number.isSafeInteger(userSeq) || userSeq <= 0) {
        throw new IntakeStoreError('CONFIRMATION_SKIP_SOURCE_INVALID', '跳过负责人确认必须绑定当前原生用户回合来源、空间与完整工单标识。')
      }
      const hashAt = issueKey.lastIndexOf('#')
      const repoKey = issueKey.slice(0, hashAt)
      const number = Number(issueKey.slice(hashAt + 1))
      const next = structuredClone(document)
      const target = next.intakes.find(item => item.spaceId === spaceId && item.repoKey === repoKey && item.number === number)
      if (!target || target.takeover?.state !== 'taken-over' || target.issueState === 'CLOSED'
        || target.scope?.state === 'cancelled' || target.hold?.active === true || target.queue?.hold) {
        throw new IntakeStoreError('CONFIRMATION_SKIP_NOT_ALLOWED', `工单 ${issueKey} 当前不可跳过负责人确认（未接管、已关闭、范围已取消或存在人工暂缓）。`)
      }
      const boundPlanId = planId ?? null
      const list = next.confirmationSkips ?? []
      const prior = [...list].reverse().find(item => item.spaceId === spaceId && item.issueKey === issueKey && item.mainSessionId === mainSessionId && item.planId === boundPlanId && item.source.userSeq === userSeq) ?? null
      if (prior) {
        return { changed: false, record: structuredClone(prior) }
      }
      const now = new Date().toISOString()
      for (const item of list) {
        if (item.spaceId === spaceId && item.issueKey === issueKey && item.status === 'active') {
          item.status = 'superseded'
          item.supersededAt = now
          item.consumedAt = null
        }
      }
      const record = {
        id: 'cskip-' + createHash('sha256').update([spaceId, issueKey, boundPlanId ?? '', mainSessionId, String(userSeq)].join('\n')).digest('hex').slice(0, 20),
        spaceId, issueKey, planId: boundPlanId, mainSessionId,
        source: { kind: 'native-user-turn', sessionId: mainSessionId, userSeq, turnSeq: Number.isSafeInteger(turnSeq) ? turnSeq : null, turn: Number.isSafeInteger(turn) ? turn : null, text: String(text ?? ''), registeredAt: now },
        status: 'active', registeredAt: now, consumedAt: null, supersededAt: null,
        consumedDeliveryId: null, executionId: null, sessionId: null, worktreePath: null,
      }
      next.confirmationSkips = [...list, record]
      commit(next)
      return { changed: true, record: structuredClone(record) }
    },
    /** Pure read of the active skip for one ticket in one space. */
    getActiveConfirmationSkip({ spaceId, issueKey } = {}) {
      const list = document.confirmationSkips ?? []
      for (let index = list.length - 1; index >= 0; index -= 1) {
        const skip = list[index]
        if (skip.spaceId === spaceId && skip.issueKey === issueKey && skip.status === 'active') return structuredClone(skip)
      }
      return null
    },
    listConfirmationSkips({ spaceId = null } = {}) {
      return (document.confirmationSkips ?? []).filter(item => spaceId === null || item.spaceId === spaceId).map(item => structuredClone(item))
    },
    /** Consume one active skip on the real first delivery and bind session/worktree evidence. */
    consumeConfirmationSkip({ spaceId, issueKey, skipId, executionId = null, sessionId = null, worktreePath = null, deliveryId = null } = {}) {
      const next = structuredClone(document)
      const target = (next.confirmationSkips ?? []).find(item => item.id === skipId && item.spaceId === spaceId && item.issueKey === issueKey)
      if (!target || target.status !== 'active') return { changed: false, record: target ? structuredClone(target) : null }
      target.status = 'consumed'
      target.consumedAt = new Date().toISOString()
      target.executionId = executionId ?? null
      target.sessionId = sessionId ?? null
      target.worktreePath = worktreePath ?? null
      target.consumedDeliveryId = deliveryId ?? null
      commit(next)
      return { changed: true, record: structuredClone(target) }
    },
    takeOver({ space, ref, issue, sessionId, model = null, startRequested = false, startSource = null, queue = null, claimMainSession = true, standalone = null, ownerSplitAuthorization = null, origin = null, worktreeMode = null, workKind = null, verificationTarget = null, retake = null, hasActiveExecution = false }) {
      // Synchronous commit-time invariant: once a space's main session is recorded, no other
      // session can overwrite it even when two readIssue calls raced before reaching the store.
      const next = structuredClone(document)
      renewCancelled(next, { space, ref, issue, sessionId, startSource, retake, standalone, hasActiveExecution })
      const result = upsert(next, { space, ref, issue, sessionId, model, startRequested, startSource, queue, claimMainSession, standalone, ownerSplitAuthorization, origin, worktreeMode, workKind, verificationTarget, hasActiveExecution })
      commitTakeover(next, retake)
      return result
    },
    /**
     * Backfill standalone manager ownership onto an eligible legacy business-repo
     * root record using already-verified original start evidence (no new user turn).
     * Never mutates startIntent, queue, baseline, mainSessionId, or non-eligible records.
     */
    backfillManagerStandalone({ space, ref, standalone, sessionId = standalone?.initiatedBy?.sessionId ?? null, expectedId, expectedSource, hasActiveExecution = false }) {
      const next = structuredClone(document)
      const record = findIn(next, ref)
      if (!record) throw new IntakeStoreError('NOT_TAKEN_OVER', `工单 ${ref.owner}/${ref.repo}#${ref.number} 尚未被 Hive 接管。`)
      if (expectedId !== undefined && record.id !== expectedId) throw new IntakeStoreError('INTAKE_CHANGED', '接管记录已变化，未补齐独立单归属。')
      if (record.standalone) return { changed: false, record: structuredClone(record) }
      if (record.scope?.state === 'cancelled') throw new IntakeStoreError('ISSUE_CANCELLED', '已取消工单请走取消后重新接管，不能直接补齐归属。')
      const expected = normalizeStartSource(expectedSource)
      if (record.startIntent?.requested !== true || record.startIntent.sessionId !== sessionId || !expected || !sameStartSource(record.startIntent.source, expected)) {
        throw new IntakeStoreError('SOURCE_MISMATCH', '原交办来源证据不匹配，未补齐独立单归属。')
      }
      if (!canBackfillLegacyStandalone(next, { space, ref, record, standalone, sessionId, hasActiveExecution })) {
        throw new IntakeStoreError('BACKFILL_NOT_ELIGIBLE', '该记录不满足旧业务仓独立单安全补齐条件，未修改。')
      }
      const now = new Date().toISOString()
      const nextStandalone = validateStandaloneMetadata({ ...structuredClone(standalone), createdAt: now }, { repoKey: record.repoKey })
      const previousTakeover = record.takeover
      record.standalone = nextStandalone
      if (record.takeover?.sessionId !== sessionId) {
        record.takeover = { state: 'taken-over', takenOverAt: now, sessionId, source: expected, model: record.takeover?.model ?? null }
      }
      appendActivity(record, {
        type: 'standalone-backfilled',
        at: now,
        sessionId,
        ownerId: nextStandalone.ownerId,
        repoKey: record.repoKey,
        previousTakeover: structuredClone(previousTakeover),
      })
      record.updatedAt = now
      commit(next)
      return { changed: true, record: structuredClone(record) }
    },
    /** Bind the owner's real native session after handoff without changing who initiated the standalone issue. */
    bindStandaloneOwner({ ref, ownerId, ownerSessionId }) {
      const existing = find(ref.repoKey, ref.number)
      if (!existing) throw new IntakeStoreError('NOT_TAKEN_OVER', `工单 ${ref.owner}/${ref.repo}#${ref.number} 尚未被 Hive 接管。`)
      if (!existing.standalone) throw new IntakeStoreError('NOT_STANDALONE', '该工单不是业务仓独立单，不能绑定独立单负责人会话。')
      if (existing.standalone.ownerId !== ownerId) throw new IntakeStoreError('OWNER_IDENTITY_CHANGED', '负责人身份与独立单登记不一致，未绑定会话。')
      if (typeof ownerSessionId !== 'string' || ownerSessionId.trim() === '') {
        throw new IntakeStoreError('INVALID_OWNER_SESSION', '负责人原生会话 ID 不能为空。')
      }
      if (existing.standalone.ownerSessionId === ownerSessionId) {
        return { changed: false, record: structuredClone(existing) }
      }
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = next.intakes.find(item => item.id === existing.id)
      target.standalone.ownerSessionId = ownerSessionId
      delete target.standalone.ownerHandoff
      appendActivity(target, { type: 'standalone-owner-bound', at: now, sessionId: ownerSessionId, ownerId, repoKey: target.repoKey })
      target.updatedAt = now
      commit(next)
      return { changed: true, record: structuredClone(target) }
    },
    /** Persist the latest attempt/receipt for the single owner handoff under its stable native request key. */
    recordStandaloneOwnerHandoff({ ref, receipt }) {
      const existing = find(ref.repoKey, ref.number)
      if (!existing) throw new IntakeStoreError('NOT_TAKEN_OVER', `工单 ${ref.owner}/${ref.repo}#${ref.number} 尚未被 Hive 接管。`)
      if (!existing.standalone) throw new IntakeStoreError('NOT_STANDALONE', '该工单不是业务仓独立单，不能登记负责人移交回执。')
      if (receipt?.ownerId !== existing.standalone.ownerId) throw new IntakeStoreError('OWNER_IDENTITY_CHANGED', '负责人身份与独立单登记不一致，未登记移交回执。')
      if (existing.standalone.ownerSessionId !== receipt?.sessionId) throw new IntakeStoreError('INVALID_OWNER_SESSION', '移交回执的会话不是当前已绑定的业务仓负责人会话。')
      const now = new Date().toISOString()
      const normalized = validateStandaloneOwnerHandoff({ version: 1, ...structuredClone(receipt), at: typeof receipt?.at === 'string' && receipt.at !== '' ? receipt.at : now })
      const next = structuredClone(document)
      const target = next.intakes.find(item => item.id === existing.id)
      target.standalone.ownerHandoff = normalized
      target.updatedAt = now
      commit(next)
      return { record: structuredClone(target), handoff: structuredClone(normalized) }
    },
    takeOverPlan({ space, rootRef, rootIssue, plan, included, sessionId, model = null, startRequested = false, startSource = null, claimMainSession = true, worktreeMode = null, workKind = null, verificationTarget = null, retake = null }) {
      if (!claimMainSession && space.multiRepoMode && space.coordinationRepo && repositoryKey(space.coordinationRepo) !== rootRef.repoKey
        && plan.items?.some(item => item.included && item.repoKey !== rootRef.repoKey)) {
        throw new IntakeStoreError('COORDINATION_REQUIRED', '跨仓联动须由协调仓主单接管。')
      }
      const next = structuredClone(document)
      const now = new Date().toISOString()
      const rootExisting = findIn(next, rootRef)
      if (rootExisting && rootExisting.spaceId !== space.id) {
        throw new IntakeStoreError('SPACE_OWNERSHIP_CONFLICT', `工单 ${rootRef.owner}/${rootRef.repo}#${rootRef.number} 已由空间「${rootExisting.spaceName}」接管。`)
      }
      if (rootExisting?.parentKey && rootExisting.parentKey !== rootRef.key) {
        throw ownershipConflictError(ownershipConflictFor(next, space, rootRef.key, rootExisting))
      }
      renewCancelled(next, { space, ref: rootRef, issue: rootIssue, sessionId, startSource, retake, plan })
      const rootItem = plan.items?.find(item => item.key === rootRef.key)
      const rootSummary = rootItem?.summary === true || rootItem?.role === 'summary'
      const root = upsert(next, { space, ref: rootRef, issue: rootIssue, sessionId, model, startRequested: startRequested && !rootSummary, startSource, role: 'root', plan, queue: rootItem?.queue ?? null, claimMainSession, worktreeMode, workKind, verificationTarget })
      const storedRoot = next.intakes.find(item => item.id === root.record.id)
      const auth = findPlanItem(storedRoot, rootRef.key)?.authorization
      if (auth && startRequested && normalizeStartSource(startSource)) {
        auth.startSource = normalizeStartSource(startSource)
        auth.sessionId = sessionId
      }
      const records = [root]
      const ownershipConflicts = []
      for (const entry of included) {
        if (entry.item.role === 'root' || entry.ref.key === rootRef.key) continue
        const current = findPlanItem(storedRoot, entry.ref.key)
        if (current && (current.cancelled || current.included === false)) continue
        const existing = findIn(next, entry.ref)
        if (existing?.parentKey === rootRef.key && existing.spaceId === space.id && existing.scope?.source === 'board' && existing.scope.state === 'cancelled') {
          if (current) cancelPlanItem(storedRoot, { ref: entry.ref, ...existing.scope, sessionId: 'ui:user', now })
          continue
        }
        const conflict = ownershipConflictFor(next, space, rootRef.key, existing)
        if (conflict) {
          const recorded = { ...conflict, requestedBy: rootRef.key, key: entry.ref.key, recordedAt: now }
          markPlanItemOwnershipConflict(current, recorded, now)
          ownershipConflicts.push(recorded)
          continue
        }
        const summary = entry.item.summary === true || entry.item.role === 'summary'
        if (existing && !existing.parentKey) {
          adoptStandaloneRecord(existing, {
            rootKey: rootRef.key,
            directParentKey: entry.item.parentKey ?? rootRef.key,
            role: summary ? 'summary' : 'child',
            now,
            sessionId,
          })
        }
        // Start intent is recorded separately from readiness: an authorized child waiting on a
        // dependency must not need a second explicit start later. Only the owning main's
        // first adoption may record it; a conflicting other main never reaches this branch.
        records.push(upsert(next, {
          space, ref: entry.ref, issue: entry.issue, sessionId, model,
          startRequested: startRequested && !summary, startSource,
          role: summary ? 'summary' : 'child',
          parentKey: entry.item.iterationKey ?? rootRef.key,
          directParentKey: entry.item.parentKey ?? rootRef.key,
          queue: entry.item?.queue ?? null, claimMainSession,
        }))
      }
      commitTakeover(next, retake)
      return {
        record: root.record,
        created: root.created,
        startRecorded: records.some(result => result.startRecorded),
        records: records.map(result => result.record),
        includedKeys: records.map(result => result.record.repoKey + '#' + result.record.number),
        plan: structuredClone(storedRoot.plan),
        ownershipConflicts,
      }
    },
    refreshPlan({ ref, sessionId, plan, summary, issueSnapshot = null }) {
      const existing = find(ref.repoKey, ref.number)
      if (!existing) return { found: false }
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = next.intakes.find(item => item.id === existing.id)
      target.plan = structuredClone(plan)
      appendActivity(target, { type: 'progress-query', at: now, sessionId, recheck: summary })
      applyIssueSnapshot(target, issueSnapshot, { now, sessionId })
      target.updatedAt = now
      commit(next)
      return { found: true, record: structuredClone(target) }
    },
    /** Persist verification evidence for a standalone taken-over ticket without inventing a plan. */
    recordStandaloneDependencyVerification({ ref, sessionId, verifications, ready = false, blockers = [], summary = null }) {
      const existing = find(ref.repoKey, ref.number)
      if (!existing) return { found: false }
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = next.intakes.find(item => item.id === existing.id)
      target.dependencyVerifications = structuredClone(verifications)
      const previous = target.queue ?? {}
      const isReady = ready === true
      target.queue = {
        ...previous,
        ready: isReady,
        readyAt: isReady ? (previous.ready === true && previous.readyAt ? previous.readyAt : now) : null,
        blockers: [...(blockers ?? [])],
        manualPriority: previous.manualPriority ?? 0,
        unlockCount: previous.unlockCount ?? 0,
        resume: previous.resume === true,
      }
      appendActivity(target, { type: 'progress-query', at: now, sessionId, recheck: summary })
      target.updatedAt = now
      commit(next)
      return { found: true, record: structuredClone(target) }
    },
    recordExternalReview({ ref, sessionId, review, holds = [] }) {
      const existing = find(ref.repoKey, ref.number)
      if (!existing) return { found: false, heldKeys: [] }
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = next.intakes.find(item => item.id === existing.id)
      target.externalReview = structuredClone(review)
      target.activity.push({
        type: 'external-change-check',
        at: now,
        sessionId,
        decision: review.decision,
        summary: review.summary ?? null,
        itemCount: review.items.length,
      })
      target.updatedAt = now
      const heldKeys = []
      for (const hold of holds) {
        const record = next.intakes.find(item => item.repoKey + '#' + item.number === hold.key)
        if (!record) continue
        record.hold = {
          active: true,
          code: hold.code,
          reason: hold.reason,
          at: now,
          sessionId,
          reviewFingerprint: review.fingerprint,
        }
        record.updatedAt = now
        heldKeys.push(hold.key)
      }
      commit(next)
      return { found: true, record: structuredClone(target), heldKeys }
    },
    recordProgressQuery({ ref, sessionId, issueSnapshot = null }) {
      const existing = find(ref.repoKey, ref.number)
      if (!existing) return { found: false }
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = next.intakes.find(item => item.id === existing.id)
      appendActivity(target, { type: 'progress-query', at: now, sessionId })
      applyIssueSnapshot(target, issueSnapshot, { now, sessionId })
      target.updatedAt = now
      commit(next)
      return { found: true, record: structuredClone(target) }
    },
    /**
     * Explicit human-confirmed clear (/hive-clear-data): reset in-memory and
     * persisted intake records atomically. Native sessions and Git are untouched.
     */
    clearAll() {
      commit({ version: 1, intakes: [] })
    },
    /**
     * Physically drop activity entries older than the history horizon. Activity
     * is history only: takeover/start intent, plan, queue and main-session state
     * live in their own fields and are never touched, so pending work is kept
     * and no task is closed, authorized or resumed. Each entry expires from its
     * own `at`; later progress queries do not extend earlier entries.
     */
    pruneHistory({ nowMs = Date.now(), retentionMs = HISTORY_RETENTION_MS } = {}) {
      const next = structuredClone(document)
      let removed = 0
      for (const record of next.intakes) {
        // Persist the pre-prune identity of legacy entries in the SAME atomic save
        // as the deletion, so a kept event never changes id after an older entry goes.
        record.activity.forEach((entry, index) => {
          if (entry && typeof entry === 'object' && (typeof entry.id !== 'string' || entry.id === '')) entry.id = String(index)
        })
        const kept = record.activity.filter(entry => !isHistoryExpired(entry?.at, nowMs, retentionMs))
        removed += record.activity.length - kept.length
        record.activity = kept
      }
      if (removed > 0) commit(next)
      return { removed }
    },

    /** Append-only lifecycle note used when a space is unbound: the ticket itself is preserved. */
    recordSpaceUnbound({ ref, spaceName, disposition, at = null }) {
      const existing = find(ref.repoKey, ref.number)
      if (!existing) return { found: false }
      const now = at ?? new Date().toISOString()
      // Idempotent under retry: an identical latest note is not duplicated.
      const last = existing.activity.at(-1)
      if (last?.type === 'space-unbound' && last?.spaceName === spaceName && last?.disposition === disposition) {
        return { found: true, record: structuredClone(existing) }
      }
      const next = structuredClone(document)
      const target = next.intakes.find(item => item.id === existing.id)
      target.activity.push({ type: 'space-unbound', at: now, spaceName, disposition })
      target.updatedAt = now
      commit(next)
      return { found: true, record: structuredClone(target) }
    },
    /**
     * Adjust the manual priority of exactly one taken-over issue, addressed by its full
     * repository key and number (same-number issues in other repositories are separate
     * records and never change). Only the persisted ledger field and the activity log
     * of THIS record are written. The adjustment never grants start intent, never
     * touches readiness/dependency state and never creates sessions: a task whose
     * dependencies are unmet stays out of the ready queue no matter how high the
     * priority, and ordering itself is still derived by ready-queue.js.
     */
    setManualPriority({ repoKey, number, priority, sessionId, model = null }) {
      if (typeof repoKey !== 'string' || repoKey.trim() === '' || !Number.isSafeInteger(number) || number <= 0) {
        throw new IntakeStoreError('INVALID_ISSUE_REF', '必须提供完整仓库键 repoKey 与正整数工单编号。')
      }
      if (typeof priority !== 'number' || !Number.isFinite(priority)) {
        throw new IntakeStoreError('INVALID_PRIORITY', '人工优先级必须是有限数字。')
      }
      const existing = find(repoKey.trim(), number)
      if (!existing) {
        throw new IntakeStoreError('INTAKE_NOT_FOUND', '工单 ' + repoKey.trim() + '#' + number + ' 尚未被 Hive 接管，无法调整人工优先级。')
      }
      const previous = typeof existing.queue?.manualPriority === 'number' && Number.isFinite(existing.queue.manualPriority)
        ? existing.queue.manualPriority
        : 0
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = next.intakes.find(item => item.id === existing.id)
      target.queue = target.queue ?? { ready: false, readyAt: null, blockers: [], manualPriority: 0, unlockCount: 0, resume: false }
      target.queue.manualPriority = priority
      target.activity.push({ type: 'priority-adjusted', at: now, sessionId, model, from: previous, to: priority })
      target.updatedAt = now
      commit(next)
      return { record: structuredClone(target), previous, manualPriority: priority }
    },
    /**
     * Atomically apply an already-authorized repo-owner split: persist the trusted
     * grant (first time only), append formal children under one included parent,
     * promote a split leaf parent to a summary, and create records that inherit the
     * original in-scope start permission. Existing independent ownership is never overwritten.
     */
    /**
     * Atomically convert a ticket between execution and summary kind (#213).
     * Preserves the original start grant, queue snapshot and verified Git worktree
     * baseline on the record ledger; never mutates any child record's scope,
     * cancellation or start intent (cancelled children are never revived here).
     */
    applyOwnerConvert({ space, ref, targetKind, sessionId, evidence = {}, remaining = null, now = null }) {
      if (targetKind !== 'summary' && targetKind !== 'execution') {
        throw new IntakeStoreError('OWNER_CONVERT_KIND_INVALID', '转换目标类型只能是 summary 或 execution。')
      }
      const at = now ?? new Date().toISOString()
      const targetKey = ref.key ?? (ref.repoKey + '#' + ref.number)
      const next = structuredClone(document)
      const record = findIn(next, ref)
      if (!record) throw new IntakeStoreError('ITERATION_NOT_FOUND', '工单 ' + targetKey + ' 尚未被 Hive 接管。')
      if (record.spaceId !== space.id) throw new IntakeStoreError('SPACE_OWNERSHIP_CONFLICT', '工单 ' + targetKey + ' 不属于空间「' + space.name + '」。')

      if (targetKind === 'summary') {
        if (record.role === 'summary' && record.kindConversion?.state === 'summary') {
          return { changed: false, record: structuredClone(record), root: structuredClone(record) }
        }
        const fromRole = record.role ?? (record.directParentKey ? 'child' : 'root')
        const { worktreeBaseline = null, reason: conversionReason = null, ...extraEvidence } = evidence
        const queueBefore = structuredClone(record.queue ?? null)
        record.kindConversion = {
          state: 'summary', from: fromRole, to: 'summary', at, bySessionId: sessionId,
          ...(conversionReason ? { reason: conversionReason } : {}),
          originalStartRequested: record.startIntent?.requested === true,
          queueBefore, worktreeBaseline: structuredClone(worktreeBaseline),
          evidence: structuredClone(extraEvidence),
        }
        record.role = 'summary'
        record.queue = { ...(record.queue ?? {}), ready: false, readyAt: null }
        record.startIntent = { ...(record.startIntent ?? {}), requested: false }
        record.updatedAt = at
        appendActivity(record, { type: 'kind-converted', at, sessionId, from: fromRole, to: 'summary', ...(conversionReason ? { reason: conversionReason } : {}) })

        for (const docRecord of next.intakes) {
          if (docRecord.spaceId !== space.id || !Array.isArray(docRecord.plan?.items)) continue
          for (const item of docRecord.plan.items) {
            if (item?.key !== targetKey || item.cancelled === true || item.included === false) continue
            if (item.convertedKind !== 'summary' || !item.kindBefore) {
              item.kindBefore = {
                role: item.role ?? null, summary: item.summary === true,
                executableScope: item.executableScope ?? null, queue: structuredClone(item.queue ?? null),
              }
            }
            item.summary = true
            if (item.role !== 'root') item.role = 'summary'
            item.executableScope = 'summary'
            item.queue = { ...(item.queue ?? {}), ready: false, readyAt: null }
            item.convertedKind = 'summary'
          }
          if (docRecord.id !== record.id && docRecord.plan.items.some(item => item?.key === targetKey && item.convertedKind === 'summary')) {
            docRecord.updatedAt = at
          }
        }
        commit(next)
        const root = next.intakes.find(candidate => candidate.spaceId === space.id && candidate.plan?.items?.some(item => item?.key === targetKey)) ?? record
        return { changed: true, record: structuredClone(record), root: structuredClone(root) }
      }

      const isSummaryRecord = record.role === 'summary' || record.kindConversion?.state === 'summary' || (record.plan?.items ?? []).some(item => item?.key === targetKey && item.summary === true)
      if (!isSummaryRecord) throw new IntakeStoreError('OWNER_CONVERT_NOT_SUMMARY', '工单 ' + targetKey + ' 不是汇总单，不能转回执行单。')
      const conversion = record.kindConversion ?? {}
      const queueBefore = conversion.queueBefore ?? null
      const fromRole = conversion.from && conversion.from !== 'summary' ? conversion.from : (record.directParentKey ? 'child' : 'root')
      const preservedStart = conversion.originalStartRequested === true || record.startIntent?.requested === true || (record.plan?.items ?? []).some(item => item?.key === targetKey && (item.authorization?.startRequested === true || item.authorization?.requested === true))
      let restoredPlanReady = false
      let sawPlanItem = false
      for (const docRecord of next.intakes) {
        if (docRecord.spaceId !== space.id || !Array.isArray(docRecord.plan?.items)) continue
        let touched = false
        for (const item of docRecord.plan.items) {
          if (item?.key !== targetKey || (item.convertedKind !== 'summary' && item.summary !== true)) continue
          touched = true
          sawPlanItem = true
          const kindBefore = item.kindBefore ?? {}
          item.summary = kindBefore.summary === true
          item.role = kindBefore.role ?? (item.parentKey ? 'child' : 'root')
          const ready = item.included !== false && item.cancelled !== true && !item.replanBlocked
            && (item.readiness ? item.readiness.readyToStart === true : (kindBefore.queue?.ready === true || queueBefore?.ready === true || preservedStart))
          item.executableScope = (item.cancelled === true || item.included === false) ? 'cancelled' : (ready ? 'ready' : 'takeover-blocked')
          item.queue = { ...(item.queue ?? {}), ...(kindBefore.queue ?? {}), ready, readyAt: ready ? (kindBefore.queue?.readyAt ?? queueBefore?.readyAt ?? at) : null }
          delete item.convertedKind
          delete item.kindBefore
          if (ready) restoredPlanReady = true
        }
        if (touched) docRecord.updatedAt = at
      }
      const restoredReady = record.scope?.state !== 'cancelled' && record.issueState !== 'CLOSED' && (restoredPlanReady || (!sawPlanItem && (queueBefore?.ready === true || preservedStart)))
      record.role = fromRole
      record.queue = { ...(record.queue ?? {}), ...(queueBefore ?? {}), ready: restoredReady, readyAt: restoredReady ? (queueBefore?.readyAt ?? at) : null }
      record.startIntent = { ...(record.startIntent ?? {}), requested: preservedStart }
      const auth = findPlanItem(record, targetKey)?.authorization
      if (preservedStart && auth?.startRequested && auth.sessionId && normalizeStartSource(auth.startSource)) {
        record.startIntent.sessionId = auth.sessionId
        record.startIntent.source = normalizeStartSource(auth.startSource)
      }
      record.kindConversion = {
        state: 'execution', from: 'summary', to: 'execution', at, bySessionId: sessionId,
        originalStartRequested: preservedStart,
        worktreeBaseline: structuredClone(conversion.worktreeBaseline ?? null),
        previousSummaryAt: conversion.at ?? null,
      }
      if (remaining !== null) record.remainingWork = structuredClone(remaining)
      record.updatedAt = at
      appendActivity(record, { type: 'kind-converted', at, sessionId, from: 'summary', to: 'execution', cancelledChildKeys: remaining?.cancelledChildKeys ?? [] })
      commit(next)
      const root = next.intakes.find(candidate => candidate.spaceId === space.id && candidate.plan?.items?.some(item => item?.key === targetKey)) ?? record
      return { changed: true, record: structuredClone(record), root: structuredClone(root) }
    },
    applyOwnerSplit({ space, rootRef, parentKey, grant = null, entries = [], sessionId, model = null, now = null, keepParentExecutable = false }) {
      const next = structuredClone(document)
      const root = findIn(next, rootRef)
      if (!root) throw new IntakeStoreError('ITERATION_NOT_FOUND', `工单 ${rootRef.owner}/${rootRef.repo}#${rootRef.number} 尚未被 Hive 接管。`)
      if (root.spaceId !== space.id) throw new IntakeStoreError('SPACE_OWNERSHIP_CONFLICT', `工单 ${rootRef.key} 属于空间「${root.spaceName}」，不能从空间「${space.name}」拆分。`)
      const at = now ?? new Date().toISOString()
      let changed = false
      if (!root.plan) {
        if (parentKey !== rootRef.key) throw new IntakeStoreError('ITERATION_PLAN_MISSING', `工单 ${rootRef.key} 没有执行计划，无法按授权拆分。`)
        // An independent leaf business ticket has no plan yet. Upgrading it to a summary plan
        // keeps every original takeover field, startIntent and activity entry intact.
        const takenAt = root.takeover?.takenOverAt ?? at
        const rootItem = {
          key: rootRef.key, repoKey: rootRef.repoKey, owner: rootRef.owner, repo: rootRef.repo, number: rootRef.number,
          relation: 'root', title: root.title, state: root.issueState ?? null, url: root.url,
          role: 'root', summary: false, parentKey: null, included: true,
          readiness: null, missing: [...(root.queue?.blockers ?? [])], reason: null,
          dependencies: [], dependenciesMissing: [], dependencyDetails: [], dependencyBlockers: [],
          artifactRequirements: [], dependencyConditions: [], baseBlockers: [...(root.queue?.blockers ?? [])],
          authorization: { source: 'direct-takeover-user-turn', baselineAt: takenAt, createdAt: null, startRequested: root.startIntent?.requested === true || root.kindConversion?.originalStartRequested === true },
          iterationKey: rootRef.key, requirementRevision: 1, requirementDigest: null,
          executableScope: keepParentExecutable ? (root.startIntent?.requested ? 'executor-split-retained' : 'takeover-blocked') : 'takeover-blocked',
          queue: root.queue ? structuredClone(root.queue) : { ready: false, readyAt: null, blockers: [], manualPriority: 0, unlockCount: 0, resume: false },
        }
        root.plan = {
          version: 1, generatedAt: at, scope: { mode: 'all', selected: [], excluded: [] },
          items: [rootItem], ignored: [], ignoredTotal: 0, truncated: false,
        }
        changed = true
      }
      const parent = findPlanItem(root, parentKey)
      if (!parent || !parent.included || parent.cancelled === true) throw new IntakeStoreError('OWNER_SPLIT_PARENT_NOT_IN_SCOPE', `父级工单 ${parentKey} 不在当前迭代的执行范围内，不能拆分。`)
      if (grant && storeOwnerSplitGrant(root, grant)) changed = true
      const rootAuth = findPlanItem(root, rootRef.key)?.authorization
      const origin = rootAuth?.startSource ? { sessionId: rootAuth.sessionId, source: rootAuth.startSource } : root.startIntent
      const added = []
      const unchanged = []
      for (const entry of entries) {
        const item = findPlanItem(root, entry.ref.key)
        if (item?.included && item.cancelled !== true) {
          unchanged.push({ key: entry.ref.key, title: item.title ?? entry.issue?.title ?? null, alreadyInScope: true })
          continue
        }
        const existingRecord = findIn(next, entry.ref)
        if (existingRecord) {
          if (existingRecord.spaceId !== space.id) throw new IntakeStoreError('SPACE_OWNERSHIP_CONFLICT', `工单 ${entry.ref.key} 已由空间「${existingRecord.spaceName}」接管。`)
          if (existingRecord.plan || existingRecord.role === 'root' || (existingRecord.parentKey && existingRecord.parentKey !== rootRef.key)) {
            throw new IntakeStoreError('TICKET_OWNERSHIP_CONFLICT', `工单 ${entry.ref.key} 已有独立归属，不能并入 ${rootRef.key} 的拆分范围。`)
          }
          if (!item || !item.included) throw new IntakeStoreError('TICKET_OWNERSHIP_CONFLICT', `工单 ${entry.ref.key} 已存在接管记录但不在本次拆分计划中，需核实归属。`)
        }
        root.plan.items.push(structuredClone({
          ...entry.item,
          iterationKey: rootRef.key,
          parentKey,
          relation: 'owner-split',
          ownerSplit: true,
          inheritedStart: entry.inheritedStart === true,
          requirementRevision: Number.isSafeInteger(entry.item.requirementRevision) ? entry.item.requirementRevision : 1,
          requirementDigest: entry.item.requirementDigest ?? null,
        }))
        const child = upsert(next, {
          space, ref: entry.ref, issue: entry.issue, sessionId, model,
          startRequested: entry.inheritedStart === true && entry.item.summary !== true,
          startSource: origin?.source, startSessionId: origin?.sessionId ?? null,
          parentKey: rootRef.key, directParentKey: parentKey,
          role: entry.item.summary === true ? 'summary' : 'child',
          queue: entry.item.queue ?? null, claimMainSession: false,
        })
        const storedChild = next.intakes.find(record => record.id === child.record.id)
        const appliedGrantId = entry.item.authorization?.grantedBy?.grantId ?? grant?.id ?? root.plan.ownerSplitAuthorization?.id ?? null
        if (storedChild && !existingRecord) {
          storedChild.activity.push({ type: keepParentExecutable ? 'executor-split-added' : 'owner-split-added', at, sessionId, parentKey, rootKey: rootRef.key, grantId: appliedGrantId, ...(entry.splitMeta ? { splitMeta: structuredClone(entry.splitMeta) } : {}) })
        }
        root.plan.ownerSplits = [...(root.plan.ownerSplits ?? []), {
          key: entry.ref.key, parentKey, relation: 'owner-split',
          title: entry.item.title ?? null,
          authorization: structuredClone(entry.item.authorization ?? null),
          grantId: appliedGrantId,
          inheritedStart: entry.inheritedStart === true,
          createdAt: entry.issue?.createdAt ?? null,
          relationAddedAt: entry.item.relationAddedAt ?? at,
          addedBy: entry.item.addedBy ?? null,
          created: entry.created === true,
          ...(entry.splitMeta ? { splitMeta: structuredClone(entry.splitMeta) } : {}),
          at, sessionId,
        }]
        added.push({ key: entry.ref.key, title: entry.item.title ?? null, inheritedStart: entry.inheritedStart === true, created: entry.created === true, summary: entry.item.summary === true, ...(entry.splitMeta ? { splitMeta: structuredClone(entry.splitMeta) } : {}) })
        changed = true
      }
      if (!keepParentExecutable && (!parent.summary || parent.role === 'child')) {
        parent.summary = true
        if (parent.role === 'child') parent.role = 'summary'
        parent.executableScope = 'summary'
        parent.queue = { ...(parent.queue ?? {}), ready: false, readyAt: null }
        const parentRecord = parent.repoKey && Number.isSafeInteger(parent.number) ? findIn(next, { repoKey: parent.repoKey, number: parent.number }) : null
        if (parentRecord) {
          if (parentRecord.id !== root.id) {
            parentRecord.role = 'summary'
            if (parentRecord.queue) { parentRecord.queue.ready = false; parentRecord.queue.readyAt = null }
            parentRecord.updatedAt = at
            parentRecord.activity.push({ type: 'owner-split-promoted-parent', at, sessionId, rootKey: rootRef.key })
          } else {
            // The formerly independent leaf is now its own summary root; keep its startIntent
            // and takeover ledger, only stop the execution queue.
            parentRecord.queue = { ...(parentRecord.queue ?? {}), ready: false, readyAt: null }
            parentRecord.updatedAt = at
          }
        }
        changed = true
      }
      if (changed) {
        root.plan.generatedAt = at
        root.activity.push({ type: keepParentExecutable ? 'executor-split' : 'owner-split', at, sessionId, parentKey, keepParentExecutable: keepParentExecutable === true, added: added.map(entry => entry.key), unchanged: unchanged.map(entry => entry.key), grantId: grant?.id ?? root.plan.ownerSplitAuthorization?.id ?? null })
        root.updatedAt = at
      }
      if (changed) commit(next)
      return { root: structuredClone(root), added, unchanged }
    },
    /** Atomically replace one split child, rebind downstream dependencies, and keep the parent executable. */
    applySplitReplacement({ space, rootRef, parentKey, oldRef, newEntry, downstreamKeys = [], preservedOutcomes = [], escalated = false, sessionId, model = null, now = null, reason }) {
      const next = structuredClone(document)
      const root = findIn(next, rootRef)
      if (!root) throw new IntakeStoreError('ITERATION_NOT_FOUND', `工单 ${rootRef.owner}/${rootRef.repo}#${rootRef.number} 尚未被 Hive 接管。`)
      if (root.spaceId !== space.id) throw new IntakeStoreError('SPACE_OWNERSHIP_CONFLICT', `工单 ${rootRef.key} 属于空间「${root.spaceName}」，不能从空间「${space.name}」替换子单。`)
      if (!root.plan || !Array.isArray(root.plan.items)) throw new IntakeStoreError('ITERATION_PLAN_MISSING', `工单 ${rootRef.key} 没有执行计划，无法记录子单替换。`)
      const oldItem = findPlanItem(root, oldRef.key)
      if (!oldItem) throw new IntakeStoreError('SPLIT_REPLACE_TARGET_NOT_FOUND', `执行计划中找不到待替换子单：${oldRef.key}`)
      if (oldItem.cancelled === true && oldItem.replacementKey === newEntry.ref.key) {
        return { changed: false, alreadyReplaced: true, root: structuredClone(root), oldKey: oldRef.key, newKey: newEntry.ref.key, reboundDownstream: [] }
      }
      if (oldItem.cancelled === true && oldItem.replacementKey && oldItem.replacementKey !== newEntry.ref.key) {
        throw new IntakeStoreError('SPLIT_REPLACE_ALREADY_REPLACED', `${oldRef.key} 已被其他子单（${oldItem.replacementKey}）替换。`)
      }
      const at = now ?? new Date().toISOString()
      const adjustmentId = 'split-replace-' + newActivityId()
      const rootAuth = findPlanItem(root, rootRef.key)?.authorization
      const origin = rootAuth?.startSource ? { sessionId: rootAuth.sessionId, source: rootAuth.startSource } : root.startIntent

      // 1. Add replacement child into root.plan.items + child intake record if not already included.
      let newItem = findPlanItem(root, newEntry.ref.key)
      if (!newItem || !newItem.included || newItem.cancelled === true) {
        const existingRec = findIn(next, newEntry.ref)
        if (existingRec && existingRec.spaceId !== space.id) {
          throw new IntakeStoreError('SPACE_OWNERSHIP_CONFLICT', `替代子单 ${newEntry.ref.key} 已由空间「${existingRec.spaceName}」接管。`)
        }
        if (existingRec && (existingRec.plan || existingRec.role === 'root' || (existingRec.parentKey && existingRec.parentKey !== rootRef.key))) {
          throw new IntakeStoreError('TICKET_OWNERSHIP_CONFLICT', `替代子单 ${newEntry.ref.key} 已有独立归属。`)
        }
        const createdItem = structuredClone({
          ...newEntry.item,
          iterationKey: rootRef.key,
          parentKey,
          relation: 'owner-split',
          ownerSplit: true,
          replacesKey: oldRef.key,
          inheritedStart: newEntry.inheritedStart === true,
          requirementRevision: Number.isSafeInteger(newEntry.item.requirementRevision) ? newEntry.item.requirementRevision : 1,
          requirementDigest: newEntry.item.requirementDigest ?? null,
        })
        if (newItem) {
          Object.assign(newItem, createdItem, { included: true, cancelled: false })
          delete newItem.cancelReason
          delete newItem.replacementKey
          delete newItem.closeReason
          delete newItem.countedAsCompleted
          if (newItem.executableScope === 'cancelled') delete newItem.executableScope
        }
        else { root.plan.items.push(createdItem); newItem = createdItem }
        const child = upsert(next, {
          space, ref: newEntry.ref, issue: newEntry.issue, sessionId, model,
          startRequested: newEntry.inheritedStart === true && newEntry.item.summary !== true,
          startSource: origin?.source, startSessionId: origin?.sessionId ?? null,
          parentKey: rootRef.key, directParentKey: parentKey,
          role: 'child', queue: newEntry.item.queue ?? null, claimMainSession: false,
        })
        const storedChild = next.intakes.find(record => record.id === child.record.id)
        if (storedChild) {
          storedChild.activity.push({ type: 'split-replacement-added', at, sessionId, parentKey, rootKey: rootRef.key, replacesKey: oldRef.key, preservedOutcomes: structuredClone(preservedOutcomes), ...(newEntry.splitMeta ? { splitMeta: structuredClone(newEntry.splitMeta) } : {}) })
        }
        root.plan.ownerSplits = [...(root.plan.ownerSplits ?? []), {
          key: newEntry.ref.key, parentKey, relation: 'owner-split',
          title: newEntry.item.title ?? null,
          authorization: structuredClone(newEntry.item.authorization ?? null),
          grantId: null,
          inheritedStart: newEntry.inheritedStart === true,
          createdAt: newEntry.issue?.createdAt ?? null,
          relationAddedAt: at,
          addedBy: newEntry.item.addedBy ?? null,
          created: newEntry.created === true,
          replacesKey: oldRef.key,
          ...(newEntry.splitMeta ? { splitMeta: structuredClone(newEntry.splitMeta) } : {}),
          at, sessionId,
        }]
      }

      // 2. Rebind downstream dependencies (never falsely mark ready while waiting on the replacement).
      const reboundDownstream = []
      const targetDownstream = new Set(downstreamKeys)
      for (const item of root.plan.items) {
        if (!item?.key || item.key === oldRef.key || item.key === newEntry.ref.key) continue
        const hasOldDep = Array.isArray(item.dependencies) && item.dependencies.includes(oldRef.key)
        const hasOldBlocker = Array.isArray(item.queue?.blockers) && item.queue.blockers.includes(oldRef.key)
        if (!hasOldDep && !hasOldBlocker && !targetDownstream.has(item.key)) continue
        const nextDeps = [...new Set([...(Array.isArray(item.dependencies) ? item.dependencies : []).filter(k => k !== oldRef.key), newEntry.ref.key])]
        const nextBlockers = [...new Set([...(Array.isArray(item.queue?.blockers) ? item.queue.blockers : []).filter(k => k !== oldRef.key), newEntry.ref.key])]
        const nextDetails = [
          ...(Array.isArray(item.dependencyDetails) ? item.dependencyDetails.filter(d => d?.key !== oldRef.key && d?.key !== newEntry.ref.key) : []),
          { key: newEntry.ref.key },
        ]
        item.dependencies = nextDeps
        item.dependencyBlockers = nextDeps
        item.dependencyDetails = nextDetails
        item.queue = { ...(item.queue ?? {}), ready: false, readyAt: null, blockers: nextBlockers }
        if (item.executableScope === 'ready') item.executableScope = 'takeover-blocked'
        item.scopeHistory = [...(item.scopeHistory ?? []), { at, action: 'rebind-dependency', sessionId, adjustmentId, from: oldRef.key, to: newEntry.ref.key, reason }]
        const dRecord = item.repoKey && Number.isSafeInteger(item.number) ? findIn(next, { repoKey: item.repoKey, number: item.number }) : null
        if (dRecord && dRecord.id !== root.id) {
          dRecord.queue = { ...(dRecord.queue ?? {}), ready: false, readyAt: null, blockers: [...new Set([...(Array.isArray(dRecord.queue?.blockers) ? dRecord.queue.blockers : []).filter(k => k !== oldRef.key), newEntry.ref.key])] }
          dRecord.activity.push({ type: 'dependency-rebound', at, sessionId, from: oldRef.key, to: newEntry.ref.key, reason, id: newActivityId() })
          dRecord.updatedAt = at
        }
        reboundDownstream.push(item.key)
      }

      // 3. Cancel old plan item & mark NOT_PLANNED / not counted as completed.
      cancelPlanItem(root, { ref: oldRef, adjustmentId, now: at, sessionId, reason, replacementKey: newEntry.ref.key })
      oldItem.closeReason = 'NOT_PLANNED'
      oldItem.countedAsCompleted = false
      const oldRecord = findIn(next, oldRef)
      if (oldRecord && oldRecord.id !== root.id) {
        oldRecord.scope = { state: 'cancelled', cancelledAt: at, adjustmentId, reason, replacementKey: newEntry.ref.key, closeReason: 'NOT_PLANNED', countedAsCompleted: false }
        oldRecord.queue = { ...(oldRecord.queue ?? {}), ready: false, readyAt: null, blockers: [...new Set([...(oldRecord.queue?.blockers ?? []), 'replaced-by:' + newEntry.ref.key])] }
        oldRecord.activity.push({ type: 'split-child-replaced', at, sessionId, adjustmentId, reason, replacementKey: newEntry.ref.key, closeReason: 'NOT_PLANNED', countedAsCompleted: false, preservedOutcomes: structuredClone(preservedOutcomes), id: newActivityId() })
        oldRecord.updatedAt = at
      }
      if (Array.isArray(root.plan.ownerSplits)) {
        for (const split of root.plan.ownerSplits) {
          if (split?.key === oldRef.key) {
            split.replacementKey = newEntry.ref.key
            split.replacedAt = at
            split.replaceReason = reason
            split.closeReason = 'NOT_PLANNED'
            split.countedAsCompleted = false
          }
        }
      }
      root.plan.generatedAt = at
      root.activity.push({ type: escalated ? 'owner-split-replaced' : 'executor-split-replaced', at, sessionId, parentKey, oldKey: oldRef.key, newKey: newEntry.ref.key, reboundDownstream, preservedOutcomes: structuredClone(preservedOutcomes), closeReason: 'NOT_PLANNED', countedAsCompleted: false, keepParentExecutable: true, reason, id: newActivityId() })
      root.updatedAt = at
      commit(next)
      return { changed: true, alreadyReplaced: false, root: structuredClone(root), oldKey: oldRef.key, newKey: newEntry.ref.key, reboundDownstream }
    },
    /**
     * Apply explicit append/modify/cancel changes to one iteration in a single atomic commit.
      return { record: structuredClone(target), previous, manualPriority: priority }
    },
    /**
     * Persist a scoped schedule adjustment without changing the ticket's
     * lifecycle, authorization, readiness, dependencies or any other ticket.
     * managerOrder arranges across repositories; ownerOrder only arranges within
     * the owning repository. Passing null clears that scope's adjustment.
     */
    setQueueOrder({ repoKey, number, scope, order, sessionId = null, model = null }) {
      if (typeof repoKey !== 'string' || repoKey.trim() === '' || !Number.isSafeInteger(number) || number <= 0) {
        throw new IntakeStoreError('INVALID_ISSUE_REF', '必须提供完整仓库键 repoKey 与正整数工单编号。')
      }
      if (scope !== 'manager' && scope !== 'owner') throw new IntakeStoreError('INVALID_SCHEDULE_SCOPE', '调度顺序范围只能是 manager 或 owner。')
      if (order !== null && (!Number.isSafeInteger(order) || order <= 0)) {
        throw new IntakeStoreError('INVALID_SCHEDULE_ORDER', '调度顺序必须是正整数；解除安排请传 null。')
      }
      const existing = find(repoKey.trim(), number)
      if (!existing) throw new IntakeStoreError('INTAKE_NOT_FOUND', '工单 ' + repoKey.trim() + '#' + number + ' 尚未被 Hive 接管，无法调整调度顺序。')
      const field = scope === 'manager' ? 'managerOrder' : 'ownerOrder'
      const previous = Number.isSafeInteger(existing.queue?.[field]) ? existing.queue[field] : null
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = next.intakes.find(item => item.id === existing.id)
      target.queue = target.queue ?? { ready: false, readyAt: null, blockers: [], manualPriority: 0, unlockCount: 0, resume: false }
      if (order === null) delete target.queue[field]
      else target.queue[field] = order
      target.activity.push({ type: 'queue-order-adjusted', at: now, sessionId, model, scope, field, from: previous, to: order })
      target.updatedAt = now
      commit(next)
      return { record: structuredClone(target), previous, order }
    },
    /**
     * Apply explicit append/modify/cancel changes to one iteration in a single atomic commit.
     * Cancellation only changes the named scope: the intake record, its takeover, start intent,
     * plan and activity stay on disk, marked cancelled instead of deleted.
     */
    /** Atomic CAS write for misassignment hold/resolution records and newly linked target-repo child tickets. */
    applyMisassignmentReassignment({ space, rootRef, sessionId, expectedPlan = null, nextPlan, children = [], summary = {} }) {
      const next = structuredClone(document)
      const root = findIn(next, rootRef)
      if (!root) throw new IntakeStoreError('ITERATION_NOT_FOUND', `工单 ${rootRef.key} 尚未被 Hive 接管。`)
      if (root.spaceId !== space.id) throw new IntakeStoreError('SPACE_OWNERSHIP_CONFLICT', `工单 ${rootRef.key} 属于空间「${root.spaceName}」，不能跨空间重分配。`)
      if (!root.plan) throw new IntakeStoreError('ITERATION_PLAN_MISSING', `工单 ${rootRef.key} 没有执行计划。`)
      if (expectedPlan !== null && JSON.stringify(root.plan) !== expectedPlan) {
        throw new IntakeStoreError('MISASSIGNMENT_PLAN_CONFLICT', '错派重分配期间计划已变化，未写入旧结果，请重新读取核实。')
      }
      const at = new Date().toISOString()
      root.plan = structuredClone(nextPlan)
      root.activity.push({ type: 'misassignment-update', at, sessionId, summary: structuredClone(summary), id: newActivityId() })
      root.updatedAt = at
      const added = []
      for (const child of children) {
        const existingRecord = findIn(next, child.ref)
        if (existingRecord && (existingRecord.spaceId !== space.id || (existingRecord.parentKey && existingRecord.parentKey !== rootRef.key) || existingRecord.plan || existingRecord.role === 'root')) {
          throw new IntakeStoreError('TICKET_OWNERSHIP_CONFLICT', `工单 ${child.ref.key} 已有独立归属，不能并入错派承接范围。`)
        }
        upsert(next, {
          space, ref: child.ref, issue: child.issue, sessionId, model: null,
          startRequested: child.inheritedStart === true, startSource: child.startSource ?? null, startSessionId: sessionId,
          parentKey: rootRef.key, directParentKey: child.parentKey ?? rootRef.key,
          role: 'child', queue: child.item.queue ?? null, claimMainSession: false,
        })
        const stored = findIn(next, child.ref)
        if (stored && !existingRecord) {
          stored.activity.push({ type: 'misassignment-added', at, sessionId, requestId: child.requestId ?? null, sourceIssueKey: child.sourceIssueKey ?? null, rootKey: rootRef.key, id: newActivityId() })
          added.push(child.ref.key)
        }
      }
      commit(next)
      return { root: structuredClone(root), added }
    },
    adjustScope({ space, rootRef, changes, sessionId, model = null, claimMainSession = true }) {
      const next = structuredClone(document)
      const root = findIn(next, rootRef)
      if (!root) throw new IntakeStoreError('ITERATION_NOT_FOUND', `工单 ${rootRef.owner}/${rootRef.repo}#${rootRef.number} 尚未被 Hive 接管。`)
      if (root.spaceId !== space.id) throw new IntakeStoreError('SPACE_OWNERSHIP_CONFLICT', `工单 ${rootRef.key} 属于空间「${root.spaceName}」，不能从空间「${space.name}」调整。`)
      if (!root.plan) throw new IntakeStoreError('ITERATION_PLAN_MISSING', `工单 ${rootRef.key} 没有执行计划，无法调整在途范围。`)
      const recordedMain = next.intakes.find(record => record.spaceId === space.id && record.mainSessionId)?.mainSessionId
      const isBoundCoordSession = activeCoordinationSessionId(root) === sessionId
      if (recordedMain && recordedMain !== sessionId && !isBoundCoordSession) {
        throw new IntakeStoreError('MAIN_SESSION_MISMATCH', `空间「${space.name}」的总管主会话已记录为 ${recordedMain}，请在该主会话中操作，避免从另一普通会话改认主会话。`)
      }
      if (!recordedMain && !isBoundCoordSession) {
        if (!claimMainSession) throw new IntakeStoreError('MAIN_SESSION_REQUIRED', '请在该迭代的总管主会话中调整在途范围。')
        root.mainSessionId = sessionId
      }
      const now = new Date().toISOString()
      const adjustments = []
      for (const change of changes) {
        const adjustmentId = `adjust-${randomUUID()}`
        if (change.action === 'append') {
          const applied = appendPlanItem(root, change, { adjustmentId, now, sessionId })
          if (!applied.changed) {
            adjustments.push({
              id: null, action: 'append', changed: false,
              target: { key: change.ref.key, repoKey: change.ref.repoKey, number: change.ref.number, title: change.item.title },
              message: '已在当前迭代范围内，未重复追加或询问。',
            })
            continue
          }
          const record = ensureActiveRecord(next, {
            space, ref: change.ref, issue: change.issue, sessionId, model, rootKey: rootRef.key, adjustmentId, now,
            role: change.item.summary ? 'summary' : 'child', parentKey: change.item.iterationKey ?? rootRef.key,
            directParentKey: change.item.parentKey ?? rootRef.key,
          })
          const targets = [{ key: change.ref.key, repoKey: change.ref.repoKey, number: change.ref.number, title: change.item.title, ownerIdentity: change.owner }]
          const adjustment = appendAdjustment(root, {
            action: 'append', adjustmentId, now, sessionId, targets,
            change: '追加到在途执行清单',
            notification: change.owner ? [{ ownerId: change.owner.id, ownerName: change.owner.displayName, repoKey: change.ref.repoKey, reason: '工单已追加到当前迭代，需纳入执行与交付' }] : [],
          })
          adjustments.push({ ...structuredClone(adjustment), changed: true, recordId: record.id })
        } else if (change.action === 'cancel') {
          const item = cancelPlanItem(root, { ref: change.ref, adjustmentId, now, sessionId, reason: '用户取消当前迭代范围' })
          const recordResult = cancelRecord(next, { ref: change.ref, sessionId, adjustmentId, reason: '用户取消当前迭代范围', now, rootKey: rootRef.key })
          const targets = [{ key: change.ref.key, repoKey: change.ref.repoKey, number: change.ref.number, title: item.title, ownerIdentity: item.ownerIdentity ?? change.owner ?? null }]
          const adjustment = appendAdjustment(root, {
            action: 'cancel', adjustmentId, now, sessionId, targets,
            change: '从在途执行清单取消；原接管记录与已完成成果保留',
            notification: targets[0].ownerIdentity ? [{ ownerId: targets[0].ownerIdentity.id, ownerName: targets[0].ownerIdentity.displayName, repoKey: change.ref.repoKey, reason: '工单已从当前迭代取消，停止后续派发但保留原记录' }] : [],
          })
          adjustment.recordPreserved = Boolean(recordResult.record)
          adjustment.recordOutcome = recordResult.outcome
          adjustment.stillActiveIn = recordResult.activeRoots
          adjustments.push({
            ...structuredClone(adjustment), changed: true,
            recordId: recordResult.record?.id ?? null,
          })
        } else {
          // Re-check inside the commit: a concurrent adjustment may have included the target after our pre-read.
          const toItem = findPlanItem(root, change.to.key)
          if (toItem?.included && toItem.cancelled !== true) {
            throw new IntakeStoreError('TARGET_ALREADY_IN_SCOPE', `${change.to.key} 已在当前迭代中，替换已取消，未做任何写入。`)
          }
          const fromItem = cancelPlanItem(root, { ref: change.from, adjustmentId, now, sessionId, reason: `已由 ${change.to.key} 替换`, replacementKey: change.to.key })
          const fromRecord = cancelRecord(next, { ref: change.from, sessionId, adjustmentId, reason: `已由 ${change.to.key} 替换`, replacementKey: change.to.key, now, rootKey: rootRef.key })
          appendPlanItem(root, { action: 'append', ref: change.to, item: change.item, owner: change.owner }, { adjustmentId, now, sessionId })
          const record = ensureActiveRecord(next, {
            space, ref: change.to, issue: change.issue, sessionId, model, rootKey: rootRef.key, adjustmentId, now,
            role: change.item.summary ? 'summary' : 'child', parentKey: change.item.iterationKey ?? rootRef.key,
            directParentKey: change.item.parentKey ?? rootRef.key,
          })
          const targets = [
            { key: change.from.key, repoKey: change.from.repoKey, number: change.from.number, title: fromItem.title, ownerIdentity: fromItem.ownerIdentity ?? null },
            { key: change.to.key, repoKey: change.to.repoKey, number: change.to.number, title: change.item.title, ownerIdentity: change.owner },
          ]
          const intent = targets.filter(target => target.ownerIdentity).map(target => ({ ownerId: target.ownerIdentity.id, ownerName: target.ownerIdentity.displayName, repoKey: target.repoKey, reason: '迭代范围已替换，原工单停止派发并保留记录，新工单纳入执行' }))
          const adjustment = appendAdjustment(root, {
            action: 'modify', adjustmentId, now, sessionId, targets,
            change: `替换 ${change.from.key} → ${change.to.key}`,
            extra: { from: targets[0].key, to: targets[1].key },
            notification: intent,
          })
          adjustment.replacedRecordOutcome = fromRecord.outcome
          adjustment.replacedStillActiveIn = fromRecord.activeRoots
          adjustments.push({
            ...structuredClone(adjustment), changed: true,
            recordId: record.id,
            replacedRecordId: fromRecord.record?.id ?? null,
          })
        }
        root.updatedAt = now
      }
      // A scope change supersedes any expansion snapshot. An old background
      // checkpoint must never rewrite this new scope or resurrect cancelled work.
      if (root.plan?.expansionCheckpoint) delete root.plan.expansionCheckpoint
      commit(next)
      return { root: structuredClone(root), adjustments }
    },
    /**
     * Persist one local replan. Only existing plan items may be patched, so a
     * requirement change can never add scope; items outside the patch stay byte-identical.
     */
    applyReplan({ space, rootRef, sessionId, claimMainSession = false, reviewFingerprint = null, decision = null, items = [], summary = {}, expectedPlan = null }) {
      const next = structuredClone(document)
      const root = findIn(next, rootRef)
      if (!root) throw new IntakeStoreError('ITERATION_NOT_FOUND', `工单 ${rootRef.owner}/${rootRef.repo}#${rootRef.number} 尚未被 Hive 接管。`)
      if (root.spaceId !== space.id) throw new IntakeStoreError('SPACE_OWNERSHIP_CONFLICT', `工单 ${rootRef.key} 属于空间「${root.spaceName}」，不能从空间「${space.name}」重排。`)
      if (!root.plan) throw new IntakeStoreError('ITERATION_PLAN_MISSING', `工单 ${rootRef.key} 没有执行计划，无法局部重排。`)
      if (expectedPlan !== null && JSON.stringify(root.plan) !== expectedPlan) {
        throw new IntakeStoreError('REPLAN_CONFLICT', '重排期间迭代范围或计划已变化，未写入旧结果。')
      }
      const recordedMain = next.intakes.find(record => record.spaceId === space.id && record.mainSessionId)?.mainSessionId
      if (claimMainSession && recordedMain && recordedMain !== sessionId) {
        throw new IntakeStoreError('MAIN_SESSION_MISMATCH', `空间「${space.name}」的总管主会话已记录为 ${recordedMain}，请在该主会话中操作，避免从另一普通会话改认主会话。`)
      }
      const now = new Date().toISOString()
      const seen = new Set()
      for (const entry of items) {
        if (!entry || typeof entry.key !== 'string' || seen.has(entry.key)) throw new IntakeStoreError('REPLAN_TARGET_INVALID', '重排目标必须是唯一的完整工单标识。')
        seen.add(entry.key)
        const item = findPlanItem(root, entry.key)
        if (!item) throw new IntakeStoreError('REPLAN_TARGET_NOT_IN_PLAN', `${entry.key} 不属于迭代 ${rootRef.key} 的计划；重排不得新增范围。`)
        if (entry.requirementRevision !== undefined) item.requirementRevision = entry.requirementRevision
        if (entry.requirementDigest !== undefined) item.requirementDigest = entry.requirementDigest
        if (entry.invalidated !== undefined) item.invalidated = structuredClone(entry.invalidated)
        if (entry.replanBlocked === null) delete item.replanBlocked
        else if (entry.replanBlocked !== undefined) item.replanBlocked = structuredClone(entry.replanBlocked)
        if (entry.patch) Object.assign(item, structuredClone(entry.patch))
      }
      const replan = {
        id: `replan-${randomUUID()}`,
        at: now,
        sessionId,
        reviewFingerprint,
        decision,
        direct: [...new Set(summary.direct ?? [])],
        dependents: [...new Set(summary.dependents ?? [])],
        supersededDeliveries: [...new Set(summary.supersededDeliveries ?? [])],
        unchanged: [...new Set(summary.unchanged ?? [])],
      }
      root.replans = [...(root.replans ?? []), replan]
      root.activity.push({ type: 'replan', at: now, sessionId, direct: replan.direct, dependents: replan.dependents, supersededDeliveries: replan.supersededDeliveries })
      root.updatedAt = now
      commit(next)
      return { root: structuredClone(root), replan: structuredClone(replan) }
    },
    /** Record a native-verified scope notification delivery for an affected owner only (T59b/#83). */
    recordScopeNotificationDelivery({ rootRef, adjustmentId, delivery, now = new Date().toISOString() }) {
      if (!delivery || typeof delivery.repoKey !== 'string' || !delivery.repoKey
        || typeof delivery.sessionId !== 'string' || !delivery.sessionId
        || typeof delivery.exchangeId !== 'string' || !delivery.exchangeId
        || typeof delivery.requestId !== 'string' || !delivery.requestId) {
        throw new IntakeStoreError('INVALID_NOTIFY_DELIVERY', '通知送达回执缺少负责人仓键、会话、交流或请求标识。')
      }
      const next = structuredClone(document)
      const root = next.intakes.find(item => item.repoKey === rootRef?.repoKey && item.number === rootRef?.number)
      if (!root) throw new IntakeStoreError('ITERATION_NOT_FOUND', '接管迭代根记录不存在，不能登记范围通知送达。')
      const adjustment = (root.adjustments ?? []).find(item => item.id === adjustmentId)
      if (!adjustment || !adjustment.notification || !Array.isArray(adjustment.notification.intent)) {
        throw new IntakeStoreError('ADJUSTMENT_NOT_FOUND', `调整记录 ${adjustmentId} 不存在或未登记通知意图。`)
      }
      const notification = adjustment.notification
      const intent = notification.intent.find(item => item.repoKey === delivery.repoKey && (item.ownerId == null || item.ownerId === (delivery.ownerId ?? null)))
      if (!intent) throw new IntakeStoreError('NOTIFY_TARGET_NOT_AFFECTED', `仓 ${delivery.repoKey} 不在调整 ${adjustmentId} 的受影响负责人意图中，拒绝标记送达。`)
      const deliveries = (Array.isArray(notification.deliveries) ? notification.deliveries : []).filter(item => item.repoKey !== delivery.repoKey && item.exchangeId !== delivery.exchangeId)
      const entry = {
        repoKey: delivery.repoKey,
        ownerId: delivery.ownerId ?? intent.ownerId ?? null,
        sessionId: delivery.sessionId,
        exchangeId: delivery.exchangeId,
        requestId: delivery.requestId,
        deliveredAt: typeof delivery.deliveredAt === 'string' && delivery.deliveredAt ? delivery.deliveredAt : now,
        verifiedBy: 'native-session-request',
      }
      deliveries.push(entry)
      const requiredRepoKeys = [...new Set(notification.intent.map(item => item.repoKey))]
      const covered = requiredRepoKeys.every(key => deliveries.some(item => item.repoKey === key))
      notification.deliveries = deliveries
      notification.delivered = covered
      notification.deliveredAt = covered ? now : null
      root.updatedAt = now
      commit(next)
      return { adjustment: structuredClone(adjustment), delivered: notification.delivered }
    },

    /** Append one bounded trace entry to an already taken-over ticket; never creates a ticket. */
    recordActivity({ repoKey, number, type, sessionId, detail = null }) {
      const existing = find(repoKey, number)
      if (!existing) return { found: false }
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = next.intakes.find(item => item.id === existing.id)
      target.activity.push({ type: String(type).slice(0, 120), at: now, sessionId: sessionId ?? null, detail: detail === null ? null : structuredClone(detail) })
      target.updatedAt = now
      commit(next)
      return { found: true, record: structuredClone(target) }
    },
    /** Persist one objective post-intervention recheck snapshot (idempotent by fingerprint). */
    recordInterventionCheck({ repoKey, number, check }) {
      const existing = find(repoKey, number)
      if (!existing) return { found: false, created: false }
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = next.intakes.find(item => item.id === existing.id)
      target.interventionChecks ??= []
      const latest = target.interventionChecks.at(-1)
      if (latest && latest.fingerprint === check.fingerprint) {
        return { found: true, created: false, record: structuredClone(existing), check: structuredClone(latest) }
      }
      target.interventionChecks = [...target.interventionChecks, structuredClone(check)].slice(-50)
      target.activity.push({ type: 'intervention-recheck', at: now, sessionId: null, detail: { fingerprint: check.fingerprint, verdict: check.judgement?.verdict ?? null, contractChanged: check.contractChange?.changed === true } })
      target.updatedAt = now
      commit(next)
      return { found: true, created: true, record: structuredClone(target), check: structuredClone(check) }
    },
    /** Update delivery receipts of a recorded intervention recheck by fingerprint. */
    recordInterventionNotifications({ repoKey, number, fingerprint, notifications }) {
      const existing = find(repoKey, number)
      if (!existing) return { found: false }
      const next = structuredClone(document)
      const target = next.intakes.find(item => item.id === existing.id)
      const entry = (target.interventionChecks ?? []).findLast(item => item.fingerprint === fingerprint)
      if (!entry) return { found: false }
      entry.notifications = structuredClone(notifications)
      target.updatedAt = new Date().toISOString()
      commit(next)
      return { found: true, check: structuredClone(entry) }
    },
    recordResearchDelivery({ ref, sessionId, model = null, delivery }) {
      const existing = find(ref.repoKey, ref.number)
      if (!existing) {
        throw new IntakeStoreError('NOT_TAKEN_OVER', `工单 ${ref.owner}/${ref.repo}#${ref.number} 尚未被 Hive 接管，不能交付调研。`)
      }
      if (!canDeliverResearch(existing, sessionId)) {
        throw new IntakeStoreError('MAIN_SESSION_MISMATCH', `工单 ${ref.owner}/${ref.repo}#${ref.number} 只能由记录的总管主会话、独立单原接管会话或已绑定负责人会话交付调研。`)
      }
      const duplicate = (existing.researchDeliveries ?? []).find(item => item.digest === delivery.digest)
      if (duplicate) {
        return { found: true, created: false, record: structuredClone(existing), delivery: structuredClone(duplicate) }
      }
      const now = new Date().toISOString()
      const entry = {
        id: `research-${randomUUID()}`,
        digest: delivery.digest,
        deliveredAt: now,
        sessionId,
        model,
        summary: delivery.report.summary,
        findings: structuredClone(delivery.findings),
        pendingDecisions: structuredClone(delivery.report.pendingDecisions),
        markdown: delivery.markdown,
        remote: {
          state: 'not-posted',
          reason: '本切片不写 GitHub；仅保存本地交付记录与可发布正文，真实评论未核验。',
        },
      }
      const next = structuredClone(document)
      const target = next.intakes.find(item => item.id === existing.id)
      if (!target.researchDeliveries) target.researchDeliveries = []
      target.researchDeliveries.push(entry)
      target.activity.push({ type: 'research-delivery', at: now, sessionId, model, deliveryId: entry.id, digest: entry.digest, remote: { state: 'not-posted' } })
      target.updatedAt = now
      commit(next)
      return { found: true, created: true, record: structuredClone(target), delivery: structuredClone(entry) }
    },
    recordResearchDeliveryReceipt({ ref, digest, sessionId, commentUrl, commentId = null }) {
      if (typeof commentUrl !== 'string' || commentUrl === '') {
        throw new IntakeStoreError('INVALID_RECEIPT', '发布回执缺少可复查的评论链接，不能标记为已发布。')
      }
      const existing = find(ref.repoKey, ref.number)
      if (!existing) throw new IntakeStoreError('NOT_TAKEN_OVER', `工单 ${ref.owner}/${ref.repo}#${ref.number} 尚未被 Hive 接管。`)
      if (!canDeliverResearch(existing, sessionId)) {
        throw new IntakeStoreError('MAIN_SESSION_MISMATCH', `工单 ${ref.owner}/${ref.repo}#${ref.number} 只能由记录的总管主会话、独立单原接管会话或已绑定负责人会话登记调研回执。`)
      }
      const recorded = (existing.researchDeliveries ?? []).find(item => item.digest === digest)
      if (!recorded) throw new IntakeStoreError('DELIVERY_NOT_FOUND', '未找到对应的本地调研交付记录。')
      if (recorded.remote.state === 'posted') {
        return { found: true, updated: false, record: structuredClone(existing), delivery: structuredClone(recorded) }
      }
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = next.intakes.find(item => item.id === existing.id)
      const entry = target.researchDeliveries.find(item => item.digest === digest)
      entry.remote = { state: 'posted', commentUrl, commentId, verifiedAt: now }
      target.activity.push({ type: 'research-published', at: now, sessionId, deliveryId: entry.id, digest, commentUrl })
      target.updatedAt = now
      commit(next)
      return { found: true, updated: true, record: structuredClone(target), delivery: structuredClone(entry) }
    },
    getResearchDelivery(ref, digest) {
      const existing = find(ref.repoKey, ref.number)
      const delivery = (existing?.researchDeliveries ?? []).find(item => item.digest === digest)
      return delivery ? structuredClone(delivery) : undefined
    },
    markResearchDeliveryUnverified({ ref, digest, sessionId, reason, attemptedCommentUrl = null }) {
      const existing = find(ref.repoKey, ref.number)
      if (!existing) throw new IntakeStoreError('NOT_TAKEN_OVER', `工单 ${ref.owner}/${ref.repo}#${ref.number} 尚未被 Hive 接管。`)
      if (!canDeliverResearch(existing, sessionId)) throw new IntakeStoreError('MAIN_SESSION_MISMATCH', '只能由记录的总管主会话或独立单授权交付会话标记发布状态。')
      const recorded = (existing.researchDeliveries ?? []).find(item => item.digest === digest)
      if (!recorded) throw new IntakeStoreError('DELIVERY_NOT_FOUND', '未找到对应的本地调研交付记录。')
      if (recorded.remote.state === 'posted') {
        return { found: true, updated: false, record: structuredClone(existing), delivery: structuredClone(recorded) }
      }
      const now = new Date().toISOString()
      const alreadyUnverified = recorded.remote.state === 'unverified'
      const next = structuredClone(document)
      const target = next.intakes.find(item => item.id === existing.id)
      const entry = target.researchDeliveries.find(item => item.digest === digest)
      entry.remote = { state: 'unverified', reason, attemptedAt: now, attemptedCommentUrl }
      if (!alreadyUnverified) target.activity.push({ type: 'research-publish-unverified', at: now, sessionId, deliveryId: entry.id, digest, reason })
      target.updatedAt = now
      commit(next)
      return { found: true, updated: true, record: structuredClone(target), delivery: structuredClone(entry) }
    },
    /** Project manager handover: transfer the one recorded main session; prior holder stays in append-only activity. */
    preflightMainSessionReassignment({ spaceId, fromSessionId, toSessionId }) {
      if (typeof spaceId !== 'string' || !spaceId.trim() || typeof fromSessionId !== 'string' || !fromSessionId.trim() || typeof toSessionId !== 'string' || !toSessionId.trim()) {
        throw new IntakeStoreError('HANDOVER_INVALID', '主管交接会话参数无效。')
      }
      // Independent orders with another/null main session are valid and intentionally untouched.
      return { ok: true, transferCount: document.intakes.filter(item => item.spaceId === spaceId && item.mainSessionId === fromSessionId).length }
    },
    reassignMainSession({ spaceId, fromSessionId, toSessionId }) {
      if (!spaceId || !fromSessionId || !toSessionId) throw new IntakeStoreError('HANDOVER_INVALID', '主管交接会话参数无效。')
      const next = structuredClone(document)
      const now = new Date().toISOString()
      let changed = 0
      for (const record of next.intakes.filter(item => item.spaceId === spaceId)) {
        // Only records whose recorded main session is the outgoing manager transfer.
        // Child/independent orders with null or another main session are left intact.
        if (record.mainSessionId !== fromSessionId) continue
        if (record.mainSessionId === toSessionId) continue
        record.mainSessionId = toSessionId
        if (record.startIntent?.sessionId === fromSessionId) record.startIntent.sessionId = toSessionId
        record.activity.push({ type: 'main-handover', at: now, id: newActivityId(), fromSessionId, toSessionId })
        record.updatedAt = now
        changed += 1
      }
      if (changed) commit(next)
      return { changed, fromSessionId, toSessionId }
    },
    /** Bind or CAS-replace the scoped native coordination session for one root main issue (#334). Never mutates mainSessionId. */
    setCoordinationSession({ ref, spaceId, sessionId, workspaceId, expectedSessionId = '', reason = 'opened', status = 'active' }) {
      if (!ref || typeof spaceId !== 'string' || !spaceId.trim() || typeof sessionId !== 'string' || !sessionId.trim() || typeof workspaceId !== 'string' || !workspaceId.trim()) {
        throw new IntakeStoreError('COORDINATION_SESSION_INVALID', '主单会话绑定参数无效。')
      }
      if (!['active', 'guidance-pending'].includes(status)) {
        throw new IntakeStoreError('COORDINATION_SESSION_INVALID', '主单会话状态无效。')
      }
      const cleanSession = sessionId.trim()
      const cleanExpected = typeof expectedSessionId === 'string' ? expectedSessionId.trim() : ''
      const next = structuredClone(document)
      const root = findIn(next, ref)
      if (!root) throw new IntakeStoreError('ITERATION_NOT_FOUND', `工单 ${ref.owner}/${ref.repo}#${ref.number} 尚未被 Hive 接管，无法绑定主单会话。`)
      if (root.spaceId !== spaceId) throw new IntakeStoreError('SPACE_OWNERSHIP_CONFLICT', `工单 ${ref.key} 不属于空间 ${spaceId}。`)
      if (!isMainIssueRoot(root)) throw new IntakeStoreError('MAIN_ISSUE_REQUIRED', `工单 ${ref.key} 不是协调主单，不能绑定主单会话。`)
      const conflict = next.intakes.find(item => item.spaceId === spaceId && item.id !== root.id && activeCoordinationSessionId(item) === cleanSession)
      if (conflict) {
        throw new IntakeStoreError('COORDINATION_SESSION_CONFLICT', `会话 ${cleanSession} 已绑定到主单 ${conflict.repoKey}#${conflict.number}，不能重复绑定。`)
      }
      const current = root.coordinationSession ?? null
      const currentSession = activeCoordinationSessionId(root) ?? ''
      if (currentSession === cleanSession) {
        return { record: structuredClone(root), changed: false, reused: true }
      }
      if (currentSession !== cleanExpected) {
        throw new IntakeStoreError('COORDINATION_SESSION_CHANGED', `主单 ${ref.key} 的绑定会话已变化（当前：${currentSession || '未绑定'}），请刷新后重试。`)
      }
      const now = new Date().toISOString()
      const history = Array.isArray(current?.history) ? [...current.history] : []
      if (current && current.sessionId) {
        history.push({ sessionId: current.sessionId, generation: current.generation, replacedAt: now, reason: reason ?? 'switched' })
      }
      const generation = (current?.generation ?? 0) + 1
      root.coordinationSession = {
        version: 1,
        sessionId: cleanSession,
        workspaceId: workspaceId.trim(),
        generation,
        status,
        openedAt: current?.openedAt ?? now,
        updatedAt: now,
        history,
      }
      appendActivity(root, {
        type: current ? 'coordination-session-switched' : 'coordination-session-opened',
        at: now,
        sessionId: cleanSession,
        fromSessionId: current?.sessionId ?? null,
        generation,
        reason: reason ?? (current ? 'switched' : 'opened'),
      })
      root.updatedAt = now
      commit(next)
      return { record: structuredClone(root), changed: true, reused: false }
    },
    /** Update guidance delivery status only while the expected active session still holds this root. */
    updateCoordinationSessionStatus({ ref, spaceId, sessionId, status }) {
      if (!['active', 'guidance-pending'].includes(status)) return false
      const next = structuredClone(document)
      const root = findIn(next, ref)
      if (!root || root.spaceId !== spaceId || activeCoordinationSessionId(root) !== sessionId) return false
      if (root.coordinationSession.status === status) return true
      const now = new Date().toISOString()
      root.coordinationSession.status = status
      root.coordinationSession.updatedAt = now
      root.updatedAt = now
      commit(next)
      return true
    },
    /** True when sessionId is currently bound (or historically bound when includeHistory) to a coordination main issue. */
    hasActiveCoordinationSession(sessionId, { includeHistory = false } = {}) {
      if (typeof sessionId !== 'string' || !sessionId.trim()) return false
      const target = sessionId.trim()
      return document.intakes.some(item => {
        if (!isMainIssueRoot(item)) return false
        if (activeCoordinationSessionId(item) === target) return true
        if (!includeHistory) return false
        return Array.isArray(item.coordinationSession?.history) && item.coordinationSession.history.some(entry => entry?.sessionId === target)
      })
    },
  }
}
