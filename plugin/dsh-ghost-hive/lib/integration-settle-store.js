import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export class IntegrationSettleStoreError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'IntegrationSettleStoreError'
    this.code = code
  }
}

const SETTLE_STATUS = new Set(['pending-verification', 'closed'])
const COMMIT_RE = /^[0-9a-f]{40,64}$/

function invalid(reason) {
  throw new Error(`dsh-ghost-hive: invalid integration settle store (${reason})`)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function validateClose(close) {
  if (!close || typeof close !== 'object') invalid('invalid close receipt')
  if (close.state !== 'closed') invalid('invalid close state')
  if (!isNonEmptyString(close.closedAt) || !isNonEmptyString(close.readBackAt)) invalid('invalid close timestamps')
  // Q29 attribution evidence: the verified close event id (exact decimal STRING, #29 string
  // scheme — ids are identifiers, never numbers) + actor are part of the receipt.
  if (close.eventId !== undefined && (typeof close.eventId !== 'string' || !/^\d+$/.test(close.eventId))) invalid('invalid close event id')
  if (close.actor !== undefined && !isNonEmptyString(close.actor)) invalid('invalid close actor')
}

function validateDocument(document) {
  if (!document || document.version !== 1 || !Array.isArray(document.settles)) invalid('unsupported format')
  const ids = new Set()
  const keys = new Set()
  for (const record of document.settles) {
    if (!record || !isNonEmptyString(record.id) || ids.has(record.id)) invalid('missing or duplicate id')
    if (!isNonEmptyString(record.spaceId)) invalid('missing space id')
    if (!isNonEmptyString(record.issueKey) || !isNonEmptyString(record.repoKey)) invalid('missing issue identity')
    if (!Number.isSafeInteger(record.number) || record.number <= 0) invalid('invalid issue number')
    if (!isNonEmptyString(record.integrationMergeId)) invalid('missing merge registration id')
    if (!isNonEmptyString(record.iterationId) || !isNonEmptyString(record.executionPrId)) invalid('missing lineage')
    if (!COMMIT_RE.test(record.candidateCommit)) invalid('invalid candidate commit')
    if (!COMMIT_RE.test(record.mergeCommit)) invalid('invalid merge commit')
    if (!isNonEmptyString(record.branch)) invalid('missing integration branch')
    // Q29: the pre-write event watermark this version's attribution is measured against —
    // an exact decimal string, or null when the pre-write stream was verifiably EMPTY.
    // Unknown never masquerades as 0: an unreadable pre-write stream never reaches registration.
    if (record.eventWatermark !== null && (typeof record.eventWatermark !== 'string' || !/^\d+$/.test(record.eventWatermark))) invalid('invalid event watermark')
    if (!SETTLE_STATUS.has(record.status)) invalid('invalid status')
    if (record.status === 'pending-verification') {
      // A pending settle may hold the raw close receipt while it waits for the verified
      // read-back; only the verified close snapshot is forbidden.
      if (record.close !== null) invalid('pending record must not carry a close snapshot')
      // A pending version's saved write receipt must name the repo issue number, the closed
      // state and the SERVER-side close time — attribution is matched against all three.
      if (record.lastCloseReceipt !== null && (typeof record.lastCloseReceipt !== 'object'
        || !Number.isSafeInteger(record.lastCloseReceipt.number) || record.lastCloseReceipt.number <= 0
        || record.lastCloseReceipt.state !== 'closed' || !isNonEmptyString(record.lastCloseReceipt.closedAt))) invalid('invalid pending close receipt')
    } else {
      validateClose(record.close)
    }
    if (!Number.isSafeInteger(record.attempts) || record.attempts < 0) invalid('invalid attempts')
    if (record.lastWritePhase !== null && record.lastWritePhase !== 'close') invalid('invalid last write phase')
    if (record.lastError !== null && (typeof record.lastError !== 'object' || !isNonEmptyString(record.lastError.code))) invalid('invalid lastError')
    if (!isNonEmptyString(record.createdAt)) invalid('missing createdAt')
    const key = record.integrationMergeId
    if (keys.has(key)) invalid('duplicate settle for one merge registration')
    keys.add(key)
  }
  return document
}

export function openIntegrationSettleStore(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  let document
  if (fs.existsSync(filePath)) {
    document = validateDocument(JSON.parse(fs.readFileSync(filePath, 'utf8')))
  } else {
    document = { version: 1, settles: [] }
    persist(document)
  }

  function persist(next) {
    const temp = `${filePath}.${process.pid}.tmp`
    fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, filePath)
  }

  function commit(next) {
    validateDocument(next)
    persist(next)
    document = next
  }

  function byId(next, id) {
    const record = next.settles.find(item => item.id === id)
    if (!record) throw new IntegrationSettleStoreError('SETTLE_NOT_FOUND', `关单登记不存在：${id}`)
    return record
  }

  return {
    list() {
      return structuredClone(document.settles)
    },
    listByIteration(iterationId) {
      return structuredClone(document.settles.filter(item => item.iterationId === iterationId))
    },
    findByMerge(integrationMergeId) {
      const record = document.settles.find(item => item.integrationMergeId === integrationMergeId)
      return record ? structuredClone(record) : undefined
    },
    /** Record one pending-verification settle before any remote close write can land. */
    register(input) {
      const existing = document.settles.find(item => item.integrationMergeId === input.integrationMergeId)
      if (existing) return { record: structuredClone(existing), created: false }
      const now = new Date().toISOString()
      const record = {
        id: `integration-settle-${randomUUID()}`,
        status: 'pending-verification',
        close: null,
        lastCloseReceipt: null,
        lastError: null,
        attempts: 0,
        lastWritePhase: null,
        eventWatermark: null,
        createdAt: now,
        ...input,
      }
      const next = structuredClone(document)
      next.settles.push(record)
      commit(next)
      return { record: structuredClone(record), created: true }
    },
    /** One controlled transition; identity, merge registration and target issue stay immutable. */
    update(id, mutate) {
      const next = structuredClone(document)
      const target = byId(next, id)
      mutate(target)
      target.updatedAt = new Date().toISOString()
      commit(next)
      return structuredClone(target)
    },
    /** Drop a pending record when the close attempt failed before any remote write. */
    remove(id) {
      const next = structuredClone(document)
      const record = next.settles.find(item => item.id === id)
      if (!record) throw new IntegrationSettleStoreError('SETTLE_NOT_FOUND', `关单登记不存在：${id}`)
      if (record.status !== 'pending-verification') throw new IntegrationSettleStoreError('SETTLE_NOT_PENDING', `登记 ${id} 已不是待核实状态，不能删除。`)
      next.settles = next.settles.filter(item => item.id !== id)
      commit(next)
    },
  }
}
