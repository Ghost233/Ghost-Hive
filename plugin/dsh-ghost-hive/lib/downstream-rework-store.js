import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { REWORK_CAUSES, REWORK_DECISIONS, REWORK_STATUSES } from './downstream-rework.js'

export class DownstreamReworkStoreError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'DownstreamReworkStoreError'
    this.code = code
  }
}

function invalid(reason) {
  throw new Error('dsh-ghost-hive: invalid downstream rework store (' + reason + ')')
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function validateEvidence(list, field) {
  if (!Array.isArray(list)) invalid(field)
  const ids = new Set()
  for (const entry of list) {
    if (!entry || !nonEmpty(entry.id) || ids.has(entry.id)) invalid(field + ' id')
    ids.add(entry.id)
  }
}

function validateDocument(document) {
  if (!document || document.version !== 1 || !Array.isArray(document.reworks)) invalid('unsupported format')
  const ids = new Set()
  const identities = new Set()
  for (const record of document.reworks) {
    if (!record || !nonEmpty(record.id) || ids.has(record.id)) invalid('missing or duplicate id')
    ids.add(record.id)
    if (!nonEmpty(record.originKey)) invalid('missing origin key')
    if (!Number.isSafeInteger(record.originRevision) || record.originRevision <= 0) invalid('invalid origin revision')
    if (!nonEmpty(record.downstreamKey)) invalid('missing downstream key')
    if (record.spaceId !== null && !nonEmpty(record.spaceId)) invalid('invalid space id')
    if (!REWORK_CAUSES.includes(record.cause) && record.cause !== null) invalid('invalid cause')
    if (!REWORK_DECISIONS.includes(record.decision)) invalid('invalid decision')
    if (!REWORK_STATUSES.includes(record.status)) invalid('invalid status')
    validateEvidence(record.invalidatedEvidence, 'invalidated evidence')
    validateEvidence(record.preservedEvidence, 'preserved evidence')
    validateEvidence(record.replacementEvidence, 'replacement evidence')
    if (record.session !== null) {
      if (typeof record.session !== 'object' || typeof record.session.reused !== 'boolean') invalid('invalid session')
      if (record.session.sessionId !== null && !nonEmpty(record.session.sessionId)) invalid('invalid session id')
    }
    if (record.reopen !== null && record.reopen.action !== 'reopen-issue') invalid('invalid reopen instruction')
    if (record.linkedIssue !== null && !nonEmpty(record.linkedIssue.title)) invalid('invalid linked issue draft')
    const identity = record.originKey + '\u0000' + record.originRevision + '\u0000' + record.downstreamKey + '\u0000' + (record.rootKey ?? '')
    if (identities.has(identity)) invalid('duplicate rework for one origin revision and downstream')
    identities.add(identity)
    if (!nonEmpty(record.createdAt)) invalid('missing createdAt')
  }
  return document
}

export function openDownstreamReworkStore(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  let document
  if (fs.existsSync(filePath)) document = validateDocument(JSON.parse(fs.readFileSync(filePath, 'utf8')))
  else { document = { version: 1, reworks: [] }; persist(document) }

  function persist(next) {
    const temp = filePath + '.' + process.pid + '.tmp'
    fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, filePath)
  }

  function commit(next) {
    validateDocument(next)
    persist(next)
    document = next
  }

  function byId(next, id) {
    const record = next.reworks.find(item => item.id === id)
    if (!record) throw new DownstreamReworkStoreError('REWORK_NOT_FOUND', '返工登记不存在：' + id)
    return record
  }

  return {
    list() { return structuredClone(document.reworks) },
    listByOrigin(originKey) { return structuredClone(document.reworks.filter(item => item.originKey === originKey)) },
    findByDownstream(downstreamKey) { const record = document.reworks.find(item => item.downstreamKey === downstreamKey); return record ? structuredClone(record) : undefined },
    listByDownstream(downstreamKey) { return structuredClone(document.reworks.filter(item => item.downstreamKey === downstreamKey)) },
    get(id) { return structuredClone(byId(document, id)) },
    /** Idempotent on (originKey, originRevision, downstreamKey): a retry returns the saved record. */
    register(input) {
      const identityOf = item => [item.originKey, item.originRevision, item.downstreamKey, item.rootKey ?? ''].join('\u0000')
      const sameWork = item => item.originKey === input.originKey && item.originRevision === input.originRevision && item.downstreamKey === input.downstreamKey
      const existing = document.reworks.find(item => identityOf(item) === identityOf(input))
      if (existing) return { record: structuredClone(existing), created: false }
      if (input.rootKey !== undefined) {
        // Legacy records predate rootKey. Adopt one only when it is the sole
        // unclaimed record for this work, so two iterations never share it.
        const legacy = document.reworks.filter(item => item.rootKey === undefined && sameWork(item))
        if (legacy.length === 1) {
          const next = structuredClone(document)
          const target = next.reworks.find(item => item.id === legacy[0].id)
          target.rootKey = input.rootKey
          commit(next)
          return { record: structuredClone(target), created: false, adopted: true }
        }
      }
      const record = {
        id: input.id ?? 'rework-' + randomUUID(),
        status: 'blocked',
        invalidatedEvidence: [],
        preservedEvidence: [],
        replacementEvidence: [],
        session: null,
        repair: null,
        reopen: null,
        reopenReceipt: null,
        linkedIssue: null,
        linkedIssueReceipt: null,
        blockedReason: null,
        repairSummary: null,
        createdAt: new Date().toISOString(),
        ...input,
      }
      const next = structuredClone(document)
      next.reworks.push(record)
      commit(next)
      return { record: structuredClone(record), created: true }
    },
    update(id, mutate) {
      const next = structuredClone(document)
      const target = byId(next, id)
      mutate(target)
      target.updatedAt = new Date().toISOString()
      commit(next)
      return structuredClone(target)
    },
  }
}
