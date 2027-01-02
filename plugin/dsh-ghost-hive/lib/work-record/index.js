import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { parseWorkReference, readGitHubIssue, readGitHubSubIssuesPage, readGitHubBlockingIssuesPage, listGitHubRepoIssuesPage, createGitHubSubIssue, linkGitHubSubIssue, addGitHubIssueDependency, removeGitHubIssueDependency, closeGitHubIssue, IssueIntakeError } from '../github-issue.js'
import { verifyStartAuthorization } from '../batch-authorization.js'
import { workspaceDirectory } from '../workspace.js'
import { analyzeKeepIntact, analyzeChildContract, findRepoProhibition, collectRepoProhibitions, ownerSplitRequirementDigest } from '../owner/split.js'
import { isSummaryIntake, parseSplitMarker } from '../owner/convert.js'
import { allSpaceRepos, repositoryKey } from '../multi-repo.js'
import { hasCoordinationStart } from '../start/source.js'

import { spaceLifecycleOf } from '../store.js'
import { allExecutorParties } from '../review.js'
import { prepareWorkRecord, normalizeRoleToken, normalizeBody, parseWorkMarker, WorkRecordError, ROLE_LABELS, KIND_LABELS } from './format.js'
import { ROLE_ORDER, NODE_LABELS, ACTION_LABELS, normalizeReceiptAction, defaultNodeFor, originLabel } from './roles.js'
import { sanitizeRecordText, sanitizeReadbackBody } from './sanitize.js'
import { readGitHubForRecord, readIssueWithViewer, readIssueSnapshot, postIssueComment, targetCommentUrl, WorkRecordGitHubError } from './github.js'
import { reuseSummaryLine } from '../verification-reuse.js'
import { readIssuePlan, syncIssuePlan, prepareIssuePlan, preparePlanWorkRecord, locatePlanComment, parseIssuePlan, mergeIssuePlans, planSyncWorkKey, hasReliablePlanBaseline, IssuePlanError } from './plan.js'
import { evaluateStageReadiness } from './delivery-readiness.js'
import { formatCommentWriteBlock, planDivisionFingerprint, planDivisionChanged } from '../coordination/issue-discussion.js'

const locks = new Map()
function withIssueLock(key, fn) {
  const previous = locks.get(key) ?? Promise.resolve()
  const run = previous.then(fn, fn)
  const settled = run.then(() => undefined, () => undefined)
  locks.set(key, settled)
  settled.finally(() => { if (locks.get(key) === settled) locks.delete(key) })
  return run
}

function requireSession(agent) {
  const header = agent?.session?.header ?? {}
  if (!agent?.session?.id || header.origin === 'subagent' || header.parentSession) {
    throw new WorkRecordError('WORK_RECORD_SESSION_REQUIRED', '工作记录只能由当前主会话或当前执行会话提交/读回，子代理或侧会话不能代写。')
  }
  return agent.session.id
}

function managedContext({ listSpaces, intakeStore, executionStore }, ref) {
  let spaces = []
  try { spaces = typeof listSpaces === 'function' ? listSpaces() : [] } catch { spaces = [] }
  const intake = intakeStore?.getTakeover?.(ref)
  const space = Array.isArray(spaces) ? spaces.find(item => item?.id === intake?.spaceId) : null
  if (!intake || !space) throw new WorkRecordError('ISSUE_NOT_MANAGED', `工单 ${ref.owner}/${ref.repo}#${ref.number} 尚未由任何 Hive 空间接管，不能追加工作评论。`)
  return { intake, space, execution: executionStore?.getByIssue?.(ref.repoKey, ref.number) ?? null }
}

function canonicalPath(value) {
  try { return fs.realpathSync(value) } catch { return path.resolve(String(value)) }
}

function boundRepoFor(space, ref) {
  return allSpaceRepos(space).find(repo => repo?.remote
    && repo.remote.host?.toLowerCase() === ref.host.toLowerCase()
    && repo.remote.owner?.toLowerCase() === ref.owner.toLowerCase()
    && repo.remote.repo?.toLowerCase() === ref.repo.toLowerCase()) ?? null
}

function isCurrentExecutor(execution, intake, sessionId) {
  if (!execution || execution.sessionId !== sessionId || execution.spaceId !== intake.spaceId) return false
  if (execution.repoKey !== intake.repoKey || execution.number !== intake.number || execution.issueKey !== `${intake.repoKey}#${intake.number}`) return false
  return true
}

function isNoWorktreeExecution(execution) {
  return execution?.worktreeMode === 'no-worktree' && !execution.worktreePath
}

function executionRoutePath(execution, repo) {
  return isNoWorktreeExecution(execution) ? repo?.workspacePath : execution?.worktreePath
}

function issueReviews(options, ref, spaceId) {
  try {
    const list = typeof options.reviewStore?.list === 'function' ? options.reviewStore.list() : []
    return Array.isArray(list) ? list.filter(item => item && item.spaceId === spaceId && item.repoKey === ref.repoKey && item.number === ref.number) : []
  } catch { return [] }
}

function issueAdjudications(options, ref, spaceId) {
  try {
    const list = typeof options.adjudicateStore?.list === 'function' ? options.adjudicateStore.list() : []
    return Array.isArray(list) ? list.filter(item => item && item.spaceId === spaceId && item.repoKey === ref.repoKey && item.number === ref.number) : []
  } catch { return [] }
}

// Role identity comes only from host bindings, never from a comment, marker or model-claimed role.
function boundRoleBindings(options, ref, context, sessionId, reviews = issueReviews(options, ref, context.space.id)) {
  const { intake, space, execution, repo } = context
  const bindings = []
  const managerSessionId = space.managerSessionId || intake.mainSessionId || null
  if (managerSessionId === sessionId) {
    bindings.push({ role: 'manager', source: { role: 'manager', sessionId, binding: { type: 'manager', spaceId: space.id } } })
  }
  if (isCurrentExecutor(execution, intake, sessionId)) {
    bindings.push({ role: 'execution', source: { role: 'execution', sessionId, binding: { type: 'execution', spaceId: space.id, executionId: execution.id } } })
  }
  const ownerKey = context.mergeRepoKey ?? ref.repoKey
  const ownerRepo = ownerKey === ref.repoKey ? repo : allSpaceRepos(space).find(item => repositoryKey(item) === ownerKey)
  if (ownerRepo?.owner?.sessionId === sessionId) {
    bindings.push({ role: 'owner', source: { role: 'owner', sessionId, binding: { type: 'owner', spaceId: space.id, repoKey: ownerKey, ownerId: ownerRepo.owner.id ?? null } } })
  }
  // Preserve every submitted round and concluded adjudication (newest first) so
  // historical rounds remain recoverable and verifiable after newer rounds land.
  for (const review of [...reviews].reverse()) {
    const rounds = Array.isArray(review.rounds) ? review.rounds : []
    for (const own of [...rounds].reverse()) {
      if (own && own.reviewerSessionId === sessionId) {
        bindings.push({ role: 'reviewer', source: { role: 'reviewer', sessionId, binding: { type: 'review', reviewId: review.id, round: own.round ?? null, candidateCommit: own.candidateCommit ?? null, verdict: own.verdict ?? null } } })
      }
    }
  }
  for (const adjudication of [...issueAdjudications(options, ref, space.id)].reverse()) {
    if (adjudication.adjudicator?.sessionId === sessionId && adjudication.status !== 'in-progress' && adjudication.conclusion) {
      bindings.push({ role: 'arbiter', source: { role: 'arbiter', sessionId, binding: { type: 'arbitration', adjudicationId: adjudication.id, reviewId: adjudication.reviewId ?? null, conclusion: adjudication.conclusion } } })
    }
  }
  return bindings
}

// Read-only recovery path for a formally transferred, currently active independent
// reviewer who has not submitted their own round yet but needs prior Issue comments
// (including rejection rationale/evidence). Requires a confirmed matching execution
// and reuses allExecutorParties; never grants write access or creates a stored role.
function takeoverReviewerReadBinding(review, execution, sessionId) {
  if (!review || !execution || !review.executionId || !execution.id || review.executionId !== execution.id) return null
  if (execution.spaceId !== review.spaceId || execution.repoKey !== review.repoKey || execution.number !== review.number) return null
  if (review.status !== 'in-review' || review.reviewer?.sessionId !== sessionId) return null
  const transfers = Array.isArray(review.reviewerTransfers) ? review.reviewerTransfers : []
  const lastTransfer = transfers.at(-1)
  if (!lastTransfer || lastTransfer.toSessionId !== sessionId) return null
  if (typeof lastTransfer.fromSessionId !== 'string' || lastTransfer.fromSessionId === '' || lastTransfer.fromSessionId === sessionId) return null
  const rounds = Array.isArray(review.rounds) ? review.rounds : []
  const hasPriorRound = rounds.some(item => item && Number.isSafeInteger(item.round) && item.round >= 1 && typeof item.reviewerSessionId === 'string' && item.reviewerSessionId !== '' && item.reviewerSessionId !== sessionId)
  if (!hasPriorRound) return null
  if (transfers.some(item => item?.fromSessionId === sessionId)) return null
  if (rounds.some(item => item?.reviewerSessionId === sessionId)) return null
  if (allExecutorParties(review, execution).some(party => party.sessionId === sessionId)) return null
  return {
    role: 'reviewer',
    source: {
      role: 'reviewer',
      sessionId,
      binding: {
        type: 'review-takeover-read',
        reviewId: review.id,
        round: review.currentCandidate?.round ?? null,
        fromSessionId: lastTransfer.fromSessionId,
      },
    },
  }
}

function selectRoleBinding(bindings, requestedRole, options, ref) {
  if (requestedRole === 'supervisor' || requestedRole === 'diagnostician') {
    throw new WorkRecordError('WORK_RECORD_ROLE_ATTESTATION_REQUIRED', '监督者与诊断者只能由宿主对已核实的重要异常生成留档，模型不能自行声明该角色。')
  }
  if (requestedRole && !bindings.some(item => item.role === requestedRole)) {
    throw new WorkRecordError('WORK_RECORD_ROLE_MISMATCH', `会话身份与所填角色「${ROLE_LABELS[requestedRole] ?? requestedRole}」不一致，不能按该角色留档。`)
  }
  const ordered = [...bindings].sort((a, b) => ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role))
  const wantedReviewId = options.reviewId !== undefined && options.reviewId !== null && String(options.reviewId).trim() !== '' ? String(options.reviewId).trim() : null
  const wantedRound = options.round !== undefined && options.round !== null ? options.round : null
  if (wantedRound !== null && (!Number.isSafeInteger(wantedRound) || wantedRound <= 0)) {
    throw new WorkRecordError('INVALID_WORK_RECORD', 'round 必须是正整数。')
  }
  const wantedAdjId = options.adjudicationId !== undefined && options.adjudicationId !== null && String(options.adjudicationId).trim() !== '' ? String(options.adjudicationId).trim() : null
  const roleMatches = requestedRole ? ordered.filter(item => item.role === requestedRole) : ordered
  let selected = roleMatches[0]
  if (wantedReviewId || wantedRound !== null) {
    selected = roleMatches.find(item => item.source.binding.type === 'review'
      && (!wantedReviewId || item.source.binding.reviewId === wantedReviewId)
      && (wantedRound === null || item.source.binding.round === wantedRound))
      ?? roleMatches[0]
  } else if (wantedAdjId) {
    selected = roleMatches.find(item => item.source.binding.type === 'arbitration' && item.source.binding.adjudicationId === wantedAdjId)
      ?? roleMatches[0]
  }
  if (!selected) throw new WorkRecordError('WORK_RECORD_ACCESS_DENIED', `会话 ${options.sessionId ?? ''} 未绑定为 ${ref.owner}/${ref.repo}#${ref.number} 的当前主管、负责人、执行者、审查者或仲裁者，不能留档或读回本单工作记录。`)
  if (wantedReviewId) {
    if (selected.source.binding.type !== 'review' || selected.source.binding.reviewId !== wantedReviewId) {
      throw new WorkRecordError('WORK_RECORD_ROLE_MISMATCH', '填写的 reviewId 不是该审查者在本单实际提交过轮次的审查登记。')
    }
  }
  if (wantedRound !== null) {
    if (selected.source.binding.type !== 'review' || selected.source.binding.round !== wantedRound) {
      throw new WorkRecordError('WORK_RECORD_ROLE_MISMATCH', '填写的 round 不是该审查者在本单实际提交过的审查轮次。')
    }
  }
  if (wantedAdjId) {
    if (selected.source.binding.type !== 'arbitration' || selected.source.binding.adjudicationId !== wantedAdjId) {
      throw new WorkRecordError('WORK_RECORD_ROLE_MISMATCH', '填写的 adjudicationId 不是该仲裁者在本单实际形成的裁定登记。')
    }
  }
  return selected
}

function routeFor(options, ref, repo, selected, context, headerCwd) {
  const { execution } = context
  const account = repo.account
  if (!account || account.status !== 'verified' || typeof account.login !== 'string' || !account.login.trim()
    || (account.host && account.host.toLowerCase() !== ref.host.toLowerCase())) {
    throw new WorkRecordError('WORK_RECORD_ACCOUNT_MISMATCH', '仓库绑定账号未核实或与当前 GitHub 主机不符，拒绝写回。')
  }
  let routeRepoPath
  if (selected.role === 'execution') {
    const isNoWorktree = isNoWorktreeExecution(execution)
    const expectedPath = executionRoutePath(execution, repo)
    // The immutable session header can still point at the previous ticket after reuse.
    let cwd = headerCwd
    if (options.workingDirectory?.get) cwd = options.workingDirectory.get(options.agent.session)
    else if (!isNoWorktree && (execution.lastReuse || options.executionStore?.list?.().some(row => row.sessionId === execution.sessionId && row.issueKey !== ref.key))) cwd = null
    if (typeof expectedPath !== 'string' || !expectedPath || typeof cwd !== 'string' || !cwd.trim() || canonicalPath(cwd) !== canonicalPath(expectedPath)) {
      throw new WorkRecordError('WORK_RECORD_ROUTE_MISMATCH', isNoWorktree ? '无工作树执行会话工作目录与绑定仓库工作区不一致，拒绝写回。' : '执行会话工作目录与登记的执行工作树不一致，拒绝写回。')
    }
    routeRepoPath = expectedPath
  } else if (selected.role === 'manager') {
    // In multi-repo mode the space manager works from the coordination repo; in a
    // single-repo space the primary binding is that repo. GitHub credentials still
    // route through the target issue's bound repo below.
    const primary = context.space.multiRepoMode ? context.space.coordinationRepo : context.space.repo
    const workspace = options.workspaceRegistry?.get?.(primary?.workspaceId)
    const directory = workspaceDirectory(options.workspaceRegistry, workspace)
    if (!primary || !directory || typeof primary.workspacePath !== 'string' || !primary.workspacePath || canonicalPath(directory) !== canonicalPath(primary.workspacePath)) {
      throw new WorkRecordError('WORK_RECORD_ROUTE_MISMATCH', '主管会话来源无法对应空间主仓（或协调仓）的真实工作区，拒绝写回。')
    }
    if (!Array.isArray(workspace.sessionIds) || !workspace.sessionIds.includes(selected.source.sessionId)) {
      throw new WorkRecordError('WORK_RECORD_ROUTE_MISMATCH', '主管会话不属于空间主仓（或协调仓）工作区的原生会话，拒绝写回。')
    }
    if (typeof headerCwd !== 'string' || canonicalPath(headerCwd) !== canonicalPath(primary.workspacePath)) {
      throw new WorkRecordError('WORK_RECORD_ROUTE_MISMATCH', '主管会话工作目录与空间主仓（或协调仓）工作区不一致，拒绝写回。')
    }
    routeRepoPath = repo.workspacePath
  } else if (selected.role === 'owner') {
    // Authenticate the owner in the delivered repository. The comment itself belongs to the issue's repository.
    const ownerRepo = allSpaceRepos(context.space).find(item => repositoryKey(item) === selected.source.binding.repoKey)
    if (!ownerRepo || ownerRepo.owner?.sessionId !== selected.source.sessionId) throw new WorkRecordError('WORK_RECORD_ROUTE_MISMATCH', '交付仓负责人已变化，不能代写回执。')
    const workspace = options.workspaceRegistry?.get?.(ownerRepo.workspaceId)
    const directory = workspaceDirectory(options.workspaceRegistry, workspace)
    if (!directory || !ownerRepo.workspacePath || canonicalPath(directory) !== canonicalPath(ownerRepo.workspacePath)) {
      throw new WorkRecordError('WORK_RECORD_ROUTE_MISMATCH', '负责人会话来源无法对应目标仓库绑定的真实工作区，拒绝写回。')
    }
    if (!Array.isArray(workspace.sessionIds) || !workspace.sessionIds.includes(selected.source.sessionId)) {
      throw new WorkRecordError('WORK_RECORD_ROUTE_MISMATCH', '负责人会话不属于目标仓库绑定工作区的原生会话，拒绝写回。')
    }
    if (typeof headerCwd !== 'string' || canonicalPath(headerCwd) !== canonicalPath(ownerRepo.workspacePath)) {
      throw new WorkRecordError('WORK_RECORD_ROUTE_MISMATCH', '负责人会话工作目录与目标仓库绑定工作区不一致，拒绝写回。')
    }
    routeRepoPath = repo.workspacePath
  } else {
    // Reviewer and arbiter identities are bound by host review/adjudication records;
    // their independent workspace is not the implementation tree.
    routeRepoPath = repo.workspacePath
  }
  return { repoPath: routeRepoPath, expectedLogin: account.login }
}

function canRecordStartedWork(context, ref, role, mergeReceipt) {
  if (context.intake.startIntent?.requested === true) return true
  if (role !== 'manager' && !(role === 'owner' && mergeReceipt)) return false
  return hasCoordinationStart(context, ref)
}

function authorize(options, ref, sessionId, { forWrite, requestedRole = null, trustedActor = null, actionReceipt = false }) {
  const context = managedContext(options, ref)
  const { intake, space, execution } = context
  const repo = boundRepoFor(space, ref)
  if (!repo) throw new WorkRecordError('WORK_RECORD_ROUTE_MISMATCH', '空间绑定中没有与目标工单匹配的 GitHub 仓库，不能写回。')
  context.repo = repo
  const headerCwd = options.agent?.session?.header?.cwd
  if (actionReceipt && options.hostActionReceipt?.action === 'merge') context.mergeRepoKey = options.mergeRepoKey
  let selected
  if (trustedActor) {
    if (!['supervisor', 'diagnostician'].includes(trustedActor.role) || !trustedActor.source || trustedActor.source.role !== trustedActor.role) {
      throw new WorkRecordError('WORK_RECORD_ROLE_ATTESTATION_REQUIRED', '仅监督与诊断的主机核实异常可由可信宿主代入留档。')
    }
    if (requestedRole && requestedRole !== trustedActor.role) throw new WorkRecordError('WORK_RECORD_ROLE_MISMATCH', '宿主核实的异常角色与填写角色不一致。')
    selected = { role: trustedActor.role, source: trustedActor.source }
  } else {
    const reviews = issueReviews(options, ref, space.id)
    const bindings = boundRoleBindings(options, ref, context, sessionId, reviews)
    if (!forWrite && bindings.length === 0 && (!requestedRole || requestedRole === 'reviewer')) {
      const review = reviews.at(-1)
      const takeoverBinding = takeoverReviewerReadBinding(review, execution, sessionId)
      if (takeoverBinding) {
        selected = takeoverBinding
      } else if (review?.status === 'in-review' && review.reviewer?.sessionId === sessionId) {
        throw new WorkRecordError('WORK_RECORD_ACCESS_DENIED', '当前会话已受指派，但尚无本单已提交的审查轮次。请用 hive_read_review 核对候选和依据，完成独立审查并通过 hive_submit_review_round 提交结论后，再用 hive_read_work_records 读回本单记录。')
      }
    }
    if (!selected) selected = selectRoleBinding(bindings, requestedRole, { ...options, sessionId }, ref)
  }
  const route = trustedActor
    ? (() => {
        const account = repo.account
        if (!account || account.status !== 'verified' || typeof account.login !== 'string' || !account.login.trim() || (account.host && account.host.toLowerCase() !== ref.host.toLowerCase())) {
          throw new WorkRecordError('WORK_RECORD_ACCOUNT_MISMATCH', '仓库绑定账号未核实或与当前 GitHub 主机不符，拒绝写回。')
        }
        return { repoPath: repo.workspacePath, expectedLogin: account.login }
      })()
    : routeFor(options, ref, repo, selected, context, headerCwd)

  if (forWrite) {
    assertHostScopeAndTakeover(options, intake, ref, space)
    if (execution?.authorizationStop?.active) throw new WorkRecordError('WORK_RECORD_AUTHORIZATION_REVOKED', '开工授权已收紧，禁止写回工作评论。')
    const state = spaceLifecycleOf(space)
    if (state === 'paused') throw new WorkRecordError('SPACE_PAUSED', `空间「${space.name}」已暂停，不追加工作评论。`)
    if (state === 'archived') throw new WorkRecordError('SPACE_ARCHIVED', `空间「${space.name}」已归档，不追加工作评论。`)
    if (!canRecordStartedWork(context, ref, selected.role, actionReceipt && options.hostActionReceipt?.action === 'merge')) throw new WorkRecordError('WORK_RECORD_NOT_STARTED', '工单仅接管、未获明确开工授权，不写回工作评论。')
    if (intake.hold?.active === true || typeof intake.queue?.hold === 'string' || intake.startIntent?.revoked === true) {
      throw new WorkRecordError('WORK_RECORD_AUTHORIZATION_REVOKED', '工单授权已被撤销、暂缓或 hold，禁止写回工作评论。')
    }
    if (execution) {
      if (execution.manualGate?.active === true) throw new WorkRecordError('WORK_RECORD_MANUALLY_STOPPED', '工单处于人工停止或人工提问门闩，禁止写回工作评论。')
      const activeStatuses = new Set(['active', 'waiting-input', 'waiting-verification'])
      const seat = Array.isArray(execution.seats) ? execution.seats.at(-1) : null
      // Only the current executor depends on a live held seat. Reviewers, arbiters,
      // managers and owners record decisions after the execution settles and its
      // seat is released; they still pass lifecycle, start/hold and manual-gate checks.
      if (!trustedActor && !actionReceipt && selected.role === 'execution' && (!activeStatuses.has(execution.status) || !seat || seat.status !== 'held')) {
        throw new WorkRecordError('WORK_RECORD_EXECUTION_INACTIVE', '执行尚未进入活动阶段、已终止或席位已释放，禁止写回工作评论。')
      }
    }
  }
  return { ...context, role: selected.role, source: selected.source, route }
}

function assertHostScopeAndTakeover(options, intake, ref, space) {
  if (intake.spaceId !== space.id || intake.repoKey !== ref.repoKey || intake.number !== ref.number) {
    throw new WorkRecordError('WORK_RECORD_TAKEOVER_INVALID', '当前接管记录与目标工单或空间归属不一致，不自动补写工作评论。')
  }
  if (intake.takeover && intake.takeover.state !== 'taken-over') {
    throw new WorkRecordError('WORK_RECORD_TAKEOVER_INVALID', '当前接管记录已失效，不自动补写工作评论。')
  }
  if (intake.scope && intake.scope.state !== 'active') {
    throw new WorkRecordError('WORK_RECORD_SCOPE_CANCELLED', '当前工单范围已取消或停用，不自动补写工作评论。')
  }
  if (typeof intake.parentKey !== 'string' || !intake.parentKey || intake.parentKey === ref.key) return
  let root
  try { root = options.intakeStore?.getTakeover?.(parseWorkReference(intake.parentKey)) }
  catch { root = null }
  if (!root) throw new WorkRecordError('WORK_RECORD_TAKEOVER_INVALID', '当前工单所属根迭代记录缺失或无效，不自动补写工作评论。')
  if (root.scope && root.scope.state !== 'active') {
    throw new WorkRecordError('WORK_RECORD_SCOPE_CANCELLED', '所属根迭代范围已取消或停用，不自动补写工作评论。')
  }
  if (!Array.isArray(root.plan?.items)) return
  const item = root.plan.items.find(entry => entry?.key === ref.key)
  if (!item) throw new WorkRecordError('WORK_RECORD_SCOPE_EXCLUDED', '当前工单不在所属根迭代执行计划中，不自动补写工作评论。')
  if (item.cancelled === true) throw new WorkRecordError('WORK_RECORD_SCOPE_CANCELLED', '当前工单在所属根迭代计划中已取消，不自动补写工作评论。')
  if (item.included === false) throw new WorkRecordError('WORK_RECORD_SCOPE_EXCLUDED', '当前工单已被所属根迭代计划明确排除，不自动补写工作评论。')
}

const PRE_ACTIVE_EXECUTION_STATUSES = new Set(['preparing', 'prepared', 'dispatched'])

// Host-driven recovery has no model/session turn to impersonate. Direct active
// work uses its held seat; durable continuation after normal settle verifies the
// record's original authority/provenance against the current management facts,
// route and account before writing anything.
function authorizeHost(options, ref, { forWrite, record = null } = {}) {
  const context = managedContext(options, ref)
  const { intake, space, execution } = context
  if (options.lifecycleGate && typeof options.lifecycleGate.canAct === 'function' && !options.lifecycleGate.canAct()) {
    throw new WorkRecordError('HOST_LIFECYCLE_INACTIVE', 'Host 生命周期门未开启，不自动补写工作评论。')
  }
  const repo = boundRepoFor(space, ref)
  if (!repo) throw new WorkRecordError('WORK_RECORD_ROUTE_MISMATCH', '空间绑定中没有与目标工单匹配的 GitHub 仓库，不能自动恢复。')
  const account = repo.account
  if (!account || account.status !== 'verified' || typeof account.login !== 'string' || !account.login.trim()
    || (account.host && account.host.toLowerCase() !== ref.host.toLowerCase())) {
    throw new WorkRecordError('WORK_RECORD_ACCOUNT_MISMATCH', '仓库绑定账号未核实或与当前 GitHub 主机不符，不能自动恢复。')
  }
  const managerSessionId = space.managerSessionId || intake.mainSessionId || null
  const activeStatuses = new Set(['active', 'waiting-input', 'waiting-verification'])
  const heldSeat = execution && Array.isArray(execution.seats) ? execution.seats.at(-1) : null
  const activeHeld = Boolean(execution && activeStatuses.has(execution.status) && heldSeat?.status === 'held')
  const normallySettled = Boolean(execution && execution.status === 'settled' && heldSeat?.status === 'released')
  let basis = null
  if (forWrite) {
    const state = spaceLifecycleOf(space)
    if (state === 'paused') throw new WorkRecordError('SPACE_PAUSED', '空间已暂停，不自动写回工作评论。')
    if (state === 'archived') throw new WorkRecordError('SPACE_ARCHIVED', '空间已归档，不自动写回工作评论。')
    if (!canRecordStartedWork(context, ref, record?.origin?.kind, record?.source?.hostAction?.success === true && record.action === 'merge')) throw new WorkRecordError('WORK_RECORD_NOT_STARTED', '工单仅接管、未获明确开工授权，不自动写回工作评论。')
    if (intake.hold?.active === true || typeof intake.queue?.hold === 'string' || intake.startIntent?.revoked === true) {
      throw new WorkRecordError('WORK_RECORD_AUTHORIZATION_REVOKED', '工单授权已被撤销、暂缓或 hold，不自动写回工作评论。')
    }
    if (execution?.manualGate?.active === true) throw new WorkRecordError('WORK_RECORD_MANUALLY_STOPPED', '工单处于人工停止或人工提问门闩，不自动写回工作评论。')
    if (execution?.authorizationStop?.active) throw new WorkRecordError('WORK_RECORD_AUTHORIZATION_REVOKED', '开工授权已收紧，禁止自动补写。')
    assertHostScopeAndTakeover(options, intake, ref, space)
    if (record?.origin) {
      const origin = record.origin
      const fail = message => { throw new WorkRecordError('WORK_RECORD_CONTINUATION_UNAUTHORIZED', message) }
      if (!origin || typeof origin !== 'object' || Array.isArray(origin) || !['executor', 'manager', 'owner', 'reviewer', 'arbiter'].includes(origin.kind)) fail('原工作记录缺少可核实的授权来源，不能自动续传。')
      if (origin.sessionId !== record.createdBy || origin.spaceId !== intake.spaceId || record.spaceId !== intake.spaceId
        || origin.issueKey !== ref.key || origin.repoKey !== ref.repoKey || record.ref?.key !== ref.key) fail('原工作记录的空间、工单或创建来源与持久登记不一致，不能自动续传。')
      if (origin.kind === 'executor') {
        if (!execution || execution.spaceId !== intake.spaceId || execution.repoKey !== intake.repoKey || execution.issueKey !== ref.key || execution.number !== ref.number) fail('原执行记录对应的当前执行登记缺失或归属已变化，不能自动续传。')
        if (execution.sessionId !== origin.sessionId || execution.sessionId !== record.createdBy
          || (execution.originalSessionId ?? null) !== (origin.originalSessionId ?? null)
          || (execution.id ?? null) !== (origin.executionId ?? null)) fail('原工作记录已发生转交或当前执行者已变化，旧执行者与自动路径都不能续写。')
        if (activeHeld && !isCurrentExecutor(execution, intake, record.createdBy)) fail('原记录创建者不是当前具席执行者，不能自动续传。')
        const expectedPath = executionRoutePath(execution, repo)
        if (typeof expectedPath !== 'string' || !expectedPath || !fs.existsSync(expectedPath)) throw new WorkRecordError('WORK_RECORD_ROUTE_MISMATCH', '宿主自动恢复找不到登记的执行工作树或绑定仓库工作区，未写入。')
        if (typeof origin.worktreePath !== 'string' || canonicalPath(origin.worktreePath) !== canonicalPath(expectedPath)) throw new WorkRecordError('WORK_RECORD_ROUTE_MISMATCH', '原工作记录的执行路由与当前登记不一致，未写入。')
        basis = 'executor'
      } else {
        if (!record.createdBy || record.role !== origin.kind || record.source?.sessionId !== record.createdBy) fail('角色记录缺少原始绑定。')
        const mergeRepoKey = record.source?.hostAction?.success && record.action === 'merge' ? record.source.binding?.repoKey : null
        const bindings = boundRoleBindings(options, ref, { ...context, repo, mergeRepoKey }, record.createdBy)
        const matching = bindings.find(item => item.role === origin.kind && JSON.stringify(item.source.binding) === JSON.stringify(record.source.binding))
        if (!matching) fail('原始角色、审查轮次或仲裁依据已变化，不自动补写。')
        basis = matching
      }
    } else if (activeHeld) {
      if (record && isCurrentExecutor(execution, intake, record.createdBy)) basis = 'executor'
      else if (record && managerSessionId && record.createdBy === managerSessionId) basis = 'manager'
      else if (record) throw new WorkRecordError('WORK_RECORD_CONTINUATION_UNAUTHORIZED', '原工作记录缺少可核实的授权来源，不能自动续传。')
      else basis = 'executor'
    } else if (record) {
      throw new WorkRecordError('WORK_RECORD_CONTINUATION_UNAUTHORIZED', '原工作记录缺少停稳后的持久授权来源，不能自动续传。')
    } else {
      throw new WorkRecordError('WORK_RECORD_EXECUTION_INACTIVE', '执行尚未进入活动阶段、已终止或席位已释放，不自动写回工作评论。')
    }
    if (execution && !activeHeld && !normallySettled) {
      if (PRE_ACTIVE_EXECUTION_STATUSES.has(execution.status)) {
        throw new WorkRecordError('WORK_RECORD_EXECUTION_NOT_ACTIVE', '执行尚未进入具席活动阶段，暂不自动补写工作评论。')
      }
      throw new WorkRecordError('WORK_RECORD_EXECUTION_NOT_SETTLED', '执行终态不是正常停稳（settled 且席位正常释放），不自动补写工作评论。')
    }
  } else {
    basis = record?.origin?.kind ?? (execution ? 'executor' : 'manager')
  }
  let routeRepoPath
  if (basis === 'executor') {
    if (!execution) throw new WorkRecordError('WORK_RECORD_ROUTE_MISMATCH', '宿主自动恢复缺少原执行路由，未写入。')
    const expectedPath = executionRoutePath(execution, repo)
    if (typeof expectedPath !== 'string' || !expectedPath || !fs.existsSync(expectedPath)) {
      throw new WorkRecordError('WORK_RECORD_ROUTE_MISMATCH', '宿主自动恢复找不到登记的执行工作树或绑定仓库工作区，未写入。')
    }
    routeRepoPath = expectedPath
  } else if (basis && typeof basis === 'object') {
    const route = routeFor(options, ref, repo, basis, context, record.origin.workspacePath)
    return { ...context, route }
  } else {
    throw new WorkRecordError('WORK_RECORD_CONTINUATION_UNAUTHORIZED', '无法核实原工作记录的授权来源，未写入。')
  }
  return { ...context, route: { repoPath: routeRepoPath, expectedLogin: account.login } }
}

function authorizeActor(options, ref, actor, { forWrite }) {
  if (actor?.system === true) return authorizeHost(options, ref, { forWrite, record: actor.record ?? null })
  return authorize(options, ref, actor?.sessionId, { forWrite, requestedRole: actor?.requestedRole, trustedActor: actor?.trustedActor, actionReceipt: actor?.actionReceipt })
}

const POLICY_ACTIONS = new Set(['work-comment', 'append-work-comment', 'comment', 'work-record', '*'])
const POLICY_SCOPES = new Set(['issue', 'repo', 'global'])

function normalizeIssueTarget(raw) {
  const match = /^(?:https:\/\/github\.com\/)?(?:github\.com\/)?([^/\s#]+)\/([^/\s#]+)#(\d+)$/i.exec(String(raw ?? '').trim())
  if (!match) return null
  const number = Number(match[3])
  if (!Number.isSafeInteger(number) || number <= 0) return null
  return `${match[1].toLowerCase()}/${match[2].toLowerCase()}#${number}`
}

function normalizeRepoTarget(raw) {
  const match = /^(?:https:\/\/github\.com\/)?(?:github\.com\/)?([^/\s#]+)\/([^/\s#]+)$/i.exec(String(raw ?? '').trim().replace(/\/$/, ''))
  if (!match) return null
  return `${match[1].toLowerCase()}/${match[2].toLowerCase()}`
}

// #184 requires explicit prohibition to win over default task permission. No existing
// permission-policy store in this tree carries comment prohibitions, so the host may pass
// the minimal trusted `workRecordPolicy` config below. It is never sourced from model args.
function normalizePolicy(policy) {
  if (policy === undefined || policy === null) return []
  if (typeof policy !== 'object' || Array.isArray(policy)) throw new WorkRecordError('INVALID_WORK_RECORD_POLICY', 'workRecordPolicy 必须是受信任配置对象。')
  // Fail closed on typos/unknown switches in trusted config rather than silently allowing writes.
  if (Object.keys(policy).some(key => key !== 'prohibitions') || !Array.isArray(policy.prohibitions)) throw new WorkRecordError('INVALID_WORK_RECORD_POLICY', 'workRecordPolicy 只接受 prohibitions 数组。')
  return policy.prohibitions.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new WorkRecordError('INVALID_WORK_RECORD_POLICY', `禁止项 ${index + 1} 必须是对象。`)
    if (Object.keys(entry).some(key => !['scope', 'target', 'action', 'reason'].includes(key))) throw new WorkRecordError('INVALID_WORK_RECORD_POLICY', `禁止项 ${index + 1} 含未知字段。`)
    if (!POLICY_SCOPES.has(entry.scope)) throw new WorkRecordError('INVALID_WORK_RECORD_POLICY', `禁止项 ${index + 1} 的 scope 无效。`)
    if (!POLICY_ACTIONS.has(entry.action)) throw new WorkRecordError('INVALID_WORK_RECORD_POLICY', `禁止项 ${index + 1} 的 action 无效。`)
    let target = null
    if (entry.scope === 'issue') { target = normalizeIssueTarget(entry.target); if (!target) throw new WorkRecordError('INVALID_WORK_RECORD_POLICY', `禁止项 ${index + 1} 缺少有效的本单目标。`) }
    else if (entry.scope === 'repo') { target = normalizeRepoTarget(entry.target); if (!target) throw new WorkRecordError('INVALID_WORK_RECORD_POLICY', `禁止项 ${index + 1} 缺少有效的仓库目标。`) }
    else if (entry.target !== undefined && entry.target !== null && entry.target !== '' && entry.target !== '*') throw new WorkRecordError('INVALID_WORK_RECORD_POLICY', `禁止项 ${index + 1} 的全局目标无效。`)
    let reason = ''
    if (entry.reason !== undefined && entry.reason !== null) {
      if (typeof entry.reason !== 'string') throw new WorkRecordError('INVALID_WORK_RECORD_POLICY', `禁止项 ${index + 1} 的 reason 必须是文本。`)
      reason = sanitizeRecordText(entry.reason).text.slice(0, 500)
    }
    return { scope: entry.scope, target, action: entry.action, reason }
  })
}

function matchProhibition(policy, ref) {
  const issue = `${ref.owner}/${ref.repo}#${ref.number}`.toLowerCase()
  const repo = `${ref.owner}/${ref.repo}`.toLowerCase()
  return policy.find(entry => entry.scope === 'global'
    || (entry.scope === 'repo' && entry.target === repo)
    || (entry.scope === 'issue' && entry.target === issue)) ?? null
}

/** Check trusted workRecordPolicy prohibitions for a target issue reference; fails closed on invalid policy. */
export function checkWorkRecordProhibition(policy, ref) {
  return matchProhibition(normalizePolicy(policy), ref)
}

function gapOf(code, message, extra = {}) { return { code, message, ...extra } }

function resultFor(status, { verified, reused, wrote, record, gap, redacted }) {
  return {
    status, verified: verified === true, reused: reused === true, wrote: wrote === true, redacted: redacted === true,
    workKey: record.workKey, role: record.role, node: record.node ?? defaultNodeFor(record.role, record.kind), action: record.action ?? null,
    record, gap: gap ?? null, effects: { grantsPermission: false, redispatches: false },
  }
}

function recordOrigin(auth, ref, sessionId) {
  const { intake, execution, route } = auth
  if (auth.role === 'execution' && execution && isCurrentExecutor(execution, intake, sessionId)) {
    return {
      kind: 'executor', sessionId, spaceId: intake.spaceId, issueKey: ref.key, repoKey: ref.repoKey,
      executionId: execution.id ?? null, originalSessionId: execution.originalSessionId ?? null,
      worktreePath: route.repoPath,
    }
  }
  const ownerRepoKey = auth.source?.binding?.repoKey ?? ref.repoKey
  const owner = auth.role === 'owner' && auth.space ? allSpaceRepos(auth.space).find(item => repositoryKey(item) === ownerRepoKey) : null
  return {
    kind: auth.role, sessionId, spaceId: intake.spaceId, issueKey: ref.key, repoKey: ref.repoKey,
    workspacePath: auth.role === 'manager' && auth.space?.multiRepoMode ? auth.space.coordinationRepo?.workspacePath : owner?.workspacePath ?? route?.repoPath ?? null,
  }
}

function newRecord(ref, auth, prepared, sessionId, now) {
  return {
    workKey: prepared.workKey, issueKey: ref.key,
    ref: { host: ref.host, owner: ref.owner, repo: ref.repo, number: ref.number, repoKey: ref.repoKey, key: ref.key, url: `https://${ref.host}/${ref.owner}/${ref.repo}/issues/${ref.number}` },
    spaceId: auth.intake.spaceId, role: prepared.role, kind: prepared.kind, node: prepared.node, source: prepared.source,
    action: prepared.action, receiptId: prepared.receiptId,
    title: prepared.title, summary: prepared.summary, tradeoffs: prepared.tradeoffs, version: prepared.version,
    verification: prepared.verification, evidence: prepared.evidence, nextSteps: prepared.nextSteps, blockers: prepared.blockers,
    ...(prepared.reuse ? { reuse: prepared.reuse } : {}),
    markdown: prepared.markdown, digest: prepared.digest, contentDigest: prepared.contentDigest, redacted: prepared.redacted,
    origin: recordOrigin(auth, ref, sessionId),
    status: 'deferred', gap: null, receipt: null, candidate: null, absenceChecks: 0, baselineCommentIds: [], pendingWrite: false,
    attempts: [], createdAt: now, updatedAt: now, createdBy: sessionId, verifiedAt: null, verifiedBySession: null,
  }
}

function gapForPermission(repo, issue, ref = null) {
  let code = null
  if (!repo.permissions.pull) code = 'REPO_PERMISSION_DENIED'
  else if (repo.archived) code = 'REPO_ARCHIVED'
  else if (!repo.hasIssues) code = 'ISSUES_DISABLED'
  else if (issue.locked && !repo.permissions.push) code = 'ISSUE_LOCKED'
  if (!code) return null
  const block = formatCommentWriteBlock({ code, issueKey: ref?.key ?? null, issueUrl: ref?.url ?? null })
  return gapOf(block.code, block.reason, { blocked: true, effective: false })
}

function findReceiptComment(issue, receipt, ref) {
  if (!receipt) return null
  return issue.comments.find(comment => {
    const anchor = targetCommentUrl(comment.url, ref)
    return anchor && anchor.commentId === receipt.commentId && anchor.url === receipt.url
  }) ?? null
}

function authorMatches(comment, login) {
  return typeof comment?.author === 'string' && typeof login === 'string' && comment.author.toLowerCase() === login.toLowerCase()
}

function evaluateReceipt(record, issue, ref) {
  const comment = findReceiptComment(issue, record.receipt, ref)
  if (!comment) return { ok: false, code: 'receipt-comment-missing', comment: null }
  const exact = normalizeBody(comment.body) === normalizeBody(record.markdown)
  const author = authorMatches(comment, record.receipt.authorLogin)
  if (!exact || !author) return { ok: false, code: 'receipt-comment-altered', comment }
  return { ok: true, code: null, comment }
}

function candidateMatches(comment, record, ref, viewer) {
  const anchor = targetCommentUrl(comment.url, ref)
  if (!anchor) return null
  if ((record.baselineCommentIds ?? []).includes(anchor.commentId)) return null
  if (!authorMatches(comment, viewer)) return null
  if (normalizeBody(comment.body) !== normalizeBody(record.markdown)) return null
  const marker = parseWorkMarker(comment.body, ref.key)
  if (!marker || !marker.valid || marker.workKey !== record.workKey) return null
  return { url: anchor.url, commentId: anchor.commentId, authorLogin: comment.author, createdAt: comment.createdAt ?? null }
}

function findNewCandidate(issue, record, ref, viewer) {
  for (const comment of issue.comments) {
    const found = candidateMatches(comment, record, ref, viewer)
    if (found) return found
  }
  return null
}

// A write was sent but no trustworthy receipt was obtained. This fact must survive
// status changes (permission gaps, preflight failures, explicit holds) until receipt
// or candidate verification resolves it.
function hasUncertainWrite(record) {
  if (!record) return false
  if (record.kind === 'plan') {
    return record.pendingWrite === true || record.status === 'unverified' || record.status === 'writing'
  }
  return !record.receipt && (record.pendingWrite === true || record.status === 'unverified' || record.status === 'writing')
}

function unresolvedCandidate(record, issue, ref, viewer) {
  if (!hasUncertainWrite(record)) return null
  return record.candidate ?? findNewCandidate(issue, record, ref, viewer)
}

function touch(record, now, patch) {
  Object.assign(record, patch, { updatedAt: now })
  return record
}

function safeErrorCode(error) {
  return error instanceof WorkRecordGitHubError ? error.code : 'github-unavailable'
}

// GitHub outages stay deferred by default; only a sustained inability to reach
// GitHub becomes one user-facing pending item (never an infinite auto-retry).
const DEFAULT_UNAVAILABLE_WAIT_MS = 24 * 60 * 60 * 1000

function unavailableWaitMs(options) {
  const value = options.workRecordUnavailableAfterMs
  if (value === undefined) return DEFAULT_UNAVAILABLE_WAIT_MS
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new WorkRecordError('INVALID_WORK_RECORD', 'workRecordUnavailableAfterMs 必须是非负有限毫秒数。')
  return value
}

function deferUnavailable({ options, record, now, code, message }) {
  const at = now()
  const since = typeof record.unavailableSince === 'string' ? record.unavailableSince : at
  const elapsed = Date.parse(at) - Date.parse(since)
  if (Number.isFinite(elapsed) && elapsed >= unavailableWaitMs(options)) {
    touch(record, at, {
      status: 'needs-decision', unavailableSince: since,
      gap: gapOf('github-unavailable-long', 'GitHub 持续不可用且已超过等待上限，未写入评论；已集中转用户待决，保留已完成事实，等待人工决定后重新提交。'),
    })
    options.workStore.save(record)
    return resultFor('needs-decision', { record, gap: record.gap, redacted: record.redacted })
  }
  touch(record, at, { status: 'deferred', unavailableSince: since, gap: gapOf(code, message) })
  options.workStore.save(record)
  return resultFor('deferred', { record, gap: record.gap, redacted: record.redacted })
}

function completedFacts(record) {
  return {
    summary: record.summary,
    tradeoffs: [...(record.tradeoffs ?? [])],
    version: record.version ? structuredClone(record.version) : null,
    verification: structuredClone(record.verification ?? []),
    evidence: structuredClone(record.evidence ?? []),
  }
}

function pendingItem(record) {
  return {
    issueKey: record.issueKey,
    reference: `${record.ref.owner}/${record.ref.repo}#${record.ref.number}`,
    recordKey: record.workKey,
    status: record.status,
    gap: record.gap ? { ...record.gap } : null,
    title: record.title,
    completed: completedFacts(record),
  }
}

async function deliverRecord({ options, ref, actor, record, ghOptions, policy, now }) {
    const sessionId = actor?.sessionId ?? null
    // An already verified or receipt-backed record is only reconciled by reading, never rewritten.
    const prohibited = !record.receipt ? matchProhibition(policy, ref) : null
    if (prohibited && !hasUncertainWrite(record)) {
      const message = prohibited.reason || '该工单/仓库/全局策略明确禁止追加工作评论，未写入。'
      touch(record, now(), { status: 'prohibited', gap: gapOf('explicit-prohibition', message) })
      options.workStore.save(record)
      return resultFor('prohibited', { record, gap: record.gap, redacted: record.redacted })
    }

    let preflight
    try { preflight = await readGitHubForRecord(ghOptions) }
    catch (error) {
      if (error instanceof WorkRecordGitHubError && ['ACCOUNT_ROUTE_MISMATCH', 'REPO_IDENTITY_MISMATCH', 'AUTH_ROUTE_UNSUPPORTED'].includes(error.code)) {
        const code = error.code === 'ACCOUNT_ROUTE_MISMATCH' ? 'WORK_RECORD_ACCOUNT_MISMATCH' : 'WORK_RECORD_ROUTE_MISMATCH'
        throw new WorkRecordError(code, error.code === 'ACCOUNT_ROUTE_MISMATCH' ? 'GitHub 实际登录身份与仓库绑定账号不一致，拒绝写回。' : '仓库真实身份或凭据路由与绑定不一致，拒绝写回。')
      }
      if (record.receipt && record.status === 'verified') {
        return resultFor('verified', { verified: true, reused: true, record, gap: null, redacted: record.redacted })
      }
      if (hasUncertainWrite(record)) {
        touch(record, now(), { status: 'unverified', gap: gapOf('github-unavailable', 'GitHub 读回暂不可用，保留待核实，不重复写入。') })
        options.workStore.save(record)
        return resultFor('unverified', { record, gap: record.gap, redacted: record.redacted })
      }
      if (!record.receipt) {
        if (error instanceof WorkRecordGitHubError && error.code === 'AUTH_ROUTE_UNSUPPORTED') {
          const gap = gapOf('auth-route-unsupported', '该仓库现有 GitHub 凭据路由不受支持，未回退到进程环境账号，也未写评论；需人工修复认证路由后才能继续。')
          touch(record, now(), { status: 'needs-decision', gap })
          options.workStore.save(record)
          return resultFor('needs-decision', { record, gap, redacted: record.redacted })
        }
        return deferUnavailable({ options, record, now, code: 'github-unavailable', message: `GitHub 预检暂不可用（${safeErrorCode(error)}），已暂存待写入，不会盲写。` })
      }
      touch(record, now(), { status: 'unverified', gap: gapOf('receipt-unconfirmed', '已有评论回执但读回暂不可用，保留待核实，不重复写入。') })
      options.workStore.save(record)
      return resultFor('unverified', { record, gap: record.gap, redacted: record.redacted })
    }
    let viewer = preflight.viewer
    if (record.receipt) {
      const checked = evaluateReceipt(record, preflight.issue, ref)
      if (checked.ok) {
        touch(record, now(), { status: 'verified', gap: null, candidate: null, verifiedAt: now(), verifiedBySession: sessionId, unavailableSince: null })
        options.workStore.save(record)
        return resultFor('verified', { verified: true, reused: true, wrote: false, record, gap: null, redacted: record.redacted })
      }
      const gap = gapOf(checked.code, checked.code === 'receipt-comment-missing' ? '回执指向的评论已不在原单中；不自动重写，保留待人工核实。' : '回执指向的评论正文或作者与写入记录不一致；不自动重写，保留待人工核实。')
      touch(record, now(), { status: 'unverified', gap, candidate: checked.comment ? { url: checked.comment.url, commentId: targetCommentUrl(checked.comment.url, ref)?.commentId ?? null, authorLogin: checked.comment.author, createdAt: checked.comment.createdAt ?? null } : record.candidate })
      options.workStore.save(record)
      return resultFor('unverified', { reused: true, record, gap, redacted: record.redacted })
    }

    const permissionGap = gapForPermission(preflight.repo, preflight.issue, ref)
    if (permissionGap) {
      touch(record, now(), { status: 'needs-decision', gap: permissionGap })
      options.workStore.save(record)
      return resultFor('needs-decision', { record, gap: permissionGap, redacted: record.redacted })
    }

    if (hasUncertainWrite(record)) {
      const candidate = unresolvedCandidate(record, preflight.issue, ref, viewer)
      if (candidate) {
        const gap = gapOf('candidate-unconfirmed', '写入回执不明确，但原单出现同账号、同正文的新评论；可能是已落库或人工复制，保留待核实，绝不重复补写。')
        touch(record, now(), { status: 'unverified', candidate, gap, absenceChecks: 0, pendingWrite: true })
        options.workStore.save(record)
        return resultFor('unverified', { reused: true, record, gap: record.gap, redacted: record.redacted })
      }
      if (prohibited) {
        const message = prohibited.reason || '该工单/仓库/全局策略明确禁止追加工作评论，未写入。'
        touch(record, now(), { status: 'prohibited', gap: gapOf('explicit-prohibition', message) })
        options.workStore.save(record)
        return resultFor('prohibited', { record, gap: record.gap, redacted: record.redacted })
      }
      // A transient write failure needs a fresh absence observation before retrying. The
      // immediate post-failure read supplied the first; this preflight supplies the next.
      if ((record.absenceChecks ?? 0) < 1) {
        const gap = gapOf('write-failed-awaiting-confirmation', '尚未取得写入回执，也还没有连续两次确认评论未落库；本次仅记录缺席观察，不补写。')
        touch(record, now(), { status: 'unverified', candidate: null, gap, absenceChecks: (record.absenceChecks ?? 0) + 1 })
        options.workStore.save(record)
        return resultFor('unverified', { reused: true, record, gap, redacted: record.redacted })
      }
    }

    // Re-read immediately before the first write: comment lists may have grown and local
    // authorization/manual stop or repository permissions may have changed after preflight.
    let fresh
    try { fresh = await readGitHubForRecord(ghOptions) }
    catch (error) {
      if (error instanceof WorkRecordGitHubError && ['ACCOUNT_ROUTE_MISMATCH', 'REPO_IDENTITY_MISMATCH', 'AUTH_ROUTE_UNSUPPORTED'].includes(error.code)) {
        const code = error.code === 'ACCOUNT_ROUTE_MISMATCH' ? 'WORK_RECORD_ACCOUNT_MISMATCH' : 'WORK_RECORD_ROUTE_MISMATCH'
        throw new WorkRecordError(code, '写前复核发现仓库路由或绑定账号已不一致，未写入评论。')
      }
      if (hasUncertainWrite(record)) {
        const gap = gapOf('github-unavailable', '写前复核暂不可用，保留待核实，不重复写入。')
        touch(record, now(), { status: 'unverified', gap })
        options.workStore.save(record)
        return resultFor('unverified', { reused: true, record, gap, redacted: record.redacted })
      }
      return deferUnavailable({ options, record, now, code: 'github-unavailable', message: '写前复核暂不可用，未写入评论；已暂存待重试。' })
    }
    const lateAuth = authorizeActor(options, ref, { ...actor, record }, { forWrite: true })
    if (canonicalPath(lateAuth.route.repoPath) !== canonicalPath(ghOptions.repoPath)) throw new WorkRecordError('WORK_RECORD_ROUTE_MISMATCH', '写前复核发现工作区/执行工作树路由已改变，未写入评论。')
    if (lateAuth.route.expectedLogin.toLowerCase() !== fresh.viewer.toLowerCase()) throw new WorkRecordError('WORK_RECORD_ACCOUNT_MISMATCH', '写前复核发现 GitHub 登录身份与绑定账号不一致，未写入评论。')
    preflight = fresh
    viewer = fresh.viewer
    // The last snapshot before POST can be the first one that shows our uncertain
    // write (eventual visibility). Never overwrite the original baseline until this
    // latest snapshot has also been checked for an unresolved same-account candidate.
    if (hasUncertainWrite(record)) {
      const candidate = unresolvedCandidate(record, preflight.issue, ref, viewer)
      if (candidate) {
        const gap = gapOf('candidate-unconfirmed', '写入回执不明确，最新写前读回发现同账号、同正文的新评论；可能是已落库或人工复制，保留待核实，绝不重复补写。')
        touch(record, now(), { status: 'unverified', candidate, gap, absenceChecks: 0, pendingWrite: true })
        options.workStore.save(record)
        return resultFor('unverified', { reused: true, record, gap, redacted: record.redacted })
      }
    }
    const latePermissionGap = gapForPermission(preflight.repo, preflight.issue, ref)
    if (latePermissionGap) {
      touch(record, now(), { status: 'needs-decision', gap: latePermissionGap })
      options.workStore.save(record)
      return resultFor('needs-decision', { record, gap: latePermissionGap, redacted: record.redacted })
    }

    // Retry path is now confirmed absent or had no uncertain write. Prepare a fresh attempt.
    const baselineCommentIds = preflight.issue.comments.map(comment => targetCommentUrl(comment.url, ref)?.commentId).filter(id => Number.isSafeInteger(id))
    const attemptAt = now()
    touch(record, now(), { status: 'writing', gap: null, candidate: null, absenceChecks: 0, baselineCommentIds, pendingWrite: true })
    record.attempts = [...(record.attempts ?? []).slice(-19), { at: attemptAt, sessionId, actor: actor?.system === true ? 'host-auto' : 'session', outcome: 'pending' }]
    options.workStore.save(record)
    let receipt
    try {
      receipt = await postIssueComment({ ...ghOptions, cleanEnv: preflight.env, markdown: record.markdown })
    } catch (error) {
      const outcome = safeErrorCode(error) === 'receipt-missing' ? 'receipt-missing' : 'write-failed'
      record.attempts[record.attempts.length - 1].outcome = outcome
      let issueAfter
      try { issueAfter = await readIssueSnapshot({ ...ghOptions, cleanEnv: preflight.env }) }
      catch {
        const gap = gapOf('receipt-unconfirmed', '写入命令未给出可信回执，即时读回也失败；保留待核实，不重复写入。')
        touch(record, now(), { status: 'unverified', gap })
        options.workStore.save(record)
        return resultFor('unverified', { record, gap, redacted: record.redacted })
      }
      const candidate = findNewCandidate(issueAfter, record, ref, viewer)
      if (candidate) {
        const gap = gapOf('candidate-unconfirmed', '写入回执不明确，但原单出现同账号、同正文的新评论；可能是已落库或人工复制，保留待核实，绝不重复补写。')
        touch(record, now(), { status: 'unverified', candidate, gap, absenceChecks: 0 })
        options.workStore.save(record)
        return resultFor('unverified', { record, gap, redacted: record.redacted })
      }
      if (outcome === 'write-failed') {
        const gap = gapOf('write-failed-confirmed-absent', '写入命令失败；即时读回未发现新评论。保留待核实，下次提交先再次核实缺席后才补写。')
        touch(record, now(), { status: 'unverified', candidate: null, gap, absenceChecks: 1 })
        options.workStore.save(record)
        return resultFor('unverified', { record, gap, redacted: record.redacted })
      }
      const gap = gapOf('receipt-unconfirmed', '写入命令未返回可核实的目标评论地址；即时读回未发现同账号新评论，仍保留待核实，不重复写入。')
      touch(record, now(), { status: 'unverified', candidate: null, gap, absenceChecks: 1 })
      options.workStore.save(record)
      return resultFor('unverified', { record, gap, redacted: record.redacted })
    }

    record.receipt = { url: receipt.url, commentId: receipt.commentId, authorLogin: viewer, receivedAt: now() }
    record.attempts[record.attempts.length - 1].outcome = 'posted'
    touch(record, now(), { status: 'unverified', receipt: record.receipt, pendingWrite: false, gap: gapOf('receipt-unconfirmed', '已收到评论地址，但尚未完成写入后的读回核对。') })
    options.workStore.save(record)
    let issueAfter
    try { issueAfter = await readIssueSnapshot({ ...ghOptions, cleanEnv: preflight.env }) }
    catch {
      options.workStore.save(record)
      return resultFor('unverified', { wrote: true, record, gap: record.gap, redacted: record.redacted })
    }
    const checked = evaluateReceipt(record, issueAfter, ref)
    if (checked.ok) {
      touch(record, now(), { status: 'verified', gap: null, candidate: null, verifiedAt: now(), verifiedBySession: sessionId, unavailableSince: null })
      options.workStore.save(record)
      return resultFor('verified', { verified: true, wrote: true, record, gap: null, redacted: record.redacted })
    }
    const gap = gapOf('receipt-unconfirmed', '写入已返回评论地址，但即时读回没有核对到同一地址、作者与正文；保留待核实，不重复写入。')
    touch(record, now(), { status: 'unverified', gap })
    options.workStore.save(record)
    return resultFor('unverified', { wrote: true, record, gap, redacted: record.redacted })
}

function ghOptionsFor(options, ref, auth) {
  return { exec: options.exec, env: options.env ?? process.env, ghPath: options.ghPath ?? 'gh', repoPath: auth.route.repoPath, expectedLogin: auth.route.expectedLogin, originUrl: options.originUrl ?? null, ref, signal: options.signal ?? null }
}

export async function executeRecordWork(options) {
  const trustedActor = options.trustedActor ?? null
  const sessionId = trustedActor ? null : requireSession(options.agent)
  const ref = parseWorkReference(options.reference)
  const policy = normalizePolicy(options.policy)
  const requestedRole = normalizeRoleToken(options.role)
  if (options.role !== undefined && options.role !== null && options.role !== '' && !requestedRole) throw new WorkRecordError('INVALID_WORK_RECORD', '未知的工作记录角色：' + String(options.role).slice(0, 40))
  const hostActionReceipt = options.hostActionReceipt && options.hostResult?.success === true ? { ...options.hostActionReceipt } : null
  const initialAuth = authorize(options, ref, sessionId, { forWrite: true, requestedRole, trustedActor, actionReceipt: Boolean(hostActionReceipt) })
  const source = { ...initialAuth.source, ...(hostActionReceipt ? { hostAction: { action: hostActionReceipt.action, receiptId: hostActionReceipt.receiptId, observedAt: options.hostActionReceipt.observedAt ?? null, success: true } } : {}) }
  const lookupPriorReceipt = typeof options.taskReturn?.getReceipt === 'function'
    ? id => options.taskReturn.getReceipt(id)
    : null
  const prepared = prepareWorkRecord(ref, options, {
    role: initialAuth.role,
    source,
    hostActionReceipt,
    spaceId: initialAuth.space?.id ?? null,
    lookupPriorReceipt,
    executionStore: options.executionStore ?? null,
  })
  const actor = { sessionId, requestedRole, trustedActor, actionReceipt: Boolean(hostActionReceipt) }
  const now = () => new Date().toISOString()

  return withIssueLock(ref.key, async () => {
    const auth = authorizeActor(options, ref, actor, { forWrite: true })
    const record = options.workStore.get(ref.key, prepared.workKey) ?? newRecord(ref, auth, prepared, sessionId, now())
    return deliverRecord({ options, ref, actor, record, ghOptions: ghOptionsFor(options, ref, auth), policy, now })
  })
}

function recoveryTargets(options, sessionId) {
  if (options.spaceId !== undefined && typeof options.spaceId !== 'string') throw new WorkRecordError('INVALID_WORK_RECORD', 'spaceId 必须是文本。')
  if (options.reference !== undefined) {
    const ref = parseWorkReference(options.reference)
    authorize(options, ref, sessionId, { forWrite: true })
    return { records: options.workStore.list({ issueKey: ref.key }).filter(record => record.status !== 'verified' || hasPendingParticipantReports(record)), refs: new Map([[ref.key, ref]]) }
  }
  const spaces = typeof options.listSpaces === 'function' ? options.listSpaces() : []
  const managed = (Array.isArray(spaces) ? spaces : []).filter(space => space?.managerSessionId === sessionId && (options.spaceId === undefined || space.id === options.spaceId))
  if (managed.length === 0) throw new WorkRecordError('WORK_RECORD_ACCESS_DENIED', '只有空间总管可跨工单恢复；当前执行者请指定本单 reference。')
  const spaceIds = new Set(managed.map(space => space.id))
  const records = options.workStore.list().filter(record => spaceIds.has(record.spaceId) && (record.status !== 'verified' || hasPendingParticipantReports(record)))
  const refs = new Map()
  for (const record of records) refs.set(record.issueKey, parseWorkReference(record.issueKey))
  return { records, refs }
}

const RECOVERABLE_STATUSES = new Set(['deferred', 'unverified', 'writing'])
function hasPendingParticipantReports(record) {
  return record?.kind === 'plan' && Array.isArray(record.pendingParticipantReports) && record.pendingParticipantReports.length > 0
}
export function isRecoverableRecord(record) {
  return RECOVERABLE_STATUSES.has(record?.status) || (record?.status === 'verified' && hasPendingParticipantReports(record))
}
const PENDING_STATUSES = new Set(['prohibited', 'needs-decision'])
// Explicit, reversible holds stay untouched so clearing the hold can resume later.
// Other authorization/route/account failures become durable user-pending gaps.
const TRANSIENT_RECOVERY_BLOCKS = new Set(['HOST_LIFECYCLE_INACTIVE', 'SPACE_PAUSED', 'SPACE_ARCHIVED', 'WORK_RECORD_NOT_STARTED', 'WORK_RECORD_AUTHORIZATION_REVOKED', 'WORK_RECORD_MANUALLY_STOPPED', 'WORK_RECORD_EXECUTION_NOT_ACTIVE'])

function pendingFrom(records) {
  return records.filter(record => PENDING_STATUSES.has(record.status) && record.gap).map(pendingItem)
}

function recoverySummary({ total, results, skipped, pending }) {
  return {
    total,
    processed: results.length,
    verified: results.filter(item => item.verified === true).length,
    wrote: results.filter(item => item.wrote === true).length,
    unverified: results.filter(item => item.status === 'unverified').length,
    deferred: results.filter(item => item.status === 'deferred').length,
    skipped: skipped.length,
    pending: pending.length,
  }
}

async function recoverSingleRecord({ options, ref, target, actor, policy }) {
  return withIssueLock(ref.key, async () => {
    const record = options.workStore.get(ref.key, target.workKey)
    if (!record || !isRecoverableRecord(record)) return null
    const auth = authorizeActor(options, ref, { ...actor, record }, { forWrite: true })
    if (record.kind === 'plan') {
      if (record.status === 'verified' && hasPendingParticipantReports(record)) {
        if (!hasReliablePlanBaseline(record)) return null
        if (!options.participationStore && typeof options.reconcileParticipants !== 'function') return null
        const participationReconciliation = await reconcilePlanParticipants({
          options, ref, record, comment: record.baseline.comment, plan: record.baseline.plan, now: () => new Date().toISOString(),
        })
        if (!participationReconciliation) return null
        return {
          status: 'verified', wrote: false, verified: true, reused: true, ref, workKey: record.workKey,
          comment: record.baseline.comment, plan: record.baseline.plan, participationReconciliation, effects: planEffects(),
        }
      }
      return recoverPlanRecord({ options, ref, actor, record, auth, policy, now: () => new Date().toISOString() })
    }
    return deliverRecord({ options, ref, actor, record, ghOptions: ghOptionsFor(options, ref, auth), policy, now: () => new Date().toISOString() })
  })
}

/** Re-read remote comments and safely resume local unfinished work records without resubmitting content. */
export async function recoverWorkRecords(options) {
  const sessionId = requireSession(options.agent)
  const policy = normalizePolicy(options.policy)
  unavailableWaitMs(options)
  const targets = recoveryTargets(options, sessionId)
  const results = []
  const skipped = []
  for (const target of targets.records) {
    const ref = targets.refs.get(target.issueKey)
    // Explicit prohibition and permanent/gap decisions wait for a human. They are
    // reported together below without polling GitHub or retrying on every recovery.
    if (!isRecoverableRecord(target)) continue
    try {
      const result = await recoverSingleRecord({ options, ref, target, actor: { sessionId }, policy })
      if (result) results.push(result)
    } catch (error) {
      // One paused/revoked/unauthorized issue must never abort recovery of the
      // other authorized records in the same space.
      if (!(error instanceof WorkRecordError)) throw error
      skipped.push({ issueKey: target.issueKey, recordKey: target.workKey, code: error.code })
    }
  }
  const pending = targets.records
    .map(record => options.workStore.get(record.issueKey, record.workKey))
    .filter(record => record && PENDING_STATUSES.has(record.status) && record.gap)
    .map(pendingItem)
  return { results, skipped, pending, summary: recoverySummary({ total: targets.records.length, results, skipped, pending }) }
}

/**
 * Trusted Host lifecycle entry. The caller schedules it on startup and on a
 * timer; each run re-reads only durable unfinished records, re-checks host
 * authorization before and before any POST, and catches per-record denial so an
 * independent authorized issue can still finish. No session is fabricated.
 */
export async function recoverWorkRecordsAutomatically(options) {
  const policy = normalizePolicy(options.policy)
  unavailableWaitMs(options)
  const before = options.workStore.list()
  const pendingBefore = pendingFrom(before)
  const targets = before.filter(record => isRecoverableRecord(record))
  if ((options.lifecycleGate && typeof options.lifecycleGate.canAct === 'function' && !options.lifecycleGate.canAct()) || targets.length === 0) {
    return { results: [], skipped: [], pending: pendingBefore, summary: recoverySummary({ total: targets.length + pendingBefore.length, results: [], skipped: [], pending: pendingBefore }) }
  }
  const results = []
  const skipped = []
  for (const record of targets) {
    let ref
    try {
      ref = parseWorkReference(record.issueKey)
      const result = await recoverSingleRecord({ options, ref, target: record, actor: { system: true }, policy })
      if (result) results.push(result)
    } catch (error) {
      const code = error instanceof WorkRecordError ? error.code : 'auto-recovery-failed'
      if (error instanceof WorkRecordError && !TRANSIENT_RECOVERY_BLOCKS.has(error.code)) {
        const current = options.workStore.get(record.issueKey, record.workKey)
        if (current && RECOVERABLE_STATUSES.has(current.status)) {
          touch(current, new Date().toISOString(), {
            status: 'needs-decision',
            gap: gapOf('recovery-authorization-gap', `工作记录无法自动续传（${error.code}）：${error.message}`, { reasonCode: error.code }),
          })
          options.workStore.save(current)
        }
      }
      skipped.push({ issueKey: record.issueKey, recordKey: record.workKey, code })
    }
  }
  const pending = pendingFrom(options.workStore.list())
  return { results, skipped, pending, summary: recoverySummary({ total: targets.length + pendingBefore.length, results, skipped, pending }) }
}

function gapFromRecord(record) {
  if (!record.gap) return null
  return { ...record.gap, issueKey: record.issueKey, recordKey: record.workKey, title: record.title, status: record.status }
}

function updateReceiptStatus(record, issue, ref, now) {
  const checked = evaluateReceipt(record, issue, ref)
  if (checked.ok) {
    if (record.status !== 'verified' || record.gap !== null) {
      record.status = 'verified'; record.gap = null; record.candidate = null; record.unavailableSince = null; record.verifiedAt = record.verifiedAt ?? now; record.updatedAt = now
      return true
    }
    return false
  }
  const gap = gapOf(checked.code, checked.code === 'receipt-comment-missing' ? '回执指向的评论已不在原单中；保留待核实，不自动重写。' : '回执指向的评论正文或作者已与写入记录不一致；原自动记录被改动，保留待核实。')
  const candidate = checked.comment ? { url: checked.comment.url, commentId: targetCommentUrl(checked.comment.url, ref)?.commentId ?? null, authorLogin: checked.comment.author, createdAt: checked.comment.createdAt ?? null } : record.candidate ?? null
  record.status = 'unverified'; record.gap = gap; record.candidate = candidate; record.updatedAt = now
  return true
}

function classifyComment(comment, { ref, records, receiptsByAnchor, viewer, now }) {
  const anchor = targetCommentUrl(comment.url, ref)
  const marker = parseWorkMarker(comment.body, ref.key)
  const markerRecord = marker && marker.valid ? records.find(item => item.workKey === marker.workKey) ?? null : null
  const receiptRecord = anchor
    ? receiptsByAnchor.get(anchor.commentId) ?? receiptsByAnchor.get(String(anchor.commentId)) ?? (Number.isSafeInteger(Number(anchor.commentId)) ? receiptsByAnchor.get(Number(anchor.commentId)) : undefined) ?? null
    : null
  const exact = item => normalizeBody(comment.body) === normalizeBody(item.markdown)
  const sameAccount = typeof comment.author === 'string' && comment.author.toLowerCase() === viewer.toLowerCase()
  const sanitized = sanitizeReadbackBody(comment.body)
  // A verified/candidate body is a byte-for-byte copy of our already-redacted record;
  // re-running the generic long-hex rule would wrongly hide the public commit SHA.
  const trustedRecordBody = (receiptRecord && exact(receiptRecord)) || (markerRecord && exact(markerRecord))
  const body = trustedRecordBody ? normalizeBody(comment.body) : sanitized.text
  const base = {
    id: anchor?.commentId ?? comment.rawId ?? null, url: anchor?.url ?? comment.url, author: { login: comment.author ?? null },
    sameAccount, createdAt: comment.createdAt ?? null, body,
  }
  if (receiptRecord) {
    const contentMatches = exact(receiptRecord)
    const receiptVerified = contentMatches && String(anchor.commentId) === String(receiptRecord.receipt.commentId) && authorMatches(comment, receiptRecord.receipt.authorLogin)
    if (receiptVerified) return { ...base, source: 'automatic', receiptVerified: true, contentMatches: true, needsVerification: false, recordKey: receiptRecord.workKey }
    return { ...base, source: 'automatic-edited', receiptVerified: false, contentMatches, needsVerification: true, recordKey: receiptRecord.workKey }
  }
  if (markerRecord && exact(markerRecord)) {
    if (markerRecord.receipt) {
      // Same-account (or any) copy of an already receipt-backed record is human prose, not our post.
      return { ...base, source: 'human', receiptVerified: false, contentMatches: true, needsVerification: false, recordKey: null }
    }
    const pending = hasUncertainWrite(markerRecord)
    if (pending && sameAccount && anchor && !(markerRecord.baselineCommentIds ?? []).includes(anchor.commentId)) {
      return { ...base, source: 'unconfirmed', receiptVerified: false, contentMatches: true, needsVerification: true, recordKey: markerRecord.workKey }
    }
  }
  return { ...base, source: 'human', receiptVerified: false, contentMatches: false, needsVerification: false, recordKey: null }
}

function placedRecord(record) {
  const node = record.node ?? defaultNodeFor(record.role, record.kind)
  return {
    ...record, node, source: record.source ?? null, action: record.action ?? null, receiptId: record.receiptId ?? null,
    basis: { summary: record.summary ?? '', tradeoffs: record.tradeoffs ?? [], verification: record.verification ?? [], evidence: record.evidence ?? [], ...(record.reuse ? { reuse: record.reuse } : {}) },
  }
}

function jointSummary(options, spaceId, ref) {
  const source = options.jointSource
  if (!source || typeof source.listAgreements !== 'function') return { available: false, agreements: [], evidence: [] }
  try {
    const agreements = source.listAgreements({ spaceId, mainKey: ref.key, mainNumber: ref.number }) ?? []
    const evidence = []
    for (const agreement of agreements) {
      if (typeof source.listEvidence === 'function') {
        const rows = source.listEvidence({ spaceId, mainKey: ref.key, mainNumber: ref.number, agreementId: agreement.id }) ?? []
        for (const row of rows) evidence.push({ agreementId: agreement.id, id: row.id ?? null, repoKey: row.repoKey ?? row.repo ?? null, commit: row.commit ?? null, command: row.command ?? null, exitCode: row.exitCode ?? null, summary: row.summary ?? null })
      }
    }
    return { available: true, agreements: agreements.map(item => ({ id: item.id, summary: item.summary ?? null, repos: item.repos ?? [] })), evidence }
  } catch { return { available: false, agreements: [], evidence: [] } }
}

function placementLedger(options, ref, spaceId, records) {
  const placed = records.map(placedRecord)
  const nodes = { allocation: [], execution: [], review: [], delivery: [], oversight: [] }
  for (const record of placed) {
    if (!nodes[record.node]) continue
    nodes[record.node].push({
      workKey: record.workKey, role: record.role, kind: record.kind, node: record.node, title: record.title,
      status: record.status, source: record.source, basis: record.basis, version: record.version ?? null, action: record.action, receiptId: record.receiptId,
    })
  }
  const receipts = { merge: [], release: [], deploy: [] }
  for (const record of placed) {
    if (record.kind !== 'receipt' || !record.action || !receipts[record.action]) continue
    receipts[record.action].push({
      workKey: record.workKey, action: record.action, receiptId: record.receiptId, status: record.status,
      source: record.source, basis: record.basis, version: record.version ?? null, createdAt: record.createdAt ?? null,
    })
  }
  const preMerge = {
    development: placed.filter(record => record.node === 'execution' && record.status === 'verified').map(record => ({ workKey: record.workKey, role: record.role, kind: record.kind, title: record.title, status: record.status, version: record.version ?? null, verification: record.basis.verification, evidence: record.basis.evidence, source: record.source })),
    review: placed.filter(record => record.node === 'review' && record.status === 'verified').map(record => ({ workKey: record.workKey, role: record.role, kind: record.kind, title: record.title, status: record.status, source: record.source, basis: record.basis })),
    joint: jointSummary(options, spaceId, ref),
  }
  return { records: placed, nodes, receipts, preMerge }
}

export async function readWorkRecords(options) {
  const sessionId = requireSession(options.agent)
  const ref = parseWorkReference(options.reference)
  const access = authorize(options, ref, sessionId, { forWrite: false })
  const ghOptions = { exec: options.exec, env: options.env ?? process.env, ghPath: options.ghPath ?? 'gh', repoPath: access.route.repoPath, expectedLogin: access.route.expectedLogin, originUrl: options.originUrl ?? null, ref }
  return withIssueLock(ref.key, async () => {
    const preflight = await readIssueWithViewer(ghOptions)
    const viewer = preflight.viewer
    const now = new Date().toISOString()
    const before = options.workStore.list({ issueKey: ref.key })
    for (const record of before) {
      if (record.kind === 'plan') continue
      if (record.receipt) { updateReceiptStatus(record, preflight.issue, ref, now) }
    }
    for (const record of before) {
      if (record.kind === 'plan') continue
      if (hasUncertainWrite(record)) {
        const candidate = unresolvedCandidate(record, preflight.issue, ref, viewer)
        if (candidate) {
          record.status = 'unverified'; record.candidate = candidate; record.pendingWrite = true
          record.gap = gapOf('candidate-unconfirmed', '写入回执不明确，但原单出现同账号、同正文的新评论；保留待核实，不重复写入。')
          record.updatedAt = now
        }
      }
    }
    // Persist only reconciled facts (receipt confirmed/altered/missing, or a same-account candidate).
    for (const record of before) {
      const old = options.workStore.get(ref.key, record.workKey)
      if (!old || old.status !== record.status || JSON.stringify(old.gap) !== JSON.stringify(record.gap) || JSON.stringify(old.candidate) !== JSON.stringify(record.candidate)) options.workStore.save(record)
    }
    const records = options.workStore.list({ issueKey: ref.key })
    const receiptsByAnchor = new Map()
    for (const record of records) if (record.kind !== 'plan' && record.receipt) {
      receiptsByAnchor.set(record.receipt.commentId, record)
      receiptsByAnchor.set(String(record.receipt.commentId), record)
      if (Number.isSafeInteger(Number(record.receipt.commentId))) receiptsByAnchor.set(Number(record.receipt.commentId), record)
    }
    const comments = preflight.issue.comments.map(comment => classifyComment(comment, { ref, records, receiptsByAnchor, viewer, now }))
    const gaps = records.map(gapFromRecord).filter(Boolean)
    const ledger = placementLedger(options, ref, access.space.id, records)
    const placedByKey = new Map(ledger.records.map(record => [record.workKey, record]))
    for (const comment of comments) if (comment.recordKey && placedByKey.has(comment.recordKey)) { const record = placedByKey.get(comment.recordKey); comment.role = record.role; comment.node = record.node; comment.action = record.action }
    return {
      issue: {
        reference: `${ref.owner}/${ref.repo}#${ref.number}`, url: preflight.issue.url, number: preflight.issue.number,
        title: preflight.issue.title, state: preflight.issue.state, locked: preflight.issue.locked,
      },
      viewer: { login: viewer }, comments, records: ledger.records, gaps,
      nodes: ledger.nodes, receipts: ledger.receipts, preMerge: ledger.preMerge,
      effects: { grantsPermission: false, redispatches: false },
    }
  })
}

/**
 * Pure read-only classification of GitHub comments against local work records (#212).
 * Never saves to workStore and never calls GitHub. Comments never grant authority.
 */
export function classifyIssueComments(comments, { ref, workStore, viewer, now = new Date().toISOString() }) {
  const records = workStore.list({ issueKey: ref.key })
  const receiptsByAnchor = new Map()
  for (const record of records) if (record.receipt) receiptsByAnchor.set(record.receipt.commentId, record)
  return comments.map(comment => ({
    ...classifyComment(comment, { ref, records, receiptsByAnchor, viewer, now }),
    authorizes: false,
    grantsAuthority: false,
  }))
}

/** Re-read an existing record without resubmitting its content; never writes to GitHub. */
export async function reconcileWorkRecord(options) {
  const sessionId = requireSession(options.agent)
  const ref = parseWorkReference(options.reference)
  const access = authorize(options, ref, sessionId, { forWrite: true })
  if (typeof options.workKey !== 'string' || !/^wr-[0-9a-f]{16}$/.test(options.workKey)) throw new WorkRecordError('INVALID_WORK_RECORD', 'reconcile 需要有效的 workKey。')
  const record = options.workStore.get(ref.key, options.workKey)
  if (!record) throw new WorkRecordError('WORK_RECORD_NOT_FOUND', '未找到要核对的本地工作记录。')
  const ghOptions = { exec: options.exec, env: options.env ?? process.env, ghPath: options.ghPath ?? 'gh', repoPath: access.route.repoPath, expectedLogin: access.route.expectedLogin, originUrl: options.originUrl ?? null, ref }
  return withIssueLock(ref.key, async () => {
    try {
      const preflight = await readIssueWithViewer(ghOptions)
      if (record.receipt) {
        updateReceiptStatus(record, preflight.issue, ref, new Date().toISOString())
        options.workStore.save(record)
        return resultFor(record.status, { verified: record.status === 'verified', reused: true, record, gap: record.gap, redacted: record.redacted })
      }
      if (hasUncertainWrite(record)) {
        const candidate = unresolvedCandidate(record, preflight.issue, ref, preflight.viewer)
        if (candidate) {
          record.candidate = candidate; record.status = 'unverified'; record.pendingWrite = true; record.gap = gapOf('candidate-unconfirmed', '同账号同正文候选仍缺少可信回执，保留待人工核实，不重复写入。')
          options.workStore.save(record)
          return resultFor('unverified', { reused: true, record, gap: record.gap, redacted: record.redacted })
        }
      }
      return resultFor(record.status, { verified: false, reused: true, record, gap: record.gap ?? gapOf('awaiting-submit', '尚未确认写入；继续提交同一成果以在权限与预检可用后补写。'), redacted: record.redacted })
    } catch (error) {
      if (!(error instanceof WorkRecordGitHubError)) throw error
      const gap = gapOf('github-unavailable', 'GitHub 暂不可用，保留既有状态待下次核实。')
      return resultFor(record.status === 'verified' ? 'verified' : 'unverified', { verified: record.status === 'verified', reused: true, record, gap: record.status === 'verified' ? null : gap, redacted: record.redacted })
    }
  })
}

/** Host-only: create one independent receipt after a verified successful action (merge/release/deploy). */
export function deriveActionReceipt(action, result) {
  if (action === 'release' || action === 'deploy') {
    const kind = action === 'release' ? 'publish' : 'deploy'
    const { receipt, requirement, operationId } = result ?? {}
    const target = kind === 'publish' ? receipt?.tag : receipt?.environment
    const id = kind === 'publish' ? receipt?.releaseId : receipt?.deploymentId
    if (result?.ok !== true || result.state !== 'verified' || result.action !== kind || receipt?.kind !== kind
      || !operationId || !receipt.verifiedAt || !target || (!id && !receipt.url) || !requirement?.required
      || target !== requirement.target || receipt.issueKey !== requirement.issueKey
      || !receipt.issueKey?.startsWith(receipt.repoKey + '#') || !/^[a-f0-9]{40,64}$/.test(receipt.candidateCommit)) return null
    const sha = receipt.candidateCommit
    return {
      reference: receipt.issueKey, action, receiptId: operationId + ":" + sha,
      receiptUrl: receipt.url || 'https://' + receipt.repoKey + '/commit/' + sha,
      summary: `宿主已核实${ACTION_LABELS[action]}成功，目标 ${target}，版本 ${sha}，回执 ${id ?? operationId}。`,
      version: { commit: sha },
      hostResult: { success: true, observedAt: receipt.verifiedAt, sourceRecordId: operationId },
    }
  }
  if (!result || !result.record) return null
  const record = result.record
  const merged = result.merged === true || result.delivered === true || record.status === 'delivered'
  if (!merged) return null
  const sha = action === 'merge'
    ? (result.reverify?.mergeCommit ?? record.merge?.headAfter ?? record.prMerge?.sha ?? record.delivery?.headAfter
      ?? (Array.isArray(record.receipts) ? [...record.receipts].reverse().find(item => item.phase === 'merge' && item.state === 'confirmed')?.head : null))
    : null
  if (typeof sha !== 'string' || !/^[0-9a-f]{40,64}$/.test(sha)) return null
  const targetRepoKey = typeof record.repoKey === 'string' && record.repoKey.includes('/') ? record.repoKey : null
  let referenceRepoKey = targetRepoKey
  let number = Number.isSafeInteger(record.number) ? record.number : null
  if (number === null && typeof record.mainKey === 'string' && record.mainKey.includes('/') && Number.isSafeInteger(record.mainNumber)) {
    referenceRepoKey = record.mainKey
    number = record.mainNumber
  }
  if (!targetRepoKey || !referenceRepoKey || !Number.isSafeInteger(number)) return null
  return {
    reference: referenceRepoKey + '#' + number,
    action,
    receiptId: String(record.id ?? sha) + ':' + sha,
    receiptUrl: 'https://' + targetRepoKey + '/commit/' + sha,
    summary: `宿主已核实${ACTION_LABELS[action] ?? action}成功；目标仓库 ${targetRepoKey} 提交 ${sha}。`,
    version: { commit: sha },
    hostResult: { success: true, observedAt: new Date().toISOString(), sourceRecordId: record.id ?? null },
  }
}

export async function recordActionReceipt(options) {
  const ref = parseWorkReference(options.reference)
  const action = normalizeReceiptAction(options.action)
  if (!action) throw new WorkRecordError('INVALID_ACTION_RECEIPT', '动作回执只支持 merge、release 或 deploy。')
  if (!options.hostResult || options.hostResult.success !== true) throw new WorkRecordError('ACTION_NOT_SUCCEEDED', '只有宿主已核实成功的动作才能生成回执；未成功或未核实的动作不生成完成回执。')
  const receiptId = options.receiptId ?? options.hostResult.receiptId ?? options.hostResult.id
  if (typeof receiptId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:#/-]{0,127}$/.test(receiptId)) throw new WorkRecordError('INVALID_ACTION_RECEIPT', '动作回执缺少有效的宿主回执标识。')
  const receiptUrl = options.receiptUrl ?? options.hostResult.receiptUrl ?? options.hostResult.url
  try {
    const parsed = new URL(String(receiptUrl ?? '').trim())
    if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) throw new Error('bad')
  } catch { throw new WorkRecordError('INVALID_ACTION_RECEIPT', '动作回执必须带公开的 http(s) 回执地址作为已核实成功的依据。') }
  const observedAt = typeof options.observedAt === 'string' && options.observedAt ? options.observedAt : (typeof options.hostResult.observedAt === 'string' && options.hostResult.observedAt ? options.hostResult.observedAt : new Date().toISOString())
  const actionLabel = ACTION_LABELS[action]
  const verification = Array.isArray(options.verification) && options.verification.length > 0
    ? options.verification
    : [{ command: action + ' receipt', result: `${actionLabel}成功回执已由宿主动作结果核实`, passed: true }]
  const evidence = [{ label: actionLabel + '回执', url: String(receiptUrl).trim() }, ...(Array.isArray(options.evidence) ? options.evidence : [])]
  return executeRecordWork({
    ...options,
    reference: options.reference,
    kind: 'receipt',
    title: options.title ?? `${actionLabel}回执 · ${ref.owner}/${ref.repo}#${ref.number}`,
    summary: options.summary ?? `宿主动作已核实为${actionLabel}成功；独立回执标识 ${receiptId}，回执地址见必要证据。`,
    tradeoffs: options.tradeoffs ?? [],
    version: options.version ?? null,
    verification, evidence,
    nextSteps: options.nextSteps ?? [], blockers: options.blockers ?? [], recordId: options.recordId,
    hostActionReceipt: { action, receiptId, observedAt },
    hostResult: { success: true },
  })
}

/** Host-only: supervision/diagnostics may leave only host-verified, important anomalies. */
export async function recordVerifiedAnomaly(options) {
  const attestation = options.attestation
  const role = attestation?.role
  if (role !== 'supervisor' && role !== 'diagnostician') throw new WorkRecordError('WORK_RECORD_ROLE_ATTESTATION_REQUIRED', '监督与诊断留档需要宿主核实异常的身份凭据。')
  if ((attestation.source === 'supervision') !== (role === 'supervisor') || (attestation.source === 'diagnostics') !== (role === 'diagnostician')) {
    throw new WorkRecordError('WORK_RECORD_ROLE_ATTESTATION_REQUIRED', '监督/诊断来源与角色不一致。')
  }
  if (attestation.verified !== true || attestation.important !== true || typeof attestation.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(attestation.id) || typeof attestation.verifiedAt !== 'string' || !attestation.verifiedAt) {
    throw new WorkRecordError('WORK_RECORD_ANOMALY_UNVERIFIED', '监督与诊断只记录宿主已核实且有长期价值的重要异常；未核实或日常进展不留档。')
  }
  const source = { role, sessionId: null, binding: { type: 'anomaly', attestationId: attestation.id, source: attestation.source, verifiedAt: attestation.verifiedAt, important: true } }
  return executeRecordWork({
    ...options,
    role, kind: 'anomaly', node: 'oversight',
    title: options.title, summary: options.summary,
    tradeoffs: options.tradeoffs ?? [], version: options.version ?? null,
    verification: options.verification, evidence: options.evidence,
    nextSteps: options.nextSteps ?? [], blockers: options.blockers ?? [], recordId: options.recordId,
    trustedActor: { role, source },
  })
}

const SOURCE_LABELS = { automatic: '自动记录（回执已核实）', 'automatic-edited': '自动记录（被改动，待核实）', unconfirmed: '待核实候选（同账号，回执不明）', human: '人工评论' }
const STATUS_LABELS = { verified: '已写入并读回核实', unverified: '回执未确认，保留待核实（不重复写入）', deferred: 'GitHub 暂不可用，已暂存待写', 'needs-decision': '权限或仓库只读，未写入，需人工处理', prohibited: '明确禁止，未写入' }
const REVIEW_BASIS_LIMIT = 400
const REVIEW_BASIS_HEADER_END = /^(?:六轴依据：|发现项：|未覆盖项：|权限声明：)/

function extractReviewBasisText(summary) {
  const lines = String(summary ?? '').replace(/\r\n?/g, '\n').split('\n')
  const collected = []
  let active = false
  for (const line of lines) {
    if (!active) {
      if (line.startsWith('综合依据：')) {
        active = true
        const rest = line.slice('综合依据：'.length)
        if (rest) collected.push(rest)
      } else if (REVIEW_BASIS_HEADER_END.test(line)) {
        break
      }
      continue
    }
    if (REVIEW_BASIS_HEADER_END.test(line)) break
    collected.push(line)
  }
  if (collected.length === 0) return ''
  return collected.join(' ').replace(/\s+/g, ' ').trim()
}

function verifiedReviewBasisLine(comment, record, issueRef) {
  if (!issueRef || !record || !comment) return ''
  if (comment.source !== 'automatic' || comment.receiptVerified !== true || comment.contentMatches !== true || comment.needsVerification === true) return ''
  if (typeof comment.recordKey !== 'string' || comment.recordKey === '' || comment.recordKey !== record.workKey) return ''
  if (comment.role && comment.role !== 'reviewer') return ''
  if (comment.node && comment.node !== 'review') return ''
  if (record.status !== 'verified' || record.role !== 'reviewer' || !['review', 'note'].includes(record.kind) || (record.node ?? defaultNodeFor(record.role, record.kind)) !== 'review') return ''
  if (record.issueKey !== issueRef.key) return ''
  if (!record.receipt || typeof record.receipt !== 'object') return ''
  const anchor = targetCommentUrl(comment.url, issueRef)
  if (!anchor || String(anchor.commentId) !== String(record.receipt.commentId)) return ''
  if (typeof record.receipt.authorLogin !== 'string' || typeof comment.author?.login !== 'string' || comment.author.login.toLowerCase() !== record.receipt.authorLogin.toLowerCase()) return ''
  if (typeof record.markdown !== 'string' || normalizeBody(comment.body) !== normalizeBody(record.markdown)) return ''
  const marker = parseWorkMarker(comment.body, issueRef.key)
  if (!marker || !marker.valid || marker.issueKey !== issueRef.key || marker.workKey !== record.workKey) return ''
  if (record.kind === 'note') {
    const binding = record.source?.binding
    if (binding?.type !== 'review' || !binding.reviewId || !Number.isSafeInteger(binding.round) || binding.round < 1) return ''
    const text = sanitizeReadbackBody(record.summary ?? '').text.replace(/\s+/g, ' ').trim()
    return text ? `审查补充：${text}` : ''
  }
  const raw = extractReviewBasisText(record.summary)
  if (!raw) return ''
  const cleaned = sanitizeReadbackBody(raw).text.replace(/\s+/g, ' ').trim()
  if (!cleaned) return ''
  return '综合依据：' + (cleaned.length <= REVIEW_BASIS_LIMIT ? cleaned : cleaned.slice(0, REVIEW_BASIS_LIMIT) + '…')
}

export function renderWorkRecordResult(value) {
  if (Array.isArray(value?.results) && Array.isArray(value?.pending) && value?.summary) {
    const { results, pending, summary } = value
    const lines = [`恢复核对 ${summary.total} 条：处理 ${summary.processed ?? results.length} 条 · 已核实 ${summary.verified} 条 · 本次补写 ${summary.wrote} 条 · 待核实 ${summary.unverified} 条 · 暂存待写 ${summary.deferred} 条 · 用户待决 ${pending.length} 条`]
    for (const item of results) lines.push('', renderWorkRecordResult(item))
    if (pending.length) {
      lines.push('', '用户待决（需要人工处理，不自动重试；其他独立工作不受影响）：')
      for (const item of pending) {
        lines.push(`· ${item.title} · ${item.reference} · ${item.recordKey} · ${STATUS_LABELS[item.status] ?? item.status}`)
        if (item.gap) lines.push(`  缺口 [${item.gap.code}]：${item.gap.message}`)
        const facts = item.completed ?? {}
        lines.push(`  已完成事实：${facts.summary ?? '未注明'}`)
        if (facts.tradeoffs?.length) lines.push(`  关键取舍：${facts.tradeoffs.join('；')}`)
        const version = [facts.version?.branch, facts.version?.commit, facts.version?.label].filter(Boolean).join(' · ')
        if (version) lines.push(`  版本：${version}`)
        if (facts.verification?.length) lines.push(`  验证结果：${facts.verification.map(entry => (entry.command ? entry.command + ' → ' : '') + entry.result).join('；')}`)
      }
    } else lines.push('', '无用户待决。')
    return lines.join('\n')
  }
  if (value?.comments && value?.issue && value?.viewer) {
    const lines = [`读回 ${value.issue.reference}：${value.comments.length} 条评论 · ${value.records.length} 条本地工作记录`, `当前 GitHub 账号：${value.viewer.login}`]
    if (value.nodes) lines.push('留档归位：' + Object.entries(value.nodes).map(([node, items]) => `${NODE_LABELS[node] ?? node} ${items.length}`).join(' · '))
    if (value.preMerge) {
      const joint = value.preMerge.joint
      lines.push(`合入前已有记录：开发 ${value.preMerge.development.length} · 审查 ${value.preMerge.review.length} · 适用联验 ${joint.available ? joint.agreements.length + ' 场景/' + joint.evidence.length + ' 证据' : '未接入'}`)
    }
    if (value.receipts) lines.push('动作回执（按动作分别生成）：' + Object.entries(value.receipts).map(([action, items]) => `${ACTION_LABELS[action] ?? action} ${items.length}`).join(' · '))
    let issueRef = null
    try { issueRef = parseWorkReference(value.issue.reference) } catch { issueRef = null }
    const recordsByKey = new Map((Array.isArray(value.records) ? value.records : [])
      .filter(record => record && typeof record.workKey === 'string')
      .map(record => [record.workKey, record]))
    for (const comment of value.comments) {
      let label = SOURCE_LABELS[comment.source] ?? comment.source
      if (comment.source === 'human') label += comment.sameAccount ? '（同账号）' : '（其他账号）'
      const key = comment.recordKey ? ` · ${comment.recordKey}` : ''
      const verified = comment.source === 'automatic' && comment.receiptVerified ? ' · 正文/作者/回执地址一致' : ''
      lines.push(`· ${label} · ${comment.author.login ?? '未知作者'}${key}${verified} · ${comment.url}`)
      const excerpt = String(comment.body ?? '').split('\n').slice(0, 3).join(' / ').slice(0, 240)
      if (excerpt) lines.push(`  正文：${excerpt}${String(comment.body ?? '').length > excerpt.length ? '…' : ''}`)
      const basisLine = verifiedReviewBasisLine(comment, comment.recordKey ? recordsByKey.get(comment.recordKey) : null, issueRef)
      if (basisLine) lines.push(`  ${basisLine}`)
    }
    if (value.gaps.length) {
      lines.push('', '缺口：')
      for (const gap of value.gaps) lines.push(`· [${gap.code}] ${gap.title}（${gap.status}）：${gap.message}`)
    } else lines.push('', '无待核实缺口。')
    return lines.join('\n')
  }
  const record = value?.record ?? {}
  const node = record.node ?? (record.role ? defaultNodeFor(record.role, record.kind) : null)
  const lines = [`${STATUS_LABELS[value.status] ?? value.status}：${record.issueKey ?? ''}`, `工作记录：${value.workKey} · ${ROLE_LABELS[record.role] ?? record.role ?? ''} · ${KIND_LABELS[record.kind] ?? record.kind ?? ''}`, `归位节点：${NODE_LABELS[node] ?? node ?? '未注明'}${record.source ? ' · 来源：' + originLabel(record.role, node, record.source) : ''}`, `本次写入：${value.wrote ? '是' : '否'} · 复用已核实记录：${value.reused ? '是' : '否'} · 已脱敏：${value.redacted ? '是' : '否'}`, '留档效果：仅追加本单评论；不授予权限、不改变需求、不重新派单或触发合入。']
  if (record.action) lines.push(`动作回执：${ACTION_LABELS[record.action] ?? record.action} · ${record.receiptId ?? ''}`)
  if (record.receipt) lines.push(`评论回执：${record.receipt.url} · 作者 ${record.receipt.authorLogin}${value.verified ? ' · 已读回核对地址、作者、正文' : ' · 待读回核对'}`)
  if (record.candidate && !value.verified) lines.push(`同账号候选：${record.candidate.url} · 作者 ${record.candidate.authorLogin} · 回执不明，需人工核实，不冒充自动记录`)
  if (value.gap) lines.push(`缺口 [${value.gap.code}]：${value.gap.message}`)
  if (record.title) lines.push('', `标题：${record.title}`, `版本：${[record.version?.branch, record.version?.commit, record.version?.label].filter(Boolean).join(' · ') || '未注明'}`, `验证结果：${(record.verification ?? []).map(item => (item.command ? item.command + ' → ' : '') + item.result).join('；') || '未注明'}`)
  if (record.reuse) lines.push(`跨版本复用：${reuseSummaryLine(record.reuse)}`)
  const shown = record.markdown ?? ''
  if (shown) lines.push('', '评论正文（已脱敏）：', shown)
  return lines.join('\n')
}

export { WorkRecordError }
export { classifyComment }
export { openWorkRecordStore } from './store.js'
export { createWorkRecordRecoveryService } from './recovery-service.js'
export { prepareWorkRecord, parseWorkMarker, normalizeBody }
export { NODE_LABELS, ACTION_LABELS, ROLE_DUTIES } from './roles.js'
const PLAN_WRITE_ROLES = new Set(['manager', 'owner', 'execution'])
const PLAN_STATUS_LABELS = {
  none: '暂无计划评论',
  unique: '已定位唯一计划评论',
  created: '已创建唯一计划评论并读回核实',
  updated: '已更新唯一计划评论并读回核实',
  merged: '已合并外部更新并写回核实',
  unchanged: '计划内容未变，已幂等跳过写入',
  deferred: 'GitHub 暂不可用，已暂存待同步（可继续不受影响工作）',
  waiting: '首次需求或可靠计划不可读，必须等待恢复',
  'offline-cached': 'GitHub 暂不可读，已返回本地已核实缓存计划（不得盲覆盖远端）',
  conflict: '计划冲突或缺少旧摘要，已保留双方依据，未覆盖写入',
  ambiguous: '检测到多条、损坏或无标记疑似计划评论，须先核对',
  unverified: '写入回执未确认，保留待核实（不重复写入）',
  prohibited: '宿主策略明确禁止写入，未调用 GitHub',
  'needs-decision': '仓库权限、冲突或工单状态不允许自动写入，需人工处理',
}

function mapPlanGitHubError(error) {
  if (error instanceof WorkRecordGitHubError && ['ACCOUNT_ROUTE_MISMATCH', 'REPO_IDENTITY_MISMATCH', 'AUTH_ROUTE_UNSUPPORTED'].includes(error.code)) {
    const code = error.code === 'ACCOUNT_ROUTE_MISMATCH' ? 'WORK_RECORD_ACCOUNT_MISMATCH' : 'WORK_RECORD_ROUTE_MISMATCH'
    throw new WorkRecordError(code, error.code === 'ACCOUNT_ROUTE_MISMATCH' ? 'GitHub 实际登录身份与仓库绑定账号不一致，拒绝操作计划评论。' : '仓库真实身份或凭据路由与绑定不一致，拒绝操作计划评论。')
  }
  throw error
}

function planEffects() {
  return { grantsPermission: false, redispatches: false }
}

function newPlanRecord(ref, auth, preparedPlan, sessionId, now) {
  const spaceId = auth.intake.spaceId
  const workKey = planSyncWorkKey(spaceId, ref.key)
  return {
    workKey, issueKey: ref.key,
    ref: { host: ref.host, owner: ref.owner, repo: ref.repo, number: ref.number, repoKey: ref.repoKey, key: ref.key, url: `https://${ref.host}/${ref.owner}/${ref.repo}/issues/${ref.number}` },
    spaceId, role: auth.role, kind: 'plan', node: 'plan', source: auth.source,
    action: null, receiptId: null,
    title: '执行计划 · ' + ref.owner + '/' + ref.repo + '#' + ref.number,
    summary: preparedPlan?.goal ?? '维护工单唯一执行计划评论',
    tradeoffs: [], version: null, verification: [], evidence: [], nextSteps: [], blockers: [],
    markdown: preparedPlan?.markdown ?? ('### 执行计划\n<!-- ghost-hive-issue-plan v1 issue=' + ref.key + ' -->\n'),
    digest: preparedPlan?.digest ?? null, contentDigest: null, redacted: preparedPlan?.redacted === true,
    origin: recordOrigin(auth, ref, sessionId),
    baseline: null, pendingPlan: null, conflict: null, candidates: [],
    targetOperation: null, targetCommentId: null, preWriteRemoteDigest: null, expectedDigest: null,
    status: 'deferred', gap: null, receipt: null, candidate: null, absenceChecks: 0, baselineCommentIds: [], pendingWrite: false,
    attempts: [], createdAt: now, updatedAt: now, createdBy: sessionId, verifiedAt: null, verifiedBySession: null, unavailableSince: null,
  }
}

function linkedWorkRecordFromPrepared(ref, auth, preparedRecord, sessionId, now) {
  return {
    workKey: preparedRecord.workKey, issueKey: ref.key,
    ref: { host: ref.host, owner: ref.owner, repo: ref.repo, number: ref.number, repoKey: ref.repoKey, key: ref.key, url: `https://${ref.host}/${ref.owner}/${ref.repo}/issues/${ref.number}` },
    spaceId: auth.intake.spaceId, role: auth.role, kind: 'note', node: defaultNodeFor(auth.role, 'note'), source: auth.source,
    action: null, receiptId: null, planLinked: true, category: preparedRecord.category,
    title: preparedRecord.title, summary: preparedRecord.summary, tradeoffs: [], version: null,
    verification: [], evidence: preparedRecord.evidence ?? [], nextSteps: [], blockers: preparedRecord.blocker ? [preparedRecord.blocker] : [],
    markdown: preparedRecord.markdown, digest: preparedRecord.digest, contentDigest: preparedRecord.contentDigest, redacted: preparedRecord.redacted,
    origin: recordOrigin(auth, ref, sessionId),
    status: 'deferred', gap: null, receipt: null, candidate: null, absenceChecks: 0, baselineCommentIds: [], pendingWrite: false,
    attempts: [], createdAt: now, updatedAt: now, createdBy: sessionId, verifiedAt: null, verifiedBySession: null, unavailableSince: null,
  }
}

function saveLinkedDeferredRecord(options, ref, auth, preparedRecord, sessionId, now, gap) {
  if (!options.workStore || !preparedRecord) return null
  const existing = options.workStore.get(ref.key, preparedRecord.workKey)
  if (existing && (existing.status === 'verified' || hasUncertainWrite(existing))) return existing
  const record = existing ?? linkedWorkRecordFromPrepared(ref, auth, preparedRecord, sessionId, now)
  touch(record, now, { status: 'deferred', unavailableSince: record.unavailableSince ?? now, gap })
  options.workStore.save(record)
  return record
}

function linkedRecordResult(delivery, preparedRecord) {
  if (!delivery) return null
  const record = delivery.record ?? {}
  const status = delivery.verified && delivery.wrote ? 'created' : (delivery.verified && delivery.reused ? 'reused' : delivery.status)
  return {
    status,
    wrote: delivery.wrote === true,
    verified: delivery.verified === true,
    workKey: delivery.workKey ?? preparedRecord?.workKey ?? record.workKey,
    category: preparedRecord?.category ?? record.category ?? null,
    redacted: delivery.redacted === true,
    url: record.receipt?.url ?? null,
    gap: delivery.gap ?? null,
  }
}

function planBaselineOf(comment, plan, at) {
  if (!comment || !plan || !Array.isArray(plan.steps) || plan.steps.length === 0) return null
  return {
    comment: { rawId: comment.rawId ?? null, url: comment.url ?? null, author: comment.author ?? null, digest: comment.digest },
    plan: structuredClone(plan),
    updatedAt: at,
  }
}

function canWritePlanOffline(options, ref, sessionId) {
  try {
    const auth = authorize(options, ref, sessionId, { forWrite: true })
    return PLAN_WRITE_ROLES.has(auth.role)
  } catch { return false }
}

/** Persist a read-only verified plan baseline only when no pending/conflicted record exists. */
function cacheVerifiedPlanBaseline(options, ref, auth, sessionId, result) {
  if (!options.workStore || result.status !== 'unique' || !result.plan?.valid || !result.comment?.digest) return
  const key = planSyncWorkKey(auth.intake.spaceId, ref.key)
  const existing = options.workStore.get(ref.key, key)
  if (existing && existing.status !== 'verified') return
  const at = new Date().toISOString()
  const basePlan = { goal: result.plan.goal ?? undefined, explicitOrder: result.plan.explicitOrder?.length ? result.plan.explicitOrder : undefined, note: result.plan.note ?? undefined, steps: result.plan.steps }
  const rendered = prepareIssuePlan(ref, basePlan)
  const record = existing ?? newPlanRecord(ref, auth, rendered, sessionId, at)
  touch(record, at, {
    status: 'verified', gap: null, conflict: null, candidates: [], pendingWrite: false, pendingPlan: null, unavailableSince: null,
    markdown: rendered.markdown, digest: rendered.digest,
    baseline: planBaselineOf(result.comment, rendered, at),
    verifiedAt: record.verifiedAt ?? at,
  })
  options.workStore.save(record)
}

/** Managed public entry: read and parse the unique plan comment with host-bound auth. */
export async function executeReadIssuePlan(options) {
  const sessionId = requireSession(options.agent)
  const ref = parseWorkReference(options.reference)
  const initialAuth = authorize(options, ref, sessionId, { forWrite: false })
  const ghOptions = {
    exec: options.exec, env: options.env ?? process.env, ghPath: options.ghPath ?? 'gh',
    repoPath: initialAuth.route.repoPath, expectedLogin: initialAuth.route.expectedLogin,
    originUrl: options.originUrl ?? null, ref, signal: options.signal ?? null,
  }
  return withIssueLock(ref.key, async () => {
    const auth = authorize(options, ref, sessionId, { forWrite: false })
    let loaded
    try { loaded = await readIssueWithViewer(ghOptions) }
    catch (error) {
      if (error instanceof WorkRecordGitHubError && ['ACCOUNT_ROUTE_MISMATCH', 'REPO_IDENTITY_MISMATCH', 'AUTH_ROUTE_UNSUPPORTED'].includes(error.code)) {
        mapPlanGitHubError(error)
      }
      if (error instanceof WorkRecordGitHubError && error.transient !== false) {
        const key = planSyncWorkKey(auth.intake.spaceId, ref.key)
        const existing = options.workStore?.get?.(ref.key, key) ?? null
        if (hasReliablePlanBaseline(existing)) {
          return {
            status: 'offline-cached', cached: true, waiting: false,
            canContinue: canWritePlanOffline(options, ref, sessionId),
            wrote: false, verified: false, ref, role: auth.role, viewer: null,
            comment: existing.baseline.comment, plan: existing.baseline.plan,
            candidates: [], gap: gapOf('github-unavailable', 'GitHub 暂不可读，已返回本地已核实缓存计划；不可用于盲目覆盖远端。'),
            reason: 'GitHub 暂不可读，已返回本地已核实缓存计划；恢复后须先重读或合并。',
            effects: planEffects(),
          }
        }
        return {
          status: 'waiting', cached: false, waiting: true, canContinue: false,
          wrote: false, verified: false, ref, role: auth.role, viewer: null,
          comment: null, plan: null, candidates: [],
          gap: gapOf('requirement-unreadable', '首次需求或可靠计划尚不可读，必须等待 GitHub 恢复后再规划或实施。'),
          reason: '首次需求或计划不可读，必须等待，不得继续实施或盲写。',
          effects: planEffects(),
        }
      }
      throw error
    }
    const result = await readIssuePlan({
      ...ghOptions,
      reference: ref.key,
      preflight: { viewer: loaded.viewer, cleanEnv: loaded.env, issue: loaded.issue },
    })
    cacheVerifiedPlanBaseline(options, ref, auth, sessionId, result)
    const stageReadiness = options.workStore
      ? evaluateStageReadiness({ workStore: options.workStore, references: [ref.key], spaceId: auth.intake.spaceId, stage: 'close', intakeLookup: options.intakeLookup ?? null })
      : null
    return { ...result, ...(stageReadiness && stageReadiness.status !== 'none' ? { stageReadiness } : {}), role: auth.role, wrote: false, effects: planEffects() }
  })
}

function finalizePlanConflict(options, record, now, result) {
  if (!options.workStore || !record) return
  touch(record, now(), {
    status: 'needs-decision',
    pendingWrite: false,
    gap: gapOf('plan-conflict', result.reason || '计划存在冲突，已保留双方依据，未覆盖远端。'),
    conflict: {
      baseDigest: record.pendingPlan?.baseDigest ?? record.baseline?.comment?.digest ?? null,
      remoteDigest: result.comment?.digest ?? null,
      remoteUrl: result.comment?.url ?? null,
      remoteAuthor: result.comment?.author ?? null,
      localDigest: result.local?.digest ?? record.expectedDigest ?? null,
      conflicts: result.conflicts ?? [],
      base: result.base ?? record.pendingPlan?.basePlan ?? record.baseline?.plan ?? null,
      local: result.local ?? record.pendingPlan?.plan ?? null,
      remote: result.remote ?? null,
    },
  })
  options.workStore.save(record)
}

function finalizePlanAmbiguous(options, record, now, candidates, reason) {
  if (!options.workStore || !record) return
  touch(record, now(), {
    status: 'needs-decision',
    pendingWrite: false,
    candidates: candidates ?? [],
    gap: gapOf('plan-ambiguous', reason || '检测到多条、损坏或无标记疑似计划评论，须先核对。'),
  })
  options.workStore.save(record)
}

function finalizePlanVerified(options, record, now, sessionId, viewer, comment, plan) {
  if (!options.workStore || !record) return
  const at = now()
  const prevDigest = record.baseline?.comment?.digest ?? null
  const priorBaselineDigests = [
    ...(Array.isArray(record.priorBaselineDigests) ? record.priorBaselineDigests : []),
    ...(prevDigest ? [prevDigest] : []),
  ].filter((d, i, arr) => typeof d === 'string' && d && d !== comment.digest && arr.indexOf(d) === i).slice(-16)
  touch(record, at, {
    status: 'verified',
    gap: null, conflict: null, candidates: [], pendingWrite: false, pendingPlan: null,
    targetOperation: null, targetCommentId: null, preWriteRemoteDigest: null, expectedDigest: null,
    absenceChecks: 0, unavailableSince: null,
    markdown: plan.markdown, digest: plan.digest,
    baseline: planBaselineOf(comment, plan, at),
    priorBaselineDigests,
    receipt: { url: comment.url, commentId: comment.rawId, authorLogin: comment.author ?? viewer, receivedAt: at },
    verifiedAt: at, verifiedBySession: sessionId,
  })
  options.workStore.save(record)
}

async function reconcilePlanParticipants({ options, ref, record, comment, plan, now }) {
  if (!options.workStore || !hasPendingParticipantReports(record)) return null
  if (!options.participationStore && typeof options.reconcileParticipants !== 'function') return null
  const reconciler = typeof options.reconcileParticipants === 'function'
    ? options.reconcileParticipants
    : (await import('../participation.js')).reconcileConfirmedParticipantReports
  const outcome = await reconciler({
    participationStore: options.participationStore,
    ref,
    spaceId: record.spaceId,
    pendingReports: record.pendingParticipantReports,
    comment,
    plan,
    now,
    onParticipationConfirmed: options.onParticipationConfirmed ?? null,
    logger: options.logger ?? null,
  })
  if (!outcome) return null
  const nextRemaining = Array.isArray(outcome.remaining) ? outcome.remaining : []
  if (nextRemaining.length !== record.pendingParticipantReports.length) {
    const fresh = options.workStore.get(ref.key, record.workKey) ?? record
    if (nextRemaining.length === 0) delete fresh.pendingParticipantReports
    else fresh.pendingParticipantReports = nextRemaining
    fresh.updatedAt = now()
    options.workStore.save(fresh)
    if (nextRemaining.length === 0) delete record.pendingParticipantReports
    else record.pendingParticipantReports = nextRemaining
  }
  return outcome
}

function deferPlanOffline(options, record, now, message) {
  const at = now()
  const since = typeof record.unavailableSince === 'string' ? record.unavailableSince : at
  const elapsed = Date.parse(at) - Date.parse(since)
  if (Number.isFinite(elapsed) && elapsed >= unavailableWaitMs(options)) {
    touch(record, at, {
      status: 'needs-decision', unavailableSince: since,
      gap: gapOf('github-unavailable-long', 'GitHub 持续不可用且已超过等待上限，计划更新未写入；已集中转用户待决，保留本地成果等待恢复。'),
    })
    options.workStore.save(record)
    return { escalated: true, record }
  }
  touch(record, at, { status: 'deferred', unavailableSince: since, gap: gapOf('github-unavailable', message) })
  options.workStore.save(record)
  return { escalated: false, record }
}

/**
 * Check remote snapshot for an already-sent uncertain plan write before any retry (#211 + #251).
 * Returns a finalized result when resolved/blocked, or null when absent twice and safe to retry.
 */
async function reconcilePendingPlanWrite({ options, ref, record, preflight, viewer, now, sessionId }) {
  const located = locatePlanComment(preflight.issue.comments, ref)
  if (record.targetOperation === 'create' || !record.targetCommentId) {
    if (located.status === 'unique' && located.comment.digest === record.expectedDigest && authorMatches(located.comment, viewer)) {
      const commentMeta = { rawId: located.comment.rawId, url: located.comment.url, author: located.comment.author, digest: located.comment.digest }
      const readbackPlan = parseIssuePlan(sanitizeReadbackBody(located.comment.body).text, ref.key)
      const plan = readbackPlan?.valid ? readbackPlan : (record.pendingPlan?.plan ?? readbackPlan)
      finalizePlanVerified(options, record, now, sessionId, viewer, commentMeta, { ...plan, markdown: located.comment.body, digest: located.comment.digest })
      const participationReconciliation = await reconcilePlanParticipants({ options, ref, record, comment: commentMeta, plan: readbackPlan, now })
      return { status: 'verified', wrote: false, verified: true, reused: true, ref, viewer, comment: commentMeta, plan, record: null, ...(participationReconciliation ? { participationReconciliation } : {}), reason: '读回已确认此前回执丢失的计划评论已落库，未重复新建。' }
    }
  } else {
    if (located.status === 'unique' && Number(located.comment.rawId) === Number(record.targetCommentId) && located.comment.digest === record.expectedDigest) {
      const commentMeta = { rawId: located.comment.rawId, url: located.comment.url, author: located.comment.author, digest: located.comment.digest }
      const readbackPlan = parseIssuePlan(sanitizeReadbackBody(located.comment.body).text, ref.key)
      const plan = readbackPlan?.valid ? readbackPlan : (record.pendingPlan?.plan ?? readbackPlan)
      finalizePlanVerified(options, record, now, sessionId, viewer, commentMeta, { ...plan, markdown: located.comment.body, digest: located.comment.digest })
      const participationReconciliation = await reconcilePlanParticipants({ options, ref, record, comment: commentMeta, plan: readbackPlan, now })
      return { status: 'verified', wrote: false, verified: true, reused: true, ref, viewer, comment: commentMeta, plan, record: null, ...(participationReconciliation ? { participationReconciliation } : {}), reason: '读回已确认此前回执丢失的计划更新已落库，未重复写入。' }
    }
    if (located.status === 'unique' && Number(located.comment.rawId) === Number(record.targetCommentId)
      && record.preWriteRemoteDigest && located.comment.digest !== record.preWriteRemoteDigest) {
      const commentMeta = { rawId: located.comment.rawId, url: located.comment.url, author: located.comment.author, digest: located.comment.digest }
      const remoteParsed = sanitizeReadbackBody(located.comment.body)
      const conflictRes = {
        status: 'conflict', wrote: false, verified: false, ref, viewer, comment: commentMeta,
        remote: parseIssuePlan(remoteParsed.text, ref.key), local: record.pendingPlan?.plan ?? null,
        base: record.pendingPlan?.basePlan ?? record.baseline?.plan ?? null,
        conflicts: [{ scope: 'plan', field: 'concurrent-during-unconfirmed-write', reason: '写入回执不明期间远端计划又发生外部变更，已保留双方依据。' }],
        reason: '更新回执不明期间远端计划发生外部变更，已保留双方依据，未覆盖远端。', record: null,
      }
      finalizePlanConflict(options, record, now, conflictRes)
      return conflictRes
    }
  }
  if (located.status === 'ambiguous') {
    finalizePlanAmbiguous(options, record, now, located.candidates, located.reason)
    return { status: 'ambiguous', wrote: false, verified: false, ref, viewer, candidates: located.candidates, reason: located.reason, comment: null, plan: null, record: null }
  }
  if (record.targetOperation === 'update' && located.status === 'none') {
    const conflictRes = {
      status: 'conflict', wrote: false, verified: false, ref, viewer, comment: null,
      remote: null, local: record.pendingPlan?.plan ?? null, base: record.pendingPlan?.basePlan ?? record.baseline?.plan ?? null,
      conflicts: [{ scope: 'plan', field: 'target-comment-missing', reason: '原计划评论已不在远端，禁止擅自新建第二份。' }],
      reason: '原计划评论已不在远端，保留待决，不擅自新建。', record: null,
    }
    finalizePlanConflict(options, record, now, conflictRes)
    return conflictRes
  }
  if ((record.absenceChecks ?? 0) < 1) {
    touch(record, now(), {
      status: 'unverified', pendingWrite: true, absenceChecks: (record.absenceChecks ?? 0) + 1,
      gap: gapOf('write-failed-awaiting-confirmation', '尚未取得计划写入回执，也还没有连续两次确认未落库；本次仅记录缺席观察，不补写。'),
    })
    options.workStore.save(record)
    return { status: 'unverified', wrote: false, verified: false, reused: true, ref, viewer, comment: null, plan: record.pendingPlan?.plan ?? null, reason: record.gap.message, record: null }
  }
  return null
}


function buildPlanWriteHooks({ options, record, now, sessionId, viewer, actor = null }) {
  if (!options.workStore || !record) return {}
  return {
    onBeforeWrite: async ({ operation, targetCommentId, preWriteRemoteDigest, expectedDigest, markdown, baselineCommentIds }) => {
      const at = now()
      touch(record, at, {
        status: 'writing', pendingWrite: true, gap: null,
        targetOperation: operation, targetCommentId, preWriteRemoteDigest, expectedDigest,
        markdown, digest: expectedDigest, baselineCommentIds, absenceChecks: 0,
      })
      record.attempts = [...(record.attempts ?? []).slice(-19), { at, sessionId, actor: actor?.system === true ? 'host-auto' : 'session', outcome: 'pending' }]
      options.workStore.save(record)
    },
    onWriteOutcome: async ({ outcome, wrote, readSucceeded, candidates, reason, comment, plan }) => {
      const at = now()
      if (record.attempts?.length) record.attempts[record.attempts.length - 1].outcome = outcome
      if (outcome === 'verified') {
        finalizePlanVerified(options, record, now, sessionId, viewer, comment, plan)
      } else if (outcome === 'ambiguous') {
        finalizePlanAmbiguous(options, record, now, candidates, reason)
      } else {
        touch(record, at, {
          status: 'unverified', pendingWrite: true,
          absenceChecks: readSucceeded ? (wrote ? 0 : 1) : 0,
          gap: gapOf(readSucceeded ? 'write-failed-confirmed-absent' : 'receipt-unconfirmed', readSucceeded
            ? '计划写入失败；即时读回未确认新内容。保留待核实，下次先再次核实缺席后才补写。'
            : '计划写入回执不明且读回暂不可用；保留待核实，恢复后先查重，不重复写入。'),
        })
        options.workStore.save(record)
      }
    },
  }
}

async function deliverPlanSync({ options, ref, auth, actor, record, preflight, ghOptions, planInput, basePlan, expectedCommentDigest, action, preparedRecord, policy, now }) {
  const sessionId = actor?.sessionId ?? null
  if (record && hasUncertainWrite(record)) {
    const checked = await reconcilePendingPlanWrite({ options, ref, record, preflight, viewer: preflight.viewer, now, sessionId })
    if (checked) return { ...checked, workKey: record.workKey, role: auth.role, effects: planEffects() }
  }
  const normalizedExpectedDigest = typeof expectedCommentDigest === 'string' && expectedCommentDigest.trim() !== ''
    ? expectedCommentDigest.trim().toLowerCase()
    : null
  const trustedDigests = hasReliablePlanBaseline(record)
    ? new Set([record.baseline.comment.digest, ...(Array.isArray(record.priorBaselineDigests) ? record.priorBaselineDigests : [])])
    : new Set()
  if (options.workStore && hasReliablePlanBaseline(record) && basePlan && normalizedExpectedDigest && !trustedDigests.has(normalizedExpectedDigest)) {
    const located = locatePlanComment(preflight.issue.comments, ref)
    if (located.status === 'unique' && located.comment.digest !== normalizedExpectedDigest) {
      const remoteMeta = { rawId: located.comment.rawId, url: located.comment.url, author: located.comment.author, digest: located.comment.digest }
      const conflictRes = {
        status: 'conflict', wrote: false, verified: false, ref, viewer: preflight.viewer,
        comment: remoteMeta,
        remote: parseIssuePlan(sanitizeReadbackBody(located.comment.body).text, ref.key),
        local: prepareIssuePlan(ref, planInput),
        base: basePlan,
        conflicts: [{ scope: 'plan', field: 'trusted-baseline-mismatch', expectedDigest: normalizedExpectedDigest, trustedDigest: record.baseline.comment.digest, reason: '三方合并声明的摘要与本地已核实可信基线摘要不一致。' }],
        reason: '三方合并声明的摘要与本地已核实可信基线不一致，已保留双方依据，拒绝自动合并覆盖。',
        record: null,
      }
      finalizePlanConflict(options, record, now, conflictRes)
      return { ...conflictRes, workKey: record.workKey, role: auth.role, effects: planEffects() }
    }
  }

  const previousBaselinePlan = hasReliablePlanBaseline(record) ? structuredClone(record.baseline.plan) : null
  const previousBaselineDigest = record?.baseline?.comment?.digest ?? null
  const hooks = buildPlanWriteHooks({ options, record, now, sessionId, viewer: preflight.viewer, actor })

  const result = await syncIssuePlan({
    ...ghOptions,
    reference: ref.key,
    action,
    plan: planInput,
    record: options.workStore ? null : preparedRecord,
    basePlan,
    expectedCommentDigest,
    preflight: { viewer: preflight.viewer, cleanEnv: preflight.env, issue: preflight.issue },
    ...hooks,
  })

  let coordinationChange = null
  if (result.verified === true && result.status !== 'unchanged' && result.comment) {
    const prevFp = previousBaselinePlan ? planDivisionFingerprint(previousBaselinePlan) : null
    const nextFp = result.plan ? planDivisionFingerprint(result.plan) : null
    const divisionChanged = planDivisionChanged(previousBaselinePlan, result.plan)
    coordinationChange = {
      spaceId: auth.intake.spaceId,
      issueKey: ref.key,
      commentId: result.comment.rawId != null ? String(result.comment.rawId) : null,
      commentUrl: result.comment.url ?? null,
      planDigest: result.comment.digest ?? null,
      previousPlanDigest: previousBaselineDigest,
      divisionFingerprint: nextFp,
      previousDivisionFingerprint: prevFp,
      divisionChanged,
      wrote: result.wrote === true,
    }
    if (divisionChanged && typeof options.issueCoordination?.notifyLocalPlanChange === 'function') {
      try { await options.issueCoordination.notifyLocalPlanChange(coordinationChange) } catch { /* notification failure never undoes verified plan write */ }
    }
  }

  let participationReconciliation = null
  if (options.workStore && record) {
    if (result.status === 'unchanged') {
      finalizePlanVerified(options, record, now, sessionId, preflight.viewer, result.comment, result.plan)
      participationReconciliation = await reconcilePlanParticipants({ options, ref, record, comment: result.comment, plan: result.plan, now })
    } else if (result.verified === true) {
      participationReconciliation = await reconcilePlanParticipants({ options, ref, record, comment: result.comment, plan: result.plan, now })
    } else if (result.status === 'conflict') {
      finalizePlanConflict(options, record, now, result)
    } else if (result.status === 'ambiguous') {
      finalizePlanAmbiguous(options, record, now, result.candidates, result.reason)
    }
  }

  let linked = result.record ?? null
  if (options.workStore && preparedRecord && result.verified === true) {
    const rec = options.workStore.get(ref.key, preparedRecord.workKey) ?? linkedWorkRecordFromPrepared(ref, auth, preparedRecord, sessionId, now())
    const delivery = await deliverRecord({ options, ref, actor, record: rec, ghOptions, policy, now })
    linked = linkedRecordResult(delivery, preparedRecord)
  }

  const stageReadiness = options.workStore
    ? evaluateStageReadiness({ workStore: options.workStore, references: [ref.key], spaceId: auth.intake.spaceId, stage: 'close', intakeLookup: options.intakeLookup ?? null })
    : null
  return {
    ...result,
    verified: result.verified === true && (!linked || linked.verified === true),
    wrote: result.wrote === true || linked?.wrote === true,
    record: linked,
    ...(coordinationChange ? { coordinationChange } : {}),
    ...(participationReconciliation ? { participationReconciliation } : {}),
    workKey: record?.workKey ?? null,
    ...(stageReadiness && stageReadiness.status !== 'none' ? { stageReadiness } : {}),
    role: auth.role,
    effects: planEffects(),
  }
}

async function recoverPlanRecord({ options, ref, actor, record, auth, policy, now }) {
  const prohibited = !record.receipt ? matchProhibition(policy, ref) : null
  if (prohibited && !hasUncertainWrite(record)) {
    const message = prohibited.reason || '该工单/仓库/全局策略明确禁止写入计划评论，未写入。'
    touch(record, now(), { status: 'prohibited', gap: gapOf('explicit-prohibition', message) })
    options.workStore.save(record)
    return { status: 'prohibited', wrote: false, verified: false, workKey: record.workKey, ref, gap: record.gap, record: null, effects: planEffects() }
  }
  const ghOptions = ghOptionsFor(options, ref, auth)
  let preflight
  try { preflight = await readGitHubForRecord(ghOptions) }
  catch (error) {
    if (error instanceof WorkRecordGitHubError && ['ACCOUNT_ROUTE_MISMATCH', 'REPO_IDENTITY_MISMATCH', 'AUTH_ROUTE_UNSUPPORTED'].includes(error.code)) {
      mapPlanGitHubError(error)
    }
    if (hasUncertainWrite(record)) {
      touch(record, now(), { status: 'unverified', gap: gapOf('github-unavailable', 'GitHub 读回暂不可用，保留计划待核实，不重复写入。') })
      options.workStore.save(record)
      return { status: 'unverified', wrote: false, verified: false, workKey: record.workKey, ref, gap: record.gap, record: null, effects: planEffects() }
    }
    const deferred = deferPlanOffline(options, record, now, 'GitHub 恢复预检暂不可用，保留计划待同步。')
    return { status: deferred.record.status, wrote: false, verified: false, canContinue: !deferred.escalated, workKey: record.workKey, ref, gap: deferred.record.gap, record: null, effects: planEffects() }
  }
  const permissionGap = gapForPermission(preflight.repo, preflight.issue, ref)
  if (permissionGap && !hasUncertainWrite(record)) {
    touch(record, now(), { status: 'needs-decision', gap: permissionGap })
    options.workStore.save(record)
    return { status: 'needs-decision', wrote: false, verified: false, workKey: record.workKey, ref, gap: permissionGap, record: null, effects: planEffects() }
  }
  const pending = record.pendingPlan
  if (!pending?.plan) {
    if (hasUncertainWrite(record)) {
      const checked = await reconcilePendingPlanWrite({ options, ref, record, preflight, viewer: preflight.viewer, now, sessionId: actor?.sessionId ?? null })
      if (checked) return { ...checked, workKey: record.workKey, effects: planEffects() }
    }
    return null
  }
  return deliverPlanSync({
    options, ref, auth, actor, record, preflight, ghOptions,
    planInput: pending.plan,
    basePlan: pending.basePlan ?? record.baseline?.plan ?? null,
    expectedCommentDigest: pending.baseDigest ?? record.baseline?.comment?.digest ?? null,
    action: pending.action ?? 'sync',
    preparedRecord: null,
    policy,
    now,
  })
}

/** Managed public entry: create, update or 3-way-merge the unique plan comment under host role/account/policy checks. */
export async function executeSyncIssuePlan(options) {
  const sessionId = requireSession(options.agent)
  const ref = parseWorkReference(options.reference)
  const policy = normalizePolicy(options.policy)
  if (options.workStore) unavailableWaitMs(options)
  const action = options.action === undefined || options.action === null || options.action === '' ? 'sync' : String(options.action).trim().toLowerCase()
  if (!['sync', 'create', 'update'].includes(action)) {
    throw new IssuePlanError('PLAN_ACTION_INVALID', '计划操作只接受 create、update 或 sync。')
  }
  const initialAuth = authorize(options, ref, sessionId, { forWrite: true })
  if (!PLAN_WRITE_ROLES.has(initialAuth.role)) {
    throw new WorkRecordError('WORK_RECORD_ROLE_DUTY', `角色「${ROLE_LABELS[initialAuth.role] ?? initialAuth.role}」不能创建或更新执行计划评论。`)
  }
  // Validate structured plan and record before touching GitHub.
  const preparedPlan = prepareIssuePlan(ref, options.plan)
  const preparedRecord = options.record ? preparePlanWorkRecord(ref, options.record) : null
  const actor = { sessionId, requestedRole: null, trustedActor: null, actionReceipt: false }
  const now = () => new Date().toISOString()

  return withIssueLock(ref.key, async () => {
    const auth = authorize(options, ref, sessionId, { forWrite: true })
    if (!PLAN_WRITE_ROLES.has(auth.role)) {
      throw new WorkRecordError('WORK_RECORD_ROLE_DUTY', `角色「${ROLE_LABELS[auth.role] ?? auth.role}」不能创建或更新执行计划评论。`)
    }
    const planKey = planSyncWorkKey(auth.intake.spaceId, ref.key)
    const existing = options.workStore?.get?.(ref.key, planKey) ?? null
    const prohibited = matchProhibition(policy, ref)
    if (prohibited && !hasUncertainWrite(existing ?? {})) {
      const gap = gapOf('explicit-prohibition', prohibited.reason || '该工单/仓库/全局策略明确禁止写入计划评论，未写入。')
      if (options.workStore) {
        const record = existing ?? newPlanRecord(ref, auth, preparedPlan, sessionId, now())
        touch(record, now(), { status: 'prohibited', gap, pendingWrite: false })
        options.workStore.save(record)
      }
      return {
        status: 'prohibited', wrote: false, verified: false, ref, role: auth.role,
        gap, comment: null, plan: null, record: null, effects: planEffects(),
      }
    }
    const ghOptions = {
      exec: options.exec, env: options.env ?? process.env, ghPath: options.ghPath ?? 'gh',
      repoPath: auth.route.repoPath, expectedLogin: auth.route.expectedLogin,
      originUrl: options.originUrl ?? null, ref, signal: options.signal ?? null,
    }
    let preflight
    try { preflight = await readGitHubForRecord(ghOptions) }
    catch (error) {
      if (error instanceof WorkRecordGitHubError && ['ACCOUNT_ROUTE_MISMATCH', 'REPO_IDENTITY_MISMATCH', 'AUTH_ROUTE_UNSUPPORTED'].includes(error.code)) {
        mapPlanGitHubError(error)
      }
      if (options.workStore && error instanceof WorkRecordGitHubError && error.transient !== false) {
        if (existing && hasUncertainWrite(existing)) {
          touch(existing, now(), { status: 'unverified', gap: gapOf('github-unavailable', 'GitHub 暂不可用，保留计划待核实，不重复写入。') })
          options.workStore.save(existing)
          return {
            status: 'unverified', wrote: false, verified: false, canContinue: false, workKey: existing.workKey,
            ref, role: auth.role, gap: existing.gap, comment: existing.baseline?.comment ?? null, plan: preparedPlan, record: null, effects: planEffects(),
          }
        }
        if (!hasReliablePlanBaseline(existing)) {
          return {
            status: 'waiting', waiting: true, canContinue: false, wrote: false, verified: false,
            ref, role: auth.role, gap: gapOf('requirement-unreadable', '首次需求或可靠计划尚未读到，GitHub 不可用时必须等待，不得继续实施或盲写。'),
            reason: '首次需求或可靠计划不可读，必须等待，不得继续或盲写。',
            comment: null, plan: null, record: null, effects: planEffects(),
          }
        }
        const at = now()
        const baseDigest = options.expectedCommentDigest ?? existing.baseline.comment.digest
        const basePlan = options.basePlan ?? existing.baseline.plan
        existing.pendingPlan = { action, plan: preparedPlan, baseDigest, basePlan }
        existing.markdown = preparedPlan.markdown
        existing.digest = preparedPlan.digest
        existing.origin = recordOrigin(auth, ref, sessionId)
        const deferred = deferPlanOffline(options, existing, now, 'GitHub 暂不可写，已基于可靠计划与有效授权暂存待同步记录，不受影响工作可继续。')
        const linked = preparedRecord
          ? saveLinkedDeferredRecord(options, ref, auth, preparedRecord, sessionId, at, deferred.record.gap)
          : null
        return {
          status: deferred.record.status, wrote: false, verified: false, canContinue: !deferred.escalated,
          workKey: existing.workKey, ref, role: auth.role, gap: deferred.record.gap,
          comment: existing.baseline.comment, plan: preparedPlan,
          record: linked ? { status: linked.status, wrote: false, verified: false, workKey: linked.workKey, category: preparedRecord.category, redacted: linked.redacted, url: null } : null,
          effects: planEffects(),
        }
      }
      mapPlanGitHubError(error)
    }
    const permissionGap = gapForPermission(preflight.repo, preflight.issue, ref)
    if (permissionGap && !hasUncertainWrite(existing ?? {})) {
      if (options.workStore) {
        const record = existing ?? newPlanRecord(ref, auth, preparedPlan, sessionId, now())
        touch(record, now(), { status: 'needs-decision', gap: permissionGap, pendingWrite: false })
        options.workStore.save(record)
      }
      return {
        status: 'needs-decision', wrote: false, verified: false, ref, role: auth.role, viewer: preflight.viewer,
        gap: permissionGap, comment: null, plan: null, record: null, effects: planEffects(),
      }
    }
    // Re-check local auth/route/account right before delegating to the writer.
    const lateAuth = authorize(options, ref, sessionId, { forWrite: true })
    if (!PLAN_WRITE_ROLES.has(lateAuth.role)) {
      throw new WorkRecordError('WORK_RECORD_ROLE_DUTY', `角色「${ROLE_LABELS[lateAuth.role] ?? lateAuth.role}」不能创建或更新执行计划评论。`)
    }
    if (canonicalPath(lateAuth.route.repoPath) !== canonicalPath(ghOptions.repoPath)) {
      throw new WorkRecordError('WORK_RECORD_ROUTE_MISMATCH', '写前复核发现工作区/执行工作树路由已改变，未写入计划评论。')
    }
    if (lateAuth.route.expectedLogin.toLowerCase() !== preflight.viewer.toLowerCase()) {
      throw new WorkRecordError('WORK_RECORD_ACCOUNT_MISMATCH', '写前复核发现 GitHub 登录身份与绑定账号不一致，未写入计划评论。')
    }
    const record = options.workStore ? (existing ?? newPlanRecord(ref, lateAuth, preparedPlan, sessionId, now())) : null
    if (record && !hasUncertainWrite(record)) {
      record.pendingPlan = {
        action,
        plan: preparedPlan,
        baseDigest: options.expectedCommentDigest ?? record.baseline?.comment?.digest ?? null,
        basePlan: options.basePlan ?? null,
      }
    }
    return deliverPlanSync({
      options, ref, auth: lateAuth, actor, record, preflight, ghOptions,
      planInput: options.plan,
      basePlan: options.basePlan ?? null,
      expectedCommentDigest: options.expectedCommentDigest ?? null,
      action,
      preparedRecord,
      policy,
      now,
    })
  })
}

export function renderIssuePlanResult(value) {
  const refKey = value?.ref ? `${value.ref.owner}/${value.ref.repo}#${value.ref.number}` : ''
  const lines = [`${PLAN_STATUS_LABELS[value?.status] ?? value?.status ?? '未知'}：${refKey}`]
  if (value?.comment?.url) lines.push(`计划评论：${value.comment.url}${value.comment.digest ? ' · 摘要 ' + value.comment.digest : ''}`)
  if (value?.wrote !== undefined) lines.push(`本次写入：${value.wrote ? '是' : '否'} · 已读回核实：${value.verified ? '是' : '否'}`)
  if (value?.canContinue !== undefined) lines.push(`可继续不受影响工作：${value.canContinue ? '是' : '否'}`)
  if (value?.reason) lines.push(`说明：${value.reason}`)
  if (value?.gap) lines.push(`缺口 [${value.gap.code}]：${value.gap.message}${value.gap.effective === false || value.gap.blocked === true ? '（未写入的口头结论不生效）' : ''}`)
  if (Array.isArray(value?.conflicts) && value.conflicts.length) {
    lines.push('冲突明细（已保留双方依据）：')
    for (const c of value.conflicts) lines.push(`- ${c.stepId ?? c.scope}.${c.field}${c.reason ? '：' + c.reason : ''}`)
  }
  if (Array.isArray(value?.candidates) && value.candidates.length) {
    lines.push('候选评论：')
    for (const item of value.candidates) lines.push(`- ${item.url ?? item.rawId ?? '未知'}（${item.reason}）`)
  }
  if (value?.record) lines.push(`关联工作记录：${value.record.status} · ${value.record.workKey}${value.record.url ? ' · ' + value.record.url : ''}`)
  return lines.join('\n')
}

export {
  withIssueLock,
  normalizePolicy,
  matchProhibition,
  sanitizeRecordText,
  sanitizeReadbackBody,
  hasUncertainWrite,
  newPlanRecord,
  buildPlanWriteHooks,
  deferPlanOffline,
  finalizePlanVerified,
  finalizePlanConflict,
  finalizePlanAmbiguous,
}

const EXECUTOR_SPLIT_CONSTRAINTS = Object.freeze({
  keepParentExecutable: true,
  holdPreserved: true,
  explicitOrderPreserved: true,
  prohibitionsPreserved: true,
  publishAllowed: false,
  deployAllowed: false,
  scopeExpanded: false,
})
function prohibitedSplitResult(ref, role, reason) {
  return {
    status: 'prohibited', wrote: false, verified: false, ref, role,
    reason, gap: gapOf('explicit-prohibition', reason),
    added: [], reused: [], dependencies: [], planSync: null, ownerNotification: null,
    constraints: { ...EXECUTOR_SPLIT_CONSTRAINTS },
  }
}

function blockedSplitByPlanResult(ref, role, block) {
  return {
    status: block.status,
    wrote: false,
    verified: false,
    ref,
    role,
    ...(block.workKey ? { workKey: block.workKey } : {}),
    reason: block.reason,
    gap: block.gap ?? gapOf('plan-conflict', block.reason),
    ...(block.conflict ? { conflict: block.conflict } : {}),
    ...(block.conflicts ? { conflicts: block.conflicts } : {}),
    added: [],
    reused: [],
    dependencies: [],
    planSync: {
      status: block.status,
      wrote: false,
      verified: false,
      url: null,
      reason: block.reason,
      ...(block.workKey ? { workKey: block.workKey } : {}),
      ...(block.conflicts ? { conflicts: block.conflicts } : {}),
    },
    ownerNotification: null,
    constraints: { ...EXECUTOR_SPLIT_CONSTRAINTS },
  }
}

function indexPlanTreeWithAncestors(steps) {
  const byId = new Map()
  const walk = (nodes, ancestors) => {
    for (const node of Array.isArray(nodes) ? nodes : []) {
      if (!node?.id) continue
      const subtreeIds = []
      const collect = list => {
        for (const child of Array.isArray(list) ? list : []) {
          if (!child?.id) continue
          subtreeIds.push(child.id)
          collect(child.children)
        }
      }
      collect(node.children)
      byId.set(node.id, { node, ancestors: [...ancestors], subtreeIds })
      walk(node.children, [...ancestors, node.id])
    }
  }
  walk(steps, [])
  return byId
}

function canonicalPlanNodeSignature(node) {
  if (!node) return null
  return JSON.stringify({
    id: node.id,
    title: node.title ?? '',
    status: node.status ?? null,
    dependsOn: Array.isArray(node.dependsOn) ? [...node.dependsOn] : [],
    owner: node.owner ?? null,
    blocker: node.blocker ?? null,
    reason: node.reason ?? null,
    link: node.link ?? null,
    requirement: node.requirement ?? null,
    stage: node.stage ?? null,
    blockerKind: node.blockerKind ?? null,
    responsibility: node.responsibility ?? null,
    childIds: Array.isArray(node.children) ? node.children.map(c => c?.id ?? null) : [],
  })
}

function collectPendingStepTouches({ basePlan, localPlan, targetStepId }) {
  const baseIdx = indexPlanTreeWithAncestors(basePlan?.steps)
  const localIdx = indexPlanTreeWithAncestors(localPlan?.steps)
  const baseTarget = baseIdx.get(targetStepId) ?? null
  const localTarget = localIdx.get(targetStepId) ?? null
  if (!baseTarget || !localTarget) return [targetStepId]
  const relatedIds = new Set([
    targetStepId,
    ...baseTarget.ancestors,
    ...baseTarget.subtreeIds,
    ...localTarget.ancestors,
    ...localTarget.subtreeIds,
  ])
  const touched = []
  for (const id of relatedIds) {
    if (canonicalPlanNodeSignature(baseIdx.get(id)?.node ?? null) !== canonicalPlanNodeSignature(localIdx.get(id)?.node ?? null)) {
      touched.push(id)
    }
  }
  return touched
}

function pendingParticipantTouchesStep(pendingReports, currentPlan, targetStepId) {
  if (!Array.isArray(pendingReports) || pendingReports.length === 0) return []
  const idx = indexPlanTreeWithAncestors(currentPlan?.steps)
  const target = idx.get(targetStepId) ?? null
  const related = new Set([
    targetStepId,
    ...(target?.ancestors ?? []),
    ...(target?.subtreeIds ?? []),
  ])
  const hit = []
  for (const entry of pendingReports) {
    for (const step of Array.isArray(entry?.steps) ? entry.steps : []) {
      if (step?.id && related.has(step.id) && !hit.includes(step.id)) hit.push(step.id)
    }
  }
  return hit
}

function checkBlockingPlanLedgerState(planRecord) {
  if (!planRecord) return null
  if (hasUncertainWrite(planRecord) || planRecord.status === 'writing' || planRecord.status === 'unverified') {
    return {
      status: 'unverified',
      workKey: planRecord.workKey,
      reason: '存在尚未核实的计划写回记录（' + planRecord.status + '），请先对账核实后再拆单；未创建或关联子单，未覆盖待回填回执。',
      gap: planRecord.gap ?? gapOf('receipt-unconfirmed', '存在尚未核实的计划写回记录。'),
    }
  }
  if (planRecord.status === 'needs-decision') {
    return {
      status: 'needs-decision',
      workKey: planRecord.workKey,
      reason: '当前工单计划存在待决冲突或异常状态，请先核对解决后再拆单；未创建或关联子单，未覆盖冲突依据。',
      gap: planRecord.gap ?? gapOf('plan-conflict', '当前工单计划存在待决冲突。'),
      conflict: planRecord.conflict ?? null,
    }
  }
  return null
}

function evaluateSplitPlanBaseline({ planRecord, currentPlan, locatedComment, stepId }) {
  if (!planRecord) {
    return { ok: true, planRecord: null, basePlanForSync: currentPlan, mergeBase: null, pendingBaseDigest: null, preservePending: false, hasPendingReports: false }
  }
  const hardBlock = checkBlockingPlanLedgerState(planRecord)
  if (hardBlock) return { ok: false, block: hardBlock }
  const hasPendingReports = Array.isArray(planRecord.pendingParticipantReports) && planRecord.pendingParticipantReports.length > 0
  const pendingPlanObj = planRecord.pendingPlan?.plan ?? null
  const hasOfflinePending = planRecord.status === 'deferred' || Boolean(pendingPlanObj) || hasPendingReports
  if (!hasOfflinePending) {
    return { ok: true, planRecord, basePlanForSync: currentPlan, mergeBase: null, pendingBaseDigest: null, preservePending: false, hasPendingReports: false }
  }
  const reportHits = pendingParticipantTouchesStep(planRecord.pendingParticipantReports, currentPlan, stepId)
  if (reportHits.length > 0) {
    return {
      ok: false,
      block: {
        status: 'conflict',
        workKey: planRecord.workKey,
        reason: '存在尚未同步合并的离线参与回报影响本次拆分步骤（' + reportHits.join('、') + '），已保留原离线记录且未创建新子单。',
        gap: gapOf('plan-conflict', '离线参与回报与本次拆单步骤冲突：' + reportHits.join('、')),
        conflicts: reportHits.map(id => ({ scope: 'step', stepId: id, reason: 'pending-participant-report' })),
      },
    }
  }
  if (!pendingPlanObj) {
    return {
      ok: false,
      block: {
        status: 'deferred',
        workKey: planRecord.workKey,
        reason: '存在未同步的离线计划或参与回报但缺少可合并的本地待写计划，已保留原台账且未创建新子单。',
        gap: planRecord.gap ?? gapOf('github-unavailable', '离线计划基线不完整，待恢复同步后重试。'),
      },
    }
  }
  const pendingBaseDigest = planRecord.pendingPlan?.baseDigest ?? planRecord.baseline?.comment?.digest ?? null
  const mergeBase = planRecord.pendingPlan?.basePlan
    ?? (planRecord.baseline?.comment?.digest && planRecord.baseline.comment.digest === pendingBaseDigest ? planRecord.baseline?.plan : null)
    ?? (pendingBaseDigest && locatedComment?.digest === pendingBaseDigest ? currentPlan : null)
  if (!mergeBase) {
    return {
      ok: false,
      block: {
        status: 'deferred',
        workKey: planRecord.workKey,
        reason: '存在离线待补写计划但缺少可信三方合并基线（basePlan），已保留原离线计划且未创建新子单。',
        gap: planRecord.gap ?? gapOf('plan-conflict', '离线计划缺少可信合并基线，请先恢复或核对后再拆单。'),
      },
    }
  }
  const touchedSameStep = collectPendingStepTouches({ basePlan: mergeBase, localPlan: pendingPlanObj, targetStepId: stepId })
  if (touchedSameStep.length > 0) {
    return {
      ok: false,
      block: {
        status: 'conflict',
        workKey: planRecord.workKey,
        reason: '离线待补写计划已改动本次拆分关联步骤（' + touchedSameStep.join('、') + '），存在同一步冲突；已保留离线内容且未创建新子单。',
        gap: gapOf('plan-conflict', '离线计划与本次拆单步骤冲突：' + touchedSameStep.join('、')),
        conflicts: touchedSameStep.map(id => ({ scope: 'step', stepId: id, reason: 'offline-pending-step-conflict' })),
      },
    }
  }
  const mergedPre = mergeIssuePlans(mergeBase, pendingPlanObj, currentPlan)
  if (mergedPre.status !== 'merged' || !mergedPre.merged) {
    return {
      ok: false,
      block: {
        status: 'conflict',
        workKey: planRecord.workKey,
        reason: '离线待补写计划与线上最新计划存在冲突，无法安全合并；已保留双方内容且未创建新子单。',
        gap: gapOf('plan-conflict', '离线待补写计划与线上计划冲突。'),
        conflicts: mergedPre.conflicts ?? [],
      },
    }
  }
  return {
    ok: true,
    planRecord,
    basePlanForSync: {
      ...mergedPre.merged,
      goal: mergedPre.merged.goal ?? null,
      explicitOrder: Array.isArray(mergedPre.merged.explicitOrder) ? mergedPre.merged.explicitOrder : [],
      note: mergedPre.merged.note ?? null,
    },
    mergeBase,
    pendingBaseDigest,
    preservePending: true,
    hasPendingReports,
  }
}

const PRIVILEGE_EXPANSION_RE = /(?:授予|给予|开放|放开|赋予|申请|获得|解锁|解除|绕过|跳过|豁免|放行)\s*(?:发布|部署|上线|生产|合入|合并|PR|审查|独立审查|暂停|禁令|禁止项|权限|扩权|审批)|\b(?:grant|allow|enable|unlock|bypass|skip|lift)\s+(?:publish|deploy|release|production|merge|review|hold|pause|prohibition|permission|scope)\b/i
const NEGATED_PRIVILEGE_PREFIX_RE = /(?:不|不得|不可|不能|未|勿|严禁|禁止|无需|没有|不授予|不开放|不解除|不跳过|不绕过)\s*(?:授予|给予|开放|放开|赋予|申请|获得|解锁|解除|绕过|跳过|豁免|放行|grant|allow|enable|unlock|bypass|skip|lift)/gi

function normalizeSplitText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
}

function analyzePrivilegeExpansion(child) {
  const raw = [child?.title, child?.scope, child?.acceptance, child?.body].filter(v => typeof v === 'string').join('\n')
  const stripped = raw.replace(NEGATED_PRIVILEGE_PREFIX_RE, '')
  const match = PRIVILEGE_EXPANSION_RE.exec(stripped)
  if (match) {
    return { expanded: true, matched: match[0], reason: '子单不能新增产品要求、解除暂停/禁令或授予发布/部署/扩权权限。' }
  }
  return { expanded: false, matched: null, reason: null }
}



function splitDedupeKey(parentKey, stepId, spec) {
  if (typeof spec.dedupeKey === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(spec.dedupeKey.trim())) {
    return spec.dedupeKey.trim().toLowerCase()
  }
  const payload = JSON.stringify({
    parentKey,
    stepId,
    title: normalizeSplitText(spec.title).toLowerCase(),
    scope: normalizeSplitText(spec.scope).toLowerCase(),
  })
  return 'dk-' + crypto.createHash('sha256').update(payload).digest('hex').slice(0, 16)
}

function findPendingSplit(rootRecord, directRecord, parentKey, stepId, dedupeKey) {
  const candidates = [
    ...(Array.isArray(rootRecord?.activity) ? rootRecord.activity : []),
    ...(directRecord && directRecord.id !== rootRecord?.id && Array.isArray(directRecord.activity) ? directRecord.activity : []),
  ]
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const entry = candidates[i]
    if (entry?.type !== 'executor-split-pending') continue
    const d = entry.detail
    if (!d || d.parentKey !== parentKey || d.stepId !== stepId || d.dedupeKey !== dedupeKey) continue
    if (d.stage === 'create-not-sent') return null
    return { ...d, at: entry.at ?? d.intentAt ?? null }
  }
  return null
}

async function findUnlinkedSameRepoMatchesByMarker({ ref, stepId, dedupeKey, intentAt, ghBase, listRepoIssuesPage }) {
  const parsedIntent = typeof intentAt === 'string' ? Date.parse(intentAt) : NaN
  const earliestMs = Number.isFinite(parsedIntent) ? parsedIntent - 10 * 60 * 1000 : null
  const matches = new Map()
  let after = null
  let complete = false
  for (let pageIndex = 0; pageIndex < 10; pageIndex += 1) {
    let page
    try {
      page = await listRepoIssuesPage({ ...ghBase, ref, after, first: 50 })
    } catch (error) {
      const wrapped = new IssueIntakeError('EXECUTOR_SPLIT_RECONCILE_PENDING', '此前建单结果不明，且核对同仓工单失败；状态保持待核实，不可重复创建。')
      wrapped.cause = error
      wrapped.pending = { parentKey: ref.key, stepId, dedupeKey, stage: 'read-failed' }
      throw wrapped
    }
    const items = Array.isArray(page?.items) ? page.items : []
    let reachedBeforeIntent = false
    for (const item of items) {
      if (!item?.key || item.repoKey !== ref.repoKey || item.number === ref.number) continue
      const marker = parseSplitMarker(item.body)
      if (marker && marker.parentKey === ref.key && marker.stepId === stepId && marker.dedupeKey === dedupeKey) {
        matches.set(item.key, item)
      }
      if (earliestMs !== null && typeof item.createdAt === 'string') {
        const createdMs = Date.parse(item.createdAt)
        if (Number.isFinite(createdMs) && createdMs < earliestMs) reachedBeforeIntent = true
      }
    }
    const hasMore = page?.pageInfo?.hasNextPage === true
    const nextCursor = typeof page?.pageInfo?.endCursor === 'string' && page.pageInfo.endCursor ? page.pageInfo.endCursor : null
    if (!hasMore || reachedBeforeIntent) { complete = true; break }
    if (!nextCursor || nextCursor === after) break
    after = nextCursor
  }
  return { matches: [...matches.values()], complete }
}

function assertInheritedStartAuthorization(space, directRecord, rootRecord, intakeStore) {
  const directCheck = verifyStartAuthorization({ space, intake: directRecord, intakeStore })
  if (!directCheck.ok) {
    throw new IssueIntakeError(directCheck.reason ?? 'EXECUTOR_SPLIT_UNAUTHORIZED', directCheck.message ?? '原单开工授权校验未通过，拒绝拆单。')
  }
  if (rootRecord && rootRecord.id !== directRecord?.id) {
    if (rootRecord.scope?.state === 'cancelled' || rootRecord.hold?.active === true || typeof rootRecord.queue?.hold === 'string' || rootRecord.startIntent?.revoked === true) {
      throw new WorkRecordError('WORK_RECORD_AUTHORIZATION_REVOKED', '根单授权已取消、撤销或处于 hold 暂停状态，拒绝拆出子单。')
    }
    const rootCheck = verifyStartAuthorization({ space, intake: rootRecord, intakeStore })
    if (!rootCheck.ok) {
      throw new IssueIntakeError(rootCheck.reason ?? 'EXECUTOR_SPLIT_UNAUTHORIZED', rootCheck.message ?? '根单开工授权校验未通过，拒绝拆单。')
    }
  }
  if (directRecord?.scope?.state === 'cancelled') {
    throw new WorkRecordError('WORK_RECORD_AUTHORIZATION_REVOKED', '原单范围已取消，拒绝拆出子单。')
  }
  return true
}

async function loadAllSameRepoSubIssues({ parentIssue, ref, ghBase, readIssue, readSubIssuesPage }) {
  const refs = new Map()
  for (const sub of Array.isArray(parentIssue?.subIssues) ? parentIssue.subIssues : []) {
    if (sub?.key && sub.repoKey === ref.repoKey) refs.set(sub.key, sub)
  }
  if (parentIssue?.subIssuesTruncated === true) {
    let after = parentIssue.subIssuesPageInfo?.endCursor ?? null
    if (parentIssue.subIssuesPageInfo?.hasNextPage !== true || !after) {
      throw new IssueIntakeError('EXECUTOR_SPLIT_READ_FAILED', '父单子单列表被截断且缺少续页游标，无法确认是否重复，未新建子单。')
    }
    let pages = 0
    while (after) {
      pages += 1
      if (pages > 100) {
        throw new IssueIntakeError('EXECUTOR_SPLIT_READ_FAILED', '父单子单分页超过安全读取上限，无法确认是否重复，未新建子单。')
      }
      let page
      try {
        page = await readSubIssuesPage({ ...ghBase, ref, after, first: 50 })
      } catch (error) {
        const wrapped = new IssueIntakeError('EXECUTOR_SPLIT_READ_FAILED', '读取父单子单分页失败，无法确认是否重复，未新建子单。')
        wrapped.cause = error
        throw wrapped
      }
      for (const sub of Array.isArray(page?.items) ? page.items : []) {
        if (sub?.key && sub.repoKey === ref.repoKey) refs.set(sub.key, sub)
      }
      const nextHasMore = page?.pageInfo?.hasNextPage === true
      const nextCursor = typeof page?.pageInfo?.endCursor === 'string' && page.pageInfo.endCursor ? page.pageInfo.endCursor : null
      if (!nextHasMore) break
      if (!nextCursor || nextCursor === after) {
        throw new IssueIntakeError('EXECUTOR_SPLIT_READ_FAILED', '父单子单分页游标未推进，无法确认是否重复，未新建子单。')
      }
      after = nextCursor
    }
  }
  const details = []
  for (const subKey of refs.keys()) {
    let subRef
    let detail
    try {
      subRef = parseWorkReference(subKey)
      detail = await readIssue({ ...ghBase, ref: subRef })
      if (!detail || typeof detail !== 'object' || !detail.state) throw new Error('empty or invalid issue payload')
    } catch (error) {
      const wrapped = new IssueIntakeError('EXECUTOR_SPLIT_READ_FAILED', '读取父单既有子单 ' + subKey + ' 失败，无法确认是否重复，未新建子单。')
      wrapped.cause = error
      throw wrapped
    }
    details.push({ ref: subRef, issue: detail, marker: parseSplitMarker(detail.body) })
  }
  return details
}

function findPlanStep(steps, stepId) {
  for (const step of Array.isArray(steps) ? steps : []) {
    if (step.id === stepId) return step
    const child = findPlanStep(step.children, stepId)
    if (child) return child
  }
  return null
}

function splitDepthOf(intake, root) {
  let depth = 0
  for (const entry of Array.isArray(intake?.activity) ? intake.activity : []) {
    const d = entry?.splitMeta?.splitDepth
    if (Number.isSafeInteger(d) && d > depth) depth = d
  }
  for (const entry of Array.isArray(root?.plan?.ownerSplits) ? root.plan.ownerSplits : []) {
    if (entry?.key === intake?.repoKey + '#' + intake?.number) {
      const d = entry?.splitMeta?.splitDepth
      if (Number.isSafeInteger(d) && d > depth) depth = d
    }
  }
  return depth
}

function buildExecutorSplitBody({ parentRef, rootRef, step, scope, acceptance, body, existingOutcomes, dependencies, explicitOrder, inheritedAfter, dedupeKey, depth }) {
  const outcomeLines = existingOutcomes.length > 0
    ? existingOutcomes.map(item => '- ' + item)
    : ['- 暂无已登记成果']
  const depLines = []
  for (const dep of dependencies) depLines.push('- 前置阻塞：' + dep.owner + '/' + dep.repo + '#' + dep.number)
  if (explicitOrder.length > 0) depLines.push('- 原单指定顺序：' + explicitOrder.join(' → '))
  if (inheritedAfter.length > 0) depLines.push('- 原单安排前置：' + inheritedAfter.join(', '))
  depLines.push('- 边界约束：不扩大原单需求、不改变外层验收或跨仓契约、不解除暂停/禁令、不授予发布或部署权限。')
  const lines = [
    '## 来源',
    '',
    '- 原单：' + parentRef.owner + '/' + parentRef.repo + '#' + parentRef.number,
    '- 来源步骤：`' + step.id + '` ' + step.title,
    '- 拆分深度：' + depth,
  ]
  if (rootRef.key !== parentRef.key) {
    lines.push('- 所属根单：' + rootRef.owner + '/' + rootRef.repo + '#' + rootRef.number)
  }
  lines.push('', '## 承接范围', '', scope)
  if (body) lines.push('', body)
  lines.push('', '## 验收标准', '', acceptance)
  lines.push('', '## 既有成果', '', ...outcomeLines)
  lines.push('', '## 依赖与约束', '', ...depLines)
  lines.push('', '<!-- ghost-hive-executor-split v1 parent=' + parentRef.key + ' step=' + step.id + ' key=' + dedupeKey + ' depth=' + depth + ' -->')
  return lines.join('\n') + '\n'
}

function updatePlanStepsForSplit(steps, stepId, childRefs, reasonText) {
  return (Array.isArray(steps) ? steps : []).map(step => {
    const updatedChildren = updatePlanStepsForSplit(step.children, stepId, childRefs, reasonText)
    if (step.id !== stepId) return { ...step, children: updatedChildren }
    const existingLinks = new Set(updatedChildren.map(c => c.link).filter(Boolean))
    const incomingLinks = childRefs.map(r => r.owner + '/' + r.repo + '#' + r.number)
    const priorLink = step.status === 'split' && typeof step.link === 'string' && step.link.trim() ? step.link.trim() : null
    const allLinks = []
    if (priorLink && !existingLinks.has(priorLink) && !incomingLinks.includes(priorLink)) allLinks.push(priorLink)
    for (const link of incomingLinks) {
      if (!existingLinks.has(link) && !allLinks.includes(link)) allLinks.push(link)
    }
    const firstLink = incomingLinks[0] ? incomingLinks[0] : (priorLink || step.link)
    if (updatedChildren.length === 0 && allLinks.length <= 1) {
      return {
        ...step,
        status: 'split',
        link: firstLink,
        reason: reasonText || step.reason || null,
        children: updatedChildren,
      }
    }
    const appended = [...updatedChildren]
    for (const link of allLinks) {
      const refMatch = /#(\d+)$/.exec(link)
      const labelNum = refMatch ? refMatch[1] : link
      let subId = step.id + '-s' + (appended.length + 1)
      while (appended.some(c => c.id === subId)) subId += 'x'
      appended.push({
        id: subId,
        title: '承接子单 #' + labelNum,
        status: 'split',
        dependsOn: [],
        owner: step.owner ?? null,
        blocker: null,
        reason: null,
        link,
        children: [],
      })
    }
    return {
      ...step,
      status: 'split',
      link: priorLink || firstLink,
      reason: reasonText || step.reason || null,
      children: appended,
    }
  })
}

function shortRefLabel(ref) {
  return ref.owner + '/' + ref.repo + '#' + ref.number
}

function normalizeExecutorChildSpec(raw, parentRef) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new IssueIntakeError('OWNER_SPLIT_CHILD_INVALID', '每项拆分必须是对象：既有工单 reference，或新增子单的 title、scope、acceptance。')
  }
  const rawDeps = raw.dependsOn === undefined || raw.dependsOn === null ? [] : raw.dependsOn
  if (!Array.isArray(rawDeps)) throw new IssueIntakeError('OWNER_SPLIT_CHILD_INVALID', 'dependsOn 必须是工单引用数组。')
  const dependencies = []
  const seenDeps = new Set()
  for (const dep of rawDeps) {
    const depRef = parseWorkReference(dep)
    if (depRef.repoKey !== parentRef.repoKey) {
      throw new IssueIntakeError('OWNER_SPLIT_CROSS_REPO_FORBIDDEN', '子单真实依赖必须留在同仓，不得跨仓改写契约。')
    }
    if (depRef.key === parentRef.key) {
      throw new IssueIntakeError('OWNER_SPLIT_SELF_FORBIDDEN', '不能把父单本身设为子单前置阻塞依赖。')
    }
    if (!seenDeps.has(depRef.key)) { seenDeps.add(depRef.key); dependencies.push(depRef) }
  }
  const rawOutcomes = raw.existingOutcomes === undefined || raw.existingOutcomes === null ? [] : raw.existingOutcomes
  if (!Array.isArray(rawOutcomes)) throw new IssueIntakeError('OWNER_SPLIT_CHILD_INVALID', 'existingOutcomes 必须是文本数组。')
  const existingOutcomes = []
  let redacted = false
  for (const item of rawOutcomes) {
    const sanitized = sanitizeRecordText(String(item ?? '').trim())
    if (sanitized.redacted) redacted = true
    if (sanitized.text) existingOutcomes.push(sanitized.text)
  }
  if (raw.reference !== undefined) {
    if (raw.title !== undefined || raw.scope !== undefined || raw.acceptance !== undefined || raw.body !== undefined) {
      throw new IssueIntakeError('OWNER_SPLIT_CHILD_INVALID', 'reference 与新增子单字段（title/scope/acceptance/body）不能同时提供。')
    }
    const childRef = parseWorkReference(raw.reference)
    if (childRef.key === parentRef.key) throw new IssueIntakeError('OWNER_SPLIT_SELF_FORBIDDEN', '不能把父单本身作为自己的子单。')
    if (childRef.repoKey !== parentRef.repoKey) throw new IssueIntakeError('OWNER_SPLIT_CROSS_REPO_FORBIDDEN', '只能拆出或关联同仓子单，禁止跨仓拆分。')
    if (dependencies.some(dep => dep.key === childRef.key)) {
      throw new IssueIntakeError('OWNER_SPLIT_SELF_FORBIDDEN', '子单不能依赖自身。')
    }
    return { kind: 'existing', ref: childRef, dependencies, existingOutcomes, redacted, dedupeKey: raw.dedupeKey ?? null }
  }
  const title = typeof raw.title === 'string' ? raw.title.trim() : ''
  const scopeRaw = typeof raw.scope === 'string' ? raw.scope.trim() : ''
  const acceptanceRaw = typeof raw.acceptance === 'string' ? raw.acceptance.trim() : ''
  const bodyRaw = raw.body === undefined ? '' : (typeof raw.body === 'string' ? raw.body.trim() : null)
  if (!title) throw new IssueIntakeError('OWNER_SPLIT_CHILD_TITLE_REQUIRED', '新增子单必须提供非空 title。')
  if (!scopeRaw) throw new IssueIntakeError('EXECUTOR_SPLIT_SCOPE_REQUIRED', '新增子单必须提供非空承接范围 scope。')
  if (!acceptanceRaw) throw new IssueIntakeError('EXECUTOR_SPLIT_ACCEPTANCE_REQUIRED', '新增子单必须提供非空验收标准 acceptance。')
  if (bodyRaw === null) throw new IssueIntakeError('OWNER_SPLIT_CHILD_INVALID', '新增子单 body 必须是文本。')
  const privilege = analyzePrivilegeExpansion({ title, scope: scopeRaw, acceptance: acceptanceRaw, body: bodyRaw })
  if (privilege.expanded) throw new IssueIntakeError('EXECUTOR_SPLIT_PRIVILEGE_EXPANSION', privilege.reason + '（命中：' + privilege.matched + '）')
  const contract = analyzeChildContract({ title, body: [scopeRaw, acceptanceRaw, bodyRaw].filter(Boolean).join('\n') })
  if (contract.conflict) throw new IssueIntakeError('OWNER_SPLIT_OUTER_CONTRACT_CHANGED', contract.reason)
  const titleSan = sanitizeRecordText(title)
  const scopeSan = sanitizeRecordText(scopeRaw)
  const accSan = sanitizeRecordText(acceptanceRaw)
  const bodySan = bodyRaw ? sanitizeRecordText(bodyRaw) : { text: '', redacted: false }
  if (titleSan.redacted || scopeSan.redacted || accSan.redacted || bodySan.redacted) redacted = true
  return {
    kind: 'create',
    title: titleSan.text,
    scope: scopeSan.text,
    acceptance: accSan.text,
    body: bodySan.text,
    dependencies,
    existingOutcomes,
    redacted,
    dedupeKey: raw.dedupeKey ?? null,
  }
}

/** Managed public entry (#254): executor splits same-repo child issues while keeping the parent executable. */
export async function executeExecutorSplitIssue(options) {
  const sessionId = requireSession(options.agent)
  const ref = parseWorkReference(options.reference)
  const policy = normalizePolicy(options.policy)
  const stepId = typeof options.stepId === 'string' ? options.stepId.trim() : ''
  if (!stepId || !/^[A-Za-z0-9._-]+$/.test(stepId)) throw new IssueIntakeError('EXECUTOR_SPLIT_STEP_REQUIRED', '必须提供有效的来源计划步骤 stepId。')
  const rawChildren = Array.isArray(options.children) ? options.children : []
  if (rawChildren.length === 0) throw new IssueIntakeError('OWNER_SPLIT_CHILDREN_REQUIRED', '至少需要一项要拆出或关联的同仓子单。')
  if (rawChildren.length > 20) throw new IssueIntakeError('OWNER_SPLIT_TOO_MANY_CHILDREN', '一次最多拆出 20 项子单。')
  const specs = rawChildren.map(raw => normalizeExecutorChildSpec(raw, ref))
  const seenInBatch = new Set()
  for (const spec of specs) {
    const keys = spec.kind === 'existing'
      ? ['ref:' + spec.ref.key]
      : [
          'dk:' + splitDedupeKey(ref.key, stepId, spec),
          'ts:' + normalizeSplitText(spec.title).toLowerCase() + '\0' + normalizeSplitText(spec.scope).toLowerCase(),
        ]
    if (keys.some(k => seenInBatch.has(k))) {
      throw new IssueIntakeError('OWNER_SPLIT_DUPLICATE_CHILD', '本次拆分请求包含重复子单：' + (spec.kind === 'existing' ? spec.ref.key : spec.title))
    }
    for (const k of keys) seenInBatch.add(k)
  }

  const readIssue = options.readIssue ?? readGitHubIssue
  const readSubIssuesPage = options.readSubIssuesPage ?? readGitHubSubIssuesPage
  const listRepoIssuesPage = options.listRepoIssuesPage ?? listGitHubRepoIssuesPage
  const createSubIssue = options.createSubIssue ?? createGitHubSubIssue
  const linkSubIssue = options.linkSubIssue ?? linkGitHubSubIssue
  const addIssueDependency = options.addIssueDependency ?? addGitHubIssueDependency
  const nowIso = (options.now instanceof Date ? options.now : (options.now ? new Date(options.now) : new Date())).toISOString()
  const reasonSan = options.reason ? sanitizeRecordText(String(options.reason).trim()) : { text: '', redacted: false }

  const preAuth = authorize(options, ref, sessionId, { forWrite: false })
  if (preAuth.role !== 'execution') {
    throw new WorkRecordError('WORK_RECORD_ROLE_DUTY', '只有当前工单的已登记执行者会话可以按授权拆出同仓子单。')
  }
  if (isSummaryIntake(preAuth.intake)) {
    throw new IssueIntakeError('EXECUTOR_SPLIT_SUMMARY_ONLY', ref.key + ' 已转为纯汇总单，不再保留执行者拆单资格。')
  }
  const initialAuth = authorize(options, ref, sessionId, { forWrite: true })
  if (initialAuth.role !== 'execution') {
    throw new WorkRecordError('WORK_RECORD_ROLE_DUTY', '只有当前工单的已登记执行者会话可以按授权拆出同仓子单。')
  }

  const checkArrangement = () => {
    const arrangement = options.arrangementStore?.findByTicket?.(ref.key) ?? null
    const ticket = arrangement?.tickets?.find(item => item.key === ref.key) ?? null
    if (ticket?.hold === true) {
      throw new IssueIntakeError('EXECUTOR_SPLIT_HELD', '原单当前处于负责人安排暂停（hold）状态，暂停仍生效，拒绝拆出子单。')
    }
    if (ticket?.excluded === true) {
      throw new IssueIntakeError('EXECUTOR_SPLIT_EXCLUDED', '原单已被负责人排除，不能继续拆出子单。')
    }
    return { arrangement, ticket, inheritedAfter: Array.isArray(ticket?.after) ? [...ticket.after] : [] }
  }

  const checkRepoAndPolicy = (auth) => {
    if (typeof options.canAct === 'function' && !options.canAct(auth.space.id)) {
      throw new IssueIntakeError('EXECUTOR_SPLIT_CONTEXT_CHANGED', '空间当前不可执行写入操作，拒绝拆出子单。')
    }
    const repo = boundRepoFor(auth.space, ref)
    const repoProhibition = findRepoProhibition(collectRepoProhibitions(auth.space, repo))
    if (repoProhibition.active) {
      return { prohibited: true, rule: repoProhibition.rule, reason: repoProhibition.reason }
    }
    const policyProhibition = matchProhibition(policy, ref)
    if (policyProhibition) {
      return { prohibited: true, rule: policyProhibition.id ?? 'workRecordPolicy', reason: policyProhibition.reason || '策略明确禁止当前拆单操作。' }
    }
    return { prohibited: false, repo }
  }

  return withIssueLock(ref.key, async () => {
    const auth = authorize(options, ref, sessionId, { forWrite: true })
    if (auth.role !== 'execution') {
      throw new WorkRecordError('WORK_RECORD_ROLE_DUTY', '只有当前工单的已登记执行者会话可以按授权拆出同仓子单。')
    }
    const { inheritedAfter } = checkArrangement()
    const policyCheck = checkRepoAndPolicy(auth)
    if (policyCheck.prohibited) return prohibitedSplitResult(ref, auth.role, policyCheck.reason)
    const repo = policyCheck.repo
    const directRecord = options.intakeStore.getTakeover(ref)
    let rootRecord = directRecord?.plan ? directRecord : null
    if (!rootRecord) {
      rootRecord = (options.intakeStore.listTakeovers?.() ?? []).find(r => r.plan?.items?.some(item => item.key === ref.key && item.included && item.cancelled !== true)) ?? directRecord
    }
    if (!rootRecord) throw new IssueIntakeError('ITERATION_NOT_FOUND', ref.key + ' 尚未被 Hive 接管。')
    if (isSummaryIntake(directRecord)) {
      throw new IssueIntakeError('EXECUTOR_SPLIT_SUMMARY_ONLY', ref.key + ' 已转为纯汇总单，不再保留执行者拆单资格。')
    }
    const planKey = planSyncWorkKey(auth.intake.spaceId, ref.key)
    const initialPlanRecord = options.workStore?.get?.(ref.key, planKey) ?? null
    const earlyPlanBlock = checkBlockingPlanLedgerState(initialPlanRecord)
    if (earlyPlanBlock) return blockedSplitByPlanResult(ref, auth.role, earlyPlanBlock)
    const rootRef = {
      host: rootRecord.host, owner: rootRecord.owner, repo: rootRecord.repo, number: rootRecord.number,
      repoKey: rootRecord.repoKey, key: rootRecord.repoKey + '#' + rootRecord.number, url: rootRecord.url,
    }
    assertInheritedStartAuthorization(auth.space, directRecord, rootRecord, options.intakeStore)
    const parentDepth = splitDepthOf(directRecord, rootRecord)
    const nextDepth = parentDepth + 1
    const ghOptions = {
      exec: options.exec, env: options.env ?? process.env, ghPath: options.ghPath ?? 'gh',
      repoPath: auth.route.repoPath, expectedLogin: auth.route.expectedLogin,
      originUrl: options.originUrl ?? null, ref, signal: options.signal ?? null,
    }
    let preflight
    try { preflight = await readGitHubForRecord(ghOptions) }
    catch (error) { mapPlanGitHubError(error) }
    const permissionGap = gapForPermission(preflight.repo, preflight.issue, ref)
    if (permissionGap) {
      return {
        status: 'needs-decision', wrote: false, verified: false, ref, role: auth.role, viewer: preflight.viewer,
        gap: permissionGap, added: [], reused: [], dependencies: [], planSync: null, ownerNotification: null,
        constraints: { ...EXECUTOR_SPLIT_CONSTRAINTS },
      }
    }
    const parentIssue = await readIssue({ exec: options.exec, repoPath: auth.route.repoPath, originUrl: options.originUrl ?? null, ref, env: options.env ?? process.env, ghPath: options.ghPath ?? 'gh' })
    if (!parentIssue || parentIssue.state === 'CLOSED') throw new IssueIntakeError('OWNER_SPLIT_PARENT_CLOSED', ref.key + ' 已关闭或不可读，不能拆出子单。')
    const intact = analyzeKeepIntact(parentIssue)
    if (intact.keepIntact) throw new IssueIntakeError('OWNER_SPLIT_KEEP_INTACT', intact.reason)
    const located = locatePlanComment(preflight.issue.comments, ref)
    if (located.status === 'none') throw new IssuePlanError('PLAN_NOT_FOUND', '原单尚未落地唯一执行计划评论，不能从计划步骤拆出子单。')
    if (located.status !== 'unique') throw new IssuePlanError('PLAN_AMBIGUOUS', located.reason || '原单计划评论不唯一，须先核对归属后再拆单。')
    const currentPlan = parseIssuePlan(located.comment.body, ref.key)
    if (!currentPlan.valid) throw new IssuePlanError('PLAN_INVALID', '原单计划评论存在结构错误或勾选不一致，须先修正后再拆单。')
    const baselineCheck = evaluateSplitPlanBaseline({
      planRecord: options.workStore?.get?.(ref.key, planKey) ?? initialPlanRecord,
      currentPlan,
      locatedComment: located.comment,
      stepId,
    })
    if (!baselineCheck.ok) return blockedSplitByPlanResult(ref, auth.role, baselineCheck.block)
    const effectivePlan = baselineCheck.basePlanForSync
    const originStep = findPlanStep(effectivePlan.steps, stepId)
    if (!originStep) throw new IssueIntakeError('EXECUTOR_SPLIT_STEP_NOT_FOUND', '原单执行计划中不存在步骤：' + stepId)
    if (originStep.status === 'cancelled') throw new IssueIntakeError('EXECUTOR_SPLIT_STEP_CANCELLED', '来源步骤已取消，不能拆出子单：' + stepId)
    if (originStep.requirement === 'required' && originStep.responsibility === 'parent') {
      throw new IssueIntakeError('EXECUTOR_SPLIT_PARENT_RESPONSIBILITY', '必要验收由上级工单承担，当前工单不能再拆出：' + stepId)
    }

    const ghBase = { exec: options.exec, repoPath: auth.route.repoPath, originUrl: options.originUrl ?? null, env: options.env ?? process.env, ghPath: options.ghPath ?? 'gh' }
    const readChecked = async targetRef => {
      try {
        const detail = await readIssue({ ...ghBase, ref: targetRef })
        if (!detail || typeof detail !== 'object' || !detail.state) throw new Error('empty or invalid issue payload')
        return detail
      } catch (error) {
        const wrapped = new IssueIntakeError('EXECUTOR_SPLIT_READ_FAILED', '读取工单 ' + targetRef.key + ' 失败，无法确认是否重复，未继续写入。')
        wrapped.cause = error
        throw wrapped
      }
    }
    // Fail-closed scan of all existing GitHub sub-issues (with pagination) for lost-receipt idempotency.
    const existingSubIssues = await loadAllSameRepoSubIssues({ parentIssue, ref, ghBase, readIssue, readSubIssuesPage })

    const writePendingSplit = (itemDedupeKey, childRef, stage, reason, extra = {}) => {
      const strict = extra.strict === true
      if (typeof options.intakeStore?.recordActivity !== 'function') {
        if (strict) throw new IssueIntakeError('EXECUTOR_SPLIT_PERSIST_FAILED', '创建前无法持久化拆单意图（缺少 recordActivity），未向 GitHub 发起建单请求。')
        return
      }
      try {
        const saved = options.intakeStore.recordActivity({
          repoKey: rootRef.repoKey,
          number: rootRef.number,
          type: 'executor-split-pending',
          sessionId,
          detail: {
            parentKey: ref.key,
            stepId,
            dedupeKey: itemDedupeKey,
            childKey: childRef?.key ?? null,
            childUrl: childRef?.url ?? null,
            stage,
            intentAt: extra.intentAt ?? nowIso,
            title: extra.title ? sanitizeRecordText(String(extra.title)).text : null,
            marker: { parentKey: ref.key, stepId, dedupeKey: itemDedupeKey },
            reason: reason ? sanitizeRecordText(String(reason)).text : null,
          },
        })
        if (strict && saved?.found !== true) {
          throw new IssueIntakeError('EXECUTOR_SPLIT_PERSIST_FAILED', '创建前无法持久化拆单意图（未找到根单记录），未向 GitHub 发起建单请求。')
        }
      } catch (persistError) {
        if (strict) {
          if (persistError instanceof IssueIntakeError) throw persistError
          const wrapped = new IssueIntakeError('EXECUTOR_SPLIT_PERSIST_FAILED', '创建前无法持久化拆单意图，未向 GitHub 发起建单请求。')
          wrapped.cause = persistError
          throw wrapped
        }
      }
    }

    const ownerSplits = Array.isArray(rootRecord.plan?.ownerSplits) ? rootRecord.plan.ownerSplits : []
    const planItems = Array.isArray(rootRecord.plan?.items) ? rootRecord.plan.items : []
    const parentSplit = ownerSplits.find(s => s.key === ref.key) ?? null
    const planned = []
    for (const spec of specs) {
      const dedupeKey = splitDedupeKey(ref.key, stepId, spec)
      if (spec.kind === 'existing') {
        const item = planItems.find(entry => entry.key === spec.ref.key)
        if (item?.cancelled === true) throw new IssueIntakeError('OWNER_SPLIT_CHILD_CANCELLED', spec.ref.key + ' 已被明确取消，不能重新纳入。')
        const existingRec = options.intakeStore.getTakeover(spec.ref)
        if (existingRec && !(item?.ownerSplit === true && item.parentKey === ref.key)) {
          throw new IssueIntakeError('TICKET_OWNERSHIP_CONFLICT', spec.ref.key + ' 已有独立接管或归属记录，保留既有归属。')
        }
        if (item?.included && item.ownerSplit === true && item.parentKey === ref.key) {
          const known = existingSubIssues.find(s => s.ref.key === spec.ref.key)?.issue ?? await readChecked(spec.ref)
          planned.push({ kind: 'reuse', ref: spec.ref, issue: known, spec, dedupeKey, linkedAlready: known?.parent?.key === ref.key })
          continue
        }
        const childIssue = await readChecked(spec.ref)
        if (childIssue.state === 'CLOSED') throw new IssueIntakeError('OWNER_SPLIT_CHILD_UNREADABLE', spec.ref.key + ' 已关闭，不能关联。')
        const contract = analyzeChildContract(childIssue)
        if (contract.conflict) throw new IssueIntakeError('OWNER_SPLIT_OUTER_CONTRACT_CHANGED', contract.reason)
        const privilege = analyzePrivilegeExpansion(childIssue)
        if (privilege.expanded) throw new IssueIntakeError('EXECUTOR_SPLIT_PRIVILEGE_EXPANSION', privilege.reason)
        planned.push({ kind: 'existing', ref: spec.ref, issue: childIssue, spec, dedupeKey, linkedAlready: childIssue.parent?.key === ref.key })
        continue
      }
      const priorLocal = ownerSplits.find(s => s.parentKey === ref.key && s.splitMeta?.originPlanStepId === stepId && s.splitMeta?.dedupeKey === dedupeKey)
      if (priorLocal) {
        const priorRef = parseWorkReference(priorLocal.key)
        const priorIssue = existingSubIssues.find(s => s.ref.key === priorRef.key)?.issue ?? await readChecked(priorRef)
        planned.push({ kind: 'reuse', ref: priorRef, issue: priorIssue, spec, dedupeKey, linkedAlready: priorIssue?.parent?.key === ref.key })
        continue
      }
      const priorRemoteMatches = existingSubIssues.filter(s => s.marker && s.marker.parentKey === ref.key && s.marker.stepId === stepId && s.marker.dedupeKey === dedupeKey)
      if (priorRemoteMatches.length > 1) {
        const error = new IssueIntakeError('EXECUTOR_SPLIT_RECONCILE_AMBIGUOUS', '父单下存在多个同标记子单，无法唯一核实归属，不可重发建单。')
        error.pending = { parentKey: ref.key, stepId, dedupeKey, candidates: priorRemoteMatches.map(s => s.ref.key) }
        throw error
      }
      const priorPending = findPendingSplit(rootRecord, directRecord, ref.key, stepId, dedupeKey)
      if (priorPending) {
        if (typeof priorPending.childKey === 'string' && priorPending.childKey) {
          const pendingRef = parseWorkReference(priorPending.childKey)
          const pendingIssue = existingSubIssues.find(s => s.ref.key === pendingRef.key)?.issue ?? await readChecked(pendingRef)
          if (pendingIssue.parent?.key && pendingIssue.parent.key !== ref.key) {
            throw new IssueIntakeError('TICKET_OWNERSHIP_CONFLICT', pendingRef.key + ' 已挂载到其他父单：' + pendingIssue.parent.key)
          }
          planned.push({ kind: 'reuse', ref: pendingRef, issue: pendingIssue, spec, dedupeKey, linkedAlready: pendingIssue?.parent?.key === ref.key })
          continue
        }
        if (priorRemoteMatches.length === 1) {
          const matched = priorRemoteMatches[0]
          writePendingSplit(dedupeKey, matched.ref, 'reconciled-from-marker', '已从父单既有子单按隐藏标记核实并回填', { title: spec.title, intentAt: priorPending.intentAt ?? priorPending.at })
          planned.push({ kind: 'reuse', ref: matched.ref, issue: matched.issue, spec, dedupeKey, linkedAlready: true })
          continue
        }
        const scanned = await findUnlinkedSameRepoMatchesByMarker({ ref, stepId, dedupeKey, intentAt: priorPending.intentAt ?? priorPending.at, ghBase, listRepoIssuesPage })
        if (scanned.matches.length > 1) {
          const error = new IssueIntakeError('EXECUTOR_SPLIT_RECONCILE_AMBIGUOUS', '此前建单结果不明，核对发现多个同仓同标记子单，不可重发建单。')
          error.pending = { parentKey: ref.key, stepId, dedupeKey, stage: priorPending.stage, candidates: scanned.matches.map(m => m.key) }
          throw error
        }
        if (scanned.matches.length === 0) {
          const error = new IssueIntakeError('EXECUTOR_SPLIT_RECONCILE_PENDING', '此前建单意图结果不明（' + priorPending.stage + '），' + (scanned.complete ? '核对后未唯一确定对应子单' : '同仓核对分页未完成') + '；状态保持待核实，不可重复创建。')
          error.pending = { parentKey: ref.key, stepId, dedupeKey, stage: priorPending.stage, scanComplete: scanned.complete }
          throw error
        }
        const matchedRef = parseWorkReference(scanned.matches[0].key)
        const verifiedIssue = await readChecked(matchedRef)
        const verifiedMarker = parseSplitMarker(verifiedIssue.body)
        if (!verifiedMarker || verifiedMarker.parentKey !== ref.key || verifiedMarker.stepId !== stepId || verifiedMarker.dedupeKey !== dedupeKey) {
          const error = new IssueIntakeError('EXECUTOR_SPLIT_RECONCILE_PENDING', '候选子单回读标记不一致，状态保持待核实，不可重复创建。')
          error.pending = { parentKey: ref.key, stepId, dedupeKey, candidate: matchedRef.key }
          throw error
        }
        if (verifiedIssue.parent?.key && verifiedIssue.parent.key !== ref.key) {
          throw new IssueIntakeError('TICKET_OWNERSHIP_CONFLICT', matchedRef.key + ' 已挂载到其他父单：' + verifiedIssue.parent.key)
        }
        writePendingSplit(dedupeKey, matchedRef, 'reconciled-from-marker', '已从同仓工单按隐藏标记核实并回填', { title: spec.title, intentAt: priorPending.intentAt ?? priorPending.at })
        planned.push({ kind: 'reuse', ref: matchedRef, issue: verifiedIssue, spec, dedupeKey, linkedAlready: verifiedIssue.parent?.key === ref.key })
        continue
      }
      if (priorRemoteMatches.length === 1) {
        const priorRemote = priorRemoteMatches[0]
        planned.push({ kind: 'reuse', ref: priorRemote.ref, issue: priorRemote.issue, spec, dedupeKey, linkedAlready: true })
        continue
      }
      if (parentDepth >= 1) {
        const sameTitle = normalizeSplitText(spec.title).toLowerCase() === normalizeSplitText(parentIssue.title).toLowerCase()
        const sameScope = Boolean(parentSplit?.splitMeta?.scope)
          && normalizeSplitText(spec.scope).toLowerCase() === normalizeSplitText(parentSplit.splitMeta.scope).toLowerCase()
        if (sameTitle || sameScope) {
          throw new IssueIntakeError('EXECUTOR_SPLIT_NOT_CONVERGENT', '继续收敛拆分必须具有更具体的独立交付目标和收窄范围，不能与当前父单完全同名或同范围空转。')
        }
      }
      const renderedBody = buildExecutorSplitBody({
        parentRef: ref, rootRef, step: originStep,
        scope: spec.scope, acceptance: spec.acceptance, body: spec.body,
        existingOutcomes: spec.existingOutcomes, dependencies: spec.dependencies,
        explicitOrder: effectivePlan.explicitOrder, inheritedAfter,
        dedupeKey, depth: nextDepth,
      })
      planned.push({ kind: 'create', spec, dedupeKey, renderedBody })
    }
    const resolvedKeys = new Set()
    for (const entry of planned) {
      if (!entry.ref?.key) continue
      if (resolvedKeys.has(entry.ref.key)) {
        throw new IssueIntakeError('OWNER_SPLIT_DUPLICATE_CHILD', '本次拆分请求解析后指向同一子单：' + entry.ref.key)
      }
      resolvedKeys.add(entry.ref.key)
    }

    // Re-check auth, route, account, holds, prohibitions and inherited start immediately before EVERY GitHub write.
    const assertCanWriteNow = () => {
      const currentAuth = authorize(options, ref, sessionId, { forWrite: true })
      if (currentAuth.role !== 'execution') throw new WorkRecordError('WORK_RECORD_ROLE_DUTY', '写前复核发现执行者角色已失效，未写入。')
      if (canonicalPath(currentAuth.route.repoPath) !== canonicalPath(ghOptions.repoPath)) {
        throw new WorkRecordError('WORK_RECORD_ROUTE_MISMATCH', '写前复核发现执行工作树路由已变化，未写入。')
      }
      if (currentAuth.route.expectedLogin.toLowerCase() !== preflight.viewer.toLowerCase()) {
        throw new WorkRecordError('WORK_RECORD_ACCOUNT_MISMATCH', '写前复核发现 GitHub 账号不一致，未写入。')
      }
      checkArrangement()
      const currentPolicy = checkRepoAndPolicy(currentAuth)
      if (currentPolicy.prohibited) return { prohibited: true, auth: currentAuth, reason: currentPolicy.reason }
      const freshDirect = options.intakeStore.getTakeover(ref)
      const freshRoot = rootRef.key === ref.key ? freshDirect : options.intakeStore.getTakeover(rootRef)
      const currentStart = assertInheritedStartAuthorization(currentAuth.space, freshDirect, freshRoot, options.intakeStore)
      return { prohibited: false, auth: currentAuth, rootStart: currentStart }
    }
    const initialLate = assertCanWriteNow()
    if (initialLate.prohibited) return prohibitedSplitResult(ref, initialLate.auth.role, initialLate.reason)
    const lateAuth = initialLate.auth
    const rootStart = initialLate.rootStart

    const attachCreatedAndThrow = (error, createdRefs) => {
      if (createdRefs.length > 0) error.createdIssues = [...createdRefs]
      throw error
    }
    const assertMidBatchWriteAllowed = (createdRefs) => {
      try {
        const stepCheck = assertCanWriteNow()
        if (stepCheck.prohibited) {
          throw new IssueIntakeError('EXECUTOR_SPLIT_PROHIBITED', stepCheck.reason || '批内后续写前复核命中禁止项，已停止继续写入。')
        }
      } catch (error) {
        attachCreatedAndThrow(error, createdRefs)
      }
    }

    let wrote = false
    const createdRefs = []
    const outcomes = []
    const dependencyResults = []
    const parentDigest = ownerSplitRequirementDigest(parentIssue)
    const lateGhBase = { exec: options.exec, repoPath: lateAuth.route.repoPath, originUrl: options.originUrl ?? null, env: options.env ?? process.env, ghPath: options.ghPath ?? 'gh' }
    for (const planItem of planned) {
      let childRef = planItem.ref ?? null
      let created = planItem.kind === 'create'
      if (created) {
        assertMidBatchWriteAllowed(createdRefs)
        // Persist intent durably BEFORE calling gh issue create; abort without sending if persistence fails.
        try {
          writePendingSplit(planItem.dedupeKey, null, 'create-intent', null, { strict: true, title: planItem.spec.title, intentAt: nowIso })
        } catch (error) {
          attachCreatedAndThrow(error, createdRefs)
        }
        try {
          const res = await createSubIssue({ ...lateGhBase, parentRef: ref, title: planItem.spec.title, body: planItem.renderedBody })
          childRef = res.ref
          createdRefs.push(childRef.key)
          writePendingSplit(planItem.dedupeKey, childRef, 'created-linked', null, { title: planItem.spec.title, intentAt: nowIso })
          wrote = true
        } catch (error) {
          if (error?.createdIssue?.ref?.key) {
            createdRefs.push(error.createdIssue.ref.key)
            writePendingSplit(planItem.dedupeKey, error.createdIssue.ref, 'created-unlinked', error.message, { title: planItem.spec.title, intentAt: nowIso })
          } else if (error?.preWrite === true) {
            writePendingSplit(planItem.dedupeKey, null, 'create-not-sent', error.message, { title: planItem.spec.title, intentAt: nowIso })
          } else {
            writePendingSplit(planItem.dedupeKey, null, 'create-uncertain', error.message, { title: planItem.spec.title, intentAt: nowIso })
          }
          attachCreatedAndThrow(error, createdRefs)
        }
      } else if (!planItem.linkedAlready) {
        assertMidBatchWriteAllowed(createdRefs)
        try {
          await linkSubIssue({ ...lateGhBase, parentRef: ref, childRef })
          writePendingSplit(planItem.dedupeKey, childRef, 'linked', null, { intentAt: nowIso })
          wrote = true
        } catch (error) {
          writePendingSplit(planItem.dedupeKey, childRef, 'link-failed', error.message, { intentAt: nowIso })
          attachCreatedAndThrow(error, createdRefs)
        }
      }
      const knownDeps = new Set((planItem.issue?.blockedBy ?? []).map(item => item.key).filter(Boolean))
      for (const depRef of planItem.spec.dependencies) {
        if (knownDeps.has(depRef.key)) {
          dependencyResults.push({ issueKey: childRef.key, blockingKey: depRef.key, status: 'reused' })
          continue
        }
        assertMidBatchWriteAllowed(createdRefs)
        try {
          await addIssueDependency({ ...lateGhBase, issueRef: childRef, blockingRef: depRef })
          wrote = true
          dependencyResults.push({ issueKey: childRef.key, blockingKey: depRef.key, status: 'linked' })
        } catch (error) {
          writePendingSplit(planItem.dedupeKey, childRef, 'dependency-failed', error.message, { intentAt: nowIso })
          attachCreatedAndThrow(error, createdRefs)
        }
      }
      outcomes.push({ ...planItem, childRef, created })
    }

    // Bidirectional readback verification on both parent and every child.
    const parentAfter = await readIssue({ ...lateGhBase, ref })
    const parentSubKeys = new Set((parentAfter?.subIssues ?? []).map(item => item.key).filter(Boolean))
    const readbackChildren = []
    for (const outcome of outcomes) {
      const childAfter = await readIssue({ ...lateGhBase, ref: outcome.childRef })
      const blockedKeys = new Set((childAfter?.blockedBy ?? []).map(item => item.key).filter(Boolean))
      const missingDeps = outcome.spec.dependencies.map(d => d.key).filter(k => !blockedKeys.has(k))
      const parentLinkOk = parentSubKeys.has(outcome.childRef.key)
      const childParentOk = childAfter?.parent?.key === ref.key
      if (!parentLinkOk || !childParentOk || missingDeps.length > 0) {
        writePendingSplit(outcome.dedupeKey, outcome.childRef, 'readback-failed', 'missing links or dependencies', { intentAt: nowIso })
        const error = new IssueIntakeError('EXECUTOR_SPLIT_READBACK_MISMATCH', '写后双向回读未确认父子或真实依赖关系：' + outcome.childRef.key)
        error.createdIssues = createdRefs
        error.readback = { key: outcome.childRef.key, parentLinkOk, childParentOk, missingDeps }
        throw error
      }
      readbackChildren.push({ ...outcome, childAfter })
    }

    // Persist locally while keeping the original ticket executable (never promote to summary).
    const entries = []
    const added = []
    const reused = []
    for (const item of readbackChildren) {
      const childRef = item.childRef
      const childIssue = item.childAfter
      const splitMeta = {
        source: 'executor-authorized-split',
        originTicketKey: ref.key,
        originPlanStepId: stepId,
        originPlanStepTitle: originStep.title,
        dedupeKey: item.dedupeKey,
        splitDepth: nextDepth,
        scope: item.spec.kind === 'create' ? item.spec.scope : null,
        acceptance: item.spec.kind === 'create' ? item.spec.acceptance : null,
        existingOutcomes: item.spec.existingOutcomes,
        dependencies: item.spec.dependencies.map(d => d.key),
        inheritedOrder: effectivePlan.explicitOrder,
        inheritedAfter,
        permissions: { publish: false, deploy: false, expandScope: false },
      }
      const summaryRow = {
        key: childRef.key,
        url: childRef.url,
        title: childIssue.title,
        parentKey: ref.key,
        originStepId: stepId,
        dependencies: splitMeta.dependencies,
        existingOutcomes: splitMeta.existingOutcomes,
        parentLinkVerified: true,
        childParentVerified: true,
        created: item.created,
        splitDepth: nextDepth,
      }
      if (item.kind === 'reuse' && rootRecord.plan?.items?.some(p => p.key === childRef.key && p.included && p.cancelled !== true)) {
        reused.push(summaryRow)
        continue
      }
      const authorization = {
        source: 'executor-authorized-split',
        authorized: true,
        inheritedStart: rootStart,
        baselineAt: nowIso,
        createdAt: childIssue.createdAt ?? null,
        relationAddedAt: nowIso,
        addedBy: preflight.viewer,
        scope: { rootKey: rootRef.key, parentKey: ref.key, repoKey: ref.repoKey },
        originExecutionId: auth.execution?.id ?? null,
        originSessionId: sessionId,
        originSpaceId: auth.space.id,
        parentRequirementDigest: parentDigest,
        ownerSplit: true,
      }
      const depKeys = splitMeta.dependencies
      const planItemObj = {
        key: childRef.key, repoKey: childRef.repoKey, owner: childRef.owner, repo: childRef.repo, number: childRef.number,
        title: childIssue.title, state: childIssue.state, url: childRef.url,
        role: 'child', summary: false, parentKey: ref.key, iterationKey: rootRef.key, included: true,
        dependencies: depKeys, dependenciesMissing: [], dependencyDetails: depKeys.map(key => ({ key })), dependencyBlockers: depKeys,
        artifactRequirements: [], dependencyConditions: [], baseBlockers: [], missing: [], reason: null,
        queue: { ready: rootStart && depKeys.length === 0, readyAt: rootStart && depKeys.length === 0 ? nowIso : null, blockers: depKeys, manualPriority: 0, unlockCount: 0, resume: false },
        relation: 'owner-split', ownerSplit: true, inheritedStart: rootStart, authorization, relationAddedAt: nowIso, addedBy: preflight.viewer,
      }
      entries.push({ ref: childRef, issue: childIssue, item: planItemObj, inheritedStart: rootStart, created: item.created, splitMeta })
      if (item.kind === 'reuse') reused.push(summaryRow)
      else added.push(summaryRow)
    }
    if (entries.length > 0) {
      options.intakeStore.applyOwnerSplit({
        space: lateAuth.space, rootRef, parentKey: ref.key, grant: null, entries,
        sessionId, model: options.agent?.model?.current?.() ?? null, now: nowIso,
        keepParentExecutable: true,
      })
    }

    // Sync the single unique plan comment on the parent (never create duplicates, never edit body).
    const allChildRefs = readbackChildren.map(item => item.childRef)
    const splitReason = reasonSan.text || ('执行者按原授权拆出同仓子单：' + allChildRefs.map(shortRefLabel).join(', '))
    const mergedNote = baselineCheck.preservePending && effectivePlan.note && !effectivePlan.note.includes(splitReason)
      ? (effectivePlan.note + '；' + splitReason)
      : (splitReason || effectivePlan.note || null)
    const updatedPlanInput = {
      goal: effectivePlan.goal,
      explicitOrder: effectivePlan.explicitOrder,
      note: mergedNote,
      steps: updatePlanStepsForSplit(effectivePlan.steps, stepId, allChildRefs, splitReason),
    }
    let planSync = null
    try {
      const syncCheck = assertCanWriteNow()
      if (syncCheck.prohibited) {
        throw new IssueIntakeError('EXECUTOR_SPLIT_PROHIBITED', syncCheck.reason || '写前复核命中禁止项，未更新计划评论。')
      }
      const preparedUpdatedPlan = options.workStore ? prepareIssuePlan(ref, updatedPlanInput) : null
      const latestPlanRecord = options.workStore?.get?.(ref.key, planKey) ?? baselineCheck.planRecord ?? null
      const lateLedgerBlock = checkBlockingPlanLedgerState(latestPlanRecord)
      const pendingChangedLate = Boolean(
        baselineCheck.planRecord
          ? JSON.stringify(latestPlanRecord?.pendingPlan ?? null) !== JSON.stringify(baselineCheck.planRecord?.pendingPlan ?? null)
            || JSON.stringify(latestPlanRecord?.pendingParticipantReports ?? null) !== JSON.stringify(baselineCheck.planRecord?.pendingParticipantReports ?? null)
          : (latestPlanRecord?.status === 'deferred'
            || Boolean(latestPlanRecord?.pendingPlan?.plan)
            || (Array.isArray(latestPlanRecord?.pendingParticipantReports) && latestPlanRecord.pendingParticipantReports.length > 0)),
      )
      if (lateLedgerBlock || pendingChangedLate) {
        planSync = {
          status: lateLedgerBlock?.status ?? latestPlanRecord?.status ?? 'deferred',
          wrote: false,
          verified: false,
          workKey: lateLedgerBlock?.workKey ?? latestPlanRecord?.workKey ?? planKey,
          reason: lateLedgerBlock?.reason ?? '拆单期间本地计划台账发生离线或待决变化，已保留最新台账且未覆盖。',
        }
      } else {
        const planRecord = options.workStore
          ? (latestPlanRecord ?? newPlanRecord(ref, auth, preparedUpdatedPlan, sessionId, nowIso))
          : null
        const writeHooks = planRecord
          ? buildPlanWriteHooks({ options, record: planRecord, now: () => nowIso, sessionId, viewer: preflight.viewer })
          : {}
        if (planRecord) {
          planRecord.pendingPlan = {
            action: 'update',
            plan: preparedUpdatedPlan,
            baseDigest: baselineCheck.preservePending ? (baselineCheck.pendingBaseDigest ?? located.comment.digest) : located.comment.digest,
            basePlan: baselineCheck.preservePending ? baselineCheck.mergeBase : currentPlan,
          }
          planRecord.baseline = planRecord.baseline ?? planBaselineOf(located.comment, currentPlan, nowIso)
        }
        try {
          planSync = await syncIssuePlan({
            ...ghOptions,
            reference: ref.key,
            action: 'update',
            expectedCommentDigest: located.comment.digest,
            plan: updatedPlanInput,
            record: wrote ? {
              category: 'plan_adjustment',
              title: '计划调整：步骤 ' + stepId + ' 拆出同仓子单',
              summary: '步骤 ' + stepId + ' 拆出同仓子单 ' + allChildRefs.map(shortRefLabel).join(', ') + '，原单保留执行资格继续开发；子单独立交付并保留依赖、暂停与指定顺序。',
              reason: splitReason,
            } : null,
            preflight: { viewer: preflight.viewer, cleanEnv: preflight.env, issue: preflight.issue },
            ...writeHooks,
          })
          if (planRecord) {
            const hasPendingReports = Array.isArray(planRecord.pendingParticipantReports) && planRecord.pendingParticipantReports.length > 0
            if (planSync?.status === 'conflict') finalizePlanConflict(options, planRecord, () => nowIso, planSync)
            else if (planSync?.status === 'ambiguous') finalizePlanAmbiguous(options, planRecord, () => nowIso, planSync.candidates, planSync.reason)
            else if (planSync?.status === 'unchanged' && planRecord.status !== 'verified' && !hasPendingReports && planSync.comment) {
              finalizePlanVerified(options, planRecord, () => nowIso, sessionId, preflight.viewer, planSync.comment, planSync.plan ?? preparedUpdatedPlan)
            }
          }
        } catch (syncError) {
          if (planRecord && !planRecord.pendingWrite) {
            const deferred = deferPlanOffline(options, planRecord, () => nowIso, String(syncError?.message ?? syncError))
            planSync = { status: deferred.record.status, wrote: false, verified: false, workKey: planRecord.workKey, reason: String(syncError?.message ?? syncError) }
          } else if (planRecord && planRecord.pendingWrite) {
            planSync = { status: 'unverified', wrote: true, verified: false, workKey: planRecord.workKey, reason: String(syncError?.message ?? syncError) }
          } else {
            throw syncError
          }
        }
      }
    } catch (error) {
      planSync = { status: error?.code ?? 'sync-failed', wrote: false, verified: false, reason: String(error?.message ?? error) }
    }

    // Notify the repository owner honestly (never fake delivery when offline or missing).
    const ownerSessionId = repo.owner?.sessionId ?? null
    const noticeText = [
      '执行者同仓拆单通知：' + shortRefLabel(ref),
      '来源步骤：' + stepId + '（' + originStep.title + '）',
      '子单：' + allChildRefs.map(shortRefLabel).join(', '),
      ...readbackChildren.map(item => '- ' + shortRefLabel(item.childRef) + '｜范围：' + (item.spec.scope ?? '既有工单') + '｜验收：' + (item.spec.acceptance ?? '见子单正文') + '｜依赖：' + (item.spec.dependencies.map(shortRefLabel).join(', ') || '无') + '｜既有成果：' + (item.spec.existingOutcomes.join('；') || '暂无')),
      '约束保持：原单保留执行资格继续开发；暂停、禁令和指定顺序不变，不授予发布或部署权限。',
    ].join('\n')
    let ownerNotification
    if (!ownerSessionId) {
      ownerNotification = { status: 'pending', delivered: false, sessionId: null, reason: '仓库负责人会话未登记，待后续同步。', noticeText }
    } else if (typeof options.notifyOwner === 'function') {
      try {
        const noticeId = 'executor-split-' + crypto.createHash('sha256').update(ref.key + '|' + stepId + '|' + allChildRefs.map(c => c.key).sort().join(',')).digest('hex').slice(0, 16)
        const delivered = await options.notifyOwner({ sessionId: ownerSessionId, noticeId, text: noticeText })
        if (delivered?.accepted === true) {
          ownerNotification = { status: 'delivered', delivered: true, sessionId: ownerSessionId, noticeId: delivered.noticeId ?? noticeId }
        } else {
          ownerNotification = { status: 'pending', delivered: false, sessionId: ownerSessionId, reason: delivered?.reason ?? '负责人会话当前未确认接收。', noticeText }
        }
      } catch (error) {
        ownerNotification = { status: 'pending', delivered: false, sessionId: ownerSessionId, reason: String(error?.message ?? error), noticeText }
      }
    } else {
      ownerNotification = { status: 'pending', delivered: false, sessionId: ownerSessionId, reason: '未配置负责人通知投递器，待同步。', noticeText }
    }

    return {
      status: added.length > 0 ? 'split' : 'reused',
      wrote,
      verified: true,
      ref,
      rootRef,
      originStep: { id: originStep.id, title: originStep.title, previousStatus: originStep.status, status: 'split' },
      added,
      reused,
      dependencies: dependencyResults,
      planSync: planSync ? { status: planSync.status, wrote: planSync.wrote, verified: planSync.verified, url: planSync.comment?.url ?? null, reason: planSync.reason ?? null } : null,
      ownerNotification,
      constraints: {
        ...EXECUTOR_SPLIT_CONSTRAINTS,
        inheritedOrder: effectivePlan.explicitOrder,
        inheritedAfter,
      },
    }
  })
}

export function renderExecutorSplitResult(value) {
  const refKey = value?.ref ? shortRefLabel(value.ref) : ''
  if (value?.status === 'prohibited') return '拆单被禁止：' + refKey + ' · ' + (value.reason ?? '')
  if (['needs-decision', 'unverified', 'deferred', 'conflict'].includes(value?.status)) {
    return '拆单暂缓待核实（' + value.status + '）：' + refKey + ' · ' + (value.reason ?? value.gap?.message ?? '')
  }
  const lines = [
    '执行者同仓拆单' + (value?.verified ? '（已双向读回核实）' : '（未核实）') + '：' + refKey,
    '来源步骤：' + (value?.originStep?.id ?? '-') + ' · 原单继续保留执行资格',
  ]
  for (const item of value?.added ?? []) lines.push('- 新增子单：' + item.key + (item.dependencies?.length ? ' · 依赖 ' + item.dependencies.join(', ') : ''))
  for (const item of value?.reused ?? []) lines.push('- 复用已有子单：' + item.key)
  if (value?.planSync) lines.push('计划评论同步：' + value.planSync.status + (value.planSync.url ? ' · ' + value.planSync.url : ''))
  if (value?.ownerNotification) lines.push('负责人通知：' + value.ownerNotification.status + (value.ownerNotification.reason ? ' · ' + value.ownerNotification.reason : ''))
  lines.push('约束保持：暂停、禁令和指定顺序不变，不授予发布或部署权限。')
  return lines.join('\n')
}

const NON_EMPTY_ACTIVITY_TYPES = new Set(['execution-started', 'assigned', 'seat-acquired', 'owner-assigned', 'executor-assigned', 'handover', 'handover-completed', 'execution-bound'])

function checkParticipationReceiptBlock({ participation, currentPlan, stepId, workKey = null }) {
  if (!participation || typeof participation !== 'object') return null
  if (Array.isArray(participation.pendingReports) && participation.pendingReports.length > 0) {
    return {
      status: 'deferred',
      ...(workKey ? { workKey } : {}),
      reason: '参与台账存在尚未同步合并的结果上报（' + participation.pendingReports.length + ' 条），已保留原离线记录且未写入 GitHub。',
      gap: gapOf('plan-conflict', '存在尚未同步合并的参与台账上报。'),
      conflicts: [{ scope: 'participation', reason: 'pending-reports', count: participation.pendingReports.length }],
    }
  }
  const planIndex = currentPlan ? indexPlanTreeWithAncestors(currentPlan.steps) : null
  const targetNode = planIndex?.get(stepId) ?? null
  const relatedIds = new Set([
    stepId,
    ...(targetNode?.ancestors ?? []),
    ...(targetNode?.subtreeIds ?? []),
  ])
  for (const assignment of Array.isArray(participation.assignments) ? participation.assignments : []) {
    if (!assignment || assignment.status === 'cancelled' || assignment.status === 'dispatch-failed') continue
    const stepIds = Array.isArray(assignment.stepIds) ? assignment.stepIds : []
    const overlapping = stepIds.filter(id => relatedIds.has(id))
    const affectsStep = overlapping.length > 0 || (stepIds.length === 0 && (assignment.status === 'assigned' || assignment.status === 'dispatching' || assignment.status === 'dispatch-unknown'))
    if (!affectsStep) continue
    const id = assignment.assignmentId ?? assignment.sessionId ?? assignment.label ?? 'unknown'
    if (assignment.status === 'dispatching' || assignment.status === 'dispatch-unknown') {
      return {
        status: 'unverified',
        ...(workKey ? { workKey } : {}),
        reason: '来源步骤 ' + stepId + ' 存在回执未核实的参与派单（' + id + ':' + assignment.status + '），已停止替换且未写入 GitHub。',
        gap: gapOf('receipt-unconfirmed', '存在回执未核实的参与派单：' + id),
        conflicts: [{ scope: 'participation', assignmentId: id, status: assignment.status, stepIds: overlapping.length > 0 ? overlapping : [stepId] }],
      }
    }
    if (assignment.status === 'assigned') {
      return {
        status: 'conflict',
        ...(workKey ? { workKey } : {}),
        reason: '来源步骤 ' + stepId + ' 仍有在途参与职责（' + id + '），须先交还或收口后再替换。',
        gap: gapOf('plan-conflict', '存在在途参与职责：' + id),
        conflicts: [{ scope: 'participation', assignmentId: id, status: assignment.status, stepIds: overlapping.length > 0 ? overlapping : [stepId] }],
      }
    }
    if (assignment.status === 'reported') {
      const reportedByStep = new Map(
        (Array.isArray(assignment.lastReport?.steps) ? assignment.lastReport.steps : [])
          .filter(s => s?.id)
          .map(s => [s.id, s.status]),
      )
      for (const sid of overlapping) {
        const live = planIndex?.get(sid)?.node ?? null
        const reportedStatus = reportedByStep.has(sid) ? (reportedByStep.get(sid) ?? null) : null
        const settled = Boolean(live && (live.status === 'completed' || live.status === 'split' || (live.status === 'cancelled' && Boolean(String(live.reason ?? '').trim()))))
        const matched = Boolean(reportedStatus && live && (live.status === reportedStatus || (live.status === 'split' && reportedStatus === 'completed')))
        if (!reportedStatus || !settled || !matched) {
          return {
            status: 'conflict',
            ...(workKey ? { workKey } : {}),
            reason: '参与上报步骤 ' + sid + ' 尚未与线上计划核对收口（' + id + '），已保留原回执且未写入 GitHub。',
            gap: gapOf('plan-conflict', '参与上报尚未收口：' + sid),
            conflicts: [{ scope: 'participation', assignmentId: id, stepId: sid, status: assignment.status }],
          }
        }
      }
    }
  }
  return null
}

function planLedgerSnapshot(planRecord) {
  if (!planRecord) return null
  return JSON.stringify({
    pendingPlan: planRecord.pendingPlan ?? null,
    pendingParticipantReports: planRecord.pendingParticipantReports ?? null,
  })
}

function buildReplaceNoteMarker(fromKey, toKey, role) {
  return `<!-- ghost-hive-split-replace-note v1 from=${fromKey} to=${toKey} role=${role} -->`
}

function replacementNoteDigest(body) {
  return crypto.createHash('sha256').update(body.trim()).digest('hex')
}

function ownReplacementNote(comment, digest, viewer) {
  return Boolean(digest && comment.author?.toLowerCase() === viewer.toLowerCase()
    && replacementNoteDigest(comment.body) === digest)
}

function findPendingSplitReplace(rootRecord, directRecord, parentKey, oldKey, stepId, dedupeKey) {
  const candidates = [
    ...(Array.isArray(rootRecord?.activity) ? rootRecord.activity : []),
    ...(directRecord && directRecord.id !== rootRecord?.id && Array.isArray(directRecord.activity) ? directRecord.activity : []),
  ]
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const entry = candidates[i]
    if (entry?.type !== 'split-replace-pending') continue
    const d = entry.detail
    if (!d || d.parentKey !== parentKey || d.oldKey !== oldKey || d.stepId !== stepId || d.dedupeKey !== dedupeKey) continue
    if (d.stage === 'create-not-sent') return null
    return { ...d, at: entry.at ?? d.intentAt ?? null }
  }
  return null
}

async function loadAllBlockingIssues({ ref, ghBase, readBlockingPage }) {
  const refs = new Map()
  let after = null
  for (let pages = 0; pages < 100; pages += 1) {
    let page
    try {
      page = await readBlockingPage({ ...ghBase, ref, after, first: 50 })
    } catch (error) {
      const wrapped = new IssueIntakeError('SPLIT_REPLACE_DOWNSTREAM_READ_FAILED', '读取旧子单的下游阻塞分页失败，无法确认真实下游依赖，未执行替换。')
      wrapped.cause = error
      throw wrapped
    }
    if (!Array.isArray(page?.items) || !Number.isSafeInteger(page.totalCount) || typeof page.pageInfo?.hasNextPage !== 'boolean') {
      throw new IssueIntakeError('SPLIT_REPLACE_DOWNSTREAM_READ_FAILED', '旧子单下游分页结构不完整，已停止替换。')
    }
    for (const item of page.items) if (item?.key) refs.set(item.key, item)
    const hasNext = page.pageInfo.hasNextPage
    const nextCursor = typeof page?.pageInfo?.endCursor === 'string' && page.pageInfo.endCursor ? page.pageInfo.endCursor : null
    if (!hasNext) {
      if (refs.size !== page.totalCount) {
        throw new IssueIntakeError('SPLIT_REPLACE_DOWNSTREAM_READ_FAILED', '旧子单下游总数与读回数量不一致，已停止替换。')
      }
      return [...refs.values()]
    }
    if (!nextCursor || nextCursor === after) {
      throw new IssueIntakeError('SPLIT_REPLACE_DOWNSTREAM_READ_FAILED', '旧子单下游阻塞分页游标未前进，无法确认全部下游，未执行替换。')
    }
    after = nextCursor
  }
  throw new IssueIntakeError('SPLIT_REPLACE_DOWNSTREAM_READ_FAILED', '旧子单下游阻塞分页超过安全读取上限，未执行替换。')
}

function detectDependencyCycle(edges, startKey, targetKey) {
  // Returns true if targetKey can reach startKey via directed "blockedBy" edges (so adding targetKey -> startKey creates a cycle).
  const visited = new Set()
  const stack = [targetKey]
  while (stack.length > 0) {
    const cur = stack.pop()
    if (cur === startKey) return true
    if (visited.has(cur)) continue
    visited.add(cur)
    const next = edges.get(cur)
    if (next) for (const dep of next) stack.push(dep)
  }
  return false
}

function collectOldChildOutcomes({ oldRef, oldSplit, oldIssue, oldSnapshot, options, spaceId, extra = [], ownNote = () => false }) {
  const outcomes = []
  const seen = new Set()
  const add = text => {
    const sanitized = sanitizeRecordText(String(text ?? '').trim()).text
    if (!sanitized || seen.has(sanitized)) return
    seen.add(sanitized)
    outcomes.push(sanitized)
  }
  for (const item of Array.isArray(oldSplit?.splitMeta?.existingOutcomes) ? oldSplit.splitMeta.existingOutcomes : []) add(item)
  for (const item of extra) add(item)
  for (const pr of Array.isArray(oldIssue?.closedByPullRequestsReferences) ? oldIssue.closedByPullRequestsReferences : []) {
    if (pr?.url || pr?.number) add('关联 PR：' + (pr.url ?? ('#' + pr.number)))
  }
  const wrStore = options.workRecordStore ?? options.workStore ?? null
  const workRecords = wrStore?.list?.({ issueKey: oldRef.key, spaceId }) ?? []
  for (const wr of workRecords) {
    add('工作记录：' + (wr.commentUrl ?? wr.workKey) + (wr.kind ? '（' + wr.kind + '）' : ''))
  }
  const oldParticipation = options.participationStore?.getIssue?.(oldRef.key) ?? null
  for (const a of Array.isArray(oldParticipation?.assignments) ? oldParticipation.assignments : []) {
    if (!a || a.status === 'cancelled' || a.status === 'dispatch-failed') continue
    add('参与记录：' + (a.assignmentId ?? a.sessionId ?? a.label ?? 'unknown') + '（' + a.status + '）')
  }
  if (Array.isArray(oldParticipation?.pendingReports) && oldParticipation.pendingReports.length > 0) {
    add('待同步参与上报：' + oldParticipation.pendingReports.length + ' 条')
  }
  const prs = (options.executionPrStore?.list?.() ?? []).filter(pr => pr && pr.spaceId === spaceId && (pr.issueKey === oldRef.key || (pr.repoKey === oldRef.repoKey && pr.number === oldRef.number)))
  for (const pr of prs) {
    add('执行 PR：' + (pr.pr?.url ?? pr.verification?.url ?? (pr.pr?.number ? '#' + pr.pr.number : pr.id)))
  }
  for (const r of issueReviews(options, oldRef, spaceId)) add('审查记录：' + (r.id ?? r.status ?? '已登记'))
  for (const a of issueAdjudications(options, oldRef, spaceId)) add('仲裁记录：' + (a.id ?? a.conclusion ?? '已登记'))
  for (const c of Array.isArray(oldSnapshot?.comments) ? oldSnapshot.comments : []) {
    if (ownNote(c)) continue
    if (c?.url) add('旧单评论：' + c.url)
  }
  return outcomes
}

async function deliverOwnerNotice({ ownerSessionId, notifyOwner, noticeId, text }) {
  if (!ownerSessionId) {
    return { status: 'pending', delivered: false, sessionId: null, reason: '仓库负责人会话未登记，待后续同步。', noticeText: text }
  }
  if (typeof notifyOwner !== 'function') {
    return { status: 'pending', delivered: false, sessionId: ownerSessionId, reason: '未配置负责人通知投递器，待同步。', noticeText: text }
  }
  try {
    const delivered = await notifyOwner({ sessionId: ownerSessionId, noticeId, text })
    return delivered?.accepted === true
      ? { status: 'delivered', delivered: true, sessionId: ownerSessionId, noticeId: delivered.noticeId ?? noticeId }
      : { status: 'pending', delivered: false, sessionId: ownerSessionId, reason: delivered?.reason ?? '负责人会话当前未确认接收。', noticeText: text }
  } catch (error) {
    return { status: 'pending', delivered: false, sessionId: ownerSessionId, reason: String(error?.message ?? error), noticeText: text }
  }
}

function assessAutonomousReplaceEligibility({ ref, oldRef, oldSplit, oldIntake, oldIssue, oldSnapshot, options, spaceId, sessionId, ownNote, closingStarted }) {
  const reasons = []
  const isCreator = oldSplit?.splitMeta?.source === 'executor-authorized-split'
    && oldSplit?.authorization?.originSessionId === sessionId
    && oldSplit?.splitMeta?.originTicketKey === ref.key
  if (!isCreator) reasons.push('当前会话不是该子单的创建执行者')
  if (Array.isArray(oldSnapshot?.assignees) && oldSnapshot.assignees.length > 0) {
    reasons.push('旧子单已有远端指派人：' + oldSnapshot.assignees.join(', '))
  }
  const execRec = options.executionStore?.getByIssue?.(oldRef.repoKey, oldRef.number)
    ?? (options.executionStore?.list?.() ?? []).find(e => e && (e.issueKey === oldRef.key || (e.repoKey === oldRef.repoKey && e.number === oldRef.number)))
    ?? null
  if (execRec) reasons.push('旧子单已建立执行记录或已开工（' + (execRec.status ?? execRec.id) + '）')
  for (const act of Array.isArray(oldIntake?.activity) ? oldIntake.activity : []) {
    if (NON_EMPTY_ACTIVITY_TYPES.has(act?.type)) {
      reasons.push('旧子单已有交办或开工活动记录：' + act.type)
      break
    }
  }
  if (oldIssue?.state === 'CLOSED' && !(closingStarted && oldIssue.stateReason === 'NOT_PLANNED' && oldSnapshot.comments.some(ownNote))) {
    reasons.push('旧子单已关闭（' + (oldIssue.stateReason ?? 'UNKNOWN') + '）')
  }
  if (Array.isArray(oldIssue?.subIssues) && oldIssue.subIssues.length > 0) {
    reasons.push('旧子单下已挂有子单，需负责人核定')
  }
  if (Array.isArray(oldSplit?.splitMeta?.existingOutcomes) && oldSplit.splitMeta.existingOutcomes.length > 0) {
    reasons.push('旧子单已登记既有成果')
  }
  if (Array.isArray(oldIssue?.closedByPullRequestsReferences) && oldIssue.closedByPullRequestsReferences.length > 0) {
    reasons.push('旧子单已关联 PR')
  }
  const wrStore = options.workRecordStore ?? options.workStore ?? null
  const wrCount = (wrStore?.list?.({ issueKey: oldRef.key, spaceId }) ?? []).length
  if (wrCount > 0) reasons.push('旧子单已有工作记录留档（' + wrCount + ' 条）')
  const oldParticipation = options.participationStore?.getIssue?.(oldRef.key) ?? null
  const activePartCount = (Array.isArray(oldParticipation?.assignments) ? oldParticipation.assignments : []).filter(a => a && a.status !== 'cancelled' && a.status !== 'dispatch-failed').length
  if (activePartCount > 0) reasons.push('旧子单已有参与职责记录（' + activePartCount + ' 条）')
  const pendingPartCount = Array.isArray(oldParticipation?.pendingReports) ? oldParticipation.pendingReports.length : 0
  if (pendingPartCount > 0) reasons.push('旧子单存在待同步参与上报（' + pendingPartCount + ' 条）')
  const prCount = (options.executionPrStore?.list?.() ?? []).filter(pr => pr && pr.spaceId === spaceId && (pr.issueKey === oldRef.key || (pr.repoKey === oldRef.repoKey && pr.number === oldRef.number))).length
  if (prCount > 0) reasons.push('旧子单已有关联执行 PR（' + prCount + ' 条）')
  const reviewCount = issueReviews(options, oldRef, spaceId).length
  if (reviewCount > 0) reasons.push('旧子单已有审查记录（' + reviewCount + ' 条）')
  const adjCount = issueAdjudications(options, oldRef, spaceId).length
  if (adjCount > 0) reasons.push('旧子单已有仲裁记录（' + adjCount + ' 条）')
  const outcomeComments = (Array.isArray(oldSnapshot?.comments) ? oldSnapshot.comments : []).filter(c => !ownNote(c))
  if (outcomeComments.length > 0) reasons.push('旧子单已有讨论/成果评论（' + outcomeComments.length + ' 条）')
  return { eligible: reasons.length === 0, reasons }
}

function buildReplaceNoteBody({ fromRef, toRef, role, reason, preservedOutcomes, downstreamRefs }) {
  const marker = buildReplaceNoteMarker(fromRef.key, toRef.key, role)
  const header = role === 'old'
    ? '### 子单已被替换（不计作完成）'
    : '### 本单为纠错替代子单'
  const relationLine = role === 'old'
    ? `- 替代对象：${shortRefLabel(toRef)}（${toRef.url}）`
    : `- 被替换原单：${shortRefLabel(fromRef)}（${fromRef.url}，以 NOT_PLANNED 关闭，不计作完成）`
  const lines = [
    marker,
    header,
    '',
    relationLine,
    '- 替换原因：' + reason,
    '- 下游重绑：' + (downstreamRefs.length > 0 ? downstreamRefs.map(shortRefLabel).join(', ') : '无'),
  ]
  if (preservedOutcomes.length > 0) {
    lines.push('', '#### 保留的有效成果与证据', ...preservedOutcomes.map(item => '- ' + item))
  }
  lines.push('', '- 说明：本替换保留有效证据与下游等待关系，原父单继续保持可执行资格，旧单不计作完成。')
  return lines.join('\n') + '\n'
}

async function ensureReplaceNoteComment({ ghBase, targetRef, marker, markdown, digest, viewer, readSnapshot, postComment, beforeWrite }) {
  const snapshot = () => readSnapshot({ ...ghBase, ref: targetRef })
  const matching = issue => {
    const notes = issue.comments.filter(comment => comment.body.includes(marker))
    if (notes.length === 0) return null
    const verified = notes.filter(comment => ownReplacementNote(comment, digest, viewer))
    if (verified.length !== 1) {
      throw new IssueIntakeError('SPLIT_REPLACE_NOTE_UNVERIFIED', '无法唯一核实替换互链评论：' + targetRef.key)
    }
    return verified[0]
  }
  const existing = matching(await snapshot())
  if (existing) return { status: 'reused', url: existing.url }
  await beforeWrite()
  await postComment({ ...ghBase, ref: targetRef, markdown })
  const posted = matching(await snapshot())
  if (!posted) throw new IssueIntakeError('SPLIT_REPLACE_NOTE_UNVERIFIED', '未能回读替换互链评论：' + targetRef.key)
  return { status: 'posted', url: posted.url }
}

async function syncReplacementPlan({ ghOptions, readSnapshot, planUpdate, beforeWrite, ledgerOptions = null, auth = null, sessionId = null, nowIso = null, planKey = null, mergeContext = null }) {
  const workStore = ledgerOptions?.workStore ?? null
  const now = () => nowIso ?? new Date().toISOString()
  let planRecord = null
  try {
    if (!planUpdate) return { status: 'conflict', wrote: false, verified: false, reason: '缺少可核实的原计划基线，需负责人核对。' }
    await beforeWrite()
    const issue = await readSnapshot(ghOptions)
    const desired = prepareIssuePlan(ghOptions.ref, planUpdate.plan)
    const latestPlanRecord = workStore && planKey ? (workStore.get?.(ghOptions.ref.key, planKey) ?? null) : null
    if (latestPlanRecord && hasUncertainWrite(latestPlanRecord)) {
      const isOwnWrite = latestPlanRecord.expectedDigest === desired.digest || latestPlanRecord.pendingPlan?.plan?.digest === desired.digest
      if (!isOwnWrite) {
        return {
          status: 'unverified', wrote: false, verified: false, workKey: latestPlanRecord.workKey,
          reason: '替换期间出现未核实的其他计划写回记录，已保留原台账且未覆盖远端。',
        }
      }
      const checked = await reconcilePendingPlanWrite({
        options: ledgerOptions, ref: ghOptions.ref, record: latestPlanRecord,
        preflight: { viewer: ghOptions.viewer, cleanEnv: ghOptions.cleanEnv, issue },
        viewer: ghOptions.viewer, now, sessionId,
      })
      if (checked) {
        return {
          status: checked.status, wrote: checked.wrote === true, verified: checked.verified === true,
          workKey: latestPlanRecord.workKey, url: checked.comment?.url ?? null, reason: checked.reason ?? null,
        }
      }
    } else if (workStore && latestPlanRecord) {
      const lateLedgerBlock = checkBlockingPlanLedgerState(latestPlanRecord)
      const ownPendingPlan = latestPlanRecord.pendingPlan?.plan?.digest === desired.digest
      const hasPendingNow = latestPlanRecord.status === 'deferred' || Boolean(latestPlanRecord.pendingPlan?.plan) || hasPendingParticipantReports(latestPlanRecord)
      const pendingChangedLate = !ownPendingPlan && (
        mergeContext?.snapshot !== undefined
          ? planLedgerSnapshot(latestPlanRecord) !== mergeContext.snapshot
          : hasPendingNow
      )
      if (lateLedgerBlock || pendingChangedLate) {
        return {
          status: lateLedgerBlock?.status ?? latestPlanRecord.status ?? 'deferred',
          wrote: false, verified: false,
          workKey: lateLedgerBlock?.workKey ?? latestPlanRecord.workKey ?? planKey,
          reason: lateLedgerBlock?.reason ?? '替换期间本地计划台账发生离线或待决变化，已保留最新台账且未覆盖。',
        }
      }
    }
    const located = locatePlanComment(issue.comments, ghOptions.ref)
    if (located.status !== 'unique' || located.comment.url !== planUpdate.url || ![planUpdate.digest, desired.digest].includes(located.comment.digest)) {
      if (workStore && latestPlanRecord) {
        const remoteMeta = located.status === 'unique' ? { rawId: located.comment.rawId, url: located.comment.url, author: located.comment.author, digest: located.comment.digest } : null
        finalizePlanConflict(ledgerOptions, latestPlanRecord, now, {
          comment: remoteMeta, local: desired, base: mergeContext?.mergeBase ?? latestPlanRecord.pendingPlan?.basePlan ?? latestPlanRecord.baseline?.plan ?? null,
          remote: located.status === 'unique' ? parseIssuePlan(sanitizeReadbackBody(located.comment.body).text, ghOptions.ref.key) : null,
          reason: '原计划评论已变化，保留远端内容，需核对后合并。',
        })
      }
      return { status: 'conflict', wrote: false, verified: false, reason: '原计划评论已变化，保留远端内容，需核对后合并。' }
    }
    if (workStore && auth && planKey) {
      planRecord = latestPlanRecord ?? newPlanRecord(ghOptions.ref, auth, desired, sessionId, now())
      const preservePending = mergeContext?.preservePending === true || planUpdate.preservePending === true
      const remoteParsed = parseIssuePlan(sanitizeReadbackBody(located.comment.body).text, ghOptions.ref.key)
      planRecord.pendingPlan = {
        action: 'update',
        plan: desired,
        baseDigest: preservePending ? (mergeContext?.pendingBaseDigest ?? planUpdate.pendingBaseDigest ?? located.comment.digest) : located.comment.digest,
        basePlan: preservePending ? (mergeContext?.mergeBase ?? planUpdate.mergeBase ?? remoteParsed) : (remoteParsed?.valid ? remoteParsed : (planRecord.baseline?.plan ?? null)),
      }
      planRecord.baseline = planRecord.baseline ?? planBaselineOf(located.comment, remoteParsed?.valid ? remoteParsed : desired, now())
    }
    const writeHooks = planRecord
      ? buildPlanWriteHooks({ options: ledgerOptions, record: planRecord, now, sessionId, viewer: ghOptions.viewer })
      : {}
    const result = await syncIssuePlan({
      ...ghOptions, reference: ghOptions.ref.key, action: 'update', expectedCommentDigest: located.comment.digest,
      plan: planUpdate.plan, record: planUpdate.record,
      preflight: { viewer: ghOptions.viewer, cleanEnv: ghOptions.cleanEnv, issue },
      ...writeHooks,
    })
    if (planRecord) {
      const hasPendingReports = hasPendingParticipantReports(planRecord)
      if (result?.status === 'conflict') finalizePlanConflict(ledgerOptions, planRecord, now, result)
      else if (result?.status === 'ambiguous') finalizePlanAmbiguous(ledgerOptions, planRecord, now, result.candidates, result.reason)
      else if (result?.status === 'unchanged' && planRecord.status !== 'verified' && !hasPendingReports && result.comment) {
        finalizePlanVerified(ledgerOptions, planRecord, now, sessionId, ghOptions.viewer, result.comment, result.plan ?? desired)
      }
    }
    return {
      status: result.status, wrote: result.wrote, verified: result.verified,
      ...(planRecord ? { workKey: planRecord.workKey } : {}),
      url: result.comment?.url ?? null, reason: result.reason ?? null,
    }
  } catch (error) {
    if (error?.replacementEscalation) throw error
    if (planRecord && !planRecord.pendingWrite && workStore) {
      const deferred = deferPlanOffline(ledgerOptions, planRecord, now, String(error?.message ?? error))
      return { status: deferred.record.status, wrote: false, verified: false, workKey: planRecord.workKey, reason: String(error?.message ?? error) }
    }
    if (planRecord && planRecord.pendingWrite) {
      return { status: 'unverified', wrote: true, verified: false, workKey: planRecord.workKey, reason: String(error?.message ?? error) }
    }
    return { status: error?.code ?? 'sync-failed', wrote: false, verified: false, reason: String(error?.message ?? error) }
  }
}

function linkMatchesRef(link, ref) {
  if (typeof link !== 'string' || !link.trim()) return false
  const trimmed = link.trim()
  if (trimmed === shortRefLabel(ref) || trimmed === ref.key || trimmed === ref.url) return true
  try {
    return parseWorkReference(trimmed).key === ref.key
  } catch {
    return false
  }
}

function updatePlanStepsForReplace(steps, stepId, oldRef, newRef, reasonText) {
  const oldLabel = shortRefLabel(oldRef)
  const newLabel = shortRefLabel(newRef)
  return (Array.isArray(steps) ? steps : []).map(step => {
    const updatedChildren = updatePlanStepsForReplace(step.children, stepId, oldRef, newRef, reasonText)
    const matchesLink = linkMatchesRef(step.link, oldRef)
    if (matchesLink || (step.id === stepId && (!step.link || matchesLink))) {
      return {
        ...step,
        status: 'split',
        link: newLabel,
        reason: reasonText || ('已将 ' + oldLabel + ' 替换为 ' + newLabel + '（旧单 NOT_PLANNED 关闭，不计作完成）'),
        children: updatedChildren,
      }
    }
    return { ...step, children: updatedChildren }
  })
}

function rebindArrangementForReplace({ arrangementStore, rootKey, oldRef, newRef, newTitle, downstreamKeys, reason, nowIso }) {
  if (!arrangementStore?.getByRoot) return { updated: false, reason: 'no-store' }
  const current = arrangementStore.getByRoot(rootKey) ?? arrangementStore.findByTicket?.(oldRef.key) ?? null
  if (!current || !Array.isArray(current.tickets)) return { updated: false, reason: 'not-arranged' }
  let changed = false
  const next = structuredClone(current)
  let oldTicket = null
  for (const ticket of next.tickets) {
    if (ticket.key === oldRef.key) {
      oldTicket = ticket
      if (!ticket.excluded) { ticket.excluded = true; ticket.updatedAt = nowIso; changed = true }
      const noteSuffix = '已被 ' + newRef.key + ' 替换（NOT_PLANNED）：' + reason
      if (!String(ticket.note ?? '').includes(newRef.key)) {
        ticket.note = ticket.note ? ticket.note + '；' + noteSuffix : noteSuffix
        changed = true
      }
    }
  }
  const hasNew = next.tickets.some(t => t.key === newRef.key)
  if (!hasNew && (oldTicket || next.tickets.some(t => Array.isArray(t.after) && t.after.includes(oldRef.key)))) {
    next.tickets.push({
      key: newRef.key,
      title: newTitle ?? newRef.key,
      role: 'child',
      executable: true,
      included: true,
      after: oldTicket ? (oldTicket.after ?? []).filter(k => k !== oldRef.key && k !== newRef.key) : [],
      priority: oldTicket?.priority ?? 0,
      hold: oldTicket?.hold === true,
      holdReason: oldTicket?.holdReason ?? null,
      kind: oldTicket?.kind ?? 'child',
      excluded: false,
      note: '替代 ' + oldRef.key + '：' + reason,
      updatedAt: nowIso,
    })
    changed = true
  }
  const dSet = new Set(downstreamKeys)
  for (const ticket of next.tickets) {
    if (ticket.key === oldRef.key || ticket.key === newRef.key) continue
    const afterList = Array.isArray(ticket.after) ? ticket.after : []
    if (!afterList.includes(oldRef.key) && !dSet.has(ticket.key)) continue
    const updated = [...new Set([...afterList.filter(k => k !== oldRef.key), newRef.key])]
    if (updated.length !== afterList.length || updated.some((k, i) => k !== afterList[i])) {
      ticket.after = updated
      ticket.updatedAt = nowIso
      changed = true
    }
  }
  if (!changed) return { updated: false, reason: 'unchanged' }
  next.revision = current.revision + 1
  next.updatedAt = nowIso
  arrangementStore.put(next, { expectedRevision: current.revision })
  return { updated: true, revision: next.revision }
}

/** Managed public entry (#255): replace a wrong split child, rebind downstream safely, cross-link, and close old NOT_PLANNED. */
export async function executeReplaceSplitIssue(options) {
  const sessionId = requireSession(options.agent)
  const ref = parseWorkReference(options.reference)
  const oldRef = parseWorkReference(options.oldReference)
  if (oldRef.repoKey !== ref.repoKey) {
    throw new IssueIntakeError('OWNER_SPLIT_CROSS_REPO_FORBIDDEN', '只能替换同仓子单，禁止跨仓操作。')
  }
  if (oldRef.key === ref.key) {
    throw new IssueIntakeError('OWNER_SPLIT_SELF_FORBIDDEN', '不能把父单本身作为待替换子单。')
  }
  const reasonSan = sanitizeRecordText(String(options.reason ?? '').trim())
  if (!reasonSan.text) {
    throw new IssueIntakeError('SPLIT_REPLACE_REASON_REQUIRED', '必须提供非空替换原因 reason。')
  }
  const spec = normalizeExecutorChildSpec(options.replacement, ref)
  if (spec.kind === 'existing' && spec.ref.key === oldRef.key) {
    throw new IssueIntakeError('OWNER_SPLIT_SELF_FORBIDDEN', '替代子单不能与被替换的旧子单相同。')
  }
  const policy = normalizePolicy(options.policy)
  const readIssue = options.readIssue ?? readGitHubIssue
  const readSnapshot = options.readIssueSnapshot ?? readIssueSnapshot
  const readSubIssuesPage = options.readSubIssuesPage ?? readGitHubSubIssuesPage
  const readBlockingPage = options.readBlockingIssuesPage ?? readGitHubBlockingIssuesPage
  const listRepoIssuesPage = options.listRepoIssuesPage ?? listGitHubRepoIssuesPage
  const createSubIssue = options.createSubIssue ?? createGitHubSubIssue
  const linkSubIssue = options.linkSubIssue ?? linkGitHubSubIssue
  const addIssueDependency = options.addIssueDependency ?? addGitHubIssueDependency
  const removeIssueDependency = options.removeIssueDependency ?? removeGitHubIssueDependency
  const postComment = options.postIssueComment ?? postIssueComment
  const closeIssue = options.closeGitHubIssue ?? closeGitHubIssue
  const nowIso = (options.now instanceof Date ? options.now : (options.now ? new Date(options.now) : new Date())).toISOString()

  const preAuth = authorize(options, ref, sessionId, { forWrite: false })
  if (preAuth.role !== 'execution' && preAuth.role !== 'owner') {
    throw new WorkRecordError('WORK_RECORD_ROLE_DUTY', '只有当前工单的创建执行者或所属仓库负责人可以替换拆分后的子单。')
  }
  if (preAuth.role === 'execution' && isSummaryIntake(preAuth.intake)) {
    throw new IssueIntakeError('EXECUTOR_SPLIT_SUMMARY_ONLY', ref.key + ' 已转为纯汇总单，不再保留执行者拆单或替换资格。')
  }
  const initialAuth = authorize(options, ref, sessionId, { forWrite: true })
  if (initialAuth.role !== 'execution' && initialAuth.role !== 'owner') {
    throw new WorkRecordError('WORK_RECORD_ROLE_DUTY', '只有当前工单的创建执行者或所属仓库负责人可以替换拆分后的子单。')
  }

  return withIssueLock(ref.key, async () => {
    const auth = authorize(options, ref, sessionId, { forWrite: true })
    if (auth.role !== 'execution' && auth.role !== 'owner') {
      throw new WorkRecordError('WORK_RECORD_ROLE_DUTY', '只有当前工单的创建执行者或所属仓库负责人可以替换拆分后的子单。')
    }
    if (typeof options.canAct === 'function' && !options.canAct(auth.space.id)) {
      throw new IssueIntakeError('EXECUTOR_SPLIT_CONTEXT_CHANGED', '空间当前不可执行写入操作，拒绝替换子单。')
    }
    const repo = boundRepoFor(auth.space, ref)
    const repoProhibition = findRepoProhibition(collectRepoProhibitions(auth.space, repo))
    if (repoProhibition.active) return { ...prohibitedSplitResult(ref, auth.role, repoProhibition.reason), oldRef }
    const policyProhibition = matchProhibition(policy, ref)
    if (policyProhibition) return { ...prohibitedSplitResult(ref, auth.role, policyProhibition.reason || '策略禁止当前替换操作。'), oldRef }

    const directRecord = options.intakeStore.getTakeover(ref)
    let rootRecord = directRecord?.plan ? directRecord : null
    if (!rootRecord) {
      rootRecord = (options.intakeStore.listTakeovers?.() ?? []).find(r => r.plan?.items?.some(item => item.key === ref.key && item.included && item.cancelled !== true)) ?? directRecord
    }
    if (!rootRecord) throw new IssueIntakeError('ITERATION_NOT_FOUND', ref.key + ' 尚未被 Hive 接管。')
    if (auth.role === 'execution' && isSummaryIntake(directRecord)) {
      throw new IssueIntakeError('EXECUTOR_SPLIT_SUMMARY_ONLY', ref.key + ' 已转为纯汇总单，不再保留执行者拆单或替换资格。')
    }
    const rootRef = {
      host: rootRecord.host, owner: rootRecord.owner, repo: rootRecord.repo, number: rootRecord.number,
      repoKey: rootRecord.repoKey, key: rootRecord.repoKey + '#' + rootRecord.number, url: rootRecord.url,
    }
    if (auth.role === 'execution') {
      assertInheritedStartAuthorization(auth.space, directRecord, rootRecord, options.intakeStore)
    }

    const ownerSplits = Array.isArray(rootRecord.plan?.ownerSplits) ? rootRecord.plan.ownerSplits : []
    const planItems = Array.isArray(rootRecord.plan?.items) ? rootRecord.plan.items : []
    const oldSplit = ownerSplits.find(s => s?.key === oldRef.key && s?.parentKey === ref.key) ?? null
    const oldPlanItem = planItems.find(item => item?.key === oldRef.key) ?? null
    if (!oldSplit || !oldPlanItem || oldPlanItem.parentKey !== ref.key) {
      throw new IssueIntakeError('SPLIT_REPLACE_TARGET_NOT_FOUND', oldRef.key + ' 不是 ' + ref.key + ' 下已登记的拆分对象，拒绝替换。')
    }
    const stepId = oldSplit.splitMeta?.originPlanStepId || 's1'
    const workStore = options.workStore ?? options.workRecordStore ?? null
    const ledgerOptions = workStore ? { ...options, workStore } : options
    const planKey = planSyncWorkKey(auth.intake.spaceId, ref.key)
    const initialPlanRecord = workStore?.get?.(ref.key, planKey) ?? null
    const parentParticipation = options.participationStore?.getIssue?.(ref.key) ?? null
    const isRecovery = oldPlanItem.cancelled === true && Boolean(oldPlanItem.replacementKey)
    if (!isRecovery) {
      const earlyPlanBlock = checkBlockingPlanLedgerState(initialPlanRecord)
      if (earlyPlanBlock) return { ...blockedSplitByPlanResult(ref, auth.role, earlyPlanBlock), oldRef, escalated: false }
      if (Array.isArray(parentParticipation?.pendingReports) && parentParticipation.pendingReports.length > 0) {
        const partBlock = checkParticipationReceiptBlock({ participation: parentParticipation, currentPlan: null, stepId, workKey: planKey })
        if (partBlock) return { ...blockedSplitByPlanResult(ref, auth.role, partBlock), oldRef, escalated: false }
      }
    }
    const dedupeKey = spec.dedupeKey && /^[A-Za-z0-9._-]{1,64}$/.test(String(spec.dedupeKey).trim())
      ? String(spec.dedupeKey).trim().toLowerCase()
      : 'rp-' + crypto.createHash('sha256').update(JSON.stringify({ parentKey: ref.key, oldKey: oldRef.key, stepId, spec: spec.kind === 'existing' ? spec.ref.key : { title: spec.title, scope: spec.scope } })).digest('hex').slice(0, 16)

    const ghOptions = {
      exec: options.exec, env: options.env ?? process.env, ghPath: options.ghPath ?? 'gh',
      repoPath: auth.route.repoPath, expectedLogin: auth.route.expectedLogin,
      originUrl: options.originUrl ?? null, ref, signal: options.signal ?? null,
    }
    let preflight
    try { preflight = await readGitHubForRecord(ghOptions) }
    catch (error) { mapPlanGitHubError(error) }
    const permissionGap = gapForPermission(preflight.repo, preflight.issue, ref)
    if (permissionGap) {
      return {
        status: 'needs-decision', wrote: false, verified: false, escalated: false, ref, oldRef, role: auth.role,
        viewer: preflight.viewer, gap: permissionGap, constraints: { ...EXECUTOR_SPLIT_CONSTRAINTS, keepParentExecutable: true, countedAsCompleted: false },
      }
    }
    const ghBase = { exec: options.exec, repoPath: auth.route.repoPath, originUrl: options.originUrl ?? null, env: options.env ?? process.env, ghPath: options.ghPath ?? 'gh' }
    const readChecked = async targetRef => {
      try {
        const detail = await readIssue({ ...ghBase, ref: targetRef })
        if (!detail || typeof detail !== 'object' || !detail.state) throw new Error('empty or invalid issue payload')
        return detail
      } catch (error) {
        const wrapped = new IssueIntakeError('EXECUTOR_SPLIT_READ_FAILED', '读取工单 ' + targetRef.key + ' 失败，未继续替换。')
        wrapped.cause = error
        throw wrapped
      }
    }

    const parentIssue = await readChecked(ref)
    if (parentIssue.state === 'CLOSED') throw new IssueIntakeError('OWNER_SPLIT_PARENT_CLOSED', ref.key + ' 已关闭，不能替换子单。')
    const oldIssue = await readChecked(oldRef)
    if (oldIssue.state === 'CLOSED' && oldIssue.stateReason === 'COMPLETED') {
      throw new IssueIntakeError('SPLIT_REPLACE_ALREADY_COMPLETED', oldRef.key + ' 已以 COMPLETED 关闭，拒绝改标为被替换。')
    }
    const oldSnapshot = await readSnapshot({ ...ghBase, ref: oldRef })
    const priorPending = findPendingSplitReplace(rootRecord, directRecord, ref.key, oldRef.key, stepId, dedupeKey)
    const progress = { ...priorPending?.progress }
    const ownNote = comment => ownReplacementNote(comment, progress.notes?.old?.digest, preflight.viewer)
    const planOptions = { ...ghOptions, viewer: preflight.viewer, cleanEnv: preflight.env }
    let wrote = false
    const writePendingReplace = (childRef, stage, reasonText, extra = {}) => {
      const saved = options.intakeStore.recordActivity({
        repoKey: rootRef.repoKey, number: rootRef.number, type: 'split-replace-pending', sessionId,
        detail: {
          parentKey: ref.key, oldKey: oldRef.key, stepId, dedupeKey,
          childKey: childRef?.key ?? null, childUrl: childRef?.url ?? null,
          stage, intentAt: priorPending?.intentAt ?? extra.intentAt ?? nowIso, progress,
          reason: reasonText ? sanitizeRecordText(String(reasonText)).text : null,
        },
      })
      if (saved?.found !== true) {
        throw new IssueIntakeError('EXECUTOR_SPLIT_PERSIST_FAILED', '无法持久化替换进度，已停止后续操作。')
      }
    }

    const assertEligible = (issue, snapshot) => {
      if (auth.role === 'owner') return
      const eligibility = assessAutonomousReplaceEligibility({
        ref, oldRef, oldSplit, oldIntake: options.intakeStore.getTakeover(oldRef),
        oldIssue: issue, oldSnapshot: snapshot, options, spaceId: auth.space.id, sessionId,
        ownNote, closingStarted: progress.closingStarted === true,
      })
      if (!eligibility.eligible) {
        const error = new IssueIntakeError('SPLIT_REPLACE_REQUIRES_OWNER', '替换前复核需要负责人接手。')
        error.replacementEscalation = async () => {
          const text = '拆分纠错需负责人接手：' + shortRefLabel(oldRef) + '\n原因：' + reasonSan.text + '\n复核依据：' + eligibility.reasons.join('；')
          const noticeId = 'split-replace-escalate-' + crypto.createHash('sha256').update(oldRef.key + '|' + eligibility.reasons.join('|')).digest('hex').slice(0, 16)
          const ownerNotification = await deliverOwnerNotice({ ownerSessionId: repo.owner?.sessionId ?? null, notifyOwner: options.notifyOwner, noticeId, text })
          return { status: 'requires-owner', wrote, verified: false, escalated: true, ref, rootRef, oldRef, reasons: eligibility.reasons, ownerNotification,
            constraints: { ...EXECUTOR_SPLIT_CONSTRAINTS, keepParentExecutable: true, countedAsCompleted: false } }
        }
        throw error
      }
    }

    const assertCanWriteNow = async () => {
      const currentAuth = authorize(options, ref, sessionId, { forWrite: true })
      if (currentAuth.role !== auth.role) {
        throw new WorkRecordError('WORK_RECORD_ROLE_DUTY', '写前复核发现角色已变化，已停止替换。')
      }
      if (canonicalPath(currentAuth.route.repoPath) !== canonicalPath(ghOptions.repoPath)) {
        throw new WorkRecordError('WORK_RECORD_ROUTE_MISMATCH', '写前复核发现工作树路由变化，已停止替换。')
      }
      if (currentAuth.route.expectedLogin.toLowerCase() !== preflight.viewer.toLowerCase()) {
        throw new WorkRecordError('WORK_RECORD_ACCOUNT_MISMATCH', '写前复核发现 GitHub 账号不一致，已停止替换。')
      }
      if (typeof options.canAct === 'function' && !options.canAct(currentAuth.space.id)) {
        throw new IssueIntakeError('EXECUTOR_SPLIT_CONTEXT_CHANGED', '写前复核发现空间不可写，已停止替换。')
      }
      if (currentAuth.role === 'execution') {
        const issue = await readChecked(oldRef)
        const snapshot = await readSnapshot({ ...ghBase, ref: oldRef })
        assertEligible(issue, snapshot)
      }
      return currentAuth
    }

    let planMergeContext = progress.planUpdate?.preservePending
      ? { preservePending: true, pendingBaseDigest: progress.planUpdate.pendingBaseDigest ?? null, mergeBase: progress.planUpdate.mergeBase ?? null, hasPendingReports: false, snapshot: planLedgerSnapshot(initialPlanRecord) }
      : { preservePending: false, pendingBaseDigest: null, mergeBase: null, hasPendingReports: false, snapshot: planLedgerSnapshot(initialPlanRecord) }
    const finishPlanSync = async (newRef, result) => {
      const planSync = await syncReplacementPlan({
        ghOptions: planOptions, readSnapshot, planUpdate: progress.planUpdate,
        beforeWrite: assertCanWriteNow,
        ledgerOptions, auth, sessionId, nowIso, planKey, mergeContext: planMergeContext,
      })
      wrote ||= planSync.wrote
      if (!planSync.verified) return { ...result, status: 'plan-sync-pending', wrote, verified: false, planSync }
      writePendingReplace(newRef, 'completed', reasonSan.text)
      const text = [
        '拆分纠错替换完成：' + shortRefLabel(oldRef) + ' → ' + shortRefLabel(newRef),
        '原因：' + (progress.planUpdate?.record?.reason ?? reasonSan.text),
        '下游重绑：' + (progress.downstreamKeys?.join(', ') || '无'),
        '旧单以 NOT_PLANNED 关闭，原父单保持可执行。',
      ].join('\n')
      const noticeId = 'split-replace-' + crypto.createHash('sha256').update(oldRef.key + '|' + newRef.key).digest('hex').slice(0, 16)
      const ownerNotification = await deliverOwnerNotice({ ownerSessionId: repo.owner?.sessionId ?? null, notifyOwner: options.notifyOwner, noticeId, text })
      return { ...result, status: 'replaced', wrote, verified: true, planSync, ownerNotification }
    }

    // A closed and locally recorded replacement has only the plan comment left to synchronize.
    if (oldPlanItem.cancelled === true && oldPlanItem.replacementKey) {
      const priorNewRef = parseWorkReference(oldPlanItem.replacementKey)
      if (spec.kind === 'existing' && spec.ref.key !== priorNewRef.key) {
        throw new IssueIntakeError('SPLIT_REPLACE_ALREADY_REPLACED', oldRef.key + ' 已被 ' + priorNewRef.key + ' 替换。')
      }
      if (oldIssue.state !== 'CLOSED' || oldIssue.stateReason !== 'NOT_PLANNED') {
        throw new IssueIntakeError('SPLIT_REPLACE_CLOSE_UNVERIFIED', '旧子单的关闭状态已发生变化，需负责人核对。')
      }
      const priorNewIssue = await readChecked(priorNewRef)
      const result = {
        ref, rootRef, escalated: false,
        oldChild: { key: oldRef.key, url: oldRef.url, state: 'CLOSED', stateReason: 'NOT_PLANNED', countedAsCompleted: false },
        newChild: { key: priorNewRef.key, url: priorNewRef.url, title: priorNewIssue.title, created: false, parentLinkVerified: parentIssue.subIssues.some(item => item.key === priorNewRef.key), childParentVerified: priorNewIssue.parent?.key === ref.key },
        preservedOutcomes: collectOldChildOutcomes({ oldRef, oldSplit, oldIssue, oldSnapshot, options, spaceId: auth.space.id, ownNote }),
        downstreamRebound: [], arrangementUpdated: false, planSync: null, ownerNotification: null,
        constraints: { ...EXECUTOR_SPLIT_CONSTRAINTS, keepParentExecutable: true, countedAsCompleted: false },
      }
      const latestLedger = workStore?.get?.(ref.key, planKey) ?? initialPlanRecord
      const ledgerSettled = !checkBlockingPlanLedgerState(latestLedger) && !latestLedger?.pendingPlan?.plan
      if (priorPending?.stage === 'completed' && progress.planUpdate && ledgerSettled) return { ...result, status: 'reused', wrote: false, verified: true }
      return await finishPlanSync(priorNewRef, result)
    }
    assertEligible(oldIssue, oldSnapshot)

    const located = locatePlanComment(preflight.issue.comments, ref)
    if (located.status === 'none') throw new IssuePlanError('PLAN_NOT_FOUND', '原单尚未落地唯一执行计划评论，无法替换拆分对象。')
    if (located.status !== 'unique') throw new IssuePlanError('PLAN_AMBIGUOUS', located.reason || '原单计划评论不唯一，须先核对后再替换。')
    const currentPlan = parseIssuePlan(located.comment.body, ref.key)
    if (!currentPlan.valid) throw new IssuePlanError('PLAN_INVALID', '原单计划评论存在结构错误，须先修正后再替换。')
    const latestPlanForBaseline = workStore?.get?.(ref.key, planKey) ?? initialPlanRecord
    const baselineCheck = evaluateSplitPlanBaseline({
      planRecord: latestPlanForBaseline,
      currentPlan,
      locatedComment: located.comment,
      stepId,
    })
    if (!baselineCheck.ok) return { ...blockedSplitByPlanResult(ref, auth.role, baselineCheck.block), oldRef, escalated: false }
    const participationBlock = checkParticipationReceiptBlock({
      participation: options.participationStore?.getIssue?.(ref.key) ?? parentParticipation,
      currentPlan,
      stepId,
      workKey: planKey,
    })
    if (participationBlock) return { ...blockedSplitByPlanResult(ref, auth.role, participationBlock), oldRef, escalated: false }
    const effectivePlan = baselineCheck.basePlanForSync
    planMergeContext = {
      preservePending: baselineCheck.preservePending,
      pendingBaseDigest: baselineCheck.pendingBaseDigest,
      mergeBase: baselineCheck.mergeBase,
      hasPendingReports: baselineCheck.hasPendingReports,
      snapshot: planLedgerSnapshot(baselineCheck.planRecord ?? latestPlanForBaseline),
    }
    const originStep = findPlanStep(effectivePlan.steps, stepId) ?? { id: stepId, title: oldSplit.splitMeta?.originPlanStepTitle ?? stepId }

    // Discover ALL downstream dependents before any write (fail closed on truncation or cross-repo).
    const downstreamMap = new Map()
    const addDownstreamRef = rawRef => {
      const dRef = typeof rawRef === 'string' ? parseWorkReference(rawRef) : rawRef
      if (dRef.repoKey !== ref.repoKey) {
        throw new IssueIntakeError('SPLIT_REPLACE_CROSS_REPO_DOWNSTREAM', '发现跨仓下游依赖 ' + dRef.key + '，拒绝自动重绑。')
      }
      if (dRef.key === ref.key) {
        throw new IssueIntakeError('SPLIT_REPLACE_DEPENDENCY_CYCLE', '父单不能依赖自身子单：' + dRef.key)
      }
      if (dRef.key === oldRef.key) return
      downstreamMap.set(dRef.key, dRef)
    }
    for (const item of planItems) {
      if (item?.included && item.cancelled !== true && Array.isArray(item.dependencies) && item.dependencies.includes(oldRef.key)) {
        addDownstreamRef(item.key)
      }
    }
    const arrangement = options.arrangementStore?.getByRoot?.(rootRef.key) ?? options.arrangementStore?.findByTicket?.(oldRef.key) ?? null
    for (const ticket of Array.isArray(arrangement?.tickets) ? arrangement.tickets : []) {
      if (Array.isArray(ticket?.after) && ticket.after.includes(oldRef.key)) addDownstreamRef(ticket.key)
    }
    const remoteBlocking = await loadAllBlockingIssues({ ref: oldRef, ghBase, readBlockingPage })
    for (const item of remoteBlocking) addDownstreamRef(item.key)
    for (const extraRef of Array.isArray(options.downstream) ? options.downstream : []) addDownstreamRef(extraRef)
    for (const key of progress.downstreamKeys ?? []) addDownstreamRef(key)
    const downstreamRefs = [...downstreamMap.values()]
    progress.downstreamKeys = [...downstreamMap.keys()]
    const downstreamDetails = []
    for (const dRef of downstreamRefs) {
      downstreamDetails.push({ ref: dRef, issue: await readChecked(dRef) })
    }

    // Build edge map (node -> set of blockedBy keys) for cycle detection when reusing an existing issue.
    const edgeMap = new Map()
    const addEdge = (from, to) => {
      if (!edgeMap.has(from)) edgeMap.set(from, new Set())
      edgeMap.get(from).add(to)
    }
    for (const item of planItems) {
      for (const dep of Array.isArray(item?.dependencies) ? item.dependencies : []) addEdge(item.key, dep)
    }
    for (const d of downstreamDetails) {
      for (const dep of Array.isArray(d.issue?.blockedBy) ? d.issue.blockedBy : []) {
        if (dep?.key) addEdge(d.ref.key, dep.key)
      }
    }
    if (spec.kind === 'existing') {
      if (downstreamMap.has(spec.ref.key)) {
        throw new IssueIntakeError('SPLIT_REPLACE_DEPENDENCY_CYCLE', '替代子单 ' + spec.ref.key + ' 是旧子单的下游，替换将形成循环依赖。')
      }
      const existingIssue = await readChecked(spec.ref)
      const existingContract = analyzeChildContract(existingIssue)
      if (existingContract.conflict) throw new IssueIntakeError('OWNER_SPLIT_OUTER_CONTRACT_CHANGED', existingContract.reason)
      const existingPrivilege = analyzePrivilegeExpansion(existingIssue)
      if (existingPrivilege.expanded) throw new IssueIntakeError('EXECUTOR_SPLIT_PRIVILEGE_EXPANSION', existingPrivilege.reason)
      for (const dep of Array.isArray(existingIssue?.blockedBy) ? existingIssue.blockedBy : []) {
        if (dep?.key) addEdge(spec.ref.key, dep.key)
      }
      for (const dep of spec.dependencies) addEdge(spec.ref.key, dep.key)
      for (const dRef of downstreamRefs) {
        if (detectDependencyCycle(edgeMap, dRef.key, spec.ref.key)) {
          throw new IssueIntakeError('SPLIT_REPLACE_DEPENDENCY_CYCLE', '替代子单 ' + spec.ref.key + ' 与下游 ' + dRef.key + ' 存在循环依赖。')
        }
      }
    }

    const preservedOutcomes = collectOldChildOutcomes({
      oldRef, oldSplit, oldIssue, oldSnapshot, options, spaceId: auth.space.id,
      ownNote, extra: [...(spec.existingOutcomes ?? []), ...(Array.isArray(options.preservedOutcomes) ? options.preservedOutcomes : [])],
    })

    if (!progress.planBaseline || (!progress.planUpdate && baselineCheck.preservePending)) {
      const { goal, explicitOrder, steps } = prepareIssuePlan(ref, effectivePlan)
      progress.planBaseline = { url: located.comment.url, digest: located.comment.digest, goal, explicitOrder, steps, note: effectivePlan.note ?? null }
    }

    // Reconcile or create/reuse new replacement child.
    let newRef = null
    let newIssue = null
    let createdNew = false
    const existingSubIssues = await loadAllSameRepoSubIssues({ parentIssue, ref, ghBase, readIssue, readSubIssuesPage })
    if (spec.kind === 'existing') {
      newRef = spec.ref
      newIssue = await readChecked(newRef)
      if (newIssue.state === 'CLOSED') throw new IssueIntakeError('OWNER_SPLIT_CHILD_UNREADABLE', newRef.key + ' 已关闭，不能作为替代子单。')
    } else if (priorPending?.childKey) {
      newRef = parseWorkReference(priorPending.childKey)
      newIssue = existingSubIssues.find(s => s.ref.key === newRef.key)?.issue ?? await readChecked(newRef)
    } else {
      const priorRemoteMatches = existingSubIssues.filter(s => s.marker && s.marker.parentKey === ref.key && s.marker.stepId === stepId && s.marker.dedupeKey === dedupeKey)
      if (priorRemoteMatches.length > 1) {
        throw new IssueIntakeError('EXECUTOR_SPLIT_RECONCILE_AMBIGUOUS', '父单下存在多个同标记替代子单，无法唯一核实。')
      }
      if (priorRemoteMatches.length === 1) {
        newRef = priorRemoteMatches[0].ref
        newIssue = priorRemoteMatches[0].issue
        writePendingReplace(newRef, 'reconciled-from-marker', '已从父单既有子单按隐藏标记核实并回填', { intentAt: priorPending?.intentAt ?? nowIso })
      } else if (priorPending) {
        const scanned = await findUnlinkedSameRepoMatchesByMarker({ ref, stepId, dedupeKey, intentAt: priorPending.intentAt ?? priorPending.at, ghBase, listRepoIssuesPage })
        if (scanned.matches.length > 1) throw new IssueIntakeError('EXECUTOR_SPLIT_RECONCILE_AMBIGUOUS', '此前替代建单结果不明，核对发现多个候选。')
        if (scanned.matches.length === 0) throw new IssueIntakeError('EXECUTOR_SPLIT_RECONCILE_PENDING', '此前替代建单结果不明，未唯一确定替代子单，不可重复创建。')
        newRef = parseWorkReference(scanned.matches[0].key)
        newIssue = await readChecked(newRef)
        writePendingReplace(newRef, 'reconciled-from-marker', '已从同仓工单按隐藏标记核实并回填', { intentAt: priorPending.intentAt ?? priorPending.at })
      }
    }

    const lateAuth = await assertCanWriteNow()
    const lateGhBase = { exec: options.exec, repoPath: lateAuth.route.repoPath, originUrl: options.originUrl ?? null, env: options.env ?? process.env, ghPath: options.ghPath ?? 'gh' }
    if (!newRef) {
      const renderedBody = buildExecutorSplitBody({
        parentRef: ref, rootRef, step: originStep,
        scope: spec.scope, acceptance: spec.acceptance,
        body: [spec.body, '替代说明：本子单替代 ' + shortRefLabel(oldRef) + '（原因：' + reasonSan.text + '）。'].filter(Boolean).join('\n\n'),
        existingOutcomes: preservedOutcomes, dependencies: spec.dependencies,
        explicitOrder: effectivePlan.explicitOrder, inheritedAfter: [],
        dedupeKey, depth: Math.max(1, Number(oldSplit.splitMeta?.splitDepth ?? 1)),
      })
      writePendingReplace(null, 'create-intent', reasonSan.text)
      try {
        const createdRes = await createSubIssue({ ...lateGhBase, parentRef: ref, title: spec.title, body: renderedBody })
        newRef = createdRes.ref
        createdNew = true
        wrote = true
        writePendingReplace(newRef, 'created-linked', reasonSan.text, { intentAt: nowIso })
      } catch (error) {
        if (error?.createdIssue?.ref?.key) {
          writePendingReplace(error.createdIssue.ref, 'created-unlinked', error.message, { intentAt: nowIso })
        } else if (error?.preWrite === true) {
          writePendingReplace(null, 'create-not-sent', error.message, { intentAt: nowIso })
        } else {
          writePendingReplace(null, 'create-uncertain', error.message, { intentAt: nowIso })
        }
        throw error
      }
      newIssue = await readChecked(newRef)
    }
    writePendingReplace(newRef, 'replacement-identified', reasonSan.text)
    if (newIssue.parent?.key && newIssue.parent.key !== ref.key) {
      throw new IssueIntakeError('TICKET_OWNERSHIP_CONFLICT', newRef.key + ' 已挂载到其他父单：' + newIssue.parent.key)
    }
    if (newIssue.parent?.key !== ref.key) {
      await assertCanWriteNow()
      await linkSubIssue({ ...lateGhBase, parentRef: ref, childRef: newRef })
      wrote = true
      writePendingReplace(newRef, 'linked', null, { intentAt: nowIso })
    }
    const newKnownDeps = new Set((newIssue.blockedBy ?? []).map(d => d.key).filter(Boolean))
    for (const depRef of spec.dependencies) {
      if (newKnownDeps.has(depRef.key)) continue
      await assertCanWriteNow()
      await addIssueDependency({ ...lateGhBase, issueRef: newRef, blockingRef: depRef })
      wrote = true
    }
    // Verify parent <-> newChild bidirectional link and newChild upstream deps.
    const parentAfterLink = await readChecked(ref)
    const newAfterLink = await readChecked(newRef)
    const parentSubKeys = new Set((parentAfterLink.subIssues ?? []).map(s => s.key).filter(Boolean))
    const newBlockedKeys = new Set((newAfterLink.blockedBy ?? []).map(d => d.key).filter(Boolean))
    const missingNewDeps = spec.dependencies.map(d => d.key).filter(k => !newBlockedKeys.has(k))
    if (newAfterLink.state !== 'OPEN' || !parentSubKeys.has(newRef.key) || newAfterLink.parent?.key !== ref.key || missingNewDeps.length > 0) {
      writePendingReplace(newRef, 'readback-failed', 'missing parent/child link or upstream deps', { intentAt: nowIso })
      throw new IssueIntakeError('EXECUTOR_SPLIT_READBACK_MISMATCH', '替代子单父子关联或前置依赖回读未确认：' + newRef.key)
    }

    // Rebind downstream: ALWAYS add newRef FIRST + readback verify, ONLY THEN remove oldRef + readback verify.
    const downstreamRebound = []
    for (const entry of downstreamDetails) {
      const dRef = entry.ref
      const dDepsBefore = new Set((entry.issue.blockedBy ?? []).map(d => d.key).filter(Boolean))
      if (!dDepsBefore.has(newRef.key)) {
        await assertCanWriteNow()
        try {
          await addIssueDependency({ ...lateGhBase, issueRef: dRef, blockingRef: newRef })
          wrote = true
        } catch (error) {
          writePendingReplace(newRef, 'downstream-add-failed', error.message, { intentAt: nowIso })
          const wrapped = new IssueIntakeError('SPLIT_REPLACE_DOWNSTREAM_REBIND_FAILED', '为下游 ' + dRef.key + ' 添加新依赖 ' + newRef.key + ' 失败，已保留旧依赖且未关闭旧单。')
          wrapped.cause = error
          throw wrapped
        }
      }
      const dAfterAdd = await readChecked(dRef)
      const dDepsAfterAdd = new Set((dAfterAdd.blockedBy ?? []).map(d => d.key).filter(Boolean))
      if (!dDepsAfterAdd.has(newRef.key)) {
        writePendingReplace(newRef, 'downstream-add-unverified', 'new blocker missing on readback', { intentAt: nowIso })
        throw new IssueIntakeError('SPLIT_REPLACE_DOWNSTREAM_REBIND_FAILED', '下游 ' + dRef.key + ' 添加新依赖后回读未确认，已保留旧依赖且未关闭旧单。')
      }
      if (dDepsAfterAdd.has(oldRef.key)) {
        if ((await readChecked(newRef)).state !== 'OPEN') {
          throw new IssueIntakeError('SPLIT_REPLACE_DOWNSTREAM_REBIND_FAILED', '替代子单已关闭，保留旧单的阻塞关系。')
        }
        await assertCanWriteNow()
        try {
          await removeIssueDependency({ ...lateGhBase, issueRef: dRef, blockingRef: oldRef })
          wrote = true
        } catch (error) {
          writePendingReplace(newRef, 'downstream-remove-failed', error.message, { intentAt: nowIso })
          const wrapped = new IssueIntakeError('SPLIT_REPLACE_DOWNSTREAM_REBIND_FAILED', '移除下游 ' + dRef.key + ' 对旧子单 ' + oldRef.key + ' 的阻塞失败；新依赖已生效，未关闭旧单。')
          wrapped.cause = error
          throw wrapped
        }
        const dAfterRemove = await readChecked(dRef)
        const dDepsAfterRemove = new Set((dAfterRemove.blockedBy ?? []).map(d => d.key).filter(Boolean))
        if (!dDepsAfterRemove.has(newRef.key) || dDepsAfterRemove.has(oldRef.key)) {
          writePendingReplace(newRef, 'downstream-remove-unverified', 'remove readback mismatch', { intentAt: nowIso })
          throw new IssueIntakeError('SPLIT_REPLACE_DOWNSTREAM_REBIND_FAILED', '下游 ' + dRef.key + ' 解绑旧依赖后回读未确认（须含新依赖且不含旧依赖），未关闭旧单。')
        }
      }
      downstreamRebound.push({ key: dRef.key, addedNew: true, removedOld: dDepsBefore.has(oldRef.key) || dDepsAfterAdd.has(oldRef.key), verified: true })
    }

    // Keep the exact notes for readback and retry if a POST response is lost.
    const noteArgs = { fromRef: oldRef, toRef: newRef, reason: reasonSan.text, preservedOutcomes, downstreamRefs }
    if (!progress.notes) {
      progress.notes = Object.fromEntries(['old', 'new'].map(role => {
        const markdown = buildReplaceNoteBody({ ...noteArgs, role })
        return [role, { markdown, digest: replacementNoteDigest(markdown) }]
      }))
      writePendingReplace(newRef, 'notes-pending', reasonSan.text)
    }
    const ensureNote = (role, targetRef) => ensureReplaceNoteComment({
      ghBase: lateGhBase, targetRef, marker: buildReplaceNoteMarker(oldRef.key, newRef.key, role),
      ...progress.notes[role], viewer: preflight.viewer, readSnapshot, postComment, beforeWrite: assertCanWriteNow,
    })
    const oldToNew = await ensureNote('old', oldRef)
    wrote ||= oldToNew.status === 'posted'
    const newToOld = await ensureNote('new', newRef)
    wrote ||= newToOld.status === 'posted'

    const baseline = progress.planBaseline
    const replaceNote = '子单纠错替换：' + shortRefLabel(oldRef) + ' → ' + shortRefLabel(newRef) + '（' + reasonSan.text + '）'
    const mergedNote = baselineCheck.preservePending && baseline.note && !baseline.note.includes(replaceNote)
      ? (baseline.note + '；' + replaceNote)
      : replaceNote
    progress.planUpdate ??= {
      url: baseline.url, digest: baseline.digest,
      ...(baselineCheck.preservePending ? { preservePending: true, pendingBaseDigest: baselineCheck.pendingBaseDigest, mergeBase: baselineCheck.mergeBase } : {}),
      plan: {
        goal: baseline.goal, explicitOrder: baseline.explicitOrder,
        note: mergedNote,
        steps: updatePlanStepsForReplace(baseline.steps, stepId, oldRef, newRef, '已由 ' + shortRefLabel(newRef) + ' 替换 ' + shortRefLabel(oldRef) + '（NOT_PLANNED 关闭，不计作完成）'),
      },
      record: {
        category: 'plan_adjustment',
        title: '子单纠错替换：' + shortRefLabel(oldRef) + ' → ' + shortRefLabel(newRef),
        summary: '已将错误子单 ' + shortRefLabel(oldRef) + ' 替换为 ' + shortRefLabel(newRef) + '；下游已重绑，旧单以 NOT_PLANNED 关闭且不计作完成。',
        reason: reasonSan.text,
      },
    }

    // Re-read downstream waits before closing. Changed edges require another reconciliation pass.
    for (const dRef of downstreamRefs) {
      const downstream = await readChecked(dRef)
      const keys = new Set(downstream.blockedBy.map(item => item.key))
      if (downstream.blockedByTruncated || !keys.has(newRef.key) || keys.has(oldRef.key)) {
        throw new IssueIntakeError('SPLIT_REPLACE_DOWNSTREAM_REBIND_FAILED', '关闭前未能确认下游等待替代单：' + dRef.key)
      }
    }
    const oldBeforeClose = await readChecked(oldRef)
    if ((await loadAllBlockingIssues({ ref: oldRef, ghBase, readBlockingPage })).length > 0) {
      throw new IssueIntakeError('SPLIT_REPLACE_DOWNSTREAM_REBIND_FAILED', '关闭前发现仍有下游等待旧单，请重新核对并重绑。')
    }
    if ((await readChecked(newRef)).state !== 'OPEN') {
      throw new IssueIntakeError('SPLIT_REPLACE_DOWNSTREAM_REBIND_FAILED', '关闭前发现替代子单已关闭，需负责人核对。')
    }
    if (oldBeforeClose.state !== 'CLOSED') {
      await assertCanWriteNow()
      progress.closingStarted = true
      writePendingReplace(newRef, 'close-pending', reasonSan.text)
      try {
        await closeIssue({ ...lateGhBase, ref: oldRef, reason: 'not planned' })
        wrote = true
      } catch (error) {
        const wrapped = new IssueIntakeError('SPLIT_REPLACE_CLOSE_UNVERIFIED', '关闭旧子单 ' + oldRef.key + ' 失败，回执不明。')
        wrapped.cause = error
        throw wrapped
      }
    }

    const oldAfterClose = await readChecked(oldRef)
    if (oldAfterClose.state !== 'CLOSED' || oldAfterClose.stateReason !== 'NOT_PLANNED') {
      writePendingReplace(newRef, 'close-unverified', 'state=' + oldAfterClose.state + ' stateReason=' + oldAfterClose.stateReason, { intentAt: nowIso })
      throw new IssueIntakeError('SPLIT_REPLACE_CLOSE_UNVERIFIED', '旧子单 ' + oldRef.key + ' 关闭后回读不是 CLOSED/NOT_PLANNED（实际：' + oldAfterClose.state + '/' + (oldAfterClose.stateReason ?? 'NONE') + '），不计作完成。')
    }

    // Update arrangement & intake store atomically (keep parent executable, do NOT promote to summary).
    const arrResult = rebindArrangementForReplace({
      arrangementStore: options.arrangementStore, rootKey: rootRef.key, oldRef, newRef,
      newTitle: newAfterLink.title, downstreamKeys: downstreamRefs.map(d => d.key),
      reason: reasonSan.text, nowIso,
    })
    const parentDigest = ownerSplitRequirementDigest(parentIssue)
    const newSplitMeta = {
      source: auth.role === 'owner' ? 'owner-split-replacement' : 'executor-authorized-split',
      originTicketKey: ref.key,
      originPlanStepId: stepId,
      originPlanStepTitle: originStep.title,
      dedupeKey,
      splitDepth: Math.max(1, Number(oldSplit.splitMeta?.splitDepth ?? 1)),
      replacesKey: oldRef.key,
      scope: spec.kind === 'create' ? spec.scope : null,
      acceptance: spec.kind === 'create' ? spec.acceptance : null,
      existingOutcomes: preservedOutcomes,
      dependencies: spec.dependencies.map(d => d.key),
      permissions: { publish: false, deploy: false, expandScope: false },
    }
    const depKeys = newSplitMeta.dependencies
    const inheritedStart = oldSplit.inheritedStart === true
    const newPlanItem = {
      key: newRef.key, repoKey: newRef.repoKey, owner: newRef.owner, repo: newRef.repo, number: newRef.number,
      title: newAfterLink.title, state: newAfterLink.state, url: newRef.url,
      role: 'child', summary: false, parentKey: ref.key, iterationKey: rootRef.key, included: true,
      dependencies: depKeys, dependenciesMissing: [], dependencyDetails: depKeys.map(key => ({ key })), dependencyBlockers: depKeys,
      artifactRequirements: [], dependencyConditions: [], baseBlockers: [], missing: [], reason: null,
      queue: { ready: inheritedStart && depKeys.length === 0, readyAt: inheritedStart && depKeys.length === 0 ? nowIso : null, blockers: depKeys, manualPriority: 0, unlockCount: 0, resume: false },
      relation: 'owner-split', ownerSplit: true, inheritedStart,
      authorization: {
        source: newSplitMeta.source, authorized: true, inheritedStart,
        baselineAt: nowIso, createdAt: newAfterLink.createdAt ?? null, relationAddedAt: nowIso,
        addedBy: preflight.viewer, scope: { rootKey: rootRef.key, parentKey: ref.key, repoKey: ref.repoKey },
        originExecutionId: auth.execution?.id ?? null, originSessionId: sessionId, originSpaceId: auth.space.id,
        parentRequirementDigest: parentDigest, ownerSplit: true,
      },
      relationAddedAt: nowIso, addedBy: preflight.viewer,
    }
    options.intakeStore.applySplitReplacement({
      space: lateAuth.space, rootRef, parentKey: ref.key, oldRef,
      newEntry: { ref: newRef, issue: newAfterLink, item: newPlanItem, inheritedStart, created: createdNew, splitMeta: newSplitMeta },
      downstreamKeys: downstreamRefs.map(d => d.key),
      preservedOutcomes,
      escalated: auth.role === 'owner',
      sessionId, model: options.agent?.model?.current?.() ?? null, now: nowIso,
      reason: reasonSan.text,
    })
    writePendingReplace(newRef, 'plan-sync-pending', reasonSan.text)
    return finishPlanSync(newRef, {
      escalated: auth.role === 'owner',
      ref,
      rootRef,
      oldChild: { key: oldRef.key, url: oldRef.url, state: 'CLOSED', stateReason: 'NOT_PLANNED', countedAsCompleted: false },
      newChild: { key: newRef.key, url: newRef.url, title: newAfterLink.title, created: createdNew, parentLinkVerified: true, childParentVerified: true },
      preservedOutcomes,
      downstreamRebound,
      crossLinks: { oldToNew, newToOld },
      arrangementUpdated: arrResult.updated === true,
      ownerNotification: null,
      constraints: { ...EXECUTOR_SPLIT_CONSTRAINTS, keepParentExecutable: true, countedAsCompleted: false },
    })
  }).catch(error => {
    if (error?.replacementEscalation) return error.replacementEscalation()
    throw error
  })
}

export function renderReplaceSplitResult(value) {
  const refKey = value?.ref ? shortRefLabel(value.ref) : ''
  if (value?.status === 'prohibited') return '子单替换被禁止：' + refKey + ' · ' + (value.reason ?? '')
  if (value?.status === 'needs-decision') return '子单替换需核实：' + refKey + ' · ' + (value.gap?.message ?? '')
  if (['deferred', 'unverified', 'conflict'].includes(value?.status)) {
    return '子单替换暂缓待核实（' + value.status + '）：' + refKey + ' · ' + (value.reason ?? value.gap?.message ?? '')
  }
  if (value?.status === 'requires-owner') {
    return [
      (value.wrote ? '子单替换已停止，需负责人处理：' : '子单替换需负责人处理（本次未写入 GitHub）：') + (value?.oldRef ? shortRefLabel(value.oldRef) : ''),
      '依据：' + (Array.isArray(value?.reasons) ? value.reasons.join('；') : ''),
      '负责人通知：' + (value?.ownerNotification?.status ?? 'pending'),
    ].join('\n')
  }
  if (value?.status === 'plan-sync-pending') {
    return '子单替换待同步父计划：' + value.oldChild.key + ' → ' + value.newChild.key + ' · ' + (value.planSync?.reason ?? '')
  }
  return [
    '子单纠错替换' + (value?.verified ? '（已双向读回核实）' : '（未核实）') + '：' + (value?.oldChild?.key ?? '') + ' → ' + (value?.newChild?.key ?? ''),
    '旧单关闭：CLOSED / NOT_PLANNED（不计作完成）',
    '下游重绑：' + (Array.isArray(value?.downstreamRebound) && value.downstreamRebound.length > 0 ? value.downstreamRebound.map(d => d.key).join(', ') : '无'),
    '保留成果：' + (Array.isArray(value?.preservedOutcomes) && value.preservedOutcomes.length > 0 ? value.preservedOutcomes.length + ' 项' : '无'),
    '约束保持：原父单保留可执行资格，暂停、禁令和指定顺序不变。',
  ].join('\n')
}
export {
  IssuePlanError,
  PLAN_STATES,
  PLAN_RECORD_CATEGORIES,
  hasAnyPlanMarker,
  isUnmarkedPlanComment,
  parsePlanMarker,
  locatePlanComment,
  computeParentStatus,
  prepareIssuePlan,
  parseIssuePlan,
  computeReadySteps,
  preparePlanWorkRecord,
  mergeIssuePlans,
  planSyncWorkKey,
  hasReliablePlanBaseline,
  readIssuePlan,
  syncIssuePlan,
} from './plan.js'
