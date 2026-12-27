// Cross-space inspection result ledger (Hive #184 M7 / issue #120).
//
// Each space keeps a bounded, newest-first history of real patrol results.
// The bound is enforced per space, so the 1001st result in one space evicts
// only that space's earliest record and never another space's result. Raw
// native session history stays in the Host session log and is read on demand;
// evicting this summary ledger never deletes or rewrites a native session.
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export const INSPECTION_HISTORY_VERSION = 1
export const INSPECTION_HISTORY_LIMIT = 1000
export const MAX_INSPECTION_PAGE = 200
const MAX_ADVICE_CHARS = 4000
const MAX_EVIDENCE_CHARS = 12000
const MAX_ERROR_CHARS = 500

function isNonEmptyString(value) { return typeof value === 'string' && value.trim() !== '' }
function isoOf(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}
function textOf(value, max) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '') return null
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed
}
function boundJson(value, maxChars = MAX_EVIDENCE_CHARS) {
  if (value === undefined || value === null) return null
  try {
    const raw = JSON.stringify(value)
    if (typeof raw !== 'string') return null
    if (raw.length <= maxChars) return JSON.parse(raw)
    return { truncated: true, preview: raw.slice(0, maxChars) }
  } catch { return null }
}

function validateDocument(document) {
  if (!document || document.version !== INSPECTION_HISTORY_VERSION || !Array.isArray(document.records)) throw new Error('dsh-ghost-hive: unsupported inspection history format')
  if (!Number.isSafeInteger(document.nextSeq) || document.nextSeq < 1) throw new Error('dsh-ghost-hive: invalid inspection history sequence')
  const ids = new Set()
  for (const record of document.records) {
    if (!record || !isNonEmptyString(record.id) || ids.has(record.id)) throw new Error('dsh-ghost-hive: invalid or duplicate inspection record id')
    if (!Number.isSafeInteger(record.seq) || record.seq < 1) throw new Error('dsh-ghost-hive: invalid inspection record sequence')
    if (!isNonEmptyString(record.spaceId) || !isNonEmptyString(record.issueKey)) throw new Error('dsh-ghost-hive: invalid inspection record target')
    if (record.status !== 'online' && record.status !== 'unavailable') throw new Error('dsh-ghost-hive: invalid inspection record status')
    if (!isoOf(record.at)) throw new Error('dsh-ghost-hive: invalid inspection record time')
    ids.add(record.id)
  }
  if (!document.evictedBySpace || typeof document.evictedBySpace !== 'object' || Array.isArray(document.evictedBySpace)) throw new Error('dsh-ghost-hive: invalid inspection eviction ledger')
  for (const [spaceId, count] of Object.entries(document.evictedBySpace)) {
    if (!isNonEmptyString(spaceId) || !Number.isSafeInteger(count) || count < 0) throw new Error('dsh-ghost-hive: invalid inspection eviction count')
  }
  return document
}

/** Build one bounded inspection record from a production scan item. Full raw history is never copied here. */
export function inspectionRecordFromItem(item, seq, now = new Date().toISOString()) {
  if (!item || typeof item !== 'object') throw new Error('dsh-ghost-hive: inspection record needs a scan item')
  const at = isoOf(item.at) ?? isoOf(now)
  if (!at) throw new Error('dsh-ghost-hive: inspection record needs a valid time')
  if (!isNonEmptyString(item.spaceId)) throw new Error('dsh-ghost-hive: inspection record needs a space')
  if (!isNonEmptyString(item.issueKey)) throw new Error('dsh-ghost-hive: inspection record needs an issue key')
  if (item.status !== 'online' && item.status !== 'unavailable') throw new Error('dsh-ghost-hive: inspection record status must be online or unavailable')
  const native = item.native && typeof item.native === 'object' ? item.native : null
  const errorRaw = item.error && typeof item.error === 'object' ? item.error : null
  const error = errorRaw || item.reason ? { code: textOf(errorRaw?.code ?? item.reason ?? 'unavailable', 120), message: textOf(errorRaw?.message ?? item.reason ?? '', MAX_ERROR_CHARS) } : null
  const selection = item.selection && isNonEmptyString(item.selection.provider) && isNonEmptyString(item.selection.model) ? { provider: item.selection.provider, model: item.selection.model } : null
  return {
    id: `inspection-${seq}`,
    seq,
    at,
    spaceId: item.spaceId,
    issueKey: item.issueKey,
    role: isNonEmptyString(item.role) ? item.role : 'executor',
    status: item.status,
    verdict: textOf(native?.verdict ?? native?.status ?? item.verdict ?? null, 80),
    reason: textOf(native?.reason ?? item.reason ?? error?.code ?? null, 200),
    advice: textOf(item.adviceFull ?? item.advice ?? null, MAX_ADVICE_CHARS),
    error,
    findings: Array.isArray(native?.findings) ? native.findings.filter(isNonEmptyString).map(value => value.slice(0, 1200)).slice(0, 8) : [],
    findingKinds: Array.isArray(item.findings) ? item.findings.filter(isNonEmptyString).map(value => value.slice(0, 120)).slice(0, 8) : [],
    evidence: boundJson(native?.evidence ?? null),
    changes: Array.isArray(item.changes) ? item.changes.filter(isNonEmptyString).map(value => value.slice(0, 300)).slice(0, 24) : [],
    triggers: Array.isArray(item.triggers) ? item.triggers.filter(isNonEmptyString).map(value => value.slice(0, 120)).slice(0, 8) : [],
    selection,
    sessionId: isNonEmptyString(native?.sessionId) ? native.sessionId : null,
    compression: boundJson(native?.compression ?? null, 2000),
  }
}

export function openInspectionHistoryStore(filePath, { limit = INSPECTION_HISTORY_LIMIT } = {}) {
  if (typeof filePath !== 'string' || filePath === '') throw new Error('dsh-ghost-hive: inspection history store needs a path')
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('dsh-ghost-hive: inspection history limit must be a positive integer')
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  let document
  if (fs.existsSync(filePath)) {
    document = validateDocument(JSON.parse(fs.readFileSync(filePath, 'utf8')))
  } else {
    document = { version: INSPECTION_HISTORY_VERSION, nextSeq: 1, evictedBySpace: {}, records: [] }
    persist(document)
  }
  function persist(next) {
    const temp = `${filePath}.${process.pid}.${randomUUID()}.tmp`
    // Compact on disk: this ledger is large and machine-read; native history is not stored here.
    fs.writeFileSync(temp, JSON.stringify(next) + '\n', { mode: 0o600 })
    fs.renameSync(temp, filePath)
  }
  function commit(next) {
    validateDocument(next)
    persist(next)
    document = next
  }
  function appendMany(items) {
    if (!Array.isArray(items)) throw new Error('dsh-ghost-hive: inspection history appendMany needs an array')
    if (items.length === 0) return []
    const next = { version: document.version, nextSeq: document.nextSeq, evictedBySpace: { ...document.evictedBySpace }, records: document.records.slice() }
    const results = []
    for (const item of items) {
      const seq = next.nextSeq
      const record = inspectionRecordFromItem(item, seq)
      next.nextSeq = seq + 1
      next.records.push(record)
      const evicted = []
      for (;;) {
        const mine = next.records.filter(entry => entry.spaceId === record.spaceId)
        if (mine.length <= limit) break
        const oldest = mine[0]
        next.records = next.records.filter(entry => entry.id !== oldest.id)
        next.evictedBySpace[record.spaceId] = (next.evictedBySpace[record.spaceId] ?? 0) + 1
        evicted.push({ id: oldest.id, seq: oldest.seq, spaceId: oldest.spaceId, sessionId: oldest.sessionId })
      }
      results.push({ record: structuredClone(record), evicted })
    }
    commit(next)
    return results
  }
  function append(item) { return appendMany([item])[0] }
  function query(options = {}) {
    const spaceId = typeof options.spaceId === 'string' ? options.spaceId.trim() : ''
    const status = typeof options.status === 'string' ? options.status.trim() : ''
    const verdict = typeof options.verdict === 'string' ? options.verdict.trim() : ''
    const role = typeof options.role === 'string' ? options.role.trim() : ''
    const needle = typeof options.query === 'string' ? options.query.trim().toLowerCase() : ''
    const from = options.from != null ? Date.parse(String(options.from)) : null
    const to = options.to != null ? Date.parse(String(options.to)) : null
    const allowedSpaceIds = options.allowedSpaceIds == null ? null : new Set(options.allowedSpaceIds)
    const pageLimit = Number.isSafeInteger(options.limit) && options.limit > 0 ? Math.min(options.limit, MAX_INSPECTION_PAGE) : 50
    const offset = Number.isSafeInteger(options.offset) && options.offset > 0 ? options.offset : 0
    const visible = document.records.filter(record => allowedSpaceIds === null || allowedSpaceIds.has(record.spaceId))
    const countsBySpace = {}
    for (const record of visible) countsBySpace[record.spaceId] = (countsBySpace[record.spaceId] ?? 0) + 1
    const matched = visible.filter(record => {
      if (spaceId !== '' && record.spaceId !== spaceId) return false
      if (status !== '' && record.status !== status) return false
      if (verdict !== '' && (record.verdict ?? '') !== verdict) return false
      if (role !== '' && record.role !== role) return false
      if (from !== null && Number.isFinite(from) && Date.parse(record.at) < from) return false
      if (to !== null && Number.isFinite(to) && Date.parse(record.at) >= to) return false
      if (needle !== '') {
        const haystack = [record.issueKey, record.role, record.verdict, record.reason, record.advice, record.error?.message, record.sessionId, ...(record.findings ?? []), ...(record.findingKinds ?? [])].filter(Boolean).join('\n').toLowerCase()
        if (!haystack.includes(needle)) return false
      }
      return true
    }).sort((left, right) => right.seq - left.seq || right.at.localeCompare(left.at))
    return {
      limit, pageLimit, offset, total: matched.length, totalRetained: visible.length,
      countsBySpace,
      evictedBySpace: Object.fromEntries(Object.entries(document.evictedBySpace).filter(([id]) => allowedSpaceIds === null || allowedSpaceIds.has(id))),
      records: matched.slice(offset, offset + pageLimit).map(record => structuredClone(record)),
    }
  }
  return {
    filePath, limit,
    append,
    appendMany,
    query,
    get(id) { const found = document.records.find(record => record.id === id); return found ? structuredClone(found) : undefined },
    count(spaceId = null) { return spaceId === null ? document.records.length : document.records.filter(record => record.spaceId === spaceId).length },
    list() { return structuredClone(document.records) },
  }
}

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => typeof part === 'string' ? part : (part && part.type === 'text' && typeof part.text === 'string' ? part.text : '')).join('')
}

/** Project a native session event log into readable raw history without copying credentials or config events. */
export function summarizeRawInspectionHistory(events = []) {
  const list = Array.isArray(events) ? events : []
  const messages = []
  const toolCalls = []
  const compactions = []
  const eventTypes = {}
  for (const event of list) {
    if (!event || typeof event.type !== 'string') continue
    eventTypes[event.type] = (eventTypes[event.type] ?? 0) + 1
    if (event.type === 'user/message' || event.type === 'assistant/message') {
      const message = event.data?.message ?? event.data
      const text = contentText(message?.content ?? message?.text ?? '')
      if (text.trim() !== '') messages.push({ seq: event.seq ?? null, time: event.time ?? null, role: event.type === 'user/message' ? 'user' : 'assistant', text })
    } else if (event.type === 'tool/call') {
      toolCalls.push({ seq: event.seq ?? null, name: typeof event.data?.name === 'string' ? event.data.name : 'unknown' })
    } else if (event.type === 'compaction/summary') {
      const text = contentText(event.data?.summary?.content ?? event.data?.summary ?? event.data?.text ?? '')
      compactions.push({ seq: event.seq ?? null, text: text.slice(0, 2000) })
    }
  }
  const seqs = list.map(event => event?.seq).filter(Number.isSafeInteger)
  return {
    messages, toolCalls, compactions, eventTypes, eventCount: list.length,
    firstSeq: seqs.length > 0 ? Math.min(...seqs) : null,
    lastSeq: seqs.length > 0 ? Math.max(...seqs) : null,
  }
}
