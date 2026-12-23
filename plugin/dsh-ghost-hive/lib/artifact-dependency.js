import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { sanitizeRemoteUrl } from './inspect.js'

// Artifact-backed dependency release for Ghost-Hive (T17). An upstream issue publishes a
// consumable contract as a real file plus an explicit declaration; a downstream issue states
// which version it needs. A closed upstream issue or a passing self-test is never enough.

const DECLARATION_RE = /^\s*Hive-Artifact\s*:\s*(.+?)\s*$/i
const REQUIREMENT_RE = /^\s*Hive-Requires\s*:\s*(.+?)\s*$/i
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/
const VERSION_RE = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?$/
const DIGEST_RE = /^(?:sha256:)?([0-9a-fA-F]{64})$/
const DEPENDENCY_REF_RE = /^(?:github\.com\/)?([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9_.-]+)#(\d+)$/i
const REQUIREMENT_ITEM_RE = /^([^@\s]+)@([^#\s]+)(?:#([^\s]+))?$/
const FENCE_RE = /^\s*(`{3,}|~{3,})/
const MAX_ARTIFACT_BYTES = 256 * 1024

function parseVersion(value) {
  const match = VERSION_RE.exec(String(value ?? '').trim())
  if (!match) return null
  return {
    numbers: [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)],
    prerelease: match[4] ?? null,
  }
}

/** Compare dotted versions. Returns -1/0/1, or null when either side is invalid. */
export function compareVersions(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (!a || !b) return null
  for (let index = 0; index < 3; index++) {
    if (a.numbers[index] !== b.numbers[index]) return a.numbers[index] < b.numbers[index] ? -1 : 1
  }
  if (a.prerelease === b.prerelease) return 0
  if (a.prerelease === null) return 1
  if (b.prerelease === null) return -1
  return a.prerelease < b.prerelease ? -1 : 1
}

function dependencyKeyOf(text) {
  const match = DEPENDENCY_REF_RE.exec(String(text ?? '').trim())
  if (!match) return null
  return 'github.com/' + match[1].toLowerCase() + '/' + match[2].toLowerCase() + '#' + match[3]
}

function parseFields(text) {
  const fields = {}
  const bad = []
  for (const token of String(text ?? '').split(/\s+/).filter(Boolean)) {
    const index = token.indexOf('=')
    if (index <= 0) { bad.push(token); continue }
    fields[token.slice(0, index).toLowerCase()] = token.slice(index + 1)
  }
  return { fields, bad }
}

function validateDeclaration(fields, bad) {
  const errors = []
  if (bad.length) errors.push('无法解析的字段：' + bad.join(' '))
  if (!fields.name || !NAME_RE.test(fields.name)) errors.push('name 缺失或格式无效')
  if (!fields.path) errors.push('path 缺失')
  else if (path.isAbsolute(fields.path) || fields.path.split(/[\\/]+/).includes('..')) errors.push('path 必须是工作区内相对路径')
  if (!fields.digest || !DIGEST_RE.test(fields.digest)) errors.push('digest 必须是 sha256:<64 位十六进制>')
  if (fields.expires && Number.isNaN(Date.parse(fields.expires))) errors.push('expires 不是有效时间')
  if (fields.evidence && !/^https?:\/\//i.test(fields.evidence)) errors.push('evidence 必须是 http(s) 链接')
  return errors
}

/** Parse Hive-Artifact / Hive-Requires lines from a full issue body. */
export function parseArtifactMetadata(body) {
  const declarations = []
  const requirements = []
  const errors = []
  let fence = null
  for (const line of String(body ?? '').split(/\r?\n/)) {
    const fenceMatch = FENCE_RE.exec(line)
    if (fenceMatch) {
      const marker = fenceMatch[1][0]
      if (!fence) fence = marker
      else if (fence === marker) fence = null
      continue
    }
    if (fence) continue
    const declaration = DECLARATION_RE.exec(line)
    if (declaration) {
      const { fields, bad } = parseFields(declaration[1])
      const problems = validateDeclaration(fields, bad)
      declarations.push({
        name: fields.name ?? null,
        path: fields.path ?? null,
        digest: fields.digest ? (DIGEST_RE.exec(fields.digest)?.[1].toLowerCase() ?? null) : null,
        evidence: fields.evidence ? sanitizeRemoteUrl(fields.evidence) : null,
        expires: fields.expires ?? null,
        error: problems.length ? problems.join('；') : null,
      })
      if (problems.length) errors.push('Hive-Artifact ' + (fields.name ?? '?') + '：' + problems.join('；'))
      continue
    }
    const requirement = REQUIREMENT_RE.exec(line)
    if (!requirement) continue
    for (const entry of requirement[1].split(',').map(part => part.trim()).filter(Boolean)) {
      const [reference, artifact] = entry.split(/\s+/)
      const dependencyKey = dependencyKeyOf(reference)
      const item = artifact ? REQUIREMENT_ITEM_RE.exec(artifact) : null
      const problems = []
      if (!dependencyKey) problems.push('前置引用需为 owner/repo#N')
      if (!item) problems.push('产物需为 name@version 或 name@version#export')
      if (item && !NAME_RE.test(item[1])) problems.push('产物名称格式无效')
      if (item && !parseVersion(item[2])) problems.push('版本格式无效')
      requirements.push({
        dependencyKey,
        name: item?.[1] ?? null,
        version: item?.[2] ?? null,
        export: item?.[3] ?? null,
        error: problems.length ? problems.join('；') : null,
      })
      if (problems.length) errors.push('Hive-Requires ' + entry + '：' + problems.join('；'))
    }
  }
  return { declarations, requirements, errors }
}

function sha256Of(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

function substantiveBody(body) {
  const kept = []
  let fence = null
  for (const raw of String(body ?? '').split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '')
    const fenceMatch = FENCE_RE.exec(line)
    if (fenceMatch) {
      const marker = fenceMatch[1][0]
      if (!fence) fence = marker
      else if (fence === marker) fence = null
      kept.push(line)
      continue
    }
    // Only real declaration lines are excluded; fenced examples stay part of the content.
    if (!fence && DECLARATION_RE.test(line)) continue
    kept.push(line)
  }
  return kept.join('\n').trim()
}

/**
 * Stable digest of an issue's substantive content: title plus body with explicit Hive-Artifact
 * declaration lines removed. Publishing the declaration later does not change it, so an artifact
 * can be produced first and the declaration edited into the issue afterwards.
 */
export function dependencyContentDigest({ title = '', body = '' } = {}) {
  return sha256Of(Buffer.from(String(title).trim() + '\n\n' + substantiveBody(body), 'utf8'))
}

/** Read and verify one declared artifact inside the bound workspace. */
function readArtifactManifest({ repoPath, declaration }) {
  let root
  try { root = fs.realpathSync(path.resolve(repoPath)) } catch { return { error: '绑定工作区不可用' } }
  const candidate = path.resolve(root, declaration.path)
  if (candidate === root || !candidate.startsWith(root + path.sep)) return { error: '产物路径越出绑定工作区' }
  const relative = path.relative(root, candidate)
  if (relative.split(path.sep).some(segment => segment.startsWith('.'))) {
    return { error: '产物路径包含隐藏或敏感元数据目录' }
  }
  let stat
  try { stat = fs.lstatSync(candidate) } catch { return { error: '产物文件不可用：' + declaration.path } }
  if (stat.isSymbolicLink()) return { error: '产物不能是符号链接' }
  if (!stat.isFile()) return { error: '产物必须是普通文件' }
  if (stat.size > MAX_ARTIFACT_BYTES) return { error: '产物超过大小上限（' + MAX_ARTIFACT_BYTES + ' 字节）' }
  let real
  try { real = fs.realpathSync(candidate) } catch { return { error: '产物文件不可用：' + declaration.path } }
  if (!real.startsWith(root + path.sep)) return { error: '产物真实路径越出绑定工作区' }
  let fd
  try { fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)) } catch { return { error: '产物文件不可读：' + declaration.path } }
  let buffer
  try {
    const opened = fs.fstatSync(fd)
    if (!opened.isFile()) return { error: '产物必须是普通文件' }
    if (opened.size > MAX_ARTIFACT_BYTES) return { error: '产物超过大小上限（' + MAX_ARTIFACT_BYTES + ' 字节）' }
    buffer = fs.readFileSync(fd)
  } catch {
    return { error: '产物文件读取失败：' + declaration.path }
  } finally {
    fs.closeSync(fd)
  }
  const digest = sha256Of(buffer)
  if (digest !== declaration.digest) return { error: '产物摘要不匹配（声明 sha256:' + String(declaration.digest).slice(0, 12) + '…，实际 sha256:' + digest.slice(0, 12) + '…）', digest }
  let manifest
  try { manifest = JSON.parse(buffer.toString('utf8')) } catch { return { error: '产物不是有效 JSON 契约', digest } }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return { error: '产物契约必须是 JSON 对象', digest }
  return { manifest, digest, path: candidate }
}

function labelOf(issue) {
  return (issue?.repoKey ?? '归属不明') + (issue?.number ? '#' + issue.number : '')
}

function evaluateOne({ dependency, repoPath, requirement, now, blockers, expectedIdentity = null }) {
  const blockerBaseline = blockers.length
  const artifact = {
    name: requirement.name,
    requiredVersion: requirement.version,
    requiredExport: requirement.export ?? null,
    availableVersion: null,
    path: null,
    evidence: null,
    expires: null,
    sourceContentDigest: null,
    digestVerified: false,
    iterationVerified: null,
    revisionVerified: null,
    exportVerified: null,
    status: 'waiting',
  }
  const declarations = Array.isArray(dependency.artifactDeclarations) ? dependency.artifactDeclarations : []
  const declaration = declarations.find(item => item.name === requirement.name)
  if (!declaration) {
    blockers.push('前置 ' + labelOf(dependency) + ' 未声明产物 ' + requirement.name + '（仅有自测或已关闭不足以放行）')
    artifact.status = 'missing'
    return artifact
  }
  artifact.path = declaration.path
  artifact.evidence = declaration.evidence
  artifact.expires = declaration.expires
  if (declaration.error) {
    blockers.push('前置 ' + labelOf(dependency) + ' 产物 ' + requirement.name + ' 声明无效：' + declaration.error)
    artifact.status = 'invalid'
    return artifact
  }
  const read = readArtifactManifest({ repoPath, declaration })
  if (read.error) {
    blockers.push('前置 ' + labelOf(dependency) + ' 产物 ' + requirement.name + '：' + read.error)
    artifact.status = 'unusable'
    return artifact
  }
  const { manifest } = read
  artifact.digestVerified = true
  artifact.availableVersion = typeof manifest.version === 'string' ? manifest.version : null
  const availableExports = Array.isArray(manifest.exports) ? manifest.exports.filter(item => typeof item === 'string') : []
  artifact.sourceContentDigest = typeof manifest.sourceContentDigest === 'string' ? manifest.sourceContentDigest.toLowerCase() : null
  if (expectedIdentity) {
    // A result produced under an older iteration or requirement revision is never reused.
    const manifestIteration = typeof manifest.iterationKey === 'string' ? manifest.iterationKey : null
    const manifestRevision = Number.isSafeInteger(manifest.requirementRevision) ? manifest.requirementRevision : null
    artifact.iterationVerified = manifestIteration !== null && manifestIteration === expectedIdentity.iterationKey
    artifact.revisionVerified = manifestRevision !== null && manifestRevision >= expectedIdentity.requirementRevision
    if (!artifact.iterationVerified) blockers.push('产物 ' + requirement.name + ' 未声明或不属于当前迭代 ' + expectedIdentity.iterationKey + '（旧成果不放行）')
    if (!artifact.revisionVerified) blockers.push('产物 ' + requirement.name + ' 的要求版本 ' + (manifestRevision ?? '未知') + ' 低于当前第 ' + expectedIdentity.requirementRevision + ' 版（旧成果不放行）')
  }
  if (!artifact.expires && typeof manifest.expiresAt === 'string') artifact.expires = manifest.expiresAt
  if (manifest.name !== requirement.name) blockers.push('产物契约名称不匹配：需要 ' + requirement.name + '，文件声明 ' + String(manifest.name ?? '无'))
  const comparison = compareVersions(artifact.availableVersion, requirement.version)
  if (comparison === null) blockers.push('产物 ' + requirement.name + ' 版本无效：需要 >= ' + requirement.version + '，可用 ' + (artifact.availableVersion ?? '未知'))
  else if (comparison < 0) blockers.push('产物 ' + requirement.name + ' 版本不足：需要 >= ' + requirement.version + '，可用 ' + artifact.availableVersion)
  if (requirement.export) {
    artifact.exportVerified = availableExports.includes(requirement.export)
    if (!artifact.exportVerified) blockers.push('产物 ' + requirement.name + ' 未提供所需接口 ' + requirement.export)
  }
  if (artifact.expires) {
    const expiry = Date.parse(artifact.expires)
    if (Number.isNaN(expiry)) blockers.push('产物 ' + requirement.name + ' 的过期时间无效：' + artifact.expires)
    else if (now.getTime() > expiry) blockers.push('产物 ' + requirement.name + ' 证据已过期（expires ' + artifact.expires + '）')
  }
  if (!artifact.sourceContentDigest) {
    blockers.push('产物 ' + requirement.name + ' 未记录来源内容版本（sourceContentDigest），无法排除过期')
  } else if (!dependency.contentDigest) {
    blockers.push('无法计算上游 ' + labelOf(dependency) + ' 的实质内容摘要，不能核对产物是否过期')
  } else if (artifact.sourceContentDigest !== dependency.contentDigest) {
    blockers.push('产物 ' + requirement.name + ' 证据过期：上游 ' + labelOf(dependency) + ' 的实质内容已变化（产物记录 ' + artifact.sourceContentDigest.slice(0, 12) + '…，当前 ' + dependency.contentDigest.slice(0, 12) + '…）')
  }
  artifact.status = blockers.length === blockerBaseline ? 'ready' : 'waiting'
  return artifact
}

/**
 * Evaluate artifact release for a taken-over item's blockedBy list.
 * dependencies: [{ issue, repoPath?, repoMissing? }]
 * requirements: parsed Hive-Requires entries from the downstream issue body.
 */
export function evaluateArtifactSet({ dependencies, requirements, now = new Date(), identityByKey = null }) {
  const byKey = new Map(dependencies.filter(entry => entry.issue?.key).map(entry => [entry.issue.key, entry]))
  const requirementsByKey = new Map()
  const unresolved = []
  for (const requirement of requirements) {
    if (requirement.error) { unresolved.push({ ...requirement, blocker: '所需产物声明无效：' + requirement.error }); continue }
    if (!byKey.has(requirement.dependencyKey)) {
      unresolved.push({ ...requirement, blocker: '所需产物 ' + requirement.name + '@' + requirement.version + ' 指向的前置 ' + requirement.dependencyKey + ' 不在本单前置列表中' })
      continue
    }
    if (!requirementsByKey.has(requirement.dependencyKey)) requirementsByKey.set(requirement.dependencyKey, [])
    requirementsByKey.get(requirement.dependencyKey).push(requirement)
  }
  const details = []
  for (const entry of dependencies) {
    const issue = entry.issue
    const detail = {
      key: issue?.key ?? null,
      repoKey: issue?.repoKey ?? null,
      number: issue?.number ?? null,
      title: issue?.title ?? null,
      state: issue?.state ?? null,
      url: issue?.url ?? null,
      status: 'waiting',
      requirements: [],
      artifacts: [],
      blockers: [],
    }
    if (!issue?.key) { detail.status = 'unknown'; details.push(detail); continue }
    if (entry.repoMissing) {
      detail.status = 'unknown'
      detail.blockers.push('前置 ' + labelOf(issue) + ' 的目标仓未绑定到当前空间，无法核对产物')
      details.push(detail)
      continue
    }
    const own = requirementsByKey.get(issue.key) ?? []
    detail.requirements = own.map(item => ({ name: item.name, version: item.version, export: item.export ?? null }))
    if (own.length === 0) detail.blockers.push('前置 ' + labelOf(issue) + ' 未声明所需产物版本（Hive-Requires）')
    for (const requirement of own) {
      detail.artifacts.push(evaluateOne({ dependency: issue, repoPath: entry.repoPath, requirement, now, blockers: detail.blockers, expectedIdentity: identityByKey?.[issue.key] ?? null }))
    }
    detail.status = detail.blockers.length === 0 ? 'ready' : 'waiting'
    details.push(detail)
  }
  return { details, unresolved }
}

export function dependencyBlockersOf(result) {
  const blockers = []
  for (const detail of result.details) for (const blocker of detail.blockers) blockers.push(blocker)
  for (const item of result.unresolved) blockers.push(item.blocker)
  return blockers
}
