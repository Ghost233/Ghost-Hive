import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export class WorktreeStoreError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'WorktreeStoreError'
    this.code = code
  }
}

const RECORD_STATUS = new Set(['preparing', 'ready', 'failed', 'reclaimed'])
const INITIALIZATION_STATUS = new Set(['pending', 'running', 'done', 'failed', 'skipped'])
const COMMIT_RE = /^[0-9a-f]{40,64}$/

function invalid(reason) {
  throw new Error(`dsh-ghost-hive: invalid worktree store (${reason})`)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function issueKeyOf(record) {
  return `${record.repoKey}#${record.number}`
}

function primaryRecordOf(records, record) {
  if (!record.sharedDelivery) return record
  return records.find(item => item.spaceId === record.spaceId && issueKeyOf(item) === record.sharedDelivery.primaryIssueKey) ?? null
}

function validateSharedDelivery(shared) {
  if (!shared || typeof shared !== 'object' || Array.isArray(shared)) invalid('invalid shared delivery')
  if (!isNonEmptyString(shared.key)) invalid('missing shared delivery key')
  if (!isNonEmptyString(shared.primaryIssueKey) || !/^[^#]+#\d+$/.test(shared.primaryIssueKey)) invalid('invalid shared delivery primary issue')
  if (typeof shared.baseCommit !== 'string' || !COMMIT_RE.test(shared.baseCommit)) invalid('invalid shared delivery base commit')
  if (shared.mode !== 'serial') invalid('shared delivery mode must be serial')
}

function validateWriter(writer) {
  if (!writer || typeof writer !== 'object' || Array.isArray(writer)) invalid('invalid writer lock')
  if (!isNonEmptyString(writer.issueKey)) invalid('missing writer issue key')
  if (writer.slotId !== null && writer.slotId !== undefined && !isNonEmptyString(writer.slotId)) invalid('invalid writer slot id')
  if (!isNonEmptyString(writer.acquiredAt)) invalid('missing writer acquiredAt')
  if (writer.baseCommit !== null && writer.baseCommit !== undefined && !COMMIT_RE.test(writer.baseCommit)) invalid('invalid writer base commit')
}

function validateReclaimed(reclaimed) {
  if (!reclaimed || typeof reclaimed !== 'object' || Array.isArray(reclaimed)) invalid('invalid reclaimed metadata')
  if (!isNonEmptyString(reclaimed.at)) invalid('missing reclaimed timestamp')
  if (!isNonEmptyString(reclaimed.reason)) invalid('missing reclaimed reason')
  if (reclaimed.roundId !== null && reclaimed.roundId !== undefined && !isNonEmptyString(reclaimed.roundId)) invalid('invalid reclaimed round id')
  if (reclaimed.targetRef !== null && reclaimed.targetRef !== undefined && !isNonEmptyString(reclaimed.targetRef)) invalid('invalid reclaimed target ref')
  if (reclaimed.targetCommit !== null && reclaimed.targetCommit !== undefined && !COMMIT_RE.test(reclaimed.targetCommit)) invalid('invalid reclaimed target commit')
  if (typeof reclaimed.branchDeleted !== 'boolean') invalid('invalid reclaimed branchDeleted flag')
}

function canonicalPath(dir) {
  try { return fs.realpathSync(dir) } catch { return path.resolve(dir) }
}

function sharesScene(a, b) {
  if (!a || !b || a.id === b.id) return false
  if (a.spaceId === b.spaceId && a.sharedDelivery?.key && b.sharedDelivery?.key && a.sharedDelivery.key === b.sharedDelivery.key) return true
  if (canonicalPath(a.repoIdentity) === canonicalPath(b.repoIdentity) && a.branch === b.branch) return true
  return canonicalPath(a.path) === canonicalPath(b.path)
}

function sameSharedGroup(a, b) {
  if (!a?.sharedDelivery || !b?.sharedDelivery) return false
  return a.spaceId === b.spaceId
    && a.repoIdentity === b.repoIdentity
    && a.repoKey === b.repoKey
    && a.path === b.path
    && a.branch === b.branch
    && a.baseRef === b.baseRef
    && a.baseCommit === b.baseCommit
    && a.sharedDelivery.key === b.sharedDelivery.key
    && a.sharedDelivery.primaryIssueKey === b.sharedDelivery.primaryIssueKey
    && a.sharedDelivery.baseCommit === b.sharedDelivery.baseCommit
    && a.sharedDelivery.mode === 'serial'
    && b.sharedDelivery.mode === 'serial'
}

function validateDocument(document) {
  if (!document || document.version !== 1 || !Array.isArray(document.worktrees)) invalid('unsupported format')
  const ids = new Set()
  const issueKeys = new Set()
  const paths = new Map()
  const branches = new Map()
  for (const record of document.worktrees) {
    if (!record || typeof record.id !== 'string' || !record.id || ids.has(record.id)) invalid('missing or duplicate id')
    if (typeof record.spaceId !== 'string' || !record.spaceId) invalid('missing space id')
    if (typeof record.repoKey !== 'string' || !record.repoKey) invalid('missing repo key')
    if (!Number.isSafeInteger(record.number) || record.number <= 0) invalid('invalid issue number')
    if (typeof record.path !== 'string' || !path.isAbsolute(record.path)) invalid('worktree path must be absolute')
    if (typeof record.repoIdentity !== 'string' || !path.isAbsolute(record.repoIdentity)) invalid('repo identity must be an absolute path')
    if (typeof record.branch !== 'string' || !record.branch.trim()) invalid('missing branch')
    if (typeof record.baseRef !== 'string' || !record.baseRef) invalid('missing base ref')
    if (typeof record.baseCommit !== 'string' || !COMMIT_RE.test(record.baseCommit)) invalid('invalid base commit')
    if (!RECORD_STATUS.has(record.status)) invalid('invalid record status')
    if (!record.initialization || !INITIALIZATION_STATUS.has(record.initialization.status)) invalid('invalid initialization status')
    if (record.sharedDelivery !== undefined && record.sharedDelivery !== null) {
      validateSharedDelivery(record.sharedDelivery)
      if (record.baseCommit !== record.sharedDelivery.baseCommit) invalid('shared delivery base commit mismatch')
    }
    if (record.issueBaseCommit !== undefined && record.issueBaseCommit !== null && !COMMIT_RE.test(record.issueBaseCommit)) {
      invalid('invalid issue base commit')
    }
    if (record.writer !== undefined && record.writer !== null) {
      validateWriter(record.writer)
      if (record.sharedDelivery && record.sharedDelivery.primaryIssueKey !== issueKeyOf(record)) {
        invalid('writer lock must be stored on the primary shared record')
      }
    }
    if (record.reclaimed !== undefined && record.reclaimed !== null) {
      validateReclaimed(record.reclaimed)
    }
    if (record.status === 'reclaimed') {
      if (!record.reclaimed) invalid('reclaimed status missing metadata')
      if (record.writer !== undefined && record.writer !== null) invalid('reclaimed record cannot hold writer lock')
    }
    const issueKey = issueKeyOf(record)
    if (issueKeys.has(issueKey)) invalid('duplicate issue registration')
    const branchKey = `${record.repoIdentity}\u0000${record.branch}`
    const existingByPath = paths.get(record.path)
    if (existingByPath && !sameSharedGroup(existingByPath, record)) invalid('duplicate worktree path')
    const existingByBranch = branches.get(branchKey)
    if (existingByBranch && !sameSharedGroup(existingByBranch, record)) invalid('duplicate worktree branch in one repository')
    ids.add(record.id)
    issueKeys.add(issueKey)
    if (!existingByPath) paths.set(record.path, record)
    if (!existingByBranch) branches.set(branchKey, record)
  }
  return document
}

export function openWorktreeStore(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  let document
  if (fs.existsSync(filePath)) {
    document = validateDocument(JSON.parse(fs.readFileSync(filePath, 'utf8')))
  } else {
    document = { version: 1, worktrees: [] }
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

  return {
    list() {
      return structuredClone(document.worktrees)
    },
    listByDelivery(spaceId, key) {
      return structuredClone(document.worktrees.filter(item => item.spaceId === spaceId && item.sharedDelivery?.key === key))
    },
    listByPath(worktreePath) {
      return structuredClone(document.worktrees.filter(item => item.path === worktreePath))
    },
    getByIssue(repoKey, number) {
      const record = document.worktrees.find(item => item.repoKey === repoKey && item.number === number)
      return record ? structuredClone(record) : undefined
    },
    getById(id) {
      const record = document.worktrees.find(item => item.id === id)
      return record ? structuredClone(record) : undefined
    },
    getWriter(id) {
      const record = document.worktrees.find(item => item.id === id)
      if (!record) return null
      const primary = primaryRecordOf(document.worktrees, record)
      return primary?.writer ? structuredClone(primary.writer) : null
    },
    acquireWriter(id, { issueKey, slotId = null, baseCommit = null }) {
      if (!isNonEmptyString(issueKey)) throw new WorktreeStoreError('WRITER_ISSUE_REQUIRED', '缺少写入工单标识。')
      const next = structuredClone(document)
      const record = next.worktrees.find(item => item.id === id)
      if (!record) throw new WorktreeStoreError('WORKTREE_NOT_FOUND', `工作树登记不存在：${id}`)
      const primary = primaryRecordOf(next.worktrees, record)
      if (!primary) throw new WorktreeStoreError('WORKTREE_PRIMARY_MISSING', `共享工作树主登记不存在：${record.sharedDelivery?.primaryIssueKey}`)
      if (record.status === 'reclaimed' || primary.status === 'reclaimed') {
        throw new WorktreeStoreError('WORKTREE_RECLAIMED', `工作树登记已安全回收，拒绝重新获取写入锁：${id}`)
      }
      if (primary.writer && primary.writer.issueKey !== issueKey) {
        throw new WorktreeStoreError('SHARED_WORKTREE_WRITER_CONFLICT', `共享工作树当前由 ${primary.writer.issueKey} 持有写入锁，拒绝 ${issueKey} 并发写入。`)
      }
      const now = new Date().toISOString()
      primary.writer = {
        issueKey,
        slotId: slotId ?? primary.writer?.slotId ?? null,
        acquiredAt: primary.writer?.issueKey === issueKey ? primary.writer.acquiredAt : now,
        baseCommit: baseCommit ?? primary.writer?.baseCommit ?? null,
      }
      primary.updatedAt = now
      commit(next)
      return structuredClone(primary.writer)
    },
    releaseWriter(id, { issueKey, reason = 'released' }) {
      const next = structuredClone(document)
      const record = next.worktrees.find(item => item.id === id)
      if (!record) throw new WorktreeStoreError('WORKTREE_NOT_FOUND', `工作树登记不存在：${id}`)
      const primary = primaryRecordOf(next.worktrees, record)
      if (!primary || !primary.writer) return { released: false, reason: 'not-held' }
      if (primary.writer.issueKey !== issueKey) {
        return { released: false, reason: 'not-writer', holder: primary.writer.issueKey }
      }
      const now = new Date().toISOString()
      primary.writer = null
      primary.lastWriterRelease = { issueKey, reason: String(reason ?? 'released'), at: now }
      primary.updatedAt = now
      commit(next)
      return { released: true, at: now }
    },
    /**
     * Register a prepared-worktree identity before any Git mutation. An already
     * registered issue is returned unchanged: retries never overwrite the
     * recorded path, branch, base commit or initialization history.
     */
    register(input) {
      const existing = document.worktrees.find(item => item.repoKey === input.repoKey && item.number === input.number)
      if (existing) return { record: structuredClone(existing), created: false }
      const pathOwner = document.worktrees.find(item => item.path === input.path)
      if (pathOwner && !sameSharedGroup(pathOwner, input)) {
        throw new WorktreeStoreError('WORKTREE_PATH_REGISTERED', `工作树路径已被其他工单登记：${input.path}`)
      }
      const branchOwner = document.worktrees.find(item => item.repoIdentity === input.repoIdentity && item.branch === input.branch)
      if (branchOwner && !sameSharedGroup(branchOwner, input)) {
        throw new WorktreeStoreError('WORKTREE_BRANCH_REGISTERED', `工单分支在该仓库已被其他工单登记：${input.branch}`)
      }
      const now = new Date().toISOString()
      const record = {
        id: `worktree-${randomUUID()}`,
        status: 'preparing',
        creation: { completed: false },
        initialization: { status: 'pending', attempts: 0, hook: null, lastExitCode: null, lastOutput: null },
        lastError: null,
        createdAt: now,
        updatedAt: now,
        ...input,
      }
      const next = structuredClone(document)
      next.worktrees.push(record)
      commit(next)
      return { record: structuredClone(record), created: true }
    },
    /** Apply one controlled transition to an existing registration. Identity fields are preserved by callers. */
    update(id, mutate) {
      const index = document.worktrees.findIndex(item => item.id === id)
      if (index < 0) throw new WorktreeStoreError('WORKTREE_NOT_FOUND', `工作树登记不存在：${id}`)
      const next = structuredClone(document)
      mutate(next.worktrees[index])
      next.worktrees[index].updatedAt = new Date().toISOString()
      commit(next)
      return structuredClone(next.worktrees[index])
    },

    /**
     * Atomically mark a reclaimed worktree and every co-registered user of its
     * shared scene as released while keeping the audit records intact. Refuses
     * if any active peer is omitted or any member still holds the writer lock.
     */
    releaseReclaimed(ids, { roundId = null, reason = 'reclaimed', targetRef = null, targetCommit = null, branchDeleted = false } = {}) {
      if (!Array.isArray(ids) || ids.length === 0) {
        throw new WorktreeStoreError('RELEASE_IDS_REQUIRED', '释放已回收工作树登记至少需要一个登记 ID。')
      }
      const uniqueIds = [...new Set(ids)]
      if (uniqueIds.some(id => !isNonEmptyString(id))) {
        throw new WorktreeStoreError('RELEASE_IDS_INVALID', '释放登记 ID 必须为非空字符串。')
      }
      const idSet = new Set(uniqueIds)
      const next = structuredClone(document)
      const targets = uniqueIds.map(id => {
        const record = next.worktrees.find(item => item.id === id)
        if (!record) throw new WorktreeStoreError('WORKTREE_NOT_FOUND', `工作树登记不存在：${id}`)
        return record
      })
      if (targets.every(item => item.status === 'reclaimed')) {
        return { released: false, reason: 'already-reclaimed', ids: [] }
      }
      for (const target of targets) {
        const remaining = next.worktrees.filter(other => other.status !== 'reclaimed' && !idSet.has(other.id) && sharesScene(target, other))
        if (remaining.length > 0) {
          throw new WorktreeStoreError('SHARED_WORKTREE_USERS_REMAIN', `共享工作树仍有未纳入释放的关联登记：${remaining.map(issueKeyOf).join(', ')}`)
        }
        if (target.writer) {
          throw new WorktreeStoreError('SHARED_WORKTREE_WRITER_HELD', `共享工作树仍由 ${target.writer.issueKey} 持有写入锁，拒绝释放登记。`)
        }
      }
      const now = new Date().toISOString()
      const meta = {
        at: now,
        roundId: isNonEmptyString(roundId) ? roundId : null,
        reason: String(reason ?? 'reclaimed'),
        targetRef: isNonEmptyString(targetRef) ? targetRef : null,
        targetCommit: isNonEmptyString(targetCommit) ? targetCommit : null,
        branchDeleted: Boolean(branchDeleted),
      }
      for (const target of targets) {
        target.status = 'reclaimed'
        target.writer = null
        target.reclaimed = { ...meta }
        target.updatedAt = now
      }
      commit(next)
      return { released: true, at: now, ids: uniqueIds }
    },

    /**
     * Explicit human-confirmed clear (/hive-clear-data): clears only the Hive
     * registration table, never the actual worktree directories on disk.
     */
    clearAll() {
      commit({ version: 1, worktrees: [] })
    },
  }
}
