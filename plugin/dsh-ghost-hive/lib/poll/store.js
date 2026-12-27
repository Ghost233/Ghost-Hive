import fs from 'node:fs'
import path from 'node:path'

export class PollStoreError extends Error {
  constructor(code, message) { super(message); this.name = 'PollStoreError'; this.code = code }
}

function invalid(message) { throw new PollStoreError('INVALID_POLL_STORE', '后台轮询台账损坏：' + message) }

function validateDocument(document) {
  if (!document || typeof document !== 'object' || document.version !== 1 || !document.targets || typeof document.targets !== 'object' || Array.isArray(document.targets) || !Array.isArray(document.changes)) {
    invalid('根结构无效')
  }
  for (const [issueKey, target] of Object.entries(document.targets)) {
    if (!target || typeof target !== 'object' || Array.isArray(target) || target.issueKey !== issueKey) invalid('目标归属无效')
    if (typeof target.initializedAt !== 'string') invalid('缺少首次记录起点')
    if (target.lastCheckedAt !== null && typeof target.lastCheckedAt !== 'string') invalid('最近检查时间无效')
    if (target.lastSuccessAt !== null && typeof target.lastSuccessAt !== 'string') invalid('最近成功时间无效')
    if (target.lastError !== null && typeof target.lastError !== 'string') invalid('最近错误字段无效')
    if (!target.seenComments || typeof target.seenComments !== 'object' || Array.isArray(target.seenComments)) invalid('评论游标无效')
    for (const [commentId, entry] of Object.entries(target.seenComments)) {
      if (!/^\d+$/.test(commentId) || !entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.status !== 'string') invalid('评论游标条目无效')
    }
    if (target.consumerCursor !== undefined && (target.consumerCursor === null || typeof target.consumerCursor !== 'object' || Array.isArray(target.consumerCursor))) invalid('消费者游标无效')
    if (target.pendingCommentItems !== undefined) {
      if (!Array.isArray(target.pendingCommentItems)) invalid('评论待核实项无效')
      for (const item of target.pendingCommentItems) {
        if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.kind !== 'string' || typeof item.severity !== 'string') invalid('评论待核实项条目无效')
      }
    }
    for (const field of ['lastFactFingerprint', 'lastReviewFingerprint', 'lastDecision', 'lastCommentId']) {
      if (target[field] !== null && target[field] !== undefined && typeof target[field] !== 'string') invalid(field + ' 无效')
    }
  }
  const ids = new Set()
  for (const change of document.changes) {
    if (!change || typeof change !== 'object' || Array.isArray(change) || typeof change.id !== 'string' || change.id === ''
      || typeof change.issueKey !== 'string' || typeof change.kind !== 'string' || typeof change.at !== 'string') invalid('变更事件无效')
    if (ids.has(change.id)) invalid('变更事件 ID 重复')
    ids.add(change.id)
  }
  return document
}

/** Durable cursor and registered-change ledger for background issue polling. */
export function openManagedPollStore(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  let document
  function persist(next) {
    const temp = filePath + '.' + process.pid + '.tmp'
    fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, filePath)
  }
  if (fs.existsSync(filePath)) {
    try { document = validateDocument(JSON.parse(fs.readFileSync(filePath, 'utf8'))) }
    catch (error) {
      if (error instanceof PollStoreError) throw error
      throw new PollStoreError('INVALID_POLL_STORE', '后台轮询台账无法解析。')
    }
  } else {
    document = { version: 1, targets: {}, changes: [] }
    persist(document)
  }
  function commit(next) {
    validateDocument(next)
    persist(next)
    document = next
  }
  return {
    filePath,
    get(issueKey) {
      const target = document.targets[issueKey]
      return target ? structuredClone(target) : null
    },
    save(target) {
      const next = structuredClone(document)
      next.targets[target.issueKey] = structuredClone(target)
      commit(next)
      return structuredClone(target)
    },
    /** Save one target together with the new change events in a single atomic rewrite. */
    commitTarget(target, newChanges = []) {
      const next = structuredClone(document)
      next.targets[target.issueKey] = structuredClone(target)
      for (const change of newChanges) {
        if (!next.changes.some(item => item.id === change.id)) next.changes.push(structuredClone(change))
      }
      commit(next)
      return structuredClone(target)
    },
    addChange(change) {
      const next = structuredClone(document)
      if (!next.changes.some(item => item.id === change.id)) next.changes.push(structuredClone(change))
      commit(next)
    },
    changeCount() { return document.changes.length },
    listChanges(filter = {}) {
      const changes = document.changes.slice(filter.offset ?? 0)
      return structuredClone(filter.issueKey ? changes.filter(change => change.issueKey === filter.issueKey) : changes)
    },
    snapshot() { return structuredClone(document) },
    clearAll() { commit({ version: 1, targets: {}, changes: [] }) },
  }
}
