// Ghost Hive inbox business decisions (T47a / Q77-79).
//
// The inbox is a pure projection of durable events, so a decision is recorded in
// its own small ledger keyed by the SAME stable event id shared by the inbox and
// the task detail (#59). One decision can only ever touch its own item: the ledger
// never rewrites task records, never grants DSH tool permissions and never changes
// capacity. A read mark is stored separately and is NEVER an approval, and nothing
// here expires into an approval (Q79). The effective result of an item is its most
// recent agree/reject/choose; a supplement only appends to history and never
// overwrites it (单独补充不算批准). Discussion is not a decision: it only
// appends an unsent draft through the trusted-manager hand-off path (#55).
import fs from 'node:fs'
import path from 'node:path'

export const DECISION_KINDS = ['agree', 'reject', 'choose', 'supplement']
export const DECISION_LABELS = { agree: '同意', reject: '拒绝', choose: '选定方案', supplement: '补充意见' }

const MAX_NOTE_CHARS = 4000

function clone(value) { return value === undefined ? undefined : structuredClone(value) }

function validateDocument(document) {
  if (!document || document.version !== 1
    || typeof document.decisions !== 'object' || document.decisions === null || Array.isArray(document.decisions)
    || typeof document.reads !== 'object' || document.reads === null || Array.isArray(document.reads)) {
    throw new Error('dsh-ghost-hive: unsupported inbox decision ledger format')
  }
  return document
}

function identityOf(event) {
  return {
    eventId: event.id,
    issueKey: event.issueKey ?? null,
    repoKey: event.repoKey ?? null,
    number: event.number ?? null,
    spaceId: event.spaceId ?? null,
    spaceName: event.spaceName ?? null,
    title: event.title ?? null,
    url: event.url ?? null,
    type: event.type ?? null,
    lane: event.lane ?? null,
  }
}

/**
 * Decision ledger over a Hive state directory. `record` only accepts an event
 * object already projected by the inbox, so a decision can never be attached to
 * an issue or item that the user was not actually looking at.
 */
export function createDecisionService({ stateDir, logger = null }) {
  if (typeof stateDir !== 'string' || stateDir.trim() === '') throw new Error('dsh-ghost-hive: decisions need a state directory')
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const filePath = path.join(stateDir, 'inbox-decisions.json')
  let document
  if (fs.existsSync(filePath)) document = validateDocument(JSON.parse(fs.readFileSync(filePath, 'utf8')))
  else { document = { version: 1, decisions: {}, reads: {} }; persist() }

  function persist() {
    const temp = filePath + '.' + process.pid + '.tmp'
    fs.writeFileSync(temp, JSON.stringify(document, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, filePath)
  }

  function assertEvent(event) {
    if (!event || typeof event.id !== 'string' || event.id === '' || typeof event.issueKey !== 'string' || event.issueKey === '') {
      throw new Error('请提供收件箱中的完整事项（稳定事件 id + 完整仓库键#编号）。')
    }
  }

  function optionsOf(event) {
    return Array.isArray(event.options) ? event.options : []
  }

  /**
   * Record one business decision for exactly one inbox item. Agree/reject/
   * choose set the item's EFFECTIVE result (kind/option) and land in history.
   * A supplement only appends to history and updates the displayed note: it
   * NEVER overwrites the effective result already recorded, and a standalone
   * supplement forms no effective result and is never an approval. A repeated
   * identical submission is a no-op.
   */
  function decide(event, input = {}) {
    assertEvent(event)
    const kind = input.kind
    if (!DECISION_KINDS.includes(kind)) throw new Error(`未知的决定类型：${String(kind)}`)
    let option = null
    if (kind === 'choose') {
      option = typeof input.option === 'string' ? input.option.trim() : ''
      if (option === '' || !optionsOf(event).some(item => item.key === option)) throw new Error('选方案必须选择该事项提供的方案之一。')
    }
    const note = typeof input.note === 'string' ? input.note.trim() : ''
    if (note.length > MAX_NOTE_CHARS) throw new Error(`补充意见过长（上限 ${MAX_NOTE_CHARS} 字符）。`)
    if (kind === 'supplement' && note === '') throw new Error('补充意见不能为空。')
    const at = new Date().toISOString()
    const existing = document.decisions[event.id] ?? null
    const previousHistory = Array.isArray(existing?.history) ? existing.history : []
    const entry = { kind, option, note, at }
    if (kind === 'supplement') {
      // 补充意见归原事项历史并显示，不改写当前已明确的选择；无先前选择时
      // kind 保持 null（单独补充不被当成批准）。
      const last = previousHistory.at(-1) ?? null
      if (last && last.kind === 'supplement' && last.note === note && (existing?.note ?? '') === note) {
        return { ok: true, duplicate: true, decision: clone(existing) }
      }
      const record = {
        ...identityOf(event),
        id: event.id,
        kind: existing?.kind ?? null,
        option: existing?.option ?? null,
        note,
        decidedAt: existing?.decidedAt ?? at,
        updatedAt: at,
        history: [...previousHistory, entry],
      }
      document.decisions[event.id] = record
      persist()
      return { ok: true, duplicate: false, decision: clone(record) }
    }
    const keptNote = note !== '' ? note : (existing?.note ?? '')
    const current = existing ? { kind: existing.kind ?? null, option: existing.option ?? null, note: existing.note ?? '' } : null
    if (current && current.kind === kind && current.option === option && current.note === keptNote) {
      return { ok: true, duplicate: true, decision: clone(existing) }
    }
    const record = {
      ...identityOf(event),
      id: event.id,
      kind,
      option,
      note: keptNote,
      decidedAt: at,
      updatedAt: at,
      history: [...previousHistory, entry],
    }
    document.decisions[event.id] = record
    persist()
    return { ok: true, duplicate: false, decision: clone(record) }
  }

  /**
   * Mark one item read. This deliberately writes only the read table: it never
   * creates or changes a decision, never approves, and never resumes anything.
   */
  function markRead(event, at = new Date().toISOString()) {
    assertEvent(event)
    const previous = document.reads[event.id] ?? null
    const record = { ...identityOf(event), id: event.id, readAt: previous?.readAt ?? at, lastReadAt: at }
    document.reads[event.id] = record
    persist()
    return { ok: true, read: clone(record), approved: false }
  }

  function decisionFor(eventId) { return clone(document.decisions[eventId]) ?? null }
  function readFor(eventId) { return clone(document.reads[eventId]) ?? null }

  function summary() {
    const decisions = Object.values(document.decisions)
    const byKind = { agree: 0, reject: 0, choose: 0, supplement: 0 }
    for (const record of decisions) if (Object.prototype.hasOwnProperty.call(byKind, record.kind)) byKind[record.kind] += 1
    return { total: decisions.length, byKind, read: Object.keys(document.reads).length }
  }

  return {
    decide,
    markRead,
    decisionFor,
    readFor,
    summary,
    /** Test/diagnostic view; callers never mutate the returned copies. */
    view() { return { decisions: clone(document.decisions), reads: clone(document.reads) } },
  }
}

export default createDecisionService
