// Ghost Hive timeline aggregation (T46a / Q78).
//
// Pure projection shared by the inbox and the reminder service. One managed
// issue is one timeline (repoKey#number keeps cross-repository same numbers
// apart); inside it, material changes are keyed by their trusted thread identity
// (a native delivery id, a seat slot, the authorization record or the issue
// itself), so two unrelated problems in the same issue never mask each other.
// A read receipt binds to the exact material revision the reader saw: a later
// material change is unread again, while a duplicate report or an ordinary
// supplement keeps the same revision and never re-alerts.
import { materialOf } from './events.js'
import { filterHistoryEvents } from './retention.js'

const atOf = event => (typeof event.at === 'string' ? event.at : '')

export function compareEventsAscending(a, b) {
  const byAt = atOf(a).localeCompare(atOf(b))
  return byAt !== 0 ? byAt : String(a.id ?? '').localeCompare(String(b.id ?? ''))
}

/** Trusted identity of one material fact: thread + code + fingerprint (never an event id). */
export function materialToken(entry) {
  return entry.thread + '=' + entry.code + ':' + entry.fingerprint
}

/** Split a stored aggregate revision back into the trusted tokens it names. */
export function revisionTokens(revision) {
  if (typeof revision !== 'string' || revision === '') return new Set()
  return new Set(revision.split('|').filter(token => token !== ''))
}

/** Aggregate the material facts of one issue into a stable, order-independent revision. */
export function summarizeMaterial(events = []) {
  const entries = []
  for (const event of events) {
    const material = materialOf(event)
    if (!material) continue
    entries.push({ eventId: event.id, at: event.at ?? null, type: event.type, lane: event.lane, ...material })
  }
  const unique = new Map()
  for (const entry of entries) unique.set(entry.thread + '\u0000' + entry.code + '\u0000' + entry.fingerprint, entry)
  const deduped = [...unique.values()].sort((a, b) => a.thread.localeCompare(b.thread) || a.code.localeCompare(b.code) || a.fingerprint.localeCompare(b.fingerprint))
  const revision = deduped.map(materialToken).join('|')
  const severity = deduped.reduce((max, entry) => Math.max(max, entry.severity), 0)
  return {
    revision,
    severity,
    pending: deduped.some(entry => entry.pending),
    categories: [...new Set(deduped.map(entry => entry.category))].sort(),
    codes: [...new Set(deduped.map(entry => entry.code))].sort(),
    threads: [...new Set(deduped.map(entry => entry.thread))].sort(),
    entries,
    count: entries.length,
    latestEventId: [...entries].sort((a, b) => atOf(a).localeCompare(atOf(b)) || String(a.eventId).localeCompare(String(b.eventId))).at(-1)?.eventId ?? null,
    latestAt: entries.map(entry => entry.at).filter(Boolean).sort().at(-1) ?? null,
  }
}

/**
 * Whether a read receipt actually covers the current material revision.
 * Receipts written by older clients may only carry event ids, never a
 * revision: they cover the material events they explicitly list and can
 * never mark a later material event read.
 */
export function readCoversMaterial(read, material) {
  if (!read || !material || material.revision === '') return false
  if (typeof read.revision === 'string' && read.revision !== '') {
    if (read.revision === material.revision) return true
    // Compare trusted fingerprints, not event ids or the aggregate string:
    // an expired material entry disappearing leaves every remaining entry
    // covered, while a same-id change of conclusion/impact/pending/
    // authorization carries a token the reader never saw and stays unread.
    const seen = revisionTokens(read.revision)
    return material.entries.length > 0 && material.entries.every(entry => seen.has(materialToken(entry)))
  }
  // Receipts written by older clients only list event ids: they cover exactly
  // the material events they list and can never mark a later material event read.
  const seen = new Set(Array.isArray(read.eventIds) ? read.eventIds : [])
  return material.entries.length > 0 && material.entries.every(entry => seen.has(entry.eventId))
}

/**
 * Did the reader actually see the version that was alerted? New receipts carry
 * the revision tokens they saw, so a receipt from before an old entry expired
 * still covers the alerted material that remains. Legacy id-only receipts can
 * only be checked against the event ids of the alerted material entries.
 */
function readSawAlerted(record, read, nowMs) {
  if (!read) return false
  const savedEntries = Array.isArray(record?.material?.entries) ? record.material.entries : null
  const activeEntries = savedEntries && nowMs !== null ? filterHistoryEvents(savedEntries, nowMs) : savedEntries
  if (typeof read.revision === 'string' && read.revision !== '') {
    if (read.revision === record?.alertedRevision) return true
    const seen = revisionTokens(read.revision)
    if (activeEntries && nowMs !== null) return activeEntries.every(entry => seen.has(materialToken(entry)))
    const alertedTokens = revisionTokens(record?.alertedRevision)
    if (alertedTokens.size === 0) return false
    return [...alertedTokens].every(token => seen.has(token))
  }
  if (!activeEntries?.length) return false
  const seen = new Set(Array.isArray(read.eventIds) ? read.eventIds : [])
  return activeEntries.every(entry => seen.has(entry.eventId))
}

/** Describe what changed since the read receipt without inferring approval. */
export function classifyMaterialChange(previous, current) {
  const before = previous ?? {}
  // 旧回执只带事件 id，没有当时的判据摘要：如实给一个保守原因，不虚构升级等级。
  if (!Array.isArray(before.codes)) return current.pending ? 'pending-decision' : 'material-changed'
  const beforeCodes = new Set(before.codes ?? [])
  const newCodes = (current.codes ?? []).filter(code => !beforeCodes.has(code))
  const authorizationChanged = (current.categories ?? []).includes('authorization')
    && newCodes.some(code => code === 'start-authorized' || code === 'auto-resend-blocked')
  if (authorizationChanged) return 'authorization-changed'
  if (current.pending && !before.pending) return 'pending-decision'
  if ((current.severity ?? 0) > (before.severity ?? 0)) return 'impact-escalated'
  if (newCodes.length > 0) return 'conclusion-changed'
  return 'material-changed'
}

function resolutionOf(entries) {
  const closed = entries.find(event => event.type === 'issue-closed') ?? null
  const accepted = entries.filter(event => event.type === 'delivery-accepted' || event.type === 'delivery-observed').at(-1) ?? null
  const released = entries.filter(event => event.type === 'seat-released').at(-1) ?? null
  // Only recorded state is used: an issue state saved by intake, a native
  // delivery receipt and a seat release. Issue text is never treated as
  // approval, and a read receipt never changes either outcome.
  if (closed) {
    return {
      at: closed.at ?? null,
      state: 'closed',
      outcome: accepted ? '交付回执已受理，工单已关闭' : '工单已关闭，未登记可证交付回执',
      deliveryId: accepted?.evidence?.deliveryId ?? null,
      evidence: [
        closed.evidence?.closedAt ? 'closedAt=' + closed.evidence.closedAt : null,
        accepted?.evidence?.deliveryId ? '回执 ' + accepted.evidence.deliveryId : null,
      ].filter(Boolean),
    }
  }
  // A settled round is a handling result, not a closed issue: say exactly that.
  if (accepted && released && String(released.at ?? '') >= String(accepted.at ?? '')) {
    return {
      at: released.at ?? accepted.at ?? null,
      state: 'settled',
      outcome: '执行回合已受理，正式席位已归还；工单未登记关闭',
      deliveryId: accepted.evidence?.deliveryId ?? null,
      evidence: [
        accepted.evidence?.deliveryId ? '回执 ' + accepted.evidence.deliveryId : null,
        released.at ? 'releasedAt=' + released.at : null,
      ].filter(Boolean),
    }
  }
  return null
}

/**
 * Group events into one timeline per managed issue. `reads` is a Map
 * issueKey -> read receipt ({readAt, revision, eventIds, ...}). Timelines are
 * newest first; entries inside a timeline stay oldest first so the history
 * reads as a sequence.
 */
export function buildTimelines(events = [], reads = new Map()) {
  const groups = new Map()
  for (const event of events) {
    const key = String(event.issueKey ?? '')
    if (key === '') continue
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(event)
  }
  const timelines = []
  for (const [issueKey, entries] of groups) {
    entries.sort(compareEventsAscending)
    const read = reads instanceof Map ? (reads.get(issueKey) ?? null) : (reads?.[issueKey] ?? null)
    const material = summarizeMaterial(entries)
    const seenIds = new Set(Array.isArray(read?.eventIds) ? read.eventIds : [])
    const materialUnread = material.revision !== '' && !readCoversMaterial(read, material)
    const latest = entries.at(-1) ?? null
    timelines.push({
      id: issueKey,
      issueKey,
      repoKey: latest?.repoKey ?? null,
      number: latest?.number ?? null,
      title: latest?.title ?? null,
      url: latest?.url ?? null,
      spaceId: latest?.spaceId ?? null,
      spaceName: latest?.spaceName ?? null,
      entries,
      latestAt: latest?.at ?? null,
      read: read ? { readAt: read.readAt ?? null, revision: read.revision ?? null, eventIds: [...seenIds], approvalGranted: false } : null,
      unread: entries.some(entry => !seenIds.has(entry.id)),
      materialUnread,
      material,
      changeReason: materialUnread && read ? classifyMaterialChange(read, material) : null,
      resolution: resolutionOf(entries),
    })
  }
  timelines.sort((a, b) => String(b.latestAt ?? '').localeCompare(String(a.latestAt ?? '')) || a.issueKey.localeCompare(b.issueKey))
  return timelines
}

/** The material entry that best represents the current revision. */
export function representativeMaterial(timeline) {
  const entries = timeline?.material?.entries ?? []
  return [...entries].sort((a, b) => (a.severity - b.severity) || atOf(a).localeCompare(atOf(b)) || String(a.eventId).localeCompare(String(b.eventId))).at(-1) ?? null
}

/**
 * Decide what one timeline needs on this scan. The caller owns persistence.
 *  - alert:   deliver a notice for the current revision
 *  - seed:    record the revision without alerting (already read, or legacy row)
 *  - advance: silently move the alerted revision forward while unread so a
 *             later read always binds to what the user actually saw
 *  - null:    nothing to do
 */
export function planTimelineAlert(timeline, record, { nowMs = null } = {}) {
  const material = timeline?.material
  if (!material || material.revision === '') return null
  if (!record) {
    if (readCoversMaterial(timeline.read, material)) return { kind: 'seed', revision: material.revision, material }
    return { kind: 'alert', reason: 'first-material', alertNumber: 1, revision: material.revision, material }
  }
  if (record.alertedRevision === material.revision) return null
  // Only added or actually changed material re-alerts. Expiry removes old
  // entries from the current window without changing any surviving fact, so a
  // pure deletion silently advances the alert record instead of escalating.
  const alertedTokens = revisionTokens(record.alertedRevision)
  const hasNewMaterial = alertedTokens.size === 0
    || material.entries.some(entry => !alertedTokens.has(materialToken(entry)))
  if (!hasNewMaterial || readCoversMaterial(timeline.read, material)) return { kind: 'advance', revision: material.revision, material }
  if (readSawAlerted(record, timeline.read, nowMs)) {
    return { kind: 'alert', reason: classifyMaterialChange(record.material ?? timeline.read, material), alertNumber: (record.alertCount ?? 0) + 1, revision: material.revision, material }
  }
  return { kind: 'advance', revision: material.revision, material }
}

export default buildTimelines
