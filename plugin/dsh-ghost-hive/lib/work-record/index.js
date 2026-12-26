import fs from 'node:fs'
import path from 'node:path'
import { parseIssueReference } from '../github-issue.js'
import { workspaceDirectory } from '../workspace.js'
import { allSpaceRepos } from '../multi-repo.js'

function parseWorkReference(raw) {
  const text = String(raw ?? '').trim()
  try { return parseIssueReference(text) }
  catch (error) {
    // Accepted shapes include the canonical repoKey form github.com/owner/repo#N used by managed records.
    const hosted = /^(?:github\.com)\/([^/\s]+\/[^/\s]+#\d+)$/i.exec(text)
    if (hosted) return parseIssueReference(hosted[1])
    throw error
  }
}
import { spaceLifecycleOf } from '../store.js'
import { prepareWorkRecord, normalizeRoleToken, normalizeBody, parseWorkMarker, WorkRecordError, ROLE_LABELS, KIND_LABELS } from './format.js'
import { ROLE_ORDER, NODE_LABELS, ACTION_LABELS, normalizeReceiptAction, defaultNodeFor, originLabel } from './roles.js'
import { sanitizeRecordText, sanitizeReadbackBody } from './sanitize.js'
import { readGitHubForRecord, readIssueWithViewer, readIssueSnapshot, postIssueComment, targetCommentUrl, WorkRecordGitHubError } from './github.js'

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
function boundRoleBindings(options, ref, context, sessionId) {
  const { intake, space, execution, repo } = context
  const bindings = []
  const managerSessionId = space.managerSessionId || intake.mainSessionId || null
  if (managerSessionId === sessionId) {
    bindings.push({ role: 'manager', source: { role: 'manager', sessionId, binding: { type: 'manager', spaceId: space.id } } })
  }
  if (isCurrentExecutor(execution, intake, sessionId)) {
    bindings.push({ role: 'execution', source: { role: 'execution', sessionId, binding: { type: 'execution', spaceId: space.id, executionId: execution.id } } })
  }
  if (repo?.owner?.sessionId === sessionId) {
    bindings.push({ role: 'owner', source: { role: 'owner', sessionId, binding: { type: 'owner', spaceId: space.id, repoKey: ref.repoKey, ownerId: repo.owner.id ?? null } } })
  }
  for (const review of [...issueReviews(options, ref, space.id)].reverse()) {
    const rounds = Array.isArray(review.rounds) ? review.rounds : []
    const own = [...rounds].reverse().find(round => round && round.reviewerSessionId === sessionId)
    if (own) {
      bindings.push({ role: 'reviewer', source: { role: 'reviewer', sessionId, binding: { type: 'review', reviewId: review.id, round: own.round ?? null, candidateCommit: own.candidateCommit ?? null, verdict: own.verdict ?? null } } })
      break
    }
  }
  for (const adjudication of [...issueAdjudications(options, ref, space.id)].reverse()) {
    if (adjudication.adjudicator?.sessionId === sessionId && adjudication.status !== 'in-progress' && adjudication.conclusion) {
      bindings.push({ role: 'arbiter', source: { role: 'arbiter', sessionId, binding: { type: 'arbitration', adjudicationId: adjudication.id, reviewId: adjudication.reviewId ?? null, conclusion: adjudication.conclusion } } })
      break
    }
  }
  return bindings
}

function selectRoleBinding(bindings, requestedRole, options, ref) {
  if (requestedRole === 'supervisor' || requestedRole === 'diagnostician') {
    throw new WorkRecordError('WORK_RECORD_ROLE_ATTESTATION_REQUIRED', '监督者与诊断者只能由宿主对已核实的重要异常生成留档，模型不能自行声明该角色。')
  }
  if (requestedRole && !bindings.some(item => item.role === requestedRole)) {
    throw new WorkRecordError('WORK_RECORD_ROLE_MISMATCH', `会话身份与所填角色「${ROLE_LABELS[requestedRole] ?? requestedRole}」不一致，不能按该角色留档。`)
  }
  const ordered = [...bindings].sort((a, b) => ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role))
  const selected = requestedRole ? ordered.find(item => item.role === requestedRole) : ordered[0]
  if (!selected) throw new WorkRecordError('WORK_RECORD_ACCESS_DENIED', `会话 ${options.sessionId ?? ''} 未绑定为 ${ref.owner}/${ref.repo}#${ref.number} 的当前主管、负责人、执行者、审查者或仲裁者，不能留档或读回本单工作记录。`)
  if (options.reviewId !== undefined && options.reviewId !== null && String(options.reviewId).trim() !== '') {
    if (selected.source.binding.type !== 'review' || selected.source.binding.reviewId !== String(options.reviewId).trim()) {
      throw new WorkRecordError('WORK_RECORD_ROLE_MISMATCH', '填写的 reviewId 不是该审查者在本单实际提交过轮次的审查登记。')
    }
  }
  if (options.adjudicationId !== undefined && options.adjudicationId !== null && String(options.adjudicationId).trim() !== '') {
    if (selected.source.binding.type !== 'arbitration' || selected.source.binding.adjudicationId !== String(options.adjudicationId).trim()) {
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
    if (typeof execution.worktreePath !== 'string' || !execution.worktreePath || typeof headerCwd !== 'string' || canonicalPath(headerCwd) !== canonicalPath(execution.worktreePath)) {
      throw new WorkRecordError('WORK_RECORD_ROUTE_MISMATCH', '执行会话工作目录与登记的执行工作树不一致，拒绝写回。')
    }
    routeRepoPath = execution.worktreePath
  } else if (selected.role === 'manager') {
    // In Home Repo mode the space manager works from the coordination repo; in a
    // single-repo space the primary binding is that repo. GitHub credentials still
    // route through the target issue's bound repo below.
    const primary = context.space.homeRepoMode ? context.space.homeRepo : context.space.repo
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
    const workspace = options.workspaceRegistry?.get?.(repo.workspaceId)
    const directory = workspaceDirectory(options.workspaceRegistry, workspace)
    if (!directory || !repo.workspacePath || canonicalPath(directory) !== canonicalPath(repo.workspacePath)) {
      throw new WorkRecordError('WORK_RECORD_ROUTE_MISMATCH', '负责人会话来源无法对应目标仓库绑定的真实工作区，拒绝写回。')
    }
    if (!Array.isArray(workspace.sessionIds) || !workspace.sessionIds.includes(selected.source.sessionId)) {
      throw new WorkRecordError('WORK_RECORD_ROUTE_MISMATCH', '负责人会话不属于目标仓库绑定工作区的原生会话，拒绝写回。')
    }
    if (typeof headerCwd !== 'string' || canonicalPath(headerCwd) !== canonicalPath(repo.workspacePath)) {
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

function authorize(options, ref, sessionId, { forWrite, requestedRole = null, trustedActor = null, actionReceipt = false }) {
  const context = managedContext(options, ref)
  const { intake, space, execution } = context
  const repo = boundRepoFor(space, ref)
  if (!repo) throw new WorkRecordError('WORK_RECORD_ROUTE_MISMATCH', '空间绑定中没有与目标工单匹配的 GitHub 仓库，不能写回。')
  context.repo = repo
  const headerCwd = options.agent?.session?.header?.cwd
  let selected
  if (trustedActor) {
    if (!['supervisor', 'diagnostician'].includes(trustedActor.role) || !trustedActor.source || trustedActor.source.role !== trustedActor.role) {
      throw new WorkRecordError('WORK_RECORD_ROLE_ATTESTATION_REQUIRED', '仅监督与诊断的主机核实异常可由可信宿主代入留档。')
    }
    if (requestedRole && requestedRole !== trustedActor.role) throw new WorkRecordError('WORK_RECORD_ROLE_MISMATCH', '宿主核实的异常角色与填写角色不一致。')
    selected = { role: trustedActor.role, source: trustedActor.source }
  } else {
    selected = selectRoleBinding(boundRoleBindings(options, ref, context, sessionId), requestedRole, { ...options, sessionId }, ref)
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
    const state = spaceLifecycleOf(space)
    if (state === 'paused') throw new WorkRecordError('SPACE_PAUSED', `空间「${space.name}」已暂停，不追加工作评论。`)
    if (state === 'archived') throw new WorkRecordError('SPACE_ARCHIVED', `空间「${space.name}」已归档，不追加工作评论。`)
    if (intake.startIntent?.requested !== true) throw new WorkRecordError('WORK_RECORD_NOT_STARTED', '工单仅接管、未获明确开工授权，不写回工作评论。')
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

function gapOf(code, message) { return { code, message } }

function resultFor(status, { verified, reused, wrote, record, gap, redacted }) {
  return {
    status, verified: verified === true, reused: reused === true, wrote: wrote === true, redacted: redacted === true,
    workKey: record.workKey, role: record.role, node: record.node ?? defaultNodeFor(record.role, record.kind), action: record.action ?? null,
    record, gap: gap ?? null, effects: { grantsPermission: false, redispatches: false },
  }
}

function newRecord(ref, intake, prepared, sessionId, now) {
  return {
    workKey: prepared.workKey, issueKey: ref.key,
    ref: { host: ref.host, owner: ref.owner, repo: ref.repo, number: ref.number, repoKey: ref.repoKey, key: ref.key, url: `https://${ref.host}/${ref.owner}/${ref.repo}/issues/${ref.number}` },
    spaceId: intake.spaceId, role: prepared.role, kind: prepared.kind, node: prepared.node, source: prepared.source,
    action: prepared.action, receiptId: prepared.receiptId,
    title: prepared.title, summary: prepared.summary, tradeoffs: prepared.tradeoffs, version: prepared.version,
    verification: prepared.verification, evidence: prepared.evidence, nextSteps: prepared.nextSteps, blockers: prepared.blockers,
    markdown: prepared.markdown, digest: prepared.digest, contentDigest: prepared.contentDigest, redacted: prepared.redacted,
    status: 'deferred', gap: null, receipt: null, candidate: null, absenceChecks: 0, baselineCommentIds: [], pendingWrite: false,
    attempts: [], createdAt: now, updatedAt: now, createdBy: sessionId, verifiedAt: null, verifiedBySession: null,
  }
}

function gapForPermission(repo, issue) {
  if (!repo.permissions.pull) return gapOf('REPO_PERMISSION_DENIED', '当前 GitHub 账号无权向该仓库写评论（只读或更少权限），未写入；请恢复仓库权限后重试。')
  if (repo.archived) return gapOf('REPO_ARCHIVED', '仓库已归档、处于只读状态，不能追加评论；请停用本写回或由人工处理。')
  if (!repo.hasIssues) return gapOf('ISSUES_DISABLED', '仓库已停用 Issue，无法写回评论；请人工处理此缺口。')
  if (issue.locked && !repo.permissions.push) return gapOf('ISSUE_LOCKED', '目标 Issue 已锁定，当前账号无维护权限，只读不能评论；请人工解锁或调整权限。')
  return null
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
  const prepared = prepareWorkRecord(ref, options, { role: initialAuth.role, source, hostActionReceipt })
  const ghOptions = { exec: options.exec, env: options.env ?? process.env, ghPath: options.ghPath ?? 'gh', repoPath: initialAuth.route.repoPath, expectedLogin: initialAuth.route.expectedLogin, originUrl: options.originUrl ?? null, ref }
  const now = () => new Date().toISOString()

  return withIssueLock(ref.key, async () => {
    const { intake } = authorize(options, ref, sessionId, { forWrite: true, requestedRole, trustedActor, actionReceipt: Boolean(hostActionReceipt) })
    let record = options.workStore.get(ref.key, prepared.workKey)
    const createdAt = now()
    if (!record) record = newRecord(ref, intake, prepared, sessionId, createdAt)

    // An already verified or receipt-backed record is only reconciled by reading, never rewritten.
    if (!record.receipt) {
      const prohibited = matchProhibition(policy, ref)
      if (prohibited) {
        const message = prohibited.reason || '该工单/仓库/全局策略明确禁止追加工作评论，未写入。'
        touch(record, now(), { status: 'prohibited', gap: gapOf('explicit-prohibition', message) })
        options.workStore.save(record)
        return resultFor('prohibited', { record, gap: record.gap, redacted: record.redacted })
      }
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
        touch(record, now(), { status: 'deferred', gap: gapOf('github-unavailable', `GitHub 预检暂不可用（${safeErrorCode(error)}），已暂存待写入，不会盲写。`) })
        options.workStore.save(record)
        return resultFor('deferred', { record, gap: record.gap, redacted: record.redacted })
      }
      touch(record, now(), { status: 'unverified', gap: gapOf('receipt-unconfirmed', '已有评论回执但读回暂不可用，保留待核实，不重复写入。') })
      options.workStore.save(record)
      return resultFor('unverified', { record, gap: record.gap, redacted: record.redacted })
    }
    let viewer = preflight.viewer
    if (record.receipt) {
      const checked = evaluateReceipt(record, preflight.issue, ref)
      if (checked.ok) {
        touch(record, now(), { status: 'verified', gap: null, candidate: null, verifiedAt: now(), verifiedBySession: sessionId })
        options.workStore.save(record)
        return resultFor('verified', { verified: true, reused: true, wrote: false, record, gap: null, redacted: record.redacted })
      }
      const gap = gapOf(checked.code, checked.code === 'receipt-comment-missing' ? '回执指向的评论已不在原单中；不自动重写，保留待人工核实。' : '回执指向的评论正文或作者与写入记录不一致；不自动重写，保留待人工核实。')
      touch(record, now(), { status: 'unverified', gap, candidate: checked.comment ? { url: checked.comment.url, commentId: targetCommentUrl(checked.comment.url, ref)?.commentId ?? null, authorLogin: checked.comment.author, createdAt: checked.comment.createdAt ?? null } : record.candidate })
      options.workStore.save(record)
      return resultFor('unverified', { reused: true, record, gap, redacted: record.redacted })
    }

    const permissionGap = gapForPermission(preflight.repo, preflight.issue)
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
      const gap = gapOf('github-unavailable', '写前复核暂不可用，未写入评论；已暂存待重试。')
      touch(record, now(), { status: 'deferred', gap })
      options.workStore.save(record)
      return resultFor('deferred', { record, gap, redacted: record.redacted })
    }
    const lateAuth = authorize(options, ref, sessionId, { forWrite: true, requestedRole, trustedActor, actionReceipt: Boolean(hostActionReceipt) })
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
    const latePermissionGap = gapForPermission(preflight.repo, preflight.issue)
    if (latePermissionGap) {
      touch(record, now(), { status: 'needs-decision', gap: latePermissionGap })
      options.workStore.save(record)
      return resultFor('needs-decision', { record, gap: latePermissionGap, redacted: record.redacted })
    }

    // Retry path is now confirmed absent or had no uncertain write. Prepare a fresh attempt.
    const baselineCommentIds = preflight.issue.comments.map(comment => targetCommentUrl(comment.url, ref)?.commentId).filter(id => Number.isSafeInteger(id))
    const attemptAt = now()
    touch(record, now(), { status: 'writing', gap: null, candidate: null, absenceChecks: 0, baselineCommentIds, pendingWrite: true })
    record.attempts = [...(record.attempts ?? []).slice(-19), { at: attemptAt, sessionId, outcome: 'pending' }]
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
      touch(record, now(), { status: 'verified', gap: null, candidate: null, verifiedAt: now(), verifiedBySession: sessionId })
      options.workStore.save(record)
      return resultFor('verified', { verified: true, wrote: true, record, gap: null, redacted: record.redacted })
    }
    const gap = gapOf('receipt-unconfirmed', '写入已返回评论地址，但即时读回没有核对到同一地址、作者与正文；保留待核实，不重复写入。')
    touch(record, now(), { status: 'unverified', gap })
    options.workStore.save(record)
    return resultFor('unverified', { wrote: true, record, gap, redacted: record.redacted })
  })
}

function gapFromRecord(record) {
  if (!record.gap) return null
  return { ...record.gap, issueKey: record.issueKey, recordKey: record.workKey, title: record.title, status: record.status }
}

function updateReceiptStatus(record, issue, ref, now) {
  const checked = evaluateReceipt(record, issue, ref)
  if (checked.ok) {
    if (record.status !== 'verified' || record.gap !== null) {
      record.status = 'verified'; record.gap = null; record.candidate = null; record.verifiedAt = record.verifiedAt ?? now; record.updatedAt = now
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
    basis: { summary: record.summary ?? '', tradeoffs: record.tradeoffs ?? [], verification: record.verification ?? [], evidence: record.evidence ?? [] },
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
      if (record.receipt) { updateReceiptStatus(record, preflight.issue, ref, now) }
    }
    for (const record of before) {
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
    for (const record of records) if (record.receipt) {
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

export function renderWorkRecordResult(value) {
  if (value?.comments && value?.issue && value?.viewer) {
    const lines = [`读回 ${value.issue.reference}：${value.comments.length} 条评论 · ${value.records.length} 条本地工作记录`, `当前 GitHub 账号：${value.viewer.login}`]
    if (value.nodes) lines.push('留档归位：' + Object.entries(value.nodes).map(([node, items]) => `${NODE_LABELS[node] ?? node} ${items.length}`).join(' · '))
    if (value.preMerge) {
      const joint = value.preMerge.joint
      lines.push(`合入前已有记录：开发 ${value.preMerge.development.length} · 审查 ${value.preMerge.review.length} · 适用联验 ${joint.available ? joint.agreements.length + ' 场景/' + joint.evidence.length + ' 证据' : '未接入'}`)
    }
    if (value.receipts) lines.push('动作回执（按动作分别生成）：' + Object.entries(value.receipts).map(([action, items]) => `${ACTION_LABELS[action] ?? action} ${items.length}`).join(' · '))
    for (const comment of value.comments) {
      let label = SOURCE_LABELS[comment.source] ?? comment.source
      if (comment.source === 'human') label += comment.sameAccount ? '（同账号）' : '（其他账号）'
      const key = comment.recordKey ? ` · ${comment.recordKey}` : ''
      const verified = comment.source === 'automatic' && comment.receiptVerified ? ' · 正文/作者/回执地址一致' : ''
      lines.push(`· ${label} · ${comment.author.login ?? '未知作者'}${key}${verified} · ${comment.url}`)
      const excerpt = String(comment.body ?? '').split('\n').slice(0, 3).join(' / ').slice(0, 240)
      if (excerpt) lines.push(`  正文：${excerpt}${String(comment.body ?? '').length > excerpt.length ? '…' : ''}`)
    }
    if (value.gaps.length) {
      lines.push('', '缺口：')
      for (const gap of value.gaps) lines.push(`· [${gap.code}] ${gap.title}（${gap.status}）：${gap.message}`)
    } else lines.push('', '无待核实缺口。')
    return lines.join('\n')
  }
  const record = value?.record ?? {}
  const statusLabels = { verified: '已写入并读回核实', unverified: '回执未确认，保留待核实（不重复写入）', deferred: 'GitHub 暂不可用，已暂存待写', 'needs-decision': '权限或仓库只读，未写入，需人工处理', prohibited: '明确禁止，未写入' }
  const node = record.node ?? (record.role ? defaultNodeFor(record.role, record.kind) : null)
  const lines = [`${statusLabels[value.status] ?? value.status}：${record.issueKey ?? ''}`, `工作记录：${value.workKey} · ${ROLE_LABELS[record.role] ?? record.role ?? ''} · ${KIND_LABELS[record.kind] ?? record.kind ?? ''}`, `归位节点：${NODE_LABELS[node] ?? node ?? '未注明'}${record.source ? ' · 来源：' + originLabel(record.role, node, record.source) : ''}`, `本次写入：${value.wrote ? '是' : '否'} · 复用已核实记录：${value.reused ? '是' : '否'} · 已脱敏：${value.redacted ? '是' : '否'}`, '留档效果：仅追加本单评论；不授予权限、不改变需求、不重新派单或触发合入。']
  if (record.action) lines.push(`动作回执：${ACTION_LABELS[record.action] ?? record.action} · ${record.receiptId ?? ''}`)
  if (record.receipt) lines.push(`评论回执：${record.receipt.url} · 作者 ${record.receipt.authorLogin}${value.verified ? ' · 已读回核对地址、作者、正文' : ' · 待读回核对'}`)
  if (record.candidate && !value.verified) lines.push(`同账号候选：${record.candidate.url} · 作者 ${record.candidate.authorLogin} · 回执不明，需人工核实，不冒充自动记录`)
  if (value.gap) lines.push(`缺口 [${value.gap.code}]：${value.gap.message}`)
  if (record.title) lines.push('', `标题：${record.title}`, `版本：${[record.version?.branch, record.version?.commit, record.version?.label].filter(Boolean).join(' · ') || '未注明'}`, `验证结果：${(record.verification ?? []).map(item => (item.command ? item.command + ' → ' : '') + item.result).join('；') || '未注明'}`)
  const shown = record.markdown ?? ''
  if (shown) lines.push('', '评论正文（已脱敏）：', shown)
  return lines.join('\n')
}

export { WorkRecordError }
export { classifyComment }
export { openWorkRecordStore } from './store.js'
export { prepareWorkRecord, parseWorkMarker, normalizeBody }
export { NODE_LABELS, ACTION_LABELS, ROLE_DUTIES } from './roles.js'
export { sanitizeRecordText, sanitizeReadbackBody }
