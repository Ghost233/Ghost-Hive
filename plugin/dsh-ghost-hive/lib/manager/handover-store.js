import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export class ManagerHandoverError extends Error {
  constructor(code, message) { super(message); this.name = 'ManagerHandoverError'; this.code = code }
}

const isText = value => typeof value === 'string' && value.trim() !== ''
const clone = value => structuredClone(value)
const nowIso = () => new Date().toISOString()

function normalizeConfig(config = {}) {
  return {
    model: config.model && typeof config.model === 'object' ? clone(config.model) : null,
    permissionPreset: isText(config.permissionPreset) ? config.permissionPreset : null,
    supplement: typeof config.supplement === 'string' ? config.supplement : '',
  }
}

function validate(document) {
  if (!document || document.version !== 1 || typeof document.spaces !== 'object' || document.spaces === null) {
    throw new ManagerHandoverError('INVALID_DOCUMENT', '主管交接台账格式无效。')
  }
  return document
}

/**
 * Durable single-writer ledger for project-manager handover and in-flight result
 * continuation. Identity changes only through one atomic commit; a pending
 * handover never becomes effective and never delivers results to two managers.
 */
export function openManagerHandoverStore(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  let document
  if (fs.existsSync(filePath)) document = validate(JSON.parse(fs.readFileSync(filePath, 'utf8')))
  else { document = { version: 1, spaces: {} }; persist(document) }

  function persist(next) {
    const temp = `${filePath}.${process.pid}.tmp`
    fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, filePath)
  }
  function commit(next) { validate(next); persist(next); document = next }
  function spaceOf(next, spaceId, create = false) {
    if (!isText(spaceId)) throw new ManagerHandoverError('SPACE_REQUIRED', '必须指定空间。')
    let entry = next.spaces[spaceId]
    if (!entry && create) {
      entry = { current: null, history: [], pending: null, results: {} }
      next.spaces[spaceId] = entry
    }
    return entry ?? null
  }
  const entryOrThrow = (next, spaceId) => {
    const entry = spaceOf(next, spaceId)
    if (!entry) throw new ManagerHandoverError('SPACE_NOT_FOUND', `空间没有主管交接记录：${spaceId}`)
    return entry
  }

  return {
    getSpace(spaceId) {
      const entry = spaceOf(document, spaceId)
      return entry ? clone(entry) : null
    },
    snapshot() { return clone(document) },
    /** Clear all handover identities, history and in-flight results in memory and on disk. */
    clearAll() {
      const next = { version: 1, spaces: {} }
      commit(next)
      return clone(next)
    },
    /** Establish the pre-handover identity once; later calls never rewrite it. */
    ensureBaseline({ spaceId, sessionId, model = null, permissionPreset = null, supplement = '' }) {
      if (!isText(sessionId)) throw new ManagerHandoverError('SESSION_REQUIRED', '必须登记现任主管会话。')
      const existing = spaceOf(document, spaceId)
      if (existing?.current) return clone(existing.current)
      const next = clone(document)
      const entry = spaceOf(next, spaceId, true)
      if (entry.current) throw new ManagerHandoverError('BASELINE_CONFLICT', '主管基线已被并发登记。')
      const config = normalizeConfig({ model, permissionPreset, supplement })
      entry.current = { sessionId, generation: 1, ...config, committedAt: nowIso() }
      commit(next)
      return clone(entry.current)
    },
    /** Persist intent before touching the candidate session. */
    begin({ spaceId, kind = 'handover', fromSessionId, targetSessionId = null, config = {}, reason = null, recovery = null }) {
      if (!isText(fromSessionId)) throw new ManagerHandoverError('SESSION_REQUIRED', '缺少原主管会话。')
      if (kind !== 'handover' && kind !== 'configure') throw new ManagerHandoverError('INVALID_KIND', '交接类型无效。')
      if (kind === 'handover' && (!isText(targetSessionId) || targetSessionId === fromSessionId)) {
        throw new ManagerHandoverError('TARGET_REQUIRED', '必须指定不同于原主管的接任会话。')
      }
      const next = clone(document)
      const entry = entryOrThrow(next, spaceId)
      if (entry.pending) throw new ManagerHandoverError('HANDOVER_BUSY', '该空间已有正在进行的交接或配置变更。')
      if (entry.current?.sessionId !== fromSessionId) throw new ManagerHandoverError('CURRENT_MISMATCH', '现任主管已变化，请重新核对后交接。')
      const normalized = normalizeConfig(config)
      const id = `handover-${randomUUID()}`
      const startedAt = nowIso()
      const recoveryInfo = recovery && typeof recovery === 'object' ? clone(recovery) : null
      const previousCurrent = entry.current ? clone(entry.current) : null
      entry.pending = { id, kind, fromSessionId, targetSessionId: kind === 'handover' ? targetSessionId : fromSessionId, config: normalized, reason, startedAt, ...(recoveryInfo ? { recovery: recoveryInfo } : {}) }
      entry.history.push({ id, kind, status: 'pending', fromSessionId, toSessionId: kind === 'handover' ? targetSessionId : fromSessionId, ...normalized, reason, startedAt, previousCurrent, ...(recoveryInfo ? { recovery: recoveryInfo } : {}) })
      commit(next)
      return clone(entry.pending)
    },
    /** The single atomic identity commit. Caller applies live config before this. */
    commit({ spaceId, id, sync = 'pending' }) {
      const next = clone(document)
      const entry = entryOrThrow(next, spaceId)
      const pending = entry.pending
      if (!pending || pending.id !== id) throw new ManagerHandoverError('PENDING_MISMATCH', '没有匹配的待提交交接。')
      const record = entry.history.find(item => item.id === id)
      if (!record || record.status !== 'pending') throw new ManagerHandoverError('HANDOVER_STATE', '交接记录状态异常。')
      const committedAt = nowIso()
      const isHandover = pending.kind === 'handover'
      const generation = (entry.current?.generation ?? 1) + (isHandover ? 1 : 0)
      const current = {
        sessionId: isHandover ? pending.targetSessionId : entry.current.sessionId,
        generation,
        ...clone(pending.config),
        committedAt,
      }
      entry.current = current
      entry.pending = null
      record.status = 'committed'
      record.committedAt = committedAt
      record.generation = generation
      record.sync = sync === 'complete' ? 'complete' : 'pending'
      record.brief = isHandover ? { status: 'pending', deliveredAt: null, error: null } : null
      if (pending.recovery) record.recovery = clone(pending.recovery)
      commit(next)
      return clone(record)
    },
    markBrief({ spaceId, id, ok, error = null, expected }) {
      const next = clone(document)
      const record = entryOrThrow(next, spaceId).history.find(item => item.id === id)
      if (!record || record.status !== 'committed') throw new ManagerHandoverError('HISTORY_NOT_FOUND', '交接记录不存在。')
      if (expected && record.brief?.status !== expected) return null
      record.brief = ok === null ? { status: 'pending', deliveredAt: null, error: error == null ? null : String(error) }
        : { status: ok ? 'delivered' : 'failed', deliveredAt: ok ? nowIso() : null, error: ok ? null : String(error?.message ?? error) }
      commit(next)
      return clone(record)
    },
    markSynced({ spaceId, id }) {
      const next = clone(document)
      const record = entryOrThrow(next, spaceId).history.find(item => item.id === id)
      if (!record) throw new ManagerHandoverError('HISTORY_NOT_FOUND', '交接记录不存在。')
      if (record.sync !== 'complete') { record.sync = 'complete'; commit(next) }
      return clone(record)
    },
    fail({ spaceId, id, error }) {
      const next = clone(document)
      const entry = entryOrThrow(next, spaceId)
      const pending = entry.pending
      if (!pending || pending.id !== id) throw new ManagerHandoverError('PENDING_MISMATCH', '没有匹配的待提交交接。')
      const record = entry.history.find(item => item.id === id)
      entry.pending = null
      if (record) { record.status = 'failed'; record.failedAt = nowIso(); record.error = String(error?.message ?? error).slice(0, 1000) }
      commit(next)
      return clone(record)
    },
    /** Compensate a committed identity switch whose projection sync failed. Only the exact committed generation can roll back. */
    rollback({ spaceId, id, error }) {
      const next = clone(document)
      const entry = entryOrThrow(next, spaceId)
      const record = entry.history.find(item => item.id === id)
      if (!record || record.status !== 'committed' || record.kind !== 'handover') throw new ManagerHandoverError('HANDOVER_STATE', '没有可回滚的主管交接记录。')
      if (!entry.current || entry.current.sessionId !== record.toSessionId || entry.current.generation !== record.generation) {
        throw new ManagerHandoverError('CURRENT_MISMATCH', '主管身份已继续变化，不能回滚旧交接。')
      }
      const previous = record.previousCurrent ? clone(record.previousCurrent) : null
      if (!previous || previous.sessionId !== record.fromSessionId) throw new ManagerHandoverError('ROLLBACK_UNAVAILABLE', '交接记录缺少可核实的原主管身份，不能回滚。')
      entry.current = previous
      entry.pending = null
      record.status = 'failed'
      record.failedAt = nowIso()
      record.error = String(error?.message ?? error).slice(0, 1000)
      record.sync = 'rolled-back'
      record.rolledBackAt = record.failedAt
      commit(next)
      return clone(record)
    },
    /** Restart recovery: an unfinished handoff never takes effect. */
    recoverInterrupted(spaceIds = null) {
      const next = clone(document)
      const recovered = []
      const allowed = Array.isArray(spaceIds) ? new Set(spaceIds) : null
      for (const [spaceId, entry] of Object.entries(next.spaces)) {
        if (allowed && !allowed.has(spaceId)) continue
        if (entry.pending) {
          const record = entry.history.find(item => item.id === entry.pending.id)
          if (record) {
            record.status = 'failed'
            record.failedAt = nowIso()
            record.error = '宿主重启：交接未提交，保留原主管身份'
            record.reason = record.reason ?? 'interrupted'
            recovered.push({ spaceId, id: record.id, kind: record.kind, status: 'failed', preservedSessionId: entry.current?.sessionId ?? null })
          }
          entry.pending = null
        }
        for (const result of Object.values(entry.results ?? {})) {
          if (result.status === 'delivering') {
            result.status = 'uncertain'
            result.uncertainAt = nowIso()
            result.lastError = '宿主在确认反馈前重启，未自动重发以避免重复送达'
          }
        }
      }
      if (recovered.length || JSON.stringify(next) !== JSON.stringify(document)) commit(next)
      return recovered
    },
    history(spaceId) {
      const entry = entryOrThrow(clone(document), spaceId)
      return { current: entry.current, pending: entry.pending, history: entry.history }
    },
    /** Record an arrived result without choosing a recipient yet. */
    arriveResult({ spaceId, resultId = null, kind = 'result', summary = '', payload = null, arrivedAt = nowIso() }) {
      if (!isText(spaceId)) throw new ManagerHandoverError('SPACE_REQUIRED', '必须指定空间。')
      if (resultId !== null && !isText(resultId)) throw new ManagerHandoverError('RESULT_ID_INVALID', '结果编号必须是非空字符串。')
      if (typeof summary !== 'string' || summary.trim() === '') throw new ManagerHandoverError('RESULT_SUMMARY_REQUIRED', '在途结果必须提供摘要。')
      const next = clone(document)
      const entry = spaceOf(next, spaceId, true)
      if (resultId && entry.results[resultId]) return { result: clone(entry.results[resultId]), duplicate: true }
      const id = resultId ?? `result-${randomUUID()}`
      const result = {
        id, spaceId, kind: isText(kind) ? kind : 'result', summary: summary.slice(0, 4000),
        payload: payload === null || payload === undefined ? null : clone(payload),
        arrivedAt, status: 'pending', recipientSessionId: null, generation: null, recipient: null,
        deliveries: [], attempts: 0, lastError: null, deliveredAt: null, uncertainAt: null,
      }
      entry.results[id] = result
      commit(next)
      return { result: clone(result), duplicate: false }
    },
    getResult(spaceId, resultId) {
      const entry = spaceOf(document, spaceId)
      const result = entry?.results?.[resultId]
      if (!result) throw new ManagerHandoverError('RESULT_NOT_FOUND', '在途结果不存在。')
      return clone(result)
    },
    listResults(spaceId) {
      const entry = spaceOf(document, spaceId)
      return entry ? Object.values(clone(entry.results)).sort((a, b) => String(a.arrivedAt).localeCompare(String(b.arrivedAt))) : []
    },
    /** Claim delivery synchronously so only one recipient can ever send this result. */
    beginDelivery({ spaceId, resultId, recipientSessionId, generation, deliveryKey }) {
      if (!isText(recipientSessionId)) throw new ManagerHandoverError('SESSION_REQUIRED', '结果接收者会话无效。')
      const next = clone(document)
      const entry = entryOrThrow(next, spaceId)
      if (entry.pending) throw new ManagerHandoverError('HANDOVER_BUSY', '交接进行中，结果暂不分配接收者。')
      if (entry.current?.sessionId !== recipientSessionId || entry.current?.generation !== generation) {
        throw new ManagerHandoverError('RECIPIENT_NOT_CURRENT', '仅现任唯一有效主管可以接收在途结果。')
      }
      const result = entry.results[resultId]
      if (!result) throw new ManagerHandoverError('RESULT_NOT_FOUND', '在途结果不存在。')
      if (result.status !== 'pending') return { claimed: false, result: clone(result) }
      const startedAt = nowIso()
      result.status = 'delivering'
      result.recipientSessionId = recipientSessionId
      result.generation = generation
      result.recipient = { sessionId: recipientSessionId, generation }
      result.attempts = (result.attempts ?? 0) + 1
      result.lastError = null
      result.deliveries.push({ key: deliveryKey, recipientSessionId, generation, startedAt, settledAt: null, status: 'delivering', error: null })
      commit(next)
      return { claimed: true, result: clone(result) }
    },
    settleDelivery({ spaceId, resultId, deliveryKey, delivered, error = null }) {
      const next = clone(document)
      const entry = entryOrThrow(next, spaceId)
      const result = entry.results[resultId]
      const confirming = result?.status === 'uncertain' && delivered === true
      if (!result || (!confirming && result.status !== 'delivering') || !result.deliveries.some(item => item.key === deliveryKey && item.status === 'delivering')) {
        throw new ManagerHandoverError('DELIVERY_STATE', '结果投递状态已变化。')
      }
      const delivery = result.deliveries.find(item => item.key === deliveryKey && item.status === 'delivering')
      if (delivered === null) {
        result.status = 'uncertain'
        result.uncertainAt = nowIso()
        result.lastError = String(error ?? '原生消息回执不明').slice(0, 1000)
        commit(next)
        return clone(result)
      }
      delivery.settledAt = nowIso()
      if (delivered) {
        delivery.status = 'delivered'
        result.status = 'delivered'
        result.uncertainAt = null
        result.deliveredAt = delivery.settledAt
        result.lastError = null
      } else {
        delivery.status = 'failed'
        delivery.error = String(error?.message ?? error ?? '投递失败').slice(0, 1000)
        result.status = 'pending'
        result.recipientSessionId = null
        result.generation = null
        result.recipient = null
        result.lastError = delivery.error
      }
      commit(next)
      return clone(result)
    },
  }
}
