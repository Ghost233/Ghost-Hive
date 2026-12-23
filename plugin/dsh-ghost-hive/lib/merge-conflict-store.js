import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export class MergeConflictStoreError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'MergeConflictStoreError'
    this.code = code
  }
}

// T34 (#43): one integration-merge conflict record per refused merge attempt.
// Statuses: routed (ordinary, with the later issue's original executor session),
// awaiting-owner (design/contract surface needs the repository owner, or a
// cross-repo interface needs the associated bound-repo owners), pending-decision
// (product / beyond-authorization change: only the user clears it, nothing is
// modified), resolved (validated resolution commit recorded), closed (superseded).
const CONFLICT_STATUS = new Set(['routed', 'awaiting-owner', 'pending-decision', 'resolved', 'closed'])
const ROUTE_KIND = new Set(['ordinary', 'repo-owner', 'cross-repo', 'user-decision'])
const COMMIT_RE = /^[0-9a-f]{40,64}$/

function invalid(reason) {
  throw new Error(`dsh-ghost-hive: invalid merge conflict store (${reason})`)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function validateOwnerRef(value) {
  if (!value || !isNonEmptyString(value.id) || !isNonEmptyString(value.displayName)) invalid('invalid owner reference')
  if (value.sessionId !== null && value.sessionId !== undefined && typeof value.sessionId !== 'string') invalid('invalid owner sessionId')
}

function validateRoute(route) {
  if (!route || typeof route !== 'object') invalid('invalid route')
  if (!ROUTE_KIND.has(route.kind)) invalid('invalid route kind')
  if (!Array.isArray(route.targetSessionIds)) invalid('invalid route targets')
  for (const id of route.targetSessionIds) if (typeof id !== 'string' || id === '') invalid('invalid route target session')
  if (!Array.isArray(route.targetRepoKeys)) invalid('invalid route repos')
  for (const key of route.targetRepoKeys) if (typeof key !== 'string' || key === '') invalid('invalid route repo key')
  if (route.decidedBy !== null && typeof route.decidedBy !== 'string') invalid('invalid route decidedBy')
  if (!isNonEmptyString(route.reason)) invalid('invalid route reason')
}

function validateResolution(resolution) {
  if (resolution === null) return
  if (typeof resolution !== 'object') invalid('invalid resolution')
  if (!COMMIT_RE.test(resolution.commit ?? '')) invalid('invalid resolution commit')
  if (!isNonEmptyString(resolution.worktreePath) || !path.isAbsolute(resolution.worktreePath)) invalid('invalid resolution worktree')
  if (!isNonEmptyString(resolution.bySessionId)) invalid('invalid resolution actor')
  if (!isNonEmptyString(resolution.at)) invalid('invalid resolution time')
  if (typeof resolution.note !== 'string') invalid('invalid resolution note')
  if (!Array.isArray(resolution.preservedPrior)) invalid('invalid preserved-prior list')
  for (const entry of resolution.preservedPrior) {
    if (!entry || !isNonEmptyString(entry.mergeId) || !isNonEmptyString(entry.issueKey) || !COMMIT_RE.test(entry.commit ?? '')) invalid('invalid preserved-prior entry')
  }
  if (!resolution.trialMerge || typeof resolution.trialMerge !== 'object' || typeof resolution.trialMerge.ok !== 'boolean' || !isNonEmptyString(resolution.trialMerge.tip)) invalid('invalid resolution trial merge')
}

function validateConflict(record) {
  if (!record || !isNonEmptyString(record.id)) invalid('missing or invalid id')
  if (!isNonEmptyString(record.spaceId)) invalid('missing space id')
  if (!isNonEmptyString(record.issueKey) || !isNonEmptyString(record.repoKey)) invalid('missing issue identity')
  if (!isNonEmptyString(record.iterationId) || !isNonEmptyString(record.executionPrId) || !isNonEmptyString(record.executionId)) invalid('missing lineage')
  if (!COMMIT_RE.test(record.candidateCommit)) invalid('invalid candidate commit')
  if (!CONFLICT_STATUS.has(record.status)) invalid('invalid status')
  validateRoute(record.route)
  validateOwnerRef(record.ownership?.repoOwner)
  if (!Array.isArray(record.ownership?.associatedOwners)) invalid('invalid associated owners')
  record.ownership.associatedOwners.forEach(validateOwnerRef)
  if (!record.conflict || !Array.isArray(record.conflict.files) || record.conflict.files.length === 0) invalid('missing conflict files')
  for (const file of record.conflict.files) if (typeof file !== 'string' || file === '') invalid('invalid conflict file')
  if (record.conflict.source !== 'trial' && record.conflict.source !== 'receipt') invalid('invalid conflict source')
  if (!isNonEmptyString(record.conflict.at)) invalid('missing conflict time')
  if (!Array.isArray(record.conflict.overlap)) invalid('invalid overlap')
  for (const entry of record.conflict.overlap) {
    if (!entry || !isNonEmptyString(entry.mergeId) || !isNonEmptyString(entry.issueKey) || !Array.isArray(entry.files)) invalid('invalid overlap entry')
  }
  if (!record.receipts || !record.receipts.pr || !Number.isSafeInteger(record.receipts.pr.number) || record.receipts.pr.number <= 0 || !isNonEmptyString(record.receipts.pr.url)) invalid('missing PR receipt')
  if (record.receipts.attempt !== null && (typeof record.receipts.attempt !== 'object' || !isNonEmptyString(record.receipts.attempt.code))) invalid('invalid attempt receipt')
  validateResolution(record.resolution)
  if (record.archived !== undefined && record.archived !== null) {
    if (record.status !== 'closed') invalid('archived marker on non-closed record')
    if (!record.archived || !COMMIT_RE.test(record.archived.mergeCommit ?? '') || !isNonEmptyString(record.archived.at)) invalid('invalid archive marker')
  }
  if (!Array.isArray(record.decisions)) invalid('invalid decisions')
  for (const decision of record.decisions) {
    if (!decision || !isNonEmptyString(decision.at) || !isNonEmptyString(decision.by) || !isNonEmptyString(decision.action)) invalid('invalid decision entry')
  }
  if (!isNonEmptyString(record.createdAt)) invalid('missing createdAt')
}

function validateDocument(document) {
  if (!document || document.version !== 1 || !Array.isArray(document.conflicts)) invalid('unsupported format')
  const ids = new Set()
  for (const record of document.conflicts) {
    validateConflict(record)
    if (ids.has(record.id)) invalid('duplicate id')
    ids.add(record.id)
  }
  return document
}

export function openMergeConflictStore(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  let document
  if (fs.existsSync(filePath)) {
    document = validateDocument(JSON.parse(fs.readFileSync(filePath, 'utf8')))
  } else {
    document = { version: 1, conflicts: [] }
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
    const record = next.conflicts.find(item => item.id === id)
    if (!record) throw new MergeConflictStoreError('CONFLICT_NOT_FOUND', `合入冲突登记不存在：${id}`)
    return record
  }

  return {
    list() { return structuredClone(document.conflicts) },
    listBySpace(spaceId) { return structuredClone(document.conflicts.filter(item => item.spaceId === spaceId)) },
    /** The open conflict of one refused merge attempt; resolved/closed stay as history. */
    findOpenByPrCandidate(executionPrId, candidateCommit) {
      const record = document.conflicts.find(item => item.executionPrId === executionPrId && item.candidateCommit === candidateCommit
        && item.status !== 'resolved' && item.status !== 'closed')
      return record ? structuredClone(record) : undefined
    },
    /** Any still-open conflict of one execution PR (another candidate may carry one). */
    findOpenByExecutionPr(executionPrId) {
      const record = document.conflicts.find(item => item.executionPrId === executionPrId && item.status !== 'resolved' && item.status !== 'closed')
      return record ? structuredClone(record) : undefined
    },
    /** Any still-open conflict of the whole execution chain: a resolved candidate is normally
     *  re-delivered as a NEW execution PR, and the conflict must keep blocking that chain until
     *  its recorded resolution and a same-SHA passing review re-queue it. */
    findOpenByExecution(executionId) {
      const record = document.conflicts.find(item => item.executionId === executionId && item.status !== 'resolved' && item.status !== 'closed')
      return record ? structuredClone(record) : undefined
    },
    /** Controlled persistent read of the LATEST conflict record of one execution chain,
     *  regardless of status: 'resolved but not yet merged' still gates re-entry, only 'closed'
     *  (archived after the resolved candidate really landed) releases the chain. */
    findLatestByExecution(executionId) {
      const matches = document.conflicts.filter(item => item.executionId === executionId)
      return matches.length === 0 ? undefined : structuredClone(matches.at(-1))
    },
    findById(id) {
      const record = document.conflicts.find(item => item.id === id)
      return record ? structuredClone(record) : undefined
    },
    register(input) {
      const existing = document.conflicts.find(item => item.executionPrId === input.executionPrId && item.candidateCommit === input.candidateCommit
        && item.status !== 'resolved' && item.status !== 'closed')
      if (existing) return { record: structuredClone(existing), created: false }
      const now = new Date().toISOString()
      const record = {
        id: `merge-conflict-${randomUUID()}`,
        status: 'routed',
        resolution: null,
        decisions: [],
        createdAt: now,
        updatedAt: now,
        ...input,
      }
      validateConflict(record)
      const next = structuredClone(document)
      next.conflicts.push(record)
      commit(next)
      return { record: structuredClone(record), created: true }
    },
    /** One controlled mutation; identity fields stay immutable. */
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

export default openMergeConflictStore
