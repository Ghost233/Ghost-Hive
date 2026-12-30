import fs from 'node:fs'
import path from 'node:path'
import { sanitizeEvidenceUrl, sanitizeRecordText } from './work-record/sanitize.js'
import { allSpaceRepos, repositoryKey } from './multi-repo.js'
import { isBusinessRepo } from './standalone/model.js'
import { workspaceDirectory } from './workspace.js'
import { originalDeliveryOriginal, parseDeliveryRequirements } from './delivery-requirements.js'
import { assertIndependentParticipant } from './review/independence.js'
import {
  assertCandidateTargetCompatible,
  candidateNoticeLines,
  candidateSummary,
  normalizeCandidateTargetFields,
  resolveAuthorizedArtifactRoots,
  verifyCandidateArtifactUnchanged,
} from './candidate-artifact.js'
import {
  assessVerificationReuse,
  reuseNoticeLines,
} from './verification-reuse.js'

export const WORKTREE_MODES = Object.freeze(['worktree', 'no-worktree'])
export const NO_WORKTREE_KINDS = Object.freeze(['verification', 'investigation'])
export const VERIFICATION_TARGET_KINDS = Object.freeze(['package', 'website', 'candidate', 'commit', 'investigation', 'unknown'])
export const VERIFICATION_KINDS = Object.freeze(['self-test', 'independent', 'unverified'])
export const UNKNOWN_VERSION_REASON = '受验版本不明，结论仅限当次现场观察，不能作为特定版本或发布通过依据。'
export const UNVERIFIED_INDEPENDENCE_REASON = '缺少可信开发执行来源或会话血缘，独立验证身份未核实，结论受限。'

const UNKNOWN_VERSION_SENTINELS = new Set([
  '', 'unknown', 'unverified', 'n/a', 'na', 'none', 'tbd', '?', '不明', '未知', '待核实', '未核实',
])
const COMMIT_RE = /^[0-9a-f]{7,64}$/i
const DIGEST_RE = /^(?:sha256:)?([0-9a-f]{64})$/i
const PASS_VERDICT_RE = /^(?:pass(?:ed|ing)?|verified|approved|ok|green|success|通过|已通过|已验证)(?:$|\s|[-_:/])/i

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function defaultCreateError(code, message) {
  const err = new Error(message)
  err.code = code
  return err
}

function makeError(code, message, createError = defaultCreateError) {
  return createError(code, message)
}

function comparablePath(dir) {
  try { return fs.realpathSync(dir) } catch { return path.resolve(dir) }
}

function isUnknownVersionText(value) {
  if (!nonEmpty(value)) return true
  const cleaned = value.trim().toLowerCase()
  return UNKNOWN_VERSION_SENTINELS.has(cleaned) || /版本不明|版本未知|unknown\s+version|unverified\s+version/i.test(cleaned)
}

export function isNoWorktreeExecution(record) {
  return record?.worktreeMode === 'no-worktree' && !record.worktreePath
}

export function normalizeWorktreeMode(value) {
  if (value === undefined || value === null || value === '') return null
  const mode = String(value).trim().toLowerCase()
  if (!WORKTREE_MODES.includes(mode)) throw makeError('INVALID_WORKTREE_MODE', '未知的工作树模式：' + mode)
  return mode
}

export function normalizeWorkKind(value, intake = null) {
  if (value !== undefined && value !== null && value !== '') {
    const kind = String(value).trim().toLowerCase()
    if (NO_WORKTREE_KINDS.includes(kind) || kind === 'code') return kind
    throw makeError('INVALID_WORK_KIND', '未知的任务类型：' + kind)
  }
  const original = originalDeliveryOriginal(intake)
  if (original && parseDeliveryRequirements(original.body).deliverable === 'report') return 'investigation'
  return 'verification'
}

export function resolveNoWorktreeMode({ noWorktree = null, worktreeMode = null, priorRecord = null, intake = null } = {}) {
  if (typeof noWorktree === 'boolean') return noWorktree
  const requested = normalizeWorktreeMode(worktreeMode)
  if (requested !== null) return requested === 'no-worktree'
  if (intake?.worktreeMode === 'worktree') return false
  if (intake?.worktreeMode === 'no-worktree') return true
  if (priorRecord?.worktreeMode === 'no-worktree') return true
  return false
}

export function normalizeEnvironment(raw, { required = false, createError = defaultCreateError } = {}) {
  if (raw === undefined || raw === null || raw === '') {
    if (required) throw makeError('ENVIRONMENT_REQUIRED', '必须记录测试/验证环境（environment）。', createError)
    return null
  }
  if (typeof raw === 'string') {
    const { text } = sanitizeRecordText(raw)
    if (!text) {
      if (required) throw makeError('ENVIRONMENT_REQUIRED', '测试/验证环境不能为空。', createError)
      return null
    }
    return text.slice(0, 500)
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const out = {}
    for (const [k, v] of Object.entries(raw)) {
      if (!nonEmpty(k) || v === undefined || v === null || v === '') continue
      const key = k.trim().slice(0, 64)
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        const { text } = sanitizeRecordText(String(v))
        if (text) out[key] = text.slice(0, 300)
      }
    }
    if (Object.keys(out).length === 0) {
      if (required) throw makeError('ENVIRONMENT_REQUIRED', '测试/验证环境不能为空。', createError)
      return null
    }
    return out
  }
  throw makeError('INVALID_ENVIRONMENT', '测试/验证环境必须是文本或键值对象。', createError)
}

export function normalizeVerificationTarget(raw, { required = false, createError = defaultCreateError } = {}) {
  if (raw === undefined || raw === null) {
    if (required) throw makeError('TARGET_REQUIRED', '缺少受验对象信息。', createError)
    return null
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw makeError('INVALID_TARGET', '受验对象必须是对象。', createError)
  }
  const rawKind = raw.kind === undefined || raw.kind === null || raw.kind === '' ? 'unknown' : String(raw.kind).trim().toLowerCase()
  if (raw.kind !== undefined && raw.kind !== null && raw.kind !== '' && !VERIFICATION_TARGET_KINDS.includes(rawKind)) {
    throw makeError('INVALID_TARGET', '不支持的受验对象类型：' + rawKind, createError)
  }
  const kind = VERIFICATION_TARGET_KINDS.includes(rawKind) ? rawKind : 'unknown'
  let version = null
  if (raw.version !== undefined && raw.version !== null && String(raw.version).trim() !== '') {
    const { text } = sanitizeRecordText(String(raw.version))
    if (text.length > 200) throw makeError('INVALID_TARGET', '受验版本号过长（上限 200 字符）。', createError)
    version = text || null
  }
  let commit = null
  if (raw.commit !== undefined && raw.commit !== null && String(raw.commit).trim() !== '') {
    const candidate = String(raw.commit).trim().toLowerCase()
    if (!COMMIT_RE.test(candidate)) throw makeError('INVALID_TARGET', '受验 commit 必须是 7–64 位十六进制 Git 哈希。', createError)
    commit = candidate
  }
  let digest = null
  if (raw.digest !== undefined && raw.digest !== null && String(raw.digest).trim() !== '') {
    const match = DIGEST_RE.exec(String(raw.digest).trim())
    if (!match) throw makeError('INVALID_TARGET', '受验摘要 digest 必须是 sha256 十六进制值。', createError)
    digest = 'sha256:' + match[1].toLowerCase()
  }
  let url = null
  if (raw.url !== undefined && raw.url !== null && String(raw.url).trim() !== '') {
    url = sanitizeEvidenceUrl(String(raw.url))
    if (!url) throw makeError('INVALID_TARGET', '受验 URL 必须是有效的 http(s) 地址。', createError)
  }
  let label = null
  if (raw.label !== undefined && raw.label !== null && String(raw.label).trim() !== '') {
    const { text } = sanitizeRecordText(String(raw.label))
    label = text ? text.slice(0, 300) : null
  }
  const environment = normalizeEnvironment(raw.environment, { required: false, createError })
  const candidateFields = normalizeCandidateTargetFields(raw, { createError })
  const rawVersionStatus = typeof raw.versionStatus === 'string' ? raw.versionStatus.trim().toLowerCase() : ''
  const concreteVersion = version !== null && !isUnknownVersionText(version)
  const inferredKnown = kind !== 'unknown' && (concreteVersion || commit !== null || digest !== null)
  const versionKnown = raw.versionKnown === false || rawVersionStatus === 'unknown' ? false : inferredKnown
  return {
    kind,
    version,
    commit,
    digest,
    url,
    label,
    environment,
    versionKnown,
    ...candidateFields,
  }
}

export function assertTargetMatches(assigned, submitted, { createError = defaultCreateError } = {}) {
  if (!assigned || !submitted) return
  const check = (field, label) => {
    if (nonEmpty(assigned[field]) && nonEmpty(submitted[field]) && assigned[field] !== submitted[field]) {
      throw makeError('SUBJECT_MISMATCH', `提交的受验${label}（${submitted[field]}）与交办对象（${assigned[field]}）不一致，拒绝采信错配来源。`, createError)
    }
  }
  if (assigned.kind && assigned.kind !== 'unknown' && submitted.kind && submitted.kind !== 'unknown' && assigned.kind !== submitted.kind) {
    throw makeError('SUBJECT_MISMATCH', `提交的受验对象类型（${submitted.kind}）与交办对象（${assigned.kind}）不一致，拒绝采信错配来源。`, createError)
  }
  check('commit', '提交')
  check('version', '版本')
  check('digest', '摘要')
  check('url', '地址')
}

/**
 * Resolve the ONLY permitted directory for a no-worktree execution: the exact
 * bound repository workspace of this issue inside this space. Arbitrary paths
 * are never accepted, and in multi-repo spaces the coordination repo is never
 * used for business executions.
 */
export function resolveNoWorktreeWorkspace({ space, intake, workspaceRegistry = null }) {
  if (!space || !intake?.repoKey) {
    throw makeError('NO_WORKTREE_WORKSPACE_REQUIRED', '无工作树执行缺少空间或工单仓库归属信息。')
  }
  const matched = allSpaceRepos(space).find(repo => repositoryKey(repo) === intake.repoKey) ?? null
  if (!matched) {
    throw makeError('REPO_NOT_BOUND', `空间「${space.name ?? space.id}」未绑定工单仓库 ${intake.repoKey}；拒绝无工作树执行。`)
  }
  if (space.multiRepoMode && !isBusinessRepo(space, matched)) {
    throw makeError('COORDINATION_REPO_NOT_BUSINESS', `协调仓 ${matched.displayName ?? matched.repoName ?? matched.workspaceId} 不承担业务执行，不能作为无工作树执行工作区。`)
  }
  if (!nonEmpty(matched.workspaceId) || !nonEmpty(matched.workspacePath) || !path.isAbsolute(matched.workspacePath)) {
    throw makeError('NO_WORKTREE_WORKSPACE_REQUIRED', '无工作树执行缺少已绑定的绝对工作区目录。')
  }
  let stat = null
  try { stat = fs.statSync(matched.workspacePath) } catch { stat = null }
  if (!stat?.isDirectory()) {
    throw makeError('NO_WORKTREE_WORKSPACE_REQUIRED', '无工作树执行的工作区目录不存在或不可读：' + matched.workspacePath)
  }
  if (workspaceRegistry && typeof workspaceRegistry.get === 'function') {
    const workspace = workspaceRegistry.get(matched.workspaceId)
    if (!workspace) {
      throw makeError('NO_WORKTREE_WORKSPACE_MISMATCH', '目标仓库绑定的原生工作区不存在，拒绝无工作树执行。')
    }
    const registryPath = workspaceDirectory(workspaceRegistry, workspace)
    if (!registryPath || comparablePath(registryPath) !== comparablePath(matched.workspacePath)) {
      throw makeError('NO_WORKTREE_WORKSPACE_MISMATCH', '目标仓库绑定目录与原生工作区不一致，拒绝无工作树执行。')
    }
  }
  return { workspacePath: comparablePath(matched.workspacePath), workspaceId: matched.workspaceId, repo: matched }
}

export function formatVerificationTargetLines(target) {
  if (!target) return ['- 受验对象：未指定具体版本（受验版本不明：仅限当次现场观察，禁止给出无限制的通过/已验证结论）。']
  const parts = []
  parts.push(`类型 ${target.kind}`)
  if (target.label) parts.push(target.label)
  if (target.version) parts.push(`版本 ${target.version}`)
  if (target.commit) parts.push(`提交 ${target.commit.slice(0, 12)}`)
  if (target.digest) parts.push(`摘要 ${target.digest.slice(0, 19)}…`)
  if (target.url) parts.push(`地址 ${target.url}`)
  const lines = [`- 受验对象：${parts.join(' · ')}`]
  if (target.environment) {
    lines.push(`- 目标环境：${typeof target.environment === 'string' ? target.environment : JSON.stringify(target.environment)}`)
  }
  if (!target.versionKnown) {
    lines.push('- 限制提示：受验版本不明；只能记录受限现场观察，禁止给出无限制的通过/已验证结论。')
  }
  return lines
}

function collectTrustedDeveloperIds({ execution, sourceExecution, executionStore, space, intake }) {
  const ids = new Set()
  const add = value => { if (nonEmpty(value)) ids.add(value.trim()) }
  const addExecution = record => {
    if (!record) return
    if (Array.isArray(record.developerSessionIds)) record.developerSessionIds.forEach(add)
    if (record.worktreeMode !== 'no-worktree' && nonEmpty(record.worktreePath)) {
      add(record.sessionId)
      add(record.originalSessionId)
      for (const entry of record.sessions ?? []) add(entry?.sessionId)
    }
  }
  addExecution(execution)
  addExecution(sourceExecution)
  if (typeof executionStore?.list === 'function' && space?.id && intake?.repoKey && Number.isSafeInteger(intake?.number)) {
    for (const row of executionStore.list()) {
      if (!row || row.spaceId !== space.id || row.repoKey !== intake.repoKey || row.number !== intake.number) continue
      if (row.worktreeMode !== 'no-worktree' && nonEmpty(row.worktreePath)) addExecution(row)
    }
  }
  return [...ids]
}

export async function evaluateVerificationEvidence({
  input,
  execution = null,
  executionStore = null,
  intake,
  space,
  sessionId,
  sessionController = null,
  lookupPriorReceipt = null,
  stateDir = null,
  artifactRoots = null,
  outputRoot = null,
  createError = defaultCreateError,
}) {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : null
  if (!raw && execution?.worktreeMode !== 'no-worktree') return null

  if (raw?.executorSessionId !== undefined && raw.executorSessionId !== null && String(raw.executorSessionId).trim() !== sessionId) {
    throw makeError('SOURCE_MISMATCH', `声明的执行者会话（${raw.executorSessionId}）与实际提交会话（${sessionId}）不一致，拒绝错配来源。`, createError)
  }

  let sourceExecution = null
  if (nonEmpty(raw?.sourceExecutionId)) {
    sourceExecution = executionStore?.getById?.(raw.sourceExecutionId.trim()) ?? null
    if (!sourceExecution || sourceExecution.spaceId !== space.id || sourceExecution.repoKey !== intake.repoKey || sourceExecution.number !== intake.number) {
      throw makeError('SOURCE_MISMATCH', `指定的开发执行记录（${raw.sourceExecutionId}）不存在或不属于当前空间/工单，拒绝错配来源。`, createError)
    }
  }

  const assignedTarget = execution?.verificationTarget ?? null
  const submittedTarget = raw?.target
    ? normalizeVerificationTarget(raw.target, { required: false, createError })
    : (assignedTarget ? structuredClone(assignedTarget) : normalizeVerificationTarget({ kind: 'unknown' }, { createError }))
  assertTargetMatches(assignedTarget, submittedTarget, { createError })
  assertCandidateTargetCompatible(assignedTarget, submittedTarget, { createError })
  if (execution?.candidateResolution) {
    let repoWorkspacePath = null
    try {
      repoWorkspacePath = resolveNoWorktreeWorkspace({ space, intake, workspaceRegistry: null }).workspacePath
    } catch {
      repoWorkspacePath = space?.repo?.workspacePath ?? null
    }
    const authorizedRoots = resolveAuthorizedArtifactRoots({ repoWorkspacePath, artifactRoots, outputRoot, stateDir })
    verifyCandidateArtifactUnchanged(execution.candidateResolution, { authorizedRoots, createError })
  }

  const submittedVersionStatus = typeof raw?.target?.versionStatus === 'string' ? raw.target.versionStatus.trim().toLowerCase() : ''
  const target = assignedTarget && raw?.target
    ? {
        ...assignedTarget,
        ...submittedTarget,
        version: submittedTarget.version ?? assignedTarget.version ?? null,
        commit: submittedTarget.commit ?? assignedTarget.commit ?? null,
        digest: submittedTarget.digest ?? assignedTarget.digest ?? null,
        url: submittedTarget.url ?? assignedTarget.url ?? null,
        label: submittedTarget.label ?? assignedTarget.label ?? null,
        environment: submittedTarget.environment ?? assignedTarget.environment ?? null,
        versionKnown: submittedTarget.versionKnown && assignedTarget.versionKnown
          ? true
          : (raw.target.versionKnown === false || submittedVersionStatus === 'unknown'
            ? false
            : (submittedTarget.versionKnown || (assignedTarget.versionKnown && !raw.target.version && !raw.target.commit && !raw.target.digest))),
      }
    : submittedTarget

  const environment = normalizeEnvironment(raw?.environment ?? target.environment, { required: Boolean(raw), createError })
  const versionKnown = target.versionKnown === true
  const rawVerdict = nonEmpty(raw?.verdict) ? raw.verdict.trim().toLowerCase() : 'observed'
  const conclusionScope = nonEmpty(raw?.conclusionScope) ? raw.conclusionScope.trim().toLowerCase() : ''
  const unrestrictedRequested = raw?.unrestricted === true || raw?.claimVerifiedRelease === true || conclusionScope === 'unrestricted'
  const freshClaimRequested = raw?.claimFreshMeasurement === true
  if (!versionKnown && unrestrictedRequested) {
    throw makeError('VERSION_UNKNOWN_CONCLUSION_RESTRICTED', UNKNOWN_VERSION_REASON, createError)
  }
  const reuse = raw?.reuse !== undefined && raw?.reuse !== null
    ? assessVerificationReuse(raw.reuse, {
        target,
        environment,
        spaceId: space?.id ?? null,
        lookupPriorReceipt,
        executionStore,
        createError,
      })
    : null
  if (reuse && (unrestrictedRequested || freshClaimRequested)) {
    throw makeError('REUSED_EVIDENCE_NOT_FRESH', '跨版本复用结果不冒充目标版本新实测，不能声明无限制或新实测通过。', createError)
  }

  // Developer identity for independence verification comes ONLY from trusted host stores.
  // Model-declared developerSessionIds can only mark the caller as self-test, never prove independence.
  const trustedDeveloperIds = collectTrustedDeveloperIds({ execution, sourceExecution, executionStore, space, intake })
  const modelDeclaredDeveloperIds = Array.isArray(raw?.developerSessionIds)
    ? [...new Set(raw.developerSessionIds.filter(nonEmpty).map(item => item.trim()))]
    : []
  const claimedKind = nonEmpty(raw?.kind) ? raw.kind.trim().toLowerCase() : null
  if (claimedKind !== null && !['self-test', 'independent'].includes(claimedKind)) {
    throw makeError('INVALID_VERIFICATION_KIND', '验证性质只能是 self-test（开发自测）或 independent（独立验证）。', createError)
  }

  let verificationKind
  let independenceBasis = null
  let independenceLimited = false
  let independenceLimitReason = null
  if (claimedKind === 'self-test') {
    verificationKind = 'self-test'
    independenceBasis = trustedDeveloperIds.includes(sessionId) ? 'developer-session' : 'declared-self-test'
  } else if (modelDeclaredDeveloperIds.includes(sessionId)) {
    if (claimedKind === 'independent') {
      throw makeError('INDEPENDENCE_VIOLATION', `会话 ${sessionId} 声明参与了本单开发，属于开发自测，不能冒充独立验证。`, createError)
    }
    verificationKind = 'self-test'
    independenceBasis = 'declared-self-test'
  } else if (trustedDeveloperIds.length > 0) {
    if (trustedDeveloperIds.includes(sessionId)) {
      if (claimedKind === 'independent') {
        throw makeError('INDEPENDENCE_VIOLATION', `会话 ${sessionId} 参与了本单开发，属于开发自测，不能冒充独立验证。`, createError)
      }
      verificationKind = 'self-test'
      independenceBasis = 'developer-session'
    } else if (sessionController && typeof sessionController.list === 'function') {
      const parties = trustedDeveloperIds.map(id => ({ sessionId: id, label: '开发执行会话' }))
      try {
        await assertIndependentParticipant({
          sessionController,
          candidate: { sessionId },
          parties,
          role: '验证者',
          action: '提交独立验证',
          stateLabel: '验证独立性',
          codes: {
            controllerRequired: 'LINEAGE_UNVERIFIED',
            lineageUnverified: 'LINEAGE_UNVERIFIED',
            sessionUnknown: 'SOURCE_MISMATCH',
            notIndependent: 'INDEPENDENCE_VIOLATION',
          },
          makeError: (code, message) => makeError(code, message, createError),
        })
        verificationKind = 'independent'
        independenceBasis = 'lineage-verified'
      } catch (error) {
        if (error?.code === 'SOURCE_MISMATCH') throw error
        if (claimedKind === 'independent') throw error
        if (error?.code === 'INDEPENDENCE_VIOLATION') {
          verificationKind = 'self-test'
          independenceBasis = 'developer-lineage'
        } else {
          verificationKind = 'unverified'
          independenceBasis = 'lineage-unverified'
          independenceLimited = true
          independenceLimitReason = UNVERIFIED_INDEPENDENCE_REASON
        }
      }
    } else if (claimedKind === 'independent') {
      throw makeError('LINEAGE_UNVERIFIED', '缺少宿主会话列表，无法核实独立验证与开发会话的血缘独立性。', createError)
    } else {
      verificationKind = 'unverified'
      independenceBasis = 'lineage-unavailable'
      independenceLimited = true
      independenceLimitReason = UNVERIFIED_INDEPENDENCE_REASON
    }
  } else if (modelDeclaredDeveloperIds.length > 0) {
    // Reject proving independence from an untrusted model-supplied developer list.
    if (claimedKind === 'independent') {
      throw makeError('LINEAGE_UNVERIFIED', '不能从模型声明的开发者列表推导独立验证身份；缺少可信开发执行记录与血缘。', createError)
    }
    verificationKind = 'unverified'
    independenceBasis = 'model-declared-developers-untrusted'
    independenceLimited = true
    independenceLimitReason = UNVERIFIED_INDEPENDENCE_REASON
  } else if (execution?.worktreeMode === 'no-worktree' && (target.kind === 'package' || target.kind === 'website')) {
    if (!sessionController || typeof sessionController.list !== 'function') {
      if (claimedKind === 'independent') {
        throw makeError('LINEAGE_UNVERIFIED', '缺少宿主会话列表，无法核实外部产物验证会话的身份与独立性。', createError)
      }
      verificationKind = 'unverified'
      independenceBasis = 'lineage-unavailable'
      independenceLimited = true
      independenceLimitReason = UNVERIFIED_INDEPENDENCE_REASON
    } else {
      let listed
      try {
        listed = await sessionController.list({}, AbortSignal.timeout(30_000))
      } catch {
        listed = null
      }
      const rows = Array.isArray(listed?.items) ? listed.items : null
      const row = rows ? rows.find(item => item.sessionId === sessionId) ?? null : null
      if (!row || row.parentSessionId) {
        if (claimedKind === 'independent') {
          throw makeError(row?.parentSessionId ? 'INDEPENDENCE_VIOLATION' : 'LINEAGE_UNVERIFIED', row?.parentSessionId ? '子代理或派生会话不能作为独立验证者。' : '宿主会话列表无法核实当前验证会话身份。', createError)
        }
        verificationKind = 'unverified'
        independenceBasis = row?.parentSessionId ? 'non-root-session' : 'lineage-unverified'
        independenceLimited = true
        independenceLimitReason = UNVERIFIED_INDEPENDENCE_REASON
      } else {
        verificationKind = 'independent'
        independenceBasis = 'external-artifact-no-local-code'
      }
    }
  } else {
    if (claimedKind === 'independent') {
      throw makeError('LINEAGE_UNVERIFIED', UNVERIFIED_INDEPENDENCE_REASON, createError)
    }
    verificationKind = 'unverified'
    independenceBasis = 'trusted-developer-missing'
    independenceLimited = true
    independenceLimitReason = UNVERIFIED_INDEPENDENCE_REASON
  }

  if (independenceLimited && unrestrictedRequested) {
    throw makeError('LINEAGE_UNVERIFIED', independenceLimitReason ?? UNVERIFIED_INDEPENDENCE_REASON, createError)
  }

  const limitReasons = []
  if (!versionKnown) limitReasons.push(UNKNOWN_VERSION_REASON)
  if (independenceLimited && independenceLimitReason) limitReasons.push(independenceLimitReason)
  if (reuse) {
    limitReasons.push(
      reuse.retestScopes.length > 0
        ? `存在待补测或受影响范围（${reuse.retestScopes.join('、')}）；${reuse.nonFreshDisclaimer}`
        : `仅记录跨版本复用观察（${reuse.reusedScopes.join('、')}）；${reuse.nonFreshDisclaimer}`,
    )
  }
  if (raw?.conclusionLimited === true) {
    limitReasons.push(nonEmpty(raw?.limitationReason) ? sanitizeRecordText(raw.limitationReason).text.slice(0, 300) : '结论已显式限定适用范围。')
  }
  const conclusionLimited = limitReasons.length > 0
  const limitationReason = conclusionLimited ? limitReasons.join(' ') : null
  const onlyReuseLimit = reuse && reuse.retestScopes.length === 0 && versionKnown && !independenceLimited && raw?.conclusionLimited !== true
  const effectiveVerdict = conclusionLimited && PASS_VERDICT_RE.test(rawVerdict)
    ? (onlyReuseLimit ? 'reused' : 'limited')
    : rawVerdict
  const candidate = candidateSummary(execution?.candidateResolution)

  return {
    actualExecutor: {
      sessionId,
      executionId: execution?.id ?? null,
      worktreeMode: execution?.worktreeMode ?? (execution?.worktreePath ? 'worktree' : 'no-worktree'),
    },
    verificationKind,
    independenceBasis,
    developerSessionIds: trustedDeveloperIds,
    target,
    environment,
    versionStatus: versionKnown ? 'known' : 'unknown',
    observedVerdict: rawVerdict,
    effectiveVerdict,
    conclusionLimited,
    limitationReason,
    ...(reuse ? { reuse } : {}),
    ...(candidate ? { candidate } : {}),
  }
}

export function verificationKindLabel(kind) {
  if (kind === 'independent') return '独立验证'
  if (kind === 'self-test') return '开发自测'
  return '独立性未核实'
}

export function verificationNoticeLines(verification) {
  if (!verification) return []
  const kindLabel = verificationKindLabel(verification.verificationKind)
  const t = verification.target ?? {}
  const versionText = verification.versionStatus === 'known'
    ? [t.kind, t.version, t.commit ? t.commit.slice(0, 12) : null, t.digest ? t.digest.slice(0, 19) + '…' : null].filter(Boolean).join(' / ')
    : `不明（${t.kind ?? 'unknown'}${t.url ? ' · ' + t.url : ''}）`
  const envText = verification.environment
    ? (typeof verification.environment === 'string' ? verification.environment : JSON.stringify(verification.environment))
    : '未记录'
  const lines = [
    `验证来源：${kindLabel}（实际执行者 ${verification.actualExecutor?.sessionId ?? '未知'}）`,
    `受验版本：${versionText}`,
    `验证环境：${envText}`,
  ]
  if (verification.conclusionLimited) {
    lines.push(`结论受限：${verification.limitationReason ?? UNKNOWN_VERSION_REASON}`)
  }
  if (verification.reuse) {
    lines.push(...reuseNoticeLines(verification.reuse))
  }
  if (verification.candidate) {
    lines.push(...candidateNoticeLines(verification.candidate).map(line => line.replace(/^- /, '')))
  }
  return lines
}
