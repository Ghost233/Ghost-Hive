import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export class CleanupStoreError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'CleanupStoreError'
    this.code = code
  }
}

const ROUND_STATUS = new Set(['planned', 'completed', 'partial', 'preserved'])
const RESOURCE_KIND = new Set(['worktree', 'execution-branch', 'iteration-branch'])
const RESOURCE_ACTION = new Set(['reclaim', 'preserve', 'untouched', 'absent'])
const RESOURCE_OUTCOME = new Set(['pending', 'reclaimed', 'preserved', 'failed', 'absent'])

function invalid(reason) {
  throw new Error('dsh-ghost-hive: invalid cleanup store (' + reason + ')')
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function validateResource(resource, index) {
  if (!resource || typeof resource !== 'object') invalid('resource ' + index + ' missing')
  if (!isNonEmptyString(resource.id)) invalid('resource ' + index + ' id')
  if (!RESOURCE_KIND.has(resource.kind)) invalid('resource ' + index + ' kind')
  if (!RESOURCE_ACTION.has(resource.action)) invalid('resource ' + index + ' action')
  if (!Array.isArray(resource.reasons)) invalid('resource ' + index + ' reasons')
  if (resource.outcome && !RESOURCE_OUTCOME.has(resource.outcome.state)) invalid('resource ' + index + ' outcome')
}

function validateRound(round, seenIds) {
  if (!round || !isNonEmptyString(round.id) || seenIds.has(round.id)) invalid('missing or duplicate round id')
  if (!isNonEmptyString(round.spaceId)) invalid('round space id')
  if (!isNonEmptyString(round.mainKey)) invalid('round main key')
  if (!Number.isSafeInteger(round.mainNumber) || round.mainNumber <= 0) invalid('round main number')
  if (!ROUND_STATUS.has(round.status)) invalid('round status')
  if (!isNonEmptyString(round.createdAt) || !isNonEmptyString(round.updatedAt)) invalid('round timestamps')
  if (!Array.isArray(round.resources)) invalid('round resources')
  round.resources.forEach(validateResource)
  seenIds.add(round.id)
}

function validateDocument(document) {
  if (!document || document.version !== 1 || !Array.isArray(document.rounds)) invalid('unsupported format')
  const seenIds = new Set()
  for (const round of document.rounds) validateRound(round, seenIds)
  return document
}

export function openCleanupStore(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  let document
  if (fs.existsSync(filePath)) {
    document = validateDocument(JSON.parse(fs.readFileSync(filePath, 'utf8')))
  } else {
    document = { version: 1, rounds: [] }
    persist(document)
  }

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

  return {
    list() {
      return structuredClone(document.rounds)
    },
    getById(id) {
      const round = document.rounds.find(item => item.id === id)
      return round ? structuredClone(round) : undefined
    },
    latestByMain({ spaceId, mainKey, mainNumber }) {
      return structuredClone(document.rounds.filter(item => item.spaceId === spaceId && item.mainKey === mainKey
        && item.mainNumber === mainNumber).at(-1) ?? null)
    },
    /** Register one cleanup round before any destructive action so an interrupted run stays auditable. */
    register(input) {
      const now = new Date().toISOString()
      const round = {
        id: 'cleanup-' + randomUUID(),
        status: 'planned',
        createdAt: now,
        updatedAt: now,
        ...input,
      }
      const next = structuredClone(document)
      next.rounds.push(round)
      commit(next)
      return structuredClone(round)
    },
    /** Apply one controlled transition; identity and resource ids are preserved by callers. */
    update(id, mutate) {
      const index = document.rounds.findIndex(item => item.id === id)
      if (index < 0) throw new CleanupStoreError('CLEANUP_NOT_FOUND', '清理登记不存在：' + id)
      const next = structuredClone(document)
      mutate(next.rounds[index])
      next.rounds[index].updatedAt = new Date().toISOString()
      commit(next)
      return structuredClone(next.rounds[index])
    },
  }
}
