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

// Native reads are either top-level calls or nested under run_code. Match both
// ends before exposing content, keeping the parent id in the nested key.
function pairedReads(events) {
  const calls = new Map(), reads = []
  for (const event of events) {
    if (!event?.data) continue
    const { type, data } = event
    const nested = type === 'tool/ptc-dispatch-start' || type === 'tool/ptc-dispatch'
    if (!nested && type !== 'tool/call' && type !== 'tool/result') continue
    const message = nested ? data : data?.message
    const id = nonEmptyId(data?.callId) ?? nonEmptyId(data?.toolCallId)
    const host = nonEmptyId(message?.toolCallId)
    if (nested && (!nonEmptyId(data.rootCallId) || !nonEmptyId(data.subCallId))) continue
    if (!nested && ((!id && !host) || (id && host && id !== host))) continue
    const key = nested ? JSON.stringify([data.rootCallId, data.subCallId]) : 'direct:' + (id ?? host)
    if (type === 'tool/call' || type === 'tool/ptc-dispatch-start') {
      if (!FILE_READ_TOOL_NAME_SET.has(data.name)) continue
      const raw = readPathFromArguments(parseArguments(data.arguments))
      if (raw) {
        const read = { raw, message: null }
        calls.set(key, read)
        reads.push(read)
      }
      continue
    }
    const read = calls.get(key)
    calls.delete(key)
    if (!read || message?.isError || data.isError || data.error) continue
    if (nested && (data.name !== 'read' || data.isError !== false || read.raw !== readPathFromArguments(parseArguments(data.arguments)))) continue
    read.message = typeof data.result === 'string' && !messageText(message) ? { content: data.result } : message
  }
  return reads
}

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
  let pathViolation = false
  const files = new Set()
  let grounded = false
  let successfulToolResults = 0
  for (const { raw, message } of pairedReads(list)) {
    if (!realRoot) { pathViolation = true; continue }
    const requested = path.resolve(realRoot, raw)
    if (!insideRoot(realRoot, requested)) { pathViolation = true; continue }
    let realRequested = requested
    try { realRequested = fs.realpathSync(requested) } catch { /* nonexistent path is not evidence */ }
    if (!insideRoot(realRoot, realRequested)) { pathViolation = true; continue }
    // Any symlink along the path (even one pointing inside) is not a direct
    // native regular-file read and cannot ground a verdict.
    if (realRequested !== requested) continue
    const text = messageText(message)
    if (!text.trim()) continue
    successfulToolResults += 1
    const candidate = byPath.get(path.relative(realRoot, requested))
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

// Background checks may reuse recent reads or inspect explicitly scoped files.
// Never forward a full tool result, session history or directory listing.
export function patrolExcerpts(events, root, target) {
  const excerpts = new Map()
  function collect(name, message) {
    if (!name || excerpts.size >= 4) return
    const file = path.resolve(root, name), rel = path.relative(root, file)
    if (!insideRoot(root, file) || excerpts.has(rel) || rel.split(path.sep).some(part => part.startsWith('.') || SKIP_EVIDENCE_DIRS.has(part))) return
    if (/\.(pem|key|p12|env|pfx)$|(?:^|[/_.-])(?:credentials?|secrets?)(?:[/_.-]|$)/i.test(rel)) return
    let fd
    try {
      if (fs.realpathSync(file) !== file || !fs.lstatSync(file).isFile()) return
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
      if (!fs.fstatSync(fd).isFile() || fs.realpathSync(file) !== file) return
      const bytes = Buffer.alloc(MAX_EVIDENCE_BYTES)
      const actual = bytes.subarray(0, fs.readSync(fd, bytes, 0, bytes.length, 0))
      if (actual.includes(0)) return
      if (!message) {
        const text = actual.toString('utf8').trim().slice(0, 1000)
        if (text) excerpts.set(rel, text)
        return
      }
      const lines = new Set(actual.toString('utf8').split(/\r?\n/).map(line => line.trim()))
      const matched = messageText(message).slice(0, MAX_EVIDENCE_BYTES).split(/\r?\n/)
        .map(line => line.replace(/^\s*\d+[:|]\s*/, '').trim()).filter(line => line.length >= 8 && lines.has(line))
      if (matched.length) excerpts.set(rel, matched.join('\n').slice(0, 1000))
    } catch { /* Inaccessible files cannot support a verdict. */ }
    finally { if (fd !== undefined) fs.closeSync(fd) }
  }
  for (const { raw, message } of pairedReads(events.slice(-256)).reverse()) {
    if (excerpts.size >= 4) break
    if (message) collect(raw, message)
  }
  if (!excerpts.size) {
    const named = target.requirement.text.match(/(?<![\w./-])(?:[\w-]+\/)*[\w-][\w.-]*\.(?:[cm]?[jt]sx?|go|rs|py|java|kt|swift|dart|md|sol|cpp|c|h)\b/gi) ?? []
    for (const name of named.slice(0, 8)) collect(name)
    if (['repo-owner', 'space-manager'].includes(target.role)) {
      collect('AGENTS.md')
      collect('README.md')
    }
  }
  return [...excerpts].map(([file, text], index) => ({ id: index + 1, file, text }))
}
