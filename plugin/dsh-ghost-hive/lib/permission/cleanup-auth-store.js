// User-approved one-shot cleanup grants and independent cleanup receipts (#126).
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

const VERSION = 1
const isPlain = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

export function openCleanupAuthStore({ filePath, ttlMs = 30 * 60 * 1000, maxGrants = 500, maxReceipts = 2000, now = () => Date.now() } = {}) {
  if (typeof filePath !== 'string' || filePath === '') throw new Error('cleanup auth store requires filePath')
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  let document
  if (fs.existsSync(filePath)) {
    let parsed
    try { parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) } catch { throw new Error('cleanup authorization store is corrupt') }
    if (!isPlain(parsed) || parsed.version !== VERSION || !Array.isArray(parsed.grants) || !Array.isArray(parsed.receipts)) {
      throw new Error('cleanup authorization store has an invalid schema')
    }
    document = parsed
  } else {
    document = { version: VERSION, grants: [], receipts: [] }
    persist(document)
  }
  function persist(next) {
    const temp = filePath + '.' + process.pid + '.tmp'
    fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, filePath)
  }
  function commit(next) { persist(next); document = next }
  const nowMs = () => typeof now === 'function' ? now() : Date.now()
  const iso = ms => new Date(ms).toISOString()

  return {
    recordGrant({ issueKey, repoKey, spaceId = null, planDigest, policyRevision, source }) {
      if (typeof issueKey !== 'string' || typeof planDigest !== 'string' || !Number.isSafeInteger(policyRevision)) {
        throw new Error('invalid cleanup grant')
      }
      const at = nowMs()
      const grant = {
        id: 'cleanup-grant-' + randomUUID(), issueKey, repoKey: repoKey ?? null, spaceId: spaceId ?? null,
        planDigest, policyRevision, decision: 'approved',
        recordedAt: iso(at), expiresAt: iso(at + ttlMs), usedAt: null, revokedAt: null,
        source: isPlain(source) ? structuredClone(source) : null,
      }
      const next = structuredClone(document)
      next.grants.push(grant)
      if (next.grants.length > maxGrants) next.grants = next.grants.slice(next.grants.length - maxGrants)
      commit(next)
      return structuredClone(grant)
    },
    findValidGrant({ issueKey, planDigest, policyRevision }) {
      const at = nowMs()
      const match = [...document.grants].reverse().find(g => g.issueKey === issueKey && g.planDigest === planDigest
        && g.policyRevision === policyRevision && g.usedAt === null && g.revokedAt === null && Date.parse(g.expiresAt) > at)
      return match ? structuredClone(match) : null
    },
    consumeGrant(id) {
      const next = structuredClone(document)
      const entry = next.grants.find(g => g.id === id)
      const at = nowMs()
      if (!entry || entry.usedAt !== null || entry.revokedAt !== null || !(Date.parse(entry.expiresAt) > at)) return null
      entry.usedAt = iso(at)
      commit(next)
      return structuredClone(entry)
    },
    revokeForIssue(issueKey) {
      const next = structuredClone(document)
      let count = 0
      for (const g of next.grants) if (g.issueKey === issueKey && g.usedAt === null && g.revokedAt === null) { g.revokedAt = iso(nowMs()); count += 1 }
      if (count > 0) commit(next)
      return count
    },
    listGrants({ issueKey = null } = {}) {
      const list = document.grants.filter(g => issueKey === null || g.issueKey === issueKey)
      return structuredClone(list)
    },
    recordReceipt(entry) {
      const next = structuredClone(document)
      const receipt = { id: 'cleanup-receipt-' + randomUUID(), at: iso(nowMs()), ...structuredClone(entry) }
      next.receipts.push(receipt)
      if (next.receipts.length > maxReceipts) next.receipts = next.receipts.slice(next.receipts.length - maxReceipts)
      commit(next)
      return structuredClone(receipt)
    },
    listReceipts({ limit = 50, issueKey = null } = {}) {
      const list = document.receipts.filter(r => issueKey === null || r.issueKey === issueKey).slice(-Math.max(1, limit))
      return structuredClone(list)
    },
  }
}
