import fs from 'node:fs'
import path from 'node:path'

export class PrFollowupStoreError extends Error {
  constructor(code, message) { super(message); this.name = 'PrFollowupStoreError'; this.code = code }
}

function invalid(message) { throw new PrFollowupStoreError('INVALID_PR_FOLLOWUP_STORE', 'PR 跟进台账损坏：' + message) }

function isPlainObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) }

function emptyDocument() { return { version: 1, watches: {}, events: {}, handoffs: {} } }

function validateDocument(document) {
  if (!isPlainObject(document) || document.version !== 1 || !isPlainObject(document.watches) || !isPlainObject(document.events) || !isPlainObject(document.handoffs)) {
    invalid('根结构无效')
  }
  for (const [key, watch] of Object.entries(document.watches)) {
    if (!isPlainObject(watch) || watch.key !== key || typeof watch.prNumber !== 'number' || !Number.isSafeInteger(watch.prNumber) || watch.prNumber <= 0) invalid('PR 监视条目无效')
    if (watch.lastCheckedAt !== null && watch.lastCheckedAt !== undefined && typeof watch.lastCheckedAt !== 'string') invalid('最近检查时间无效')
    if (watch.lastError !== null && watch.lastError !== undefined && typeof watch.lastError !== 'string') invalid('最近错误无效')
    if (watch.lastOutcome !== null && watch.lastOutcome !== undefined && typeof watch.lastOutcome !== 'string') invalid('最近结论无效')
  }
  for (const [key, event] of Object.entries(document.events)) {
    if (!isPlainObject(event) || event.key !== key || typeof event.status !== 'string' || typeof event.prKey !== 'string') invalid('事件条目无效')
    if (event.attempts !== undefined && !Array.isArray(event.attempts)) invalid('事件尝试记录无效')
  }
  for (const [key, handoff] of Object.entries(document.handoffs)) {
    if (!isPlainObject(handoff) || handoff.key !== key || handoff.state !== 'pending-verification') invalid('合入转交条目无效')
    if (typeof handoff.targetFlow !== 'string' || typeof handoff.prKey !== 'string' || typeof handoff.candidateCommit !== 'string') invalid('合入转交归属无效')
    if (typeof handoff.mergeCommitSha !== 'string' || !/^[0-9a-f]{40,64}$/i.test(handoff.mergeCommitSha)) invalid('合入提交无效')
  }
  return document
}

/** Durable, model-free ledger for PR review notifications and remote-merge handoffs. */
export function openPrFollowupStore(filePath) {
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
      if (error instanceof PrFollowupStoreError) throw error
      throw new PrFollowupStoreError('INVALID_PR_FOLLOWUP_STORE', 'PR 跟进台账无法解析。')
    }
  } else {
    document = emptyDocument()
    persist(document)
  }
  function commit(next) {
    validateDocument(next)
    persist(next)
    document = next
  }
  return {
    filePath,
    snapshot() { return structuredClone(document) },
    getWatch(key) { return document.watches[key] ? structuredClone(document.watches[key]) : null },
    listEvents(filter = {}) {
      return structuredClone(Object.values(document.events).filter(event => (!filter.prKey || event.prKey === filter.prKey) && (!filter.status || event.status === filter.status)))
    },
    listHandoffs(filter = {}) {
      return structuredClone(Object.values(document.handoffs).filter(handoff => !filter.prKey || handoff.prKey === filter.prKey))
    },
    /** One atomic read-modify-write. The mutator receives a draft; throwing aborts without persisting. */
    mutate(mutator) {
      const next = structuredClone(document)
      const result = mutator(next)
      commit(next)
      return result === undefined ? undefined : structuredClone(result)
    },
    clearAll() { commit(emptyDocument()) },
  }
}
