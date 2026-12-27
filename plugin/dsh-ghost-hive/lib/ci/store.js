import fs from 'node:fs'
import path from 'node:path'

export class CiStoreError extends Error {
  constructor(code, message) { super(message); this.name = 'CiStoreError'; this.code = code }
}

function invalid(message) { throw new CiStoreError('INVALID_CI_STORE', 'CI 跟进台账损坏：' + message) }
function isObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) }

function validateWatch(issueKey, watch) {
  if (!isObject(watch) || watch.issueKey !== issueKey) invalid('工单归属无效')
  if (typeof watch.repoKey !== 'string' || !Number.isSafeInteger(watch.number)) invalid('工单身份无效')
  if (!Number.isSafeInteger(watch.prNumber) || watch.prNumber <= 0) invalid('关联 PR 无效')
  if (typeof watch.candidateSha !== 'string' || watch.candidateSha === '') invalid('当前候选无效')
  if (!Array.isArray(watch.requiredChecks) || watch.requiredChecks.some(name => typeof name !== 'string' || name === '')) invalid('必需检查列表无效')
  if (!isObject(watch.checks) || !isObject(watch.waits) || !Array.isArray(watch.history)) invalid('检查与等待记录无效')
  for (const name of watch.requiredChecks) {
    const check = watch.checks[name]
    if (check === undefined) continue
    if (!isObject(check) || typeof check.status !== 'string' || typeof check.generation !== 'number') invalid('检查状态无效')
  }
  for (const [id, wait] of Object.entries(watch.waits)) {
    if (!isObject(wait) || wait.id !== id || wait.issueKey !== issueKey || wait.candidateSha !== watch.candidateSha) invalid('等待归属无效')
  }
}

function validateDocument(document) {
  if (!isObject(document) || document.version !== 1 || !isObject(document.watches)) invalid('根结构无效')
  for (const [issueKey, watch] of Object.entries(document.watches)) validateWatch(issueKey, watch)
  return document
}

/** Durable current-candidate CI checks, active waits and investigation receipts. */
export function openCiStore(filePath) {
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
      if (error instanceof CiStoreError) throw error
      throw new CiStoreError('INVALID_CI_STORE', 'CI 跟进台账无法解析。')
    }
  } else {
    document = { version: 1, watches: {} }
    persist(document)
  }
  function commit(next) {
    validateDocument(next)
    persist(next)
    document = next
  }
  return {
    filePath,
    get(issueKey) { return document.watches[issueKey] ? structuredClone(document.watches[issueKey]) : null },
    list() { return Object.values(document.watches).map(watch => structuredClone(watch)) },
    put(issueKey, watch) {
      const next = structuredClone(document)
      next.watches[issueKey] = structuredClone(watch)
      commit(next)
      return structuredClone(next.watches[issueKey])
    },
    update(issueKey, mutate) {
      const next = structuredClone(document)
      const draft = next.watches[issueKey] ? structuredClone(next.watches[issueKey]) : null
      if (!draft) throw new CiStoreError('CI_WATCH_MISSING', '没有该工单的 CI 跟进登记。')
      const result = mutate(draft)
      next.watches[issueKey] = result ?? draft
      commit(next)
      return structuredClone(next.watches[issueKey])
    },
    remove(issueKey) {
      const next = structuredClone(document)
      delete next.watches[issueKey]
      commit(next)
    },
    snapshot() { return structuredClone(document) },
    clearAll() { commit({ version: 1, watches: {} }) },
  }
}
