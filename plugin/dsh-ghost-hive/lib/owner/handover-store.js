import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { OWNER_LIMITS } from '../store.js'

export class OwnerHandoverError extends Error {
  constructor(code, message) { super(message); this.name = 'OwnerHandoverError'; this.code = code }
}

const isText = value => typeof value === 'string' && value.trim() !== ''
const clone = value => structuredClone(value)
const nowIso = () => new Date().toISOString()

function assertSupplementLimit(supplement) {
  if (typeof supplement === 'string' && supplement.length > OWNER_LIMITS.supplement) {
    throw new OwnerHandoverError('SUPPLEMENT_TOO_LONG', `补充提示不能超过 ${OWNER_LIMITS.supplement} 个字符。`)
  }
}

function normalizeConfig(config = {}) {
  assertSupplementLimit(config.supplement)
  return {
    model: config.model && typeof config.model === 'object' ? clone(config.model) : null,
    permissionPreset: isText(config.permissionPreset) ? config.permissionPreset : null,
    supplement: typeof config.supplement === 'string' ? config.supplement : '',
    supplementExplicit: config.supplementExplicit === true,
  }
}

function validate(document) {
  if (!document || document.version !== 1 || typeof document.spaces !== 'object' || document.spaces === null || Array.isArray(document.spaces)) {
    throw new OwnerHandoverError('INVALID_DOCUMENT', '负责人交接台账格式无效。')
  }
  return document
}

/**
 * Durable single-writer ledger for repository-owner handover. Each repository
 * workspace has its own identity chain, pending marker and history under its
 * space, so replacing one owner never rewrites another owner or the manager.
 * Identity changes only through one atomic commit; an unfinished handover never
 * becomes effective.
 */
export function openOwnerHandoverStore(filePath) {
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
  function entryOf(next, spaceId, workspaceId, create = false) {
    if (!isText(spaceId)) throw new OwnerHandoverError('SPACE_REQUIRED', '必须指定空间。')
    if (!isText(workspaceId)) throw new OwnerHandoverError('WORKSPACE_REQUIRED', '必须指定目标仓库工作区。')
    let spaces = next.spaces[spaceId]
    if (!spaces && create) {
      spaces = {}
      next.spaces[spaceId] = spaces
    }
    if (!spaces) return null
    let entry = spaces[workspaceId]
    if (!entry && create) {
      entry = { current: null, history: [], pending: null }
      spaces[workspaceId] = entry
    }
    return entry ?? null
  }
  const entryOrThrow = (next, spaceId, workspaceId) => {
    const entry = entryOf(next, spaceId, workspaceId)
    if (!entry) throw new OwnerHandoverError('OWNER_HANDOVER_NOT_FOUND', `该仓库没有负责人交接记录：${spaceId}/${workspaceId}`)
    return entry
  }
  function lookup(spaceId, workspaceId) {
    if (spaceId && typeof spaceId === 'object') {
      return [spaceId.spaceId, spaceId.workspaceId ?? spaceId.repositoryWorkspaceId]
    }
    return [spaceId, workspaceId]
  }

  const store = {
    getRepository(spaceId, workspaceId) {
      const [sid, wid] = lookup(spaceId, workspaceId)
      const entry = entryOf(document, sid, wid)
      return entry ? clone(entry) : null
    },
    get(spaceId, workspaceId) { return store.getRepository(spaceId, workspaceId) },
    /** Return one space's per-workspace entries without exposing another space. */
    getSpace(spaceId) {
      const spaces = document.spaces[spaceId]
      return spaces ? clone(spaces) : null
    },
    snapshot() { return clone(document) },
    /** Clear every owner identity, pending marker and history in memory and on disk. */
    clearAll() {
      const next = { version: 1, spaces: {} }
      commit(next)
      return clone(next)
    },
    /** Establish the pre-handover identity once; later calls never rewrite it. */
    ensureBaseline({ spaceId, workspaceId, sessionId, model = null, permissionPreset = null, supplement = '', supplementExplicit = false, displayName = null, avatar = null, responsibility = null, profileRevision = null }) {
      if (!isText(sessionId)) throw new OwnerHandoverError('SESSION_REQUIRED', '必须登记现任仓库负责人会话。')
      const existing = entryOf(document, spaceId, workspaceId)
      if (existing?.current) return clone(existing.current)
      const next = clone(document)
      const entry = entryOf(next, spaceId, workspaceId, true)
      if (entry.current) throw new OwnerHandoverError('BASELINE_CONFLICT', '负责人基线已被并发登记。')
      const config = normalizeConfig({ model, permissionPreset, supplement, supplementExplicit })
      entry.current = {
        sessionId, generation: 1, ...config,
        displayName, avatar, responsibility, profileRevision, committedAt: nowIso(),
      }
      commit(next)
      return clone(entry.current)
    },
    /** Persist handover intent before touching the candidate session or any live identity. */
    begin({ spaceId, workspaceId, kind = 'handover', fromSessionId, targetSessionId = null, config = {}, reason = null, recovery = null }) {
      if (!isText(fromSessionId)) throw new OwnerHandoverError('SESSION_REQUIRED', '缺少原负责人会话。')
      if (kind !== 'handover' && kind !== 'configure') throw new OwnerHandoverError('INVALID_KIND', '交接类型无效。')
      if (kind === 'handover' && (!isText(targetSessionId) || targetSessionId === fromSessionId)) {
        throw new OwnerHandoverError('TARGET_REQUIRED', '必须指定不同于原负责人的接任会话。')
      }
      const normalized = normalizeConfig(config)
      const next = clone(document)
      const entry = entryOrThrow(next, spaceId, workspaceId)
      if (entry.pending) throw new OwnerHandoverError('HANDOVER_BUSY', '该仓库已有正在进行的负责人交接或配置变更。')
      if (entry.current?.sessionId !== fromSessionId) throw new OwnerHandoverError('CURRENT_MISMATCH', '现任负责人已变化，请重新核对后交接。')
      const id = `owner-handover-${randomUUID()}`
      const startedAt = nowIso()
      const target = kind === 'handover' ? targetSessionId : fromSessionId
      const recoveryInfo = recovery && typeof recovery === 'object' ? clone(recovery) : null
      const previousCurrent = entry.current ? clone(entry.current) : null
      entry.pending = { id, kind, fromSessionId, targetSessionId: target, config: normalized, reason, startedAt, ...(recoveryInfo ? { recovery: recoveryInfo } : {}) }
      entry.history.push({ id, kind, status: 'pending', fromSessionId, toSessionId: target, ...normalized, reason, startedAt, previousCurrent, ...(recoveryInfo ? { recovery: recoveryInfo } : {}) })
      commit(next)
      return clone(entry.pending)
    },
    /** The single atomic identity commit. Caller applies live config and checks projections first. */
    commit({ spaceId, workspaceId, id, sync = 'pending' }) {
      const next = clone(document)
      const entry = entryOrThrow(next, spaceId, workspaceId)
      const pending = entry.pending
      if (!pending || pending.id !== id) throw new OwnerHandoverError('PENDING_MISMATCH', '没有匹配的待提交交接。')
      const record = entry.history.find(item => item.id === id)
      if (!record || record.status !== 'pending') throw new OwnerHandoverError('HANDOVER_STATE', '交接记录状态异常。')
      assertSupplementLimit(pending.config?.supplement)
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
    markBrief({ spaceId, workspaceId, id, ok, error = null, expected }) {
      const next = clone(document)
      const record = entryOrThrow(next, spaceId, workspaceId).history.find(item => item.id === id)
      if (!record || record.status !== 'committed') throw new OwnerHandoverError('HISTORY_NOT_FOUND', '交接记录不存在。')
      if (expected && record.brief?.status !== expected) return null
      record.brief = ok === null ? { status: 'pending', deliveredAt: null, error: error == null ? null : String(error) }
        : { status: ok ? 'delivered' : 'failed', deliveredAt: ok ? nowIso() : null, error: ok ? null : String(error?.message ?? error) }
      commit(next)
      return clone(record)
    },
    markSynced({ spaceId, workspaceId, id }) {
      const next = clone(document)
      const record = entryOrThrow(next, spaceId, workspaceId).history.find(item => item.id === id)
      if (!record) throw new OwnerHandoverError('HISTORY_NOT_FOUND', '交接记录不存在。')
      if (record.sync !== 'complete') { record.sync = 'complete'; commit(next) }
      return clone(record)
    },
    fail({ spaceId, workspaceId, id, error }) {
      const next = clone(document)
      const entry = entryOrThrow(next, spaceId, workspaceId)
      const pending = entry.pending
      if (!pending || pending.id !== id) throw new OwnerHandoverError('PENDING_MISMATCH', '没有匹配的待提交交接。')
      const record = entry.history.find(item => item.id === id)
      entry.pending = null
      if (record) { record.status = 'failed'; record.failedAt = nowIso(); record.error = String(error?.message ?? error).slice(0, 1000) }
      commit(next)
      return clone(record)
    },
    /** Compensate a committed owner switch whose projection sync failed. Only the exact committed generation can roll back. */
    rollback({ spaceId, workspaceId, id, error }) {
      const [sid, wid] = lookup(spaceId, workspaceId)
      const next = clone(document)
      const entry = entryOrThrow(next, sid, wid)
      const record = entry.history.find(item => item.id === id)
      if (!record || record.status !== 'committed' || record.kind !== 'handover') throw new OwnerHandoverError('HANDOVER_STATE', '没有可回滚的负责人交接记录。')
      if (!entry.current || entry.current.sessionId !== record.toSessionId || entry.current.generation !== record.generation) {
        throw new OwnerHandoverError('CURRENT_MISMATCH', '负责人身份已继续变化，不能回滚旧交接。')
      }
      const previous = record.previousCurrent ? clone(record.previousCurrent) : null
      if (!previous || previous.sessionId !== record.fromSessionId) throw new OwnerHandoverError('ROLLBACK_UNAVAILABLE', '交接记录缺少可核实的原负责人身份，不能回滚。')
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
    /** Restart recovery: an unfinished owner handoff never takes effect. */
    recoverInterrupted(scope = null) {
      const next = clone(document)
      const recovered = []
      const allowedSpaces = Array.isArray(scope) ? new Set(scope) : (Array.isArray(scope?.spaceIds) ? new Set(scope.spaceIds) : null)
      const allowedWorkspaces = !Array.isArray(scope) && Array.isArray(scope?.workspaceIds) ? new Set(scope.workspaceIds) : null
      const allowed = (spaceId, workspaceId) => (!allowedSpaces || allowedSpaces.has(spaceId)) && (!allowedWorkspaces || allowedWorkspaces.has(workspaceId))
      for (const [spaceId, spaces] of Object.entries(next.spaces)) {
        for (const [workspaceId, entry] of Object.entries(spaces)) {
          if (!allowed(spaceId, workspaceId)) continue
          if (entry.pending) {
            const record = entry.history.find(item => item.id === entry.pending.id)
            if (record) {
              record.status = 'failed'
              record.failedAt = nowIso()
              record.error = '宿主重启：负责人交接未提交，保留原负责人身份'
              record.reason = record.reason ?? 'interrupted'
              recovered.push({ spaceId, workspaceId, id: record.id, kind: record.kind, status: 'failed', preservedSessionId: entry.current?.sessionId ?? null })
            }
            entry.pending = null
          }
        }
      }
      if (recovered.length || JSON.stringify(next) !== JSON.stringify(document)) commit(next)
      return recovered
    },
    history(spaceId, workspaceId) {
      const [sid, wid] = lookup(spaceId, workspaceId)
      const entry = entryOrThrow(clone(document), sid, wid)
      return { current: entry.current, pending: entry.pending, history: entry.history }
    },
  }
  return store
}
