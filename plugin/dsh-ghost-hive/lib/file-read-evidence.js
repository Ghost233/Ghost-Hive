// Shared trusted file-read evidence verifier for Hive supervision (#115) and Sol diagnosis (#118).
// Only exact native `read` tool calls can ground a verdict. Arguments may be objects
// or JSON strings. A successful result is linked by callId and host
// message.toolCallId, must resolve to a real regular file inside the target root,
// and its returned text must actually match that file (including short files).
// The same bounded discovery limits apply to both callers.
import fs from 'node:fs'
import path from 'node:path'

export const FILE_READ_TOOL_NAMES = Object.freeze(['read'])
const FILE_READ_TOOL_NAME_SET = new Set(FILE_READ_TOOL_NAMES)
export const MAX_EVIDENCE_FILES = 256
export const MAX_EVIDENCE_BYTES = 16 * 1024
const MIN_FINGERPRINT_CHARS = 8
const MAX_FINGERPRINTS = 24
const MAX_SHORT_TOKENS = 64
const SKIP_EVIDENCE_DIRS = new Set(['.git', 'node_modules', '.venv', 'dist', 'build', 'cache'])

export function canonicalPath(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  try { return fs.realpathSync(value) } catch { try { return path.resolve(value) } catch { return null } }
}

function insideRoot(root, candidate) { return candidate === root || candidate.startsWith(root + path.sep) }

function normalizedWords(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '')
}

function normalizedTokens(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().match(/[a-z0-9\u4e00-\u9fff]+/g) ?? []
}

function containsTokenSequence(observed, needle) {
  if (!Array.isArray(needle) || needle.length === 0 || observed.length < needle.length) return false
  for (let start = 0; start <= observed.length - needle.length; start += 1) {
    let matched = true
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (observed[start + offset] !== needle[offset]) { matched = false; break }
    }
    if (matched) return true
  }
  return false
}

/**
 * Bounded discovery of real files inside root. The existing limits (256 files,
 * 16 KiB per file, 12 directory levels, skipped build/cache dirs, 24 line
 * fingerprints) are preserved. Short files without a long line still produce
 * a candidate with normalized content tokens, so their reads must match too.
 */
export function discoverReadEvidence(root) {
  const realRoot = canonicalPath(root)
  if (!realRoot) return []
  const candidates = []
  const seenDirs = new Set()
  const queue = [{ dir: realRoot, rel: '', depth: 0 }]
  while (queue.length > 0 && candidates.length < MAX_EVIDENCE_FILES) {
    const { dir, rel, depth } = queue.shift()
    let realDir
    try { realDir = fs.realpathSync(dir) } catch { continue }
    if (!insideRoot(realRoot, realDir) || seenDirs.has(realDir) || depth > 12) continue
    seenDirs.add(realDir)
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)) } catch { continue }
    for (const entry of entries) {
      if (candidates.length >= MAX_EVIDENCE_FILES) break
      const full = path.join(dir, entry.name)
      const childRel = rel === '' ? entry.name : path.join(rel, entry.name)
      let real
      try { real = fs.realpathSync(full) } catch { continue }
      // Escaping symlinks are never candidates. A symlink resolving inside the
      // root is also excluded from evidence: only regular target files count.
      if (!insideRoot(realRoot, real) || real !== path.resolve(full)) continue
      let stat
      try { stat = fs.statSync(real) } catch { continue }
      if (stat.isDirectory()) { if (!SKIP_EVIDENCE_DIRS.has(entry.name)) queue.push({ dir: full, rel: childRel, depth: depth + 1 }); continue }
      if (!stat.isFile() || stat.size === 0) continue
      let text
      let fd = null
      try {
        fd = fs.openSync(real, 'r')
        const buffer = Buffer.alloc(Math.min(MAX_EVIDENCE_BYTES, stat.size))
        const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0)
        if (bytesRead <= 0 || buffer.subarray(0, bytesRead).includes(0)) continue
        text = buffer.subarray(0, bytesRead).toString('utf8')
      } catch { continue } finally { if (fd !== null) try { fs.closeSync(fd) } catch { /* best effort */ } }
      const fingerprints = [...new Set(text.split(/\r?\n/).map(normalizedWords).filter(line => line.length >= MIN_FINGERPRINT_CHARS).map(line => line.slice(0, 64)))].slice(0, MAX_FINGERPRINTS)
      const contentTokens = fingerprints.length === 0 ? normalizedTokens(text).slice(0, MAX_SHORT_TOKENS) : []
      if (fingerprints.length === 0 && contentTokens.length === 0) continue
      candidates.push({ path: childRel, fingerprints, shortTokens: contentTokens })
    }
  }
  return candidates
}

function parseArguments(value) {
  let parsed = value
  if (typeof parsed === 'string') { try { parsed = JSON.parse(parsed) } catch { return null } }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
}

function readPathFromArguments(args) {
  for (const key of ['file_path', 'filePath', 'path', 'targetPath']) {
    const value = args?.[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return null
}

function messageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(part => typeof part === 'string' ? part : (part?.type === 'text' ? part.text : '')).join('')
}

function nonEmptyId(value) { return typeof value === 'string' && value.trim() !== '' ? value.trim() : null }

/**
 * Inspect one turn's events against candidates discovered from root.
 * Returns { pathViolation, grounded, files, found, missing,
 *           successfulToolResults, candidateFiles }.
 */
export function inspectFileReadEvidence(events, root, candidatesInput = null) {
  const list = Array.isArray(events) ? events : []
  const realRoot = canonicalPath(root)
  const candidates = Array.isArray(candidatesInput) ? candidatesInput : discoverReadEvidence(realRoot)
  const byPath = new Map(candidates.map(candidate => [candidate.path, candidate]))
  const calls = new Map()
  let pathViolation = false
  for (const event of list) {
    if (event?.type !== 'tool/call') continue
    const name = event.data?.name
    if (!FILE_READ_TOOL_NAME_SET.has(name)) continue
    const args = parseArguments(event.data?.arguments)
    if (!args) continue
    const raw = readPathFromArguments(args)
    if (raw === null) continue
    const callId = nonEmptyId(event.data?.callId) ?? nonEmptyId(event.data?.toolCallId)
    if (callId === null) continue
    if (!realRoot) { pathViolation = true; continue }
    const requested = path.resolve(realRoot, raw)
    if (!insideRoot(realRoot, requested)) { pathViolation = true; continue }
    let realRequested = requested
    try { realRequested = fs.realpathSync(requested) } catch { /* nonexistent path is not evidence */ }
    if (!insideRoot(realRoot, realRequested)) { pathViolation = true; continue }
    // Any symlink along the path (even one pointing inside) is not a direct
    // native regular-file read and cannot ground a verdict.
    if (realRequested !== requested) continue
    calls.set(callId, { name, requested, realPath: realRequested, relative: path.relative(realRoot, requested) })
  }
  const files = new Set()
  let grounded = false
  let successfulToolResults = 0
  for (const event of list) {
    if (event?.type !== 'tool/result') continue
    const message = event.data?.message
    const dataId = nonEmptyId(event.data?.callId) ?? nonEmptyId(event.data?.toolCallId)
    const hostId = nonEmptyId(message?.toolCallId)
    if (dataId !== null && hostId !== null && dataId !== hostId) continue
    const resultCallId = dataId ?? hostId
    if (resultCallId === null) continue
    const call = calls.get(resultCallId)
    if (!call) continue
    if (message?.isError === true || event.data?.isError === true || event.data?.error) continue
    const text = messageText(message) || (typeof event.data?.result === 'string' ? event.data.result : '')
    if (!text.trim()) continue
    successfulToolResults += 1
    const candidate = byPath.get(call.relative)
    if (!candidate) continue
    const observedWords = normalizedWords(text)
    const fingerprintsMatch = candidate.fingerprints.some(fp => observedWords.includes(fp))
    const shortMatch = candidate.shortTokens.length > 0 && containsTokenSequence(normalizedTokens(text), candidate.shortTokens)
    if (!fingerprintsMatch && !shortMatch) continue
    grounded = true
    files.add(candidate.path)
  }
  const found = [...files]
  return {
    pathViolation,
    grounded,
    files: found,
    found,
    missing: grounded ? [] : ['actual-worktree-evidence'],
    successfulToolResults,
    candidateFiles: candidates.length,
  }
}

export default { inspectFileReadEvidence, discoverReadEvidence, FILE_READ_TOOL_NAMES }
