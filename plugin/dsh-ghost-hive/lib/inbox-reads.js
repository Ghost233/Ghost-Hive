// Ghost Hive inbox read receipts (T46a / Q78).
//
// A receipt records WHICH material revision (and which event ids) one issue
// timeline reader actually saw. It is deliberately not an approval: no field
// here grants, authorizes or settles anything, and the inbox never treats a
// receipt as a business decision. Receipts also never touch the event history,
// so reading or aggregating cannot renew its retention window.
import fs from 'node:fs'
import path from 'node:path'

function validate(document) {
  if (!document || document.version !== 1 || typeof document.reads !== 'object' || document.reads === null || Array.isArray(document.reads)) {
    throw new Error('dsh-ghost-hive: unsupported inbox read receipt format')
  }
  return document
}

function clone(receipt) {
  return receipt ? { ...receipt, eventIds: Array.isArray(receipt.eventIds) ? [...receipt.eventIds] : [], material: receipt.material ? structuredClone(receipt.material) : null } : null
}

// 只保存解释“为什么再次未读”所需的判据摘要；绝不包含批准或授权字段。
function materialSummary(material) {
  if (!material || typeof material !== 'object') return null
  return {
    revision: typeof material.revision === 'string' ? material.revision : '',
    severity: Number.isFinite(material.severity) ? material.severity : 0,
    pending: material.pending === true,
    categories: Array.isArray(material.categories) ? material.categories.filter(item => typeof item === 'string').slice(0, 8) : [],
    codes: Array.isArray(material.codes) ? material.codes.filter(item => typeof item === 'string').slice(0, 32) : [],
  }
}

export function openInboxReadStore(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  let document
  if (fs.existsSync(filePath)) document = validate(JSON.parse(fs.readFileSync(filePath, 'utf8')))
  else { document = { version: 1, reads: {} }; persist() }

  function persist() {
    const temp = filePath + '.' + process.pid + '.tmp'
    fs.writeFileSync(temp, JSON.stringify(document, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, filePath)
  }

  return {
    filePath,
    get(issueKey) {
      return clone(document.reads[String(issueKey)] ?? null)
    },
    list() {
      return new Map(Object.entries(document.reads).map(([key, receipt]) => [key, clone(receipt)]))
    },
    /** Record one read. Only reading facts are stored; approval is never inferred. */
    markRead({ issueKey, revision, eventIds, material = null, at = new Date().toISOString() }) {
      const key = String(issueKey ?? '').trim()
      if (key === '') throw new Error('dsh-ghost-hive: issueKey is required for a read receipt')
      if (typeof revision !== 'string') throw new Error('dsh-ghost-hive: revision is required for a read receipt')
      if (!Array.isArray(eventIds) || eventIds.some(id => typeof id !== 'string' || id === '')) {
        throw new Error('dsh-ghost-hive: eventIds must be an array of non-empty event ids')
      }
      document.reads[key] = { issueKey: key, readAt: String(at), revision, eventIds: [...new Set(eventIds)], material: materialSummary(material) }
      persist()
      return clone(document.reads[key])
    },
  }
}

export default openInboxReadStore