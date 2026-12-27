import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { ReleaseError, verifyTargetHead, checkMergeClean } from './release.js'
import { finalCandidateGate } from './final-candidate.js'
import { acknowledgeManualChanges, reviewEvidenceGate } from './review.js'
import { readNativeApprovalTurn } from './final-merge.js'
import { proveIntegrationState, readCloseWatermark, verifyCloseAttribution, issueIdentityOk } from './final-merge.js'
import { findCallerRepos, assertSpaceMainSession } from './intake.js'
import { allSpaceRepos, repositoryKey } from './multi-repo.js'
import { mainIssueIdentity } from './worktree.js'
import { parseIssueReference } from './github-issue.js'
import { assessBranchProtection } from './branch-protection.js'
import { errorFingerprint, projectMainSettleRows } from './diagnostics.js'
import { evaluateMergePolicy, mergePolicyForbids } from './authorization/merge-policy.js'
import { assessJointForSettlement, evaluateJointCoverage, jointDeliveryBlocker, jointHasUnknownApplicability } from './joint/evaluate.js'
import { verifyRepoAcceptance } from './main-acceptance.js'
import { listPendingPostDeliveryRepairs } from './integration/post-delivery-repair.js'

const execFileAsync = promisify(execFile)
const mainSettleChains = new Map()

export const REPO_DELIVERY_FORMAT_TEXT = '批准交付 main=<host/owner/repo#N> repo=<host/owner/repo> candidate=<完整40或64位SHA>'

/** Serialize main-settle work on one main issue inside this host process; unrelated main issues and repos stay parallel. */
async function withMainSettleLock(key, fn) {
  const previous = mainSettleChains.get(key) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(fn)
  const tail = run.catch(() => {})
  mainSettleChains.set(key, tail)
  tail.finally(() => {
    if (mainSettleChains.get(key) === tail) mainSettleChains.delete(key)
  })
  return run
}

function mainRefOf(mainKey, mainNumber) { return mainKey + '#' + mainNumber }
function clip(text, limit = 1000) { const value = String(text ?? ''); return value.length <= limit ? value : value.slice(0, limit) + '…' }

/**
 * The one explicit per-repository approval format, fully anchored: the WHOLE
 * trimmed current user message must be exactly the command. Candidate accepts a
 * full 40-hex or 64-hex Git object id as a complete token; a question mark makes
 * it an inquiry; negation words make it the opposite of an approval. The main
 * issue names the delivery round, the repo names the ONLY repository this
 * authorization touches.
 */
const APPROVAL_NEGATION_RE = /先别|暂不|不批准|别批准|勿批准|拒绝批准|取消批准|不要合入|暂缓|停止/
const APPROVAL_PARSE_RE = /^批准交付\s+main=(\S+?)#(\d+)\s+repo=(\S+)\s+candidate=([0-9a-f]{40}|[0-9a-f]{64})$/

export function parseRepoDeliveryFields(text) {
  if (typeof text !== 'string' || text.trim() === '') throw new ReleaseError('APPROVAL_FORMAT_INVALID', '批准指令为空；可核对格式：' + REPO_DELIVERY_FORMAT_TEXT)
  if (APPROVAL_NEGATION_RE.test(text)) throw new ReleaseError('APPROVAL_NEGATED', '指令含否定/暂缓语义，不构成批准；零登记零写。')
  if (/[？?]/.test(text)) throw new ReleaseError('APPROVAL_FORMAT_INVALID', '问句不是授权；可核对格式：' + REPO_DELIVERY_FORMAT_TEXT)
  const match = APPROVAL_PARSE_RE.exec(text.trim())
  if (!match) throw new ReleaseError('APPROVAL_FORMAT_INVALID', '指令不符合可核对格式「' + REPO_DELIVERY_FORMAT_TEXT + '」（须为整条用户的明确指令；转述、引用、尾随其他命令或只说「批准」都不构成批准）。')
  const [host, owner, repoName] = match[1].split('/')
  if (!host || !owner || !repoName) throw new ReleaseError('APPROVAL_FORMAT_INVALID', 'main 必须是完整仓库身份 <host/owner/repo#N>。')
  const number = Number(match[2])
  if (!Number.isSafeInteger(number) || number <= 0) throw new ReleaseError('APPROVAL_FORMAT_INVALID', 'main 的工单号无效。')
  const [rhost, rowner, rrepo, ...extra] = match[3].split('/')
  if (!rhost || !rowner || !rrepo || extra.length > 0) throw new ReleaseError('APPROVAL_FORMAT_INVALID', 'repo 必须是完整仓库身份 <host/owner/repo>。')
  return { mainKey: match[1], mainNumber: number, repo: match[3], candidateCommit: match[4] }
}

function assertMergeAdapterContract(mergeAdapter) {
  const required = ['authenticate', 'readPr', 'readProtection', 'readCheckConclusions', 'merge']
  if (!mergeAdapter || required.some(name => typeof mergeAdapter[name] !== 'function')) {
    throw new ReleaseError('MERGE_ADAPTER_REQUIRED', '缺少受保护合入适配器（#41 契约：authenticate/readPr/readProtection/readCheckConclusions/readMergeParents/merge）。')
  }
}

function assertIssueAdapterContract(issueAdapter) {
  const required = ['closeIssue', 'readIssue', 'readIssueEvents', 'readIntegrationState']
  if (!issueAdapter || required.some(name => typeof issueAdapter[name] !== 'function')) {
    throw new ReleaseError('ISSUE_ADAPTER_REQUIRED', '缺少工单回执适配器（closeIssue/readIssue/readIssueEvents/readIntegrationState）；没有关闭归因不得关单。')
  }
}

function assertVerifiedAccount(repoBinding) {
  const account = repoBinding?.account
  if (!account || account.status !== 'verified' || typeof account.login !== 'string' || account.login.trim() === '') {
    throw new ReleaseError('ACCOUNT_UNVERIFIED', '绑定仓账号未核实；分仓批准与合入都必须绑定已核实的目标账号。')
  }
  return account.login.trim()
}

async function assertLiveAccount({ mergeAdapter, context, expectedLogin }) {
  if (!mergeAdapter || typeof mergeAdapter.authenticate !== 'function') {
    throw new ReleaseError('MERGE_ADAPTER_AUTH_REQUIRED', '缺少可信适配器的 authenticate 只读账号核对入口；账号未核实不写远端。')
  }
  const auth = await mergeAdapter.authenticate({ worktreePath: context.worktreePath, host: context.host, originUrl: context.originUrl ?? null })
  const login = typeof auth?.login === 'string' ? auth.login.trim() : ''
  if (login === '') throw new ReleaseError('ACCOUNT_UNVERIFIED', 'authenticate 未返回登录名；账号未核实不写远端。')
  if (login !== expectedLogin) throw new ReleaseError('ACCOUNT_MISMATCH', '当前核实账号 ' + login + ' 与批准登记的账号 ' + expectedLogin + ' 不一致；拒绝合入。')
  return login
}

function resolveBoundRepo(space, repoKey) {
  const match = allSpaceRepos(space).find(repo => repositoryKey(repo) === repoKey)
  if (!match) throw new ReleaseError('REPO_NOT_BOUND', '空间「' + (space?.name ?? space?.id) + '」未绑定仓库 ' + repoKey + '；拒绝批准。')
  if (!match.remote || typeof match.remote.url !== 'string' || match.remote.url.trim() === '') {
    throw new ReleaseError('REMOTE_MISSING', '绑定仓库 ' + repoKey + ' 没有可用的 origin 远端，无法核对目标分支。')
  }
  return match
}

function assertTrustedMain({ space, intake, intakeStore, allowClosedForReceipt = false }) {
  if (!intake || intake.spaceId !== space.id) throw new ReleaseError('ISSUE_MISMATCH', '主单不属于该空间。')
  if (!intakeStore || typeof intakeStore.getTakeover !== 'function') throw new ReleaseError('INTAKE_STORE_REQUIRED', '缺少可信接管登记入口，不能核对主单归属。')
  const trusted = intakeStore.getTakeover({ repoKey: intake.repoKey, number: intake.number })
  if (!trusted) throw new ReleaseError('TRUSTED_INTAKE_REQUIRED', '接管登记中没有 ' + intake.repoKey + '#' + intake.number + '；缺可信唯一证据，不能进入分仓交付。')
  if (trusted.spaceId !== space.id) throw new ReleaseError('ISSUE_MISMATCH', '可信接管登记属于其他空间。')
  if (trusted.takeover?.state !== 'taken-over') throw new ReleaseError('SCOPE_CANCELLED', '主单 ' + intake.repoKey + '#' + intake.number + ' 的接管范围为 ' + (trusted.takeover?.state ?? '未知') + '；零写。')
  if (!allowClosedForReceipt && trusted.issueState === 'CLOSED') throw new ReleaseError('MAIN_ALREADY_CLOSED', '主单 ' + intake.repoKey + '#' + intake.number + ' 已关闭；不再分仓交付。')
  return trusted
}

function assertApprovalSource({ userTurn, intake }) {
  if (!userTurn || typeof userTurn !== 'object') throw new ReleaseError('APPROVAL_SOURCE_REQUIRED', '批准必须来自当前原生用户回合的事件流；工具参数或模型生成的字面内容不是批准。')
  const { sessionId, seq, at, text } = userTurn
  if (typeof sessionId !== 'string' || sessionId.trim() === '') throw new ReleaseError('APPROVAL_SOURCE_REQUIRED', '批准回合缺少会话身份。')
  if (sessionId !== intake.mainSessionId) throw new ReleaseError('APPROVAL_SOURCE_SESSION_MISMATCH', '批准回合属于 ' + sessionId + '，不是接管该主单的协调主会话 ' + intake.mainSessionId + '；零登记零写。')
  if (!Number.isSafeInteger(seq) || seq <= 0) throw new ReleaseError('APPROVAL_SOURCE_REQUIRED', '批准回合缺少有效的原生事件序号。')
  if (typeof at !== 'string' || Number.isNaN(Date.parse(at))) throw new ReleaseError('APPROVAL_SOURCE_REQUIRED', '批准回合缺少有效时间戳。')
  if (typeof text !== 'string' || text.trim() === '') throw new ReleaseError('APPROVAL_SOURCE_REQUIRED', '批准回合缺少原文。')
  return { sessionId, seq, at, text }
}

function candidatesForMain(candidateStore, space, mainKey, mainNumber) {
  if (!candidateStore || typeof candidateStore.list !== 'function') throw new ReleaseError('CANDIDATE_STORE_REQUIRED', '缺少最终交付候选登记存储。')
  return candidateStore.list().filter(item => item.spaceId === space.id && item.mainKey === mainKey && item.mainNumber === mainNumber)
}

export function findMainCandidate(candidateStore, space, mainKey, mainNumber, repoKey) {
  const candidates = candidatesForMain(candidateStore, space, mainKey, mainNumber).filter(item => item.repoKey === repoKey)
  if (candidates.length === 0) throw new ReleaseError('CANDIDATE_NOT_FOUND', '主单 ' + mainRefOf(mainKey, mainNumber) + ' 在 ' + repoKey + ' 没有最终交付候选登记；先完成各仓候选递交。')
  if (candidates.length > 1) throw new ReleaseError('CANDIDATE_AMBIGUOUS', '主单 ' + mainRefOf(mainKey, mainNumber) + ' 在 ' + repoKey + ' 有 ' + candidates.length + ' 条候选登记；批准对象必须唯一明确。')
  return candidates[0]
}

function assertCandidateReviewEvidence({ reviewStore, candidate }) {
  if (!reviewStore || typeof reviewStore.getByExecution !== 'function') {
    throw new ReleaseError('EVIDENCE_NOT_USABLE', '缺少生产审查登记存储 reviewStore，不能核对候选来源证据；拒绝写封条。')
  }
  const sources = Array.isArray(candidate.sources) ? candidate.sources : []
  if (sources.length === 0) {
    throw new ReleaseError('EVIDENCE_NOT_USABLE', '最终候选没有任何审查来源记录（sources 为空）；拒绝写封条。')
  }
  return sources.map(source => {
    const label = String(source?.issueKey ?? source?.executionId ?? '?')
    if (!source || typeof source.reviewId !== 'string' || !source.reviewId
      || typeof source.executionId !== 'string' || !source.executionId
      || typeof source.issueKey !== 'string' || !source.issueKey
      || typeof source.candidateCommit !== 'string' || !source.candidateCommit
      || typeof candidate.spaceId !== 'string' || !candidate.spaceId) {
      throw new ReleaseError('EVIDENCE_NOT_USABLE', `候选来源 ${label} 缺少 reviewId/executionId/issueKey/spaceId/candidateCommit 绑定；拒绝混用证据。`)
    }
    const review = reviewStore.getByExecution(source.executionId)
    if (!review || review.id !== source.reviewId || review.executionId !== source.executionId
      || review.issueKey !== source.issueKey || review.spaceId !== candidate.spaceId
      || (typeof reviewStore.getById === 'function' && reviewStore.getById(source.reviewId)?.id !== review.id)) {
      throw new ReleaseError('EVIDENCE_NOT_USABLE', `来源 ${label} 的审查身份与生产审查登记不一致（reviewId/executionId/issueKey/spaceId 核对失败）。`)
    }
    const verdict = reviewEvidenceGate(review, { candidate: source.candidateCommit })
    if (!verdict || verdict.usable !== true) {
      throw new ReleaseError('EVIDENCE_NOT_USABLE', `来源 ${label} 的审查证据不可用：${verdict?.reason ?? '门禁未放行'}`)
    }
    return review
  })
}

function assertUsableCandidate(candidate) {
  if (candidate.status !== 'prepared') throw new ReleaseError('CANDIDATE_NOT_PREPARED', '候选登记状态为 ' + candidate.status + '，尚未递交完成；不批准未递交的版本。')
  const gate = finalCandidateGate(candidate)
  if (gate.usable !== true) throw new ReleaseError('CANDIDATE_NOT_USABLE', '候选当前不可用于交付（' + gate.reason + '）；现场变化须先复验更新候选，再取得对新版本的批准。')
  if (candidate.complete !== true || (candidate.gaps ?? []).length > 0) {
    throw new ReleaseError('CANDIDATE_INCOMPLETE', '候选仍有缺口或未联调项（' + (candidate.gaps ?? []).join('；') + '）；不宣告完成，不批准交付。')
  }
}

/** Deterministic fingerprint of the trusted total plan: identity + inclusion + cancellation, sorted. */
export function planFingerprintOf(trusted) {
  return (Array.isArray(trusted?.plan?.items) ? trusted.plan.items : [])
    .filter(item => item && typeof item.key === 'string')
    .map(item => item.key + '|' + String(item.included === true) + '|' + String(item.cancelled === true))
    .sort()
    .join('\n')
}

/** The trusted plan must be complete: a root naming this exact main and every included child carrying full identity. */
export function assertCompletePlan(trusted) {
  if (trusted?.plan?.truncated === true || trusted?.plan?.ignored?.some(item => String(item?.key ?? '').startsWith('truncated:'))) {
    throw new ReleaseError('PLAN_INCOMPLETE', '可信根计划记录了截断，不能证明执行范围完整。')
  }
  const items = Array.isArray(trusted?.plan?.items) ? trusted.plan.items : []
  if (items.length === 0) throw new ReleaseError('PLAN_INCOMPLETE', '可信台账没有根计划条目；不能证明执行范围完整，零写。')
  const root = items.find(item => item?.role === 'root')
  if (!root || root.key !== trusted.repoKey + '#' + trusted.number) {
    throw new ReleaseError('PLAN_INCOMPLETE', '根计划缺少与主单 ' + trusted.repoKey + '#' + trusted.number + ' 一致的身份；计划可能被截断，零写。')
  }
  const seen = new Set()
  for (const item of items) {
    if (!item || typeof item.key !== 'string' || item.key.trim() === '') throw new ReleaseError('PLAN_INCOMPLETE', '计划条目缺少完整标识；计划可能被截断，零写。')
    if (seen.has(item.key)) throw new ReleaseError('PLAN_INCOMPLETE', '计划条目重复：' + item.key + '；零写。')
    seen.add(item.key)
    if (item.role === 'child' && item.included === true && (typeof item.repoKey !== 'string' || item.repoKey.trim() === '')) {
      throw new ReleaseError('PLAN_INCOMPLETE', '纳入执行的子单 ' + item.key + ' 缺少仓库归属；计划不完整，零写。')
    }
  }
  return trusted
}

/**
 * One repository's authorization is checked against the CURRENT trusted scope inside the
 * main lock before any write: a repository that was revoked or deselected no longer writes
 * even when the main issue stays OPEN and an old approval exists. The repository's planned
 * issue set is compared with the candidate's integrated source set, so adding a member to
 * the SAME repository invalidates the old evidence even at an unchanged SHA (re-verify, never
 * patch the difference). Cancelling another repository does not affect this one.
 */
export function assertRepoSettledScope({ trusted, repoKey, candidate = null }) {
  const scope = trustedScopeOf(trusted)
  if (!scope.repoKeys.has(repoKey)) {
    throw new ReleaseError('APPROVAL_SCOPE_REVOKED', '仓库 ' + repoKey + ' 已不在主单当前可信执行范围内（撤销或未选择）；旧批准不得继续写入。')
  }
  if (candidate === null) return scope
  const planKeys = [...scope.items.entries()].filter(([, item]) => item.repoKey === repoKey).map(([key]) => key).sort()
  const sourceKeys = [...new Set((candidate.sources ?? []).map(source => source.issueKey))].sort()
  const missing = planKeys.filter(key => !sourceKeys.includes(key))
  const extra = sourceKeys.filter(key => !planKeys.includes(key))
  if (missing.length > 0 || extra.length > 0) {
    throw new ReleaseError('CANDIDATE_EVIDENCE_STALE', '仓库 ' + repoKey + ' 的候选来源 [' + sourceKeys.join(', ') + '] 与当前可信计划 [' + planKeys.join(', ') + '] 不一致（缺 ' + (missing.join(', ') || '无') + '；多 ' + (extra.join(', ') || '无') + '）；即使候选 SHA 未变也必须复验，不能补差。')
  }
  return scope
}

/**
 * Resolve a full main issue reference to its trusted intake and space for the CURRENT
 * native session. Mandatory: a real session identity, the recorded coordinator main
 * session, a complete plan, and native workspace membership (findCallerRepos). Missing
 * identity, a truncated plan or a cross-space reference refuses before any write.
 */
export function resolveMainTarget({ store, intakeStore, workspaceRegistry, agent, reference }) {
  const sessionId = agent?.session?.id
  if (typeof sessionId !== 'string' || sessionId.trim() === '') throw new ReleaseError('SESSION_REQUIRED', '必须从真实原生主会话调用；缺会话身份零写。')
  if (!workspaceRegistry || typeof workspaceRegistry.get !== 'function') throw new ReleaseError('WORKSPACE_MISMATCH', '缺少原生工作区登记入口；无法核对会话成员身份，零写。')
  const ref = parseIssueReference(reference)
  const matches = intakeStore.listTakeovers().filter(item => item.number === ref.number
    && String(item.owner).toLowerCase() === ref.owner.toLowerCase()
    && String(item.repo).toLowerCase() === ref.repo.toLowerCase())
  if (matches.length !== 1) throw new ReleaseError('MAIN_NOT_TAKEN_OVER', matches.length === 0 ? '接管台账中没有 ' + ref.key + '。' : ref.key + ' 有 ' + matches.length + ' 条接管记录，无法唯一确定。')
  const intake = matches[0]
  if (intake.parentKey) throw new ReleaseError('MAIN_IDENTITY_MISMATCH', '该引用 ' + ref.key + ' 是子单；分仓交付只以主单为对象。')
  const space = store.getSpace(intake.spaceId)
  if (!space) throw new ReleaseError('ISSUE_MISMATCH', '主单所属空间不存在：' + intake.spaceId)
  if (typeof intake.mainSessionId !== 'string' || intake.mainSessionId !== sessionId) {
    throw new ReleaseError('MAIN_SESSION_MISMATCH', '当前会话 ' + sessionId + ' 不是接管该主单登记的协调主会话 ' + String(intake.mainSessionId) + '；零写。')
  }
  assertSpaceMainSession(intakeStore, space, sessionId)
  let callers
  try {
    callers = findCallerRepos({ listSpaces: () => [space], workspaceRegistry, agent })
  } catch (error) {
    throw new ReleaseError(error?.code ?? 'WORKSPACE_MISMATCH', error?.message ?? '当前会话不是已登记原生工作区成员。')
  }
  if (callers.length === 0) throw new ReleaseError('WORKSPACE_MISMATCH', '当前会话不属于空间「' + space.name + '」的任何已登记原生工作区；跨空间或未建立身份时零写。')
  assertCompletePlan(intakeStore.getTakeover({ repoKey: intake.repoKey, number: intake.number }) ?? intake)
  return { intake, space }
}

function resolveOfficialTarget(repoBinding, candidate) {
  const dev = String(repoBinding?.devBranch?.name ?? '').trim()
  if (dev === '') throw new ReleaseError('TARGET_BRANCH_REQUIRED', '仓库 ' + repositoryKey(repoBinding) + ' 未配置正式目标分支（devBranch）。')
  if (candidate.targetBranch !== dev) throw new ReleaseError('TARGET_BINDING_DRIFT', '候选递交目标 ' + candidate.targetBranch + ' 与当前绑定正式目标 ' + dev + ' 不一致；有歧义时拒绝批准，待用户明确。')
  return dev
}

async function fetchDeliveryBranch({ exec, worktreePath, remoteName, branch }) {
  try {
    await exec('git', ['-C', worktreePath, 'fetch', '--no-tags', remoteName, 'refs/heads/' + branch + ':refs/remotes/' + remoteName + '/' + branch], { timeout: 120_000, maxBuffer: 8 * 1024 * 1024 })
  } catch (error) {
    throw new ReleaseError('CANDIDATE_FETCH_FAILED', '无法只读核对该仓递交分支 ' + branch + ' 的最新提交' + (typeof error?.code === 'number' ? '（git 退出码 ' + error.code + '）' : '') + '。')
  }
}

function adapterContextOf({ repoBinding, repoKey, targetBranch, headBranch }) {
  return {
    worktreePath: repoBinding.workspacePath,
    remoteName: typeof repoBinding.remote?.name === 'string' && repoBinding.remote.name.trim() !== '' ? repoBinding.remote.name.trim() : 'origin',
    host: repoBinding.remote?.host ?? 'github.com',
    owner: repoBinding.remote?.owner ?? repoKey.split('/')[1],
    repo: repoBinding.remote?.repo ?? repoKey.split('/')[2],
    head: headBranch,
    base: targetBranch,
    originUrl: repoBinding.remote?.url ?? null,
    readUrl: repoBinding.remote?.url ?? null,
  }
}

/** Read one PR snapshot back and verify identity + expected head/base (read-only). */
async function readVerifiedPr({ mergeAdapter, context, number, candidateCommit, targetBranch }) {
  const pr = await mergeAdapter.readPr({ ...context, number }).catch(() => null)
  if (!pr) return null
  if (pr.number !== number) return null
  const expectedRepo = `${context.owner}/${context.repo}`.toLowerCase()
  if ([pr.base, pr.head].some(repo => `${repo?.owner}/${repo?.repo}`.toLowerCase() !== expectedRepo)) return null
  if (pr.baseRefName !== targetBranch || pr.headRefName !== context.head) return null
  if (typeof pr.headSha !== 'string' || pr.headSha !== candidateCommit) return null
  return pr
}

/**
 * T38 (#47): bind the user's explicit per-repository approval to that repo's
 * pinned final candidate (exact SHA, bound official target, verified account,
 * native user-turn source). The approval NEVER extends beyond the named repo:
 * other repositories, older candidates and unauthorized scopes gain nothing.
 * Re-approving a changed candidate supersedes the old approval atomically
 * (history preserved). mergeAuthorized stays false.
 */
export async function approveRepoDelivery({
  space, intake, intakeStore, repoKey, candidateCommit, candidateStore, mainSettleStore, mergeAdapter,
  userTurn, exec = execFileAsync, jointSource = null,
  authorizationStore = null, policyIssueKey = null, assertPreWrite = null,
}) {
  if (!mainSettleStore || typeof mainSettleStore.approve !== 'function') throw new ReleaseError('MAIN_SETTLE_STORE_REQUIRED', '缺少分仓交付登记入口。')
  assertMergeAdapterContract(mergeAdapter)
  assertTrustedMain({ space, intake, intakeStore })
  const main = mainIssueIdentity(intake)
  if (intake.parentKey) throw new ReleaseError('MAIN_IDENTITY_MISMATCH', '批准的 ' + intake.repoKey + '#' + intake.number + ' 是子单；分仓批准必须点名主单。')
  const repoBinding = resolveBoundRepo(space, repoKey)
  const expectedLogin = assertVerifiedAccount(repoBinding)
  const source = assertApprovalSource({ userTurn, intake })
  return withMainSettleLock(mainRefOf(main.key, main.number), async () => {
    const policyIssue = policyIssueKey ?? (main.key + '#' + main.number)
    const assertNotForbidden = (phaseText) => {
      if (!authorizationStore) return
      const forbids = mergePolicyForbids({ store: authorizationStore, repoKey, issueKey: policyIssue, spaceId: space.id })
      if (forbids.forbidden) {
        throw new ReleaseError('MERGE_FORBIDDEN_BY_POLICY', '写前策略复核（' + phaseText + '）：当前预设授权策略明确禁止合入 ' + repoKey + '（来源：' + String(forbids.source) + '）；禁止优先，人工确认不能覆盖；零登记零写入。')
      }
    }
    const assertAuthority = async (phase) => {
      if (typeof assertPreWrite === 'function') await assertPreWrite({ phase, spaceId: space.id, repoKey, candidateCommit, targetBranch: null })
    }
    assertNotForbidden('批准入口')
    await assertAuthority('approve-entry')
    const candidate = findMainCandidate(candidateStore, space, main.key, main.number, repoKey)
    assertUsableCandidate(candidate)
    if (candidateCommit !== candidate.headCommit) {
      throw new ReleaseError('APPROVAL_CANDIDATE_MISMATCH', '指令所写候选 ' + candidateCommit + ' 与 ' + repoKey + ' 现场实际候选 ' + candidate.headCommit + ' 不一致（批准 A 时已是 B）；零登记零写。')
    }
    // 主单仍 OPEN 时单仓也可能被撤销：批准前按同一可信计划核对该仓仍授权，候选来源须与计划一致。
    const trustedNow = intakeStore.getTakeover({ repoKey: intake.repoKey, number: intake.number })
    assertCompletePlan(trustedNow)
    assertRepoSettledScope({ trusted: trustedNow, repoKey, candidate })
    if (jointSource) {
      const joint = await evaluateJointCoverage({
        jointSource, candidateStore, spaceId: space.id, mainKey: main.key, mainNumber: main.number,
        repoKey, headCommit: candidate.headCommit, planRepoKeys: trustedScopeOf(trustedNow).repoKeys,
      })
      if (joint.complete !== true) {
        throw new ReleaseError(jointHasUnknownApplicability(joint) ? 'JOINT_APPLICABILITY_UNKNOWN' : 'JOINT_EVIDENCE_REQUIRED',
          '批准前复核联验证据未通过，' + repoKey + ' 候选 ' + candidate.headCommit.slice(0, 12) + ' 必须等待：' + jointDeliveryBlocker(joint))
      }
    }
    const targetBranch = resolveOfficialTarget(repoBinding, candidate)
    const context = adapterContextOf({ repoBinding, repoKey, targetBranch, headBranch: candidate.headBranch })
    const login = await assertLiveAccount({ mergeAdapter, context, expectedLogin })
    const targetHead = await verifyTargetHead({ exec, worktreePath: repoBinding.workspacePath, remoteName: context.remoteName, targetBranch })
    const existing = mainSettleStore.getActiveByRepo({ spaceId: space.id, mainKey: main.key, mainNumber: main.number, repoKey })
    if (existing && existing.candidateId === candidate.id && existing.approval.candidateCommit === candidate.headCommit
      && existing.target.branch === targetBranch && existing.pr.number === candidate.pr.number) {
      return { record: existing, superseded: false, reused: true }
    }
    if (existing?.pendingWrite) {
      throw new ReleaseError('PREVIOUS_DELIVERY_UNVERIFIED', repoKey + ' 上一次合入的结果尚待核实，不能用新的批准替换写入记录。')
    }
    // 异步核实（账号/目标读取）之后、批准写入之前：复核生命周期/主管授权与禁止优先策略。
    assertNotForbidden('批准写入前')
    await assertAuthority('approve-seal')
    assertNotForbidden('批准同步复核')
    const record = mainSettleStore.approve({
      spaceId: space.id, mainKey: main.key, mainNumber: main.number, repoKey,
      candidateId: candidate.id, pr: { number: candidate.pr.number, url: candidate.pr.url },
      approval: {
        candidateCommit: candidate.headCommit,
        targetBranch,
        approvedBy: login,
        approvedAt: new Date().toISOString(),
        instruction: source.text,
        source: { kind: 'native-user-turn', sessionId: source.sessionId, seq: source.seq, at: source.at },
      },
      target: { branch: targetBranch, head: targetHead, verifiedAt: new Date().toISOString() },
      supersedes: existing ? existing.id : null,
    })
    return { record, superseded: existing !== undefined, reused: false }
  })
}

/**
 * Preset-policy authorization for ONE repository's exact pinned candidate of a main issue
 * (#123 merge-policy -> preset-policy approval in main-settle ledger). Never synthesizes a
 * human user turn; re-runs fresh policy evaluation against current candidate and target.
 */
export async function authorizeRepoDeliveryByPreset({
  space, intake, intakeStore, repoKey, candidateCommit = null, candidateStore, reviewStore, mainSettleStore, mergeAdapter,
  authorizationStore, authorizeMergeModel = null, policyIssueKey = null, jointSource = null, exec = execFileAsync,
  assertPreWrite = null,
}) {
  if (!mainSettleStore || typeof mainSettleStore.approve !== 'function') throw new ReleaseError('MAIN_SETTLE_STORE_REQUIRED', '缺少分仓交付登记入口。')
  if (!authorizationStore || typeof authorizationStore.policy !== 'function' || typeof authorizationStore.revision !== 'function') {
    throw new ReleaseError('MERGE_POLICY_STORE_REQUIRED', '预设策略分仓核权需要用户维护的授权策略存储。')
  }
  assertMergeAdapterContract(mergeAdapter)
  assertTrustedMain({ space, intake, intakeStore })
  const main = mainIssueIdentity(intake)
  if (intake.parentKey) throw new ReleaseError('MAIN_IDENTITY_MISMATCH', '批准的 ' + intake.repoKey + '#' + intake.number + ' 是子单；分仓批准必须点名主单。')
  const policyIssue = policyIssueKey ?? (main.key + '#' + main.number)
  const repoBinding = resolveBoundRepo(space, repoKey)
  const expectedLogin = assertVerifiedAccount(repoBinding)
  return withMainSettleLock(mainRefOf(main.key, main.number), async () => {
    const candidate = findMainCandidate(candidateStore, space, main.key, main.number, repoKey)
    assertUsableCandidate(candidate)
    if (candidateCommit !== null && candidateCommit !== candidate.headCommit) {
      throw new ReleaseError('APPROVAL_CANDIDATE_MISMATCH', '请求核权的候选 ' + candidateCommit + ' 与 ' + repoKey + ' 当前固定候选 ' + candidate.headCommit + ' 不一致（旧候选拒绝）；零登记零写。')
    }
    const trustedNow = intakeStore.getTakeover({ repoKey: intake.repoKey, number: intake.number })
    assertCompletePlan(trustedNow)
    assertRepoSettledScope({ trusted: trustedNow, repoKey, candidate })
    if (jointSource) {
      const joint = await evaluateJointCoverage({
        jointSource, candidateStore, spaceId: space.id, mainKey: main.key, mainNumber: main.number,
        repoKey, headCommit: candidate.headCommit, planRepoKeys: trustedScopeOf(trustedNow).repoKeys,
      })
      if (joint.complete !== true) {
        throw new ReleaseError(jointHasUnknownApplicability(joint) ? 'JOINT_APPLICABILITY_UNKNOWN' : 'JOINT_EVIDENCE_REQUIRED',
          '预设策略核权前复核联验证据未通过，' + repoKey + ' 候选 ' + candidate.headCommit.slice(0, 12) + ' 必须等待：' + jointDeliveryBlocker(joint))
      }
    }
    const reviews = assertCandidateReviewEvidence({ reviewStore, candidate })
    const targetBranch = resolveOfficialTarget(repoBinding, candidate)
    const context = adapterContextOf({ repoBinding, repoKey, targetBranch, headBranch: candidate.headBranch })
    const login = await assertLiveAccount({ mergeAdapter, context, expectedLogin })
    const targetHead = await verifyTargetHead({ exec, worktreePath: repoBinding.workspacePath, remoteName: context.remoteName, targetBranch })
    const existing = mainSettleStore.getActiveByRepo({ spaceId: space.id, mainKey: main.key, mainNumber: main.number, repoKey })
    if (existing?.pendingWrite) {
      throw new ReleaseError('PREVIOUS_DELIVERY_UNVERIFIED', repoKey + ' 上一次合入的结果尚待核实，不能用新的策略授权替换写入记录。')
    }
    const review = reviews[0]
    const lastRound = Array.isArray(review.rounds) ? review.rounds.filter(item => Number.isSafeInteger(item?.round)).at(-1) : null
    const testsPassing = Array.isArray(lastRound?.tests) ? lastRound.tests.length > 0 && lastRound.tests.every(entry => entry.exitCode === 0) : true
    const evidence = {
      reviewId: review.id, reviewRound: lastRound?.round ?? 1, reviewStatus: review.status, testsPassing,
      releaseId: candidate.id, prNumber: candidate.pr.number, targetHead,
      candidateCommit: candidate.headCommit, targetBranch, sourceVerified: true,
    }
    let evaluation = null
    let policyVerified = false
    for (let attempt = 0; attempt < 3 && !policyVerified; attempt += 1) {
      evaluation = await evaluateMergePolicy({
        store: authorizationStore, repoKey, issueKey: policyIssue, spaceId: space.id,
        targetBranch, candidateCommit: candidate.headCommit, authorizeModel: authorizeMergeModel, evidence,
      })
      if (evaluation.effect !== 'allow') {
        const code = evaluation.forbidden || evaluation.effect === 'deny' || evaluation.reason === 'forbidden'
          ? 'MERGE_FORBIDDEN_BY_POLICY' : 'MERGE_POLICY_CONFIRM_REQUIRED'
        throw new ReleaseError(code, '预设策略未允许 ' + repoKey + ' 合入候选 ' + candidate.headCommit.slice(0, 12) + '（effect=' + evaluation.effect + '，reason=' + evaluation.reason + '）；未产生分仓批准，零写入。')
      }
      // 异步核实（账号/目标读取、模型判定）之后、写批准之前：复核当前授权、空间/Hive 生命周期与最新策略。
      if (typeof assertPreWrite === 'function') await assertPreWrite({ phase: 'approve', spaceId: space.id, repoKey, candidateCommit: candidate.headCommit, targetBranch })
      // 以下为同步最终复核（到 approve 写入之间没有 await）：禁止优先、策略修订一致、候选与范围未变。
      const forbidsNow = mergePolicyForbids({ store: authorizationStore, repoKey, issueKey: policyIssue, spaceId: space.id })
      if (forbidsNow.forbidden) {
        throw new ReleaseError('MERGE_FORBIDDEN_BY_POLICY', '写前策略复核：当前预设授权策略明确禁止合入 ' + repoKey + '（来源：' + String(forbidsNow.source) + '）；禁止优先，零登记零写入。')
      }
      if (authorizationStore.revision() !== evaluation.policyRevision) continue
      const freshCandidate = findMainCandidate(candidateStore, space, main.key, main.number, repoKey)
      assertUsableCandidate(freshCandidate)
      if (freshCandidate.id !== candidate.id || freshCandidate.headCommit !== candidate.headCommit || freshCandidate.targetBranch !== targetBranch) {
        throw new ReleaseError('CANDIDATE_MOVED_SINCE_APPROVAL', '写前复核：' + repoKey + ' 的固定候选在核权期间变化，旧核权不得沿用；零登记零写入。')
      }
      const freshTrusted = intakeStore.getTakeover({ repoKey: intake.repoKey, number: intake.number })
      assertCompletePlan(freshTrusted)
      assertRepoSettledScope({ trusted: freshTrusted, repoKey, candidate: freshCandidate })
      policyVerified = true
    }
    if (!policyVerified) {
      throw new ReleaseError('MERGE_POLICY_CONFIRM_REQUIRED', '写前策略复核：策略修订在核实期间持续变化，未产生分仓批准，零写入；请按最新策略重新发起。')
    }
    if (existing && existing.status === 'delivered' && existing.approval.candidateCommit === candidate.headCommit) {
      return { record: existing, superseded: false, reused: true, evaluation }
    }
    if (existing && existing.status === 'approved' && !existing.holdReason && existing.candidateId === candidate.id
      && existing.approval.candidateCommit === candidate.headCommit && existing.target.branch === targetBranch
      && existing.approval.source?.kind === 'preset-policy' && existing.approval.source.policyRevision === evaluation.policyRevision) {
      return { record: existing, superseded: false, reused: true, evaluation }
    }
    const now = new Date().toISOString()
    const record = mainSettleStore.approve({
      spaceId: space.id, mainKey: main.key, mainNumber: main.number, repoKey,
      candidateId: candidate.id, pr: { number: candidate.pr.number, url: candidate.pr.url },
      approval: {
        candidateCommit: candidate.headCommit, targetBranch, approvedBy: login, approvedAt: now,
        instruction: '预设策略授权分仓交付（策略判定，不是用户发言）：main=' + main.key + '#' + main.number + ' repo=' + repoKey + ' target=' + targetBranch + ' candidate=' + candidate.headCommit + '；策略修订 ' + evaluation.policyRevision + ' · ' + evaluation.mode + ' · ' + evaluation.reason,
        source: {
          kind: 'preset-policy', policyRevision: evaluation.policyRevision, mode: evaluation.mode,
          modeSource: evaluation.modeSource, modeSourceRule: evaluation.modeSourceRule,
          reason: evaluation.reason, evaluatedAt: now,
          allowlistMatch: evaluation.evidence.allowlistMatch, model: evaluation.evidence.model,
          evidence: { ...evidence, policyRevision: evaluation.policyRevision },
        },
      },
      target: { branch: targetBranch, head: targetHead, verifiedAt: now },
      supersedes: existing ? existing.id : null,
    })
    return { record, superseded: existing !== undefined, reused: false, evaluation }
  })
}

/**
 * FORMAL native entry: approve one exact pinned candidate of ONE repository for
 * the named main issue from the current real coordinator agent/session. Reads
 * the current-turn human user message (seq/time/source/text) from the native
 * session events, verifies the caller is a registered native workspace member
 * of a bound space and the recorded space main session (intake ledger), then
 * validates repo / main / full candidate SHA against the trusted ledgers.
 */
export async function approveRepoDeliveryFromNative({
  agent, listSpaces, workspaceRegistry, intakeStore, candidateStore, mainSettleStore, mergeAdapter,
  exec = execFileAsync, jointSource = null, authorizationStore = null, policyIssueKey = null, assertPreWrite = null,
}) {
  if (!intakeStore || typeof intakeStore.getTakeover !== 'function' || typeof listSpaces !== 'function') {
    throw new ReleaseError('APPROVAL_SOURCE_REQUIRED', '缺少原生接管台账或空间入口；不能核对批准来源。')
  }
  const turn = await readNativeApprovalTurn(agent)
  const fields = parseRepoDeliveryFields(turn.text)
  let callers
  try {
    callers = findCallerRepos({ listSpaces, workspaceRegistry, agent })
  } catch (error) {
    throw new ReleaseError(error?.code ?? 'WORKSPACE_MISMATCH', error?.message ?? '当前会话不是已登记原生工作区成员。')
  }
  if (callers.length === 0) throw new ReleaseError('WORKSPACE_MISMATCH', '当前会话不是任何已绑定空间的已登记原生工作区成员；不能批准。')
  // #46 的会话成员校验要求会话 cwd 位于被批准仓库的工作区；主会话固定在协调仓工作区，
  // 因此分仓批准按「空间成员 + 空间绑定该仓」核对：会话是本空间已登记工作区成员，且指令
  // 所写仓库绑定在本空间内。授权仍只覆盖点名的这一仓。
  const space = callers.map(entry => entry.space).find(candidate =>
    allSpaceRepos(candidate).some(repo => repositoryKey(repo) === fields.repo))
  if (!space) throw new ReleaseError('REPO_NOT_BOUND', '当前原生会话所在空间未绑定指令所写仓库 ' + fields.repo + '；拒绝批准。')
  const sessionId = agent.session.id
  try {
    assertSpaceMainSession(intakeStore, space, sessionId)
  } catch (error) {
    throw new ReleaseError(error?.code ?? 'MAIN_SESSION_MISMATCH', error?.message ?? '不是空间总管主会话。')
  }
  const trusted = intakeStore.getTakeover({ repoKey: fields.mainKey, number: fields.mainNumber })
  if (!trusted || trusted.spaceId !== space.id) throw new ReleaseError('MAIN_NOT_TAKEN_OVER', '接管台账中没有空间「' + space.name + '」的主单 ' + fields.mainKey + '#' + fields.mainNumber + '；拒绝批准。')
  if (trusted.mainSessionId !== sessionId) {
    throw new ReleaseError('MAIN_SESSION_MISMATCH', '批准回合属于 ' + sessionId + '，不是接管该主单记录的协调主会话 ' + String(trusted.mainSessionId) + '；零登记零写。')
  }
  const mainIdentity = mainIssueIdentity(trusted)
  if (mainIdentity.key !== fields.mainKey || mainIdentity.number !== fields.mainNumber) {
    throw new ReleaseError('MAIN_IDENTITY_MISMATCH', '接管记录显示 ' + trusted.repoKey + '#' + trusted.number + ' 从属于 ' + String(trusted.parentKey) + '；点名主单与台账不一致，拒绝批准。')
  }
  return approveRepoDelivery({
    space, intake: trusted, intakeStore, repoKey: fields.repo, candidateCommit: fields.candidateCommit,
    candidateStore, mainSettleStore, mergeAdapter, jointSource,
    userTurn: { sessionId, seq: turn.seq, at: turn.at, text: turn.text }, exec,
    authorizationStore, policyIssueKey, assertPreWrite,
  })
}

/**
 * T38 (#47): merge ONE repo's approved exact candidate into the bound official
 * target through the REAL #41 protected-merge contract, then read back and prove
 * the real result (merge commit parents [base, candidate] + containment in the
 * official target via the single #42 integration-state proof). Only the named
 * repo is touched: no approval means no write, another repo's authorization
 * never extends here, and a candidate that moved since approval is refused
 * (Q111: re-verify the affected version and obtain a new approval). Crash-safe:
 * a pre-write seal pins candidate/base/PR and re-entry recovers read-only.
 */

const MAIN_RECEIPT_BASIS_SOURCE = '（诊断核对依据 main-settle\\|([A-Z][A-Z0-9_]{0,63})\\|([A-Za-z0-9_-]{1,100}) 指纹 ([0-9a-f]{16})）'
const RECEIPT_DELIVER_PROMPT_RE = new RegExp('^请核对主单分仓交付回执 main=([A-Za-z0-9._-]+/[A-Za-z0-9._-]+#[0-9]+) repo=([A-Za-z0-9._-]+/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+)' + MAIN_RECEIPT_BASIS_SOURCE + '；请使用 hive_deliver_main_delivery 只读核对已合入事实并补本地回执，不重新合并、不批准其他仓、不关主单。?$')
const RECEIPT_CLOSE_PROMPT_RE = new RegExp('^请核对主单关单回执 main=([A-Za-z0-9._-]+/[A-Za-z0-9._-]+#[0-9]+)' + MAIN_RECEIPT_BASIS_SOURCE + '；请使用 hive_settle_main_issue 只读归因核对并补本地 settled 回执，不重关主单、不合并 PR。?$')

/**
 * Single generator for diagnostic main-settle handoff drafts so the native user
 * turn constraint parser below can match the exact draft with zero drift.
 */
export function buildMainReceiptPrompt({ mode, mainShort, repoKey, code, recordId, fingerprint }) {
  const basis = '（诊断核对依据 main-settle|' + code + '|' + recordId + ' 指纹 ' + fingerprint + '）'
  return mode === 'merge'
    ? '请核对主单分仓交付回执 main=' + mainShort + ' repo=' + repoKey + basis + '；请使用 hive_deliver_main_delivery 只读核对已合入事实并补本地回执，不重新合并、不批准其他仓、不关主单。'
    : '请核对主单关单回执 main=' + mainShort + basis + '；请使用 hive_settle_main_issue 只读归因核对并补本地 settled 回执，不重关主单、不合并 PR。'
}

/**
 * Parse the native user turn text (#81 readCurrentTurnUserText discipline).
 * - No main-settle / diagnostic marker at all -> restricted:false (normal tool path).
 * - Any main-settle/diagnostic marker present -> must be ONE exact, single-line
 *   draft for THIS tool kind with valid binding fields, no extra text/commands.
 */
export function parseMainReceiptDirective(text, toolKind) {
  const raw = typeof text === 'string' ? text.trim() : ''
  if (!raw.includes('诊断核对依据') && !raw.includes('main-settle')) return { restricted: false, ok: true }
  if (!raw || /[\r\n]/.test(raw)) {
    return { restricted: true, ok: false, code: 'MAIN_RECEIPT_DIRECTIVE_INVALID', reason: '回执核对草稿必须是单行完整指令，不允许附加多行或其他命令。' }
  }
  const dm = toolKind === 'deliver' ? RECEIPT_DELIVER_PROMPT_RE.exec(raw) : null
  const cm = toolKind === 'settle' ? RECEIPT_CLOSE_PROMPT_RE.exec(raw) : null
  if (dm) {
    return { restricted: true, ok: true, mode: 'merge', basis: { kind: 'main-settle', code: dm[3], recordId: dm[4], fingerprint: dm[5], mainRaw: dm[1], repo: dm[2] } }
  }
  if (cm) {
    return { restricted: true, ok: true, mode: 'close', basis: { kind: 'main-settle', code: cm[2], recordId: cm[3], fingerprint: cm[4], mainRaw: cm[1], repo: null } }
  }
  const wrongTool = toolKind === 'deliver' ? RECEIPT_CLOSE_PROMPT_RE.test(raw) : RECEIPT_DELIVER_PROMPT_RE.test(raw)
  return {
    restricted: true, ok: false,
    code: wrongTool ? 'MAIN_RECEIPT_TOOL_MISMATCH' : 'MAIN_RECEIPT_DIRECTIVE_INVALID',
    reason: wrongTool ? '当前原生草稿限定的是另一个核对工具，工具参数不能改变草稿限定的工具。' : '原生回合中的 main-settle 诊断核对标记损坏、格式不符或夹带了额外指令；拒绝执行，零远端写零本地写。',
  }
}

function parseMainIssueKeyText(issueKey) {
  if (typeof issueKey !== 'string') return null
  const hashIndex = issueKey.lastIndexOf('#')
  if (hashIndex <= 0) return null
  const repoKey = issueKey.slice(0, hashIndex)
  const numText = issueKey.slice(hashIndex + 1)
  if (!/^\d+$/.test(numText) || !/^[^/]+\/[^/]+\/[^/]+$/.test(repoKey)) return null
  const number = Number.parseInt(numText, 10)
  return Number.isSafeInteger(number) && number > 0 ? { repoKey, number } : null
}

function nonEmptyText(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/**
 * Shared read-only assessment for ONE exact projectable main-settle row.
 * Used by recheck / retryPlan AND re-run inside the main-settle lock for native
 * receipt drafts. Never writes any store or remote. Remote reads only via
 * mergeAdapter.readPr/authenticate, issueAdapter read methods and formal
 * proveIntegrationState / verifyCloseAttribution with verified account identity.
 */
export async function assessMainSettleRow({
  code, issueKey, deliveryId, fingerprint,
  store = null, intakeStore = null, executionStore = null, candidateStore = null,
  readMainSettles = null, mergeAdapter = null, issueAdapter = null,
  expectedMode = null, expectedRepoKey = null, expectedSpaceId = null, skipScopeProof = false,
  jointSource = null,
} = {}) {
  const target = parseMainIssueKeyText(issueKey)
  if (!target) return { outcome: 'stale-version', reason: '主单标识不是完整的 host/owner/repo#N，未匹配任何可投影待核实行。' }
  let doc = null
  try { doc = typeof readMainSettles === 'function' ? readMainSettles() : null } catch { doc = null }
  if (!doc || !Array.isArray(doc.deliveries) || !Array.isArray(doc.summaries)) {
    return { outcome: 'unclear', reason: '主单交付登记不可读，无法核对回执或封条；保持零写入。' }
  }
  const matches = projectMainSettleRows(doc).filter(row => row.id === deliveryId && row.issueKey === issueKey && row.code === code)
  if (matches.length !== 1) {
    return { outcome: 'stale-version', reason: '该主单回执行不是当前可投影的待核实行（kind/code/主单/记录 ID 不匹配或已完成），零远端调用。' }
  }
  const row = matches[0]
  if ((expectedMode === 'merge' && row.recordType !== 'delivery') || (expectedMode === 'close' && row.recordType !== 'summary')) {
    return { outcome: 'stale-version', reason: '行类型与工具核对限定不符，零远端调用。' }
  }
  if (expectedRepoKey && row.repoKey !== expectedRepoKey) {
    return { outcome: 'stale-version', reason: '行分仓与工具参数分仓不一致，零远端调用。' }
  }
  const expectedFp = errorFingerprint({ errorKind: 'main-settle', code: row.code, issueKey: row.issueKey, deliveryId: row.id, mainSettles: doc })
  if (typeof fingerprint !== 'string' || !/^[0-9a-f]{16}$/.test(fingerprint) || !expectedFp || expectedFp !== fingerprint) {
    return { outcome: 'stale-version', reason: '该主单回执或封条状态已不是当前显示版本；请刷新诊断后重查（零远端调用）。' }
  }
  const mainNumber = target.number
  const mainRepoKey = target.repoKey
  const mainShort = mainRepoKey.split('/').slice(1).join('/') + '#' + mainNumber
  const delivery = row.recordType === 'delivery' ? doc.deliveries.find(item => item?.id === deliveryId) ?? null : null
  const summary = row.recordType === 'summary' ? doc.summaries.find(item => item?.id === deliveryId) ?? null : null
  if (!delivery && !summary) return { outcome: 'stale-version', reason: '待核实记录已不存在（本地状态已推进），零远端调用。' }
  const spaceId = delivery ? delivery.spaceId : summary.spaceId
  let space = null
  try { space = store && typeof store.getSpace === 'function' ? store.getSpace(spaceId) : null } catch { space = null }
  if (!space || (expectedSpaceId && space.id !== expectedSpaceId)) return { outcome: 'blocked', reason: '记录所属空间不存在或不一致，拒绝生成回执核对。' }
  let trusted = null
  try { trusted = intakeStore && typeof intakeStore.getTakeover === 'function' ? intakeStore.getTakeover({ repoKey: mainRepoKey, number: mainNumber }) : null } catch { trusted = null }
  if (!trusted || trusted.spaceId !== spaceId || trusted.takeover?.state !== 'taken-over') {
    return { outcome: 'blocked', reason: '主单接管状态已撤销或不属于该空间，不提供回执草稿。' }
  }
  if (delivery && trusted.issueState === 'CLOSED') {
    return { outcome: 'blocked', reason: '主单已关闭，不提供分仓交付回执草稿。' }
  }
  if (!Array.isArray(trusted.plan?.items) || trusted.plan.items.length === 0 || trusted.plan.truncated === true) {
    return { outcome: 'unclear', reason: '可信总计划不完整，现场不明确，不生成重试草稿。' }
  }
  let executions = null
  try {
    if (executionStore && typeof executionStore.list === 'function') executions = executionStore.list()
  } catch { executions = null }
  if (!Array.isArray(executions)) {
    return { outcome: 'unclear', reason: '执行登记不可读，无法排除生效的人工停止门闩；保持零写入、零草稿。' }
  }
  const scopeIssueKeys = new Set([issueKey, ...trusted.plan.items.map(item => item?.key).filter(Boolean)])
  if (executions.some(item => scopeIssueKeys.has(item?.issueKey) && item?.manualGate?.active === true)) {
    return { outcome: 'blocked', reason: '主单范围内存在生效的人工停止门闩，回执核对保持人工停止。' }
  }
  const planNow = planFingerprintOf(trusted)

  if (delivery) {
    const repoBinding = allSpaceRepos(space).find(item => repositoryKey(item) === delivery.repoKey)
    if (!repoBinding) return { outcome: 'blocked', reason: '分仓未绑定在当前空间内，拒绝生成重试草稿。' }
    if (!candidateStore || typeof candidateStore.list !== 'function') return { outcome: 'unclear', reason: '候选登记不可读，无法排除候选变化（零远端调用）。' }
    let candidates = null
    try { candidates = candidateStore.list() } catch { candidates = null }
    if (!Array.isArray(candidates)) return { outcome: 'unclear', reason: '候选登记不可读，无法排除候选变化（零远端调用）。' }
    const scoped = candidates.filter(item => item?.spaceId === spaceId && item?.mainKey === mainRepoKey && item?.mainNumber === mainNumber && item?.repoKey === delivery.repoKey)
    if (scoped.length !== 1) return { outcome: 'unclear', reason: '候选登记数量与主单交付记录不一致，现场不明确，不提供重试。' }
    const cand = scoped[0]
    if (cand.headCommit !== delivery.approval?.candidateCommit || cand.id !== delivery.candidateId || cand.pr?.number !== delivery.pr?.number || cand.stale === true || cand.status !== 'prepared') {
      return { outcome: 'blocked', reason: '批准后的候选已变化或已失效（候选版本/PR/状态不符或 stale），旧批准不得沿用；不生成重试草稿。' }
    }
    if (delivery.pendingWrite?.prNumber != null && delivery.pendingWrite.prNumber !== delivery.pr?.number) {
      return { outcome: 'unclear', reason: '写封条 PR 与登记 PR 不一致，现场不明确，不提供重试。' }
    }
    if (typeof mergeAdapter?.readPr !== 'function' || typeof mergeAdapter?.authenticate !== 'function' || typeof issueAdapter?.readIntegrationState !== 'function') {
      return { outcome: 'unclear', reason: '远端只读适配器不完整（需要 readPr/authenticate/readIntegrationState），不提供重试草稿。' }
    }
    const context = adapterContextOf({ repoBinding, repoKey: delivery.repoKey, targetBranch: delivery.approval.targetBranch, headBranch: null })
    const auth = await Promise.resolve(mergeAdapter.authenticate({ worktreePath: context.worktreePath, host: context.host, originUrl: context.originUrl ?? null })).catch(() => null)
    const expectedApprover = nonEmptyText(delivery.approval?.approvedBy) ?? (() => { try { return assertVerifiedAccount(repoBinding) } catch { return null } })()
    if (!expectedApprover || !auth || auth.login !== expectedApprover) {
      return { outcome: 'unclear', reason: '远端只读账号核实未通过（账号缺失、不可读或与批准登记账号不一致），不生成重试草稿。' }
    }
    const pr = await Promise.resolve(mergeAdapter.readPr({ ...context, number: delivery.pr.number })).catch(() => null)
    if (!pr || pr.number !== delivery.pr.number) return { outcome: 'unclear', reason: '只读 PR 读取失败或编号不符；不提供重试草稿。' }
    if (pr.baseRefName !== delivery.approval.targetBranch || pr.headSha !== delivery.approval.candidateCommit) {
      return { outcome: 'blocked', reason: '远端 PR 的目标分支或 head 与批准记录不一致，不生成重试草稿。' }
    }
    const mergeCommit = nonEmptyText(pr.mergeCommitSha)
    if (pr.merged !== true || !mergeCommit) {
      return { outcome: 'unclear', reason: '只读核对未能证明远端 PR #' + delivery.pr.number + ' 已合入成功（远端 reopen/未合入/缺 merge SHA）；未知事实保持待核实，不提供重试草稿。' }
    }
    const baseTip = nonEmptyText(delivery.pendingWrite?.phase === 'merge' ? delivery.pendingWrite.base : (delivery.target?.head ?? delivery.pendingWrite?.base))
    if (!baseTip) return { outcome: 'unclear', reason: '本地缺少可证明的基准提交（target.head / pendingWrite.base），不做猜测，不提供重试草稿。' }
    const proof = await proveIntegrationState({
      issueAdapter, context, targetBranch: delivery.approval.targetBranch,
      mergeCommit, baseTip, candidateCommit: delivery.approval.candidateCommit,
    }).catch(() => ({ proved: false, reason: 'INTEGRATION_STATE_UNREADABLE' }))
    if (!proof.proved) {
      return { outcome: 'unclear', reason: '只读合入证明未通过（' + String(proof.reason ?? 'UNPROVED') + '）：合并提交父链/目标包含/改动完整性未证实，不生成重试草稿。' }
    }
    return {
      outcome: 'retryable', mode: 'merge', repoKey: delivery.repoKey, spaceId: space.id,
      mainShort, mergeCommit, base: baseTip, proof,
      reason: '只读核对确认远端 PR #' + delivery.pr.number + ' 已合入且合并证明（父链=登记基准+候选、包含于正式目标、改动未回退/篡改）通过；可在锁内复验后补本地回执，零远端写。',
    }
  }

  if (summary.status === 'settled' || summary.mainClose) return { outcome: 'stale-version', reason: '主单已登记 settled 摘要，无需重试。' }
  if (!summary.closeSealAt) return { outcome: 'unclear', reason: '主单未处于关单写封条窗口，不适用关单回执核对。' }
  if (summary.planFingerprint !== planNow) {
    return { outcome: 'blocked', reason: '可信总计划与关单封条计划指纹不一致（范围或纳入成员已变化），拒绝生成重试草稿。' }
  }
  if (!summary.mainCloseAttempt || !nonEmptyText(summary.mainCloseAttempt.closedAt)) {
    return { outcome: 'unclear', reason: '关单写封条在盘但本次成功响应回执缺失；即使远端显示 closed 也不证明本次来源，永不重关、不提供重试草稿。' }
  }
  const mainRepoBinding = allSpaceRepos(space).find(item => repositoryKey(item) === mainRepoKey) ?? (space.multiRepoMode ? space.coordinationRepo : space.repo)
  if (!mainRepoBinding) return { outcome: 'blocked', reason: '主仓未绑定在当前空间内，不生成重试草稿。' }
  if (typeof issueAdapter?.readIssue !== 'function' || typeof issueAdapter?.readIssueEvents !== 'function' || typeof mergeAdapter?.authenticate !== 'function') {
    return { outcome: 'unclear', reason: '只读适配器不完整（需要 readIssue/readIssueEvents/authenticate），不生成重试草稿。' }
  }
  let expectedLogin = null
  try { expectedLogin = assertVerifiedAccount(mainRepoBinding) } catch { expectedLogin = null }
  if (!expectedLogin) return { outcome: 'unclear', reason: '绑定主仓账号未核实，无法核对关单演员身份，不生成重试草稿。' }
  const mainContext = adapterContextOf({ repoBinding: mainRepoBinding, repoKey: mainRepoKey, targetBranch: null, headBranch: null })
  const auth = await Promise.resolve(mergeAdapter.authenticate({ worktreePath: mainContext.worktreePath, host: mainContext.host, originUrl: mainContext.originUrl ?? null })).catch(() => null)
  if (!auth || auth.login !== expectedLogin) {
    return { outcome: 'unclear', reason: '当前只读认证账号与绑定主仓已核实账号不一致，不生成关单归因草稿。' }
  }
  const closeVerdict = await verifyCloseAttribution({
    issueAdapter, context: mainContext, intake: trusted,
    attempt: summary.mainCloseAttempt, watermark: summary.closeWatermark ?? null, expectedLogin,
  }).catch(() => ({ state: 'unreadable' }))
  if (closeVerdict.state !== 'attributed') {
    return { outcome: 'unclear', reason: '只读关单归因核对未通过（' + String(closeVerdict.state) + '）：状态、身份、水位、唯一最新 closed 事件、演员或 closed_at 未确证为本次操作，不提供重试草稿。' }
  }
  if (!skipScopeProof) {
    // Consistency with formal settleMainIssue: attribution alone is not enough while the
    // trusted scope's per-repo formal delivery proof (target containment/parents/candidate) fails.
    const scopeCheck = await proveScopeDeliveriesReadOnly({ space, trusted, mainKey: mainRepoKey, mainSettlesDoc: doc, mainSettleStore: null, candidateStore, issueAdapter, jointSource })
    if (scopeCheck.remaining.length > 0 || scopeCheck.scope.repoKeys.size === 0) {
      const detail = scopeCheck.remaining.map(repoKey => repoKey + ':' + String(scopeCheck.remainingReasons[repoKey] ?? 'unproved')).join(', ')
      return { outcome: 'unclear', reason: '关单归因通过但正式范围逐仓交付证明未通过（' + (detail || 'empty-scope') + '）；整体交付不可证，不提供重试草稿。' }
    }
  }
  return {
    outcome: 'retryable', mode: 'close', spaceId: space.id, mainShort, closeVerdict,
    reason: '关单成功响应锚点与正式只读归因（身份、水位、唯一最新 closed 事件、演员与 closed_at）完全一致；可交 hive_settle_main_issue 锁内补本地 settled 回执。',
  }
}

export async function deliverApprovedRepo({
  space, intake, intakeStore, repoKey, candidateStore, reviewStore = null, mainSettleStore, mergeAdapter, issueAdapter,
  exec = execFileAsync, receiptBasis = null, receiptDeps = null, jointSource = null,
  authorizationStore = null, authorizeMergeModel = null, policyIssueKey = undefined,
  assertPreWrite = null, beforeMerge = null,
}) {
  if (!mainSettleStore || typeof mainSettleStore.getActiveByRepo !== 'function') throw new ReleaseError('MAIN_SETTLE_STORE_REQUIRED', '缺少分仓交付登记入口。')
  assertMergeAdapterContract(mergeAdapter)
  assertIssueAdapterContract(issueAdapter)
  assertTrustedMain({ space, intake, intakeStore })
  const main = mainIssueIdentity(intake)
  const repoBinding = resolveBoundRepo(space, repoKey)
  return withMainSettleLock(mainRefOf(main.key, main.number), async () => {
    let record = mainSettleStore.getActiveByRepo({ spaceId: space.id, mainKey: main.key, mainNumber: main.number, repoKey })
    if (!record) {
      throw new ReleaseError('APPROVAL_REQUIRED', '主单 ' + mainRefOf(main.key, main.number) + ' 的 ' + repoKey + ' 没有用户明确批准（仓库 + 精确候选）的交付登记；检查通过不授予发布权限。')
    }
    const context = adapterContextOf({ repoBinding, repoKey, targetBranch: record.approval.targetBranch, headBranch: null })
    const checkReceiptWrite = async () => {
      if (typeof assertPreWrite === 'function') await assertPreWrite({ phase: 'merge-receipt', spaceId: space.id, repoKey, candidateCommit: record.approval.candidateCommit, targetBranch: record.approval.targetBranch })
      if (authorizationStore) {
        const forbidsReceipt = mergePolicyForbids({ store: authorizationStore, repoKey, issueKey: policyIssueKey !== undefined ? policyIssueKey : (main.key + '#' + main.number), spaceId: space.id })
        if (forbidsReceipt.forbidden) {
          throw new ReleaseError('MERGE_FORBIDDEN_BY_POLICY', '回执写前策略复核：当前预设授权策略明确禁止合入 ' + repoKey + '（来源：' + String(forbidsReceipt.source) + '）；零本地回执写入。')
        }
      }
    }
    // Re-verify the native turn, fingerprint, row, manual gate and merge proof inside the lock.
    // Only seal/delivered reuse or proven local receipt completion is reachable;
    // every refusal throws BEFORE any local or remote write and never enters merge.
    if (receiptBasis) {
      let mainRef = null
      try { mainRef = parseIssueReference(receiptBasis.mainRaw) } catch { mainRef = null }
      const recordMainKey = String(record.mainKey ?? main.key)
      if (!mainRef || (mainRef.repoKey + '#' + mainRef.number).toLowerCase() !== (recordMainKey + '#' + record.mainNumber).toLowerCase()) {
        throw new ReleaseError('MAIN_RECEIPT_MAIN_MISMATCH', '原生草稿 main 与锁内待核实记录主单不一致；零远端写零本地写。')
      }
      const verdict = await assessMainSettleRow({
        code: receiptBasis.code, issueKey: recordMainKey + '#' + record.mainNumber, deliveryId: receiptBasis.recordId,
        fingerprint: receiptBasis.fingerprint, store: receiptDeps?.store ?? null, intakeStore,
        executionStore: receiptDeps?.executionStore ?? null, candidateStore, readMainSettles: receiptDeps?.readMainSettles ?? null,
        mergeAdapter, issueAdapter, expectedMode: 'merge', expectedRepoKey: repoKey, expectedSpaceId: space.id,
      })
      if (receiptBasis.recordId !== record.id || verdict.outcome !== 'retryable' || verdict.mode !== 'merge') {
        const code = verdict.outcome === 'stale-version' ? 'MAIN_RECEIPT_STALE' : 'MAIN_RECEIPT_NOT_PROVEN'
        throw new ReleaseError(code, code + '：回执核对限定未通过（' + verdict.outcome + '）：' + verdict.reason + ' 未写远端，未写本地回执。')
      }
      // assessMainSettleRow already ran inside this main-settle lock; reuse its exact proof
      // instead of a second integration-state fetch (one proof, one set of assumptions).
      const proof = verdict.proof && verdict.proof.proved === true ? verdict.proof : null
      if (!proof) throw new ReleaseError('MERGE_UNCONFIRMED', '锁内合入证明缺失；零远端写零本地写。')
      if (typeof receiptDeps?.verifyTurn === 'function') await receiptDeps.verifyTurn()
      if (record.status === 'delivered') return { record, delivered: true, reused: true, proof, receiptOnly: true }
      await checkReceiptWrite()
      const updated = mainSettleStore.recordReceipt(record.id, {
        state: 'confirmed', phase: 'merge', prNumber: record.pr.number, prUrl: record.pr.url,
        head: verdict.mergeCommit, base: verdict.base,
        detail: '诊断核对草稿限定：主单锁内复验原生草稿、指纹、人工门、候选与合入父链证明通过；只读补本地回执，零远端写。',
      })
      return { record: updated ?? record, delivered: true, held: false, receiptOnly: true }
    }
    // Delivered once: re-prove the real integration state read-only, never rewrite.
    if (record.status === 'delivered') {
      const proof = await proveIntegrationState({
        issueAdapter, context, targetBranch: record.approval.targetBranch,
        mergeCommit: record.delivery.headAfter, baseTip: record.delivery.headBefore, candidateCommit: record.approval.candidateCommit,
      }).catch(() => ({ proved: false, reason: 'INTEGRATION_STATE_UNREADABLE' }))
      return { record, delivered: true, reused: true, proof }
    }
    const candidate = findMainCandidate(candidateStore, space, main.key, main.number, repoKey)
    const mergeContext = { ...context, head: candidate.headBranch }
    // 写封条优先：未知窗口只读恢复，绝不以授权/候选更新覆盖旧封条。
    if (!record.pendingWrite) {
      if (candidate.id !== record.candidateId || candidate.headCommit !== record.approval.candidateCommit) {
        throw new ReleaseError('CANDIDATE_MOVED_SINCE_APPROVAL', repoKey + ' 批准的候选 ' + record.approval.candidateCommit + ' 已不是当前固定候选 ' + candidate.headCommit + '；不夹带新版本。请先更新证据复验候选，再重新取得用户明确批准。')
      }
      // 任何远端读/写之前：在主单锁内按当前可信计划判定该仓仍在授权范围，且候选来源与计划一致。
      const trustedNow = intakeStore.getTakeover({ repoKey: intake.repoKey, number: intake.number })
      assertCompletePlan(trustedNow)
      assertRepoSettledScope({ trusted: trustedNow, repoKey, candidate })
      assertUsableCandidate(candidate)
      // #216：合入前必要工作记录未存档时等待；零封条、零远端写入。已存在写封条时只走只读恢复，不重走闸门。
      if (typeof beforeMerge === 'function') {
        const recordGate = await beforeMerge({ phase: 'merge', record, repoKey, mainKey: main.key, mainNumber: main.number, trusted: trustedNow, candidate })
        if (recordGate?.allow === false) return { record, delivered: false, held: true, reason: recordGate.reason ?? 'DELIVERY_RECORDS_MISSING', readiness: recordGate.readiness ?? null }
      }
      if (jointSource) {
        const joint = await evaluateJointCoverage({
          jointSource, candidateStore, spaceId: space.id, mainKey: main.key, mainNumber: main.number,
          repoKey, headCommit: candidate.headCommit, planRepoKeys: trustedScopeOf(trustedNow).repoKeys,
        })
        if (joint.complete !== true) {
          throw new ReleaseError(jointHasUnknownApplicability(joint) ? 'JOINT_APPLICABILITY_UNKNOWN' : 'JOINT_EVIDENCE_REQUIRED',
            '合入前复核联验证据未通过，' + repoKey + ' 候选 ' + candidate.headCommit.slice(0, 12) + ' 必须等待：' + jointDeliveryBlocker(joint))
        }
      }
      // 未建写封条的新递交路径：在拉取远端分支引用或触碰写前，按生产 reviewStore
      // 复核已登记的来源证据；已写封条/已交付仍走只读恢复。
      assertCandidateReviewEvidence({ reviewStore, candidate })
    }
    await assertLiveAccount({ mergeAdapter, context, expectedLogin: record.approval.approvedBy })
    const pr = await readVerifiedPr({
      mergeAdapter, context: mergeContext, number: record.pr.number, candidateCommit: candidate.headCommit, targetBranch: record.approval.targetBranch,
    })
    if (!pr) {
      record = mainSettleStore.hold(record.id, { code: 'PR_STATE_UNKNOWN', detail: '合入前只读读回：' + repoKey + ' 的唯一最终 PR 与候选 ' + candidate.headCommit + ' / 目标 ' + record.approval.targetBranch + ' 不匹配或不可读；暂停该仓合入，待远端可读回核对。' })
      return { record, delivered: false, held: true, reason: 'PR_STATE_UNKNOWN' }
    }
    // —— 合入相位 ——
    if (record.pendingWrite?.phase === 'merge') {
      // 有写封条：未知窗口只走只读恢复，绝不再次写远端。
      const recoveredHead = await verifyTargetHead({ exec, worktreePath: repoBinding.workspacePath, remoteName: context.remoteName, targetBranch: record.approval.targetBranch })
      if (record.target.head !== recoveredHead && recoveredHead !== pr.mergeCommitSha) {
        record = mainSettleStore.updateTarget(record.id, { head: recoveredHead, verifiedAt: new Date().toISOString() })
      }
      let proofResult = null
      if (pr.merged === true && typeof pr.mergeCommitSha === 'string' && pr.mergeCommitSha.trim() !== '') {
        proofResult = await proveIntegrationState({ issueAdapter, context, targetBranch: record.approval.targetBranch, mergeCommit: pr.mergeCommitSha.trim(), baseTip: record.pendingWrite.base, candidateCommit: record.pendingWrite.candidateCommit })
        if (proofResult.proved) {
          await checkReceiptWrite()
          record = mainSettleStore.recordReceipt(record.id, {
            state: 'confirmed', phase: 'merge', prNumber: record.pr.number, prUrl: record.pr.url,
            head: pr.mergeCommitSha.trim(), base: record.pendingWrite.base,
            detail: '分仓合入只读恢复：写封条窗口后读回 PR 已合并，合并提交父节点与目标包含证明通过，直接确认，零重复写。',
          })
          return { record, delivered: true, held: false }
        }
      }
      const recoverReason = proofResult && !proofResult.proved ? proofResult.reason : 'MERGE_UNCONFIRMED'
      record = mainSettleStore.hold(record.id, { code: recoverReason, detail: '写封条（候选 ' + record.pendingWrite.candidateCommit + '、基准 ' + record.pendingWrite.base + '、PR #' + record.pendingWrite.prNumber + '）仍在未知窗口：远端未读回已合并或父节点/目标包含证明未过；保持只读待核实，不重写。' })
      return { record, delivered: false, held: true, reason: recoverReason }
    }
    if (pr.merged === true) {
      if (typeof pr.mergeCommitSha !== 'string' || pr.mergeCommitSha.trim() === '') {
        record = mainSettleStore.hold(record.id, { code: 'MERGE_PROOF_UNAVAILABLE', detail: repoKey + ' 的 PR 读回为已合并但缺少 merge_commit_sha；单独的 merged 标记不能证明本次回执，保持待核实。' })
        return { record, delivered: false, held: true, reason: 'MERGE_PROOF_UNAVAILABLE' }
      }
      const recordedBase = record.target.head
      const proof = await proveIntegrationState({ issueAdapter, context, targetBranch: record.approval.targetBranch, mergeCommit: pr.mergeCommitSha.trim(), baseTip: recordedBase, candidateCommit: candidate.headCommit })
      if (!proof.proved) {
        record = mainSettleStore.hold(record.id, { code: proof.reason, detail: repoKey + ' 的 PR 已合并标记读回，但合并提交父节点/目标包含证明未过；不视为本次交付，保持待核实。' })
        return { record, delivered: false, held: true, reason: proof.reason }
      }
      await checkReceiptWrite()
      record = mainSettleStore.recordReceipt(record.id, {
        state: 'confirmed', phase: 'merge', prNumber: record.pr.number, prUrl: record.pr.url,
        head: pr.mergeCommitSha.trim(), base: recordedBase,
        detail: repoKey + ' 的 PR 读回已合并且合并提交证明通过（父节点 = 登记基准+候选、包含于正式目标）；只读确认，未发新写。',
      })
      return { record, delivered: true, held: false }
    }
   if (pr.state !== 'open' || pr.mergeable !== true) {
      const notMergeableCode = pr.mergeable === false ? 'PR_NOT_MERGEABLE' : 'PR_STATE_UNKNOWN'
      record = mainSettleStore.hold(record.id, { code: notMergeableCode, detail: repoKey + ' 的 PR mergeable=' + String(pr.mergeable) + '（必须明确 true；未知零写）；该仓暂停，待可读回并重新核对。' })
      return { record, delivered: false, held: true, reason: notMergeableCode }
    }
    const reviews = assertCandidateReviewEvidence({ reviewStore, candidate })
    for (const review of reviews) {
      await acknowledgeManualChanges({ reviewStore, reviewId: review.id, exec })
    }
    assertCandidateReviewEvidence({ reviewStore, candidate })
    const targetHead = await verifyTargetHead({ exec, worktreePath: repoBinding.workspacePath, remoteName: context.remoteName, targetBranch: record.approval.targetBranch })
    if (record.target.head !== targetHead) {
      record = mainSettleStore.updateTarget(record.id, { head: targetHead, verifiedAt: new Date().toISOString() })
    }
    // 候选（专用递交分支的精确头）只保证在远端固定；merge-tree 只读试合并前把它取到绑定工作区的远端跟踪引用。
    await fetchDeliveryBranch({ exec, worktreePath: repoBinding.workspacePath, remoteName: context.remoteName, branch: candidate.headBranch })
    const merge = await checkMergeClean({ exec, worktreePath: repoBinding.workspacePath, targetHead, candidateCommit: candidate.headCommit })
    if (!merge.clean) {
      record = mainSettleStore.hold(record.id, {
        code: 'TARGET_CONFLICT',
        detail: repoKey + ' 的正式目标 ' + record.approval.targetBranch + ' 已前进到 ' + targetHead + ' 并与批准的候选 ' + candidate.headCommit + ' 冲突；该仓暂停合入。待冲突解决产生新候选后，更新证据（复验）并重新取得用户明确批准。',
      })
      return { record, delivered: false, held: true, reason: 'TARGET_CONFLICT' }
    }
    let protection
    try {
      const raw = await mergeAdapter.readProtection({ ...context, branch: record.approval.targetBranch })
      protection = assessBranchProtection(raw, { branch: record.approval.targetBranch })
    } catch (error) {
      record = mainSettleStore.hold(record.id, {
        code: typeof error?.code === 'string' && error.code.startsWith('PROTECTION_') ? error.code : 'PROTECTION_UNREADABLE',
        detail: repoKey + ' 的正式目标保护规则无法完整核对（' + (error?.code ?? 'UNKNOWN') + '）：' + clip(error?.message ?? error) + '；无法证明则不写。',
      })
      return { record, delivered: false, held: true, reason: 'PROTECTION_UNPROVED' }
    }
    if (protection.requiredChecks.length > 0) {
      const conclusions = await mergeAdapter.readCheckConclusions({ ...context, sha: candidate.headCommit }).catch(() => null)
      const byName = new Map((conclusions ?? []).map(entry => [String(entry.name ?? '').toLowerCase(), entry.conclusion]))
      const failed = protection.requiredChecks.filter(name => byName.get(String(name).toLowerCase()) !== 'success')
      if (failed.length > 0) {
        record = mainSettleStore.hold(record.id, { code: 'PROTECTION_CHECK_UNSATISFIED', detail: repoKey + ' 的保护规则要求的检查未通过：' + failed.join(', ') + '；不合入。' })
        return { record, delivered: false, held: true, reason: 'PROTECTION_CHECK_UNSATISFIED' }
      }
    }
    // 写前最后只读核对当前 base/head（TOCTOU）：目标在检查期间前进则放弃本次写。
    const freshHead = await verifyTargetHead({ exec, worktreePath: repoBinding.workspacePath, remoteName: context.remoteName, targetBranch: record.approval.targetBranch })
    if (freshHead !== targetHead) {
      record = mainSettleStore.updateTarget(record.id, { head: freshHead, verifiedAt: new Date().toISOString() })
      record = mainSettleStore.hold(record.id, { code: 'TARGET_MOVED', detail: repoKey + ' 的保护核对期间正式目标前进（' + targetHead.slice(0, 7) + ' → ' + freshHead.slice(0, 7) + '）；本次放弃写入，重新核对后再试。' })
      return { record, delivered: false, held: true, reason: 'TARGET_MOVED' }
    }
    const freshPr = await readVerifiedPr({ mergeAdapter, context: mergeContext, number: record.pr.number, candidateCommit: candidate.headCommit, targetBranch: record.approval.targetBranch })
    if (!freshPr || freshPr.state !== 'open' || freshPr.merged === true || freshPr.mergeable !== true) {
      record = mainSettleStore.hold(record.id, { code: 'HEAD_MOVED', detail: repoKey + ' 的写前复核 PR head/base 已变化；放弃本次写入，重新核对。' })
      return { record, delivered: false, held: true, reason: 'HEAD_MOVED' }
    }
    // 持久写封条：钉住精确候选 + 原始基准 + PR，崩溃后只读恢复。
    // 写前最后复核（异步核实之后、任何持久写入之前）：范围、审查证据、写前授权/生命周期、
    // 禁止优先与预设策略修订；策略/授权在异步期间被收紧或更换则零封条零合入。
    let sealVerified = false
    let sealEvaluation = null
    const sealPolicyIssue = policyIssueKey !== undefined ? policyIssueKey : (main.key + '#' + main.number)
    for (let attempt = 0; attempt < 3 && !sealVerified; attempt += 1) {
      // 先核对写前授权/生命周期与禁止优先策略，再做会 await 的模型复评和记录门复核，
      // 最后在其后同步再查一次；这样异步期间的禁止/改档/换任/暂停都不会产生封条。
      if (authorizationStore) {
        const forbids = mergePolicyForbids({ store: authorizationStore, repoKey, issueKey: sealPolicyIssue, spaceId: space.id })
        if (forbids.forbidden) {
          throw new ReleaseError('MERGE_FORBIDDEN_BY_POLICY', '写前策略复核：当前预设授权策略明确禁止合入 ' + repoKey + '（来源：' + String(forbids.source) + '）；禁止优先，零封条零写入。')
        }
      }
      if (typeof assertPreWrite === 'function') await assertPreWrite({ phase: 'merge-seal', spaceId: space.id, repoKey, candidateCommit: candidate.headCommit, targetBranch: record.approval.targetBranch })
      if (typeof beforeMerge === 'function') {
        const check = beforeMerge({ phase: 'merge', record, repoKey, mainKey: main.key, mainNumber: main.number, trusted: intakeStore.getTakeover({ repoKey: intake.repoKey, number: intake.number }), candidate })
        const recordGate = typeof check?.then === 'function' ? await check : check
        if (recordGate?.allow === false) return { record, delivered: false, held: true, reason: recordGate.reason ?? 'DELIVERY_RECORDS_MISSING', readiness: recordGate.readiness ?? null }
      }
      if (authorizationStore && record.approval.source?.kind === 'preset-policy') {
        sealEvaluation = await evaluateMergePolicy({
          store: authorizationStore, repoKey, issueKey: sealPolicyIssue, spaceId: space.id,
          targetBranch: record.approval.targetBranch, candidateCommit: candidate.headCommit,
          authorizeModel: authorizeMergeModel,
          evidence: { ...(record.approval.source.evidence ?? {}), candidateCommit: candidate.headCommit, targetBranch: record.approval.targetBranch, targetHead: freshHead },
        })
        if (sealEvaluation.effect !== 'allow') {
          const code = sealEvaluation.forbidden || sealEvaluation.effect === 'deny' || sealEvaluation.reason === 'forbidden'
            ? 'MERGE_FORBIDDEN_BY_POLICY' : 'MERGE_POLICY_CONFIRM_REQUIRED'
          throw new ReleaseError(code, '写前策略复核：预设策略已变更（修订 ' + sealEvaluation.policyRevision + '），对 ' + repoKey + ' 候选 ' + candidate.headCommit.slice(0, 12) + ' 当前判定为 ' + sealEvaluation.effect + '（' + sealEvaluation.reason + '）；必须重新核权，零封条零写入。')
        }
      }
      // 以上模型复评/记录门均可能 await：其后再次核对写前授权、生命周期、现任主管，零封条拒绝异步撤权。
      if (typeof assertPreWrite === 'function') await assertPreWrite({ phase: 'merge-seal', spaceId: space.id, repoKey, candidateCommit: candidate.headCommit, targetBranch: record.approval.targetBranch })
      // 以下为同步最终复核（到 markPendingWrite 之间没有 await）：
      const trustedFresh = intakeStore.getTakeover({ repoKey: intake.repoKey, number: intake.number })
      assertTrustedMain({ space, intake, intakeStore })
      assertCompletePlan(trustedFresh)
      assertRepoSettledScope({ trusted: trustedFresh, repoKey, candidate })
      assertCandidateReviewEvidence({ reviewStore, candidate })
      const freshCandidate = findMainCandidate(candidateStore, space, main.key, main.number, repoKey)
      if (freshCandidate.id !== candidate.id || freshCandidate.headCommit !== candidate.headCommit) {
        throw new ReleaseError('CANDIDATE_MOVED_SINCE_APPROVAL', repoKey + ' 批准的候选 ' + candidate.headCommit + ' 已是旧候选（当前 ' + freshCandidate.headCommit + '）；零封条零合入。')
      }
      if (authorizationStore) {
        const forbidsNow = mergePolicyForbids({ store: authorizationStore, repoKey, issueKey: sealPolicyIssue, spaceId: space.id })
        if (forbidsNow.forbidden) {
          throw new ReleaseError('MERGE_FORBIDDEN_BY_POLICY', '写前策略复核：当前预设授权策略明确禁止合入 ' + repoKey + '（来源：' + String(forbidsNow.source) + '）；禁止优先，零封条零写入。')
        }
        if (record.approval.source?.kind === 'preset-policy' && (!sealEvaluation || authorizationStore.revision() !== sealEvaluation.policyRevision)) continue
      }
      sealVerified = true
    }
    if (!sealVerified) {
      throw new ReleaseError('MERGE_POLICY_CONFIRM_REQUIRED', '写前策略复核：策略修订在核实期间持续变化，零封条零合入；请重新发起。')
    }
    record = mainSettleStore.markPendingWrite(record.id, { phase: 'merge', candidateCommit: candidate.headCommit, base: targetHead, prNumber: record.pr.number })
    let reply = null
    try {
      reply = await mergeAdapter.merge({ ...mergeContext, number: record.pr.number, candidateCommit: candidate.headCommit })
    } catch (error) {
      record = mainSettleStore.recordReceipt(record.id, {
        state: 'pending', phase: 'merge', prNumber: record.pr.number, prUrl: record.pr.url,
        head: null, base: targetHead,
        detail: repoKey + ' 的合入递交被拒绝或结果未知（' + (error?.code ?? 'UNKNOWN') + '）：' + clip(error?.message ?? error, 400),
      })
      if (error?.code === 'MERGE_CONFLICT') {
        // 409 可信拒绝：未合入，清封条，允许重新核对后再试。
        record = mainSettleStore.clearPendingWrite(record.id)
        record = mainSettleStore.hold(record.id, { code: 'MERGE_CONFLICT', detail: repoKey + ' 的远端明确拒绝合并（冲突）；封条已清，待解决后按新证据重新批准。' })
        return { record, delivered: false, held: true, reason: 'MERGE_CONFLICT' }
      }
      return { record, delivered: false, held: true, reason: error?.code ?? 'MERGE_UNCONFIRMED' }
    }
    const mergeCommit = typeof reply?.sha === 'string' && reply.sha.trim() !== '' ? reply.sha.trim() : null
    if (!mergeCommit) {
      record = mainSettleStore.recordReceipt(record.id, {
        state: 'unmatched', phase: 'merge', prNumber: record.pr.number, prUrl: record.pr.url,
        head: null, base: targetHead, detail: repoKey + ' 的合入回执缺少合并提交 SHA；保持待核实（封条保留），只读恢复。',
      })
      return { record, delivered: false, held: true, reason: 'MERGE_REPLY_INVALID' }
    }
    const proof = await proveIntegrationState({ issueAdapter, context, targetBranch: record.approval.targetBranch, mergeCommit, baseTip: targetHead, candidateCommit: candidate.headCommit })
    if (!proof.proved) {
      record = mainSettleStore.recordReceipt(record.id, {
        state: 'unmatched', phase: 'merge', prNumber: record.pr.number, prUrl: record.pr.url,
        head: mergeCommit, base: targetHead,
        detail: repoKey + ' 的合入回执收到（' + mergeCommit.slice(0, 7) + '）但父节点/目标包含证明未过（' + proof.reason + '）；保持待核实（封条保留），不重写远端。',
      })
      return { record, delivered: false, held: true, reason: proof.reason }
    }
    record = mainSettleStore.recordReceipt(record.id, {
      state: 'confirmed', phase: 'merge', prNumber: record.pr.number, prUrl: record.pr.url,
      head: mergeCommit, base: targetHead,
      detail: repoKey + ' 的分仓合入读回核实：合并提交 ' + mergeCommit.slice(0, 7) + ' 父节点 = [' + targetHead.slice(0, 7) + ', ' + candidate.headCommit.slice(0, 7) + '] 且包含于正式目标 ' + record.approval.targetBranch + '；保护规则核对通过（必需检查 ' + (protection.requiredChecks.length > 0 ? protection.requiredChecks.join(', ') : '无') + '）。',
    })
    return { record, delivered: true, held: false }
  })
}

/**
 * The complete, currently non-cancelled executable scope comes from the TRUSTED
 * root plan (intake ledger), never from which candidate rows happen to exist:
 * a planned repository with no candidate is still in scope and keeps the main
 * issue open.
 */
export function trustedScopeOf(trusted) {
  const items = new Map()
  const repoKeys = new Set()
  if (trusted?.scope && typeof trusted.scope === 'object' && trusted.scope.state === 'cancelled') return { items, repoKeys }
  for (const item of Array.isArray(trusted?.plan?.items) ? trusted.plan.items : []) {
    if (item?.role !== 'child' || item.included !== true || item.cancelled === true) continue
    if (typeof item.key !== 'string' || typeof item.repoKey !== 'string' || item.repoKey.trim() === '') continue
    if (trusted.coordinationOnly && item.repoKey === trusted.repoKey) continue
    items.set(item.key, item)
    repoKeys.add(item.repoKey)
  }
  return { items, repoKeys }
}

function repoBindingOf(space, repoKey) {
  return allSpaceRepos(space).find(repo => repositoryKey(repo) === repoKey) ?? null
}

function latestCandidateFor(candidates, repoKey) {
  return candidates.filter(item => item.repoKey === repoKey)
    .sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')))
    .at(-1) ?? null
}

function summaryEntry({ trusted, repoKey, repoBinding, candidate, record }) {
  const entry = {
    repoKey,
    candidateId: candidate?.id ?? null,
    pr: candidate?.pr ? { number: candidate.pr.number, url: candidate.pr.url } : null,
    approvedVersion: record?.approval?.candidateCommit ?? candidate?.headCommit ?? null,
    deliveredVersion: record?.delivery?.headAfter ?? null,
    changes: [...new Set((candidate?.sources ?? []).flatMap(source => source.changedFiles ?? []).concat(candidate?.drift?.advancedFiles ?? []))].sort(),
    risks: [...(candidate?.risks ?? [])],
    gaps: [...(candidate?.gaps ?? [])],
    sources: (candidate?.sources ?? []).map(source => source.issueKey),
    approvedBy: record?.approval?.approvedBy ?? null,
    detail: null,
  }
  if (!candidate) {
    return { ...entry, status: 'missing-candidate', gaps: ['计划内仓库 ' + repoKey + ' 尚无最终交付候选；主单保持开放。'], detail: '等待该仓最终交付候选（可信计划范围内）。' }
  }
  if (candidate.status !== 'prepared') {
    return { ...entry, status: 'candidate-stale', detail: '候选登记状态为 ' + candidate.status + '，尚未递交完成；不批准、不关单。' }
  }
  const gate = finalCandidateGate(candidate)
  if (gate.usable !== true || candidate.complete !== true || (candidate.gaps ?? []).length > 0) {
    return { ...entry, status: 'candidate-incomplete', detail: gate.usable !== true ? gate.reason : '候选仍有缺口或未联调项，不宣告完成。' }
  }
  try {
    assertRepoSettledScope({ trusted, repoKey, candidate })
  } catch (error) {
    return { ...entry, status: 'candidate-incomplete', detail: error.message }
  }
  if (!record) return { ...entry, status: 'awaiting-approval' }
  if (record.approval.candidateCommit !== candidate.headCommit || record.pr.number !== candidate.pr.number) {
    return {
      ...entry, status: 'candidate-mismatch',
      detail: '当前候选 ' + candidate.headCommit + ' / PR #' + candidate.pr.number + ' 与已批准 ' + record.approval.candidateCommit + ' / PR #' + record.pr.number + ' 不一致；旧批准不得用于新候选。',
    }
  }
  const boundTarget = String(repoBinding?.devBranch?.name ?? '').trim()
  if (boundTarget !== '' && record.approval.targetBranch !== boundTarget) {
    return { ...entry, status: 'held', detail: '批准目标 ' + record.approval.targetBranch + ' 与当前绑定正式目标 ' + boundTarget + ' 不一致；待重新核对。' }
  }
  if (record.status === 'delivered') return { ...entry, status: 'delivered' }
  return { ...entry, status: record.holdReason ? 'held' : 'approved', detail: record.holdReason ? record.holdReason.code + '：' + record.holdReason.detail : null }
}

/**
 * The persisted delivery summary for the inbox (Q60-Q61): every in-scope repo's
 * final PR, pinned/approved/delivered versions, important changes, risks and
 * gaps, plus the remaining scope with reasons. Partial deliveries keep the
 * summary status 'partial' and the main issue OPEN.
 */
export function buildDeliverySummary({ space, intake, trusted = intake, candidateStore, mainSettleStore, persist = true, acceptanceByRepo = null }) {
  const main = mainIssueIdentity(intake)
  const scope = trustedScopeOf(trusted)
  const candidates = candidatesForMain(candidateStore, space, main.key, main.number)
  const repos = [...scope.repoKeys].sort().map(repoKey => {
    const base = summaryEntry({
      trusted,
      repoKey,
      repoBinding: repoBindingOf(space, repoKey),
      candidate: latestCandidateFor(candidates, repoKey),
      record: mainSettleStore.getActiveByRepo({ spaceId: space.id, mainKey: main.key, mainNumber: main.number, repoKey }) ?? null,
    })
    const acceptance = acceptanceByRepo instanceof Map ? acceptanceByRepo.get(repoKey) : acceptanceByRepo?.[repoKey] ?? null
    if (!acceptance) return base
    const deliverable = acceptance.requirements?.deliverable ?? null
    const reqFacts = acceptance.requirements ? {
      deliverable,
      publish: acceptance.requirements.publish,
      deploy: acceptance.requirements.deploy,
    } : null
    if (acceptance.status === 'delivered') {
      return {
        ...base, status: 'delivered', deliverable, requirements: reqFacts,
        deliveredVersion: acceptance.mergeCommit ?? acceptance.commit ?? null,
        acceptance: { kind: acceptance.kind ?? deliverable, commit: acceptance.commit ?? null, mergeCommit: acceptance.mergeCommit ?? null, evidence: acceptance.evidence ?? null },
        gaps: [], detail: null,
      }
    }
    const status = (deliverable && deliverable !== 'merge')
      ? 'held'
      : (acceptance.reason === 'CANDIDATE_EVIDENCE_STALE' ? 'candidate-incomplete' : ['awaiting-approval', 'missing-candidate', 'candidate-stale', 'candidate-incomplete', 'candidate-mismatch', 'approved', 'delivered', 'held'].includes(acceptance.reason) ? acceptance.reason : 'held')
    return {
      ...base, status, reason: acceptance.reason ?? null, deliverable, requirements: reqFacts,
      detail: acceptance.detail ?? base.detail,
      gaps: [...new Set([...(base.gaps ?? []), ...(acceptance.detail ? [acceptance.detail] : [])])],
    }
  })
  const remaining = repos.filter(repo => repo.status !== 'delivered').map(repo => repo.repoKey)
  const prior = mainSettleStore.getSummary ? mainSettleStore.getSummary({ spaceId: space.id, mainKey: main.key, mainNumber: main.number }) : undefined
  const summary = {
    id: prior?.id ?? 'main-summary-' + randomUUID(),
    spaceId: space.id,
    mainKey: main.key,
    mainNumber: main.number,
    status: prior?.mainClose && remaining.length === 0 && repos.length > 0 ? 'settled' : 'partial',
    generatedAt: new Date().toISOString(),
    repos,
    remaining,
    // Never overwrite an undecided close: the seal, watermark, attempt and receipts survive summary regeneration.
    mainClose: prior?.mainClose ?? null,
    mainCloseAttempt: prior?.mainCloseAttempt ?? null,
    closeWatermark: prior?.closeWatermark ?? null,
    closeSealAt: prior?.closeSealAt ?? null,
    ...(prior?.planFingerprint ? { planFingerprint: prior.planFingerprint } : {}),
    receipts: prior?.receipts ?? [],
  }
  if (persist && typeof mainSettleStore.saveSummary === 'function') mainSettleStore.saveSummary(summary)
  return summary
}

/**
 * T38 (#47): settle the MAIN issue only after EVERY in-scope repository's
 * delivery was read back and proved on the real remote (fresh integration-state
 * proofs re-check actual merges and usability). A partial delivery keeps the
 * main issue OPEN with the remaining scope recorded — closing never happens on
 * partial authorization, and one repo's authorization never settles another.
 * The close itself reuses the real #42 attributed-close boundary (watermark,
 * close receipt, stable event attribution by the verified account).
 */
/**
 * Shared read-only per-repo formal delivery proof for the whole trusted scope.
 * Single gate reused by normal settlement, diagnostic S3 assessment and the
 * receipt-draft lock guard — never duplicated.
 */
async function proveScopeDeliveriesReadOnly({ space, trusted, mainKey, mainSettlesDoc = null, mainSettleStore = null, candidateStore, issueAdapter, issueAdapterFor = null, jointSource = null, intakeStore = null, releaseDeployStore = null, policyStore = null, issueReader = null, mergeAdapter = null, useAcceptance = false }) {
  const scope = trustedScopeOf(trusted)
  const candidates = candidatesForMain(candidateStore, space, mainKey, trusted.number)
  const remaining = []
  const remainingReasons = {}
  const acceptanceByRepo = new Map()
  const expectedCommits = new Map()
  const keep = (repoKey, reason) => { remaining.push(repoKey); remainingReasons[repoKey] = reason }
  const activeByRepo = repoKey => {
    if (mainSettleStore && typeof mainSettleStore.getActiveByRepo === 'function') {
      return mainSettleStore.getActiveByRepo({ spaceId: space.id, mainKey, mainNumber: trusted.number, repoKey })
    }
    const deliveries = Array.isArray(mainSettlesDoc?.deliveries) ? mainSettlesDoc.deliveries : []
    return deliveries.find(item => item?.spaceId === space.id && item?.mainKey === mainKey && item?.mainNumber === trusted.number && item?.repoKey === repoKey && (item.status === 'approved' || item.status === 'delivered'))
  }
  for (const repoKey of [...scope.repoKeys].sort()) {
    if (useAcceptance && intakeStore) {
      const repoIssueAdapter = typeof issueAdapterFor === 'function' ? issueAdapterFor(repoKey) : issueAdapter
      let acceptance
      try {
        acceptance = await verifyRepoAcceptance({
          space, trusted, repoKey, mainKey, intakeStore, candidateStore, mainSettleStore: mainSettlesDoc ? null : mainSettleStore,
          releaseDeployStore, policyStore, issueReader, issueAdapter: repoIssueAdapter, mergeAdapter,
        })
      } catch (error) {
        acceptance = { status: 'pending', repoKey, reason: error?.code ?? 'acceptance-unreadable', detail: String(error?.message ?? error) }
      }
      acceptanceByRepo.set(repoKey, acceptance)
      if (acceptance.status !== 'delivered') { keep(repoKey, acceptance.reason ?? 'not-delivered'); continue }
      if (acceptance.commit) expectedCommits.set(repoKey, acceptance.commit)
      continue
    }
    const candidate = latestCandidateFor(candidates, repoKey)
    if (!candidate) { keep(repoKey, 'missing-candidate'); continue }
    try { assertUsableCandidate(candidate) } catch { keep(repoKey, 'candidate-incomplete'); continue }
    try { assertRepoSettledScope({ trusted, repoKey, candidate }) } catch (error) { keep(repoKey, error.code); continue }
    const record = activeByRepo(repoKey)
    if (!record) { keep(repoKey, 'awaiting-approval'); continue }
    if (record.status !== 'delivered') { keep(repoKey, 'not-delivered'); continue }
    if (record.approval.candidateCommit !== candidate.headCommit) { keep(repoKey, 'candidate-moved'); continue }
    if (record.pr.number !== candidate.pr.number) { keep(repoKey, 'pr-mismatch'); continue }
    expectedCommits.set(repoKey, record.approval.candidateCommit)
    const repoBinding = resolveBoundRepo(space, repoKey)
    const boundTarget = String(repoBinding?.devBranch?.name ?? '').trim()
    if (boundTarget !== '' && record.approval.targetBranch !== boundTarget) { keep(repoKey, 'target-changed'); continue }
    const context = adapterContextOf({ repoBinding, repoKey, targetBranch: record.approval.targetBranch, headBranch: null })
    const repoIssueAdapter = typeof issueAdapterFor === 'function' ? issueAdapterFor(repoKey) : issueAdapter
    const proof = await proveIntegrationState({
      issueAdapter: repoIssueAdapter, context, targetBranch: record.approval.targetBranch,
      mergeCommit: record.delivery.headAfter, baseTip: record.delivery.headBefore, candidateCommit: record.approval.candidateCommit,
    }).catch(() => ({ proved: false, reason: 'INTEGRATION_STATE_UNREADABLE' }))
    if (!proof.proved) keep(repoKey, proof.reason ?? 'integration-state')
  }
  if (jointSource && scope.repoKeys.size > 0) {
    const settlementJoint = await assessJointForSettlement({
      jointSource, spaceId: space.id, mainKey, mainNumber: trusted.number,
      planRepoKeys: scope.repoKeys, expectedCommits,
    })
    for (const [repoKey, reason] of [...settlementJoint.reasons.entries()].sort()) {
      if (!remaining.includes(repoKey)) keep(repoKey, reason)
    }
  }
  return { scope, candidates, remaining, remainingReasons, acceptanceByRepo }
}

export async function settleMainIssue({
  space, intake, intakeStore, candidateStore, mainSettleStore, mergeAdapter, issueAdapter,
  issueAdapterFor = null,
  exec = execFileAsync, receiptBasis = null, receiptDeps = null, jointSource = null,
  assertPreWrite = null, beforeClose = null, repairStore = null,
  releaseDeployStore = null, policyStore = null, issueReader = null,
}) {
  if (!mainSettleStore || typeof mainSettleStore.getActiveByRepo !== 'function') throw new ReleaseError('MAIN_SETTLE_STORE_REQUIRED', '缺少分仓交付登记入口。')
  assertMergeAdapterContract(mergeAdapter)
  assertIssueAdapterContract(issueAdapter)
  const main = mainIssueIdentity(intake)
  const mainRepo = resolveBoundRepo(space, intake.repoKey)
  const mainContext = adapterContextOf({ repoBinding: mainRepo, repoKey: intake.repoKey, targetBranch: null, headBranch: null })
  return withMainSettleLock(mainRefOf(main.key, main.number), async () => {
    const trusted = assertTrustedMain({ space, intake, intakeStore, allowClosedForReceipt: Boolean(receiptBasis) })
    assertCompletePlan(trusted)
    const planNow = planFingerprintOf(trusted)
    // Formal scope proof gate runs for BOTH normal settlement and receipt drafts.
    const { scope, candidates, remaining, remainingReasons, acceptanceByRepo } = await proveScopeDeliveriesReadOnly({ space, trusted, mainKey: main.key, mainSettleStore, candidateStore, issueAdapter, issueAdapterFor, jointSource, intakeStore, releaseDeployStore, policyStore, issueReader, mergeAdapter, useAcceptance: true })
    // 异步范围证明之后、任何摘要或关单写入之前：复核当前主管授权与空间/Hive 生命周期。
    if (typeof assertPreWrite === 'function') await assertPreWrite({ phase: 'settle-scope', spaceId: space.id, mainKey: main.key, mainNumber: main.number })
    const persistSummary = () => buildDeliverySummary({ space, intake, trusted, candidateStore, mainSettleStore, acceptanceByRepo })
    // #216：诊断草稿的限定关单也先核存档；只读检查，不落摘要、不关单。
    if (receiptBasis && remaining.length === 0 && scope.repoKeys.size > 0 && typeof beforeClose === 'function') {
      const archiveGate = await beforeClose({ phase: 'close', receiptOnly: true, trusted, mainKey: main.key, mainNumber: main.number, acceptanceByRepo })
      if (archiveGate?.allow === false) throw new ReleaseError(archiveGate.reason ?? 'DELIVERY_ARCHIVE_PENDING', '逐仓真实交付已成功，但必要动作回执存档未就绪：' + (archiveGate.detail ?? '待补写或核实后再关主单；零重发合入、零关单。'))
    }
    // #215: a post-delivery joint failure opens one targeted incremental repair. Until the manager verifies
    // the new version-bound candidate/review/delivery/joint evidence, the main issue MUST stay open even if
    // other scope checks would otherwise look complete. Original receipts are never rewritten here.
    const holdPendingRepairs = () => {
      const pendingRepairs = listPendingPostDeliveryRepairs(repairStore, { spaceId: space.id, mainKey: main.key, mainNumber: main.number })
      if (!pendingRepairs.length) return null
      const detail = pendingRepairs.map(item => item.repoKey + ' ' + item.jointId + '（' + item.status + '）').join('、')
      if (receiptBasis) throw new ReleaseError('POST_DELIVERY_REPAIR_PENDING', 'POST_DELIVERY_REPAIR_PENDING：后置联验失败增量修复尚未经主管核对（' + detail + '）；主单保持开启，不落关单回执。')
      const summary = persistSummary()
      const remainingWithRepairs = [...new Set([...remaining, ...pendingRepairs.map(item => item.repoKey)])]
      const reasons = { ...remainingReasons }
      for (const item of pendingRepairs) reasons[item.repoKey] = 'post-delivery-repair:' + item.status
      return { settled: false, closed: false, remaining: remainingWithRepairs, remainingReasons: reasons, pendingRepairs, summary }
    }
    const repairHold = holdPendingRepairs()
    if (repairHold) return repairHold
    // Diagnostic close-attribution draft limit: lock-internal re-verification of
    // native turn, exact summary row id + fingerprint, manualGate, plan, formal
    // attribution AND the scope per-repo proof above. Every refusal throws with
    // zero local write (no persistSummary/saveSummary) and zero remote write;
    // only attributed finishCloseFromVerdict is reachable, never S2 append or close write.
    if (receiptBasis) {
      if (remaining.length > 0 || scope.repoKeys.size === 0) {
        const detail = remaining.map(repoKey => repoKey + ':' + String(remainingReasons[repoKey] ?? 'unproved')).join(', ')
        throw new ReleaseError('MAIN_RECEIPT_SCOPE_UNPROVED', 'MAIN_RECEIPT_SCOPE_UNPROVED：正式范围逐仓交付证明未全部通过（' + (detail || 'empty-scope') + '）；局部回执不落盘、不关单、零远端写。')
      }
      const summaryNow = mainSettleStore.getSummary({ spaceId: space.id, mainKey: main.key, mainNumber: main.number })
      let mainRef = null
      try { mainRef = parseIssueReference(receiptBasis.mainRaw) } catch { mainRef = null }
      const summaryMainKey = String(summaryNow?.mainKey ?? main.key)
      const summaryMainNumber = summaryNow?.mainNumber ?? main.number
      if (!summaryNow || summaryNow.id !== receiptBasis.recordId || !mainRef || (mainRef.repoKey + '#' + mainRef.number).toLowerCase() !== (summaryMainKey + '#' + summaryMainNumber).toLowerCase()) {
        throw new ReleaseError('MAIN_RECEIPT_STALE', 'MAIN_RECEIPT_STALE：草稿限定的关单摘要记录已不存在、被替换或主单不一致；零远端写零本地写。')
      }
      const verdict = await assessMainSettleRow({
        code: receiptBasis.code, issueKey: summaryMainKey + '#' + summaryMainNumber, deliveryId: receiptBasis.recordId,
        fingerprint: receiptBasis.fingerprint, store: receiptDeps?.store ?? null, intakeStore,
        executionStore: receiptDeps?.executionStore ?? null, candidateStore, readMainSettles: receiptDeps?.readMainSettles ?? null,
        mergeAdapter, issueAdapter, expectedMode: 'close', expectedSpaceId: space.id, skipScopeProof: true,
      })
      if (verdict.outcome !== 'retryable' || verdict.mode !== 'close' || !verdict.closeVerdict || verdict.closeVerdict.state !== 'attributed') {
        const code = verdict.outcome === 'stale-version' ? 'MAIN_RECEIPT_STALE' : 'MAIN_RECEIPT_NOT_PROVEN'
        throw new ReleaseError(code, code + '：关单回执归因限定未通过（' + verdict.outcome + '）：' + verdict.reason + ' 未关远端，未写本地摘要。')
      }
      if (typeof receiptDeps?.verifyTurn === 'function') await receiptDeps.verifyTurn()
      // 原生回合复核可能 await：写回关单回执事实之前再次核对授权/生命周期，异步撤权零本地回执。
      if (typeof assertPreWrite === 'function') await assertPreWrite({ phase: 'settle-receipt', spaceId: space.id, mainKey: main.key, mainNumber: main.number })
      return finishCloseFromVerdict({ mainSettleStore, summary: summaryNow, verdict: verdict.closeVerdict, remaining: [] })
    }
    const summaryBefore = mainSettleStore.getSummary({ spaceId: space.id, mainKey: main.key, mainNumber: main.number })
    const inFlightCloseSeal = Boolean(summaryBefore?.closeSealAt && !summaryBefore.mainCloseAttempt && summaryBefore.planFingerprint === planNow)
    if ((remaining.length > 0 || scope.repoKeys.size === 0) && !inFlightCloseSeal) {
      const summary = persistSummary()
      return { settled: false, closed: false, remaining, remainingReasons, summary }
    }
    const expectedLogin = assertVerifiedAccount(mainRepo)
    if (summaryBefore?.status === 'settled') {
      if (summaryBefore.planFingerprint !== planNow) throw new ReleaseError('MAIN_STATE_UNVERIFIED', '登记的 settled 摘要与当前总计划不一致（计划已变化）；不重用，零重发，待人工核对。')
      // 重用前真实核清：当前主单仍 closed，且稳定关闭事件仍是登记的那一条。
      const issue = await issueAdapter.readIssue({ ...mainContext, number: intake.number }).catch(() => null)
      const events = await issueAdapter.readIssueEvents({ ...mainContext, number: intake.number }).catch(() => null)
      const eventId = summaryBefore.mainClose?.eventId ?? null
      const matched = issue && issueIdentityOk(issue, intake) && issue.state === 'closed' && Array.isArray(events)
        && events.some(event => String(event?.id ?? '') === String(eventId) && event?.event === 'closed')
      if (!matched) throw new ReleaseError('MAIN_STATE_UNVERIFIED', '登记的 settled 摘要与当前主单读回不一致（状态/身份/关闭事件）；不重用，零重发，待人工核对。')
      return { settled: true, closed: true, reused: true, remaining: [], summary: summaryBefore }
    }
    // 关单写封条存在但成功回执丢失：结果未知；只读读到 OPEN 也不能证明未写入，零重发。
    if (summaryBefore?.closeSealAt && !summaryBefore.mainCloseAttempt) {
      if (summaryBefore.planFingerprint !== planNow) holdPlanChanged({ mainSettleStore, summary: summaryBefore, planNow, stage: '（无回执恢复前）' })
      const issue = await issueAdapter.readIssue({ ...mainContext, number: intake.number }).catch(() => null)
      const readState = !issue ? 'unreadable' : !issueIdentityOk(issue, intake) ? 'identity-mismatch' : issue.state
      const held = appendSummaryReceipt(summaryBefore, {
        state: 'pending', phase: 'close', prNumber: null, prUrl: null, head: null, base: null,
        detail: '关主单写封条已存在但本次成功回执丢失（结果未知）；只读状态 ' + readState + ' 不能证明写入未发生，零重发。',
      })
      mainSettleStore.saveSummary(held)
      if (readState === 'closed') throw new ReleaseError('ISSUE_CLOSED_SOURCE_UNVERIFIED', '主单远端已关闭但本次回执丢失，来源待核实；零重发，不假装系统已关。')
      throw new ReleaseError('CLOSE_UNCONFIRMED', '关主单结果未知（只读状态 ' + readState + '）：封条保留，零重发，待人工核对。')
    }
    // 已有本次成功回执：只读归因核对，不重写。
    if (summaryBefore?.closeSealAt && summaryBefore.mainCloseAttempt) {
      if (summaryBefore.planFingerprint !== planNow) holdPlanChanged({ mainSettleStore, summary: summaryBefore, planNow, stage: '（回执归因前）' })
      const verdict = await verifyCloseAttribution({
        issueAdapter, context: mainContext, intake, attempt: summaryBefore.mainCloseAttempt,
        watermark: summaryBefore.closeWatermark ?? null, expectedLogin,
      })
      return finishCloseFromVerdict({ mainSettleStore, summary: summaryBefore, verdict, remaining: [] })
    }

    const issue = await issueAdapter.readIssue({ ...mainContext, number: intake.number }).catch(() => null)
    if (!issue) throw new ReleaseError('ISSUE_UNREADABLE', '关主单前只读读回失败；未知窗口保持待核实，不首次写入。')
    if (!issueIdentityOk(issue, intake)) throw new ReleaseError('ISSUE_IDENTITY_MISMATCH', '读回主单身份（号/标题/链接）与登记的 ' + mainRefOf(intake.repoKey, intake.number) + ' 不一致；拒绝关单。')
    if (issue.state === 'closed') {
      throw new ReleaseError('ISSUE_CLOSED_SOURCE_UNVERIFIED', '远端主单已关闭，来源待核实：本链路没有该主单的关单写封条与本次成功回执；零重发，不算 Hive 已验证的整体交付。')
    }
    if (issue.state !== 'open') throw new ReleaseError('ISSUE_UNREADABLE', '主单状态未能核实为 open，保持待核实。')
    const closeWatermark = await readCloseWatermark({ issueAdapter, context: mainContext, intake })
    if (!closeWatermark.ok) throw new ReleaseError('ISSUE_EVENTS_UNREADABLE', '首次关主单写前必须只读记录事件水位；事件流不可读时不写入，保持待核实。')
    await assertLiveAccount({ mergeAdapter, context: mainContext, expectedLogin })
    // 水位读取/账号核对都是 await：写封条与关单前复核当前主管授权与空间/Hive 生命周期，并再核最新总计划。
    if (typeof assertPreWrite === 'function') await assertPreWrite({ phase: 'close-main-seal', spaceId: space.id, mainKey: main.key, mainNumber: main.number })
    // #216：迭代逐仓真实合入事实均保留；必要回执未存档时等待，补齐后下一次调用从这里接续关单，绝不重放合入。
    if (typeof beforeClose === 'function') {
      const check = beforeClose({ phase: 'close', receiptOnly: false, trusted: assertTrustedMain({ space, intake, intakeStore }), mainKey: main.key, mainNumber: main.number, acceptanceByRepo })
      const archiveGate = typeof check?.then === 'function' ? await check : check
      if (archiveGate?.allow === false) {
        const summary = persistSummary()
        return { settled: false, closed: false, held: true, reason: archiveGate.reason ?? 'DELIVERY_ARCHIVE_PENDING', readiness: archiveGate.readiness ?? null, remaining: [], remainingReasons: {}, summary }
      }
    }
    // beforeClose 存档门可能 await：保存关单封条前最后一次同步复核授权/生命周期，异步撤权零封条。
    if (typeof assertPreWrite === 'function') await assertPreWrite({ phase: 'close-main-seal', spaceId: space.id, mainKey: main.key, mainNumber: main.number })
    const trustedFresh = assertTrustedMain({ space, intake, intakeStore })
    assertCompletePlan(trustedFresh)
    const lateRepair = holdPendingRepairs()
    if (lateRepair) return lateRepair
    // #83 minimal fix: seal LIVE per-repo summary entries instead of a stale partial
    // summary's old repos/remaining; preserve prior receipts/seal lineage, one seal save.
    const liveSummary = buildDeliverySummary({ space, intake, trusted: trustedFresh, candidateStore, mainSettleStore, persist: false, acceptanceByRepo })
    let summary = { ...liveSummary, receipts: summaryBefore?.receipts ?? liveSummary.receipts }
    if (planFingerprintOf(trustedFresh) !== planNow) holdPlanChanged({ mainSettleStore, summary, planNow: planFingerprintOf(trustedFresh), stage: '（关单写前）' })
    summary = { ...summary, closeWatermark: closeWatermark.watermark, closeSealAt: new Date().toISOString(), planFingerprint: planNow }
    mainSettleStore.saveSummary(summary)
    let response = null
    try {
      response = await issueAdapter.closeIssue({ ...mainContext, number: intake.number })
    } catch (error) {
      summary = appendSummaryReceipt(summary, {
        state: 'pending', phase: 'close', prNumber: null, prUrl: null, head: null, base: null,
        detail: '关主单递交失败或结果未知（' + (error?.code ?? 'UNKNOWN') + '）；本次回执丢失，封条保留，零重发。',
      })
      mainSettleStore.saveSummary(summary)
      throw new ReleaseError(error?.code ?? 'CLOSE_UNCONFIRMED', '关主单递交失败或结果未知；本次回执缺失，保持待核实，零重发。')
    }
    const closedAt = response?.closedAt ?? response?.closed_at ?? null
    if (response?.number !== intake.number || response?.state !== 'closed' || typeof closedAt !== 'string' || Number.isNaN(Date.parse(closedAt))) {
      summary = appendSummaryReceipt(summary, {
        state: 'pending', phase: 'close', prNumber: null, prUrl: null, head: null, base: null,
        detail: '关主单响应缺少准确仓号/closed 状态/服务端关闭时间，不能作为本次操作的归因回执；封条保留，零重发。',
      })
      mainSettleStore.saveSummary(summary)
      throw new ReleaseError('ISSUE_CLOSED_SOURCE_UNVERIFIED', '关主单成功响应不完整，无法归因于本次操作；保持待核实，零重发。')
    }
    summary = { ...summary, mainCloseAttempt: { number: response.number, state: response.state, closedAt, responseAt: new Date().toISOString() } }
    mainSettleStore.saveSummary(summary)
    const verdict = await verifyCloseAttribution({ issueAdapter, context: mainContext, intake, attempt: summary.mainCloseAttempt, watermark: summary.closeWatermark ?? null, expectedLogin })
    return finishCloseFromVerdict({ mainSettleStore, summary, verdict, remaining: [] })
  })
}

/** A total plan that changed under a close seal keeps the old seal read-only: zero resend, no overwrite. */
function holdPlanChanged({ mainSettleStore, summary, planNow, stage }) {
  const held = appendSummaryReceipt(summary, {
    state: 'pending', phase: 'close', prNumber: null, prUrl: null, head: null, base: null,
    detail: '关单总计划在' + stage + '已变化（封条时 ' + String(summary.planFingerprint ?? '未记录') + '，当前 ' + planNow + '）；旧封条保持只读，零重发，待人工核对。',
  })
  mainSettleStore.saveSummary(held)
  throw new ReleaseError('PLAN_CHANGED_SINCE_CLOSE_SEAL', '关单写后总计划已变化（' + stage + '）；不重发、不覆盖旧封条，待人工核对。')
}

function appendSummaryReceipt(summary, receipt) {
  return {
    ...summary,
    receipts: [...(summary.receipts ?? []), {
      state: receipt.state,
      eventId: receipt.eventId ?? null,
      phase: receipt.phase ?? null,
      prNumber: receipt.prNumber ?? null,
      prUrl: receipt.prUrl ?? null,
      head: receipt.head ?? null,
      base: receipt.base ?? null,
      detail: typeof receipt.detail === 'string' ? receipt.detail.slice(0, 1000) : null,
      receivedAt: new Date().toISOString(),
    }],
  }
}

async function finishCloseFromVerdict({ mainSettleStore, summary, verdict, remaining }) {
  if (verdict.state === 'attributed') {
    const settled = {
      ...summary,
      status: 'settled',
      generatedAt: new Date().toISOString(),
      mainClose: { at: new Date().toISOString(), eventId: verdict.eventId, actor: verdict.actor },
      receipts: [...(summary.receipts ?? []), {
        state: 'confirmed', eventId: verdict.eventId, phase: 'close', prNumber: null, prUrl: null, head: null, base: null,
        detail: '关主单读回核实：本次成功回执 #' + summary.mainCloseAttempt.number + ' closed_at=' + summary.mainCloseAttempt.closedAt + '，事件演员 ' + verdict.actor + ' 与已核实账号一致，稳定关闭事件 id=' + verdict.eventId + ' 完全匹配；整体交付完成。',
        receivedAt: new Date().toISOString(),
      }],
    }
    mainSettleStore.saveSummary(settled)
    return { settled: true, closed: true, remaining, summary: settled }
  }
  const failed = appendSummaryReceipt(summary, {
    state: verdict.state === 'unattributed' ? 'unmatched' : 'pending', phase: 'close', prNumber: null, prUrl: null, head: null, base: null,
    detail: '关主单成功回执已保存，但只读核对状态为 ' + verdict.state + '；封条保留，零重发。',
  })
  mainSettleStore.saveSummary(failed)
  const code = verdict.state === 'open' || verdict.state === 'unreadable' ? 'CLOSE_UNCONFIRMED'
    : verdict.state === 'events-unreadable' ? 'ISSUE_EVENTS_UNREADABLE'
    : verdict.state === 'identity-mismatch' ? 'ISSUE_IDENTITY_MISMATCH'
    : verdict.state === 'stream-incomplete' ? 'ISSUE_EVENTS_INCOMPLETE'
    : 'ISSUE_CLOSED_SOURCE_UNVERIFIED'
  throw new ReleaseError(code, '关主单读回未确认（' + verdict.state + '）：' + (remaining.length > 0 ? '剩余范围 ' + remaining.join(', ') : '全部仓已交付') + '；保持待核实，零重发。')
}

/**
 * Delivery settlement never converts into a release permission: even a fully
 * settled main issue leaves mergeAuthorized=false and this gate keeps refusing
 * any merge authorization for any registration.
 */
export function mainSettleGate(record) {
  if (!record) return { allowed: false, mergeAuthorized: false, reason: '没有分仓交付登记。' }
  return { allowed: false, mergeAuthorized: false, reason: '分仓交付核实（部分或整体）从不授予合入权限；每次正式合入都需要用户明确批准。' }
}
