import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { parseIssueReference, readCurrentTurnUserText } from './github-issue.js'
import { findCallerRepos, findCallerSpaces, repoMatchesReference } from './intake.js'
import { allSpaceRepos, repositoryKey } from './multi-repo.js'
import { isBusinessRepo } from './standalone/model.js'
import { resolveGitHubCommandEnv } from './inspect.js'

const execFileAsync = promisify(execFile)
const MAX_SUMMARY = 4000
const MAX_CLAIM = 2000
const MAX_FINDINGS = 50
const MAX_EVIDENCE_PER_FINDING = 20
const MAX_PENDING = 50
const MAX_MARKDOWN = 64 * 1024
const MAX_EVIDENCE_BYTES = 8 * 1024 * 1024
const MAX_COMMENTS_BUFFER = 512 * 1024
const GITHUB_REF_RE = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9_.-]+)#(\d+)$/
const SENSITIVE_BASENAMES = new Set([
  '.git-credentials', '.gitconfig', '.netrc', '_netrc', '.npmrc', '.pypirc', '.authinfo',
  '.env', 'credentials', 'secrets', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519',
])
const SENSITIVE_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx', '.keystore', '.jks'])

export class ResearchDeliveryError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ResearchDeliveryError'
    this.code = code
  }
}

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function requireText(value, field, max) {
  const text = trimmed(value)
  if (!text) throw new ResearchDeliveryError('INVALID_REPORT', `${field} 不能为空。`)
  if (text.length > max) throw new ResearchDeliveryError('INVALID_REPORT', `${field} 过长（上限 ${max} 字符）。`)
  return text
}

function canonicalReport(report) {
  if (!report || typeof report !== 'object') throw new ResearchDeliveryError('INVALID_REPORT', '缺少调研报告。')
  const summary = requireText(report.summary, '结论摘要', MAX_SUMMARY)
  if (!Array.isArray(report.findings) || report.findings.length === 0) {
    throw new ResearchDeliveryError('INVALID_REPORT', '至少需要一条带证据的调研结论。')
  }
  if (report.findings.length > MAX_FINDINGS) throw new ResearchDeliveryError('INVALID_REPORT', `调研结论过多（上限 ${MAX_FINDINGS} 条）。`)
  const findings = report.findings.map((finding, index) => {
    const claim = requireText(finding?.claim, `结论 ${index + 1}`, MAX_CLAIM)
    if (!Array.isArray(finding.evidence) || finding.evidence.length === 0) {
      throw new ResearchDeliveryError('EVIDENCE_REQUIRED', `结论 ${index + 1} 至少需要一条证据链接或工作区文件。`)
    }
    if (finding.evidence.length > MAX_EVIDENCE_PER_FINDING) {
      throw new ResearchDeliveryError('INVALID_REPORT', `结论 ${index + 1} 的证据过多（上限 ${MAX_EVIDENCE_PER_FINDING} 条）。`)
    }
    return { claim, evidence: finding.evidence.map((item, evidenceIndex) => requireText(item, `结论 ${index + 1} 的证据 ${evidenceIndex + 1}`, 2000)) }
  })
  const pendingDecisions = report.pendingDecisions === undefined ? [] : report.pendingDecisions
  if (!Array.isArray(pendingDecisions)) throw new ResearchDeliveryError('INVALID_REPORT', '未决事项必须是数组。')
  if (pendingDecisions.length > MAX_PENDING) throw new ResearchDeliveryError('INVALID_REPORT', `未决事项过多（上限 ${MAX_PENDING} 条）。`)
  const decisions = pendingDecisions.map((decision, index) => ({
    question: requireText(decision?.question, `未决事项 ${index + 1}`, MAX_CLAIM),
    basis: trimmed(decision?.basis) || null,
    owner: trimmed(decision?.owner) || null,
  }))
  return { summary, findings, pendingDecisions: decisions }
}

/** Keep only a public, reviewable target: no userinfo, query or fragment reaches display, storage or digests. */
function sanitizeEvidenceUrl(raw) {
  let url
  try { url = new URL(raw) } catch { throw new ResearchDeliveryError('INVALID_EVIDENCE', '证据链接无效（原始地址已省略）。') }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new ResearchDeliveryError('INVALID_EVIDENCE', `不支持该证据协议：${url.protocol.replace(':', '')}（原始地址已省略）。`)
  }
  url.username = ''
  url.password = ''
  url.search = ''
  url.hash = ''
  return url.toString().replace(/\/$/, '')
}

function assertReportableFile(real, root) {
  const segments = path.relative(root, real).split(path.sep)
  if (segments.includes('.git')) throw new ResearchDeliveryError('EVIDENCE_SENSITIVE', '证据文件属于 Git 元数据，不能作为调研证据。')
  if (segments.includes('.ssh')) throw new ResearchDeliveryError('EVIDENCE_SENSITIVE', '证据文件位于专用凭据目录，不能作为调研证据。')
  const basename = path.basename(real).toLowerCase()
  if (SENSITIVE_BASENAMES.has(basename) || SENSITIVE_EXTENSIONS.has(path.extname(basename))) {
    throw new ResearchDeliveryError('EVIDENCE_SENSITIVE', '证据文件属于专用凭据文件，不能作为调研证据。')
  }
}

/** Bounded read through one descriptor so the size check and the hash apply to the same bytes. */
function readBoundedEvidence(real) {
  const fd = fs.openSync(real, 'r')
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) throw new ResearchDeliveryError('INVALID_EVIDENCE', '证据必须是普通文件。')
    if (stat.size > MAX_EVIDENCE_BYTES) {
      throw new ResearchDeliveryError('EVIDENCE_TOO_LARGE', `证据文件超过 ${MAX_EVIDENCE_BYTES} 字节上限。`)
    }
    const buffer = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < stat.size) {
      const read = fs.readSync(fd, buffer, offset, stat.size - offset, offset)
      if (read <= 0) break
      offset += read
    }
    if (offset !== stat.size) throw new ResearchDeliveryError('EVIDENCE_READ_FAILED', '证据文件读取不完整，请稍后重试。')
    return { bytes: stat.size, sha256: crypto.createHash('sha256').update(buffer).digest('hex') }
  } finally {
    fs.closeSync(fd)
  }
}

function classifyEvidence(raw, repoPath) {
  const github = GITHUB_REF_RE.exec(raw)
  if (github) {
    const url = `https://github.com/${github[1]}/${github[2]}/issues/${github[3]}`
    return { ref: url, kind: 'github', url }
  }
  if (/^https?:\/\//i.test(raw)) {
    const url = sanitizeEvidenceUrl(raw)
    return { ref: url, kind: 'url', url }
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw) && !/^[A-Za-z]:[\\/]/.test(raw)) {
    throw new ResearchDeliveryError('INVALID_EVIDENCE', `不支持该证据协议：${raw.split(':')[0]}（原始地址已省略）。`)
  }
  if (!repoPath) throw new ResearchDeliveryError('EVIDENCE_BASE_REQUIRED', '本地证据需要已绑定工作区作为基准。')
  const root = fs.realpathSync(repoPath)
  const absolute = path.resolve(root, raw)
  let real
  try { real = fs.realpathSync(absolute) } catch { throw new ResearchDeliveryError('EVIDENCE_NOT_FOUND', `证据文件不存在：${raw}`) }
  if (real !== root && !real.startsWith(root + path.sep)) {
    throw new ResearchDeliveryError('EVIDENCE_OUTSIDE_WORKSPACE', `证据文件必须位于已绑定工作区内：${raw}`)
  }
  assertReportableFile(real, root)
  const { bytes, sha256 } = readBoundedEvidence(real)
  return { ref: raw, kind: 'file', resolvedPath: real, bytes, sha256 }
}

export function researchDigest(report) {
  return crypto.createHash('sha256').update(JSON.stringify(canonicalReport(report))).digest('hex')
}

function deliveryDigest(report, findings) {
  const evidence = findings.map(finding => finding.evidence.map(item => item.kind === 'file'
    ? { kind: item.kind, ref: item.ref, sha256: item.sha256 }
    : { kind: item.kind, ref: item.ref, url: item.url }))
  return crypto.createHash('sha256').update(JSON.stringify({ report, evidence })).digest('hex')
}

function renderEvidence(evidence) {
  if (evidence.kind === 'file') return `\`${evidence.ref}\`（工作区内文件，${evidence.bytes} B，sha256 ${evidence.sha256.slice(0, 16)}…）`
  return `[${evidence.ref}](${evidence.url ?? evidence.ref})`
}

function renderMarkdown({ report, findings, issueUrl }) {
  const lines = [
    '## 调研交付 · 无代码变更',
    '',
    `- 原工单：${issueUrl}`,
    '- 交付方式：Issue 调研报告（无代码 PR、集成分支或代码审查）。',
    '',
    '### 结论摘要',
    '',
    report.summary,
    '',
    '### 依据与证据',
    '',
  ]
  report.findings.forEach((finding, index) => {
    lines.push(`**${index + 1}. ${finding.claim}**`, '')
    findings[index].evidence.forEach(evidence => lines.push(`- ${renderEvidence(evidence)}`))
    lines.push('')
  })
  lines.push('### 未决事项', '')
  if (report.pendingDecisions.length === 0) {
    lines.push('- 无（本轮调研未留下需要用户决定的事项）。')
  } else {
    report.pendingDecisions.forEach(decision => {
      lines.push(`- [ ] ${decision.question}`)
      if (decision.basis) lines.push(`  - 依据：${decision.basis}`)
      if (decision.owner) lines.push(`  - 需要：${decision.owner}`)
    })
  }
  lines.push('', '### 交付边界', '')
  lines.push('- 本报告只呈现调研结论与证据，不修改代码，也不创建 PR 或集成分支。')
  lines.push('- 工作区文件证据带 sha256，可在同一提交内复查；链接证据以远端可访问性为准。')
  lines.push('- 未决事项需要由用户或指定负责人决定，不应由执行者代为放行。')
  return lines.join('\n')
}

export function buildResearchDelivery({ report, repoPath, issueUrl }) {
  const normalized = canonicalReport(report)
  const findings = normalized.findings.map(finding => ({
    claim: finding.claim,
    evidence: finding.evidence.map(item => classifyEvidence(item, repoPath)),
  }))
  // Only sanitized references leave this boundary; raw addresses never reach display, storage or digests.
  const deliveredReport = {
    ...normalized,
    findings: normalized.findings.map((finding, index) => ({ claim: finding.claim, evidence: findings[index].evidence.map(item => item.ref) })),
  }
  const digest = deliveryDigest(deliveredReport, findings)
  const markdown = renderMarkdown({ report: deliveredReport, findings, issueUrl })
  if (markdown.length > MAX_MARKDOWN) throw new ResearchDeliveryError('REPORT_TOO_LARGE', `调研报告过长（上限 ${MAX_MARKDOWN} 字符）。`)
  return { report: deliveredReport, findings, digest, markdown }
}

function markerFor(digest) {
  return `<!-- ghost-hive-research-delivery:${digest} -->`
}

/** Accept only a direct single-issue publish command in the current user message. */
export function analyzePublishInstruction(text, ref) {
  const raw = typeof text === 'string' ? text.trim() : ''
  if (!raw) return { authorized: false, reason: 'missing' }
  if (/[？?]/.test(raw)) return { authorized: false, reason: 'question' }
  const match = /^(?:请|麻烦|帮我)?\s*(?:发布|推送)\s*调研(?:交付)?\s+(.+?)[。]?$/u.exec(raw)
    ?? /^(?:please\s+)?publish\s+research\s+(.+?)[.]?$/i.exec(raw)
  if (!match) return { authorized: false, reason: 'not-direct' }
  let target
  try { target = parseIssueReference(match[1].trim().replace(/[。.]$/, '')) } catch { return { authorized: false, reason: 'bad-reference' } }
  if (target.key !== ref.key) return { authorized: false, reason: 'other-reference' }
  return { authorized: true, target }
}

function publishClarification(reason) {
  if (reason === 'question') return '当前消息是询问，不授权发布调研。如需发布请发送明确指令：发布调研 owner/repo#编号。'
  if (reason === 'other-reference') return '只能发布当前已接管工单的调研，请使用该工单的完整引用。'
  if (reason === 'bad-reference') return '发布调研需要完整工单引用：发布调研 owner/repo#编号。'
  return '发布调研需要明确、单一的直接指令：发布调研 owner/repo#编号（英文：publish research owner/repo#N）。'
}

const publishLocks = new Map()

/** Narrow in-process serialization per issue+delivery: check, submit, read-back and receipt never interleave. */
function withPublishLock(key, fn) {
  const previous = publishLocks.get(key) ?? Promise.resolve()
  const run = previous.then(fn, fn)
  const settled = run.catch(() => {})
  publishLocks.set(key, settled)
  settled.finally(() => { if (publishLocks.get(key) === settled) publishLocks.delete(key) })
  return run
}

/** Accept only a comment URL on the target issue with a concrete comment anchor. */
export function targetCommentUrl(raw, ref) {
  if (typeof raw !== 'string' || !raw.trim()) return null
  let url
  try { url = new URL(raw.trim()) } catch { return null }
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.username || url.password) return null
  const [, owner, repo, ...route] = url.pathname.replace(/\/$/, '').split('/')
  if (owner?.toLowerCase() !== ref.owner.toLowerCase() || repo?.toLowerCase() !== ref.repo.toLowerCase()) return null
  if (route.join('/') !== `issues/${ref.number}`) return null
  if (!/^#issuecomment-\d+$/.test(url.hash)) return null
  url.search = ''
  return url.toString()
}

/**
 * Only the LATEST report record counts. An earlier posted version cannot stand in
 * for a newer pending/invalid one, and the link must point at this exact issue.
 */
export function verifiedReportReceipt(record, issueKey) {
  const key = String(issueKey ?? '')
  const hash = key.lastIndexOf('#')
  const repoKey = hash > 0 ? key.slice(0, hash) : ''
  const number = hash > 0 ? Number(key.slice(hash + 1)) : NaN
  const [host, owner, repo] = repoKey.split('/')
  const deliveries = Array.isArray(record?.researchDeliveries) ? record.researchDeliveries : []
  const latest = deliveries.at(-1) ?? null
  if (!latest) return { verified: false, state: 'missing', url: null }
  if (latest?.remote?.state !== 'posted') return { verified: false, state: String(latest?.remote?.state ?? 'unverified'), url: null }
  if (host !== 'github.com' || !owner || !repo || !Number.isSafeInteger(number) || number <= 0) return { verified: false, state: 'unverified-link', url: null }
  const url = targetCommentUrl(latest.remote.commentUrl, { owner, repo, number })
  if (!url) return { verified: false, state: 'unverified-link', url: null }
  if (latest.remote.commentId !== null && latest.remote.commentId !== undefined) {
    let anchor = ''
    try { anchor = new URL(url).hash } catch { anchor = '' }
    if (anchor !== '#issuecomment-' + String(latest.remote.commentId)) return { verified: false, state: 'unverified-link', url: null }
  }
  return { verified: true, state: 'posted', url, deliveryId: latest.id ?? null }
}

function expectedCommentBody(delivery) {
  return `${delivery.markdown}\n\n${markerFor(delivery.digest)}`
}

function normalizeCommentBody(value) {
  return typeof value === 'string' ? value.replace(/\s+$/, '') : ''
}

async function cleanGitHubEnv({ exec, repoPath, originUrl, ref, env }) {
  const { env: cleanEnv, route, helperConfigured } = await resolveGitHubCommandEnv({ exec, repoPath, host: ref.host, originUrl, env })
  if (helperConfigured && !route) {
    throw new ResearchDeliveryError('AUTH_ROUTE_UNSUPPORTED', '现有凭据路由不受支持，未回退到进程环境账号，无法发布调研。')
  }
  return cleanEnv
}

async function readResearchComments({ exec, env, ghPath, repoPath, originUrl, ref }) {
  const cleanEnv = await cleanGitHubEnv({ exec, repoPath, originUrl, ref, env })
  let response
  try {
    response = await exec(ghPath, ['issue', 'view', String(ref.number), '--repo', `${ref.host}/${ref.owner}/${ref.repo}`, '--json', 'comments'], { env: cleanEnv, timeout: 10_000, maxBuffer: MAX_COMMENTS_BUFFER })
  } catch (error) {
    const code = typeof error?.code === 'number' ? `（gh 退出码 ${error.code}）` : ''
    throw new ResearchDeliveryError('COMMENTS_READ_FAILED', `只读查询工单评论失败${code}。`)
  }
  let parsed
  try { parsed = JSON.parse(String(response.stdout ?? '')) } catch { throw new ResearchDeliveryError('COMMENTS_READ_INVALID', '工单评论返回的不是有效 JSON。') }
  if (!Array.isArray(parsed?.comments)) throw new ResearchDeliveryError('COMMENTS_READ_INVALID', '工单评论返回结构无效。')
  return parsed.comments
}

/** Exact version match on the target issue, not a marker substring in any comment. */
async function findExactComment({ exec, env, ghPath, repoPath, originUrl, ref, delivery }) {
  const comments = await readResearchComments({ exec, env, ghPath, repoPath, originUrl, ref })
  const expected = normalizeCommentBody(expectedCommentBody(delivery))
  for (const comment of comments) {
    if (normalizeCommentBody(comment?.body) !== expected) continue
    const commentUrl = targetCommentUrl(comment.url, ref)
    if (!commentUrl) continue
    return { commentUrl, commentId: comment.id ?? null }
  }
  return null
}

async function postResearchComment({ exec, env, ghPath, repoPath, originUrl, ref, delivery, beforeWrite }) {
  const cleanEnv = await cleanGitHubEnv({ exec, repoPath, originUrl, ref, env })
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-hive-research-comment-'))
  const bodyFile = path.join(tempDir, 'comment.md')
  fs.writeFileSync(bodyFile, expectedCommentBody(delivery) + '\n', { mode: 0o600 })
  let response
  try {
    // The pending state is durable before the write can reach the remote.
    await beforeWrite()
    try {
      response = await exec(ghPath, ['issue', 'comment', String(ref.number), '--repo', `${ref.host}/${ref.owner}/${ref.repo}`, '--body-file', bodyFile], { env: cleanEnv, timeout: 15_000, maxBuffer: 64 * 1024 })
    } catch (error) {
      const code = typeof error?.code === 'number' ? `（gh 退出码 ${error.code}）` : ''
      throw new ResearchDeliveryError('PUBLISH_FAILED', `发布调研评论失败${code}；该版本已记录为待核实，重试只会先核对，不会重复写入。`)
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
  return targetCommentUrl(String(response?.stdout ?? '').trim().split(/\s+/).find(token => /^https:\/\/github\.com\//.test(token)), ref)
}

async function publishExistingDelivery({ intakeStore, ref, digest, sessionId, exec, env, ghPath, repoPath, originUrl }) {
  const initial = intakeStore.getResearchDelivery(ref, digest)
  if (!initial) throw new ResearchDeliveryError('DELIVERY_NOT_FOUND', '未找到要发布的调研备稿版本。')
  return withPublishLock(`${ref.key}#${initial.digest}`, async () => {
    const current = intakeStore.getResearchDelivery(ref, initial.digest)
    if (!current) throw new ResearchDeliveryError('DELIVERY_NOT_FOUND', '未找到要发布的调研备稿版本。')
    if (current.remote.state === 'posted') return { ...intakeStore.recordResearchDeliveryReceipt({ ref, digest: current.digest, sessionId, commentUrl: current.remote.commentUrl, commentId: current.remote.commentId ?? null }), reused: true }

    // An earlier attempt may have landed without a receipt: read first, never write while unknown.
    if (current.remote.state === 'unverified') {
      const existing = await findExactComment({ exec, env, ghPath, repoPath, originUrl, ref, delivery: current })
      if (!existing) {
        throw new ResearchDeliveryError('PUBLISH_UNVERIFIED_PENDING', '上一次发布结果待核实，当前工单未读回该版本；为避免重复写入，本次不发布。请先在工单核对评论后再试。')
      }
      const recorded = intakeStore.recordResearchDeliveryReceipt({ ref, digest: current.digest, sessionId, commentUrl: existing.commentUrl, commentId: existing.commentId })
      return { ...recorded, reused: true }
    }

    const existing = await findExactComment({ exec, env, ghPath, repoPath, originUrl, ref, delivery: current })
    if (existing) {
      const recorded = intakeStore.recordResearchDeliveryReceipt({ ref, digest: current.digest, sessionId, commentUrl: existing.commentUrl, commentId: existing.commentId })
      return { ...recorded, reused: true }
    }

    const attemptedCommentUrl = await postResearchComment({
      exec,
      env,
      ghPath,
      repoPath,
      originUrl,
      ref,
      delivery: current,
      beforeWrite: async () => {
        intakeStore.markResearchDeliveryUnverified({ ref, digest: current.digest, sessionId, reason: '提交前持久记录：等待回执核对', attemptedCommentUrl: null })
      },
    })
    let verified = null
    try { verified = await findExactComment({ exec, env, ghPath, repoPath, originUrl, ref, delivery: current }) } catch { verified = null }
    if (!verified) {
      intakeStore.markResearchDeliveryUnverified({ ref, digest: current.digest, sessionId, reason: '评论已提交但读回缺失或不一致', attemptedCommentUrl })
      throw new ResearchDeliveryError('PUBLISH_UNVERIFIED', '评论已提交但未能从目标工单读回同一版本，已记录为待核实；重试只会先核对，不会重复写入。')
    }
    const recorded = intakeStore.recordResearchDeliveryReceipt({ ref, digest: current.digest, sessionId, commentUrl: verified.commentUrl, commentId: verified.commentId })
    return { ...recorded, reused: false }
  })
}

function hasReportContent(report) {
  return Boolean(report) && (Boolean(trimmed(report.summary)) || Array.isArray(report.findings))
}

/** Original takeover session or the bound business owner of the exact standalone repo workspace. */
function resolveStandaloneResearchActor({ listSpaces, workspaceRegistry, agent, existing, ref }) {
  const standalone = existing.standalone
  if (standalone.repoKey !== existing.repoKey || !standalone.workspaceId) {
    throw new ResearchDeliveryError('STANDALONE_BINDING_INVALID', '独立单记录的仓库或工作区与接管记录不一致，需核实。')
  }
  const space = listSpaces().find(item => item.id === existing.spaceId)
  const repo = space ? allSpaceRepos(space).find(item => repositoryKey(item) === existing.repoKey) : null
  if (!space || !repo || !isBusinessRepo(space, repo) || standalone.workspaceId !== repo.workspaceId) {
    throw new ResearchDeliveryError('REPO_ACCESS_DENIED', '独立单目标不是该空间当前已绑定的业务仓，不能代交。')
  }
  if (!repoMatchesReference(repo, ref)) {
    throw new ResearchDeliveryError('SPACE_ACCESS_DENIED', '目标业务仓远端与工单仓库身份不一致，拒绝交付。')
  }
  if (standalone.ownerId !== repo.owner?.id) {
    throw new ResearchDeliveryError('OWNER_IDENTITY_CHANGED', '业务仓负责人身份与独立单记录不一致，需重新核实归属。')
  }
  // findCallerRepos also enforces a native main session (no subagents) at the bound repo cwd.
  const caller = findCallerRepos({ listSpaces, workspaceRegistry, agent }).find(entry =>
    entry.space.id === space.id && entry.repo.workspaceId === repo.workspaceId && repositoryKey(entry.repo) === existing.repoKey,
  )
  if (!caller) {
    throw new ResearchDeliveryError('REPO_ACCESS_DENIED', '当前会话不属于该业务仓绑定的原生工作区，不能代交其他仓库或空间的独立单。')
  }
  const sessionId = agent.session.id
  const boundOwnerSessionId = typeof standalone.ownerSessionId === 'string' && standalone.ownerSessionId.trim() !== '' ? standalone.ownerSessionId : null
  const currentOwnerSessionId = (typeof repo.owner.sessionId === 'string' && repo.owner.sessionId.trim() !== '' ? repo.owner.sessionId : null) ?? boundOwnerSessionId
  if (currentOwnerSessionId === sessionId) {
    return { space, repo, role: 'repo-owner', ownerSessionId: sessionId }
  }
  if (standalone.initiatedBy?.kind === 'ordinary-main' && standalone.initiatedBy?.sessionId === sessionId && standalone.initiatedBy.workspaceId === repo.workspaceId) {
    return { space, repo, role: 'takeover-session', ownerSessionId: currentOwnerSessionId }
  }
  throw new ResearchDeliveryError('OWNER_AUTHORITY_REQUIRED', `独立单调研只能由本仓原接管会话或本仓负责人交付；当前会话 ${sessionId} 无权代交。`)
}

export async function executeResearchDelivery({ listSpaces, workspaceRegistry, intakeStore, agent, reference, report, publish = false, exec = execFileAsync, env = process.env, ghPath = 'gh' }) {
  const ref = parseIssueReference(reference)
  let existing = intakeStore.getTakeover(ref)
  if (!existing) {
    throw new ResearchDeliveryError('NOT_TAKEN_OVER', `工单 ${ref.owner}/${ref.repo}#${ref.number} 尚未被 Hive 接管，不能交付调研。`)
  }
  let repoPath
  let originUrl
  let bindOwnerAfterGates = false
  if (existing.standalone) {
    const actor = resolveStandaloneResearchActor({ listSpaces, workspaceRegistry, agent, existing, ref })
    repoPath = actor.repo.workspacePath
    originUrl = actor.repo.remote?.url ?? null
    // Never write before report/evidence/publish gates pass; failed or unauthorized calls stay byte-identical.
    bindOwnerAfterGates = actor.role === 'repo-owner' && existing.standalone.ownerSessionId !== agent.session.id
  } else {
    const callerSpaces = findCallerSpaces({ listSpaces, workspaceRegistry, agent })
    const space = callerSpaces.find(item => item.id === existing.spaceId)
    if (!space || space.repo?.remote?.host !== ref.host
      || space.repo?.remote?.owner?.toLowerCase() !== ref.owner
      || space.repo?.remote?.repo?.toLowerCase() !== ref.repo) {
      throw new ResearchDeliveryError('SPACE_ACCESS_DENIED', `当前会话不属于接管 ${ref.owner}/${ref.repo}#${ref.number} 的来源空间，拒绝交付。`)
    }
    if (existing.mainSessionId !== agent.session.id) {
      throw new ResearchDeliveryError('MAIN_SESSION_MISMATCH', `工单 ${ref.owner}/${ref.repo}#${ref.number} 的总管主会话已记录为 ${existing.mainSessionId}，请在该主会话中交付。`)
    }
    repoPath = space.repo.workspacePath
    originUrl = space.repo.remote?.url ?? null
  }

  if (publish) {
    const authorization = analyzePublishInstruction(await readCurrentTurnUserText(agent), ref)
    if (!authorization.authorized) {
      throw new ResearchDeliveryError('EXPLICIT_PUBLISH_INTENT_REQUIRED', publishClarification(authorization.reason))
    }
    const deliveries = existing.researchDeliveries ?? []
    // Version choice comes from the one authorized target: always the current latest draft.
    const selected = deliveries.at(-1)
    if (!selected) throw new ResearchDeliveryError('NO_RESEARCH_DRAFT', '该工单没有可发布的调研备稿；请先生成交付草稿。')
    if (hasReportContent(report)) {
      const candidate = buildResearchDelivery({ report, repoPath, issueUrl: existing.url })
      if (candidate.digest !== selected.digest) {
        throw new ResearchDeliveryError('REPORT_MISMATCH', '本次传入的报告与已有备稿版本不一致；发布不会替换内容，也不会新建版本。请先单独交付新草稿。')
      }
    }
    if (bindOwnerAfterGates) {
      intakeStore.bindStandaloneOwner({ ref, ownerId: existing.standalone.ownerId, ownerSessionId: agent.session.id })
    }
    const published = await publishExistingDelivery({
      intakeStore,
      ref,
      digest: selected.digest,
      sessionId: agent.session.id,
      exec,
      env,
      ghPath,
      repoPath,
      originUrl,
    })
    return { ...published, ref, markdown: selected.markdown, published: true }
  }

  if (!hasReportContent(report)) throw new ResearchDeliveryError('INVALID_REPORT', '生成调研交付草稿需要结论摘要和至少一条带证据的结论。')
  const prepared = buildResearchDelivery({ report, repoPath, issueUrl: existing.url })
  if (bindOwnerAfterGates) {
    intakeStore.bindStandaloneOwner({ ref, ownerId: existing.standalone.ownerId, ownerSessionId: agent.session.id })
  }
  const stored = intakeStore.recordResearchDelivery({
    ref,
    sessionId: agent.session.id,
    model: agent.model?.current?.() ?? null,
    delivery: prepared,
  })
  return { ...stored, ref, markdown: prepared.markdown, published: false }
}
