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

const RECORD_STATUS = new Set(['preparing', 'ready', 'failed'])
const INITIALIZATION_STATUS = new Set(['pending', 'running', 'done', 'failed', 'skipped'])
const COMMIT_RE = /^[0-9a-f]{40,64}$/

function invalid(reason) {
  throw new Error(`dsh-ghost-hive: invalid worktree store (${reason})`)
}

function validateDocument(document) {
  if (!document || document.version !== 1 || !Array.isArray(document.worktrees)) invalid('unsupported format')
  const ids = new Set()
  const issueKeys = new Set()
  const paths = new Set()
  const branches = new Set()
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
    const issueKey = `${record.repoKey}#${record.number}`
    if (issueKeys.has(issueKey)) invalid('duplicate issue registration')
    if (paths.has(record.path)) invalid('duplicate worktree path')
    if (branches.has(`${record.repoIdentity}\u0000${record.branch}`)) invalid('duplicate worktree branch in one repository')
    ids.add(record.id)
    issueKeys.add(issueKey)
    paths.add(record.path)
    branches.add(`${record.repoIdentity}\u0000${record.branch}`)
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
    getByIssue(repoKey, number) {
      const record = document.worktrees.find(item => item.repoKey === repoKey && item.number === number)
      return record ? structuredClone(record) : undefined
    },
    getById(id) {
      const record = document.worktrees.find(item => item.id === id)
      return record ? structuredClone(record) : undefined
    },
    /**
     * Register a prepared-worktree identity before any Git mutation. An already
     * registered issue is returned unchanged: retries never overwrite the
     * recorded path, branch, base commit or initialization history.
     */
    register(input) {
      const existing = document.worktrees.find(item => item.repoKey === input.repoKey && item.number === input.number)
      if (existing) return { record: structuredClone(existing), created: false }
      if (document.worktrees.some(item => item.path === input.path)) {
        throw new WorktreeStoreError('WORKTREE_PATH_REGISTERED', `工作树路径已被其他工单登记：${input.path}`)
      }
      if (document.worktrees.some(item => item.repoIdentity === input.repoIdentity && item.branch === input.branch)) {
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
     * Explicit human-confirmed clear (/hive-clear-data): clears only the Hive
     * registration table, never the actual worktree directories on disk.
     */
    clearAll() {
      commit({ version: 1, worktrees: [] })
    },
  }
}
