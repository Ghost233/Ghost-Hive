import fs from 'node:fs'
import path from 'node:path'

export const AUTOMATION_STATUSES = ['registered', 'pending', 'sending', 'delivered', 'needs-verification', 'cancelled']

export class AutomationStoreError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'AutomationStoreError'
    this.code = code
  }
}

const nowIso = () => new Date().toISOString()
const clone = value => structuredClone(value)
const isObj = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function validateRule(rule) {
  if (!isObj(rule) || typeof rule.id !== 'string' || rule.id === '' || typeof rule.spaceId !== 'string' || rule.spaceId === '') {
    throw new AutomationStoreError('INVALID_RULE', '自动化规则缺少 id 或 spaceId。')
  }
  if (!isObj(rule.target) || typeof rule.target.sessionId !== 'string' || rule.target.sessionId === '') {
    throw new AutomationStoreError('INVALID_RULE', '自动化规则缺少目标会话 target.sessionId。')
  }
  if (rule.baselineChangeIds !== undefined && !Array.isArray(rule.baselineChangeIds)) {
    throw new AutomationStoreError('INVALID_RULE', '规则基线 baselineChangeIds 必须是数组。')
  }
}

function validateDelivery(row) {
  if (!isObj(row) || typeof row.deliveryId !== 'string' || row.deliveryId === '' || typeof row.ruleId !== 'string' || typeof row.eventId !== 'string' || typeof row.sessionId !== 'string') {
    throw new AutomationStoreError('INVALID_DELIVERY', '自动化投递记录缺少必要标识字段。')
  }
  if (!AUTOMATION_STATUSES.includes(row.status)) throw new AutomationStoreError('INVALID_STATUS', '未知投递状态 ' + String(row.status))
  if (row.status === 'delivered' && !isObj(row.receipt)) {
    throw new AutomationStoreError('RECEIPT_REQUIRED', '已投递状态必须携带可信回执。')
  }
}

function validateDocument(doc) {
  if (!isObj(doc) || doc.version !== 1 || !isObj(doc.rules) || !isObj(doc.deliveries)) {
    throw new AutomationStoreError('INVALID_AUTOMATION_STORE', '自动化台账格式不受支持。')
  }
  if (doc.activation !== null && (!isObj(doc.activation) || !Array.isArray(doc.activation.baselineChangeIds))) {
    throw new AutomationStoreError('INVALID_AUTOMATION_STORE', '自动化首次激活基线格式无效。')
  }
  for (const rule of Object.values(doc.rules)) validateRule(rule)
  for (const row of Object.values(doc.deliveries)) validateDelivery(row)
  return doc
}

function emptyDocument() {
  return { version: 1, rules: {}, deliveries: {}, activation: null }
}

export function openAutomationStore(filePath) {
  if (typeof filePath !== 'string' || filePath.trim() === '') throw new AutomationStoreError('PATH_REQUIRED', '自动化台账需要文件路径。')
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  let document
  function persist(next) {
    const temp = filePath + '.' + process.pid + '.tmp'
    fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, filePath)
  }
  if (fs.existsSync(filePath)) {
    try { document = validateDocument(JSON.parse(fs.readFileSync(filePath, 'utf8'))) }
    catch (error) {
      if (error instanceof AutomationStoreError) throw error
      throw new AutomationStoreError('INVALID_AUTOMATION_STORE', '自动化台账无法解析。')
    }
  } else {
    document = emptyDocument()
    persist(document)
  }
  function commit(next) {
    validateDocument(next)
    persist(next)
    document = next
  }
  return {
    filePath,
    snapshot() { return clone(document) },
    activation() { return document.activation ? clone(document.activation) : null },
    ensureActivation({ now = nowIso(), baselineChangeIds = [] } = {}) {
      if (document.activation !== null) return { activation: clone(document.activation), firstActivation: false }
      const activation = { at: now, baselineChangeIds: [...new Set(baselineChangeIds.map(String))] }
      commit({ ...clone(document), activation })
      return { activation: clone(activation), firstActivation: true }
    },
    upsertRule({ id, spaceId, target, enabled, kinds = null, baselineChangeIds = null, at = nowIso() }) {
      if (typeof id !== 'string' || id.trim() === '' || typeof spaceId !== 'string' || spaceId.trim() === '') {
        throw new AutomationStoreError('INVALID_RULE', '自动化规则必须提供非空 id 与 spaceId。')
      }
      const prior = document.rules?.[id] ?? null
      const baseline = Array.isArray(prior?.baselineChangeIds)
        ? [...prior.baselineChangeIds]
        : (Array.isArray(baselineChangeIds) ? [...new Set(baselineChangeIds.map(String))] : [])
      const rule = {
        id,
        spaceId,
        target: { sessionId: typeof target?.sessionId === 'string' ? target.sessionId : '' },
        enabled: enabled === undefined ? (prior ? prior.enabled !== false && !prior.deleted : true) : Boolean(enabled),
        kinds: Array.isArray(kinds) ? [...kinds] : null,
        baselineChangeIds: baseline,
        deleted: prior?.deleted === true,
        createdAt: prior?.createdAt ?? at,
        updatedAt: at,
      }
      validateRule(rule)
      commit({ ...clone(document), rules: { ...clone(document.rules), [rule.id]: rule } })
      return clone(rule)
    },
    getRule(id) {
      const rule = document.rules[id]
      return rule ? clone(rule) : null
    },
    listRules({ includeDeleted = false, includeDisabled = false } = {}) {
      return Object.values(document.rules).filter(rule => {
        if (!includeDeleted && rule.deleted === true) return false
        if (!includeDisabled && rule.enabled !== true) return false
        return true
      }).map(clone)
    },
    setRuleEnabled(id, enabled, { at = nowIso() } = {}) {
      const rule = document.rules[id]
      if (!rule) return null
      const next = clone(rule)
      next.enabled = Boolean(enabled)
      next.updatedAt = at
      commit({ ...clone(document), rules: { ...clone(document.rules), [id]: next } })
      return clone(next)
    },
    removeRule(id, { at = nowIso() } = {}) {
      const rule = document.rules[id]
      if (!rule) return null
      const next = { ...clone(rule), deleted: true, enabled: false, updatedAt: at }
      commit({ ...clone(document), rules: { ...clone(document.rules), [id]: next } })
      return clone(next)
    },
    getDelivery(deliveryId) {
      const row = document.deliveries[deliveryId]
      return row ? clone(row) : null
    },
    listDeliveries(filter = {}) {
      return Object.values(document.deliveries).filter(row => {
        if (filter.status !== undefined) {
          if (Array.isArray(filter.status)) { if (!filter.status.includes(row.status)) return false }
          else if (row.status !== filter.status) return false
        }
        if (filter.ruleId !== undefined && row.ruleId !== filter.ruleId) return false
        if (filter.sessionId !== undefined && row.sessionId !== filter.sessionId) return false
        if (filter.issueKey !== undefined && row.issueKey !== filter.issueKey) return false
        return true
      }).map(clone)
    },
    registerDelivery(entry) {
      const id = String(entry?.deliveryId ?? '')
      const existing = document.deliveries[id]
      if (existing) return { row: clone(existing), created: false }
      const at = nowIso()
      const row = {
        deliveryId: id,
        ruleId: String(entry.ruleId),
        spaceId: entry.spaceId ?? null,
        eventId: String(entry.eventId),
        issueKey: entry.issueKey ?? null,
        sessionId: String(entry.sessionId),
        kind: entry.kind ?? 'unknown',
        summary: typeof entry.summary === 'string' ? entry.summary : '',
        status: 'registered',
        receipt: null,
        attempts: 0,
        lastError: null,
        createdAt: at,
        updatedAt: at,
      }
      validateDelivery(row)
      commit({ ...clone(document), deliveries: { ...clone(document.deliveries), [id]: row } })
      return { row: clone(row), created: true }
    },
    updateDelivery(deliveryId, patch = {}) {
      const prior = document.deliveries[deliveryId]
      if (!prior) throw new AutomationStoreError('NOT_FOUND', '投递记录不存在：' + deliveryId)
      const { at, ...fields } = patch
      if (fields.status !== undefined && !AUTOMATION_STATUSES.includes(fields.status)) {
        throw new AutomationStoreError('INVALID_STATUS', '未知投递状态 ' + String(fields.status))
      }
      if (prior.status === 'delivered' && fields.status !== undefined && fields.status !== 'delivered') {
        throw new AutomationStoreError('ALREADY_DELIVERED', '已成功投递的记录绝不回退或重做。')
      }
      const next = { ...clone(prior), ...clone(fields), deliveryId: prior.deliveryId, updatedAt: at ?? nowIso() }
      if (next.status === 'delivered') next.receipt = isObj(fields.receipt) ? next.receipt : prior.receipt
      validateDelivery(next)
      commit({ ...clone(document), deliveries: { ...clone(document.deliveries), [deliveryId]: next } })
      return clone(next)
    },
    clearAll() { commit(emptyDocument()) },
  }
}
