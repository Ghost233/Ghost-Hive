import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export class OfflineStoreError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'OfflineStoreError'
    this.code = code
  }
}

const EPISODE_STATES = new Set(['offline', 'waiting-remote', 'reconciled-ready', 'reconciled-wait', 'user-decision', 'revoked', 'closed'])
const RECEIPT_STATES = new Set(['succeeded', 'pending', 'unknown', 'failed'])
const MAX_RECONNECTS = 20

function invalid(reason) {
  throw new Error(`dsh-ghost-hive: invalid offline store (${reason})`)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function validateReceipt(receipt, index) {
  if (!receipt || typeof receipt !== 'object') invalid(`receipt ${index} missing`)
  if (!isNonEmptyString(receipt.id)) invalid(`receipt ${index} id`)
  if (!isNonEmptyString(receipt.kind)) invalid(`receipt ${index} kind`)
  if (!RECEIPT_STATES.has(receipt.state)) invalid(`receipt ${index} state`)
}

function validateEpisode(episode, index) {
  if (!episode || typeof episode !== 'object') invalid(`episode ${index} missing`)
  if (!isNonEmptyString(episode.id)) invalid(`episode ${index} id`)
  if (!isNonEmptyString(episode.spaceId)) invalid(`episode ${index} space id`)
  if (!isNonEmptyString(episode.repoKey)) invalid(`episode ${index} repo key`)
  if (!Number.isSafeInteger(episode.number) || episode.number <= 0) invalid(`episode ${index} issue number`)
  if (episode.issueKey !== `${episode.repoKey}#${episode.number}`) invalid(`episode ${index} issue key`)
  if (!EPISODE_STATES.has(episode.state)) invalid(`episode ${index} state`)
  if (!isNonEmptyString(episode.startedAt) || !isNonEmptyString(episode.updatedAt)) invalid(`episode ${index} timestamps`)
  if (!episode.authorization || !isNonEmptyString(episode.authorization.fingerprint)) invalid(`episode ${index} authorization`)
  if (!episode.requirement || !isNonEmptyString(episode.requirement.digest)) invalid(`episode ${index} requirement`)
  if (!episode.worktree || !isNonEmptyString(episode.worktree.path) || !isNonEmptyString(episode.worktree.branch) || !isNonEmptyString(episode.worktree.head)) invalid(`episode ${index} worktree`)
  if (!Array.isArray(episode.receipts)) invalid(`episode ${index} receipts`)
  episode.receipts.forEach(validateReceipt)
  if (!Array.isArray(episode.reconnects)) invalid(`episode ${index} reconnects`)
}

function validateDocument(document) {
  if (!document || document.version !== 1 || !Array.isArray(document.episodes)) invalid('unsupported format')
  const ids = new Set()
  const issueKeys = new Set()
  document.episodes.forEach((episode, index) => {
    validateEpisode(episode, index)
    if (ids.has(episode.id)) invalid('duplicate id')
    if (issueKeys.has(episode.issueKey)) invalid('duplicate issue key')
    ids.add(episode.id)
    issueKeys.add(episode.issueKey)
  })
  return document
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

/**
 * Durable offline episodes, one per issue. It keeps only local snapshots and
 * saved receipts; it never writes GitHub and fails closed on corrupt data.
 */
export function openOfflineStore(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  let document
  if (fs.existsSync(filePath)) {
    document = validateDocument(JSON.parse(fs.readFileSync(filePath, 'utf8')))
  } else {
    document = { version: 1, episodes: [] }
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

  function mutating(id, mutate) {
    const next = clone(document)
    const episode = next.episodes.find(item => item.id === id)
    if (!episode) throw new OfflineStoreError('EPISODE_NOT_FOUND', `离线登记不存在：${id}`)
    const result = mutate(episode)
    episode.updatedAt = new Date().toISOString()
    commit(next)
    return result ?? episode
  }

  return {
    list() { return clone(document.episodes) },
    getById(id) {
      const episode = document.episodes.find(item => item.id === id)
      return episode ? clone(episode) : null
    },
    getByIssue(repoKey, number) {
      const episode = document.episodes.find(item => item.repoKey === repoKey && item.number === number)
      return episode ? clone(episode) : null
    },
    begin({ spaceId, repoKey, number, issueKey, url = null, authorization, requirement, worktree, review = null, receipts = [], reason = null, now = new Date().toISOString() }) {
      if (!isNonEmptyString(spaceId)) throw new OfflineStoreError('SPACE_REQUIRED', '离线登记需要空间 ID。')
      if (!isNonEmptyString(repoKey) || !Number.isSafeInteger(number) || number <= 0) throw new OfflineStoreError('ISSUE_REQUIRED', '离线登记需要完整仓库与工单编号。')
      if (issueKey !== `${repoKey}#${number}`) throw new OfflineStoreError('ISSUE_MISMATCH', '离线登记的工单身份不一致。')
      if (document.episodes.some(item => item.repoKey === repoKey && item.number === number)) throw new OfflineStoreError('EPISODE_EXISTS', `工单 ${issueKey} 已有离线登记。`)
      const episode = {
        id: 'offline-' + randomUUID(),
        spaceId,
        repoKey,
        number,
        issueKey,
        url,
        state: 'offline',
        reason,
        startedAt: now,
        updatedAt: now,
        authorization: clone(authorization),
        requirement: clone(requirement),
        worktree: clone(worktree),
        review: review ? clone(review) : null,
        receipts: clone(receipts),
        reconnects: [],
      }
      const next = clone(document)
      next.episodes.push(episode)
      commit(next)
      return clone(episode)
    },
    update(id, mutate) {
      return mutating(id, episode => { mutate(episode); return clone(episode) })
    },
    /** Save one read-only reconciliation report and its resulting state. */
    recordReconnect(id, report) {
      return mutating(id, episode => {
        const state = report?.state === 'ready' ? 'reconciled-ready'
          : report?.state === 'wait' ? 'reconciled-wait'
            : report?.state === 'user-decision' ? 'user-decision'
              : report?.state === 'offline' ? 'offline'
                : episode.state
        episode.state = state
        episode.reconnects.push(clone(report))
        if (episode.reconnects.length > MAX_RECONNECTS) episode.reconnects = episode.reconnects.slice(-MAX_RECONNECTS)
        return clone(episode)
      })
    },
    close(id, reason = 'closed') {
      return mutating(id, episode => {
        episode.state = 'closed'
        episode.reason = reason
        return clone(episode)
      })
    },
  }
}
