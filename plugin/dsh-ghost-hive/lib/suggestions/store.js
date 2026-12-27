import fs from 'node:fs'
import path from 'node:path'

function emptyDocument() { return { version: 1, suggestions: {} } }
function clone(value) { return structuredClone(value) }

/**
 * Lazy-write ledger for owner improvement suggestions. Opening or reading the
 * store never creates a file or directory; the first real proposal writes it
 * atomically. clearAll() resets memory AND removes the file without rewriting
 * an empty one so the store stays lazy afterwards.
 */
export function openSuggestionStore(filePath) {
  if (typeof filePath !== 'string' || filePath.trim() === '') throw new Error('建议台账路径不能为空。')
  let document = emptyDocument()
  if (fs.existsSync(filePath)) {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || !parsed.suggestions || typeof parsed.suggestions !== 'object' || Array.isArray(parsed.suggestions)) {
      throw new Error(`建议台账文件格式无效：${filePath}`)
    }
    document = { version: 1, suggestions: parsed.suggestions }
  }

  function persist(next) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
    const temp = `${filePath}.${process.pid}.tmp`
    fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, filePath)
  }

  return {
    list() { return Object.values(document.suggestions).map(clone) },
    getById(id) {
      const record = document.suggestions[id]
      return record ? clone(record) : undefined
    },
    add(record) {
      if (!record || typeof record.id !== 'string' || record.id === '') throw new Error('建议记录缺少有效 id。')
      const existing = document.suggestions[record.id]
      if (existing) return { record: clone(existing), created: false }
      const next = { version: 1, suggestions: { ...document.suggestions, [record.id]: clone(record) } }
      persist(next)
      document = next
      return { record: clone(record), created: true }
    },
    clearAll() {
      document = emptyDocument()
      if (fs.existsSync(filePath)) fs.rmSync(filePath, { force: true })
    },
  }
}