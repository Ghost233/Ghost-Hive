// Local replan after a trusted requirement change (T25).
//
// A plan item is the unit of identity: the same issue number may be included by
// several iterations in one space, so invalidation and stale receipts are scoped
// by (iterationKey, itemKey, requirementRevision), never by issue number alone.
// This module only computes; persistence stays in intake-store and execution-store.
import crypto from 'node:crypto'

/** Plan item fields owned by dependency/readiness evaluation and safe to refresh. */
export const REFRESHED_ITEM_FIELDS = [
  'dependencyDetails',
  'dependencyBlockers',
  'readiness',
  'missing',
  'executableScope',
  'queue',
]

export function digestOf(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

/** Stable digest of everything that can invalidate an in-flight round for one item. */
export function requirementDigestOf({ item, issue = null }) {
  return digestOf({
    key: item?.key ?? null,
    included: item?.included === true,
    cancelled: item?.cancelled === true,
    title: issue?.title ?? item?.title ?? null,
    content: issue?.contentDigest ?? digestOf(String(issue?.body ?? issue?.bodyExcerpt ?? '')),
    dependencies: [...new Set(item?.dependencies ?? [])].sort(),
    dependenciesMissing: [...new Set(item?.dependenciesMissing ?? [])].sort(),
    requires: (item?.artifactRequirements ?? [])
      .map(entry => [entry?.dependencyKey ?? null, entry?.name ?? null, entry?.version ?? null, entry?.export ?? null])
      .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
  })
}

export function revisionOf(item) {
  return Number.isSafeInteger(item?.requirementRevision) && item.requirementRevision > 0 ? item.requirementRevision : 1
}

/** Plan identity used to separate same-number work in different iterations. */
export function planIdentityOf(item, iterationKey = null) {
  return { iterationKey: item?.iterationKey ?? iterationKey ?? null, itemKey: item?.key ?? null, revision: revisionOf(item) }
}

function substantiveOf(target) {
  return (target?.items ?? []).filter(item => item.severity !== 'info')
}

/** Review targets that changed a requirement; informational typo/supplement targets are reused as-is. */
export function substantiveTargets(review) {
  const out = []
  for (const target of review?.targets ?? []) {
    const items = substantiveOf(target)
    if (items.length === 0 || !target?.key) continue
    out.push({
      key: target.key,
      decision: target.decision ?? null,
      reason: items.map(item => item.summary).slice(0, 3).join('；') || '外部变更待确认',
    })
  }
  return out
}

export function dependencyKeysOf(item) {
  return new Set([
    ...(item?.dependencies ?? []),
    ...(item?.artifactRequirements ?? []).map(entry => entry?.dependencyKey).filter(Boolean),
  ])
}

/**
 * Seeds plus the included items that transitively depend on them inside one plan.
 * Never adds a key that is not already a plan item.
 */
export function dependencyClosure(plan, seeds) {
  const items = (plan?.items ?? []).filter(item => item?.key)
  const byKey = new Map(items.map(item => [item.key, item]))
  const closure = new Set()
  const queue = []
  for (const key of seeds) {
    if (!byKey.has(key) || closure.has(key)) continue
    closure.add(key)
    queue.push(key)
  }
  while (queue.length > 0) {
    const key = queue.shift()
    for (const item of items) {
      if (closure.has(item.key) || !item.included || item.cancelled === true) continue
      if (!dependencyKeysOf(item).has(key)) continue
      closure.add(item.key)
      queue.push(item.key)
    }
  }
  const ordered = []
  const visited = new Set()
  const visit = key => {
    if (visited.has(key)) return
    visited.add(key)
    for (const dependency of dependencyKeysOf(byKey.get(key))) {
      if (closure.has(dependency)) visit(dependency)
    }
    ordered.push(key)
  }
  for (const key of closure) visit(key)
  return ordered
}

/** Copy only the evaluated runtime fields back from a refreshed plan item. */
export function refreshedPatch(item) {
  const patch = {}
  for (const field of REFRESHED_ITEM_FIELDS) if (item?.[field] !== undefined) patch[field] = structuredClone(item[field])
  return patch
}

/** Deliveries of one iteration that predate a requirement revision and are not superseded yet. */
export function staleDeliveryIds({ execution, iterationKey, belowRevision }) {
  return (execution?.deliveries ?? [])
    .filter(delivery => delivery?.iteration?.iterationKey === iterationKey
      && !delivery.superseded
      && (delivery.iteration?.revision ?? 0) < belowRevision)
    .map(delivery => delivery.id)
}

/**
 * Native turn endings that can count as a finished round. Anything else
 * (aborted, error, interrupted) or a missing end never yields a usable result.
 */
export const SUCCESSFUL_END_KINDS = new Set(['completed'])

/**
 * A delivery is usable evidence only when the native turn really ended
 * successfully. Just accepted (queued) or observed-without-a-good-end is not.
 */
export function deliveryIsUsable(delivery) {
  if (!delivery || delivery.superseded) return false
  if (delivery.status !== 'observed') return false
  if (!Number.isSafeInteger(delivery.endSeq)) return false
  return SUCCESSFUL_END_KINDS.has(delivery.endKind)
}

/** A round counts as fresh evidence only when it belongs to the iteration, meets the revision and really finished. */
export function hasFreshDelivery({ execution, iterationKey, revision }) {
  return (execution?.deliveries ?? []).some(delivery => delivery?.iteration?.iterationKey === iterationKey
    && (delivery.iteration?.revision ?? 0) >= revision
    && deliveryIsUsable(delivery))
}

export function replanBlockReason({ upstreamKey, requiredRevision }) {
  return `上游 ${upstreamKey} 的要求已变更（需第 ${requiredRevision} 版新结果），旧回合结果不放行`
}

/** Merge block entries by upstream, keeping the highest required revision. */
export function mergeReplanBlocks(...groups) {
  const merged = new Map()
  for (const group of groups) {
    for (const entry of group ?? []) {
      if (!entry?.upstreamKey || !Number.isSafeInteger(entry.requiredRevision)) continue
      const previous = merged.get(entry.upstreamKey)
      if (!previous || entry.requiredRevision > previous.requiredRevision) merged.set(entry.upstreamKey, { ...entry })
    }
  }
  return [...merged.values()].sort((left, right) => left.upstreamKey.localeCompare(right.upstreamKey))
}
