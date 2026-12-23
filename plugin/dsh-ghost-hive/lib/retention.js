// Ghost Hive history retention (T46b / Q81-82).
//
// Hive history is the event flow shown by the inbox/task detail plus its
// persisted source fields (intake activity, execution seats/deliveries, reminder
// ledger). Every history item expires 30 days after ITS OWN timestamp: a later
// aggregation, archive, progress query, delivery settle or reminder retry never
// refreshes an older item's lifetime.
//
// Expiry is not task resolution. Current task state (takeover/plan/queue/start
// intent, the latest seat and its settle proof, held seats, blocking native
// receipts, pending sends, native session lineage) is preserved and still shown
// by the board/detail from current state. Cleanup never closes, authorizes or
// resumes a task, and it never deletes native sessions or GitHub evidence.
//
// Known timestamps only: an item without a readable timestamp is kept rather
// than silently deleted. The boundary follows 「超过 30 天」: an item exactly 30
// days old is kept; anything strictly older expires.

export const HISTORY_RETENTION_DAYS = 30
export const HISTORY_RETENTION_MS = HISTORY_RETENTION_DAYS * 24 * 60 * 60 * 1000
// Runtime sweep cadence. Reads also apply the horizon between sweeps, so a
// delayed physical cleanup can never show an expired record.
export const RETENTION_SWEEP_MS = 60 * 60 * 1000

/** Parse a stored timestamp (ISO string, epoch ms or Date); null when unknown. */
export function historyTimeOf(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null
  if (typeof value !== 'string' || value.trim() === '') return null
  const time = Date.parse(value)
  return Number.isNaN(time) ? null : time
}

/** True only when the item is more than 30 days old; unknown timestamps never expire. */
export function isHistoryExpired(at, nowMs = Date.now(), retentionMs = HISTORY_RETENTION_MS) {
  const time = historyTimeOf(at)
  if (time === null) return false
  return nowMs - time > retentionMs
}

/** Apply the same horizon to a derived event flow (inbox, reminders, detail). */
export function filterHistoryEvents(events, nowMs = Date.now(), retentionMs = HISTORY_RETENTION_MS) {
  return (Array.isArray(events) ? events : []).filter(event => !isHistoryExpired(event?.at, nowMs, retentionMs))
}

/**
 * Physical cleanup over the already-open stores. Runs at startup BEFORE any
 * read/display is served, then periodically while the Host runs. Stores are
 * duck-typed so this module stays free of imports and cycles.
 */
export function sweepHistory({ intakeStore = null, executionStore = null, reminders = null } = {}, { nowMs = Date.now(), retentionMs = HISTORY_RETENTION_MS } = {}) {
  const result = { intakeActivity: 0, seats: 0, deliveries: 0, reminders: 0 }
  if (typeof intakeStore?.pruneHistory === 'function') {
    result.intakeActivity = intakeStore.pruneHistory({ nowMs, retentionMs }).removed
  }
  if (typeof executionStore?.pruneHistory === 'function') {
    const pruned = executionStore.pruneHistory({ nowMs, retentionMs })
    result.seats = pruned.seats
    result.deliveries = pruned.deliveries
  }
  if (typeof reminders?.pruneHistory === 'function') {
    result.reminders = reminders.pruneHistory({ nowMs, retentionMs }).removed
  }
  return result
}

export default sweepHistory
