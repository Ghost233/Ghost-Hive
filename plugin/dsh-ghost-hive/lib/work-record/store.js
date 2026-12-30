import fs from 'node:fs'
import path from 'node:path'

export class WorkRecordStoreError extends Error {
  constructor(code, message) { super(message); this.name = 'WorkRecordStoreError'; this.code = code }
}

const STATUSES = new Set(['writing', 'unverified', 'verified', 'deferred', 'needs-decision', 'prohibited'])
const KEY_RE = /^wr-[0-9a-f]{16}$/

function invalid(message) { throw new WorkRecordStoreError('INVALID_WORK_RECORD_STORE', '工作记录存储损坏：' + message) }

function validateDocument(document) {
  if (!document || typeof document !== 'object' || document.version !== 1 || !Array.isArray(document.records)) invalid('根结构无效')
  const keys = new Set()
  for (const record of document.records) {
    if (!record || typeof record !== 'object') invalid('记录不是对象')
    if (!KEY_RE.test(record.workKey ?? '')) invalid('工作记录键无效')
    if (!record.ref || record.ref.key !== record.issueKey || typeof record.ref.repoKey !== 'string') invalid('记录缺少原单归属')
    if (!STATUSES.has(record.status)) invalid('记录状态无效')
    const expectedMarker = record.kind === 'plan' ? 'ghost-hive-issue-plan v1 issue=' + record.issueKey : 'ghost-hive-work-record v1 issue=' + record.issueKey
    if (typeof record.markdown !== 'string' || !record.markdown.includes(expectedMarker)) invalid('记录缺少正文或归属标记')
    if (keys.has(record.workKey)) invalid('工作记录键重复')
    keys.add(record.workKey)
  }
  return document
}

/** Local ledger keyed by the issue the work belongs to; never stores raw GitHub error text. */
export function openWorkRecordStore(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  let document
  function persist(next) {
    const temp = filePath + '.' + process.pid + '.tmp'
    fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, filePath)
  }
  if (fs.existsSync(filePath)) {
    try { document = validateDocument(JSON.parse(fs.readFileSync(filePath, 'utf8'))) }
    catch (error) { if (error instanceof WorkRecordStoreError) throw error; throw new WorkRecordStoreError('INVALID_WORK_RECORD_STORE', '工作记录存储无法解析。') }
  } else {
    document = { version: 1, records: [] }
    persist(document)
  }
  function commit(next) {
    validateDocument(next)
    persist(next)
    document = next
  }
  return {
    filePath,
    list(filter = {}) {
      return structuredClone(document.records.filter(record => (!filter.issueKey || record.issueKey === filter.issueKey) && (!filter.spaceId || record.spaceId === filter.spaceId)))
    },
    get(issueKey, workKey) {
      const record = document.records.find(item => item.issueKey === issueKey && item.workKey === workKey)
      return record ? structuredClone(record) : null
    },
    save(record) {
      if (!record || typeof record !== 'object' || !KEY_RE.test(record.workKey ?? '')) throw new WorkRecordStoreError('INVALID_WORK_RECORD_STORE', '不能保存无效的工作记录。')
      const next = structuredClone(document)
      const index = next.records.findIndex(item => item.issueKey === record.issueKey && item.workKey === record.workKey)
      if (index >= 0) next.records[index] = structuredClone(record)
      else next.records.push(structuredClone(record))
      commit(next)
      return structuredClone(record)
    },
    /** Explicit human-confirmed /hive-clear-data reset: in-memory and disk together. */
    clearAll() {
      commit({ version: 1, records: [] })
    },
    /** Remove unverified drafts only for tests/inspection, never called by the record flow. */
    remove(issueKey, workKey) {
      const next = structuredClone(document)
      next.records = next.records.filter(item => !(item.issueKey === issueKey && item.workKey === workKey))
      commit(next)
    },
  }
}
