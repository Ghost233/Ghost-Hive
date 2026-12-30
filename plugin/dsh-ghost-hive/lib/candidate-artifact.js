import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { sanitizeEvidenceUrl, sanitizeRecordText } from './work-record/sanitize.js'

const COMMIT_RE = /^[0-9a-f]{7,64}$/i
const DIGEST_RE = /^(?:sha256:)?([0-9a-f]{64})$/i
const ACTIVE_EXECUTION_STATUS = new Set(['prepared', 'dispatched', 'active', 'waiting-input', 'waiting-verification'])
const BAD_SIGNATURE_STATUSES = new Set(['invalid', 'expired', 'revoked', 'untrusted', 'tampered'])
const VALID_SIGNATURE_STATUSES = new Set(['valid', 'verified'])
const KNOWN_SIGNATURE_STATUSES = new Set([...VALID_SIGNATURE_STATUSES, ...BAD_SIGNATURE_STATUSES, 'unsigned', 'unknown'])
const HASH_CHUNK_BYTES = 64 * 1024

const CANDIDATE_TARGET_KEYS = [
  'source',
  'config',
  'signatureRequired',
  'signatureRequirement',
  'stable',
  'cleanBuild',
  'artifact',
  'outputIsolation',
]

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function hasTraversalSegment(rawPath) {
  return String(rawPath).split(/[\\/]/).includes('..')
}

function defaultCreateError(code, message) {
  const err = new Error(message)
  err.code = code
  return err
}

function makeError(code, message, createError = defaultCreateError) {
  return createError(code, message)
}

function comparablePath(targetPath) {
  try { return fs.realpathSync(targetPath) } catch { return path.resolve(targetPath) }
}

function isInsideDir(candidate, parent) {
  const rel = path.relative(parent, candidate)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function shortHash(value, length = 16) {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, length)
}

function normalizeRepoKey(value) {
  if (!nonEmpty(value)) return null
  const cleaned = value.trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '')
    .toLowerCase()
  if (/^[^/]+\/[^/]+$/.test(cleaned)) return 'github.com/' + cleaned
  return cleaned
}

function normalizeCommit(value, label, createError) {
  if (value === undefined || value === null || String(value).trim() === '') return null
  const commit = String(value).trim().toLowerCase()
  if (!COMMIT_RE.test(commit)) throw makeError('INVALID_TARGET', `${label}必须是 7–64 位十六进制 Git 哈希。`, createError)
  return commit
}

function normalizeDigest(value, label, createError) {
  if (value === undefined || value === null || String(value).trim() === '') return null
  const match = DIGEST_RE.exec(String(value).trim())
  if (!match) throw makeError('INVALID_TARGET', `${label}必须是 sha256 十六进制值。`, createError)
  return 'sha256:' + match[1].toLowerCase()
}

function commitsMatch(expected, actual) {
  if (!nonEmpty(expected) || !nonEmpty(actual)) return false
  const a = expected.trim().toLowerCase()
  const b = actual.trim().toLowerCase()
  if (a === b) return true
  const shorter = a.length <= b.length ? a : b
  const longer = a.length <= b.length ? b : a
  return shorter.length >= 7 && longer.startsWith(shorter)
}

function normalizeText(value, maxLen = 300) {
  if (value === undefined || value === null || String(value).trim() === '') return null
  const { text } = sanitizeRecordText(String(value))
  return text ? text.slice(0, maxLen) : null
}

function canonicalizeValue(value, label, createError, depth = 0) {
  if (depth > 8) throw makeError('INVALID_TARGET', `${label}嵌套层级过深。`, createError)
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw makeError('INVALID_TARGET', `${label}包含非有限数值。`, createError)
    return value
  }
  if (Array.isArray(value)) {
    return value.map(item => {
      if (item === undefined) throw makeError('INVALID_TARGET', `${label}数组不能包含 undefined。`, createError)
      return canonicalizeValue(item, label, createError, depth + 1)
    })
  }
  if (typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) {
      const entry = value[key]
      if (entry === undefined) continue
      out[key] = canonicalizeValue(entry, label, createError, depth + 1)
    }
    return out
  }
  throw makeError('INVALID_TARGET', `${label}必须是可序列化的 JSON 值。`, createError)
}

function normalizeConfig(raw, label, createError) {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw makeError('INVALID_TARGET', `${label}必须是键值对象。`, createError)
  }
  const canonical = canonicalizeValue(raw, label, createError)
  return Object.keys(canonical).length > 0 ? canonical : null
}

function diffConfigKeys(expected, actual, prefix = '') {
  const keys = new Set([...Object.keys(expected ?? {}), ...Object.keys(actual ?? {})])
  const diffs = []
  for (const key of [...keys].sort()) {
    const full = prefix ? `${prefix}.${key}` : key
    const hasE = Object.hasOwn(expected ?? {}, key)
    const hasA = Object.hasOwn(actual ?? {}, key)
    if (!hasE || !hasA) {
      diffs.push(full)
      continue
    }
    const ev = expected[key]
    const av = actual[key]
    if (ev && av && typeof ev === 'object' && typeof av === 'object' && !Array.isArray(ev) && !Array.isArray(av)) {
      diffs.push(...diffConfigKeys(ev, av, full))
    } else if (!isDeepStrictEqual(ev, av)) {
      diffs.push(full)
    }
  }
  return diffs
}

function normalizeSource(raw, label, createError) {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw makeError('INVALID_TARGET', `${label}必须是对象。`, createError)
  }
  let url = null
  if (raw.url !== undefined && raw.url !== null && String(raw.url).trim() !== '') {
    url = sanitizeEvidenceUrl(String(raw.url))
    if (!url) throw makeError('INVALID_TARGET', `${label}.url 必须是有效的 http(s) 地址。`, createError)
  }
  return {
    ...(nonEmpty(raw.repoKey) ? { repoKey: normalizeRepoKey(raw.repoKey) } : {}),
    ...(nonEmpty(raw.origin) ? { origin: normalizeText(raw.origin, 120) } : {}),
    ...(nonEmpty(raw.ref) ? { ref: normalizeText(raw.ref, 200) } : {}),
    ...(nonEmpty(raw.branch) ? { branch: normalizeText(raw.branch, 160) } : {}),
    ...(nonEmpty(raw.builder) ? { builder: normalizeText(raw.builder, 160) } : {}),
    ...(nonEmpty(raw.workflow) ? { workflow: normalizeText(raw.workflow, 200) } : {}),
    ...(nonEmpty(raw.buildId) ? { buildId: normalizeText(raw.buildId, 160) } : {}),
    ...(url ? { url } : {}),
    ...(typeof raw.dirty === 'boolean' ? { dirty: raw.dirty } : {}),
    ...(typeof raw.mutable === 'boolean' ? { mutable: raw.mutable } : {}),
  }
}

function normalizeSignature(raw, createError) {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw makeError('INVALID_TARGET', '产物签名信息必须是对象。', createError)
  }
  const status = nonEmpty(raw.status) ? raw.status.trim().toLowerCase() : null
  if (status !== null && !KNOWN_SIGNATURE_STATUSES.has(status)) {
    throw makeError('INVALID_TARGET', '不支持的产物签名状态：' + status, createError)
  }
  if (raw.expiresAt !== undefined && raw.expiresAt !== null && String(raw.expiresAt).trim() !== '') {
    if (!Number.isFinite(Date.parse(String(raw.expiresAt)))) {
      throw makeError('INVALID_TARGET', '产物签名 expiresAt 不是有效时间。', createError)
    }
  }
  return {
    ...(typeof raw.signed === 'boolean' ? { signed: raw.signed } : {}),
    ...(status !== null ? { status } : {}),
    ...(nonEmpty(raw.signer) ? { signer: normalizeText(raw.signer, 200) } : {}),
    ...(nonEmpty(raw.identity) ? { identity: normalizeText(raw.identity, 200) } : {}),
    ...(nonEmpty(raw.teamId) ? { teamId: normalizeText(raw.teamId, 100) } : {}),
    ...(nonEmpty(raw.keyId) ? { keyId: normalizeText(raw.keyId, 120) } : {}),
    ...(nonEmpty(raw.algorithm) ? { algorithm: normalizeText(raw.algorithm, 80) } : {}),
    ...(nonEmpty(raw.expiresAt) ? { expiresAt: String(raw.expiresAt).trim() } : {}),
  }
}

function normalizeSignatureRequirement(raw, flag, createError) {
  if (raw !== undefined && raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) {
    throw makeError('INVALID_TARGET', '签名要求必须是对象。', createError)
  }
  const required = typeof raw?.required === 'boolean' ? raw.required : (typeof flag === 'boolean' ? flag : false)
  if (!raw && typeof flag !== 'boolean') return null
  return {
    required,
    ...(nonEmpty(raw?.signer) ? { signer: normalizeText(raw.signer, 200) } : {}),
    ...(nonEmpty(raw?.identity) ? { identity: normalizeText(raw.identity, 200) } : {}),
    ...(nonEmpty(raw?.teamId) ? { teamId: normalizeText(raw.teamId, 100) } : {}),
    ...(nonEmpty(raw?.keyId) ? { keyId: normalizeText(raw.keyId, 120) } : {}),
    ...(nonEmpty(raw?.algorithm) ? { algorithm: normalizeText(raw.algorithm, 80) } : {}),
  }
}

function normalizeArtifact(raw, createError) {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw makeError('INVALID_TARGET', '构建产物描述必须是对象。', createError)
  }
  let artifactPath = null
  if (raw.path !== undefined && raw.path !== null && String(raw.path).trim() !== '') {
    const candidate = String(raw.path).trim()
    if (candidate.includes('\0') || !path.isAbsolute(candidate)) {
      throw makeError('INVALID_TARGET', '构建产物 path 必须是绝对路径。', createError)
    }
    artifactPath = candidate
  }
  let sizeBytes = null
  if (raw.sizeBytes !== undefined && raw.sizeBytes !== null) {
    if (!Number.isSafeInteger(raw.sizeBytes) || raw.sizeBytes < 0) {
      throw makeError('INVALID_TARGET', '构建产物 sizeBytes 必须是非负整数。', createError)
    }
    sizeBytes = raw.sizeBytes
  }
  const version = normalizeText(raw.version, 200)
  const commit = normalizeCommit(raw.commit, '构建产物 commit ', createError)
  const digest = normalizeDigest(raw.digest, '构建产物 digest ', createError)
  const source = normalizeSource(raw.source, '构建产物来源 source', createError)
  const config = normalizeConfig(raw.config, '构建产物配置 config', createError)
  const signature = normalizeSignature(raw.signature, createError)
  return {
    ...(artifactPath !== null ? { path: artifactPath } : {}),
    ...(version !== null ? { version } : {}),
    ...(commit !== null ? { commit } : {}),
    ...(digest !== null ? { digest } : {}),
    ...(sizeBytes !== null ? { sizeBytes } : {}),
    ...(source !== null ? { source } : {}),
    ...(config !== null ? { config } : {}),
    ...(signature !== null ? { signature } : {}),
    ...(nonEmpty(raw.buildId) ? { buildId: normalizeText(raw.buildId, 160) } : {}),
    ...(nonEmpty(raw.label) ? { label: normalizeText(raw.label, 300) } : {}),
  }
}

function normalizeOutputIsolation(raw, createError) {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw makeError('INVALID_TARGET', '输出隔离配置 outputIsolation 必须是对象。', createError)
  }
  for (const key of ['required', 'possible']) {
    if (raw[key] !== undefined && typeof raw[key] !== 'boolean') {
      throw makeError('INVALID_TARGET', `outputIsolation.${key} 必须是布尔值。`, createError)
    }
  }
  return {
    ...(typeof raw.required === 'boolean' ? { required: raw.required } : {}),
    ...(typeof raw.possible === 'boolean' ? { possible: raw.possible } : {}),
    ...(nonEmpty(raw.profile) ? { profile: normalizeText(raw.profile, 100) } : {}),
    ...(nonEmpty(raw.sharedOutputKey) ? { sharedOutputKey: normalizeText(raw.sharedOutputKey, 120) } : {}),
    ...(nonEmpty(raw.reason) ? { reason: normalizeText(raw.reason, 240) } : {}),
  }
}

export function normalizeCandidateTargetFields(raw, { createError = defaultCreateError } = {}) {
  const fields = {}
  const source = normalizeSource(raw.source, '受验候选来源 source', createError)
  if (source !== null) fields.source = source
  const config = normalizeConfig(raw.config, '受验构建配置 config', createError)
  if (config !== null) fields.config = config
  if (raw.signatureRequired !== undefined) {
    if (typeof raw.signatureRequired !== 'boolean') {
      throw makeError('INVALID_TARGET', 'signatureRequired 必须是布尔值。', createError)
    }
    fields.signatureRequired = raw.signatureRequired
  }
  const signatureRequirement = normalizeSignatureRequirement(raw.signatureRequirement, raw.signatureRequired, createError)
  if (signatureRequirement !== null) fields.signatureRequirement = signatureRequirement
  if (raw.stable !== undefined) {
    if (typeof raw.stable !== 'boolean') {
      throw makeError('INVALID_TARGET', 'stable 必须是布尔值。', createError)
    }
    fields.stable = raw.stable
  }
  if (raw.cleanBuild !== undefined) {
    if (typeof raw.cleanBuild !== 'boolean') {
      throw makeError('INVALID_TARGET', 'cleanBuild 必须是布尔值。', createError)
    }
    fields.cleanBuild = raw.cleanBuild
  }
  const artifact = normalizeArtifact(raw.artifact, createError)
  if (artifact !== null) fields.artifact = artifact
  const outputIsolation = normalizeOutputIsolation(raw.outputIsolation, createError)
  if (outputIsolation !== null) fields.outputIsolation = outputIsolation
  return fields
}

export function hasCandidateArtifactSpec(target) {
  if (!target || typeof target !== 'object') return false
  return CANDIDATE_TARGET_KEYS.some(key => target[key] !== undefined && target[key] !== null)
}

export function computeCandidateKey({ repoKey = null, target = null } = {}) {
  const payload = [
    normalizeRepoKey(target?.source?.repoKey ?? repoKey) ?? '',
    target?.commit ?? '',
    target?.version ?? '',
    target?.digest ?? '',
  ]
  return 'cand-' + shortHash(JSON.stringify(payload), 16)
}

function hashFileInto(hash, filePath) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)
  const fd = fs.openSync(filePath, flags)
  try {
    const opened = fs.fstatSync(fd)
    if (!opened.isFile()) {
      throw defaultCreateError('ARTIFACT_INVALID', '构建产物必须是普通文件：' + filePath)
    }
    const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES)
    let total = 0
    while (true) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null)
      if (read === 0) break
      hash.update(buffer.subarray(0, read))
      total += read
    }
    return total
  } finally {
    fs.closeSync(fd)
  }
}

export function resolveAuthorizedArtifactRoots({
  repoWorkspacePath = null,
  artifactRoots = null,
  outputRoot = null,
  stateDir = null,
} = {}) {
  const roots = []
  const add = value => {
    if (!nonEmpty(value) || value.includes('\0') || !path.isAbsolute(value)) return
    const normalized = path.resolve(value)
    if (!roots.includes(normalized)) roots.push(normalized)
  }
  add(repoWorkspacePath)
  if (Array.isArray(artifactRoots)) {
    for (const dir of artifactRoots) add(dir)
  }
  if (nonEmpty(outputRoot)) {
    add(outputRoot)
  } else if (nonEmpty(stateDir)) {
    add(path.join(stateDir, 'candidate-outputs'))
  }
  return roots
}

export function resolveAuthorizedArtifactPath(artifactPath, authorizedRoots) {
  if (!nonEmpty(artifactPath) || artifactPath.includes('\0') || !path.isAbsolute(artifactPath)) {
    throw defaultCreateError('ARTIFACT_PATH_UNAUTHORIZED', '构建产物路径必须是有效的绝对路径。')
  }
  if (hasTraversalSegment(artifactPath)) {
    throw defaultCreateError('ARTIFACT_PATH_UNAUTHORIZED', '构建产物路径禁止包含上级目录遍历段（..）：' + artifactPath)
  }
  if (!Array.isArray(authorizedRoots) || authorizedRoots.length === 0) {
    throw defaultCreateError('ARTIFACT_PATH_UNAUTHORIZED', '缺少已授权工作区或授权产物目录，拒绝读取构建产物。')
  }
  const lexicalCandidate = path.resolve(artifactPath)
  for (const rawRoot of authorizedRoots) {
    if (!nonEmpty(rawRoot) || rawRoot.includes('\0') || !path.isAbsolute(rawRoot)) continue
    const lexicalRoot = path.resolve(rawRoot)
    let realRoot
    try {
      realRoot = fs.realpathSync(lexicalRoot)
    } catch {
      continue
    }
    let rootStat
    try { rootStat = fs.statSync(realRoot) } catch { continue }
    if (!rootStat.isDirectory()) continue
    const relFromReal = lexicalCandidate !== realRoot && lexicalCandidate.startsWith(realRoot + path.sep)
      ? path.relative(realRoot, lexicalCandidate)
      : null
    const relFromLexical = lexicalCandidate !== lexicalRoot && lexicalCandidate.startsWith(lexicalRoot + path.sep)
      ? path.relative(lexicalRoot, lexicalCandidate)
      : null
    const rel = relFromReal ?? relFromLexical
    if (!rel) continue
    const segments = rel.split(path.sep).filter(Boolean)
    if (segments.length === 0 || segments.some(seg => seg === '..' || seg === '.' || seg === '.git')) {
      throw defaultCreateError('ARTIFACT_PATH_UNAUTHORIZED', '构建产物路径包含非法或受保护的路径段：' + rel)
    }
    let current = realRoot
    for (let i = 0; i < segments.length; i += 1) {
      current = path.join(current, segments[i])
      let st
      try {
        st = fs.lstatSync(current)
      } catch (error) {
        if (error?.code === 'ENOENT') throw defaultCreateError('ARTIFACT_MISSING', '构建产物不存在：' + artifactPath)
        throw defaultCreateError('ARTIFACT_INVALID', '无法读取构建产物：' + String(error?.message ?? error))
      }
      if (st.isSymbolicLink()) {
        throw defaultCreateError('ARTIFACT_PATH_UNAUTHORIZED', '拒绝使用符号链接或经由符号链接父目录访问构建产物：' + segments.slice(0, i + 1).join('/'))
      }
      if (i < segments.length - 1 && !st.isDirectory()) {
        throw defaultCreateError('ARTIFACT_INVALID', '构建产物父路径不是目录：' + segments.slice(0, i + 1).join('/'))
      }
    }
    let realFinal
    try { realFinal = fs.realpathSync(current) } catch (error) {
      if (error?.code === 'ENOENT') throw defaultCreateError('ARTIFACT_MISSING', '构建产物不存在：' + artifactPath)
      throw defaultCreateError('ARTIFACT_INVALID', '无法解析构建产物真实路径：' + String(error?.message ?? error))
    }
    if (realFinal === realRoot || !realFinal.startsWith(realRoot + path.sep)) {
      throw defaultCreateError('ARTIFACT_PATH_UNAUTHORIZED', '构建产物真实路径越出授权目录。')
    }
    return { resolvedPath: realFinal, authorizedRoot: realRoot, relativePath: segments.join('/') }
  }
  throw defaultCreateError('ARTIFACT_PATH_UNAUTHORIZED', '构建产物路径不在已授权工作区或授权产物目录内，拒绝读取或复用。')
}

export function computeArtifactDigest(artifactPath, { authorizedRoots = undefined } = {}) {
  if (!nonEmpty(artifactPath) || artifactPath.includes('\0') || !path.isAbsolute(artifactPath)) {
    throw defaultCreateError('ARTIFACT_INVALID', '构建产物路径必须是绝对路径。')
  }
  if (hasTraversalSegment(artifactPath)) {
    throw defaultCreateError('ARTIFACT_PATH_UNAUTHORIZED', '构建产物路径禁止包含上级目录遍历段（..）：' + artifactPath)
  }
  const auth = authorizedRoots !== undefined
    ? resolveAuthorizedArtifactPath(artifactPath, authorizedRoots)
    : { resolvedPath: artifactPath, authorizedRoot: null }
  const targetPath = auth.resolvedPath
  let stat
  try {
    stat = fs.lstatSync(targetPath)
  } catch (error) {
    if (error?.code === 'ENOENT') throw defaultCreateError('ARTIFACT_MISSING', '构建产物不存在：' + artifactPath)
    throw defaultCreateError('ARTIFACT_INVALID', '无法读取构建产物：' + String(error?.message ?? error))
  }
  if (stat.isSymbolicLink()) {
    throw defaultCreateError('ARTIFACT_INVALID', '拒绝使用符号链接作为构建产物：' + artifactPath)
  }
  if (stat.isFile()) {
    const hash = crypto.createHash('sha256')
    const sizeBytes = hashFileInto(hash, targetPath)
    return { mode: 'file-sha256', digest: 'sha256:' + hash.digest('hex'), sizeBytes, resolvedPath: targetPath, authorizedRoot: auth.authorizedRoot }
  }
  if (stat.isDirectory()) {
    const hash = crypto.createHash('sha256')
    let totalBytes = 0
    const walk = (dir, relBase) => {
      const entries = fs.readdirSync(dir).sort()
      if (entries.length === 0) {
        hash.update(`dir:\0${relBase}\0`)
        return
      }
      for (const name of entries) {
        const full = path.join(dir, name)
        const rel = relBase ? `${relBase}/${name}` : name
        const entryStat = fs.lstatSync(full)
        if (entryStat.isSymbolicLink()) {
          throw defaultCreateError('ARTIFACT_INVALID', '构建产物目录包含符号链接，拒绝校验：' + rel)
        }
        if (entryStat.isDirectory()) {
          walk(full, rel)
        } else if (entryStat.isFile()) {
          hash.update(`file:\0${rel}\0${entryStat.size}\0`)
          totalBytes += hashFileInto(hash, full)
        } else {
          throw defaultCreateError('ARTIFACT_INVALID', '构建产物目录包含非普通文件，拒绝校验：' + rel)
        }
      }
    }
    walk(targetPath, '')
    return { mode: 'dir-sha256', digest: 'sha256:' + hash.digest('hex'), sizeBytes: totalBytes, resolvedPath: targetPath, authorizedRoot: auth.authorizedRoot }
  }
  throw defaultCreateError('ARTIFACT_INVALID', '构建产物必须是普通文件或目录：' + artifactPath)
}

function checkStability(target) {
  const dirty = target?.source?.dirty === true
  const mutable = target?.source?.mutable === true
  const pinnedCommit = nonEmpty(target?.commit)
  const pinnedVersionDigest = nonEmpty(target?.version) && target?.versionKnown === true && nonEmpty(target?.digest)
  if (target?.stable === false) {
    return { ok: false, detail: '受验候选显式标记为不稳定（stable=false）。' }
  }
  if (dirty) {
    return { ok: false, detail: '候选来源存在未提交改动（dirty=true），开发工作区不稳定。' }
  }
  if (mutable && !pinnedCommit && !pinnedVersionDigest) {
    return { ok: false, detail: '候选指向可变分支/引用且缺少固定提交或摘要。' }
  }
  if (!pinnedCommit && !pinnedVersionDigest) {
    return { ok: false, detail: '受验候选缺少固定 commit 或 version+digest，无法保证开发继续时不改变受验对象。' }
  }
  return { ok: true, detail: pinnedCommit ? `已固定提交 ${target.commit.slice(0, 12)}` : `已固定版本与摘要 ${target.version}` }
}

function checkVersion(target, artifact, reasons) {
  if (!artifact) {
    reasons.push('artifact-missing')
    return { ok: false, detail: '未提供可复用的构建产物。' }
  }
  if (target?.versionKnown !== true && !nonEmpty(target?.commit) && !nonEmpty(target?.version)) {
    reasons.push('version-unknown')
    return { ok: false, detail: '受验版本不明，无法复用构建产物。' }
  }
  if (nonEmpty(target?.version)) {
    if (!nonEmpty(artifact.version)) {
      reasons.push('version-missing')
      return { ok: false, detail: '构建产物缺少版本号。' }
    }
    if (artifact.version !== target.version) {
      reasons.push('version-mismatch')
      return { ok: false, detail: `产物版本（${artifact.version}）与目标版本（${target.version}）不一致。` }
    }
  }
  if (nonEmpty(target?.commit)) {
    if (!nonEmpty(artifact.commit)) {
      reasons.push('commit-missing')
      return { ok: false, detail: '构建产物缺少提交哈希。' }
    }
    if (!commitsMatch(target.commit, artifact.commit)) {
      reasons.push('commit-mismatch')
      return { ok: false, detail: `产物提交（${artifact.commit.slice(0, 12)}）与目标提交（${target.commit.slice(0, 12)}）不一致。` }
    }
  }
  return { ok: true, detail: [artifact.version, artifact.commit?.slice(0, 12)].filter(Boolean).join(' / ') }
}

function checkSource(target, artifact, intake, reasons) {
  if (!artifact?.source) {
    reasons.push('source-missing')
    return { ok: false, detail: '构建产物缺少来源元数据（source）。' }
  }
  const expectedRepo = normalizeRepoKey(target?.source?.repoKey ?? intake?.repoKey ?? null)
  const actualRepo = normalizeRepoKey(artifact.source.repoKey ?? null)
  if (expectedRepo) {
    if (!actualRepo) {
      reasons.push('source-missing')
      return { ok: false, detail: '构建产物缺少来源仓库 repoKey。' }
    }
    if (actualRepo !== expectedRepo) {
      reasons.push('source-repo-mismatch')
      return { ok: false, detail: `产物来源仓库（${actualRepo}）与目标仓库（${expectedRepo}）不一致。` }
    }
  }
  for (const field of ['origin', 'ref', 'branch', 'builder', 'workflow', 'buildId', 'url']) {
    if (nonEmpty(target?.source?.[field]) && artifact.source[field] !== target.source[field]) {
      reasons.push('source-mismatch')
      return { ok: false, detail: `产物来源 ${field}（${artifact.source[field] ?? '缺失'}）与要求（${target.source[field]}）不一致。` }
    }
  }
  if (artifact.source.dirty === true) {
    reasons.push('source-dirty')
    return { ok: false, detail: '构建产物来自脏工作区（dirty=true），拒绝复用。' }
  }
  return { ok: true, detail: [actualRepo, artifact.source.origin, artifact.source.ref].filter(Boolean).join(' · ') }
}

function checkConfig(target, artifact, reasons) {
  const expected = target?.config ?? null
  const actual = artifact?.config ?? null
  if (!expected || !actual) {
    reasons.push('config-missing')
    return { ok: false, detail: !actual ? '构建产物缺少构建配置（config），无法核实一致性。' : '未声明目标构建配置（config），无法核实一致性。' }
  }
  const diffs = diffConfigKeys(expected, actual)
  if (diffs.length > 0) {
    reasons.push('config-mismatch')
    return { ok: false, detail: `构建配置不一致（字段：${diffs.join('、')}）。` }
  }
  return { ok: true, detail: '构建配置完全一致' }
}

function findTrustedSignatureReceipt(receipts, { target, artifact, expectedDigest, repoKey }) {
  if (!receipts || !expectedDigest) return null
  const commit = target?.commit ?? artifact?.commit ?? null
  const version = target?.version ?? artifact?.version ?? null
  if (typeof receipts === 'function') {
    let found
    try {
      found = receipts({ target, artifact, digest: expectedDigest, repoKey, commit, version })
    } catch (error) {
      return { error: 'unverified', detail: '宿主已核实产物回执查询异常，待核实：' + String(error?.message ?? error) }
    }
    if (!found || typeof found !== 'object' || typeof found.then === 'function') return null
    if (found.signatureVerified !== true) return null
    let foundDigest
    try { foundDigest = normalizeDigest(found.digest, '回执 digest ') } catch { return null }
    if (foundDigest !== expectedDigest) return null
    if (nonEmpty(found.repoKey) && nonEmpty(repoKey) && normalizeRepoKey(found.repoKey) !== repoKey) return null
    if (nonEmpty(found.commit) && nonEmpty(commit) && !commitsMatch(commit, found.commit)) return null
    if (nonEmpty(found.version) && nonEmpty(version) && found.version !== version) return null
    return { receipt: found }
  }
  if (!Array.isArray(receipts)) return null
  for (const entry of receipts) {
    if (!entry || typeof entry !== 'object' || entry.signatureVerified !== true) continue
    let entryDigest
    try { entryDigest = normalizeDigest(entry.digest, '回执 digest ') } catch { continue }
    if (entryDigest !== expectedDigest) continue
    if (nonEmpty(entry.repoKey) && nonEmpty(repoKey) && normalizeRepoKey(entry.repoKey) !== repoKey) continue
    if (nonEmpty(entry.commit) && nonEmpty(commit) && !commitsMatch(commit, entry.commit)) continue
    if (nonEmpty(entry.version) && nonEmpty(version) && entry.version !== version) continue
    return { receipt: entry }
  }
  return null
}

function checkSignature(target, artifact, reasons, nowMs, verifySignature, {
  verifiedArtifactReceipts = null,
  expectedDigest = null,
  integrityOk = false,
  resolvedPath = null,
  repoKey = null,
} = {}) {
  const req = target?.signatureRequirement ?? (typeof target?.signatureRequired === 'boolean' ? { required: target.signatureRequired } : { required: false })
  const sig = artifact?.signature ?? null
  if (sig?.status && BAD_SIGNATURE_STATUSES.has(sig.status)) {
    reasons.push('signature-invalid')
    return { ok: false, status: 'invalid', mode: 'metadata-reject', detail: `产物签名状态无效（${sig.status}），拒绝复用。` }
  }
  if (sig?.expiresAt && Date.parse(sig.expiresAt) <= nowMs) {
    reasons.push('signature-invalid')
    return { ok: false, status: 'invalid', mode: 'metadata-reject', detail: `产物签名已过期（${sig.expiresAt}），拒绝复用。` }
  }
  if (!req.required) {
    return { ok: true, status: 'not-required', mode: 'none', detail: sig?.signed ? `未强制要求签名（已有状态：${sig.status ?? 'unknown'}）` : '未要求签名' }
  }
  if (artifact?.path && !integrityOk) {
    reasons.push('signature-unverified')
    return { ok: false, status: 'unverified', mode: 'skipped', detail: '构建产物路径或完整性未通过核实，跳过签名核验（待核实）。' }
  }
  if (sig && (sig.signed === false || sig.status === 'unsigned')) {
    reasons.push('signature-missing')
    return { ok: false, status: 'missing', mode: 'metadata-reject', detail: '要求签名但产物未签名。' }
  }
  for (const field of ['signer', 'identity', 'teamId', 'keyId', 'algorithm']) {
    if (sig && nonEmpty(req[field]) && nonEmpty(sig[field]) && sig[field] !== req[field]) {
      reasons.push('signature-identity-mismatch')
      return { ok: false, status: 'invalid', mode: 'metadata-reject', detail: `产物签名 ${field}（${sig[field]}）与要求（${req[field]}）不一致。` }
    }
  }
  if (typeof verifySignature === 'function') {
    let verified
    try {
      verified = verifySignature({ target, artifact, signature: sig, requirement: req, digest: expectedDigest, resolvedPath })
    } catch (error) {
      reasons.push('signature-unverified')
      return { ok: false, status: 'unverified', mode: 'host-verifier', detail: '宿主签名核验器执行异常，签名待核实：' + String(error?.message ?? error) }
    }
    if (!verified || typeof verified !== 'object' || typeof verified.then === 'function') {
      reasons.push('signature-unverified')
      return { ok: false, status: 'unverified', mode: 'host-verifier', detail: '宿主签名核验器未返回同步核验结果，签名待核实。' }
    }
    if (verified.valid === false) {
      reasons.push('signature-invalid')
      return { ok: false, status: 'invalid', mode: 'host-verifier', detail: verified.reason ?? '宿主签名校验未通过。' }
    }
    if (verified.valid !== true) {
      reasons.push('signature-unverified')
      return { ok: false, status: 'unverified', mode: 'host-verifier', detail: verified.reason ?? '宿主签名核验结果不明确，签名待核实。' }
    }
    for (const field of ['signer', 'identity', 'teamId', 'keyId', 'algorithm']) {
      if (!nonEmpty(req[field])) continue
      const actual = nonEmpty(verified[field]) ? verified[field] : (nonEmpty(sig?.[field]) ? sig[field] : null)
      if (nonEmpty(verified[field]) && verified[field] !== req[field]) {
        reasons.push('signature-identity-mismatch')
        return { ok: false, status: 'invalid', mode: 'host-verifier', detail: `宿主验签 ${field}（${verified[field]}）与要求（${req[field]}）不一致。` }
      }
      if (!actual) {
        reasons.push('signature-identity-mismatch')
        return { ok: false, status: 'invalid', mode: 'host-verifier', detail: `宿主验签缺少要求的 ${field}（${req[field]}）。` }
      }
    }
    return { ok: true, status: 'verified', mode: 'host-verifier', detail: '宿主签名核验通过' }
  }
  const receiptMatch = findTrustedSignatureReceipt(verifiedArtifactReceipts, { target, artifact, expectedDigest, repoKey })
  if (receiptMatch?.error) {
    reasons.push('signature-unverified')
    return { ok: false, status: 'unverified', mode: 'host-receipt', detail: receiptMatch.detail }
  }
  if (receiptMatch?.receipt) {
    const receipt = receiptMatch.receipt
    const rSig = receipt.signature && typeof receipt.signature === 'object' ? receipt.signature : {}
    const rStatus = nonEmpty(rSig.status) ? rSig.status.trim().toLowerCase() : null
    if (rStatus && BAD_SIGNATURE_STATUSES.has(rStatus)) {
      reasons.push('signature-invalid')
      return { ok: false, status: 'invalid', mode: 'host-receipt', detail: `已核实产物回执的签名状态无效（${rStatus}）。` }
    }
    const rExpires = rSig.expiresAt ?? receipt.expiresAt ?? null
    if (nonEmpty(rExpires) && (!Number.isFinite(Date.parse(rExpires)) || Date.parse(rExpires) <= nowMs)) {
      reasons.push('signature-invalid')
      return { ok: false, status: 'invalid', mode: 'host-receipt', detail: `已核实产物回执的签名已过期（${rExpires}）。` }
    }
    for (const field of ['signer', 'identity', 'teamId', 'keyId', 'algorithm']) {
      if (!nonEmpty(req[field])) continue
      const attested = nonEmpty(rSig[field]) ? rSig[field] : (nonEmpty(receipt[field]) ? receipt[field] : null)
      if (attested !== req[field]) {
        reasons.push('signature-identity-mismatch')
        return { ok: false, status: 'invalid', mode: 'host-receipt', detail: `已核实产物回执 ${field}（${attested ?? '缺失'}）与要求（${req[field]}）不一致。` }
      }
    }
    const receiptId = nonEmpty(receipt.receiptId) ? receipt.receiptId : (nonEmpty(receipt.id) ? receipt.id : null)
    return { ok: true, status: 'verified', mode: 'host-receipt', ...(receiptId ? { receiptId } : {}), detail: '已匹配宿主核实的产物签名回执' }
  }
  if (!sig) {
    reasons.push('signature-missing')
    return { ok: false, status: 'missing', mode: 'none', detail: '要求签名但产物未签名或缺少签名记录。' }
  }
  reasons.push('signature-unverified')
  return { ok: false, status: 'unverified', mode: 'metadata-only', detail: '要求签名但缺少可信宿主签名核验器或已核实产物回执，签名待核实，拒绝复用（不信任自报 signed/status）。' }
}

function checkIntegrity(target, artifact, reasons, authorizedRoots) {
  const expectedDigest = target?.digest ?? null
  const declaredDigest = artifact?.digest ?? null
  if (expectedDigest && declaredDigest && expectedDigest !== declaredDigest) {
    reasons.push('integrity-mismatch')
    return { ok: false, mode: 'metadata-digest', actualDigest: null, expectedDigest, resolvedPath: null, authorizedRoot: null, detail: '目标摘要与产物声明摘要不一致。' }
  }
  const referenceDigest = expectedDigest ?? declaredDigest
  if (artifact?.path) {
    if (!referenceDigest) {
      reasons.push('integrity-missing')
      return { ok: false, mode: 'none', actualDigest: null, expectedDigest: null, resolvedPath: null, authorizedRoot: null, detail: '缺少预期 SHA-256 摘要，无法核实构建产物完整性。' }
    }
    let measured
    try {
      measured = computeArtifactDigest(artifact.path, { authorizedRoots })
    } catch (error) {
      const code = error?.code === 'ARTIFACT_PATH_UNAUTHORIZED'
        ? 'artifact-path-unauthorized'
        : (error?.code === 'ARTIFACT_MISSING' ? 'artifact-missing' : 'integrity-mismatch')
      reasons.push(code)
      return { ok: false, mode: 'none', actualDigest: null, expectedDigest: referenceDigest, resolvedPath: null, authorizedRoot: null, detail: String(error?.message ?? error) }
    }
    if (artifact.sizeBytes !== undefined && artifact.sizeBytes !== measured.sizeBytes) {
      reasons.push('integrity-mismatch')
      return { ok: false, mode: measured.mode, actualDigest: measured.digest, expectedDigest: referenceDigest, resolvedPath: measured.resolvedPath, authorizedRoot: measured.authorizedRoot, detail: `产物字节数（${measured.sizeBytes}）与声明（${artifact.sizeBytes}）不一致。` }
    }
    if (measured.digest !== referenceDigest) {
      reasons.push('integrity-mismatch')
      return { ok: false, mode: measured.mode, actualDigest: measured.digest, expectedDigest: referenceDigest, resolvedPath: measured.resolvedPath, authorizedRoot: measured.authorizedRoot, detail: '产物实际 SHA-256 与预期摘要不一致。' }
    }
    return { ok: true, mode: measured.mode, actualDigest: measured.digest, expectedDigest: referenceDigest, sizeBytes: measured.sizeBytes, resolvedPath: measured.resolvedPath, authorizedRoot: measured.authorizedRoot, detail: '实际 SHA-256 校验通过' }
  }
  if (!referenceDigest) {
    reasons.push('integrity-missing')
    return { ok: false, mode: 'none', actualDigest: null, expectedDigest: null, resolvedPath: null, authorizedRoot: null, detail: '缺少构建产物 SHA-256 摘要，无法核实完整性。' }
  }
  return { ok: true, mode: 'metadata-digest', actualDigest: null, expectedDigest: referenceDigest, resolvedPath: null, authorizedRoot: null, detail: '元数据摘要一致（未读取本地文件字节）' }
}

function isActiveExecution(row, currentRecordId) {
  if (!row || (currentRecordId && row.id === currentRecordId)) return false
  const lastSeat = Array.isArray(row.seats) ? row.seats.at(-1) : null
  if (lastSeat?.status === 'held') return true
  return ACTIVE_EXECUTION_STATUS.has(row.status)
}

function resolveIsolation({
  target,
  candidateKey,
  reuse,
  stabilityOk,
  executionStore,
  recordId,
  intake,
  outputRoot,
  stateDir,
  repoWorkspacePath,
}) {
  const isoSpec = target?.outputIsolation ?? null
  const sharedOutputKey = nonEmpty(isoSpec?.sharedOutputKey) ? isoSpec.sharedOutputKey : null
  const required = isoSpec?.required === true || Boolean(sharedOutputKey) || isoSpec?.possible === false || !reuse
  if (!required) {
    return {
      required: false,
      isolated: false,
      outputDir: null,
      conflict: false,
      conflictWith: [],
      fallbackToWorktree: false,
      reason: null,
      sharedOutputKey: null,
    }
  }
  if (isoSpec?.possible === false) {
    return {
      required: true,
      isolated: false,
      outputDir: null,
      conflict: true,
      conflictWith: [],
      fallbackToWorktree: true,
      reason: 'output-isolation-impossible',
      sharedOutputKey,
      detail: isoSpec.reason ?? '构建或验证工具无法隔离输出目录，需分配独立工作树环境。',
    }
  }
  if (!stabilityOk && !reuse) {
    return {
      required: true,
      isolated: false,
      outputDir: null,
      conflict: false,
      conflictWith: [],
      fallbackToWorktree: true,
      reason: 'candidate-unstable',
      sharedOutputKey,
      detail: '受验候选不稳定，不能直接读取共享工作区。',
    }
  }
  const active = typeof executionStore?.list === 'function'
    ? executionStore.list().filter(row => isActiveExecution(row, recordId))
    : []
  if (sharedOutputKey) {
    const conflicts = active
      .filter(row => row.candidateResolution?.isolation?.sharedOutputKey === sharedOutputKey)
      .map(row => row.issueKey)
    if (conflicts.length > 0) {
      return {
        required: true,
        isolated: false,
        outputDir: null,
        conflict: true,
        conflictWith: conflicts,
        fallbackToWorktree: true,
        reason: 'output-isolation-conflict',
        sharedOutputKey,
        detail: `共享输出键 ${sharedOutputKey} 正被 ${conflicts.join('、')} 占用，无法隔离输出冲突。`,
      }
    }
  }
  const rootBase = nonEmpty(outputRoot)
    ? outputRoot
    : (nonEmpty(stateDir) ? path.join(stateDir, 'candidate-outputs') : null)
  if (!rootBase) {
    return {
      required: true,
      isolated: false,
      outputDir: null,
      conflict: true,
      conflictWith: [],
      fallbackToWorktree: true,
      reason: 'output-isolation-unavailable',
      sharedOutputKey,
      detail: '缺少宿主管理的隔离输出根目录（stateDir/outputRoot）。',
    }
  }
  const resolvedRoot = comparablePath(rootBase)
  const resolvedRepo = nonEmpty(repoWorkspacePath) ? comparablePath(repoWorkspacePath) : null
  if (resolvedRepo && isInsideDir(resolvedRoot, resolvedRepo)) {
    return {
      required: true,
      isolated: false,
      outputDir: null,
      conflict: true,
      conflictWith: [],
      fallbackToWorktree: true,
      reason: 'output-isolation-unavailable',
      sharedOutputKey,
      detail: '隔离输出根目录不能位于共享仓库工作区内。',
    }
  }
  const execIdentity = recordId ?? `${intake?.repoKey ?? 'unknown'}#${intake?.number ?? 0}`
  const profileTag = nonEmpty(isoSpec?.profile) ? '-' + shortHash(isoSpec.profile, 6) : ''
  const outputDir = path.join(resolvedRoot, `${candidateKey}-${shortHash(execIdentity, 10)}${profileTag}`)
  const pathConflicts = active
    .filter(row => row.candidateResolution?.isolation?.outputDir && comparablePath(row.candidateResolution.isolation.outputDir) === outputDir)
    .map(row => row.issueKey)
  if (pathConflicts.length > 0 || !isInsideDir(outputDir, resolvedRoot)) {
    return {
      required: true,
      isolated: false,
      outputDir: null,
      conflict: true,
      conflictWith: pathConflicts,
      fallbackToWorktree: true,
      reason: 'output-isolation-conflict',
      sharedOutputKey,
      detail: '目标隔离输出目录发生冲突。',
    }
  }
  fs.mkdirSync(outputDir, { recursive: true })
  return {
    required: true,
    isolated: true,
    outputDir,
    conflict: false,
    conflictWith: [],
    fallbackToWorktree: false,
    reason: null,
    sharedOutputKey,
  }
}

export function evaluateCandidateArtifact({
  target,
  intake = null,
  space = null,
  executionStore = null,
  recordId = null,
  stateDir = null,
  outputRoot = null,
  repoWorkspacePath = null,
  artifactRoots = null,
  nowMs = Date.now(),
  verifySignature = null,
  verifiedArtifactReceipts = null,
}) {
  const repoKey = normalizeRepoKey(target?.source?.repoKey ?? intake?.repoKey ?? space?.repo?.repoKey ?? null)
  const candidateKey = computeCandidateKey({ repoKey, target })
  const reasons = []
  const cleanBuildRequested = target?.cleanBuild === true
  const cleanBuildCheck = cleanBuildRequested
    ? { ok: false, detail: '明确要求干净构建（cleanBuild=true），不复用已有构建产物。' }
    : { ok: true, detail: '允许复用符合条件的已有构建产物。' }
  if (cleanBuildRequested) reasons.push('clean-build-requested')

  const stabilityCheck = checkStability(target)
  const artifact = target?.artifact ?? null
  const versionCheck = checkVersion(target, artifact, reasons)
  const sourceCheck = checkSource(target, artifact, intake, reasons)
  const configCheck = checkConfig(target, artifact, reasons)
  const authorizedRoots = resolveAuthorizedArtifactRoots({ repoWorkspacePath, artifactRoots, outputRoot, stateDir })
  const integrityCheck = checkIntegrity(target, artifact, reasons, authorizedRoots)
  const sigDigest = artifact?.path
    ? (integrityCheck.ok ? integrityCheck.actualDigest : null)
    : (integrityCheck.expectedDigest ?? null)
  const signatureCheck = checkSignature(target, artifact, reasons, nowMs, verifySignature, {
    verifiedArtifactReceipts,
    expectedDigest: sigDigest,
    integrityOk: integrityCheck.ok,
    resolvedPath: integrityCheck.resolvedPath ?? null,
    repoKey,
  })

  const artifactValid = !cleanBuildRequested
    && versionCheck.ok
    && sourceCheck.ok
    && configCheck.ok
    && signatureCheck.ok
    && integrityCheck.ok

  // A verified immutable artifact can still be reused even if the live repo workspace moved/got dirty.
  const stable = stabilityCheck.ok || (artifactValid && integrityCheck.mode !== 'none' && nonEmpty(artifact?.commit ?? target?.commit))
  if (!stable && !reasons.includes('candidate-unstable')) reasons.unshift('candidate-unstable')

  const isolation = resolveIsolation({
    target,
    candidateKey,
    reuse: artifactValid,
    stabilityOk: stabilityCheck.ok,
    executionStore,
    recordId,
    intake,
    outputRoot,
    stateDir,
    repoWorkspacePath,
  })

  const startPoint = nonEmpty(target?.commit) ? target.commit : (nonEmpty(artifact?.commit) ? artifact.commit : null)
  let decision
  let reason
  if (isolation.fallbackToWorktree) {
    decision = 'allocate-worktree'
    reason = isolation.reason ?? (reasons[0] ?? 'output-isolation-conflict')
  } else if (artifactValid) {
    decision = 'reuse-artifact'
    reason = 'reused'
  } else {
    decision = 'rebuild-isolated'
    reason = reasons[0] ?? 'artifact-missing'
  }

  return {
    candidateKey,
    stable,
    stabilityReason: stabilityCheck.ok ? null : stabilityCheck.detail,
    reuse: artifactValid && !isolation.fallbackToWorktree,
    decision,
    reason,
    reasons: isolation.fallbackToWorktree && !reasons.includes(reason) ? [reason, ...reasons] : reasons,
    startPoint,
    checks: {
      cleanBuild: cleanBuildCheck,
      stability: stabilityCheck,
      version: versionCheck,
      source: sourceCheck,
      config: configCheck,
      signature: signatureCheck,
      integrity: integrityCheck,
    },
    artifact: artifact
      ? {
          path: artifact.path ?? null,
          authorizedRoot: integrityCheck.authorizedRoot ?? null,
          digest: integrityCheck.actualDigest ?? artifact.digest ?? null,
          version: artifact.version ?? null,
          commit: artifact.commit ?? null,
          buildId: artifact.buildId ?? null,
        }
      : null,
    isolation,
  }
}

export function candidateSummary(resolution) {
  if (!resolution || typeof resolution !== 'object') return null
  return {
    candidateKey: resolution.candidateKey ?? null,
    stable: resolution.stable === true,
    reused: resolution.reuse === true,
    decision: resolution.decision ?? null,
    reason: resolution.reason ?? null,
    artifactDigest: resolution.artifact?.digest ?? null,
    artifactVersion: resolution.artifact?.version ?? null,
    artifactCommit: resolution.artifact?.commit ?? null,
    integrityMode: resolution.checks?.integrity?.mode ?? 'none',
    signatureStatus: resolution.checks?.signature?.status ?? null,
    signatureMode: resolution.checks?.signature?.mode ?? null,
    outputDir: resolution.isolation?.outputDir ?? null,
    isolated: resolution.isolation?.isolated === true,
    fallbackToWorktree: resolution.isolation?.fallbackToWorktree === true,
  }
}

export function verifyCandidateArtifactUnchanged(resolution, { authorizedRoots = undefined, createError = defaultCreateError } = {}) {
  if (!resolution || resolution.reuse !== true) return
  const mode = resolution.checks?.integrity?.mode
  const artifactPath = resolution.artifact?.path
  const expectedDigest = resolution.artifact?.digest ?? resolution.checks?.integrity?.expectedDigest
  if ((mode !== 'file-sha256' && mode !== 'dir-sha256') || !artifactPath || !expectedDigest) return
  const effectiveRoots = Array.isArray(authorizedRoots)
    ? authorizedRoots
    : (nonEmpty(resolution.artifact?.authorizedRoot) ? [resolution.artifact.authorizedRoot] : [])
  let measured
  try {
    measured = computeArtifactDigest(artifactPath, { authorizedRoots: effectiveRoots })
  } catch (error) {
    throw makeError('CANDIDATE_MUTATED', `受验构建产物在验证期间失效或不可读取，拒绝采信：${String(error?.message ?? error)}`, createError)
  }
  if (measured.digest !== expectedDigest) {
    throw makeError('CANDIDATE_MUTATED', `受验构建产物 SHA-256 在验证期间发生变化（预期 ${expectedDigest.slice(0, 19)}…，实际 ${measured.digest.slice(0, 19)}…），拒绝采信。`, createError)
  }
}

export function verifyCandidateStateForRecovery({
  record,
  intake = null,
  space = null,
  executionStore = null,
  stateDir = null,
  outputRoot = null,
  repoWorkspacePath = null,
  artifactRoots = null,
  verifySignature = null,
  verifiedArtifactReceipts = null,
  execTarget = null,
  intakeTarget = null,
  createError = defaultCreateError,
} = {}) {
  const prior = record?.candidateResolution ?? null
  if (execTarget && intakeTarget) {
    assertCandidateTargetCompatible(execTarget, intakeTarget, { createError })
    if (execTarget.environment !== null && intakeTarget.environment !== null
      && !isDeepStrictEqual(execTarget.environment, intakeTarget.environment)) {
      throw makeError('SUBJECT_MISMATCH', '受验环境与原执行记录不一致，拒绝自动复用或恢复。', createError)
    }
    if (!isDeepStrictEqual(execTarget.signatureRequirement ?? null, intakeTarget.signatureRequirement ?? null)
      || Boolean(execTarget.signatureRequired) !== Boolean(intakeTarget.signatureRequired)) {
      throw makeError('SUBJECT_MISMATCH', '受验签名要求与原执行记录不一致，拒绝自动复用或恢复。', createError)
    }
    if (!isDeepStrictEqual(execTarget.artifact ?? null, intakeTarget.artifact ?? null)) {
      throw makeError('SUBJECT_MISMATCH', '受验构建产物定义与原执行记录不一致，拒绝自动复用或恢复。', createError)
    }
    if (intakeTarget.cleanBuild === true && execTarget.cleanBuild !== true) {
      throw makeError('CANDIDATE_MUTATED', '工单已要求干净构建（cleanBuild=true），不能自动复用或恢复旧产物执行。', createError)
    }
  }
  const effectiveTarget = execTarget ?? intakeTarget ?? null
  if (!prior && !(effectiveTarget && hasCandidateArtifactSpec(effectiveTarget))) return null
  const authorizedRoots = resolveAuthorizedArtifactRoots({ repoWorkspacePath, artifactRoots, outputRoot, stateDir })
  if (prior) {
    verifyCandidateArtifactUnchanged(prior, { authorizedRoots, createError })
  }
  if (!effectiveTarget || !hasCandidateArtifactSpec(effectiveTarget)) {
    return prior
      ? {
          candidateKey: prior.candidateKey ?? null,
          artifactDigest: prior.artifact?.digest ?? null,
          signatureStatus: prior.checks?.signature?.status ?? null,
          reuse: prior.reuse === true,
        }
      : null
  }
  const rechecked = evaluateCandidateArtifact({
    target: effectiveTarget,
    intake,
    space,
    executionStore,
    recordId: record?.id ?? null,
    stateDir,
    outputRoot,
    repoWorkspacePath,
    artifactRoots,
    verifySignature,
    verifiedArtifactReceipts,
  })
  if (prior) {
    if (prior.candidateKey && rechecked.candidateKey !== prior.candidateKey) {
      throw makeError('SUBJECT_MISMATCH', `受验候选标识已漂移（原 ${prior.candidateKey}，现 ${rechecked.candidateKey}），拒绝自动复用或恢复。`, createError)
    }
    const priorDigest = prior.artifact?.digest ?? null
    const recheckedDigest = rechecked.artifact?.digest ?? null
    const priorSig = prior.checks?.signature?.status ?? null
    const recheckedSig = rechecked.checks?.signature?.status ?? null
    if (prior.reuse === true) {
      if (rechecked.reuse !== true) {
        const detail = rechecked.checks?.signature?.ok === false
          ? rechecked.checks.signature.detail
          : (rechecked.checks?.integrity?.ok === false ? rechecked.checks.integrity.detail : (rechecked.reason ?? '不再满足复用条件'))
        throw makeError('CANDIDATE_MUTATED', `原受验产物已不再满足复用条件（${detail}），拒绝自动复用或恢复。`, createError)
      }
      if (priorDigest !== recheckedDigest) {
        throw makeError('CANDIDATE_MUTATED', '原受验构建产物摘要已变化，拒绝自动复用或恢复。', createError)
      }
      if (priorSig !== recheckedSig) {
        throw makeError('CANDIDATE_MUTATED', `原受验产物签名核验状态已变化（原 ${priorSig ?? '无'}，现 ${recheckedSig ?? '无'}），拒绝自动复用或恢复。`, createError)
      }
    } else if (priorSig === 'verified' && rechecked.checks?.signature?.ok === false) {
      throw makeError('CANDIDATE_MUTATED', `原受验产物签名核验已失效（${rechecked.checks.signature.detail}），拒绝自动恢复。`, createError)
    }
  }
  return {
    candidateKey: rechecked.candidateKey ?? null,
    artifactDigest: rechecked.artifact?.digest ?? null,
    signatureStatus: rechecked.checks?.signature?.status ?? null,
    reuse: rechecked.reuse === true,
  }
}

export function assertCandidateTargetCompatible(assigned, submitted, { createError = defaultCreateError } = {}) {
  if (!assigned || !submitted) return
  if (assigned.source?.repoKey && submitted.source?.repoKey && normalizeRepoKey(assigned.source.repoKey) !== normalizeRepoKey(submitted.source.repoKey)) {
    throw makeError('SUBJECT_MISMATCH', `提交的候选来源仓库（${submitted.source.repoKey}）与交办对象（${assigned.source.repoKey}）不一致，拒绝采信错配来源。`, createError)
  }
  if (assigned.config && submitted.config) {
    const diffs = diffConfigKeys(assigned.config, submitted.config)
    if (diffs.length > 0) {
      throw makeError('SUBJECT_MISMATCH', `提交的构建配置（${diffs.join('、')}）与交办对象不一致，拒绝采信错配来源。`, createError)
    }
  }
}

export function candidateNoticeLines(resolution) {
  if (!resolution || typeof resolution !== 'object') return []
  const decision = resolution.decision ?? (resolution.reused ? 'reuse-artifact' : 'rebuild-isolated')
  const reason = resolution.reason ?? (resolution.reused ? 'reused' : '')
  const lines = [
    `- 稳定候选：${resolution.candidateKey ?? '未知'}（决策 ${decision}${reason ? ' · ' + reason : ''}，稳定=${resolution.stable === true ? '是' : '否'}）`,
  ]
  const digest = resolution.artifact?.digest ?? resolution.artifactDigest ?? null
  const artifactPath = resolution.artifact?.path ?? null
  if (digest || artifactPath) {
    lines.push(`- 构建产物：${[artifactPath, digest ? digest.slice(0, 19) + '…' : null].filter(Boolean).join(' · ')}`)
  }
  if (resolution.checks?.signature?.status === 'unverified') {
    lines.push(`- 签名待核实：${resolution.checks.signature.detail}`)
  }
  const outputDir = resolution.isolation?.outputDir ?? resolution.outputDir ?? null
  if (outputDir) {
    lines.push(`- 隔离输出目录：${outputDir}`)
  }
  if (resolution.isolation?.fallbackToWorktree || resolution.fallbackToWorktree) {
    const conflicts = (resolution.isolation?.conflictWith ?? []).join('、')
    lines.push(`- 独立环境：已回退分配隔离工作树${conflicts ? '（冲突方：' + conflicts + '）' : ''}`)
  }
  return lines
}
