import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { sanitizeRemoteUrl } from './inspect.js'
import { conditionFingerprint, closureFingerprint } from './artifact/dependency-verification.js'

// Dependency release for Ghost-Hive: native blockedBy waits for the original issue's real
// delivery evidence. Artifact contracts (Hive-Artifact/Hive-Requires) prove interface or
// version conditions; merge conditions need a merged PR on the required branch, and plain
// completion needs a completed closure. Self-tests or cancelled/unknown closures never suffice.

const DECLARATION_RE = /^\s*Hive-Artifact\s*:\s*(.+?)\s*$/i
const REQUIREMENT_RE = /^\s*Hive-Requires\s*:\s*(.+?)\s*$/i
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/
const VERSION_RE = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?$/
const DIGEST_RE = /^(?:sha256:)?([0-9a-fA-F]{64})$/
const DEPENDENCY_REF_RE = /^(?:github\.com\/)?([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9_.-]+)#(\d+)$/i
const REQUIREMENT_ITEM_RE = /^([^@\s]+)@([^#\s]+)(?:#([^\s]+))?$/
const FENCE_RE = /^\s*(`{3,}|~{3,})/
const MAX_ARTIFACT_BYTES = 256 * 1024
const CONDITION_REF_RE = /https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9_.-]+)\/issues\/(\d+)(?!\d)|(?<![A-Za-z0-9_./-])(?:github\.com\/)?([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9_.-]+)#(\d+)(?!\d)|(?<![A-Za-z0-9_./#-])#(\d+)(?!\d)/gi
const CONDITION_MARKER_RE = /等待|等[^，,；;。]{0,24}(?:完成|就绪|合入|通过|后|再|才)|阻塞|依赖|前置|必须先|先等|才能|方可|指定(?:的)?版本|指定\s*v?\d|要求(?:版本)?|版本\s*(?:不低于|至少|>=|≥|为|是|[:：])?\s*v?\d|(?:至少|不低于|>=|≥)\s*v?\d+(?:\.\d+)*(?:-[0-9A-Za-z.-]+)?|需要\s*v?\d|\bv?\d+\.\d+(?:\.\d+)?\s*(?:及以上|以上|\+)|接口[^，,；;。]*(?:就绪|可用|已完成|ready|available)|合入|合并|\bmerged?\b|\bblocked\b|\bwaiting\b|\bdepends?\b|\brequires?\b|\bversion\s*(?:>=|≥)/i
const NEGATED_CONDITION_RE = /无需|无须|不必|不用|不需(?:要)?|不要求|没有要求|未要求|并非必须|不必须|不再(?:需要|等待|依赖)|不等待|不等|不合入|不合并|不阻塞|不依赖|无阻塞|无依赖|无前置|不构成(?:阻塞|依赖|前置)?|不作为(?:阻塞|依赖|前置)|非阻塞|不额外阻塞|不会阻塞|不需合入/
const VERSION_CUE_RE = /指定(?:的)?版本|指定\s*v?\d|要求版本|版本|\bversion\b/i
const VERSION_RANGE_CUE_RE = /至少|不低于|>=|≥|及以上|或更高|以上|\+|\bat least\b|\bminimum\b/i
const MERGE_KEYWORD_RE = /合入|合并|\bmerged?\b|\blanded"?\b/i
const INTERFACE_KEYWORD_RE = /接口|\binterface\b/i
const INTERFACE_READY_RE = /就绪|可用|已完成|\bready\b|\bavailable\b/i
const UNKNOWN_CONDITION_RE = /评审|审核|审批|批准|签字|确认|答复|决定|同意|验收通过|测试通过|联调通过|部署|发布|\breview\b|\bapprov|\bconfirm|\banswer\b|\bdecision\b|\bdeploy|\brelease\b/i
const MERGE_STOPWORDS = new Set(['after', 'before', 'and', 'or', 'then', 'when', 'once', 'if', 'to', 'into', 'on', 'in', 'is', 'PR'])
const MERGED_PR_STATES = new Set(['MERGED'])

function conditionReferences(clause, baseRef) {
  const keys = []
  const seen = new Set()
  const baseOwner = baseRef?.owner ?? null
  const baseRepo = baseRef?.repo ?? null
  for (const match of String(clause).matchAll(CONDITION_REF_RE)) {
    const owner = match[1] ?? match[4] ?? baseOwner
    const repo = match[2] ?? match[5] ?? baseRepo
    const number = normalizePositive(match[3] ?? match[6] ?? match[7])
    if (!owner || !repo || !number) continue
    const key = 'github.com/' + owner.toLowerCase() + '/' + repo.toLowerCase() + '#' + number
    if (!seen.has(key)) { seen.add(key); keys.push(key) }
  }
  return keys
}

function normalizePositive(value) {
  const text = String(value ?? '').trim()
  if (!/^\d+$/.test(text)) return null
  const number = Number(text)
  return Number.isSafeInteger(number) && number > 0 ? number : null
}

function interfaceNameOf(clause) {
  const match = /(?:接口|\binterface\b|\bcontract\b)\s*[`'"“”]?(?:名为|名称为|named|name)?\s*[:：]?\s*[`'"“”]?([A-Za-z_][A-Za-z0-9_.:-]*)/i.exec(clause)
  if (!match) return null
  return /^(?:is|are|be|to|the|a|an|ready|available|complete|completed|done|contract|interface)$/i.test(match[1]) ? null : match[1]
}

function mergeBranchOf(clause) {
  const match = /(?:合入|合并|\bmerged?\b|\blanded\b)\s*(?:到|至|进|\binto\b|\bto\b)?\s*(?:分支|\bbranch\b)?\s*[`'"“”]?([A-Za-z0-9][A-Za-z0-9._/-]*)/i.exec(clause)
  if (!match) return null
  const branch = match[1].replace(/[.,;:]+$/, '')
  if (!branch || MERGE_STOPWORDS.has(branch)) return null
  return branch
}

function versionOf(clause) {
  const patterns = [
    /(?:指定(?:的)?(?:版本)?|要求(?:版本)?|需要|至少|不低于|>=|≥)\s*(?:版本\s*(?:为|是|[:：])?|\bversion\s*(?:is|of|[:：])?)?\s*v?(\d+(?:\.\d+){1,2}(?:-[0-9A-Za-z.-]+)?)/i,
    /(?:版本|\bversion\b)\s*(?:(?:为|是|[:：>=≥]|不低于|至少|at least)\s*)?v?(\d+(?:\.\d+){1,2}(?:-[0-9A-Za-z.-]+)?)/i,
    /\bv?(\d+(?:\.\d+){1,2}(?:-[0-9A-Za-z.-]+)?)\s*(?:及以上|或更高|以上|\+)/i,
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(clause)
    if (match) return { version: match[1], operator: VERSION_RANGE_CUE_RE.test(clause) ? 'gte' : 'exact' }
  }
  return null
}

export function* unfencedLines(body) {
  let fence = null
  for (const rawLine of String(body ?? '').split(/\r?\n/)) {
    const fenceMatch = FENCE_RE.exec(rawLine)
    if (fenceMatch) {
      const marker = fenceMatch[1][0]
      if (!fence) fence = marker
      else if (fence === marker) fence = null
      continue
    }
    if (fence) continue
    yield rawLine
  }
}

/**
 * Read explicit delivery conditions from the original issue body.
 * Only lines/clauses that name a real blockedBy reference and a blocking condition are used;
 * plain collaboration/integration mentions are never inferred as blockers.
 */
export function parseDependencyConditions(body, { baseRef = null, dependencies = [] } = {}) {
  const dependencyKeys = new Set(dependencies)
  const conditions = []
  const seen = new Set()
  for (const rawLine of unfencedLines(body)) {
    // Hive-Artifact / Hive-Requires are structured declarations parsed separately by
    // parseArtifactMetadata. Their lines are never natural-language delivery conditions.
    if (DECLARATION_RE.test(rawLine) || REQUIREMENT_RE.test(rawLine)) continue
    for (const rawClause of rawLine.split(/[，,；;。]+/)) {
      const clause = rawClause.trim()
      if (!clause || NEGATED_CONDITION_RE.test(clause) || !CONDITION_MARKER_RE.test(clause)) continue
      if (/(?:联调|协作|接口对接|对接关系)[^，,；;。]{0,16}(?:不额外|不|无需|不必)(?:会)?(?:阻塞|等待)|(?:不额外|不会)阻塞/.test(clause)) continue
      const refs = conditionReferences(clause, baseRef).filter(key => dependencyKeys.has(key))
      if (refs.length === 0) continue
      const basis = clause.length > 300 ? clause.slice(0, 299) + '…' : clause
      const kinds = []
      if (MERGE_KEYWORD_RE.test(clause)) {
        const branch = mergeBranchOf(clause)
        kinds.push(branch ? { kind: 'merge', branch } : { kind: 'merge', branch: null, error: '合入条件未指明可核实的目标分支' })
      }
      const version = versionOf(clause)
      if (version) kinds.push({ kind: 'version', ...version })
      if (INTERFACE_KEYWORD_RE.test(clause) && (INTERFACE_READY_RE.test(clause) || interfaceNameOf(clause))) {
        kinds.push({ kind: 'interface', interfaceName: interfaceNameOf(clause) })
      }
      if (kinds.length === 0) {
        if (UNKNOWN_CONDITION_RE.test(clause)) {
          kinds.push({ kind: 'unknown', reason: '无法从原文核实该交付条件，需由本仓负责人确认' })
        } else if (VERSION_CUE_RE.test(clause)) {
          kinds.push({ kind: 'version', version: null, operator: null, error: '版本条件缺少可核实的版本号' })
        } else if (INTERFACE_KEYWORD_RE.test(clause)) {
          kinds.push({ kind: 'unknown', reason: '接口条件缺少可核实的接口名或就绪说明' })
        } else {
          kinds.push({ kind: 'completion', inferred: !/(?:完成|交付|关单|关闭|done|complete)/i.test(clause) })
        }
      }
      for (const key of refs) {
        for (const item of kinds) {
          const id = key + '|' + item.kind + '|' + (item.branch ?? item.version ?? item.interfaceName ?? '') + '|' + (item.operator ?? '') + '|' + (item.error ?? '')
          if (seen.has(id)) continue
          seen.add(id)
          conditions.push({ dependencyKey: key, kind: item.kind, basis, ...item })
        }
      }
    }
  }
  const explicitKeys = new Set(conditions.filter(item => item.kind !== 'completion').map(item => item.dependencyKey))
  return conditions.filter(item => !(item.kind === 'completion' && explicitKeys.has(item.dependencyKey)))
}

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
  for (const line of unfencedLines(body)) {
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

function evaluateOne({ dependency, repoPath, requirement, now, blockers, expectedIdentity = null, declaration: providedDeclaration }) {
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
  const declaration = providedDeclaration !== undefined ? providedDeclaration : declarations.find(item => item.name === requirement.name)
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
  if (requirement.name !== null && manifest.name !== requirement.name) blockers.push('产物契约名称不匹配：需要 ' + requirement.name + '，文件声明 ' + String(manifest.name ?? '无'))
  if (requirement.version !== null && requirement.version !== undefined) {
    const comparison = compareVersions(artifact.availableVersion, requirement.version)
    const exact = requirement.versionOperator === 'exact'
    const wanted = exact ? '= ' : '>= '
    if (comparison === null) blockers.push('产物 ' + requirement.name + ' 版本无效：需要 ' + wanted + requirement.version + '，可用 ' + (artifact.availableVersion ?? '未知'))
    else if (exact ? comparison !== 0 : comparison < 0) blockers.push('产物 ' + requirement.name + ' 版本' + (exact ? '不匹配' : '不足') + '：需要 ' + wanted + requirement.version + '，可用 ' + artifact.availableVersion)
  }
  if (requirement.requireAnyExport) {
    artifact.exportVerified = availableExports.length > 0
    if (!artifact.exportVerified) blockers.push('产物 ' + requirement.name + ' 未声明已就绪的接口（exports 为空）')
  }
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

export function pullRequestEvidence(dependency) {
  const value = dependency?.closedByPullRequestsReferences
  const nodes = Array.isArray(value) ? value : Array.isArray(value?.nodes) ? value.nodes : []
  return nodes.filter(item => item && typeof item === 'object').map(item => {
    const state = typeof item.state === 'string' ? item.state.toUpperCase() : null
    const mergedAt = typeof item.mergedAt === 'string' && item.mergedAt ? item.mergedAt : null
    const baseRefName = typeof item.baseRefName === 'string' ? item.baseRefName : typeof item.baseRef?.name === 'string' ? item.baseRef.name : null
    return {
      number: Number.isSafeInteger(item.number) ? item.number : null,
      url: typeof item.url === 'string' ? sanitizeRemoteUrl(item.url) : null,
      state,
      verified: item.verified === true,
      merged: item.verified === true && item.merged === true && state !== null && MERGED_PR_STATES.has(state) && mergedAt !== null,
      mergedAt,
      baseRefName: baseRefName ? baseRefName.replace(/^refs\/heads\//, '') : null,
      ...(item.repoKey ? { repoKey: item.repoKey } : {}),
      ...(item.error ? { error: item.error } : {}),
    }
  })
}

const OPTIONAL_SECTION_RE = /可选|后续|未来|非必需|非必须|不阻塞|可选做|\boptional\b|follow[- ]?up|\bfuture\b|nice[- ]to[- ]have|backlog/i
const REQUIRED_ACCEPTANCE_SECTION_RE = /验收|交付条件|完成条件|definition of done|\bacceptance\b|\bdeliverable/i

/** Only unchecked items inside explicit required acceptance sections are unmet delivery gates. */
function uncheckedRequiredAcceptance(body) {
  let optionalLevel = null
  let requiredLevel = 0
  const unchecked = []
  for (const rawLine of unfencedLines(body)) {
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(rawLine)
    if (heading) {
      const level = heading[1].length
      const title = heading[2].trim()
      if (optionalLevel !== null && level <= optionalLevel) optionalLevel = null
      if (requiredLevel !== 0 && requiredLevel !== null && level <= requiredLevel) requiredLevel = null
      if (requiredLevel === 0) requiredLevel = null
      if (OPTIONAL_SECTION_RE.test(title)) {
        optionalLevel = level
        requiredLevel = null
        continue
      }
      if (optionalLevel !== null) continue
      if (REQUIRED_ACCEPTANCE_SECTION_RE.test(title)) requiredLevel = level
      continue
    }
    if (optionalLevel !== null || requiredLevel === null) continue
    const item = /^\s*[-*+]\s+\[ \]\s+(.+)$/.exec(rawLine)
    if (item) unchecked.push(item[1].trim())
  }
  return unchecked
}

function evaluateCompletion({ dependency, condition, blockers, now, identityByKey, stack, depth }) {
  const basis = condition.basis ?? 'GitHub 原生阻塞'
  const inferred = condition.inferred ?? null
  const stateReason = typeof dependency.stateReason === 'string' ? dependency.stateReason.toUpperCase() : null
  const evidence = { state: dependency.state ?? null, stateReason }
  if (dependency.state !== 'CLOSED') {
    if (dependency.state !== 'OPEN') {
      blockers.push('前置 ' + labelOf(dependency) + ' 状态不明，无法确认原单已完成（依据：' + basis + '）')
      return { kind: 'completion', basis, inferred, status: 'unknown', evidence }
    }
    blockers.push('前置 ' + labelOf(dependency) + ' 未完成（等待原单交付条件满足；依据：' + basis + '）')
    return { kind: 'completion', basis, inferred, status: 'waiting', evidence }
  }
  if (stateReason === 'COMPLETED') {
    const unchecked = uncheckedRequiredAcceptance(dependency.body)
    if (unchecked.length > 0) {
      blockers.push('前置 ' + labelOf(dependency) + ' 虽标记 COMPLETED，但原单仍有未勾选的交付项（' + unchecked[0].slice(0, 80) + '），不能视为已完成（依据：' + basis + '）')
      return { kind: 'completion', basis, inferred, status: 'waiting', evidence: { ...evidence, unchecked: unchecked.length } }
    }
    const ownRequirements = Array.isArray(dependency.artifactRequirements) ? dependency.artifactRequirements : []
    const ownConditions = Array.isArray(dependency.dependencyConditions) ? dependency.dependencyConditions : []
    const ownBlockedBy = Array.isArray(dependency.blockedBy) ? dependency.blockedBy : []
    if (ownRequirements.length > 0 || ownConditions.length > 0 || ownBlockedBy.length > 0) {
      if (dependency.blockedByTruncated) {
        blockers.push('前置 ' + labelOf(dependency) + ' 自身的原生前置列表不完整，无法确认交付条件已满足（依据：' + basis + '）')
        return { kind: 'completion', basis, inferred, status: 'unknown', evidence }
      }
      if (stack.has(dependency.key)) {
        blockers.push('前置 ' + labelOf(dependency) + ' 的交付条件链存在循环，无法确认已完成（依据：' + basis + '）')
        return { kind: 'completion', basis, inferred, status: 'unknown', evidence }
      }
      const resolved = Array.isArray(dependency.resolvedBlockedBy) ? dependency.resolvedBlockedBy : null
      if (!resolved) {
        const clearlyUnmet = ownBlockedBy.some(item => item?.state !== 'CLOSED' || (item?.stateReason && String(item.stateReason).toUpperCase() !== 'COMPLETED'))
        if (clearlyUnmet) {
          blockers.push('前置 ' + labelOf(dependency) + ' 虽标记 COMPLETED，但自身仍有未完成的原生前置（依据：' + basis + '）')
          return { kind: 'completion', basis, inferred, status: 'waiting', evidence }
        }
        blockers.push('前置 ' + labelOf(dependency) + ' 自身交付条件缺少可核验的实际证据，不能仅按 COMPLETED 放行（依据：' + basis + '）')
        return { kind: 'completion', basis, inferred, status: 'unknown', evidence }
      }
      if (resolved.length < ownBlockedBy.length) {
        blockers.push('前置 ' + labelOf(dependency) + ' 自身的原生前置证据不完整，无法确认交付条件已满足（依据：' + basis + '）')
        return { kind: 'completion', basis, inferred, status: 'unknown', evidence }
      }
      const nextStack = new Set(stack)
      nextStack.add(dependency.key)
      const nested = evaluateArtifactSet({
        dependencies: resolved, requirements: ownRequirements, conditions: ownConditions,
        now, identityByKey, _stack: nextStack, _depth: depth + 1,
      })
      const nestedBlockers = dependencyBlockersOf(nested)
      const nestedReady = nestedBlockers.length === 0 && nested.unresolved.length === 0 && nested.details.every(item => item.status === 'ready')
      if (!nestedReady) {
        for (const line of nestedBlockers.slice(0, 6)) blockers.push('前置 ' + labelOf(dependency) + ' 自身交付条件未满足：' + line)
        if (nestedBlockers.length === 0) blockers.push('前置 ' + labelOf(dependency) + ' 自身交付条件无法核实（依据：' + basis + '）')
        const nestedUnknown = nested.unresolved.length > 0 || nested.details.some(item => item.status === 'unknown')
        return {
          kind: 'completion', basis, inferred, status: nestedUnknown ? 'unknown' : 'waiting',
          evidence: { ...evidence, dependencies: nested.details.map(item => ({ key: item.key, status: item.status })) },
        }
      }
      return {
        kind: 'completion', basis, inferred, status: 'ready',
        evidence: { ...evidence, dependencies: nested.details.map(item => ({ key: item.key, status: item.status })) },
      }
    }
    if (dependency.blockedByTruncated) {
      blockers.push('前置 ' + labelOf(dependency) + ' 自身的原生前置列表不完整，无法确认交付条件已满足（依据：' + basis + '）')
      return { kind: 'completion', basis, inferred, status: 'unknown', evidence }
    }
    return { kind: 'completion', basis, inferred, status: 'ready', evidence }
  }
  if (stateReason === 'NOT_PLANNED' || stateReason === 'DUPLICATE') {
    blockers.push('前置 ' + labelOf(dependency) + ' 以非完成原因关闭（' + stateReason + '，视为取消，不解除阻塞；依据：' + basis + '）')
    return { kind: 'completion', basis, inferred, status: 'waiting', evidence }
  }
  blockers.push('前置 ' + labelOf(dependency) + ' 已关闭但关闭原因不明，不视为成功，需核实原单是否按约交付（依据：' + basis + '）')
  return { kind: 'completion', basis, inferred, status: 'unknown', evidence }
}

function evaluateMerge({ dependency, condition, blockers }) {
  const basis = condition.basis ?? '真实合入'
  const wanted = condition.branch ? String(condition.branch).replace(/^refs\/heads\//, '') : null
  if (!wanted) {
    blockers.push('前置 ' + labelOf(dependency) + ' 的合入条件未指明可核实的目标分支，需由本仓负责人确认（依据：' + basis + '）')
    return { kind: 'merge', branch: null, basis, status: 'unknown', evidence: { pullRequests: pullRequestEvidence(dependency) } }
  }
  const pullRequests = pullRequestEvidence(dependency)
  const unverified = pullRequests.filter(item => !item.verified)
  const merged = pullRequests.filter(item => item.verified && item.merged)
  const matched = merged.find(item => item.baseRefName === wanted)
  if (matched) return { kind: 'merge', branch: wanted, basis, status: 'ready', evidence: { pullRequest: matched } }
  if (unverified.length > 0) {
    blockers.push('前置 ' + labelOf(dependency) + ' 的合入记录未核实或身份不符（' + (unverified[0].error ?? '无法通过可信 gh 路由确认仓库、编号、状态或目标分支') + '），拒绝按未核对证据放行（依据：' + basis + '）')
    return { kind: 'merge', branch: wanted, basis, status: 'unknown', evidence: { pullRequests } }
  }
  if (merged.length === 0) {
    blockers.push('前置 ' + labelOf(dependency) + ' 尚未真实合入' + (wanted ? ' ' + wanted + ' 分支' : '') + '（已关闭、产物或接口就绪不能替代合入证据；依据：' + basis + '）')
    return { kind: 'merge', branch: wanted, basis, status: 'waiting', evidence: { pullRequests } }
  }
  if (wanted && merged.some(item => !item.baseRefName)) {
    blockers.push('前置 ' + labelOf(dependency) + ' 的合入目标分支不明，无法确认已合入 ' + wanted + '（依据：' + basis + '）')
    return { kind: 'merge', branch: wanted, basis, status: 'unknown', evidence: { pullRequests } }
  }
  blockers.push('前置 ' + labelOf(dependency) + ' 已合入 ' + merged.map(item => item.baseRefName ?? '未知分支').join('、') + '，但不是要求的 ' + wanted + ' 分支（依据：' + basis + '）')
  return { kind: 'merge', branch: wanted, basis, status: 'waiting', evidence: { pullRequests } }
}

function evaluateExplicitArtifact({ dependency, repoPath, condition, now, blockers, expectedIdentity }) {
  const basis = condition.basis ?? '原单明示的接口或版本条件'
  const declarations = Array.isArray(dependency.artifactDeclarations) ? dependency.artifactDeclarations : []
  if (declarations.length === 0) {
    const wanted = condition.kind === 'interface' ? '接口 ' + (condition.interfaceName ?? '就绪') : '版本 ' + (condition.version ?? '未知')
    blockers.push('前置 ' + labelOf(dependency) + ' 未声明产物（Hive-Artifact），无法核对' + wanted + '；仅关闭或合入不能替代真实产物证据（依据：' + basis + '）')
    return { kind: condition.kind, basis, status: 'waiting', ...conditionDetails(condition), artifacts: [] }
  }
  const artifacts = []
  let best = null
  for (const declaration of declarations) {
    const localBlockers = []
    const requirement = {
      name: declaration.name ?? 'contract',
      version: condition.kind === 'version' ? condition.version : null,
      versionOperator: condition.kind === 'version' ? (condition.operator ?? 'gte') : 'gte',
      export: condition.kind === 'interface' ? condition.interfaceName : null,
      requireAnyExport: condition.kind === 'interface' && !condition.interfaceName,
    }
    const artifact = evaluateOne({ dependency, repoPath, requirement, now, blockers: localBlockers, expectedIdentity, declaration })
    artifacts.push(artifact)
    if (localBlockers.length === 0) { best = { artifact, blockers: [] }; break }
    if (!best || localBlockers.length < best.blockers.length) best = { artifact, blockers: localBlockers }
  }
  if (best?.blockers.length === 0) {
    return { kind: condition.kind, basis, status: 'ready', ...conditionDetails(condition), artifacts: [best.artifact] }
  }
  for (const line of best?.blockers ?? []) blockers.push(line)
  return { kind: condition.kind, basis, status: best?.artifact.status === 'invalid' ? 'unknown' : 'waiting', ...conditionDetails(condition), artifacts }
}

function conditionDetails(condition) {
  return {
    ...(condition.kind === 'interface' ? { interfaceName: condition.interfaceName ?? null } : {}),
    ...(condition.kind === 'version' ? { version: condition.version ?? null, operator: condition.operator ?? null } : {}),
  }
}

function closureFacts(dependency) {
  const pullRequests = pullRequestEvidence(dependency)
  const uncheckedAcceptance = uncheckedRequiredAcceptance(dependency.body)
  const artifacts = (Array.isArray(dependency.artifactDeclarations) ? dependency.artifactDeclarations : []).map(item => ({ name: item.name ?? null, path: item.path ?? null, digest: item.digest ?? null, error: item.error ?? null }))
  const existingResults = []
  for (const pull of pullRequests) {
    if (pull.verified && pull.number !== null) existingResults.push(`PR #${pull.number} state ${pull.state ?? 'UNKNOWN'}${pull.baseRefName ? ' base ' + pull.baseRefName : ''}${pull.merged ? ' merged' : ''}`)
  }
  for (const artifact of artifacts) if (!artifact.error && (artifact.name || artifact.path)) existingResults.push(`声明的产物 ${artifact.name ?? '未命名'} ${artifact.path ?? '路径不明'}（声明不等于已核实产出）`)
  for (const item of uncheckedAcceptance) existingResults.push(`未勾选验收 ${item}`)
  return {
    state: dependency.state ?? null,
    stateReason: typeof dependency.stateReason === 'string' ? dependency.stateReason.toUpperCase() : null,
    closedAt: dependency.closedAt ?? null,
    contentDigest: dependency.contentDigest ?? null,
    existingResults, pullRequests, artifacts, uncheckedAcceptance,
  }
}


/**
 * Evaluate delivery conditions for a taken-over item's blockedBy list.
 * dependencies: [{ issue, repoPath?, repoMissing? }]
 * requirements: parsed Hive-Requires entries from the downstream issue body.
 * conditions: parsed original-issue conditions; empty conditions without Hive declarations
 * fall back to native completion.
 */
export function evaluateArtifactSet({ dependencies, requirements = [], conditions = [], now = new Date(), identityByKey = null, verifications = [], dependentKey = null, _stack = new Set(), _depth = 0 }) {
  const byKey = new Map(dependencies.filter(entry => entry.issue?.key).map(entry => [entry.issue.key, entry]))
  const verified = (Array.isArray(verifications) ? verifications : []).filter(entry => entry?.status === 'verified' && entry.source)
  const requirementsByKey = new Map()
  const conditionsByKey = new Map()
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
  for (const condition of conditions) {
    if (!condition || typeof condition !== 'object') continue
    if (!byKey.has(condition.dependencyKey)) {
      unresolved.push({ ...condition, blocker: '原单明示的交付条件（' + (condition.basis ?? condition.kind ?? '未说明') + '）指向的前置 ' + condition.dependencyKey + ' 不在本单前置列表中' })
      continue
    }
    if (!conditionsByKey.has(condition.dependencyKey)) conditionsByKey.set(condition.dependencyKey, [])
    conditionsByKey.get(condition.dependencyKey).push(condition)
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
      conditions: [],
      artifacts: [],
      blockers: [],
      closure: null,
    }
    if (!issue?.key) { detail.status = 'unknown'; details.push(detail); continue }
    if (issue.state === 'CLOSED') detail.closure = closureFacts(issue)
    if (entry.readError) {
      detail.status = 'unknown'
      detail.blockers.push('前置 ' + labelOf(issue) + ' 只读读取失败：' + entry.readError)
      details.push(detail)
      continue
    }
    if (entry.repoMissing) {
      detail.status = 'unknown'
      detail.blockers.push('前置 ' + labelOf(issue) + ' 的目标仓未绑定到当前空间，无法核对交付条件')
      details.push(detail)
      continue
    }
    const own = requirementsByKey.get(issue.key) ?? []
    const explicit = conditionsByKey.get(issue.key) ?? []
    const expectedIdentity = identityByKey?.[issue.key] ?? null
    detail.requirements = own.map(item => ({ name: item.name, version: item.version, export: item.export ?? null }))
    let hasUnknown = false
    const record = outcome => {
      detail.conditions.push(outcome)
      if (outcome.status === 'unknown') hasUnknown = true
    }
    for (const requirement of own) {
      const baseline = detail.blockers.length
      detail.artifacts.push(evaluateOne({ dependency: issue, repoPath: entry.repoPath, requirement, now, blockers: detail.blockers, expectedIdentity }))
      record({
        kind: 'requirement', name: requirement.name, version: requirement.version, export: requirement.export ?? null,
        basis: 'Hive-Requires', status: detail.blockers.length === baseline ? 'ready' : 'waiting',
      })
    }
    let effective = explicit
    if (own.length === 0 && explicit.length === 0) {
      effective = [{ dependencyKey: issue.key, kind: 'completion', basis: 'GitHub 原生阻塞（原单未明示其他交付条件）' }]
    }
    for (const condition of effective) {
      const baseline = detail.blockers.length
      let outcome
      if (condition.error) {
        detail.blockers.push('原单明示的交付条件无效（' + (condition.basis ?? condition.kind ?? '') + '）：' + condition.error)
        outcome = { ...condition, status: 'unknown' }
      }
      else if (condition.kind === 'completion') outcome = evaluateCompletion({ dependency: issue, condition, blockers: detail.blockers, now, identityByKey, stack: _stack, depth: _depth })
      else if (condition.kind === 'merge') outcome = evaluateMerge({ dependency: issue, condition, blockers: detail.blockers })
      else if (condition.kind === 'interface' || condition.kind === 'version') {
        outcome = evaluateExplicitArtifact({ dependency: issue, repoPath: entry.repoPath, condition, now, blockers: detail.blockers, expectedIdentity })
        detail.artifacts.push(...outcome.artifacts)
        delete outcome.artifacts
      } else {
        detail.blockers.push('前置 ' + labelOf(issue) + ' 的交付条件无法核实：' + (condition.reason ?? condition.basis ?? condition.kind ?? '未知条件') + '，需由本仓负责人确认')
        outcome = { ...condition, status: 'unknown' }
      }
      // A verified answer is applied only to the exact same condition/facts fingerprint.
      // Shared closure evidence may list this dependent in affected even when another dependent opened it.
      const closure = condition.kind === 'completion' && detail.closure && detail.closure.stateReason !== 'COMPLETED'
        ? verified.find(entry => entry.kind === 'closure' && entry.dependencyKey === issue.key
          && (entry.dependentKey == null || entry.dependentKey === dependentKey || (Array.isArray(entry.affected) && entry.affected.includes(dependentKey)))
          && entry.fingerprint === closureFingerprint({ dependencyKey: issue.key, closure: detail.closure }))
        : null
      const conditionMatch = closure || verified.find(entry => entry.kind === 'condition' && entry.dependencyKey === issue.key
        && (entry.dependentKey == null || entry.dependentKey === dependentKey)
        && entry.fingerprint === conditionFingerprint({ itemKey: dependentKey, dependencyKey: issue.key, condition: outcome }))
      if (conditionMatch) outcome = { ...outcome, verification: conditionMatch }
      if (conditionMatch && (conditionMatch.answer?.outcome === 'satisfied' || conditionMatch.answer?.outcome === 'not-required')) {
        detail.blockers.splice(baseline)
        outcome = { ...outcome, status: 'ready' }
      } else if (conditionMatch && !closure && conditionMatch.answer?.outcome === 'not-satisfied') {
        outcome = { ...outcome, status: 'waiting' }
      }
      record(outcome)
    }
    detail.status = detail.blockers.length === 0 ? 'ready' : hasUnknown ? 'unknown' : 'waiting'
    details.push(detail)
  }
  const remainingUnresolved = []
  for (const entry of unresolved) {
    const condition = {
      kind: entry.kind ?? 'condition', basis: entry.basis ?? null, name: entry.name ?? null,
      version: entry.version ?? null, export: entry.export ?? null, error: entry.error ?? null,
      reason: entry.blocker ?? entry.error ?? null,
    }
    const match = verified.find(item => item.kind === 'condition' && item.dependencyKey === entry.dependencyKey
      && (item.dependentKey == null || item.dependentKey === dependentKey)
      && item.fingerprint === conditionFingerprint({ itemKey: dependentKey, dependencyKey: entry.dependencyKey, condition }))
    if (match && (match.answer?.outcome === 'satisfied' || match.answer?.outcome === 'not-required')) continue
    remainingUnresolved.push(match ? { ...entry, verification: match } : entry)
  }
  return { details, unresolved: remainingUnresolved }
}

export function dependencyBlockersOf(result) {
  const blockers = []
  for (const detail of result.details) for (const blocker of detail.blockers) blockers.push(blocker)
  for (const item of result.unresolved) {
    const release = item.verification?.answer?.outcome === 'satisfied' || item.verification?.answer?.outcome === 'not-required'
    if (!release) blockers.push(item.blocker)
  }
  return blockers
}
