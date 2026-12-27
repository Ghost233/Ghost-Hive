// Durable owner arrangement ledger (#161). Local scheduling metadata only:
// it never changes GitHub issues, formal ticket ownership, authorization or execution seats.
import fs from 'node:fs'
import path from 'node:path'
import { ArrangementError, OWNER_ARRANGEMENT_SCHEMA_VERSION } from './arrangement.js'

function validateDocument(document) {
  if (!document || document.version !== 1 || !Array.isArray(document.arrangements)) {
    throw new ArrangementError('ARRANGEMENT_STORE_INVALID', '负责人安排存储损坏或版本不受支持。')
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
    fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, filePath)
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
    put(record, { expectedRevision = null } = {}) {
      if (!record || record.schemaVersion !== OWNER_ARRANGEMENT_SCHEMA_VERSION) throw new ArrangementError('ARRANGEMENT_STORE_INVALID', '负责人安排记录版本不受支持。')
      const byId = record.id ? document.arrangements.find(item => item.id === record.id) ?? null : null
      const byRoot = findRoot(record.rootKey)
      if (byId && byRoot && byId.id !== byRoot.id) throw new ArrangementError('ARRANGEMENT_STORE_INVALID', '同一原单已有另一份安排。')
      const existing = byId ?? byRoot
      if (expectedRevision !== null) {
        if (!existing || existing.revision !== expectedRevision) throw new ArrangementError('ARRANGEMENT_REVISION_CONFLICT', '负责人安排已被另一操作更新，请重新读取后再调整。')
      } else if (existing) throw new ArrangementError('ARRANGEMENT_ALREADY_EXISTS', '该原单已有负责人安排。')
      const next = structuredClone(document)
      const saved = structuredClone(record)
      if (existing) next.arrangements = next.arrangements.map(item => item.id === existing.id ? saved : item)
      else next.arrangements.push(saved)
      commit(next)
      return structuredClone(saved)
    },
    /** Explicit human-confirmed clear (/hive-clear-data): reset memory and disk atomically. */
    clearAll() {
      commit({ version: 1, arrangements: [] })
    },
  }
}
