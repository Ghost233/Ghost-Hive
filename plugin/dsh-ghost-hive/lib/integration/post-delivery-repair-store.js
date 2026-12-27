import fs from 'node:fs'
import path from 'node:path'

export class PostDeliveryRepairStoreError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'PostDeliveryRepairStoreError'
    this.code = code
  }
}

function isNonEmptyString(value) { return typeof value === 'string' && value.trim() !== '' }

function validateDocument(doc) {
  if (!doc || doc.version !== 1 || !Array.isArray(doc.repairs)) throw new PostDeliveryRepairStoreError('INVALID_STORE', '增量修复台账格式无效。')
  const ids = new Set()
  for (const record of doc.repairs) {
    if (!record || !isNonEmptyString(record.id) || ids.has(record.id)) throw new PostDeliveryRepairStoreError('INVALID_STORE', '增量修复记录缺少唯一 id。')
    ids.add(record.id)
    if (!isNonEmptyString(record.spaceId) || !isNonEmptyString(record.mainKey) || !Number.isSafeInteger(record.mainNumber) || record.mainNumber <= 0) throw new PostDeliveryRepairStoreError('INVALID_STORE', '增量修复记录缺少明确主单归属。')
    if (!isNonEmptyString(record.repoKey) || !isNonEmptyString(record.status)) throw new PostDeliveryRepairStoreError('INVALID_STORE', '增量修复记录缺少责任仓或状态。')
    if (!record.failure || !isNonEmptyString(record.failure.evidenceId)) throw new PostDeliveryRepairStoreError('INVALID_STORE', '增量修复记录缺少原始失败证据。')
    if (!record.originalSnapshot || !isNonEmptyString(record.originalSnapshot.id)) throw new PostDeliveryRepairStoreError('INVALID_STORE', '增量修复记录缺少原交付快照。')
    if (!record.responsibility || !isNonEmptyString(record.responsibility.repoKey)) throw new PostDeliveryRepairStoreError('INVALID_STORE', '增量修复记录缺少责任归属。')
    if (!record.continuity || !Array.isArray(record.history)) throw new PostDeliveryRepairStoreError('INVALID_STORE', '增量修复记录缺少接续状态或历史。')
  }
  return doc
}

function persist(filePath, doc) {
  const temp = filePath + '.' + process.pid + '.tmp'
  fs.writeFileSync(temp, JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 })
  fs.renameSync(temp, filePath)
}

export function openPostDeliveryRepairStore(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  let document
  if (fs.existsSync(filePath)) document = validateDocument(JSON.parse(fs.readFileSync(filePath, 'utf8')))
  else { document = { version: 1, repairs: [] }; persist(filePath, document) }
  function commit(next) {
    validateDocument(next)
    persist(filePath, next)
    document = next
  }
  return {
    list() { return structuredClone(document.repairs) },
    listByMain(spaceId, mainKey, mainNumber) {
      return structuredClone(document.repairs.filter(item => item.spaceId === spaceId && item.mainKey === mainKey && item.mainNumber === mainNumber))
    },
    getById(id) {
      const record = document.repairs.find(item => item.id === id)
      return record ? structuredClone(record) : undefined
    },
    getActiveByRepo({ spaceId, mainKey, mainNumber, jointId, repoKey }) {
      const record = [...document.repairs].reverse().find(item => item.spaceId === spaceId && item.mainKey === mainKey && item.mainNumber === mainNumber
        && item.jointId === jointId && item.repoKey === repoKey && !['verified', 'cancelled'].includes(item.status))
      return record ? structuredClone(record) : undefined
    },
    create(record) {
      if (!record || !isNonEmptyString(record.id)) throw new PostDeliveryRepairStoreError('INVALID_RECORD', '增量修复记录缺少 id。')
      if (document.repairs.some(item => item.id === record.id)) throw new PostDeliveryRepairStoreError('REPAIR_EXISTS', '增量修复记录已存在：' + record.id)
      const next = structuredClone(document)
      next.repairs.push(structuredClone(record))
      commit(next)
      return structuredClone(record)
    },
    update(id, mutate) {
      const exists = document.repairs.find(item => item.id === id)
      if (!exists) throw new PostDeliveryRepairStoreError('REPAIR_NOT_FOUND', '增量修复记录不存在：' + id)
      const next = structuredClone(document)
      const target = next.repairs.find(item => item.id === id)
      mutate(target)
      target.updatedAt = new Date().toISOString()
      commit(next)
      return structuredClone(target)
    },
  }
}
