import path from 'node:path'
import { openReceiptFile } from './receipt-file.js'
import { randomUUID } from 'node:crypto'

export class ExecutionPrStoreError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ExecutionPrStoreError'
    this.code = code
  }
}

const PR_STATUS = new Set(['pending-verification', 'created'])
const COMMIT_RE = /^[0-9a-f]{40,64}$/

function invalid(reason) {
  throw new Error(`dsh-ghost-hive: invalid execution PR store (${reason})`)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function validateVerification(verification, candidateCommit) {
  if (!verification || !Number.isSafeInteger(verification.number) || verification.number <= 0) invalid('verification number')
  if (!isNonEmptyString(verification.url) || !isNonEmptyString(verification.headSha)) invalid('verification url/headSha')
  if (!isNonEmptyString(verification.baseRefName) || !isNonEmptyString(verification.headRefName)) invalid('verification refs')
  if (!isNonEmptyString(verification.baseRepo) || !isNonEmptyString(verification.headRepo)) invalid('verification repos')
  if (verification.headSha !== candidateCommit) invalid('verification headSha must equal the reviewed candidate')
  if (!isNonEmptyString(verification.readAt)) invalid('verification readAt')
}

function validateDocument(document) {
  if (!document || document.version !== 1 || !Array.isArray(document.pullRequests)) invalid('unsupported format')
  const ids = new Set()
  const keys = new Set()
  for (const record of document.pullRequests) {
    if (!record || !isNonEmptyString(record.id) || ids.has(record.id)) invalid('missing or duplicate id')
    if (!isNonEmptyString(record.spaceId)) invalid('missing space id')
    if (!isNonEmptyString(record.issueKey) || !isNonEmptyString(record.repoKey)) invalid('missing issue identity')
    if (!isNonEmptyString(record.executionId) || !isNonEmptyString(record.reviewId)) invalid('missing lineage')
    if (!isNonEmptyString(record.iterationId)) invalid('missing iteration registration')
    if (!isNonEmptyString(record.worktreePath) || !path.isAbsolute(record.worktreePath)) invalid('invalid worktree path')
    if (!isNonEmptyString(record.branch) || !isNonEmptyString(record.baseBranch)) invalid('missing branches')
    if (!COMMIT_RE.test(record.candidateCommit)) invalid('invalid candidate commit')
    if (!isNonEmptyString(record.title) || !isNonEmptyString(record.body)) invalid('missing PR content')
    if (!PR_STATUS.has(record.status)) invalid('invalid status')
    if (record.status === 'pending-verification') {
      // A pending version may already hold the raw create receipt while it
      // waits for a matching read-back; only the verified snapshot is forbidden.
      if (record.verification !== null) invalid('pending record must not carry a verification')
      if (record.pr !== null && (!Number.isSafeInteger(record.pr.number) || record.pr.number <= 0 || !isNonEmptyString(record.pr.url))) invalid('invalid pending receipt')
    } else {
      if (!record.pr || !Number.isSafeInteger(record.pr.number) || record.pr.number <= 0 || !isNonEmptyString(record.pr.url)) invalid('missing PR receipt')
      validateVerification(record.verification, record.candidateCommit)
      if (record.verification.number !== record.pr.number) invalid('verification number must match the receipt')
    }
    // Creating a PR is never integration: both flags stay pinned false.
    if (record.integrated !== false) invalid('integrated must stay false')
    if (record.mergeAuthorized !== false) invalid('merge authority must never be granted by PR creation')
    if (!Number.isSafeInteger(record.attempts) || record.attempts < 0) invalid('invalid attempts')
    if (record.lastWritePhase !== null && record.lastWritePhase !== 'push' && record.lastWritePhase !== 'create' && record.lastWritePhase !== 'update') invalid('invalid last write phase')
    if (record.lastError !== null && (typeof record.lastError !== 'object' || !isNonEmptyString(record.lastError.code))) invalid('invalid lastError')
    if (!isNonEmptyString(record.createdAt)) invalid('missing createdAt')
    const key = `${record.executionId}\u0000${record.candidateCommit}`
    if (keys.has(key)) invalid('duplicate PR for one execution and candidate')
    keys.add(key)
  }
  return document
}

export function openExecutionPrStore(filePath) {
  const file = openReceiptFile(filePath, { version: 1, pullRequests: [] }, ExecutionPrStoreError)
  let document = validateDocument(file.document)

  function commit(next) {
    validateDocument(next)
    file.persist(next)
    document = next
  }

  function byId(next, id) {
    const record = next.pullRequests.find(item => item.id === id)
    if (!record) throw new ExecutionPrStoreError('PR_NOT_FOUND', `执行 PR 登记不存在：${id}`)
    return record
  }

  return {
    list() {
      return structuredClone(document.pullRequests)
    },
    findByExecutionCandidate(executionId, candidateCommit) {
      const record = document.pullRequests.find(item => item.executionId === executionId && item.candidateCommit === candidateCommit)
      return record ? structuredClone(record) : undefined
    },
    findBySharedDelivery(spaceId, repoKey, deliveryKey) {
      if (!isNonEmptyString(deliveryKey)) return undefined
      const matches = document.pullRequests.filter(item =>
        item.spaceId === spaceId
        && item.repoKey === repoKey
        && item.sharedDelivery?.key === deliveryKey)
      const created = matches.filter(item => item.status === 'created').at(-1)
      if (created) return structuredClone(created)
      const pendingWithPr = matches.filter(item => item.status === 'pending-verification' && item.pr !== null).at(-1)
      return pendingWithPr ? structuredClone(pendingWithPr) : undefined
    },
    /**
     * Record one pending-verification version before any remote write can land.
     * Chain refusals happen before this call, so an explicit refusal never
     * leaves a pending record behind.
     */
    register(input) {
      const existing = document.pullRequests.find(item => item.executionId === input.executionId && item.candidateCommit === input.candidateCommit)
      if (existing) return { record: structuredClone(existing), created: false }
      const now = new Date().toISOString()
      const record = {
        id: `execution-pr-${randomUUID()}`,
        status: 'pending-verification',
        pr: null,
        verification: null,
        lastError: null,
        attempts: 0,
        lastWritePhase: null,
        integrated: false,
        mergeAuthorized: false,
        createdAt: now,
        ...input,
      }
      const next = structuredClone(document)
      next.pullRequests.push(record)
      commit(next)
      return { record: structuredClone(record), created: true }
    },
    /** One controlled transition; identity, candidate and target stay immutable. */
    update(id, mutate) {
      const next = structuredClone(document)
      const target = byId(next, id)
      mutate(target)
      target.updatedAt = new Date().toISOString()
      commit(next)
      return structuredClone(target)
    },
    /** Drop a pending record when the create attempt failed before any remote write. */
    remove(id) {
      const next = structuredClone(document)
      const record = next.pullRequests.find(item => item.id === id)
      if (!record) throw new ExecutionPrStoreError('PR_NOT_FOUND', `执行 PR 登记不存在：${id}`)
      if (record.status !== 'pending-verification') throw new ExecutionPrStoreError('PR_NOT_PENDING', `登记 ${id} 已不是待核实状态，不能删除。`)
      next.pullRequests = next.pullRequests.filter(item => item.id !== id)
      commit(next)
    },
  }
}
