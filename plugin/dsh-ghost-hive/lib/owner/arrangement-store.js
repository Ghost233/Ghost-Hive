// Durable owner arrangement ledger (#161). Local scheduling metadata only:
// it never changes GitHub issues, formal ticket ownership, authorization or execution seats.
import fs from 'node:fs'
import path from 'node:path'
import { ArrangementError, OWNER_ARRANGEMENT_SCHEMA_VERSION } from './arrangement.js'

function validateDocument(document) {
  if (!document || document.version !== 1 || !Array.isArray(document.arrangements)) {
    throw new ArrangementError('ARRANGEMENT_STORE_INVALID', '负责人安排存储损坏或版本不受支持。')
  }
  if (document.coordinationSyncHolds !== undefined && !Array.isArray(document.coordinationSyncHolds)) {
    throw new ArrangementError('ARRANGEMENT_STORE_INVALID', '负责人安排存储的同步阻断记录格式无效。')
  }
  for (const record of document.arrangements) {
    if (!record || typeof record !== 'object' || typeof record.rootKey !== 'string' || !Array.isArray(record.tickets)) {
      throw new ArrangementError('ARRANGEMENT_STORE_INVALID', '负责人安排记录缺少原单或任务列表。')
    }
    if (record.schemaVersion !== OWNER_ARRANGEMENT_SCHEMA_VERSION) throw new ArrangementError('ARRANGEMENT_STORE_INVALID', '负责人安排记录版本不受支持。')
    if (!Number.isSafeInteger(record.revision) || record.revision < 1) throw new ArrangementError('ARRANGEMENT_STORE_INVALID', '负责人安排缺少有效修订号。')
    if (new Set(record.tickets.map(t => t?.key)).size !== record.tickets.length) throw new ArrangementError('ARRANGEMENT_STORE_INVALID', '负责人安排包含重复工单。')
  }
  return document
}

export function openOwnerArrangementStore(filePath) {
  if (typeof filePath !== 'string' || filePath.trim() === '') throw new ArrangementError('ARRANGEMENT_STORE_PATH_REQUIRED', '负责人安排存储需要状态文件路径。')
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  let document
  if (fs.existsSync(filePath)) document = validateDocument(JSON.parse(fs.readFileSync(filePath, 'utf8')))
  else { document = { version: 1, arrangements: [] }; persist(document) }
  function persist(next) {
    const temp = `${filePath}.${process.pid}.tmp`
    try {
      fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
      fs.renameSync(temp, filePath)
    } catch (error) {
      try { if (fs.existsSync(temp)) fs.unlinkSync(temp) } catch { /* best-effort temp cleanup */ }
      throw error
    }
  }
  function commit(next) { validateDocument(next); persist(next); document = next }
  function findRoot(rootKey) { return document.arrangements.find(record => record.rootKey === rootKey) ?? null }
  return {
    list() { return structuredClone(document.arrangements) },
    getByRoot(rootKey) { const record = findRoot(rootKey); return record ? structuredClone(record) : null },
    getById(id) { const record = document.arrangements.find(item => item.id === id); return record ? structuredClone(record) : null },
    findByTicket(ticketKey) {
      const matches = document.arrangements.filter(record => record.tickets.some(ticket => ticket.key === ticketKey))
      const record = matches.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))[0]
      return record ? structuredClone(record) : null
    },
    putMany(entries, { beforeCommit = null } = {}) {
      if (!Array.isArray(entries) || entries.length === 0) {
        throw new ArrangementError('ARRANGEMENT_STORE_INVALID', '批量提交需要至少一条负责人安排记录。')
      }
      const next = structuredClone(document)
      const seenIds = new Set()
      const seenRoots = new Set()
      const savedList = []
      for (const entry of entries) {
        const record = entry?.record
        const expectedRevision = entry?.expectedRevision ?? null
        if (!record || typeof record !== 'object' || record.schemaVersion !== OWNER_ARRANGEMENT_SCHEMA_VERSION) {
          throw new ArrangementError('ARRANGEMENT_STORE_INVALID', '负责人安排记录版本不受支持。')
        }
        if (typeof record.rootKey !== 'string' || !Array.isArray(record.tickets)) {
          throw new ArrangementError('ARRANGEMENT_STORE_INVALID', '负责人安排记录缺少原单或任务列表。')
        }
        if (record.id && seenIds.has(record.id)) {
          throw new ArrangementError('ARRANGEMENT_STORE_INVALID', '批量提交包含重复安排 ID。')
        }
        if (seenRoots.has(record.rootKey)) {
          throw new ArrangementError('ARRANGEMENT_STORE_INVALID', '批量提交包含重复原单安排。')
        }
        const byId = record.id ? document.arrangements.find(item => item.id === record.id) ?? null : null
        const byRoot = findRoot(record.rootKey)
        if (byId && byRoot && byId.id !== byRoot.id) throw new ArrangementError('ARRANGEMENT_STORE_INVALID', '同一原单已有另一份安排。')
        const existing = byId ?? byRoot
        if (expectedRevision !== null) {
          if (!existing || existing.revision !== expectedRevision) throw new ArrangementError('ARRANGEMENT_REVISION_CONFLICT', '负责人安排已被另一操作更新，请重新读取后再调整。')
        } else if (existing) throw new ArrangementError('ARRANGEMENT_ALREADY_EXISTS', '该原单已有负责人安排。')
        if (record.id) seenIds.add(record.id)
        seenRoots.add(record.rootKey)
        const saved = structuredClone(record)
        if (existing) next.arrangements = next.arrangements.map(item => item.id === existing.id ? saved : item)
        else next.arrangements.push(saved)
        savedList.push(saved)
      }
      if (typeof beforeCommit === 'function') beforeCommit(structuredClone(next.arrangements))
      commit(next)
      return savedList.map(item => structuredClone(item))
    },
    put(record, { expectedRevision = null, beforeCommit = null } = {}) {
      return this.putMany([{ record, expectedRevision }], { beforeCommit })[0]
    },
    listCoordinationSyncHolds() {
      return structuredClone(Array.isArray(document.coordinationSyncHolds) ? document.coordinationSyncHolds : [])
    },
    recordCoordinationSyncHold(hold) {
      if (!hold || typeof hold !== 'object' || typeof hold.id !== 'string' || !hold.id) {
        throw new ArrangementError('ARRANGEMENT_STORE_INVALID', '同步阻断记录缺少有效标识。')
      }
      const next = structuredClone(document)
      const list = Array.isArray(next.coordinationSyncHolds) ? next.coordinationSyncHolds : []
      const idx = list.findIndex(item => item.id === hold.id)
      if (idx >= 0) list[idx] = structuredClone(hold)
      else list.push(structuredClone(hold))
      next.coordinationSyncHolds = list
      commit(next)
      return structuredClone(hold)
    },
    clearCoordinationSyncHolds(predicate) {
      const list = Array.isArray(document.coordinationSyncHolds) ? document.coordinationSyncHolds : []
      if (list.length === 0) return 0
      const kept = typeof predicate === 'function' ? list.filter(item => !predicate(item)) : []
      if (kept.length === list.length) return 0
      const next = structuredClone(document)
      if (kept.length > 0) next.coordinationSyncHolds = kept
      else delete next.coordinationSyncHolds
      commit(next)
      return list.length - kept.length
    },
    /** Explicit human-confirmed clear (/hive-clear-data): reset memory and disk atomically. */
    clearAll() {
      commit({ version: 1, arrangements: [] })
    },
  }
}
