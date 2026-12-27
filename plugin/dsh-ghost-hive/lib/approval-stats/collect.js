// Read-only native-session collector for approval statistics (#112 / M6).
// It only calls sessionController.list/events, never appends events, never
// starts/creates sessions and never writes a second approval audit ledger.
import { HISTORY_RETENTION_MS } from '../retention.js'
import { aggregateApprovalStats, normalizeApprovalStatsOptions } from './aggregate.js'

const DEFAULT_MAX_PAGES = 50
const DEFAULT_MAX_MESSAGES = 500

function eventEntries(page) {
  const records = Array.isArray(page?.records) ? page.records : []
  return records.map(record => record?.type === 'event' ? record.event : record)
    .filter(event => event && Number.isSafeInteger(event.seq) && typeof event.type === 'string')
}

function validateAdded(added) {
  if (added === undefined || added === null) return null
  if (Array.isArray(added) || added instanceof Set || typeof added === 'function') return added
  throw new TypeError('approval stats added must be an array, Set or predicate')
}

/**
 * Read visible native session logs and aggregate the requested window.
 * Any session that cannot be read is counted as failed and marked unobservable;
 * its records are never synthesized or replaced with zeros.
 */
export async function collectApprovalStats({
  sessionController,
  window: windowKey = undefined,
  sort = undefined,
  nowMs = Date.now(),
  added = null,
  onUsage,
  signal,
  maxPages = DEFAULT_MAX_PAGES,
  maxMessages = DEFAULT_MAX_MESSAGES,
} = {}) {
  const normalized = normalizeApprovalStatsOptions({
    ...(windowKey !== undefined ? { window: windowKey } : {}),
    ...(sort !== undefined ? { sort } : {}),
    nowMs,
  })
  const addedInfo = validateAdded(added)
  if (!sessionController || typeof sessionController.list !== 'function' || typeof sessionController.events !== 'function') {
    throw new Error('原生会话服务不可用，无法读取审批统计。')
  }
  if (!Number.isInteger(maxPages) || maxPages < 1) throw new TypeError('approval stats maxPages must be a positive integer')
  if (!Number.isInteger(maxMessages) || maxMessages < 1) throw new TypeError('approval stats maxMessages must be a positive integer')

  let listed
  try {
    listed = await sessionController.list({}, signal ?? AbortSignal.timeout(5000))
  } catch {
    throw new Error('原生会话列表不可用，无法读取审批统计。')
  }
  if (!Array.isArray(listed?.items)) throw new Error('原生会话列表返回无效结果，无法读取审批统计。')

  const cutoff = normalized.nowMs - HISTORY_RETENTION_MS
  const items = listed.items.filter(item => item && typeof item === 'object')
  let skippedOutsideWindow = 0
  const candidates = []
  for (const item of items) {
    if (typeof item.sessionId !== 'string' || item.sessionId === '') continue
    if (Number.isFinite(item.updatedAt) && item.updatedAt < cutoff) { skippedOutsideWindow += 1; continue }
    candidates.push(item)
  }

  const collected = []
  const sources = []
  let read = 0
  let failed = 0
  let truncatedSessions = 0

  for (const item of candidates) {
    const sessionId = item.sessionId
    try {
      const events = []
      let beforeSeq
      let previousFirst = null
      let truncated = false
      for (let page = 0; page < maxPages; page += 1) {
        const request = { address: { kind: 'session', sessionId }, maxMessages }
        if (beforeSeq !== undefined) request.beforeSeq = beforeSeq
        const result = await sessionController.events(request, signal ?? AbortSignal.timeout(15000))
        const entries = eventEntries(result)
        events.unshift(...entries)
        const oldest = entries[0]
        if (!result?.hasMore || entries.length === 0) break
        if (oldest && Number.isFinite(oldest.time) && oldest.time < cutoff) break
        const first = oldest?.seq
        if (!Number.isSafeInteger(first) || (previousFirst !== null && first >= previousFirst)) { truncated = true; break }
        previousFirst = first
        beforeSeq = first
        if (page + 1 >= maxPages) truncated = true
      }
      if (truncated) {
        truncatedSessions += 1
        sources.push({ source: 'sessions', code: 'truncated', message: '部分原生会话事件超过读取上限，统计不完整。' })
      }
      collected.push({ sessionId, events })
      read += 1
    } catch {
      failed += 1
      sources.push({ source: 'sessions', code: 'session-unreadable', message: '存在不可读的原生会话，相关记录未计入统计。' })
    }
  }

  const report = aggregateApprovalStats({
    sessions: collected,
    onUsage,
    window: normalized.window,
    sort: normalized.sort,
    nowMs: normalized.nowMs,
    added: addedInfo,
  })
  report.sessions = {
    listed: items.length,
    candidate: candidates.length,
    read,
    skippedOutsideWindow,
    failed,
    truncated: truncatedSessions > 0,
    truncatedSessions,
  }
  report.sources = sources
  report.observability.complete = failed === 0 && truncatedSessions === 0 && sources.length === 0
  return report
}
