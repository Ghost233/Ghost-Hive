import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export class IterationStoreError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'IterationStoreError'
    this.code = code
  }
}

const ITERATION_STATUS = new Set(['preparing', 'active', 'failed'])
const COMMIT_RE = /^[0-9a-f]{40,64}$/

function invalid(reason) {
  throw new Error(`dsh-ghost-hive: invalid iteration store (${reason})`)
}

function validateDocument(document) {
  if (!document || document.version !== 1 || !Array.isArray(document.iterations)) invalid('unsupported format')
  const ids = new Set()
  const iterationKeys = new Set()
  const branches = new Set()
  for (const record of document.iterations) {
    if (!record || typeof record.id !== 'string' || !record.id || ids.has(record.id)) invalid('missing or duplicate id')
    if (typeof record.spaceId !== 'string' || !record.spaceId) invalid('missing space id')
    if (typeof record.mainKey !== 'string' || !record.mainKey) invalid('missing main issue key')
    if (!Number.isSafeInteger(record.mainNumber) || record.mainNumber <= 0) invalid('invalid main issue number')
    if (typeof record.repoKey !== 'string' || !record.repoKey) invalid('missing repo key')
    if (typeof record.repoIdentity !== 'string' || !path.isAbsolute(record.repoIdentity)) invalid('repo identity must be an absolute path')
    if (typeof record.path !== 'string' || !path.isAbsolute(record.path)) invalid('repository path must be absolute')
    if (typeof record.branch !== 'string' || !record.branch.trim()) invalid('missing integration branch')
    if (typeof record.baseRef !== 'string' || !record.baseRef) invalid('missing base ref')
    if (typeof record.baseCommit !== 'string' || !COMMIT_RE.test(record.baseCommit)) invalid('invalid base commit')
    if (typeof record.integrationCommit !== 'string' || !COMMIT_RE.test(record.integrationCommit)) invalid('invalid integration commit')
    if (!ITERATION_STATUS.has(record.status)) invalid('invalid iteration status')
    const key = `${record.spaceId}\u0000${record.mainKey}\u0000${record.mainNumber}\u0000${record.repoIdentity}`
    if (iterationKeys.has(key)) invalid('duplicate iteration registration')
    if (branches.has(`${record.repoIdentity}\u0000${record.branch}`)) invalid('duplicate integration branch in one repository')
    ids.add(record.id)
    iterationKeys.add(key)
    branches.add(`${record.repoIdentity}\u0000${record.branch}`)
  }
  return document
}

export function openIterationStore(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  let document
  if (fs.existsSync(filePath)) {
    document = validateDocument(JSON.parse(fs.readFileSync(filePath, 'utf8')))
  } else {
    document = { version: 1, iterations: [] }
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
      return structuredClone(document.iterations)
    },
    find({ spaceId, mainKey, mainNumber, repoIdentity }) {
      const record = document.iterations.find(item => item.spaceId === spaceId && item.mainKey === mainKey
        && item.mainNumber === mainNumber && item.repoIdentity === repoIdentity)
      return record ? structuredClone(record) : undefined
    },
    getById(id) {
      const record = document.iterations.find(item => item.id === id)
      return record ? structuredClone(record) : undefined
    },
    /** Register one iteration identity before any Git mutation; an existing registration is returned unchanged. */
    register(input) {
      const existing = document.iterations.find(item => item.spaceId === input.spaceId && item.mainKey === input.mainKey
        && item.mainNumber === input.mainNumber && item.repoIdentity === input.repoIdentity)
      if (existing) return { record: structuredClone(existing), created: false }
      if (document.iterations.some(item => item.repoIdentity === input.repoIdentity && item.branch === input.branch)) {
        throw new IterationStoreError('ITERATION_BRANCH_REGISTERED', `集成分支已被其他迭代登记：${input.branch}`)
      }
      const now = new Date().toISOString()
      const record = {
        id: `iteration-${randomUUID()}`,
        status: 'preparing',
        lastError: null,
        lastSync: null,
        createdAt: now,
        updatedAt: now,
        ...input,
      }
      const next = structuredClone(document)
      next.iterations.push(record)
      commit(next)
      return { record: structuredClone(record), created: true }
    },
    update(id, mutate) {
      const index = document.iterations.findIndex(item => item.id === id)
      if (index < 0) throw new IterationStoreError('ITERATION_NOT_FOUND', `迭代登记不存在：${id}`)
      const next = structuredClone(document)
      mutate(next.iterations[index])
      next.iterations[index].updatedAt = new Date().toISOString()
      commit(next)
      return structuredClone(next.iterations[index])
    },
  }
}
