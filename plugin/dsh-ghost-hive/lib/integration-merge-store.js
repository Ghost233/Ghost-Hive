import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export class IntegrationMergeStoreError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'IntegrationMergeStoreError'
    this.code = code
  }
}

const MERGE_STATUS = new Set(['pending-verification', 'merged'])
const COMMIT_RE = /^[0-9a-f]{40,64}$/

function invalid(reason) {
  throw new Error(`dsh-ghost-hive: invalid integration merge store (${reason})`)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function validateCheckRuns(checks) {
  if (!checks || typeof checks !== 'object') invalid('invalid checks')
  if (!Array.isArray(checks.rerun) || !Array.isArray(checks.reused)) invalid('invalid check lists')
  for (const entry of checks.rerun) {
    if (!entry || !isNonEmptyString(entry.command)) invalid('invalid rerun entry')
    if (typeof entry.exitCode !== 'number' || !isNonEmptyString(entry.ranAt)) invalid('invalid rerun evidence')
  }
  for (const entry of checks.reused) {
    if (!entry || !isNonEmptyString(entry.command)) invalid('invalid reused entry')
  }
}

function validateMerge(merge) {
  if (!merge || typeof merge !== 'object') invalid('invalid merge')
  if (!COMMIT_RE.test(merge.commit ?? '')) invalid('invalid merge commit')
  if (!COMMIT_RE.test(merge.baseTipBefore ?? '')) invalid('invalid base tip before')
  if (!COMMIT_RE.test(merge.baseTipAfter ?? '')) invalid('invalid base tip after')
  if (merge.baseTipAfter !== merge.commit) invalid('base tip after must equal the verified merge commit')
  if (!isNonEmptyString(merge.mergedAt) || !isNonEmptyString(merge.readBackAt)) invalid('invalid merge timestamps')
}

function validateDocument(document) {
  if (!document || document.version !== 1 || !Array.isArray(document.merges)) invalid('unsupported format')
  const ids = new Set()
  const keys = new Set()
  for (const record of document.merges) {
    if (!record || !isNonEmptyString(record.id) || ids.has(record.id)) invalid('missing or duplicate id')
    if (!isNonEmptyString(record.spaceId)) invalid('missing space id')
    if (!isNonEmptyString(record.issueKey) || !isNonEmptyString(record.repoKey)) invalid('missing issue identity')
    if (!isNonEmptyString(record.executionId) || !isNonEmptyString(record.reviewId)) invalid('missing lineage')
    if (!isNonEmptyString(record.iterationId) || !isNonEmptyString(record.executionPrId)) invalid('missing iteration or PR registration')
    if (!isNonEmptyString(record.worktreePath) || !path.isAbsolute(record.worktreePath)) invalid('invalid worktree path')
    if (!isNonEmptyString(record.branch) || !isNonEmptyString(record.baseBranch)) invalid('missing branches')
    if (!COMMIT_RE.test(record.candidateCommit)) invalid('invalid candidate commit')
    if (!record.pr || !Number.isSafeInteger(record.pr.number) || record.pr.number <= 0 || !isNonEmptyString(record.pr.url)) invalid('missing PR receipt')
    if (!MERGE_STATUS.has(record.status)) invalid('invalid status')
    if (record.status === 'pending-verification') {
      // A pending merge may hold the raw merge receipt while it waits for the
      // verified read-back; only the verified merge snapshot is forbidden.
      if (record.merge !== null) invalid('pending record must not carry a merge snapshot')
      if (record.checks !== null) invalid('pending record must not carry check evidence')
      if (record.prMerge !== null && (!COMMIT_RE.test(record.prMerge.sha ?? '') || typeof record.prMerge.merged !== 'boolean')) invalid('invalid pending merge receipt')
    } else {
      validateMerge(record.merge)
      validateCheckRuns(record.checks)
    }
    if (!Number.isSafeInteger(record.attempts) || record.attempts < 0) invalid('invalid attempts')
    if (record.lastWritePhase !== null && record.lastWritePhase !== 'merge') invalid('invalid last write phase')
    if (record.lastError !== null && (typeof record.lastError !== 'object' || !isNonEmptyString(record.lastError.code))) invalid('invalid lastError')
    if (!isNonEmptyString(record.createdAt)) invalid('missing createdAt')
    const key = `${record.executionPrId}\u0000${record.candidateCommit}`
    if (keys.has(key)) invalid('duplicate merge for one PR record and candidate')
    keys.add(key)
  }
  return document
}

export function openIntegrationMergeStore(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  let document
  if (fs.existsSync(filePath)) {
    document = validateDocument(JSON.parse(fs.readFileSync(filePath, 'utf8')))
  } else {
    document = { version: 1, merges: [] }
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
    const record = next.merges.find(item => item.id === id)
    if (!record) throw new IntegrationMergeStoreError('MERGE_NOT_FOUND', `受保护合并登记不存在：${id}`)
    return record
  }

  return {
    list() {
      return structuredClone(document.merges)
    },
    listByIteration(iterationId) {
      return structuredClone(document.merges.filter(item => item.iterationId === iterationId))
    },
    findByPrCandidate(executionPrId, candidateCommit) {
      const record = document.merges.find(item => item.executionPrId === executionPrId && item.candidateCommit === candidateCommit)
      return record ? structuredClone(record) : undefined
    },
    /** The latest settled merge of one iteration, in merge order; null when nothing merged yet. */
    lastMergedByIteration(iterationId) {
    const merged = document.merges.filter(item => item.iterationId === iterationId && item.status === 'merged')
    if (merged.length === 0) return null
    const latest = merged.reduce((a, b) => (a.merge.mergedAt >= b.merge.mergedAt ? a : b))
    return structuredClone(latest)
  },
    /** Record one pending-verification merge before any remote write can land. */
    register(input) {
      const existing = document.merges.find(item => item.executionPrId === input.executionPrId && item.candidateCommit === input.candidateCommit)
      if (existing) return { record: structuredClone(existing), created: false }
      const now = new Date().toISOString()
      const record = {
        id: `integration-merge-${randomUUID()}`,
        status: 'pending-verification',
        merge: null,
        checks: null,
        prMerge: null,
        lastError: null,
        attempts: 0,
        lastWritePhase: null,
        createdAt: now,
        ...input,
      }
      const next = structuredClone(document)
      next.merges.push(record)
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
    /** Drop a pending record when the merge attempt failed before any remote write. */
    remove(id) {
      const next = structuredClone(document)
      const record = next.merges.find(item => item.id === id)
      if (!record) throw new IntegrationMergeStoreError('MERGE_NOT_FOUND', `受保护合并登记不存在：${id}`)
      if (record.status !== 'pending-verification') throw new IntegrationMergeStoreError('MERGE_NOT_PENDING', `登记 ${id} 已不是待核实状态，不能删除。`)
      next.merges = next.merges.filter(item => item.id !== id)
      commit(next)
    },
  }
}
