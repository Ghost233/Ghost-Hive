import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { reviewEvidenceGate } from './review.js'
import { assessBranchProtection } from './branch-protection.js'
import { evaluateMergePolicy, mergePolicyForbids } from './authorization/merge-policy.js'
import { findCallerRepos, assertSpaceMainSession } from './intake.js'
import { directBusinessRepo } from './standalone/model.js'
import { recheckBusinessDelivery } from './main-target.js'
import { attributeClose, maxEventId, streamIncomplete } from './integration-settle.js'
import { parseDeliveryRequirements, originalDeliveryOriginal } from './delivery-requirements.js'
import {
  ReleaseError,
  readCandidate,
  assertScopeGates,
  resolveTargetBinding,
  assertCommonGitDir,
  assertBoundIdentity,
  verifyTargetHead,
  checkMergeClean,
  assertReviewReleased,
} from './release.js'

const execFileAsync = promisify(execFile)
const finalMergeChains = new Map()

/**
 * Read one intake's confirmed ORIGINAL requirement text (takeover baseline). Live
 * edits never replace it. Missing/truncated/empty snapshots fail closed.
 */
export function singleOriginalRequirement(intake) {
  const original = originalDeliveryOriginal(intake)
  if (!original) return { ok: false, reason: 'ORIGINAL_REQUIREMENT_UNREADABLE', gap: '原单原始正文快照缺失、截断或为空，无法核实交付要求；缺失或不可读不越权合入或关单。', requirement: null }
  let requirement
  try { requirement = parseDeliveryRequirements(original.body) } catch (error) {
    return { ok: false, reason: 'ORIGINAL_REQUIREMENT_UNREADABLE', gap: '原单交付要求解析失败（' + String(error?.message ?? error).slice(0, 160) + '）；不越权合入或关单。', requirement: null }
  }
  if (!requirement || typeof requirement !== 'object' || !requirement.merge || typeof requirement.merge.required !== 'boolean') {
    return { ok: false, reason: 'ORIGINAL_REQUIREMENT_UNREADABLE', gap: '原单交付要求解析结果不完整，无法确认验收类型；不越权合入或关单。', requirement: null }
  }
  return { ok: true, requirement, requirementBody: original.body }
}

/** Formal merge whitelist: only an explicit merge deliverable on the original issue may be merged/closed via the merge path. */
export function singleMergeRequirementCheck(intake) {
  const parsed = singleOriginalRequirement(intake)
  if (!parsed.ok) return { allow: false, reason: parsed.reason, gap: parsed.gap, requirement: null }
  const requirement = parsed.requirement
  if (requirement.deliverable === 'merge' && requirement.merge.required === true) return { allow: true, requirement }
  const gap = requirement.deliverable === 'report'
    ? '原单仅要求调研报告，不要求正式合入；零合入、不关单。'
    : requirement.deliverable === 'pr'
      ? '原单仅要求 PR，不要求正式合入；零合入、不关单。'
      : '原单未要求正式合入（验收类型 ' + String(requirement.deliverable ?? '未明确') + '）；零合入、不关单。'
  return { allow: false, reason: 'MERGE_NOT_REQUIRED_BY_REQUIREMENT', gap, requirement }
}

/** Direct final PR is only for code deliverables (PR or formal merge). Report-only or unclear originals are refused. */
export function singleDirectPrRequirementCheck(intake) {
  const parsed = singleOriginalRequirement(intake)
  if (!parsed.ok) return { allow: false, reason: parsed.reason, gap: parsed.gap, requirement: null }
  const requirement = parsed.requirement
  const mergeOk = requirement.deliverable === 'merge' && requirement.merge.required === true
  const prOk = requirement.deliverable === 'pr' && requirement.pr?.required === true && requirement.merge.required !== true
  if (mergeOk || prOk) return { allow: true, requirement }
  const gap = requirement.deliverable === 'report'
    ? '原单仅要求调研报告，无需代码 PR；不直提最终 PR。'
    : '原单未要求 PR 或正式合入（验收类型 ' + String(requirement.deliverable ?? '未明确') + '）；不直提最终 PR。'
  return { allow: false, reason: 'DIRECT_PR_NOT_REQUIRED_BY_REQUIREMENT', gap, requirement }
}

export const APPROVAL_FORMAT_TEXT = '批准合入 repo=<host/owner/repo> target=<branch> candidate=<完整40或64位SHA>'

/** Serialize final-merge work on one issue inside this host process; unrelated issues stay parallel. */
async function withFinalMergeLock(key, fn) {
  const previous = finalMergeChains.get(key) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(fn)
  const tail = run.catch(() => {})
  finalMergeChains.set(key, tail)
  tail.finally(() => {
    if (finalMergeChains.get(key) === tail) finalMergeChains.delete(key)
  })
  return run
}

function issueKeyOf(intake) { return intake.repoKey + '#' + intake.number }
function clip(text, limit = 1000) { const value = String(text ?? ''); return value.length <= limit ? value : value.slice(0, limit) + '…' }

function assertSettledExecution({ executionStore, space, intake }) {
  const execution = executionStore.getByIssue(intake.repoKey, intake.number)
  if (!execution) throw new ReleaseError('EXECUTION_NOT_FOUND', '工单 ' + issueKeyOf(intake) + ' 没有执行登记。')
  if (execution.spaceId !== space.id) throw new ReleaseError('SPACE_MISMATCH', '执行登记不属于该空间。')
  if (execution.status !== 'settled' || execution.seats.at(-1)?.status !== 'released' || !execution.sessionId) {
    throw new ReleaseError('EXECUTION_NOT_SETTLED', '执行尚未停稳；候选可能仍在变化，不能核对交付。')
  }
  if (!execution.worktreePath || !execution.branch || !/^[0-9a-f]{7,64}$/i.test(execution.baseCommit ?? '')) {
    throw new ReleaseError('EXECUTION_SCENE_INCOMPLETE', '执行登记缺少工作树、分支或起点。')
  }
  return execution
}

function assertReviewUsable({ reviewStore, execution, intake, candidateHead, evidenceGate }) {
  const review = reviewStore.getLatestByIssue(intake.repoKey, intake.number)
  if (!review || review.executionId !== execution.id) throw new ReleaseError('REVIEW_NOT_FOUND', '该执行还没有已登记的独立审查。')
  if (typeof evidenceGate === 'function') {
    const verdict = evidenceGate(review, { candidate: candidateHead })
    if (!verdict || verdict.usable !== true) throw new ReleaseError('EVIDENCE_NOT_USABLE', '审查证据门禁未放行：' + (verdict?.reason ?? '未知原因'))
  }
  return { review, passRound: assertReviewReleased(review, candidateHead) }
}

function assertVerifiedAccount(repo) {
  const account = repo?.account
  if (!account || account.status !== 'verified' || typeof account.login !== 'string' || account.login.trim() === '') {
    throw new ReleaseError('ACCOUNT_UNVERIFIED', '绑定仓账号未核实；批准与合入都必须绑定已核实的目标账号。')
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

/** Account verification, PR readback and merge used by single-repo delivery. */
function assertMergeAdapterContract(mergeAdapter) {
  const required = ['authenticate', 'readPr', 'readProtection', 'readCheckConclusions', 'merge']
  if (!mergeAdapter || required.some(name => typeof mergeAdapter[name] !== 'function')) {
    throw new ReleaseError('MERGE_ADAPTER_REQUIRED', '缺少单仓合入适配器（authenticate/readPr/readProtection/readCheckConclusions/merge）。')
  }
}

/** Issue settlement contract — the REAL #42 settle adapter shape (createGhIntegrationSettleAdapter): state/events/close plus the single integration-state proof. */
function assertIssueAdapterContract(issueAdapter) {
  const required = ['closeIssue', 'readIssue', 'readIssueEvents', 'readIntegrationState']
  if (!issueAdapter || required.some(name => typeof issueAdapter[name] !== 'function')) {
    throw new ReleaseError('ISSUE_ADAPTER_REQUIRED', '缺少工单回执适配器（closeIssue/readIssue/readIssueEvents）；没有关闭归因不得关单。')
  }
}

/**
 * The one explicit approval format, fully anchored: the WHOLE trimmed current
 * user message must be exactly the command. Candidate accepts a full 40-hex or
 * 64-hex Git object id as a complete token — a 64-hex id never matches its first
 * 40 chars, and trailing commands/clauses are not an approval. A question mark
 * makes it an inquiry; negation words make it the opposite of an approval.
 */
const APPROVAL_NEGATION_RE = /先别|暂不|不批准|别批准|勿批准|拒绝批准|取消批准|不要合入|暂缓|停止/
const APPROVAL_PARSE_RE = /^批准合入\s+repo=(\S+)\s+target=(\S+)\s+candidate=([0-9a-f]{40}|[0-9a-f]{64})$/

export function parseApprovalFields(text) {
  if (typeof text !== 'string' || text.trim() === '') throw new ReleaseError('APPROVAL_FORMAT_INVALID', '批准指令为空；可核对格式：' + APPROVAL_FORMAT_TEXT)
  if (APPROVAL_NEGATION_RE.test(text)) throw new ReleaseError('APPROVAL_NEGATED', '指令含否定/暂缓语义，不构成批准；零登记零写。')
  if (/[？?]/.test(text)) throw new ReleaseError('APPROVAL_FORMAT_INVALID', '问句不是授权；可核对格式：' + APPROVAL_FORMAT_TEXT)
  const match = APPROVAL_PARSE_RE.exec(text.trim())
  if (!match) throw new ReleaseError('APPROVAL_FORMAT_INVALID', '指令不符合可核对格式「' + APPROVAL_FORMAT_TEXT + '」（须为整条用户的明确指令；转述、引用、尾随其他命令或只说「批准」都不构成批准）。')
  return { repo: match[1], target: match[2], candidateCommit: match[3] }
}

export function parseApprovalInstruction(text, { repoKey, targetBranch }) {
  const fields = parseApprovalFields(text)
  if (fields.repo !== repoKey) throw new ReleaseError('APPROVAL_REPO_MISMATCH', '指令所写仓库 ' + fields.repo + ' 与绑定仓 ' + repoKey + ' 不一致。')
  if (fields.target !== targetBranch) throw new ReleaseError('APPROVAL_TARGET_MISMATCH', '指令所写目标 ' + fields.target + ' 与绑定正式目标 ' + targetBranch + ' 不一致。')
  return { candidateCommit: fields.candidateCommit }
}

/**
 * Read the current native user turn from the REAL coordinator agent/session
 * event stream (never a caller-supplied literal object). Only the latest
 * human user/message (role=user, source.kind=user) inside the still-running
 * current turn counts: a turn/start boundary or an already-ended turn
 * (turn/end first) yields no approval — old turns never approve; runtime
 * context, skill catalogs and model-generated text are skipped/never
 * accepted as user words.
 */
export async function readNativeApprovalTurn(agent) {
  const sessionId = agent?.session?.id
  const raw = await agent?.session?.readEvents?.()
  if (typeof sessionId !== 'string' || sessionId === '' || !Array.isArray(raw)) {
    throw new ReleaseError('APPROVAL_SOURCE_REQUIRED', '没有真实原生会话事件流；工具参数或模型生成的字面内容不构成批准。')
  }
  const events = raw.map(record => record?.type === 'event' ? record.event : record).filter(event => event && Number.isSafeInteger(event.seq) && typeof event.type === 'string')
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event.type === 'turn/end' || event.type === 'turn/start') {
      throw new ReleaseError('APPROVAL_SOURCE_REQUIRED', '当前轮次没有真实用户批准消息（旧轮次或已结束的轮次不能批准）。')
    }
    if (event.type !== 'user/message') continue
    const message = event.data
    if (!message || message.role !== 'user' || message.source?.kind !== 'user') continue
    if (!Number.isFinite(event.time)) throw new ReleaseError('APPROVAL_SOURCE_REQUIRED', '原生用户消息缺少时间戳。')
    const text = (message.content ?? []).filter(block => block?.type === 'text').map(block => block.text).join('\n')
    return { sessionId, seq: event.seq, at: new Date(event.time).toISOString(), source: 'user', text }
  }
  throw new ReleaseError('APPROVAL_SOURCE_REQUIRED', '当前轮次没有真实用户消息；模型自拟或转述的内容不能批准。')
}

function assertApprovalSource({ userTurn, expectedSession }) {
  if (!userTurn || typeof userTurn !== 'object') throw new ReleaseError('APPROVAL_SOURCE_REQUIRED', '批准必须来自当前原生用户回合的事件流；工具参数或模型生成的字面内容不是批准。')
  const { sessionId, seq, at, text, source } = userTurn
  if (typeof sessionId !== 'string' || sessionId.trim() === '') throw new ReleaseError('APPROVAL_SOURCE_REQUIRED', '批准回合缺少会话身份。')
  if (sessionId !== expectedSession) throw new ReleaseError('APPROVAL_SOURCE_SESSION_MISMATCH', '批准回合属于 ' + sessionId + '，不是接管该工单的原生会话 ' + expectedSession + '；零登记零写。')
  if (!Number.isSafeInteger(seq) || seq <= 0) throw new ReleaseError('APPROVAL_SOURCE_REQUIRED', '批准回合缺少有效的原生事件序号。')
  if (typeof at !== 'string' || Number.isNaN(Date.parse(at))) throw new ReleaseError('APPROVAL_SOURCE_REQUIRED', '批准回合缺少有效时间戳。')
  if (typeof text !== 'string' || text.trim() === '') throw new ReleaseError('APPROVAL_SOURCE_REQUIRED', '批准回合缺少原文。')
  return { sessionId, seq, at, text }
}

/**
 * Internal approval registration with a turn already read from the native
 * event stream (see readNativeApprovalTurn / approveFinalMergeFromNative).
 */
export async function approveFinalMerge({
  space, intake, intakeStore, executionStore, reviewStore, releaseStore, finalMergeStore, mergeAdapter,
  userTurn, beforeWrite = null, iterationStore = null, evidenceGate = reviewEvidenceGate, exec = execFileAsync, authorizationStore = null,
}) {
  if (!finalMergeStore || typeof finalMergeStore.approve !== 'function') throw new ReleaseError('FINAL_MERGE_STORE_REQUIRED', '缺少最终合入登记入口。')
  assertMergeAdapterContract(mergeAdapter)
  const requirementGate = singleMergeRequirementCheck(intake)
  if (!requirementGate.allow) throw new ReleaseError(requirementGate.reason, requirementGate.gap)
  const repo = assertScopeGates({ space, intake, intakeStore, executionStore, releaseStore, iterationStore })
  const expectedLogin = assertVerifiedAccount(repo)
  const boundTarget = resolveTargetBinding({ space, repo, targetBranch: repo.devBranch?.name ?? '' })
  const remoteName = typeof repo.remote.name === 'string' && repo.remote.name.trim() !== '' ? repo.remote.name.trim() : 'origin'
  assertMergeNotForbidden(authorizationStore, { space, intake })
  const source = assertApprovalSource({ userTurn, expectedSession: space.multiRepoMode ? intake.takeover.sessionId : intake.mainSessionId })
  return withFinalMergeLock(issueKeyOf(intake), async () => {
    const execution = assertSettledExecution({ executionStore, space, intake })
    const candidate = await readCandidate({ exec, worktreePath: execution.worktreePath, branch: execution.branch })
    const parsed = parseApprovalInstruction(source.text, { repoKey: intake.repoKey, targetBranch: boundTarget })
    if (parsed.candidateCommit !== candidate.head) {
      throw new ReleaseError('APPROVAL_CANDIDATE_MISMATCH', '指令所写候选 ' + parsed.candidateCommit + ' 与现场实际候选 ' + candidate.head + ' 不一致（批准 A 时已是 B）；零登记零写。')
    }
    assertReviewUsable({ reviewStore, execution, intake, candidateHead: candidate.head, evidenceGate })
    await assertCommonGitDir({ exec, worktreePath: candidate.path, boundWorkspacePath: repo.workspacePath })
    await assertBoundIdentity({ exec, worktreePath: candidate.path, remoteName, repoBinding: repo })
    const context = { worktreePath: candidate.path, host: repo.remote.host ?? 'github.com', owner: repo.remote.owner ?? intake.owner, repo: repo.remote.repo ?? intake.repoName }
    const login = await assertLiveAccount({ mergeAdapter, context, expectedLogin })
    const targetHead = await verifyTargetHead({ exec, worktreePath: candidate.path, remoteName, targetBranch: boundTarget })
    const activeRelease = releaseStore.getActiveByIssue(intake.repoKey, intake.number)
    if (!activeRelease || activeRelease.status !== 'created') throw new ReleaseError('RELEASE_NOT_CREATED', '还没有确认创建的唯一最终 PR 登记；先完成直提递交，再谈批准合入。')
    if (activeRelease.pullRequest.head !== candidate.head || activeRelease.candidate.commit !== candidate.head) {
      throw new ReleaseError('RELEASE_CANDIDATE_MISMATCH', '唯一最终 PR 的 head ' + activeRelease.pullRequest.head + ' 与现场候选 ' + candidate.head + ' 不一致；先按同 PR 更新登记再批准。')
    }
    const existing = finalMergeStore.getActiveByIssue(intake.repoKey, intake.number)
    if (existing && existing.releaseId === activeRelease.id
      && existing.approval.candidateCommit === candidate.head && existing.target.branch === boundTarget) {
      return { record: existing, superseded: false, reused: true }
    }
    if (existing?.pendingWrite) {
      throw new ReleaseError('PREVIOUS_DELIVERY_UNVERIFIED', '上一次合入或关单的结果尚待核实，不能用新的批准替换写入记录。')
    }
    beforeWrite?.()
    const record = finalMergeStore.approve({
      spaceId: space.id, intake, releaseId: activeRelease.id,
      candidate: { commit: candidate.head },
      target: { branch: boundTarget, head: targetHead, verifiedAt: new Date().toISOString() },
      approvedBy: login, instruction: source.text,
      source: { kind: 'native-user-turn', sessionId: source.sessionId, seq: source.seq, at: source.at },
      supersedes: existing ? existing.id : null,
    })
    return { record, superseded: existing !== undefined, reused: false, release: activeRelease }
  })
}

/**
 * FORMAL native entry: approve one exact reviewed candidate from the current
 * real coordinator agent/session. Reads the current-turn human user message
 * (seq/time/source/text) from the native session events, verifies the caller
 * is a registered native workspace member of a bound space and the recorded
 * space main session (intake ledger), resolves the one open takeover whose
 * bound repo, exact candidate and official target match this approval, then
 * validates the whole repo / official target / full candidate SHA against
 * reality. Sibling open issues are allowed; an instruction that names no
 * single issue is rejected instead of guessed.
 */
export async function approveFinalMergeFromNative({
  agent, listSpaces, workspaceRegistry, intakeStore, executionStore, reviewStore, releaseStore, finalMergeStore, mergeAdapter,
  iterationStore = null, evidenceGate = reviewEvidenceGate, exec = execFileAsync, authorizationStore = null,
}) {
  if (!intakeStore || typeof intakeStore.listTakeovers !== 'function' || typeof listSpaces !== 'function') {
    throw new ReleaseError('APPROVAL_SOURCE_REQUIRED', '缺少原生接管台账或空间入口；不能核对批准来源。')
  }
  const turn = await readNativeApprovalTurn(agent)
  const fields = parseApprovalFields(turn.text)
  let callers
  try {
    callers = findCallerRepos({ listSpaces, workspaceRegistry, agent })
  } catch (error) {
    throw new ReleaseError(error?.code ?? 'WORKSPACE_MISMATCH', error?.message ?? '当前会话不是已登记原生工作区成员。')
  }
  if (callers.length === 0) throw new ReleaseError('WORKSPACE_MISMATCH', '当前会话不是任何已绑定空间的已登记原生工作区成员；不能批准。')
  const [host, owner, repoName, ...extraRepo] = fields.repo.split('/')
  const caller = extraRepo.length === 0 && host && owner && repoName
    ? callers.find(entry => entry.repo?.remote?.host === host && entry.repo.remote.owner === owner && entry.repo.remote.repo === repoName)
    : null
  if (!caller) throw new ReleaseError('REPO_NOT_BOUND', '当前原生会话所在空间未绑定指令所写仓库 ' + fields.repo + '；拒绝批准。')
  const { space } = caller
  const sessionId = agent.session.id
  try {
    if (!space.multiRepoMode) assertSpaceMainSession(intakeStore, space, sessionId)
  } catch (error) {
    throw new ReleaseError(error?.code ?? 'MAIN_SESSION_MISMATCH', error?.message ?? '不是空间总管主会话。')
  }
  const repoKey = host + '/' + owner + '/' + repoName
  const openTakeovers = intakeStore.listTakeovers().filter(item => item.spaceId === space.id && item.repoKey === repoKey && (item.issueState ?? 'OPEN') !== 'CLOSED')
  const ownedTakeovers = openTakeovers.filter(item => space.multiRepoMode
    ? directBusinessRepo(space, item) && item.takeover.sessionId === sessionId
    : item.mainSessionId === sessionId)
  if (ownedTakeovers.length === 0) {
    if (openTakeovers.length > 0) {
      throw new ReleaseError('MAIN_SESSION_MISMATCH', '批准回合属于 ' + sessionId + '，未接管 ' + repoKey + ' 的任何未关闭工单；零登记零写。')
    }
    throw new ReleaseError('APPROVAL_INTAKE_AMBIGUOUS', '接管台账中 ' + repoKey + ' 没有未关闭工单；批准对象必须唯一明确。')
  }
  let intake = ownedTakeovers[0]
  if (ownedTakeovers.length > 1) {
    // Several open issues in the same repo: identify the issue by its own active
    // final-PR release bound to the exact candidate AND target in the command.
    if (!releaseStore || typeof releaseStore.getActiveByIssue !== 'function') {
      throw new ReleaseError('RELEASE_STORE_REQUIRED', '缺少最终 PR 登记入口；多张未关闭工单时不能判断批准对象。')
    }
    const matched = ownedTakeovers.filter(item => {
      const release = releaseStore.getActiveByIssue(item.repoKey, item.number)
      return Boolean(release && release.status === 'created'
        && release.candidate?.commit === fields.candidateCommit
        && release.target?.branch === fields.target)
    })
    if (matched.length !== 1) {
      throw new ReleaseError('APPROVAL_CANDIDATE_AMBIGUOUS', matched.length === 0
        ? '接管台账中 ' + repoKey + ' 有 ' + ownedTakeovers.length + ' 张未关闭工单，但候选 ' + fields.candidateCommit + ' 与目标 ' + fields.target + ' 未唯一对应任何一张的活跃最终 PR；有歧义时不猜测。'
        : '接管台账中候选 ' + fields.candidateCommit + ' 与目标 ' + fields.target + ' 同时对应 ' + matched.length + ' 张未关闭工单；有歧义时不猜测。')
    }
    intake = matched[0]
  }
  return approveFinalMerge({
    space, intake, intakeStore, executionStore, reviewStore, releaseStore, finalMergeStore, mergeAdapter,
    userTurn: { sessionId, seq: turn.seq, at: turn.at, text: turn.text },
    iterationStore, evidenceGate, exec, authorizationStore,
    beforeWrite: space.multiRepoMode ? () => recheckBusinessDelivery({ listSpaces, workspaceRegistry, agent, intakeStore, intake, repo: caller.repo }) : null,
  })
}

/** Forbidden-first probe (never calls a model): a forbidden merge rule blocks even an explicit human approval. */
function assertMergeNotForbidden(authorizationStore, { space, intake }) {
  if (!authorizationStore) return
  const probe = mergePolicyForbids({ store: authorizationStore, repoKey: intake.repoKey, issueKey: issueKeyOf(intake), spaceId: space.id })
  if (probe.forbidden) throw new ReleaseError('MERGE_FORBIDDEN_BY_POLICY', '当前预设授权策略明确禁止合入（来源：' + String(probe.source) + '）；禁止优先，人工确认不能覆盖；零写入。')
}

function policyDenyError(evaluation, { moved = false } = {}) {
  if (evaluation.reason === 'forbidden') return new ReleaseError('MERGE_FORBIDDEN_BY_POLICY', '当前预设授权策略明确禁止合入；禁止优先，人工确认不能覆盖；零写入。')
  if (evaluation.effect === 'deny') return new ReleaseError('MERGE_POLICY_DENIED', '合并授权模型明确拒绝该候选（' + String(evaluation.evidence?.model?.reason ?? evaluation.reason) + '）；零写入。')
  if (moved) return new ReleaseError('CANDIDATE_MOVED_SINCE_APPROVAL', '旧批准绑定的候选已变化，且当前预设策略（' + String(evaluation.mode) + ' · ' + String(evaluation.reason) + '）未放行新候选；不夹带新候选，请按新候选补验并重新评估或取得真人批准。')
  return new ReleaseError('APPROVAL_REQUIRED', '预设策略未放行该合入（' + String(evaluation.mode) + ' · ' + String(evaluation.reason) + '）：需要真人针对仓库、目标分支、精确候选的明确批准；检查通过不授予发布权限。')
}

function policyRevokedError(evaluation, candidateCommit) {
  if (evaluation.reason === 'forbidden') return new ReleaseError('MERGE_FORBIDDEN_BY_POLICY', '当前预设授权策略明确禁止合入；禁止优先，人工确认不能覆盖；零写入。')
  if (evaluation.effect === 'deny') return new ReleaseError('MERGE_POLICY_DENIED', '合并授权模型明确拒绝该候选（' + String(evaluation.evidence?.model?.reason ?? evaluation.reason) + '）；零写入。')
  return new ReleaseError('PRESET_AUTHORITY_REVOKED', '写入前复核：当前预设策略（' + String(evaluation.mode) + ' · ' + String(evaluation.reason) + '）不再允许候选 ' + candidateCommit + '；本次未写入，需按最新策略重新评估或取得真人逐候选批准。')
}

/**
 * #123 preset-policy authorization for one exact repo + target branch + candidate.
 * Only a settled execution, a usable independent review for THIS head and the unique
 * created final PR for THIS head can be evaluated. Nothing here reads or fabricates a user turn.
 */
async function authorizePresetCandidate({
  space, intake, repo, repoContext, boundTarget, remoteName, execution, candidate, activeRelease, beforeWrite,
  reviewStore, finalMergeStore, authorizationStore, authorizeMergeModel, mergeAdapter, evidenceGate, exec, existing = null, moved = false,
}) {
  if (existing?.pendingWrite) throw new ReleaseError('PREVIOUS_DELIVERY_UNVERIFIED', '上一次合入或关单的结果尚待核实，不能用新的策略授权替换写入记录。')
  if (existing && existing.status !== 'approved') {
    throw new ReleaseError('CANDIDATE_MOVED_SINCE_APPROVAL', '已有交付登记状态为 ' + existing.status + '，新候选不能沿用；零写入。')
  }
  if (!activeRelease || activeRelease.status !== 'created' || activeRelease.candidate.commit !== candidate.head || activeRelease.pullRequest.head !== candidate.head) {
    if (moved) throw new ReleaseError('CANDIDATE_MOVED_SINCE_APPROVAL', '候选已变化，但唯一最终 PR 登记尚未更新到新候选；零写入。')
    throw new ReleaseError('RELEASE_CANDIDATE_MISMATCH', '唯一最终 PR 登记与该候选不一致；零写入。')
  }
  const { review, passRound } = assertReviewUsable({ reviewStore, execution, intake, candidateHead: candidate.head, evidenceGate })
  const expectedLogin = assertVerifiedAccount(repo)
  await assertCommonGitDir({ exec, worktreePath: candidate.path, boundWorkspacePath: repo.workspacePath })
  await assertBoundIdentity({ exec, worktreePath: candidate.path, remoteName, repoBinding: repo })
  const context = { ...repoContext, worktreePath: candidate.path, head: execution.branch }
  await assertLiveAccount({ mergeAdapter, context, expectedLogin })
  const targetHead = await verifyTargetHead({ exec, worktreePath: candidate.path, remoteName, targetBranch: boundTarget })
  const testsPassing = Array.isArray(passRound?.tests) ? passRound.tests.length > 0 && passRound.tests.every(entry => entry.exitCode === 0) : false
  const evidence = {
    reviewId: review.id, reviewRound: passRound.round, reviewStatus: review.status, testsPassing,
    releaseId: activeRelease.id, prNumber: activeRelease.pullRequest.number,
    targetHead, candidateCommit: candidate.head, targetBranch: boundTarget, sourceVerified: true,
  }
  const evaluation = await evaluateMergePolicy({
    store: authorizationStore, repoKey: intake.repoKey, issueKey: issueKeyOf(intake), spaceId: space.id,
    targetBranch: boundTarget, candidateCommit: candidate.head, authorizeModel: authorizeMergeModel, evidence,
  })
  if (evaluation.effect !== 'allow') throw policyDenyError(evaluation, { moved })
  const now = new Date().toISOString()
  beforeWrite?.()
  const record = finalMergeStore.approve({
    spaceId: space.id, intake, releaseId: activeRelease.id,
    candidate: { commit: candidate.head },
    target: { branch: boundTarget, head: targetHead, verifiedAt: now },
    approvedBy: expectedLogin,
    instruction: '预设策略授权合入（策略判定，不是用户发言）：merge repo=' + intake.repoKey + ' target=' + boundTarget + ' candidate=' + candidate.head + '；策略修订 ' + evaluation.policyRevision + ' · ' + evaluation.mode + ' · ' + evaluation.reason,
    source: {
      kind: 'preset-policy', policyRevision: evaluation.policyRevision, mode: evaluation.mode,
      modeSource: evaluation.modeSource, modeSourceRule: evaluation.modeSourceRule,
      reason: evaluation.reason, evaluatedAt: now,
      allowlistMatch: evaluation.evidence.allowlistMatch, model: evaluation.evidence.model,
      evidence: { ...evidence, policyRevision: evaluation.policyRevision },
    },
    supersedes: existing ? existing.id : null,
  })
  return { record, evaluation, evidence }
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
 * Complete read-only proof that one merge commit really carries the approved
 * candidate onto the official target: exact two parents [recordedBase, candidate]
 * AND the merge commit is an ancestor of the current official target head (a
 * target that moved on with later commits still contains it). An ancestor
 * relation alone, or a bare merged flag, never proves THIS receipt.
 */
/**
 * The SINGLE integration proof (reusing #42 readIntegrationState — no second parent
 * implementation): the official target still contains the exact merge commit, the
 * commit's parents are exactly [baseTip, candidate], the candidate's real affected
 * paths are non-empty, and every in-scope path is retained at the tip exactly as
 * merged (no full/partial revert, no revert-plus-edit). Any drift or unreadable proof
 * refuses the write.
 */
export async function proveIntegrationState({ issueAdapter, context, targetBranch, mergeCommit, baseTip, candidateCommit }) {
  const state = await issueAdapter.readIntegrationState({ ...context, branch: targetBranch, mergeCommit, baseTip, candidateCommit }).catch(() => null)
  if (!state || typeof state !== 'object') return { proved: false, reason: 'INTEGRATION_STATE_UNREADABLE' }
  if (state.containsMerge !== true) return { proved: false, reason: 'MERGE_NOT_ON_TARGET' }
  if (!Array.isArray(state.parents) || state.parents.length !== 2 || state.parents[0] !== baseTip || state.parents[1] !== candidateCommit) {
    return { proved: false, reason: 'MERGE_PARENTS_MISMATCH', parents: state.parents }
  }
  if (!Array.isArray(state.affectedPaths) || state.affectedPaths.length === 0) return { proved: false, reason: 'AFFECTED_PATHS_EMPTY' }
  if (Array.isArray(state.revertedPaths) && state.revertedPaths.length > 0) return { proved: false, reason: 'INTEGRATION_REVERTED', paths: state.revertedPaths }
  if (Array.isArray(state.modifiedPaths) && state.modifiedPaths.length > 0) return { proved: false, reason: 'INTEGRATION_MODIFIED', paths: state.modifiedPaths }
  return { proved: true }
}

export function issueIdentityOk(issue, intake) {
  if (!issue || issue.number !== intake.number || issue.isPullRequest === true || issue.url !== intake.url) return false
  if (typeof issue.title === 'string' && issue.title !== intake.title) return false
  return true
}

/**
/** The latest known read-only event id before a close write. ok=false means the stream was unreadable (fail-closed, no write); ok=true with watermark=null is the verifiably-empty-stream anchor. */
export async function readCloseWatermark({ issueAdapter, context, intake }) {
  const events = await issueAdapter.readIssueEvents({ ...context, number: intake.number }).catch(() => null)
  if (!Array.isArray(events)) return { ok: false, watermark: null }
  return { ok: true, watermark: maxEventId(events) }
}

/**
 * Read-only attribution of the close (Q29 boundary, aligned with the #42
 * settlement contract): exactly ONE closed event after the persisted pre-write
 * watermark, it is the LATEST event overall, its actor is the verified login,
 * and its time equals the saved THIS-operation receipt's closedAt. A
 * same-account human close at another time, multiple closes, or a closed state
 * with no matching stable event is recorded honestly as 'remote closed, source
 * pending verification' — never treated as Hive's own close receipt.
 */
export async function verifyCloseAttribution({ issueAdapter, context, intake, attempt, watermark, expectedLogin }) {
  const issue = await issueAdapter.readIssue({ ...context, number: intake.number }).catch(() => null)
  if (!issue) return { state: 'unreadable' }
  if (!issueIdentityOk(issue, intake)) return { state: 'identity-mismatch' }
  if (issue.state !== 'closed') return { state: 'open' }
  const events = await issueAdapter.readIssueEvents({ ...context, number: intake.number }).catch(() => null)
  if (!Array.isArray(events)) return { state: 'events-unreadable' }
  if (streamIncomplete(events, watermark)) return { state: 'stream-incomplete' }
  // 演员取自水位之后唯一、最新且时间与本次回执匹配的只读事件（#42 attributeClose 单一实现）。
  const { attributed } = attributeClose({ events, watermark, login: expectedLogin, receiptClosedAt: attempt.closedAt })
  if (!attributed) return { state: 'unattributed' }
  return { state: 'attributed', eventId: attributed.id, eventAt: attributed.at, actor: attributed.actor }
}

/**
 * T37 (#46): merge the ONE approved exact candidate SHA into the bound official
 * target branch, then close the single issue — each step only after the real
 * remote result is read back and confirmed. issueAdapter is the issue state/close/events
 * contract used for attributed closing. A pre-write seal pins the exact
 * candidate, base and PR so a crash inside the unknown window reloads into a
 * READ-ONLY recovery path — a sealed record never writes again. Closing saves
 * this operation's exact successful receipt (number and closed_at) and
 * only confirms when read-only state AND a stable closed event match it;
 * without our attribution the record only says the remote is closed with the
 * source pending verification — zero resend, never pretending Hive closed it.
 * mergeAuthorized stays false at every stage.
 */
export async function mergeApprovedFinal({
  space, intake, intakeStore, executionStore, reviewStore, releaseStore, finalMergeStore,
  mergeAdapter, issueAdapter, targetBranch, iterationStore = null, evidenceGate = reviewEvidenceGate, exec = execFileAsync,
  authorizationStore = null, authorizeMergeModel = null,
  beforeWrite = null, beforeMerge = null, beforeClose = null,
}) {
  if (!finalMergeStore || typeof finalMergeStore.getActiveByIssue !== 'function') throw new ReleaseError('FINAL_MERGE_STORE_REQUIRED', '缺少最终合入登记入口。')
  assertMergeAdapterContract(mergeAdapter)
  assertIssueAdapterContract(issueAdapter)
  const requirementGate = singleMergeRequirementCheck(intake)
  if (!requirementGate.allow) throw new ReleaseError(requirementGate.reason, requirementGate.gap)
  const repo = assertScopeGates({ space, intake, intakeStore, executionStore, releaseStore, iterationStore })
  const boundTarget = resolveTargetBinding({ space, repo, targetBranch })
  const remoteName = typeof repo.remote.name === 'string' && repo.remote.name.trim() !== '' ? repo.remote.name.trim() : 'origin'
  const repoContext = {
    worktreePath: repo.workspacePath, remoteName, host: repo.remote.host ?? 'github.com',
    owner: repo.remote.owner ?? intake.owner, repo: repo.remote.repo ?? intake.repoName,
    base: boundTarget, originUrl: repo.remote.url, readUrl: repo.remote.url,
  }
  return withFinalMergeLock(issueKeyOf(intake), async () => {
    const activeRelease = releaseStore.getActiveByIssue(intake.repoKey, intake.number)
    let record = finalMergeStore.getActiveByIssue(intake.repoKey, intake.number)
    let lastPolicyEvaluation = null
    if (!record) {
      const closed = finalMergeStore.list?.().findLast(entry => entry.spaceId === space.id
        && entry.issueKey === issueKeyOf(intake) && entry.status === 'closed' && entry.target.branch === boundTarget)
      if (closed && activeRelease?.status === 'created' && activeRelease.id === closed.releaseId
        && activeRelease.candidate.commit === closed.approval.candidateCommit
        && activeRelease.pullRequest.head === closed.approval.candidateCommit
        && activeRelease.pullRequest.number === closed.merge.prNumber) {
        const execution = assertSettledExecution({ executionStore, space, intake })
        const candidate = await readCandidate({ exec, worktreePath: execution.worktreePath, branch: execution.branch }).catch(error => {
          if (error.code !== 'WORKTREE_MISSING') throw error
          return null
        })
        if (!candidate || candidate.head === closed.approval.candidateCommit) {
          await assertLiveAccount({ mergeAdapter, context: repoContext, expectedLogin: closed.approval.approvedBy })
          const issue = await issueAdapter.readIssue({ ...repoContext, number: intake.number }).catch(() => null)
          if (issueIdentityOk(issue, intake) && issue.state === 'closed') {
            const events = await issueAdapter.readIssueEvents({ ...repoContext, number: intake.number }).catch(() => null)
            const latestStateEvent = Array.isArray(events)
              ? maxEventId(events.filter(event => event.event === 'closed' || event.event === 'reopened'))
              : null
            if (latestStateEvent === closed.close.eventId) {
              return { record: closed, merged: true, closed: true, held: false, reused: true }
            }
          }
        }
      }
      if (!authorizationStore) throw new ReleaseError('APPROVAL_REQUIRED', '工单 ' + issueKeyOf(intake) + ' 没有用户明确批准（仓库、正式目标分支、精确候选）的合入登记；检查通过不授予发布权限。')
      const presetExecution = assertSettledExecution({ executionStore, space, intake })
      const presetCandidate = await readCandidate({ exec, worktreePath: presetExecution.worktreePath, branch: presetExecution.branch })
      const authorized = await authorizePresetCandidate({
        beforeWrite, space, intake, repo, repoContext, boundTarget, remoteName, execution: presetExecution, candidate: presetCandidate, activeRelease,
        reviewStore, finalMergeStore, authorizationStore, authorizeMergeModel, mergeAdapter, evidenceGate, exec,
      })
      record = authorized.record
      lastPolicyEvaluation = { evaluation: authorized.evaluation, policyRevision: authorized.evaluation.policyRevision, candidateCommit: presetCandidate.head }
    }
    if (record.approval.targetBranch !== boundTarget) throw new ReleaseError('TARGET_BRANCH_AMBIGUOUS', '调用给出目标 ' + boundTarget + ' 与批准的正式目标 ' + record.approval.targetBranch + ' 不一致；有歧义时拒绝合入，待用户明确。')
    const execution = assertSettledExecution({ executionStore, space, intake })
    const candidate = await readCandidate({ exec, worktreePath: execution.worktreePath, branch: execution.branch })
    if (candidate.head !== record.approval.candidateCommit) {
      if (!authorizationStore) throw new ReleaseError('CANDIDATE_MOVED_SINCE_APPROVAL', '批准的候选 ' + record.approval.candidateCommit + ' 已前进为 ' + candidate.head + '；不夹带新候选。请先更新证据（复审通过）并重新取得用户明确批准。')
      const authorized = await authorizePresetCandidate({
        beforeWrite, space, intake, repo, repoContext, boundTarget, remoteName, execution, candidate, activeRelease,
        reviewStore, finalMergeStore, authorizationStore, authorizeMergeModel, mergeAdapter, evidenceGate, exec,
        existing: record, moved: true,
      })
      record = authorized.record
      lastPolicyEvaluation = { evaluation: authorized.evaluation, policyRevision: authorized.evaluation.policyRevision, candidateCommit: candidate.head }
    }
    const presetRecord = record.approval.source?.kind === 'preset-policy'
    if (authorizationStore && record.pendingWrite?.phase !== 'merge') {
      if (presetRecord) {
        if (!lastPolicyEvaluation || lastPolicyEvaluation.policyRevision !== authorizationStore.revision() || lastPolicyEvaluation.candidateCommit !== candidate.head) {
          const evaluation = await evaluateMergePolicy({
            store: authorizationStore, repoKey: intake.repoKey, issueKey: issueKeyOf(intake), spaceId: space.id,
            targetBranch: boundTarget, candidateCommit: candidate.head, authorizeModel: authorizeMergeModel, evidence: record.approval.source.evidence,
          })
          lastPolicyEvaluation = { evaluation, policyRevision: evaluation.policyRevision, candidateCommit: candidate.head }
        }
        if (lastPolicyEvaluation.evaluation.effect !== 'allow') throw policyRevokedError(lastPolicyEvaluation.evaluation, candidate.head)
      } else {
        assertMergeNotForbidden(authorizationStore, { space, intake })
      }
    }
    assertReviewUsable({ reviewStore, execution, intake, candidateHead: candidate.head, evidenceGate })
    if (!activeRelease || activeRelease.status !== 'created' || activeRelease.id !== record.releaseId
      || activeRelease.candidate.commit !== candidate.head || activeRelease.pullRequest.head !== candidate.head
      || (record.pendingWrite && record.pendingWrite.prNumber !== activeRelease.pullRequest.number)) {
      throw new ReleaseError('RELEASE_CANDIDATE_MISMATCH', '唯一最终 PR 登记与该候选不一致；先核对/更新直提登记再合入。')
    }
    await assertCommonGitDir({ exec, worktreePath: candidate.path, boundWorkspacePath: repo.workspacePath })
    await assertBoundIdentity({ exec, worktreePath: candidate.path, remoteName, repoBinding: repo })
    const context = { ...repoContext, worktreePath: candidate.path, head: execution.branch }
    await assertLiveAccount({ mergeAdapter, context, expectedLogin: record.approval.approvedBy })
    const pr = await readVerifiedPr({ mergeAdapter, context, number: activeRelease.pullRequest.number, candidateCommit: candidate.head, targetBranch: boundTarget })
    if (!pr) {
      record = finalMergeStore.hold(record.id, { code: 'PR_STATE_UNKNOWN', detail: '合入前只读读回：唯一最终 PR 与候选 ' + candidate.head + ' / 目标 ' + boundTarget + ' 不匹配或不可读；暂停合入，待远端可读回核对。' })
      return { record, merged: false, closed: false, held: true, reason: 'PR_STATE_UNKNOWN' }
    }
    // —— 合入相位 ——
    if (record.status === 'approved') {
      // 有写封条：未知窗口只走只读恢复，绝不再次写远端。
      if (record.pendingWrite?.phase === 'merge') {
        const recoveredHead = await verifyTargetHead({ exec, worktreePath: candidate.path, remoteName, targetBranch: boundTarget })
        if (record.target.head !== recoveredHead && recoveredHead !== pr.mergeCommitSha) {
          record = finalMergeStore.updateTarget(record.id, { head: recoveredHead, verifiedAt: new Date().toISOString() })
        }
        let proofResult = null
        if (pr.merged === true && typeof pr.mergeCommitSha === 'string' && pr.mergeCommitSha.trim() !== '') {
          proofResult = await proveIntegrationState({ issueAdapter, context, targetBranch: boundTarget, mergeCommit: pr.mergeCommitSha.trim(), baseTip: record.pendingWrite.base, candidateCommit: candidate.head })
          if (proofResult.proved) {
            record = finalMergeStore.recordReceipt(record.id, {
              state: 'confirmed', phase: 'merge', prNumber: activeRelease.pullRequest.number, prUrl: activeRelease.pullRequest.url,
              head: pr.mergeCommitSha.trim(), base: record.pendingWrite.base,
              detail: '合入只读恢复：写封条窗口后读回 PR 已合并，合并提交父节点与目标包含关系证明通过（' + record.pendingWrite.base.slice(0, 7) + ' → ' + pr.mergeCommitSha.trim().slice(0, 7) + '），直接确认，零重复写。',
            })
            return { record, merged: true, closed: false, held: false }
          }
        }
        const recoverReason = proofResult && !proofResult.proved ? proofResult.reason : 'MERGE_UNCONFIRMED'
        record = finalMergeStore.hold(record.id, { code: recoverReason, detail: '写封条（候选 ' + record.pendingWrite.candidateCommit + '、基准 ' + record.pendingWrite.base + '、PR #' + record.pendingWrite.prNumber + '）仍在未知窗口：远端未读回已合并或父节点/目标包含证明未过；保持只读待核实，不重写。' })
        return { record, merged: false, closed: false, held: true, reason: recoverReason }
      }
      // PR 已处于合并态（外部或早前丢失的回执）：父节点 + 目标包含证明通过则只读确认，否则拒绝。
      if (pr.merged === true) {
        if (typeof pr.mergeCommitSha !== 'string' || pr.mergeCommitSha.trim() === '') {
          record = finalMergeStore.hold(record.id, { code: 'MERGE_PROOF_UNAVAILABLE', detail: 'PR 读回为已合并但缺少 merge_commit_sha；单独的 merged 标记不能证明本次回执，保持待核实。' })
          return { record, merged: false, closed: false, held: true, reason: 'MERGE_PROOF_UNAVAILABLE' }
        }
        const recordedBase = record.target.head
        const proof = await proveIntegrationState({ issueAdapter, context, targetBranch: boundTarget, mergeCommit: pr.mergeCommitSha.trim(), baseTip: recordedBase, candidateCommit: candidate.head })
        if (!proof.proved) {
          record = finalMergeStore.hold(record.id, { code: proof.reason, detail: 'PR 已合并标记读回，但合并提交父节点/目标包含证明未过；不视为本次交付，保持待核实。' })
          return { record, merged: false, closed: false, held: true, reason: proof.reason }
        }
        record = finalMergeStore.recordReceipt(record.id, {
          state: 'confirmed', phase: 'merge', prNumber: activeRelease.pullRequest.number, prUrl: activeRelease.pullRequest.url,
          head: pr.mergeCommitSha.trim(), base: recordedBase,
          detail: 'PR 读回已合并且合并提交证明通过（父节点 = 登记基准+候选、包含于正式目标）；只读确认，未发新写。',
        })
        return { record, merged: true, closed: false, held: false }
      }
      if (pr.state !== 'open' || pr.mergeable !== true) {
        const notMergeableCode = pr.mergeable === false ? 'PR_NOT_MERGEABLE' : 'PR_STATE_UNKNOWN'
        record = finalMergeStore.hold(record.id, { code: notMergeableCode, detail: '远端读回 PR mergeable=' + String(pr.mergeable) + '（必须明确 true；未知零写）；暂停，待可读回并重新核对。' })
        return { record, merged: false, closed: false, held: true, reason: notMergeableCode }
      }
      const targetHead = await verifyTargetHead({ exec, worktreePath: candidate.path, remoteName, targetBranch: boundTarget })
      if (record.target.head !== targetHead) {
        record = finalMergeStore.updateTarget(record.id, { head: targetHead, verifiedAt: new Date().toISOString() })
      }
      const merge = await checkMergeClean({ exec, worktreePath: candidate.path, targetHead, candidateCommit: candidate.head })
      if (!merge.clean) {
        record = finalMergeStore.hold(record.id, {
          code: 'TARGET_CONFLICT',
          detail: '正式目标 ' + boundTarget + ' 已前进到 ' + targetHead + ' 并与批准的候选 ' + candidate.head + ' 冲突；暂停合入。待冲突解决产生新候选后，更新证据（复审通过）并重新取得用户明确批准。',
        })
        return { record, merged: false, closed: false, held: true, reason: 'TARGET_CONFLICT' }
      }
      // 经典保护 + 生效分支规则 + 必需检查：任何无法证明都不写。
      let protection
      try {
        const raw = await mergeAdapter.readProtection({ ...context, branch: boundTarget })
        protection = assessBranchProtection(raw, { branch: boundTarget })
      } catch (error) {
        record = finalMergeStore.hold(record.id, {
          code: typeof error?.code === 'string' && error.code.startsWith('PROTECTION_') ? error.code : 'PROTECTION_UNREADABLE',
          detail: '正式目标保护规则无法完整核对（' + (error?.code ?? 'UNKNOWN') + '）：' + clip(error?.message ?? error) + '；无法证明则不写。',
        })
        return { record, merged: false, closed: false, held: true, reason: 'PROTECTION_UNPROVED' }
      }
      if (protection.requiredChecks.length > 0) {
        const conclusions = await mergeAdapter.readCheckConclusions({ ...context, sha: candidate.head }).catch(() => null)
        const byName = new Map((conclusions ?? []).map(entry => [String(entry.name ?? '').toLowerCase(), entry.conclusion]))
        const failed = protection.requiredChecks.filter(name => byName.get(String(name).toLowerCase()) !== 'success')
        if (failed.length > 0) {
          record = finalMergeStore.hold(record.id, { code: 'PROTECTION_CHECK_UNSATISFIED', detail: '保护规则要求的检查未通过：' + failed.join(', ') + '；不合入。' })
          return { record, merged: false, closed: false, held: true, reason: 'PROTECTION_CHECK_UNSATISFIED' }
        }
      }
      // 写前最后只读核对当前 base/head（TOCTOU）：目标在检查期间前进则放弃本次写。
      const freshHead = await verifyTargetHead({ exec, worktreePath: candidate.path, remoteName, targetBranch: boundTarget })
      if (freshHead !== targetHead) {
        record = finalMergeStore.updateTarget(record.id, { head: freshHead, verifiedAt: new Date().toISOString() })
        record = finalMergeStore.hold(record.id, { code: 'TARGET_MOVED', detail: '合入前正式目标前进（' + targetHead.slice(0, 7) + ' → ' + freshHead.slice(0, 7) + '）；本次放弃写入，重新核对后再试。' })
        return { record, merged: false, closed: false, held: true, reason: 'TARGET_MOVED' }
      }
      const freshPr = await readVerifiedPr({ mergeAdapter, context, number: activeRelease.pullRequest.number, candidateCommit: candidate.head, targetBranch: boundTarget })
      if (!freshPr || freshPr.state !== 'open' || freshPr.merged === true || freshPr.mergeable !== true) {
        record = finalMergeStore.hold(record.id, { code: 'HEAD_MOVED', detail: '写前复核 PR head/base 已变化；放弃本次写入，重新核对。' })
        return { record, merged: false, closed: false, held: true, reason: 'HEAD_MOVED' }
      }
      // 写前最后复核：候选未移动，且最新用户预设策略仍允许（或未被明确禁止）；否则零写。
      if (authorizationStore) {
        if (record.approval.source?.kind === 'preset-policy') {
          if (!lastPolicyEvaluation || lastPolicyEvaluation.policyRevision !== authorizationStore.revision() || lastPolicyEvaluation.candidateCommit !== candidate.head) {
            const evaluation = await evaluateMergePolicy({
              store: authorizationStore, repoKey: intake.repoKey, issueKey: issueKeyOf(intake), spaceId: space.id,
              targetBranch: boundTarget, candidateCommit: candidate.head, authorizeModel: authorizeMergeModel, evidence: record.approval.source.evidence,
            })
            lastPolicyEvaluation = { evaluation, policyRevision: evaluation.policyRevision, candidateCommit: candidate.head }
          }
          if (lastPolicyEvaluation.evaluation.effect !== 'allow') throw policyRevokedError(lastPolicyEvaluation.evaluation, candidate.head)
          // 策略修订在复核期间变化但仍允许：用最新判定取代旧依据，避免登记里留下已过期的授权来源。
          if (lastPolicyEvaluation.evaluation.policyRevision !== record.approval.source.policyRevision) {
            const refreshedEvaluation = lastPolicyEvaluation.evaluation
            const evaluatedAt = new Date().toISOString()
            beforeWrite?.()
            record = finalMergeStore.approve({
              spaceId: space.id, intake, releaseId: record.releaseId,
              candidate: { commit: candidate.head },
              target: { branch: boundTarget, head: targetHead, verifiedAt: evaluatedAt },
              approvedBy: record.approval.approvedBy,
              instruction: '预设策略复核后授权合入（策略判定，不是用户发言）：merge repo=' + intake.repoKey + ' target=' + boundTarget + ' candidate=' + candidate.head + '；策略修订 ' + refreshedEvaluation.policyRevision + ' · ' + refreshedEvaluation.mode + ' · ' + refreshedEvaluation.reason,
              source: {
                kind: 'preset-policy', policyRevision: refreshedEvaluation.policyRevision, mode: refreshedEvaluation.mode,
                modeSource: refreshedEvaluation.modeSource, modeSourceRule: refreshedEvaluation.modeSourceRule,
                reason: refreshedEvaluation.reason, evaluatedAt,
                allowlistMatch: refreshedEvaluation.evidence.allowlistMatch, model: refreshedEvaluation.evidence.model,
                evidence: { ...record.approval.source.evidence, targetHead, policyRevision: refreshedEvaluation.policyRevision },
              },
              supersedes: record.id,
            })
          }
        } else {
          assertMergeNotForbidden(authorizationStore, { space, intake })
        }
      }
      // #216：合入前必要工作记录未存档时等待，零封条、零远端写入；已进入写封条的恢复不重走闸门。
      if (typeof beforeMerge === 'function') {
        const check = beforeMerge({ phase: 'merge', intake, space, record, candidateCommit: candidate.head, targetHead, prNumber: activeRelease.pullRequest.number })
        const recordGate = typeof check?.then === 'function' ? await check : check
        if (recordGate?.allow === false) return { record, merged: false, closed: false, held: true, reason: recordGate.reason ?? 'DELIVERY_RECORDS_MISSING', readiness: recordGate.readiness ?? null }
      }
      const freshCandidate = await readCandidate({ exec, worktreePath: execution.worktreePath, branch: execution.branch })
      if (freshCandidate.head !== candidate.head) {
        throw new ReleaseError('CANDIDATE_MOVED_BEFORE_WRITE', '写前复核发现候选已从 ' + candidate.head + ' 变为 ' + freshCandidate.head + '；放弃本次写入，按新候选补验并重新评估。')
      }
      assertReviewUsable({ reviewStore, execution, intake, candidateHead: freshCandidate.head, evidenceGate })
      // 最后一个 await 之后、写封条与远端写入之前同步复核：禁止优先；预设策略修订必须仍是判定的修订，
      // 不得复用过期模型/白名单允许结果。同步段不可被策略变更插入。
      if (authorizationStore) {
        const syncProbe = mergePolicyForbids({ store: authorizationStore, repoKey: intake.repoKey, issueKey: issueKeyOf(intake), spaceId: space.id })
        if (syncProbe.forbidden) {
          throw new ReleaseError('MERGE_FORBIDDEN_BY_POLICY', '写前同步复核：当前预设授权策略明确禁止合入（来源：' + String(syncProbe.source) + '）；禁止优先，人工确认不能覆盖；本次未写入。')
        }
        const currentRevision = authorizationStore.revision()
        if (record.approval.source?.kind === 'preset-policy') {
          if (!lastPolicyEvaluation || lastPolicyEvaluation.evaluation.effect !== 'allow'
            || lastPolicyEvaluation.policyRevision !== currentRevision
            || lastPolicyEvaluation.evaluation.policyRevision !== currentRevision
            || record.approval.source.policyRevision !== currentRevision) {
            throw new ReleaseError('PRESET_AUTHORITY_REVOKED', '写前同步复核：预设策略修订已变化（判定 ' + String(lastPolicyEvaluation?.policyRevision ?? 'none') + ' → 当前 ' + currentRevision + '），不得复用过期允许结果；本次未写入，需按最新策略重新评估。')
          }
        }
      }
      // 持久写封条：钉住精确候选 + 原始基准 + PR，崩溃后只读恢复。
      beforeWrite?.()
      record = finalMergeStore.markPendingWrite(record.id, { phase: 'merge', candidateCommit: candidate.head, base: targetHead, prNumber: activeRelease.pullRequest.number })
      let reply = null
      try {
        reply = await mergeAdapter.merge({ ...context, number: activeRelease.pullRequest.number, candidateCommit: candidate.head })
      } catch (error) {
        record = finalMergeStore.recordReceipt(record.id, {
          state: 'pending', phase: 'merge', prNumber: activeRelease.pullRequest.number, prUrl: activeRelease.pullRequest.url,
          head: null, base: targetHead,
          detail: '合入递交被拒绝或结果未知（' + (error?.code ?? 'UNKNOWN') + '）：' + clip(error?.message ?? error, 400),
        })
        if (error?.code === 'MERGE_CONFLICT') {
          // 409 可信拒绝：未合入，清封条，允许重新核对后再试。
          record = finalMergeStore.clearPendingWrite(record.id)
          record = finalMergeStore.hold(record.id, { code: 'MERGE_CONFLICT', detail: '远端明确拒绝合并（冲突）；封条已清，待解决后按新证据重新批准。' })
          return { record, merged: false, closed: false, held: true, reason: 'MERGE_CONFLICT' }
        }
        // 未知窗口：封条保留，之后只读恢复，绝不重复写。
        return { record, merged: false, closed: false, held: true, reason: error?.code ?? 'MERGE_UNCONFIRMED' }
      }
      const mergeCommit = typeof reply?.sha === 'string' && reply.sha.trim() !== '' ? reply.sha.trim() : null
      if (!mergeCommit) {
        record = finalMergeStore.recordReceipt(record.id, {
          state: 'unmatched', phase: 'merge', prNumber: activeRelease.pullRequest.number, prUrl: activeRelease.pullRequest.url,
          head: null, base: targetHead, detail: '合入回执缺少合并提交 SHA；保持待核实（封条保留），只读恢复。',
        })
        return { record, merged: false, closed: false, held: true, reason: 'MERGE_REPLY_INVALID' }
      }
      const proof = await proveIntegrationState({ issueAdapter, context, targetBranch: boundTarget, mergeCommit, baseTip: targetHead, candidateCommit: candidate.head })
      if (!proof.proved) {
        record = finalMergeStore.recordReceipt(record.id, {
          state: 'unmatched', phase: 'merge', prNumber: activeRelease.pullRequest.number, prUrl: activeRelease.pullRequest.url,
          head: mergeCommit, base: targetHead,
          detail: '合入回执收到（' + mergeCommit.slice(0, 7) + '）但父节点/目标包含证明未过（' + proof.reason + '）；保持待核实（封条保留），不重写远端。',
        })
        return { record, merged: false, closed: false, held: true, reason: proof.reason }
      }
      record = finalMergeStore.recordReceipt(record.id, {
        state: 'confirmed', phase: 'merge', prNumber: activeRelease.pullRequest.number, prUrl: activeRelease.pullRequest.url,
        head: mergeCommit, base: targetHead,
        detail: '合入读回核实：合并提交 ' + mergeCommit.slice(0, 7) + ' 父节点 = [' + targetHead.slice(0, 7) + ', ' + candidate.head.slice(0, 7) + '] 且包含于正式目标 ' + boundTarget + '。',
      })
    }


    // —— 关单相位（归因于本次成功操作；无归因只报「远端已关闭，来源待核实」，零重发） ——
    if (record.status === 'merged') {
      const expectedLogin = record.approval.approvedBy
      // 首次关单写之前（含先恢复出 merged、下一次调用再关单）：复用 #42 readIntegrationState
      // 只读复核正式目标仍包含该精确合并提交/恰好双亲，且候选改动留存；分支被改写或
      // 部分撤销时不得写关单。不凭早前 merged 字面值。
      const stateProof = await proveIntegrationState({ issueAdapter, context, targetBranch: boundTarget, mergeCommit: record.merge.headAfter, baseTip: record.merge.headBefore, candidateCommit: record.approval.candidateCommit })
      if (!stateProof.proved) {
        record = finalMergeStore.hold(record.id, { code: 'INTEGRATION_STATE_DRIFTED', detail: '关单前复核未过（' + stateProof.reason + '）：正式目标已改写或候选改动被撤销/不可证；不得关单，零重发，等待人工裁定。' })
        return { record, merged: true, closed: false, held: true, reason: 'INTEGRATION_STATE_DRIFTED' }
      }
      if (record.pendingWrite?.phase === 'close') {
        if (record.closeAttempt) {
          const verdict = await verifyCloseAttribution({ issueAdapter, context, intake, attempt: record.closeAttempt, watermark: record.pendingWrite.watermark ?? null, expectedLogin })
          if (verdict.state === 'attributed') {
            record = finalMergeStore.recordReceipt(record.id, { state: 'confirmed', phase: 'close', prNumber: null, prUrl: null, head: null, base: null, eventId: verdict.eventId, detail: '关单读回核实：本次成功回执 #' + record.closeAttempt.number + ' closed_at=' + record.closeAttempt.closedAt + '，事件演员 ' + verdict.actor + ' 与已核实账号一致，且远端状态及稳定关闭事件 id=' + verdict.eventId + ' 完全匹配；关闭唯一工单完成。' })
            return { record, merged: true, closed: true, held: false }
          }
          if (verdict.state === 'open') {
            record = finalMergeStore.recordReceipt(record.id, { state: 'pending', phase: 'close', prNumber: null, prUrl: null, head: null, base: null, detail: '关单成功回执已保存但只读状态仍为 open（读回滞后）；封条保留，零重发。' })
            record = finalMergeStore.hold(record.id, { code: 'CLOSE_UNCONFIRMED', detail: '关单回执已保存，只读状态暂时不可见；保持待核实，零重发。' })
            return { record, merged: true, closed: false, held: true, reason: 'CLOSE_UNCONFIRMED' }
          }
          if (verdict.state === 'unattributed') {
            record = finalMergeStore.recordReceipt(record.id, { state: 'unmatched', phase: 'close', prNumber: null, prUrl: null, head: null, base: null, detail: '关单回执已保存，但稳定关闭事件与本次操作（账号/时间）不匹配；远端已关闭，来源待核实。' })
            record = finalMergeStore.hold(record.id, { code: 'ISSUE_CLOSED_SOURCE_UNVERIFIED', detail: '远端已关闭，来源待核实：没有与本次成功回执匹配的稳定关闭事件；零重发，不假装系统已关。' })
            return { record, merged: true, closed: false, held: true, reason: 'ISSUE_CLOSED_SOURCE_UNVERIFIED' }
          }
          const code = verdict.state === 'events-unreadable' ? 'ISSUE_EVENTS_UNREADABLE' : verdict.state === 'identity-mismatch' ? 'ISSUE_IDENTITY_MISMATCH' : 'ISSUE_UNREADABLE'
          record = finalMergeStore.hold(record.id, { code, detail: '关单只读核对未完成（' + verdict.state + '）；封条保留，保持待核实，零重发。' })
          return { record, merged: true, closed: false, held: true, reason: code }
        }
        const issue = await issueAdapter.readIssue({ ...context, number: intake.number }).catch(() => null)
        if (issue && issueIdentityOk(issue, intake) && issue.state === 'closed') {
          record = finalMergeStore.recordReceipt(record.id, { state: 'pending', phase: 'close', prNumber: null, prUrl: null, head: null, base: null, detail: '本次关单响应丢失；远端已关闭，来源待核实（无法归因于本次操作）。' })
          record = finalMergeStore.hold(record.id, { code: 'ISSUE_CLOSED_SOURCE_UNVERIFIED', detail: '远端已关闭，来源待核实：本次关单响应丢失，没有本次操作的归因回执；零重发，不假装系统已关。' })
          return { record, merged: true, closed: false, held: true, reason: 'ISSUE_CLOSED_SOURCE_UNVERIFIED' }
        }
        record = finalMergeStore.hold(record.id, { code: 'CLOSE_UNCONFIRMED', detail: '关单写封条仍在未知窗口：本次响应丢失且只读状态未确认为 closed；保持待核实，零重发。' })
        return { record, merged: true, closed: false, held: true, reason: 'CLOSE_UNCONFIRMED' }
      }
      const issue = await issueAdapter.readIssue({ ...context, number: intake.number }).catch(() => null)
      if (!issue) {
        record = finalMergeStore.hold(record.id, { code: 'ISSUE_UNREADABLE', detail: '关单前只读读回失败；未知窗口保持待核实，不首次写入。' })
        return { record, merged: true, closed: false, held: true, reason: 'ISSUE_UNREADABLE' }
      }
      if (!issueIdentityOk(issue, intake)) {
        record = finalMergeStore.hold(record.id, { code: 'ISSUE_IDENTITY_MISMATCH', detail: '读回工单身份（号/标题/链接）与登记的 ' + issueKeyOf(intake) + ' 不一致；拒绝关单。' })
        return { record, merged: true, closed: false, held: true, reason: 'ISSUE_IDENTITY_MISMATCH' }
      }
      if (issue.state === 'closed') {
        record = finalMergeStore.hold(record.id, { code: 'ISSUE_CLOSED_SOURCE_UNVERIFIED', detail: '远端已关闭，来源待核实：本链路没有该工单的关单写封条与本次成功回执（含人工同账号关闭）；零重发，不算 Hive 已验证的交付关闭。' })
        return { record, merged: true, closed: false, held: true, reason: 'ISSUE_CLOSED_SOURCE_UNVERIFIED' }
      }
      if (issue.state !== 'open') {
        record = finalMergeStore.hold(record.id, { code: 'ISSUE_UNREADABLE', detail: '工单状态未能核实为 open，保持待核实。' })
        return { record, merged: true, closed: false, held: true, reason: 'ISSUE_UNREADABLE' }
      }
      const closeWatermark = await readCloseWatermark({ issueAdapter, context, intake })
      if (!closeWatermark.ok) {
        record = finalMergeStore.hold(record.id, { code: 'ISSUE_EVENTS_UNREADABLE', detail: '首次关单写前必须只读记录事件水位；事件流不可读时不写入，保持待核实。' })
        return { record, merged: true, closed: false, held: true, reason: 'ISSUE_EVENTS_UNREADABLE' }
      }
      // #216：真实合入事实已确认。必要动作回执/存档未就绪时保留 merged，零重放合入、零关单；补齐后下一次调用从这里接续。
      if (typeof beforeClose === 'function') {
        const check = beforeClose({ phase: 'close', intake, space, record })
        const archiveGate = typeof check?.then === 'function' ? await check : check
        if (archiveGate?.allow === false) return { record, merged: true, closed: false, held: true, reason: archiveGate.reason ?? 'DELIVERY_ARCHIVE_PENDING', readiness: archiveGate.readiness ?? null }
      }
      beforeWrite?.()
      record = finalMergeStore.markPendingWrite(record.id, { phase: 'close', candidateCommit: record.approval.candidateCommit, base: record.merge.headAfter, prNumber: activeRelease.pullRequest.number, watermark: closeWatermark.watermark })
      let response = null
      try {
        response = await issueAdapter.closeIssue({ ...context, number: intake.number })
      } catch (error) {
        record = finalMergeStore.recordReceipt(record.id, { state: 'pending', phase: 'close', prNumber: null, prUrl: null, head: null, base: null, detail: '关单递交失败或结果未知（' + (error?.code ?? 'UNKNOWN') + '）；本次回执丢失，封条保留，零重发。' })
        record = finalMergeStore.hold(record.id, { code: 'CLOSE_UNCONFIRMED', detail: '关单递交失败或结果未知；本次回执缺失，保持待核实，零重发。' })
        return { record, merged: true, closed: false, held: true, reason: error?.code ?? 'CLOSE_UNCONFIRMED' }
      }
      const closedAt = response?.closedAt ?? response?.closed_at ?? null
      if (response?.number !== intake.number || response?.state !== 'closed' || typeof closedAt !== 'string' || Number.isNaN(Date.parse(closedAt))) {
        record = finalMergeStore.recordReceipt(record.id, { state: 'pending', phase: 'close', prNumber: null, prUrl: null, head: null, base: null, detail: '关单响应缺少准确仓号/closed 状态/服务端关闭时间，不能作为本次操作的归因回执；封条保留，零重发。' })
        record = finalMergeStore.hold(record.id, { code: 'ISSUE_CLOSED_SOURCE_UNVERIFIED', detail: '关单成功响应不完整，无法归因于本次操作；保持待核实，零重发。' })
        return { record, merged: true, closed: false, held: true, reason: 'ISSUE_CLOSED_SOURCE_UNVERIFIED' }
      }
      // 演员不回取自回执（真实 #42 响应无 closedBy）：由水位后唯一/最新/时间匹配的只读事件核对。
      record = finalMergeStore.recordCloseAttempt(record.id, { number: response.number, state: response.state, closedAt })
      const verdict = await verifyCloseAttribution({ issueAdapter, context, intake, attempt: record.closeAttempt, watermark: closeWatermark.watermark, expectedLogin })
      if (verdict.state === 'attributed') {
        record = finalMergeStore.recordReceipt(record.id, { state: 'confirmed', phase: 'close', prNumber: null, prUrl: null, head: null, base: null, eventId: verdict.eventId, detail: '关单读回核实：本次成功回执 #' + record.closeAttempt.number + ' closed_at=' + record.closeAttempt.closedAt + '，事件演员 ' + verdict.actor + ' 与已核实账号一致，且远端状态及稳定关闭事件 id=' + verdict.eventId + ' 完全匹配；关闭唯一工单完成。' })
        return { record, merged: true, closed: true, held: false }
      }
      if (verdict.state === 'open' || verdict.state === 'unreadable' || verdict.state === 'events-unreadable') {
        record = finalMergeStore.recordReceipt(record.id, { state: 'pending', phase: 'close', prNumber: null, prUrl: null, head: null, base: null, detail: '关单成功回执已保存（#' + record.closeAttempt.number + ' closed_at=' + record.closeAttempt.closedAt + '），但只读状态/事件暂未确认（' + verdict.state + '）；封条保留，零重发。' })
        record = finalMergeStore.hold(record.id, { code: verdict.state === 'events-unreadable' ? 'ISSUE_EVENTS_UNREADABLE' : 'CLOSE_UNCONFIRMED', detail: '关单成功回执已保存，首次读回暂不可见；保持待核实，零重发。' })
        return { record, merged: true, closed: false, held: true, reason: verdict.state === 'events-unreadable' ? 'ISSUE_EVENTS_UNREADABLE' : 'CLOSE_UNCONFIRMED' }
      }
      record = finalMergeStore.recordReceipt(record.id, { state: 'unmatched', phase: 'close', prNumber: null, prUrl: null, head: null, base: null, detail: '关单成功回执已保存，但稳定关闭事件与本次操作不匹配；远端已关闭，来源待核实。' })
      record = finalMergeStore.hold(record.id, { code: 'ISSUE_CLOSED_SOURCE_UNVERIFIED', detail: '远端已关闭，来源待核实：没有与本次成功回执（账号/关闭时间）匹配的稳定关闭事件；零重发，不假装系统已关。' })
      return { record, merged: true, closed: false, held: true, reason: 'ISSUE_CLOSED_SOURCE_UNVERIFIED' }
    }

    return { record, merged: record.status === 'merged', closed: record.status === 'closed', held: record.status !== 'closed' }
  })
}

/**
 * Delivery verification never converts into a release permission: even a
 * confirmed merge and closed issue leave mergeAuthorized=false and this gate
 * keeps refusing any merge authorization.
 */
export function finalMergeGate(record) {
  if (!record) return { allowed: false, mergeAuthorized: false, reason: '没有最终合入登记。' }
  if (record.mergeAuthorized !== false) return { allowed: false, mergeAuthorized: false, reason: '登记非法携带合入授权。' }
  if (record.status === 'closed') return { allowed: false, mergeAuthorized: false, reason: '工单已随批准的候选 ' + record.approval.candidateCommit + ' 完成交付并关闭；该批准是一次性授权，不授予任何后续发布权限。' }
  return { allowed: false, mergeAuthorized: false, reason: '最终合入状态为 ' + record.status + '；合入只发生在用户明确批准的路径内，且每次调用都重新核对，不授予发布权限。' }
}
