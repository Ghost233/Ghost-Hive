import { nativeWorkQueue } from '../reuse/executor-reuse.js'
import { executorResultGuidance } from '../skills/executor-protocol.js'
import fs from 'node:fs'
import { listedDirectory, applyRoleModelToSession, createExecutionSession, ensureExecutionWorkspace, assertWorkspaceMembership, probeRequest, readSessionEvents, summarizeTurns } from '../execution.js'
import { workspaceDirectory, assertGroupedSession, worktreeRepository } from '../workspace.js'
import { gitFacts, preservationFacts } from '../recovery.js'
import { assertSpaceManagerSession, findCallerRepos } from '../intake.js'
import { allSpaceRepos, repositoryKey } from '../multi-repo.js'
import { spaceLifecycleOf } from '../store.js'
import { reviewerLineupOf } from '../review-store.js'
import { evaluatePlanSyncReadiness } from '../work-record/delivery-readiness.js'
import { failedAdjudicationRepair, issueAdjudications } from '../adjudicate.js'

export class HandoverError extends Error {
  constructor(code, message, result = null) {
    super(message)
    this.name = 'HandoverError'
    this.code = code
    if (result !== null) this.result = result
  }
}

export const HANDOVER_KINDS = Object.freeze(['user-designated', 'owner-transfer'])
const KIND_SET = new Set(HANDOVER_KINDS)
const handoverChains = new Map()

/**
 * Authorize one formal handover caller. User-designated handover keeps the
 * original space-manager authority. owner-transfer additionally allows the
 * registered native owner session of the ticket's own bound repository (in an
 * active space, inside that repository's native workspace), but never a
 * cross-repository owner, bystander, previous/current executor or subagent.
 */
export function authorizeHandoverActor({ listSpaces, workspaceRegistry, intakeStore, agent, existing, kind = 'user-designated', execution = null }) {
  let managerError = null
  try {
    const caller = assertSpaceManagerSession({ listSpaces, workspaceRegistry, intakeStore, agent, existing })
    return { space: caller.space, repo: caller.repo, role: 'manager', caller }
  } catch (error) {
    managerError = error
    if (kind !== 'owner-transfer') throw error
  }
  const sessionId = typeof agent?.session?.id === 'string' ? agent.session.id : (typeof agent?.id === 'string' ? agent.id : '')
  if (!isNonEmptyString(sessionId) || !isNonEmptyString(existing?.spaceId)) throw managerError
  // findCallerRepos also enforces a native main session: subagents/side sessions are refused.
  const callerRepos = findCallerRepos({ listSpaces, workspaceRegistry, agent })
  const space = (typeof listSpaces === 'function' ? listSpaces() : []).find(item => item.id === existing.spaceId)
  if (!space) throw new HandoverError('HANDOVER_SPACE_MISSING', `交接来源空间 ${existing.spaceId} 不存在或不可读。`)
  if (spaceLifecycleOf(space) !== 'active') {
    throw new HandoverError('HANDOVER_SPACE_INACTIVE', `交接来源空间 ${existing.spaceId} 当前不是进行中状态，负责人不能发起转交。`)
  }
  const repo = allSpaceRepos(space).find(item => repositoryKey(item) === existing.repoKey)
  if (!repo) throw new HandoverError('HANDOVER_REPOSITORY_MISSING', `工单所属仓库 ${existing.repoKey} 未绑定到当前空间。`)
  const ownerSessionId = repo.owner?.sessionId
  if (!isNonEmptyString(ownerSessionId) || ownerSessionId !== sessionId) {
    throw new HandoverError('HANDOVER_NOT_REPO_OWNER', `当前会话不是工单所属仓库 ${existing.repoKey} 已登记的负责人原生会话；仅该仓负责人或空间总管可发起 owner-transfer。`)
  }
  const caller = callerRepos.find(entry => entry.space.id === space.id && repositoryKey(entry.repo) === existing.repoKey)
  const workspace = typeof workspaceRegistry?.get === 'function' ? workspaceRegistry.get(repo.workspaceId) : null
  const inBoundWorkspace = Boolean(workspace && workspaceDirectory(workspaceRegistry, workspace) !== null
    && Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId))
  if (!caller || !inBoundWorkspace) {
    throw new HandoverError('HANDOVER_OWNER_WORKSPACE_MISMATCH', `负责人会话 ${sessionId} 与工单所属仓库绑定工作区 ${repo.workspaceId} 不一致或不可核实。`)
  }
  if (execution && (execution.sessionId === sessionId || (execution.sessions ?? []).some(entry => entry.sessionId === sessionId))) {
    throw new HandoverError('HANDOVER_OLD_EXECUTOR_FORBIDDEN', `会话 ${sessionId} 是本工单现任或历史执行者，不能以负责人身份自我转交。`)
  }
  return { space: caller.space, repo: caller.repo, role: 'repo-owner', caller }
}

function withLock(key, fn) {
  const previous = handoverChains.get(key) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(fn)
  const tail = run.catch(() => {})
  handoverChains.set(key, tail)
  tail.finally(() => { if (handoverChains.get(key) === tail) handoverChains.delete(key) })
  return run
}

function isNotFound(error) {
  return error?.name === 'ApiSessionNotFound' || error?.code === 'session/not-found'
    || /session\/not-found|session not found|SessionNotFound/i.test(String(error?.message ?? error))
}

function isNonEmptyString(value) { return typeof value === 'string' && value.trim() !== '' }

function canonical(dir) {
  try { return fs.realpathSync(dir) } catch { return null }
}

function requestIdsOfEvent(event) {
  const ids = []
  const data = event?.data
  if (typeof data?.source?.rpcId === 'string') ids.push(data.source.rpcId)
  if (Array.isArray(data?.inserted)) {
    for (const item of data.inserted) if (typeof item?.source?.rpcId === 'string') ids.push(item.source.rpcId)
  }
  return ids
}

async function readOldSessionFacts({ sessionController, sessionId, issueKey, requestIds, abort }) {
  let events = null
  let eventsError = null
  try { events = await readSessionEvents(sessionController, sessionId, abort) } catch (error) { eventsError = error }
  let state = null
  let stateError = null
  try { state = await sessionController.state({ sessionId }, abort) } catch (error) { stateError = error }
  const notFound = (eventsError && isNotFound(eventsError)) || (stateError && isNotFound(stateError))
  const unreadable = !notFound && (events === null || state === null)
  const unknownFields = []
  if (events === null) unknownFields.push('native-events')
  if (state === null) unknownFields.push('native-state')
  if (notFound) return { status: 'not-found', running: null, pendingInput: null, queue: null, turns: null, lastARequestSeq: null, activeA: null, unknownFields: ['native-events', 'native-state', 'native-turns', 'native-activity'], historical: 'unknown', error: String((eventsError ?? stateError)?.message ?? 'session not found').slice(0, 300) }
  if (unreadable) return { status: 'unreadable', running: null, pendingInput: null, queue: null, turns: null, lastARequestSeq: null, activeA: null, unknownFields, historical: 'unknown', error: String((eventsError ?? stateError)?.message ?? 'native unreadable').slice(0, 300) }
  const turns = summarizeTurns(events)
  const queue = Array.isArray(state.queue) ? nativeWorkQueue(state.queue) : null
  if (queue === null) unknownFields.push('native-queue')
  const markers = [`[HIVE-DISPATCH issue=${issueKey}`, `[HIVE-REVIEW-FIX issue=${issueKey}`, `[HIVE-HANDOVER issue=${issueKey}`, `[HIVE-ADJUDICATION-RETURN issue=${issueKey}`]
  const triggers = events.filter(event => event.type === 'user/message' && (requestIdsOfEvent(event).some(id => requestIds.has(id)) || (Array.isArray(event.data?.content) && event.data.content.some(part => typeof part?.text === 'string' && markers.some(marker => part.text.includes(marker))))))
  const queueA = (queue ?? []).some(item => requestIds.has(item?.rpcId))
  let activeA = queueA
  const matchingEnd = start => events.find(event => event.seq > start.seq && event.type === 'turn/end'
    && (start.data?.turn === undefined || event.data?.turn === start.data.turn))
  const latestStartBefore = seq => events.reduce((latest, event) => event.seq < seq && event.type === 'turn/start' && (!latest || event.seq > latest.seq) ? event : latest, null)
  const firstStartAfter = seq => events.find(event => event.seq > seq && event.type === 'turn/start')
  const triggerClosed = trigger => {
    // Real logs may record the trigger before turn/start, or inside a turn that
    // was opened just before it. Both require a matching turn/end for the turn
    // that actually carries this trigger; unrelated messages between start and
    // end do not close or reopen it.
    const containing = latestStartBefore(trigger.seq)
    if (containing) {
      const ending = matchingEnd(containing)
      if (ending && ending.seq > trigger.seq) return true
      if (!ending) return false
    }
    const nextStart = firstStartAfter(trigger.seq)
    return Boolean(nextStart && matchingEnd(nextStart))
  }
  for (const trigger of triggers) {
    // Conservatively require a matching native turn/end to prove this A trigger
    // is closed. A dequeued or claimed request whose message is already in the
    // log can still be in flight before turn/start (or inside an unended turn);
    // absence of proof is active.
    if (!triggerClosed(trigger)) activeA = true
  }
  return {
    status: 'normal',
    running: state.running ?? null,
    pendingInput: Array.isArray(state.pendingInput) ? state.pendingInput.length : null,
    queue: queue === null ? null : queue.length,
    turns: { starts: turns.starts, ends: turns.ends, open: turns.open, lastEnd: turns.lastEnd ? { seq: turns.lastEnd.seq, reason: turns.lastEnd.reason ?? null } : null },
    lastARequestSeq: triggers.at(-1)?.seq ?? null,
    activeA,
    unknownFields,
    historical: unknownFields.length === 0 ? 'verified' : 'unknown',
  }
}

function verifyWorktree({ record, worktreeStore }) {
  const expectedCanonical = canonical(record.worktreePath)
  if (expectedCanonical === null) return { expectedPath: record.worktreePath, registered: false, registrationSource: 'unreadable', git: null, reasons: ['工作树路径不可解析；无法沿用原现场'], preserved: false }
  let store = worktreeStore
  let registrationSource = 'worktree-store'
  if (!store || typeof store.getById !== 'function') {
    const facts = gitFacts(expectedCanonical)
    registrationSource = 'execution-record'
    const derived = facts.readable ? { id: record.worktreeId ?? 'execution-worktree', path: expectedCanonical, repoIdentity: facts.commonDir, branch: record.branch, baseCommit: record.baseCommit } : null
    store = { getById: () => derived, getByIssue: () => derived }
  }
  const preservation = preservationFacts({ ...record, worktreePath: expectedCanonical }, store)
  const git = preservation.git ?? gitFacts(expectedCanonical)
  const preserved = preservation.reasons.length === 0 && git.readable === true && git.branch === record.branch
  const reasons = preserved ? [] : (preservation.reasons.length > 0 ? [...preservation.reasons] : ['工作树与登记现场不一致'])
  return {
    expectedPath: expectedCanonical,
    registered: registrationSource === 'worktree-store' && preservation.registered !== null,
    registrationSource,
    registeredRecord: preservation.registered,
    git: { exists: git.exists, readable: git.readable, toplevel: git.toplevel, commonDir: git.commonDir, branch: git.branch, head: git.head, dirtyPaths: git.dirtyPaths, backlinkStatus: git.backlinkStatus },
    reasons,
    preserved,
  }
}

export async function verifyHandoverScene({ record, intake, worktreeStore = null, reviewStore = null, adjudications = [], sessionController, checkIssueFresh = null, abort }) {
  const issueKey = record.issueKey
  const worktree = verifyWorktree({ record, worktreeStore })
  const branch = { expected: record.branch ?? null, actual: worktree.git?.branch ?? null, matches: Boolean(record.branch && worktree.git?.branch === record.branch) }
  let fresh = null
  if (typeof checkIssueFresh === 'function') {
    try { fresh = { status: 'verified', value: await checkIssueFresh(record) } } catch (error) { fresh = { status: 'unknown', reason: String(error?.message ?? error).slice(0, 500) } }
  }
  const issue = {
    key: issueKey,
    url: intake?.url ?? null,
    title: typeof intake?.title === 'string' && intake.title.trim() !== '' ? intake.title : 'unknown',
    state: intake?.issueState ?? 'unknown',
    source: 'intake-record',
    fresh,
  }
  const reviews = (typeof reviewStore?.list === 'function' ? reviewStore.list() : []).filter(review => review.executionId === record.id)
  const latestReview = reviews.at(-1) ?? null
  const deliveries = (record.deliveries ?? []).map(delivery => ({ id: delivery.id, sessionId: delivery.sessionId, status: delivery.status, userSeq: delivery.userSeq ?? null, endSeq: delivery.endSeq ?? null, endKind: delivery.endKind ?? null }))
  const openDeliveries = (record.deliveries ?? []).filter(delivery => delivery.status !== 'rejected' && (delivery.endSeq === null || delivery.endSeq === undefined)).map(delivery => delivery.id)
  const progress = {
    status: record.status,
    seat: record.seats.at(-1)?.status ?? null,
    seatReason: record.seats.at(-1)?.releaseReason ?? null,
    deliveries,
    openDeliveries,
    ledgerActive: openDeliveries.length > 0,
    testRunCount: (record.testRuns ?? []).length,
    reviewStatus: latestReview?.status ?? null,
    reviewId: latestReview?.id ?? null,
    candidate: latestReview?.currentCandidate?.commit ?? null,
    roundCount: latestReview?.rounds.length ?? 0,
    reviewExecutorSessionId: latestReview?.executorSessionId ?? null,
    reviews: reviews.map(review => ({ id: review.id, status: review.status, candidate: review.currentCandidate.commit, round: review.currentCandidate.round, executorSessionId: review.executorSessionId, rounds: review.rounds.length })),
  }
  const requestIds = new Set()
  for (const delivery of record.deliveries ?? []) requestIds.add(delivery.id)
  for (const review of reviews) {
    for (const round of review.rounds ?? []) {
      for (const attempt of round.fixAttempts ?? []) requestIds.add(attempt.deliveryId)
      if (round.fixRequest?.deliveryId) requestIds.add(round.fixRequest.deliveryId)
    }
  }
  for (const handover of record.handovers ?? []) requestIds.add(handover.deliveryId)
  for (const adjudication of adjudications) {
    for (const attempt of adjudication.returnAttempts) requestIds.add(attempt.deliveryId)
  }
  const oldSession = record.sessionId === null
    ? { status: 'none', running: null, pendingInput: null, queue: null, turns: null, lastARequestSeq: null, activeA: null, unknownFields: ['no-executor'], historical: 'unknown' }
    : await readOldSessionFacts({ sessionController, sessionId: record.sessionId, issueKey, requestIds, abort })
  // #212: once the native session is provably gone (not-found), unclosed ledger rows left
  // behind by that dead session cannot keep it active; surface them as stale deliveries.
  oldSession.staleOpenDeliveries = oldSession.status === 'not-found' ? progress.openDeliveries : []
  const ledgerActiveOnLiveSession = progress.ledgerActive && oldSession.status !== 'not-found'
  const oldActive = ledgerActiveOnLiveSession || oldSession.activeA === true
  oldSession.queueReadable = oldSession.status === 'normal' ? oldSession.queue !== null : null
  oldSession.stoppedOnIssue = oldActive ? false
    : (oldSession.status === 'not-found' ? true
      : (oldSession.status === 'normal' && oldSession.queue !== null ? true : null))
  oldSession.historyUnknown = oldSession.historical === 'unknown' || (oldSession.unknownFields?.length ?? 0) > 0
  return {
    issue,
    branch,
    worktree,
    progress,
    oldSession,
    scenePreserved: worktree.preserved && branch.matches,
  }
}

function buildHandoverPrompt({ record, intake, verification, latestConfig, handoverId, deliveryId, kind, reason, fromSessionId, toSessionId, extraInstruction = '' }) {
  const modelText = latestConfig?.model?.selection ? `${latestConfig.model.selection.provider ?? 'unknown'}/${latestConfig.model.selection.model ?? 'unknown'}` : '宿主默认（未指定具体模型）'
  const lines = [
    `[HIVE-HANDOVER issue=${record.issueKey} handover=${handoverId} delivery=${deliveryId} from=${fromSessionId} to=${toSessionId} kind=${kind} worktree=${record.worktreePath} branch=${record.branch}]`,
    executorResultGuidance,
    '你现在是该工单的唯一有效执行者。请沿用原任务、原分支和原工作树继续实际工作；不要另建现场。',
    '请先核对当前目录与分支，再主动阅读原工单及评论，并对照实际 PR、提交、审查记录、当前工作树和 Hive 记录；旧会话已移交该工单职责，不得再操作本单。',
    `交接类别：${kind}${reason ? `；原因：${reason}` : ''}。`,
    `原始需求来源：${verification.issue.url ?? 'unknown'}；标题：${verification.issue.title}；已存状态：${verification.issue.state}${verification.issue.fresh ? `；最新核对：${verification.issue.fresh.status}` : '；最新远端核对：unknown'}。`,
    `现场核对：分支 ${verification.branch.actual ?? 'unknown'}（登记 ${verification.branch.expected ?? 'unknown'}），工作树 ${record.worktreePath}（${verification.worktree.preserved ? '沿用原现场' : '现场未通过核对'}）。`,
    `进度核对：登记状态 ${verification.progress.status}；席位 ${verification.progress.seat ?? 'unknown'}；开放投递 ${verification.progress.openDeliveries.length} 条；原生测试记录 ${verification.progress.testRunCount} 条；审查 ${verification.progress.reviewId ?? '无'}（${verification.progress.reviewStatus ?? '无'}）；当前候选 ${verification.progress.candidate ?? '无'}；已有审查轮次 ${verification.progress.roundCount}。`,
    `旧会话核对：${verification.oldSession.status}；A 已停稳=${String(verification.oldSession.stoppedOnIssue)}；历史=${verification.oldSession.historical}${verification.oldSession.historyUnknown ? `（无法核实字段：${verification.oldSession.unknownFields.join(', ') || '历史活动'}，按 unknown 处理）` : ''}。`,
    `使用最新配置：执行角色模型 ${modelText}（来源 ${latestConfig?.model?.source ?? 'unknown'}）；权限预设 ${latestConfig?.permission?.status ?? 'unknown'}。长期细节从原单查回，不依赖旧聊天存活。`,
    '完成后在同一工作树、同一分支提交候选并运行原生测试；旧候选的旧测试来源保持不变，你新提交的证据只归新候选。',
  ]
  if (typeof extraInstruction === 'string' && extraInstruction.trim() !== '') {
    lines.push('', '【从工单恢复核对简报】', extraInstruction.trim())
  }
  return lines.join('\n')
}

function sessionTreeRelated(rows, left, right) {
  if (left === right) return true
  const byId = new Map((Array.isArray(rows) ? rows : []).map(row => [row.sessionId, row]))
  const ancestors = id => {
    const chain = new Set()
    let cursor = id
    for (let guard = 0; cursor && !chain.has(cursor) && guard < 128; guard += 1) {
      chain.add(cursor)
      cursor = byId.get(cursor)?.parentSessionId ?? null
    }
    return chain
  }
  return ancestors(left).has(right) || ancestors(right).has(left)
}

/**
 * Pure preflight for reusing an existing target session: execution lineage,
 * review participant/lineage conflicts and a target already holding another
 * live execution are all refused before any workspace attach, model switch,
 * native prompt or ledger mutation.
 */
async function preflightTargetConflicts({ record, reviewRecords, adjudications, targetSessionId, sessionController, executionStore, abort }) {
  if ((record.sessions ?? []).some(entry => entry.sessionId === targetSessionId)) {
    throw new HandoverError('HANDOVER_TARGET_USED', `会话 ${targetSessionId} 已在本工单历史中，不能重复接任；未切换，保留原归属。`)
  }
  let rows = []
  try {
    const listed = await sessionController.list({}, abort)
    if (!Array.isArray(listed?.items)) throw new Error('missing session list')
    rows = listed.items
  } catch {
    if (reviewRecords.length || adjudications.length) throw new HandoverError('HANDOVER_REVIEW_UNVERIFIED', '无法核实审查和仲裁参与者关系，保留原执行会话。')
  }
  if (adjudications.some(item => sessionTreeRelated(rows, targetSessionId, item.adjudicator.sessionId))) {
    throw new HandoverError('HANDOVER_ADJUDICATION_CONFLICT', `会话 ${targetSessionId} 是本单仲裁者或其血缘，不能接任执行者。`)
  }
  for (const review of reviewRecords) {
    if (reviewerLineupOf(review).some(id => sessionTreeRelated(rows, targetSessionId, id))) {
      throw new HandoverError('HANDOVER_REVIEW_CONFLICT', `会话 ${targetSessionId} 是本单审查 ${review.id} 的审查者或其血缘，不能接任执行者；未切换，保留原归属。`)
    }
    const executorParticipants = new Set([
      review.executorSessionId,
      ...(review.executorTransfers ?? []).flatMap(entry => [entry.fromSessionId, entry.toSessionId]),
    ].filter(isNonEmptyString))
    if (executorParticipants.has(targetSessionId)) {
      throw new HandoverError('HANDOVER_REVIEW_CONFLICT', `会话 ${targetSessionId} 已承载本单审查 ${review.id} 的执行参与记录，不能冲突复用；未切换，保留原归属。`)
    }
  }
  if (typeof executionStore?.list === 'function') {
    for (const other of executionStore.list()) {
      if (other.id === record.id || other.sessionId !== targetSessionId) continue
      if (other.seats?.at(-1)?.status === 'held') {
        throw new HandoverError('HANDOVER_TARGET_BUSY', `会话 ${targetSessionId} 正在作为 ${other.issueKey} 的执行者持有席位，不能同时冲突复用；未切换，保留原归属。`)
      }
    }
  }
}

async function verifyTargetSession({ sessionController, sessionId, worktreePath, abort, agents, workingDirectory }) {
  try {
    await sessionController.events({ address: { kind: 'session', sessionId }, maxMessages: 1 }, abort)
  } catch (error) {
    if (isNotFound(error)) return { ok: false, reason: '目标会话不存在' }
    return { ok: false, reason: '目标会话不可读：' + String(error?.message ?? error).slice(0, 200) }
  }
  let listed = null
  try { listed = await sessionController.list({}, abort) } catch { listed = null }
  const row = Array.isArray(listed?.items) ? listed.items.find(item => item.sessionId === sessionId) ?? null : null
  if (!row) return { ok: false, reason: '目标会话不在原生会话列表中' }
  if (row.cwd !== undefined && row.cwd !== null) {
    const actual = canonical(await listedDirectory(row, agents, workingDirectory, sessionController, abort))
    const expected = canonical(worktreePath)
    if (actual === null || expected === null || actual !== expected) return { ok: false, reason: `目标会话工作目录 ${row.cwd} 与登记工作树不一致` }
  }
  return { ok: true, reason: null }
}

export async function handoverIssueExecution(options = {}) {
  const kind = options.kind ?? 'user-designated'
  if (!KIND_SET.has(kind)) throw new HandoverError('HANDOVER_KIND_INVALID', `不支持的交接类别：${kind}；普通协助不改变归属，仅支持 user-designated 或 owner-transfer。`)
  const { space, intake, executionStore, reviewStore = null, adjudicationStore = null, worktreeStore = null, sessionController, workspaceRegistry = null, modelForRole = null } = options
  if (!space || !intake || !executionStore || !sessionController) throw new HandoverError('HANDOVER_INPUT_REQUIRED', '交接需要空间、原单接管记录、执行登记与原生会话服务。')
  const issueKey = `${intake.repoKey}#${intake.number}`
  const abort = options.signal ?? AbortSignal.timeout(120_000)
  return withLock(issueKey, async () => {
    const record = executionStore.getByIssue(intake.repoKey, intake.number)
    if (!record) throw new HandoverError('HANDOVER_EXECUTION_MISSING', `工单 ${issueKey} 没有执行登记，无法核对原任务与现场。`)
    if (record.spaceId !== space.id || record.issueKey !== issueKey) throw new HandoverError('HANDOVER_ISSUE_MISMATCH', `执行登记 ${record.spaceId}/${record.issueKey} 与原单 ${space.id}/${issueKey} 不一致。`)
    if (!intake || intake.spaceId !== record.spaceId || intake.repoKey !== record.repoKey || intake.number !== record.number) throw new HandoverError('HANDOVER_INTAKE_MISSING', '原单接管登记缺失或与执行登记不一致，拒绝交接。')
    const fromSessionId = record.sessionId
    if (!isNonEmptyString(fromSessionId)) throw new HandoverError('HANDOVER_NO_EXECUTOR', '原工单没有可核对的执行会话，不能沿用它交接。')
    const requestedTarget = isNonEmptyString(options.targetSessionId) ? options.targetSessionId.trim() : null
    if (requestedTarget === fromSessionId) throw new HandoverError('HANDOVER_TARGET_SAME', '接任会话不能与原执行会话相同。')
    const reviewRecords = typeof reviewStore?.list === 'function' ? reviewStore.list().filter(review => review.executionId === record.id) : []
    const adjudications = issueAdjudications(adjudicationStore, record)
    const currentReview = reviewRecords.at(-1)
    const repair = currentReview?.executorSessionId === fromSessionId
      ? failedAdjudicationRepair({ adjudicationStore, reviewStore, review: currentReview }) : null
    if (options.adjudicationId != null && repair?.adjudication.id !== options.adjudicationId) {
      throw new HandoverError('ADJUDICATION_REPAIR_NOT_FAILED', '当前执行与指定裁定没有经过独立复审确认仍未解决的定向修复。')
    }
    const verification = await verifyHandoverScene({
      record, intake, worktreeStore, reviewStore, adjudications, sessionController, checkIssueFresh: options.checkIssueFresh ?? null, abort,
    })
    if (verification.issue.fresh?.value?.state === 'CLOSED' && !verification.issue.fresh.value.repairId) throw new HandoverError('ISSUE_CLOSED_ON_GITHUB', '写前核对发现原单已关闭，拒绝交接。')
    if (options.workStore) {
      const planSync = evaluatePlanSyncReadiness({ workStore: options.workStore, references: [issueKey], spaceId: space.id })
      if (!planSync.ready) {
        const detail = planSync.pending.map(item => `${item.kind}(${item.status}): ${item.gap}`).join('；')
        throw new HandoverError('HANDOVER_SYNC_REQUIRED', '正式交接前尚有待同步或待决的执行计划/关联工作记录，未转交归属：' + detail, { planSync })
      }
    }
    if (!verification.scenePreserved) throw new HandoverError('HANDOVER_SCENE_MISMATCH', `原单现场无法沿用：${verification.worktree.reasons.join('；') || '分支或工作树已偏离登记'}。`, { verification })
    if (repair && (verification.worktree.git.head !== repair.round.candidateCommit || verification.worktree.git.dirtyPaths.length > 0)) {
      throw new HandoverError('ADJUDICATION_REPAIR_CANDIDATE_CHANGED', '定向修复的现场已偏离独立复审确认的候选，需先核实当前版本。')
    }
    if (verification.oldSession.stoppedOnIssue === false) throw new HandoverError('HANDOVER_OLD_EXECUTOR_ACTIVE', `原执行会话 ${fromSessionId} 仍在操作本单（开放投递 ${verification.progress.openDeliveries.join(',') || '无'}；旧会话 A 活动=${String(verification.oldSession.activeA)}）；未转交，保留原归属。`, { verification })
    if (kind === 'owner-transfer' && verification.oldSession.stoppedOnIssue !== true) throw new HandoverError('HANDOVER_OLD_ACTIVITY_UNKNOWN', `无法从原生证据核实原执行会话 ${fromSessionId} 已停止本单；owner-transfer 不抢占，保留原归属。`, { verification })
    if (!requestedTarget && (!workspaceRegistry || typeof workspaceRegistry.create !== 'function')) throw new HandoverError('HANDOVER_WORKSPACE_REQUIRED', '尚未指定可复用的接任会话，且缺少 workspaceRegistry，无法在原工作树创建新会话。')
    if (requestedTarget !== null) await preflightTargetConflicts({ record, reviewRecords, adjudications, targetSessionId: requestedTarget, sessionController, executionStore, abort })
    let resolveModel = modelForRole
    if (repair) {
      const configured = await modelForRole?.({ role: 'execution', space })
      const previous = record.handovers?.at(-1)?.latestConfig?.model?.selection ?? record.model?.selection
      const next = configured?.selection
      if (!next || (previous?.provider === next.provider && previous.model === next.model)) {
        throw new HandoverError('ADJUDICATION_REPAIR_MODEL_REQUIRED', '转交定向修复前，请在现有执行角色配置中选择接任开发模型。')
      }
      resolveModel = () => configured
    }
    options.assertCurrent?.()
    const repo = allSpaceRepos(space).find(item => repositoryKey(item) === record.repoKey)
    const { agents, workingDirectory } = options
    let targetSessionId = requestedTarget
    let membership = null
    let createdTarget = false
    try {
      if (targetSessionId === null) {
        const opened = await createExecutionSession({ sessionController, workspaceRegistry, repo, agents, workingDirectory, signal: abort, worktreePath: record.worktreePath, issueKey: record.issueKey })
        targetSessionId = opened.sessionId
        createdTarget = true
        membership = await assertWorkspaceMembership({ workspaceRegistry, workspace: opened.workspace, sessionId: targetSessionId, worktreePath: record.worktreePath })
      } else {
        const target = await verifyTargetSession({ sessionController, agents, workingDirectory, sessionId: targetSessionId, worktreePath: record.worktreePath, abort })
        if (!target.ok) throw new HandoverError('HANDOVER_TARGET_UNAVAILABLE', `接任会话 ${targetSessionId} 不可用：${target.reason}；未切换，保留原归属。`)
        if (workspaceRegistry && typeof workspaceRegistry.get === 'function') {
          const workspace = await ensureExecutionWorkspace({ workspaceRegistry, repo, worktreePath: record.worktreePath, issueKey: record.issueKey, workspaceId: record.sessions.at(-1)?.workspaceId })
          membership = await assertWorkspaceMembership({ workspaceRegistry, workspace, sessionId: targetSessionId, worktreePath: record.worktreePath })
        }
      }
    } catch (error) {
      if (error instanceof HandoverError) throw error
      if (targetSessionId === null || createdTarget) throw new HandoverError('HANDOVER_TARGET_CREATE_FAILED', `无法在原工作树建立接任会话：${String(error?.message ?? error).slice(0, 300)}；未切换，保留原归属。`)
      throw new HandoverError('HANDOVER_TARGET_UNAVAILABLE', `接任会话无法核实：${String(error?.message ?? error).slice(0, 300)}；未切换，保留原归属。`)
    }
    if (!isNonEmptyString(targetSessionId) || targetSessionId === fromSessionId) throw new HandoverError('HANDOVER_TARGET_SAME', '接任会话不能与原执行会话相同。')
    if (createdTarget && adjudications.length) await preflightTargetConflicts({ record, reviewRecords, adjudications, targetSessionId, sessionController, executionStore, abort })
    const at = typeof options.now === 'function' ? options.now() : new Date().toISOString()
    let latestConfig
    try {
      const model = typeof resolveModel === 'function'
        ? await applyRoleModelToSession({ sessionController, sessionId: targetSessionId, modelForRole: resolveModel, space })
        : { role: 'execution', label: '执行', selection: null, source: 'unknown', sessionId: targetSessionId, status: 'unknown', appliedAt: at, error: null, reason: '未提供当前角色模型解析入口，无法核实最新模型' }
      latestConfig = {
        resolvedAt: at,
        model,
        permission: typeof options.resolvePermission === 'function'
          ? await options.resolvePermission({ role: 'execution', space, sessionId: targetSessionId })
          : { role: 'execution', status: 'host-default', source: 'host', preset: null, resolvedAt: at, note: '执行权限由目标会话当前宿主预设承载；未另行放宽。' },
      }
    } catch (error) {
      throw new HandoverError('HANDOVER_CONFIG_FAILED', `最新执行配置无法应用到接任会话 ${targetSessionId}：${String(error?.message ?? error).slice(0, 300)}；未切换，保留原归属。`)
    }
    const index = (record.handovers?.length ?? 0) + 1
    const handoverId = `handover-${record.number}-${index}`
    const deliveryId = `hive-handover-${record.number}-${index}`
    const instruction = buildHandoverPrompt({ record, intake, verification, latestConfig, handoverId, deliveryId, kind, reason: options.reason ?? '', fromSessionId, toSessionId: targetSessionId, extraInstruction: options.extraInstruction })
    const adjudicationBrief = repair ? [
      '',
      `仲裁 ${repair.adjudication.id} 裁定漏修。原停止候选 ${repair.stopped.currentCandidate.commit}，裁定依据：${repair.adjudication.evidence}`,
      `原执行会话 ${fromSessionId} 已按 ${repair.adjudication.delivery.deliveryId} 接受一次定向修复，候选 ${repair.round.candidateCommit} 经独立审查 ${currentReview.id} 第 ${repair.round.round} 轮确认仍有下列问题。`,
      ...repair.remaining.map(item => `- 第 ${item.round} 轮 ${item.findingId}：${item.summary}。依据：${item.basis}`),
      '只处理独立审查仍确认的剩余工作，提交新候选并复验，按同一审查登记提交独立复审。',
    ].join('\n') : ''
    options.assertCurrent?.()
    if (repo && membership?.workspaceId === repo.workspaceId && worktreeRepository(record.worktreePath)) {
      const session = agents?.get?.(targetSessionId)?.session ?? (await sessionController.resolveAgent?.(targetSessionId))?.agent?.session
      assertGroupedSession({ workspaceRegistry, workspace: workspaceRegistry.get(repo.workspaceId), session, workingDirectory, repo, worktreePath: record.worktreePath })
    }
    let promptResult = null
    let promptError = null
    try {
      promptResult = await sessionController.prompt({ requestId: deliveryId, sessionId: targetSessionId, mode: 'queue', content: [{ type: 'text', text: instruction + adjudicationBrief }] }, abort)
    } catch (error) { promptError = error }
    const probe = await probeRequest({ sessionController, sessionId: targetSessionId, requestId: deliveryId, signal: abort }).catch(error => ({ requestId: deliveryId, inLog: false, inQueue: false, eventsReadable: false, stateReadable: false, error: String(error?.message ?? error) }))
    let outcome
    if (probe.inLog || probe.inQueue) outcome = 'accepted'
    else if (promptError !== null) outcome = 'unknown'
    else if (promptResult?.accepted === true) outcome = 'accepted'
    else if (promptResult?.accepted === false) outcome = 'rejected'
    else outcome = 'unknown'
    if (outcome === 'rejected') throw new HandoverError('HANDOVER_DELIVERY_REJECTED', `接任会话 ${targetSessionId} 明确拒绝交接指令（${String(promptResult?.reason ?? promptResult?.message ?? 'rejected').slice(0, 300)}）；未切换，保留原归属。`)
    if (outcome !== 'accepted') throw new HandoverError('HANDOVER_DELIVERY_UNKNOWN', `交接指令投递结果无法确认（${String(promptError?.message ?? outcome).slice(0, 300)}）；未抢占归属，保留原登记待核实。`)
    if (createdTarget && (record.sessions ?? []).some(entry => entry.sessionId === targetSessionId)) {
      throw new HandoverError('HANDOVER_TARGET_USED', `新建接任会话 ${targetSessionId} 与历史会话冲突，拒绝切换；保留原归属。`)
    }
    const handover = {
      id: handoverId, at, kind, fromSessionId, toSessionId: targetSessionId, deliveryId, reason: String(options.reason ?? ''),
      verification, latestConfig,
      ...(repair ? { adjudicationId: repair.adjudication.id } : {}),
      delivery: { sessionId: targetSessionId, outcome: 'accepted', probe: { inLog: probe.inLog === true, inQueue: probe.inQueue === true, userSeq: probe.userSeq ?? null } },
      createdTarget,
    }
    const execution = executionStore.transferExecutor({ id: record.id, fromSessionId, toSessionId: targetSessionId, at, handover, workspaceId: membership?.workspaceId ?? record.sessions.at(-1)?.workspaceId ?? null })
    const updatedReviews = []
    for (const review of reviewRecords) {
      if (review.executorSessionId === targetSessionId) { updatedReviews.push(review); continue }
      updatedReviews.push(reviewStore.transferExecutor(review.id, { fromSessionId: review.executorSessionId, toSessionId: targetSessionId, at, handoverId, reason: String(options.reason ?? ''), fixDeliveryId: repair && review.id === currentReview.id ? deliveryId : null }))
    }
    try {
      options.intakeStore?.recordActivity?.({ repoKey: record.repoKey, number: record.number, type: 'executor-handover', sessionId: targetSessionId, detail: { handoverId, kind, fromSessionId, toSessionId: targetSessionId, deliveryId, reason: String(options.reason ?? '') } })
    } catch { /* intake trace is best-effort after the durable transfer is verified */ }
    return { handover, execution, reviews: updatedReviews, review: updatedReviews.at(-1) ?? null, delivery: handover.delivery }
  })
}

export default handoverIssueExecution
