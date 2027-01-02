import fs from 'node:fs'
import { accountPlan, pinAccount } from './repository-account.js'
import { listInFlightIssues } from './lifecycle.js'
import { randomUUID } from 'node:crypto'
import { matchesBinding, bindingWorkspace, workspaceDirectory, verifyBindingSnapshot } from './workspace.js'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { allSpaceRepos, repositoryKey, displayRepository } from './multi-repo.js'
import { assertWorkspaceRoot, inspectRepository, validateDevBranch } from './inspect.js'
import { SPACE_COLORS, SPACE_ICONS, spaceLifecycleOf } from './store.js'
import { boardQueueOf, buildBoardSnapshot, BOARD_SUPERVISION_UNAVAILABLE } from './board.js'
import { stopManagedIssue, continueManagedIssue } from './board-control.js'
import { cancelBoardIssues } from './formal-cancellation.js'
import { hasUnknownResourceWakeReceipt } from './exclusive-resources.js'
import { readModelCatalog, validateRoleSelection, resolveServiceSelection, SERVICE_MODELS } from './model-settings.js'
import { buildTaskDetail, executionForSpace } from './task-detail.js'
import { buildInboxSnapshot, buildDeliveryInbox, ruleDeliveryView } from './inbox.js'
import { resolveSpaceManagerTarget } from './reminders.js'
import { collectNativePendingQuestions, managedQuestionTargets } from './inbox/native-questions.js'
import { buildUserPendingView } from './inbox/user-pending.js'
import { pendingBindingEventOf, pendingVersionOf, pendingStaleError, matchesPendingVersion } from './inbox/pending-binding.js'
import { createAnswerContinuation } from './inbox/answer-continuation.js'
import { buildCapabilityDiagnostics, checkSupervisionModel } from './capabilities.js'
import { summarizeMaterial } from './timeline.js'
import { parseIssueReference } from './github-issue.js'
import { buildActionAuthorizationView } from './authorization/action-authorization-view.js'
import { queueAdjustmentAuthority, readyQueueSources } from './ready-queue.js'
import { summarizeRawInspectionHistory } from './inspection-history.js'
import { readSessionEvents } from './execution.js'
import { isHistoryExpired } from './retention.js'
import { MAX_EVENT_PROMPT } from './automation/event-rules.js'
import { activeCoordinationSessionId, isMainIssueRoot, mainIssueSessionGuidance } from './coordination/main-issue-session.js'

const execFileAsync = promisify(execFile)
const SERVICE_KEY = 'hiveRemote'
export const HIVE_REMOTE_NAMESPACE = 'hive'
let hiveServiceInstance = null
/** The live plugin service for trusted in-profile fixtures (never model-visible). */
export function getHiveService() { return hiveServiceInstance }

/**
 * Live native running status and resolved model for the given session ids. Returns
 * a Map, or null when the agent registry is unavailable this run; a session that is
 * not registered simply stays absent from the map (unknown, never fabricated).
 */
function liveSessionStates(ctx, sessionIds) {
  try {
    const agents = typeof ctx?.get === 'function' ? ctx.get('agents') : ctx?.agents
    if (!agents || typeof agents.get !== 'function' || typeof agents.list !== 'function') return null
    const states = new Map()
    for (const sessionId of new Set(sessionIds.filter(id => typeof id === 'string' && id !== ''))) {
      const agent = agents.get(sessionId)
      if (!agent) continue
      let model = null
      try { model = agent.model?.current?.()?.model ?? null } catch { model = null }
      states.set(sessionId, { status: agent.status ?? null, model })
    }
    return states
  } catch {
    return null
  }
}

/**
 * List existing local and remote-tracking branches of an already-registered
 * workspace without scanning directories, fetching remotes or switching branches.
 */
export async function listWorkspaceBranches(repoPath, { exec = execFileAsync } = {}) {
  const { stdout } = await exec('git', ['-C', repoPath, 'for-each-ref', '--format=%(refname)%09%(refname:short)', 'refs/heads', 'refs/remotes'], { timeout: 10_000, maxBuffer: 256 * 1024 })
  const branches = []
  for (const line of String(stdout ?? '').split('\n')) {
    const [ref, short] = line.split('\t')
    if (!ref || !short || ref.endsWith('/HEAD')) continue
    if (ref.startsWith('refs/heads/')) branches.push({ name: short, source: 'local', ref })
    else if (ref.startsWith('refs/remotes/')) {
      const rest = ref.slice('refs/remotes/'.length)
      const slash = rest.indexOf('/')
      if (slash > 0 && slash < rest.length - 1) branches.push({ name: rest, source: 'remote', ref, remote: rest.slice(0, slash) })
    }
  }
  return branches.sort((a, b) => (a.source === b.source ? a.name.localeCompare(b.name) : a.source === 'local' ? -1 : 1))
}

function toRemoteError(error) {
  if (error instanceof RemoteError) return error
  const raw = typeof error?.code === 'string' && error.code ? error.code.toLowerCase() : 'operation-failed'
  const code = `hive/${raw.replace(/[^a-z0-9_/-]/g, '-')}`
  return new RemoteError(code, error instanceof Error ? error.message : String(error), {})
}

import { spaceManagerGuidance } from './manager/consult-guidance.js'
import { resolveSpaceManagerClaim } from './manager/authority.js'
function resolveSpaceManager(space, intakes, workspaces) {
  const claim = resolveSpaceManagerClaim(space, intakes)
  if (claim.claimCount !== 1) return claim
  const primary = space.multiRepoMode ? space.coordinationRepo : space.repo
  const workspace = primary?.workspaceId ? workspaces.find(item => item.id === primary.workspaceId) : null
  const matches = Array.isArray(workspace?.sessionIds) && workspace.sessionIds.includes(claim.sessionId)
  return { claimCount: 1, sessionId: matches ? claim.sessionId : null }
}
function isSessionArchived(registry, sessionId) {
  if (!sessionId) return false
  const ids = registry?.archivedSessionIds
  return ids instanceof Set ? ids.has(sessionId) : Array.isArray(ids) && ids.includes(sessionId)
}
function managerArchivedError(sessionId, workspaceId) {
  return new RemoteError(
    'hive/manager-archived',
    `主管会话已归档（${sessionId}）。可在会话列表开启「显示已归档」后手动「取消归档」。`,
    { sessionId, workspaceId },
  )
}
function runManagerExclusive(service, spaceId, fn) {
  service.managerLocks ??= new Map()
  const previous = service.managerLocks.get(spaceId) ?? Promise.resolve()
  const current = previous.catch(() => {}).then(fn)
  service.managerLocks.set(spaceId, current)
  return current.finally(() => {
    if (service.managerLocks.get(spaceId) === current) service.managerLocks.delete(spaceId)
  })
}
function runMainIssueExclusive(service, key, fn) {
  service.mainIssueLocks ??= new Map()
  const previous = service.mainIssueLocks.get(key) ?? Promise.resolve()
  const current = previous.catch(() => {}).then(fn)
  service.mainIssueLocks.set(key, current)
  return current.finally(() => {
    if (service.mainIssueLocks.get(key) === current) service.mainIssueLocks.delete(key)
  })
}
function inspectMainIssueTarget(service, repoKey, number, { allowArchived = false } = {}) {
  const key = typeof repoKey === 'string' ? repoKey.trim() : ''
  const issueNumber = Number(number)
  if (!key || !Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
    throw new RemoteError('hive/invalid-issue', '请提供完整仓库键 repoKey 与正整数工单编号。', {})
  }
  const root = service.intakeStore?.getTakeover?.({ repoKey: key, number: issueNumber }) ?? null
  const refKey = `${key}#${issueNumber}`
  if (!root) throw new RemoteError('hive/issue-not-found', `工单 ${refKey} 尚未被 Hive 接管。`, {})
  const ref = { host: root.host, owner: root.owner, repo: root.repo, repoKey: root.repoKey, number: root.number, key: refKey }
  if (!isMainIssueRoot(root)) throw new RemoteError('hive/main-issue-required', `工单 ${ref.key} 不是协调主单，不能打开主单会话。`, {})
  const space = service.store.getSpace(root.spaceId)
  if (!space || spaceLifecycleOf(space) !== 'active') throw new RemoteError('hive/space-inactive', '空间不存在或未处于 active 状态。', {})
  const repo = space.multiRepoMode ? space.coordinationRepo : space.repo
  const workspace = service.registry.list().find(item => item.id === repo?.workspaceId)
  if (!matchesBinding(service.registry, workspace, repo)) throw new RemoteError('hive/workspace-unbound', '请先核对并绑定协调工作区。', {})
  const sessionId = activeCoordinationSessionId(root)
  if (sessionId) {
    if (!Array.isArray(workspace.sessionIds) || !workspace.sessionIds.includes(sessionId)) {
      throw new RemoteError('hive/main-issue-session-invalid', `主单会话 ${sessionId} 已离开协调工作区，请核对或更换会话。`, { sessionId, workspaceId: workspace.id })
    }
    if (!allowArchived && isSessionArchived(service.registry, sessionId)) {
      throw new RemoteError('hive/main-issue-session-archived', `主单会话已归档（${sessionId}）。请取消归档或发起新的主单会话。`, { sessionId, workspaceId: workspace.id })
    }
  }
  return { ref, root, space, repo, workspace, sessionId }
}
function assertDistinctMainIssueSession(service, space, rootKey, sessionId) {
  const intakes = service.intakeStore?.listTakeovers?.() ?? []
  const managerClaim = resolveSpaceManagerClaim(space, intakes)
  if (space.managerSessionId === sessionId || managerClaim.sessionId === sessionId) throw new RemoteError('hive/main-issue-session-conflict', '新主单会话与空间主管冲突。', {})
  if (allSpaceRepos(space).some(repo => repo?.owner?.sessionId === sessionId)) throw new RemoteError('hive/main-issue-session-conflict', '新主单会话与仓库负责人冲突。', {})
  const executions = service.executionStore?.list?.() ?? []
  if (executions.some(item => item?.spaceId === space.id && item?.seats?.at(-1)?.status === 'held' && item?.sessionId === sessionId)) {
    throw new RemoteError('hive/main-issue-session-conflict', '新主单会话与在途执行会话冲突。', {})
  }
  const other = intakes.find(item => item?.spaceId === space.id && `${item.repoKey}#${item.number}` !== rootKey && activeCoordinationSessionId(item) === sessionId)
  if (other) throw new RemoteError('hive/main-issue-session-conflict', `新主单会话已绑定主单 ${other.repoKey}#${other.number}。`, {})
}
function hasMainIssueGuidance(agent, noticeId) {
  const inbox = agent?.inbox
  if (Array.isArray(inbox)) return inbox.some(item => item?.id === noticeId)
  if (Array.isArray(inbox?.nextStep) && inbox.nextStep.some(item => item?.id === noticeId)) return true
  if (Array.isArray(inbox?.nextTurn) && inbox.nextTurn.some(item => item?.id === noticeId)) return true
  return false
}
async function finalizeMainIssueSession(service, { ref, space, root, sessionId, agent, skipRename = false }) {
  const title = `${space.name} · #${root.number} ${String(root.title ?? '').trim()}`.trim().slice(0, 80)
  if (!skipRename) {
    try { await service.ctx.sessionController.rename({ sessionId, title }) } catch { /* committed session keeps its binding */ }
  }
  const generation = root.coordinationSession?.generation ?? 1
  const noticeId = `hive-main-guidance-${ref.key}-g${generation}`
  if (hasMainIssueGuidance(agent, noticeId)) return false
  try {
    const managerSessionId = resolveSpaceManagerClaim(space, service.intakeStore?.listTakeovers?.() ?? []).sessionId ?? space.managerSessionId ?? null
    const text = mainIssueSessionGuidance({ spaceId: space.id, rootKey: ref.key, title: root.title ?? '', managerSessionId })
    const receipt = agent.inject({ id: noticeId, role: 'user', content: [{ type: 'text', text }], source: { kind: 'hive-status', form: 'notice', summary: 'Hive 协调主单职责' } })
    if (receipt === false || receipt?.accepted === false) return true
    return false
  } catch {
    return true
  }
}
async function reuseVerifiedMainIssueSession(service, target) {
  const { ref, space, root, workspace, sessionId } = target
  const generation = root.coordinationSession.generation
  const wasPending = root.coordinationSession.status === 'guidance-pending'
  if (!wasPending) {
    return {
      sessionId,
      rootKey: ref.key,
      generation,
      workspaceId: workspace.id,
      reused: true,
      created: false,
      guidancePending: false,
    }
  }
  let agent = null
  try {
    const resolved = await service.ctx.sessionController?.resolveAgent?.(sessionId)
    agent = resolved?.agent ?? resolved ?? null
  } catch { agent = null }
  const stillPending = !agent ? true : await finalizeMainIssueSession(service, { ref, space, root, sessionId, agent, skipRename: true })
  if (!stillPending) {
    service.intakeStore.updateCoordinationSessionStatus({ ref, spaceId: space.id, sessionId, status: 'active' })
  }
  return {
    sessionId,
    rootKey: ref.key,
    generation,
    workspaceId: workspace.id,
    reused: true,
    created: false,
    guidancePending: stillPending,
    guidanceRetried: true,
  }
}
function inspectManagerTarget(service, spaceId, { allowArchived = false } = {}) {
  const space = service.store.getSpace(spaceId)
  const repo = space?.multiRepoMode ? space.coordinationRepo : space?.repo
  const workspaces = service.registry.list()
  const workspace = workspaces.find(item => item.id === repo?.workspaceId)
  if (!matchesBinding(service.registry, workspace, repo)) throw new Error('请先核对并绑定主管工作区。')
  const claim = resolveSpaceManagerClaim(space, service.intakeStore.listTakeovers())
  if (claim.claimCount !== 1) {
    if (claim.claimCount) throw new Error('主管会话冲突或已离开工作区，请核对原会话。')
    return { space, repo, workspace, sessionId: null }
  }
  if (!Array.isArray(workspace.sessionIds) || !workspace.sessionIds.includes(claim.sessionId)) {
    throw new Error('主管会话冲突或已离开工作区，请核对原会话。')
  }
  if (!allowArchived && isSessionArchived(service.registry, claim.sessionId)) {
    throw managerArchivedError(claim.sessionId, workspace.id)
  }
  return { space, repo, workspace, sessionId: claim.sessionId }
}
function assertExpectedManager(service, spaceId, state, expectedSessionId) {
  const ledger = service.managerHandoverStore?.getSpace?.(spaceId) ?? service.managerCoordinator?.status?.(spaceId) ?? null
  if (ledger?.pending) {
    throw new RemoteError('hive/handover-pending', '主管交接正在进行，请稍后重试。', {})
  }
  const actual = state.sessionId ?? ''
  if (actual !== expectedSessionId) {
    throw new RemoteError('hive/manager-changed', '主管会话已变更，请刷新后重试。', { expectedSessionId, currentSessionId: state.sessionId })
  }
  if (!state.sessionId) return
  if (!service.managerCoordinator || typeof service.managerCoordinator.handover !== 'function') {
    throw new RemoteError('hive/handover-unavailable', '主管交接服务未接入，无法发起新的主管对话。', {})
  }
  if (ledger?.current?.sessionId && ledger.current.sessionId !== state.sessionId) {
    throw new RemoteError('hive/manager-changed', '主管登记与交接台账不一致，请先核对原会话。', { expectedSessionId, currentSessionId: ledger.current.sessionId })
  }
}
async function resolveManagerModel(service, spaceId, repo) {
  if (!service.modelSettings) return undefined
  const llm = typeof service.ctx?.get === 'function' ? (service.ctx.get('llm') ?? service.ctx.llm) : service.ctx?.llm
  const catalog = await readModelCatalog(llm)
  return service.modelSettings.resolveRole({ role: 'space-manager', spaceId, repoKey: repositoryKey(repo), catalog }).selection
}
async function prepareNewManagerSession(service, { workspaceId, model }) {
  const controller = service.ctx.sessionController
  const { sessionId } = await controller.create({ workspaceId })
  const { agent } = await controller.resolveAgent(sessionId)
  if (!agent) throw new Error('无法打开项目主管会话。')
  if (model) await agent.model.select(model)
  return { sessionId, agent }
}
async function finalizeNewManagerSession(service, { space, spaceId, sessionId, agent }) {
  try { await service.ctx.sessionController.rename({ sessionId, title: `${space.name} · 项目主管` }) } catch { /* committed manager keeps its registration */ }
  try {
    const text = spaceManagerGuidance({ spaceId })
    agent.inject({ id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'hive-status', form: 'notice', summary: 'Hive 项目主管职责' } })
    return false
  } catch {
    return true
  }
}

/**
 * Shared inbox projection for the read endpoint and the decision endpoints.
 * Everything is derived from the same durable stores; decisions only decorate
 * the matching event and never rewrite it.
 */
// Default visible spaces only (store.listSpaces already excludes archived and
// removed spaces). The projection — events, timelines, pending rows, decisions —
// never shows archived/removed spaces, while every record stays on disk and the
// per-key task detail path keeps resolving them. Read ONCE per request and reuse
// for rows, manager mapping and metrics. Real store errors propagate to the
// service's unified Remote error handling; only legacy test doubles without a
// listSpaces API fall back to the unfiltered view.
function visibleSpacesOf(service) {
  const list = service.store?.listSpaces
  if (typeof list !== 'function') return null
  return list.call(service.store)
}

function readCapacitySnapshot(capacityService) {
  try {
    const snap = typeof capacityService?.backfill?.snapshot === 'function'
      ? capacityService.backfill.snapshot()
      : null
    if (snap && Number.isSafeInteger(snap.occupied)) return snap
  } catch { /* fall through to seat-ledger fallback or unknown */ }
  return null
}

function readSeatParticipations(participationStore, allIntakes) {
  if (!participationStore) return { participations: [], readable: true }
  if (typeof participationStore.listIssues === 'function') {
    try {
      const list = participationStore.listIssues()
      if (Array.isArray(list)) return { participations: list, readable: true }
    } catch {
      return { participations: [], readable: false }
    }
    return { participations: [], readable: false }
  }
  if (typeof participationStore.getIssue === 'function') {
    const list = []
    const seen = new Set()
    for (const record of allIntakes) {
      const issueKey = `${record.repoKey}#${record.number}`
      if (seen.has(issueKey)) continue
      seen.add(issueKey)
      try {
        const entry = participationStore.getIssue(issueKey)
        if (entry) list.push(entry)
      } catch {
        return { participations: [], readable: false }
      }
    }
    return { participations: list, readable: true }
  }
  return { participations: [], readable: false }
}

function buildInboxView(service, allIntakes = service.intakeStore?.listTakeovers?.() ?? [], visibleSpaces = visibleSpacesOf(service)) {
  const allExecutions = typeof service.executionStore?.list === 'function' ? service.executionStore.list() : []
  const allWorkRecords = typeof service.workRecordStore?.list === 'function' ? service.workRecordStore.list() : []
  const visibleSpaceIds = visibleSpaces === null ? null : new Set(visibleSpaces.map(space => space.id))
  const intakes = visibleSpaceIds === null ? allIntakes : allIntakes.filter(record => visibleSpaceIds.has(record.spaceId))
  const executions = visibleSpaceIds === null ? allExecutions : allExecutions.filter(record => visibleSpaceIds.has(record.spaceId))
  const workRecords = visibleSpaceIds === null ? allWorkRecords : allWorkRecords.filter(record => visibleSpaceIds.has(record.spaceId))
  let reminderLedger = null
  try { reminderLedger = typeof service.reminders?.ledger === 'function' ? service.reminders.ledger() : null } catch { reminderLedger = null }
  let alertLedger = null
  try { alertLedger = typeof service.reminders?.timelineAlerts === 'function' ? service.reminders.timelineAlerts() : null } catch { alertLedger = null }
  let discoveryLedger = null
  try {
    if (service.discovery && typeof service.discovery.statusForViewer === 'function') {
      discoveryLedger = visibleSpaceIds === null ? service.discovery.status() : service.discovery.statusForViewer({ allowedSpaceIds: [...visibleSpaceIds] })
    }
  } catch { discoveryLedger = null }
  let ruleDeliveries = []
  try { ruleDeliveries = typeof service.reminders?.ruleDeliveries === 'function' ? service.reminders.ruleDeliveries() : [] } catch { ruleDeliveries = [] }
  let eventDeliveries = []
  try { eventDeliveries = typeof service.eventNotifications?.deliveries === 'function' ? service.eventNotifications.deliveries() : [] } catch { eventDeliveries = [] }
  const readLedger = typeof service.inboxReads?.list === 'function' ? service.inboxReads.list() : null
  // T60c：监督事件与 #86 的收件箱投影共用同一事件流，不另开第二套来源。
  const allSupervision = typeof service.supervisionEntries === 'function' ? service.supervisionEntries() ?? [] : []
  const visibleIssueKeys = new Set(intakes.map(record => record.repoKey + '#' + record.number))
  const supervisionEntries = visibleSpaceIds === null ? allSupervision : allSupervision.filter(entry => visibleIssueKeys.has(entry.issueKey))
  const capacitySnapshot = readCapacitySnapshot(service.capacityService)
  // 与看板/#55 相同的可信总管规则：同一空间唯一已登记主会话，且仍在所属工作区。
  const managerBySpace = new Map()
  try {
    const workspaces = service.registry.list()
    for (const space of visibleSpaces ?? []) {
      const manager = resolveSpaceManager(space, intakes, workspaces)
      if (manager.claimCount === 1 && manager.sessionId) managerBySpace.set(space.id, { sessionId: manager.sessionId })
    }
  } catch { /* no trusted manager this run: inbox events simply carry manager: null */ }
  let suggestions = []
  try {
    if (service.suggestionService && typeof service.suggestionService.list === 'function') {
      suggestions = service.suggestionService.list({ spaceIds: visibleSpaceIds })
    }
  } catch { suggestions = [] }
  // Contract disputes that exceeded manager authority reuse the inbox pending projection.
  // Read only visible spaces, and only their own exchange records, so another/archived space never leaks in.
  const exchanges = []
  if (visibleSpaces !== null && typeof service.exchange?.getStatus === 'function') {
    for (const space of visibleSpaces) {
      try {
        const status = service.exchange.getStatus(space.id)
        for (const exchange of status?.exchanges ?? []) {
          if (exchange?.spaceId === space.id) exchanges.push({ ...exchange, spaceName: exchange.spaceName ?? space.name })
        }
      } catch { /* an unreadable exchange ledger never blocks unrelated inbox items */ }
    }
  }
  return buildInboxSnapshot({
    intakes,
    executions,
    suggestions,
    ownerTasks: typeof service.ownerAsync?.listExceptions === 'function' ? service.ownerAsync.listExceptions(visibleSpaceIds) : [],
    exchanges,
    spaces: visibleSpaces ?? [],
    supervisionEntries: supervisionEntries ?? [],
    discovery: discoveryLedger,
    reminderLedger,
    ruleDeliveries,
    eventDeliveries,
    readLedger,
    alertLedger,
    decisions: service.decisions,
    managerBySpace,
    capacitySnapshot,
    workRecords,
  })
}

function buildReminderRulesView(service) {
  if (!service.reminders || typeof service.reminders.listRules !== 'function') throw new Error('定时提醒服务未启用。')
  const intakes = typeof service.intakeStore?.listTakeovers === 'function' ? service.intakeStore.listTakeovers() : []
  const spaces = (typeof service.store?.listSpaces === 'function' ? service.store.listSpaces({ includeArchived: true }) : []).map(space => {
    const target = resolveSpaceManagerTarget({ spaceId: space.id, intakes, store: service.store, workspaceRegistry: service.registry, managerHandoverStore: service.managerHandoverStore })
    return {
      id: space.id,
      name: space.name ?? space.id,
      managerSessionId: target.ok === true ? target.sessionId : null,
      lifecycle: spaceLifecycleOf(space),
      repos: allSpaceRepos(space).map(repo => ({
        key: repositoryKey(repo),
        label: displayRepository(repo),
        workspaceId: repo.workspaceId,
        isCoordinationRepo: Boolean(space.multiRepoMode && space.coordinationRepo?.workspaceId === repo.workspaceId),
        ownerSessionId: repo.owner?.sessionId ?? null,
      })),
    }
  })
  // Selectable fixed targets for timed wake. Only a starting-point listing:
  // a saved rule keeps its stored session id and never resolves it by role.
  const sessions = []
  const seenSessions = new Set()
  try {
    for (const workspace of typeof service.registry?.list === 'function' ? service.registry.list() : []) {
      for (const sessionId of Array.isArray(workspace?.sessionIds) ? workspace.sessionIds : []) {
        if (typeof sessionId !== 'string' || sessionId === '' || seenSessions.has(sessionId)) continue
        seenSessions.add(sessionId)
        sessions.push({ id: sessionId, workspaceId: workspace.id ?? null, workspaceName: workspace.name ?? workspace.path ?? workspace.id ?? null })
      }
    }
  } catch { /* no trusted registry listing this run: fixed target selection stays empty */ }
  const nowMs = Date.now()
  const eventRules = typeof service.eventNotifications?.listRules === 'function'
    ? service.eventNotifications.listRules().map(rule => ({ deliveryMode: 'notice', targetSessionId: null, prompt: null, ...rule }))
    : []
  const eventDeliveries = typeof service.eventNotifications?.deliveries === 'function'
    ? service.eventNotifications.deliveries()
      .filter(row => row && typeof row.id === 'string' && row.id !== '' && !isHistoryExpired(row.scheduledAt ?? row.triggeredAt ?? row.deliveredAt, nowMs))
      .map(ruleDeliveryView)
    : []
  const archivedSessionIds = new Set(Array.isArray(service.registry?.archivedSessionIds) ? service.registry.archivedSessionIds : [])
  const eventSessions = (typeof service.registry?.list === 'function' ? service.registry.list() : []).flatMap(workspace => {
    const spaceIds = spaces.filter(space => {
      const record = typeof service.store?.getSpace === 'function' ? service.store.getSpace(space.id) : null
      return Boolean(record) && allSpaceRepos(record).some(repo => repo?.workspaceId === workspace.id)
    }).map(space => space.id)
    return (Array.isArray(workspace.sessionIds) ? workspace.sessionIds : []).map(sessionId => ({
      sessionId, workspaceId: workspace.id, workspaceTitle: workspace.title ?? workspace.id,
      archived: archivedSessionIds.has(sessionId), spaceIds,
    }))
  })
  return {
    rules: service.reminders.listRules(),
    deliveries: service.reminders.ruleDeliveries().map(ruleDeliveryView),
    summary: service.reminders.ruleSummary?.() ?? null,
    // #158: event notifications are user-configured rules over already-polled
    // source events, separate from timed reminders and managed-task follow-up.
    eventRules,
    eventDeliveries,
    eventSummary: service.eventNotifications?.summary?.() ?? { rules: 0, active: 0, deliveries: 0, delivered: 0, noticePending: 0, noticeUnavailable: 0 },
    eventKinds: ['all', 'comment', 'self-work-comment', 'comment-removed', 'issue-facts'],
    eventSessions,
    eventPromptMax: MAX_EVENT_PROMPT,
    spaces,
    sessions,
    now: new Date(nowMs).toISOString(),
  }
}

/** #122: one user-pending read over the same visible spaces as inbox(); native
 * sessions are read-only and failures degrade to a source entry, never throw. */
async function inboxPriorityViewOf(service, signal) {
  const spaces = visibleSpacesOf(service)
  const allIntakes = typeof service.intakeStore?.listTakeovers === 'function' ? service.intakeStore.listTakeovers() : []
  const allExecutions = typeof service.executionStore?.list === 'function' ? service.executionStore.list() : []
  const visibleIds = spaces === null ? null : new Set(spaces.map(space => space.id))
  const intakes = visibleIds === null ? allIntakes : allIntakes.filter(record => visibleIds.has(record.spaceId))
  const executions = visibleIds === null ? allExecutions : allExecutions.filter(record => visibleIds.has(record.spaceId))
  const inbox = buildInboxView(service, intakes, spaces)
  const sessionController = typeof service.ctx?.get === 'function' ? service.ctx.get('sessionController') : service.ctx?.sessionController
  const targets = managedQuestionTargets({ intakes, executions })
  const nativeSessions = targets.length === 0 ? [] : await collectNativePendingQuestions({ sessionController, sessions: targets, timeoutMs: 8000, signal })
  return buildUserPendingView({ inbox, nativeSessions, decisions: service.decisions })
}

function resolveRegisteredWorkspace(registry, workspaceId) {
  const id = typeof workspaceId === 'string' ? workspaceId.trim() : ''
  const workspace = registry.list().find(item => item.id === id)
  if (!workspace) throw new Error(`未找到原生 DSH 工作区：${id || '(空)'}`)
  return bindingWorkspace(registry, workspace)
}

function pinForBinding(service, workspace, spaceId, facts, setup, coordination, signal) {
  return pinAccount(facts, setup, () => {
    verifyBindingSnapshot(service.registry, workspace)
    const space = service.store.getSpace(spaceId)
    if (!space || spaceLifecycleOf(space) !== 'active') throw new Error('空间不存在或未启用。')
    if (coordination) service.store.assertCoordinationRepoBindable({ spaceId, workspace })
    else service.store.assertBindable({ spaceId, workspace })
    if (allSpaceRepos(space).some(repo => repositoryKey(repo) === repositoryKey(facts))) throw new Error('该远端已绑定。')
  }, signal)
}

async function inspectWorkspaceForBinding(workspace, devBranch, signal) {
  signal?.throwIfAborted()
  const [gitFacts, branch, branches] = await Promise.all([
    inspectRepository(workspace.path),
    validateDevBranch(workspace.path, devBranch),
    listWorkspaceBranches(workspace.path),
  ])
  signal?.throwIfAborted()
  assertWorkspaceRoot(workspace, gitFacts)
  return { ...gitFacts, branches, devBranch: branch }
}

async function inspectWorkspaceForCoordination(workspace, devBranch, signal) {
  signal?.throwIfAborted()
  const [gitFacts, branches] = await Promise.all([
    inspectRepository(workspace.path),
    listWorkspaceBranches(workspace.path),
  ])
  signal?.throwIfAborted()
  assertWorkspaceRoot(workspace, gitFacts)
  if (gitFacts.empty) return { ...gitFacts, branches, devBranch: null }
  if (typeof devBranch !== 'string' || devBranch.trim() === '') {
    throw new Error('已有提交的协调工作区仍必须提供已有开发分支 devBranch；只有空仓库可免分支绑定。')
  }
  const branch = await validateDevBranch(workspace.path, devBranch)
  signal?.throwIfAborted()
  return { ...gitFacts, branches, devBranch: branch }
}

async function inspectWorkspaceForPromotion(workspace, signal) {
  signal?.throwIfAborted()
  const gitFacts = await inspectRepository(workspace.path)
  signal?.throwIfAborted()
  assertWorkspaceRoot(workspace, gitFacts)
  return gitFacts
}

/**
 * Authenticated Web Remote facade over the same HiveStore used by the agent tools.
 * Plain-JS SRC markers let the installed DSH API Gateway expose hive/* endpoints
 * without a generated Typert build step.
 */
function supervisionInfoOf(service) {
  if (typeof service?.supervision?.status === 'function') {
    const info = service.supervision.status()
    if (info && info.diagnosisOutage === undefined && typeof service?.diagnosis?.outage === 'function') {
      try { return { ...info, diagnosisOutage: service.diagnosis.outage() } } catch { return info }
    }
    return info
  }
  return { status: BOARD_SUPERVISION_UNAVAILABLE, label: '未接入', reason: 'no-production-service', detail: '生产监督服务未接入' }
}

function serviceHostConfigOf(service, serviceId) {
  if (serviceId === 'supervision') return service?.supervisionConfig ?? null
  if (serviceId === 'diagnosis') return service?.diagnosisConfig ?? null
  return null
}

function resolveServiceModelsOf(service, catalog = null) {
  const out = {}
  for (const item of SERVICE_MODELS) {
    const resolved = resolveServiceSelection({
      modelSettings: service?.modelSettings ?? null,
      service: item.id,
      hostConfig: serviceHostConfigOf(service, item.id),
      catalog,
    })
    out[item.id] = {
      ...resolved,
      label: item.label,
      enabled: item.id === 'supervision' ? service?.supervisionConfig?.enabled !== false : true,
    }
  }
  return out
}

function nativeServicesOf(service) {
  const ctx = service.ctx
  const get = name => (typeof ctx?.get === 'function' ? ctx.get(name) : ctx?.[name])
  return { sessionController: get('sessionController'), workingDirectory: get('workingDirectory'), agents: get('agents'), subagents: get('subagents'), jobs: get('jobs'), userQuestions: get('userQuestions') }
}

// Plain function form so trusted fixtures calling the Remote prototype directly
// use the same continuation wiring as an instance.
function answerContinuationOf(service) {
  if (service.answerContinuation) return service.answerContinuation
  const ctx = service.ctx
  const get = name => (typeof ctx?.get === 'function' ? ctx.get(name) : ctx?.[name])
  const gate = service.lifecycleGate ?? get('lifecycleGate') ?? ctx?.lifecycleGate ?? ctx?.lifecycle ?? null
  service.answerContinuation = createAnswerContinuation({
    decisions: service.decisions,
    executionStore: service.executionStore,
    intakeStore: service.intakeStore,
    store: service.store,
    getNativeServices: () => nativeServicesOf(service),
    getCapacityService: () => service.capacityService ?? null,
    lifecycleGate: gate,
  })
  return service.answerContinuation
}
function notifyBoard(service, reason, immediate = false) {
  const hub = service?.boardEvents
  if (!hub) return
  try { if (immediate && typeof hub.notifyImmediate === 'function') hub.notifyImmediate(reason); else if (typeof hub.notify === 'function') hub.notify(reason) } catch { /* notification must never break RPC */ }
}

export class HiveRemoteService extends TypertRemoteService {
  static inject = ['workspaceRegistry']

  constructor(ctx, { store, workspaceRegistry, intakeStore = null, executionStore = null, worktreeStore = null, capacityService = null, onboardingStore = null, modelSettings = null, supervisionConfig = null, diagnosisConfig = null, reminders = null, eventNotifications = null, supervisionEntries = null, supervision = null, diagnosis = null, inboxReads = null, decisions = null, answerContinuation = null, lifecycleGate = null, candidateStore = null, mainSettleStore = null, executionPrStore = null, reviewStore = null, adjudicationStore = null, mergeStore = null, repoDescriptions = null, discovery = null, startAuthorizationStore = null, managerHandover = null, ownerHandover = null, managerHandoverStore = null, ownerHandoverStore = null, lifecycle = null, canActSpace = null, queueAuthority = null, workRecordStore = null, participationStore = null, exclusiveResourceStore = null, exchange = null, coalesce = null, suggestions = null, ownerAsync = null, scheduling = null, boardEvents = null }) {
    super(ctx, SERVICE_KEY, { namespace: HIVE_REMOTE_NAMESPACE })
    this.managerCoordinator = managerHandover
    this.ownerCoordinator = ownerHandover
    this.managerHandoverStore = managerHandoverStore
    this.ownerHandoverStore = ownerHandoverStore
    this.lifecycle = lifecycle
    this.canActSpace = canActSpace
    this.queueAuthority = typeof queueAuthority === 'function' ? queueAuthority : queueAdjustmentAuthority
    this.ctx = ctx
    this.store = store
    this.registry = workspaceRegistry
    this.intakeStore = intakeStore
    this.executionStore = executionStore
    this.worktreeStore = worktreeStore
    this.capacityService = capacityService
    this.onboardingStore = onboardingStore
    this.modelSettings = modelSettings
    this.reminders = reminders
    this.eventNotifications = eventNotifications
    this.decisions = decisions
    this.answerContinuation = answerContinuation
    this.lifecycleGate = lifecycleGate
    this.scheduling = scheduling
    this.candidateStore = candidateStore
    this.mainSettleStore = mainSettleStore
    this.executionPrStore = executionPrStore
    this.reviewStore = reviewStore
    this.adjudicationStore = adjudicationStore
    this.mergeStore = mergeStore
    this.supervisionConfig = supervisionConfig
    this.diagnosisConfig = diagnosisConfig
    this.supervisionEntries = supervisionEntries
    this.supervision = supervision
    this.diagnosis = diagnosis
    this.inboxReads = inboxReads
    this.repoDescriptions = repoDescriptions
    this.discovery = discovery
    this.startAuthorizationStore = startAuthorizationStore
    this.workRecordStore = workRecordStore
    this.participationStore = participationStore
    this.exclusiveResourceStore = exclusiveResourceStore
    this.exchange = exchange
    this.coalesce = coalesce
    this.suggestionService = suggestions
    this.ownerAsync = ownerAsync
    this.boardEvents = boardEvents
    hiveServiceInstance = this
  }

  /** Read persisted spaces plus registered native workspaces and their binding status. Never runs Git or gh. */
  snapshot() {
    try {
      const spaces = this.store.listSpaces()
      const records = this.intakeStore?.listTakeovers?.() ?? []
      const native = this.registry.list()
      for (const space of spaces) {
        const { sessionId } = resolveSpaceManager(space, records, native)
        const info = sessionId && liveSessionStates(this.ctx, [sessionId])?.get(sessionId)
        space.managerChat = { sessionId, model: info?.model, status: info?.status }
      }
      const bindings = new Map()
      for (const space of spaces) {
        for (const repo of allSpaceRepos(space)) {
          bindings.set(repo.workspaceId, {
            spaceId: space.id,
            spaceName: space.name,
            displayName: repo.displayName ?? repo.repoName,
            repositoryKey: repositoryKey(repo),
            role: space.multiRepoMode ? (repo.workspaceId === space.coordinationRepo?.workspaceId ? 'coordination' : 'business') : 'single',
          })
        }
      }
      const workspaces = this.registry.list().map(workspace => ({
        id: workspace.id,
        title: workspace.title,
        path: workspaceDirectory(this.registry, workspace) ?? '',
        binding: bindings.get(workspace.id) ?? null,
      }))
      return { spaces, workspaces, options: { icons: [...SPACE_ICONS], colors: [...SPACE_COLORS] } }
    } catch (error) { throw toRemoteError(error) }
  }

  /**
   * Read-only task board (T42a). Derives everything from connected evidence —
   * intake takeovers, execution seat records, the shared ready queue and the live
   * capacity entry. No board persistence, no GitHub calls, no model calls; when a
   * evidence source is absent the corresponding field reports unknown.
   */
  board() {
    try {
      const allIntakes = typeof this.intakeStore?.listTakeovers === 'function' ? this.intakeStore.listTakeovers() : []
      const allExecutions = typeof this.executionStore?.list === 'function' ? this.executionStore.list() : []
      // Archived/removed spaces leave the default board (rows, queue, metrics),
      // but their on-disk records and their really-held global seats stay: a
      // hidden space is never treated as released capacity.
      const visibleSpaces = visibleSpacesOf(this)
      const visibleSpaceIds = visibleSpaces === null ? null : new Set(visibleSpaces.map(space => space.id))
      const intakes = visibleSpaceIds === null ? allIntakes : allIntakes.filter(record => visibleSpaceIds.has(record.spaceId))
      const executions = visibleSpaceIds === null ? allExecutions : allExecutions.filter(record => visibleSpaceIds.has(record.spaceId))
      const participations = new Map()
      if (typeof this.participationStore?.getIssue === 'function') {
        for (const record of intakes) {
          const issueKey = `${record.repoKey}#${record.number}`
          try {
            const entry = this.participationStore.getIssue(issueKey)
            if (entry && entry.spaceId === record.spaceId) {
              participations.set(JSON.stringify([record.spaceId ?? null, issueKey]), entry)
            }
          } catch { /* unreadable entry degrades honestly */ }
        }
      }
      const allWorkRecords = typeof this.workRecordStore?.list === 'function' ? this.workRecordStore.list() : []
      const workRecords = visibleSpaceIds === null ? allWorkRecords : allWorkRecords.filter(item => visibleSpaceIds.has(item?.spaceId))
      const allReviews = typeof this.reviewStore?.list === 'function' ? this.reviewStore.list() : []
      const reviews = visibleSpaceIds === null ? allReviews : allReviews.filter(item => visibleSpaceIds.has(item?.spaceId))
      const allPrs = typeof this.executionPrStore?.list === 'function' ? this.executionPrStore.list() : []
      const executionPrs = visibleSpaceIds === null ? allPrs : allPrs.filter(item => visibleSpaceIds.has(item?.spaceId))
      const capacitySnapshot = readCapacitySnapshot(this.capacityService)
      let seatParticipations = null
      let seatResourceStore = null
      let occupancyUnknown = false
      if (capacitySnapshot === null) {
        const seatPart = readSeatParticipations(this.participationStore, allIntakes)
        seatParticipations = seatPart.participations
        occupancyUnknown = !seatPart.readable
        if (!occupancyUnknown && this.exclusiveResourceStore) {
          if (typeof this.exclusiveResourceStore.listActive !== 'function') {
            occupancyUnknown = true
          } else {
            try {
              const active = this.exclusiveResourceStore.listActive()
              if (Array.isArray(active)) seatResourceStore = { listActive: () => active }
              else occupancyUnknown = true
            } catch {
              occupancyUnknown = true
            }
          }
        } else if (!occupancyUnknown && this.capacityService?.resources != null) {
          // Exclusive resources are enabled behind capacityService, so without a readable
          // resource ledger we cannot prove reported/waiting participants released their holds.
          const hasIndeterminableHold = !this.participationStore || seatPart.participations.some(issue =>
            (issue?.assignments ?? []).some(a =>
              a?.kind === 'participant'
              && (a.waitState === 'waiting'
                || ((a.status === 'reported' || a.status === 'waiting') && !hasUnknownResourceWakeReceipt(a)))))
          if (hasIndeterminableHold) occupancyUnknown = true
        }
      }
      const hasLocalExclusion = typeof this.reviewStore?.hasSession === 'function' || typeof this.adjudicationStore?.hasSession === 'function'
      const isExcludedSession = typeof this.capacityService?.isExcludedSession === 'function'
        ? sessionId => this.capacityService.isExcludedSession(sessionId) === true
        : hasLocalExclusion
          ? sessionId => this.reviewStore?.hasSession?.(sessionId) === true || this.adjudicationStore?.hasSession?.(sessionId) === true
          : null
      // Native running state and registered model: presence in agents.list() only
      // proves registration this run, so the board also reads each agent's live
      // status (idle agents are not active members) and its resolved model route.
      let sessionStates = null
      try {
        const agents = typeof this.ctx?.get === 'function' ? this.ctx.get('agents') : this.ctx?.agents
        if (agents && typeof agents.get === 'function' && typeof agents.list === 'function') {
          sessionStates = new Map()
          const seen = new Set()
          const recordSession = (sessionId) => {
            if (typeof sessionId !== 'string' || seen.has(sessionId)) return
            seen.add(sessionId)
            const agent = agents.get(sessionId)
            if (!agent) return
            let model = null
            try { model = agent.model?.current?.()?.model ?? null } catch { model = null }
            sessionStates.set(sessionId, { status: agent.status ?? null, model })
          }
          for (const record of executions) {
            for (const entry of [...(record.sessions ?? []), ...(record.sessionId ? [{ sessionId: record.sessionId }] : [])]) {
              recordSession(entry?.sessionId)
            }
          }
          for (const entry of participations.values()) {
            for (const assignment of entry.assignments ?? []) {
              if (assignment?.kind === 'participant') recordSession(assignment.sessionId)
            }
          }
        }
      } catch { sessionStates = null }
      let pendingItems = []
      try { pendingItems = buildInboxView(this, intakes, visibleSpaces).pending ?? [] } catch { pendingItems = [] }
      const snapshot = buildBoardSnapshot({
        queueSources: readyQueueSources(this.store, this.intakeStore),
        spaces: visibleSpaces ?? (typeof this.store?.listSpaces === 'function' ? this.store.listSpaces() : []),
        intakes,
        executions,
        capacitySnapshot,
        sessionStates,
        supervisionStatus: supervisionInfoOf(this),
        seatExecutions: allExecutions,
        seatParticipations,
        exclusiveResourceStore: seatResourceStore,
        isExcludedSession,
        occupancyUnknown,
        reviews,
        executionPrs,
        pendingItems,
        participations,
        workRecords,
        canActSpace: typeof this.canActSpace === 'function' ? this.canActSpace : null,
      })
      // T43b: a claimed manager session only stays a hand-off target while it is
      // still a member of the space's bound native workspace (#19/#49 registry).
      // A vanished or detached session fails closed to "no trusted target": the
      // board never offers a jump that would write nowhere.
      try {
        const workspaces = this.registry.list()
        const managers = new Map(this.store.listSpaces().map(space => [space.id, resolveSpaceManager(space, intakes, workspaces).sessionId]))
        // Cover a manager's first conversation even before the space has any board rows.
        for (const space of snapshot.spaces) {
          const id = managers.get(space.id)
          if (id && !isSessionArchived(this.registry, id)) space.managerSessionId = id
        }
        const invalidKeys = new Set()
        for (const row of snapshot.rows) {
          if (!row.manager) continue
          if (managers.get(row.spaceId) !== row.manager.sessionId) {
            row.manager = null
            row.managerUnavailable = true
            invalidKeys.add(JSON.stringify([row.spaceId ?? null, row.key ?? null]))
          }
        }
        for (const todo of snapshot.userTodos ?? []) {
          if (invalidKeys.has(JSON.stringify([todo.spaceId ?? null, todo.key ?? null]))) { todo.manager = null; todo.managerUnavailable = true }
        }
      } catch {
        for (const row of snapshot.rows) { row.manager = null; row.managerUnavailable = true }
        for (const todo of snapshot.userTodos ?? []) { todo.manager = null; todo.managerUnavailable = true }
      }
      const waits = this.reminders?.nativeWaits?.() ?? []
      if (waits.length) snapshot.nativeWaits = waits.filter(wait => spaceLifecycleOf(this.store.getSpace(wait.spaceId)) === 'active' && executions.some(row =>
        row.spaceId === wait.spaceId && row.sessionId === wait.sessionId && row.issueKey === wait.issueKey && row.seats?.at(-1)?.status === 'held'))
      // Scheduling is independent of queue occupancy and supervision.
      try { snapshot.schedulingPhase = this.lifecycle?.snapshot()?.phase ?? null } catch { snapshot.schedulingPhase = null }
      return snapshot
    } catch (error) { throw toRemoteError(error) }
  }

  /**
   * Read-only T43b hand-off resolution for an UNCLAIMED issue reference. Never
   * takes over, never creates an issue/intake/session, never calls a model: it
   * only validates space + full reference + bound repository, then reuses the
   * space's already-claimed manager main session (verified against the native
   * workspace registry) so the Web client can append an unsent draft there.
   */
  handoff(spaceId, reference) {
    try {
      const spaceIdText = String(spaceId ?? '').trim()
      const space = this.store.getSpace(spaceIdText)
      if (!space) { const error = new Error(`空间不存在或未选择：${spaceIdText || '(空)'}`); error.code = 'space-not-found'; throw error }
      const ref = parseIssueReference(reference)
      const repo = allSpaceRepos(space).find(item => repositoryKey(item) === ref.repoKey)
      if (!repo) { const error = new Error(`目标仓 ${ref.repoKey} 未绑定到空间「${space.name}」；跨空间仓库不能转交。`); error.code = 'repo-not-bound'; throw error }
      const intakes = typeof this.intakeStore?.listTakeovers === 'function' ? this.intakeStore.listTakeovers() : []
      const manager = resolveSpaceManager(space, intakes, this.registry.list())
      if (manager.claimCount === 0) {
        const error = new Error(`空间「${space.name}」尚无已接管记录，无法确认总管会话。`); error.code = 'no-trusted-manager'; throw error
      }
      if (manager.claimCount > 1) {
        const error = new Error(`空间「${space.name}」无法确认唯一的总管会话。`); error.code = 'no-trusted-manager'; throw error
      }
      if (!manager.sessionId) {
        const error = new Error(`空间「${space.name}」已登记的总管会话已不在绑定工作区成员中。`); error.code = 'manager-unavailable'; throw error
      }
      if (isSessionArchived(this.registry, manager.sessionId)) {
        const primary = space.multiRepoMode ? space.coordinationRepo : space.repo
        throw managerArchivedError(manager.sessionId, primary?.workspaceId)
      }
      return { ok: true, spaceId: space.id, spaceName: space.name, repoKey: ref.repoKey, number: ref.number, url: ref.url, managerSessionId: manager.sessionId }
    } catch (error) { throw toRemoteError(error) }
  }

  async inboxRetryPreparation(eventId, signal) {
    try {
      signal?.throwIfAborted()
      const item = buildInboxView(this).pending.find(row => row.type === 'preparation-failed' && row.id === eventId)
      if (!item) return { status: 'stale' }
      if (!this.canActSpace?.(item.spaceId) || typeof this.capacityService?.retryPreparation !== 'function') return { status: 'paused' }
      return { status: await this.capacityService.retryPreparation(item.issueKey) }
    } catch (error) { throw toRemoteError(error) }
  }

  /**
   * Read-only inbox (T45). Derives the shared event stream from the same durable
   * evidence as the board and the detail (saved managed-task events + native
   * receipts); the five filters read this one array, default order is reverse
   * chronological, and major/action events carry 原预期/变化/行动/证据 plus their
   * proactive-reminder delivery state. Never persists, never calls GitHub or a model.
   */
  inbox() {
    try {
      const spaces = visibleSpacesOf(this)
      const intakes = typeof this.intakeStore?.listTakeovers === 'function' ? this.intakeStore.listTakeovers() : []
      const mainSummaries = typeof this.mainSettleStore?.getSummary === 'function'
        ? intakes.filter(item => item && !item.parentKey).map(item => {
            try { return this.mainSettleStore.getSummary({ spaceId: item.spaceId, mainKey: item.repoKey, mainNumber: item.number }) } catch { return undefined }
          }).filter(Boolean)
        : []
      const delivery = buildDeliveryInbox({
        spaces: spaces ?? [],
        intakes,
        candidates: typeof this.candidateStore?.list === 'function' ? this.candidateStore.list() : [],
        deliveries: typeof this.mainSettleStore?.list === 'function' ? this.mainSettleStore.list() : [],
        mainSummaries,
      })
      return { ...buildInboxView(this, intakes, spaces), delivery, supervision: supervisionInfoOf(this) }
    } catch (error) { throw toRemoteError(error) }
  }

  /** Read-only timed reminder rules, delivered inbox occurrences and selectable spaces. */
  reminderRules() {
    try { return buildReminderRulesView(this) } catch (error) { throw toRemoteError(error) }
  }

  /** Add or edit one user-managed timed reminder rule (ordinary inbox notification, no model). */
  saveReminderRule(input) {
    try {
      if (!this.reminders || typeof this.reminders.saveRule !== 'function') throw new Error('定时提醒服务未启用。')
      const rule = this.reminders.saveRule(input)
      return { ...buildReminderRulesView(this), rule }
    } catch (error) { throw toRemoteError(error) }
  }

  /** Pause or resume one timed reminder rule; disabling stops future triggers and pending notices. */
  setReminderRuleEnabled(id, enabled) {
    try {
      if (!this.reminders || typeof this.reminders.setRuleEnabled !== 'function') throw new Error('定时提醒服务未启用。')
      const rule = this.reminders.setRuleEnabled(id, enabled)
      return { ...buildReminderRulesView(this), rule }
    } catch (error) { throw toRemoteError(error) }
  }

  /** Delete one timed reminder rule; delivered inbox history is retained. */
  deleteReminderRule(id) {
    try {
      if (!this.reminders || typeof this.reminders.deleteRule !== 'function') throw new Error('定时提醒服务未启用。')
      const deleted = this.reminders.deleteRule(id)
      return { ...buildReminderRulesView(this), deleted }
    } catch (error) { throw toRemoteError(error) }
  }

  /** Read-only event notification rules over the shared managed-poll event stream. */
  eventNotificationRules() {
    try { return buildReminderRulesView(this) } catch (error) { throw toRemoteError(error) }
  }

  /** Add or edit one ordinary event notification rule; never starts a model turn. */
  saveEventNotificationRule(input) {
    try {
      if (!this.eventNotifications || typeof this.eventNotifications.saveRule !== 'function') throw new Error('事件通知服务未启用。')
      const eventRule = this.eventNotifications.saveRule(input)
      return { ...buildReminderRulesView(this), eventRule }
    } catch (error) { throw toRemoteError(error) }
  }

  /** Pause or resume one event notification rule without touching other rules or managed follow-up. */
  setEventNotificationRuleEnabled(id, enabled) {
    try {
      if (!this.eventNotifications || typeof this.eventNotifications.setRuleEnabled !== 'function') throw new Error('事件通知服务未启用。')
      const eventRule = this.eventNotifications.setRuleEnabled(id, enabled)
      return { ...buildReminderRulesView(this), eventRule }
    } catch (error) { throw toRemoteError(error) }
  }

  /** Delete one event notification rule; delivered inbox history is retained. */
  deleteEventNotificationRule(id) {
    try {
      if (!this.eventNotifications || typeof this.eventNotifications.deleteRule !== 'function') throw new Error('事件通知服务未启用。')
      const deleted = this.eventNotifications.deleteRule(id)
      return { ...buildReminderRulesView(this), deleted }
    } catch (error) { throw toRemoteError(error) }
  }

  /**
   * Improvement suggestions derived from real failure/blocker ledgers (#200).
   * Bare identifier parameter for Typert source-mode descriptor discovery.
   * Read-only over visible (non-archived) spaces; decision status comes from
   * the shared inbox-decisions ledger. Never changes config or installs Skills.
   */
  suggestions(spaceId) {
    try {
      if (!this.suggestionService || typeof this.suggestionService.list !== 'function') throw new Error('改进建议服务未启用。')
      const visible = visibleSpacesOf(this)
      let spaceIds = visible === null ? null : new Set(visible.map(space => space.id))
      if (spaceId !== undefined && spaceId !== null) {
        if (typeof spaceId !== 'string' || spaceId.trim() === '') throw new Error('spaceId 必须是非空字符串空间 ID；查询全部可见空间请省略或传 null。')
        const requested = spaceId.trim()
        if (spaceIds !== null && !spaceIds.has(requested)) throw new Error(`空间不存在或已归档，不返回其改进建议：${requested}`)
        spaceIds = new Set([requested])
      }
      return this.suggestionService.list({ spaceIds })
    } catch (error) { throw toRemoteError(error) }
  }

  /**
   * Record that a reader SAW one issue timeline at its current material
   * revision (T46a / Q78). This is a read receipt only: it never approves,
   * authorizes or settles anything, and it never touches the event history
   * (so reading cannot renew its retention). A later material change gets a
   * different revision and therefore becomes unread again.
   *
   * Compatibility (#62): the per-item inboxMarkRead below only bookmarks one
   * event for the decision UI; this versioned receipt stays the source of
   * truth for material unread/re-alert. Neither entry point approves anything.
   */
  markInboxRead(repoKey, number, revision, eventIds) {
    try {
      const key = typeof repoKey === 'string' ? repoKey.trim() : ''
      const issueNumber = Number(number)
      if (key === '' || !Number.isSafeInteger(issueNumber) || issueNumber <= 0) throw new Error('请提供完整仓库键 repoKey 与正整数工单编号。')
      if (typeof revision !== 'string') throw new Error('请提供你实际看到的物料版本 revision。')
      if (!Array.isArray(eventIds) || eventIds.length === 0 || eventIds.some(id => typeof id !== 'string' || id === '')) throw new Error('请提供你实际看到的事件 id 列表 eventIds。')
      if (new Set(eventIds).size !== eventIds.length) throw new Error('已读回执的事件 id 不得重复。')
      if (!this.inboxReads || typeof this.inboxReads.markRead !== 'function') throw new Error('收件箱已读回执存储不可用。')
      const issueKey = key + '#' + issueNumber
      const current = this.inbox()
      const timeline = (current.timelines ?? []).find(item => item.issueKey === issueKey)
      if (!timeline) throw new Error('工单 ' + issueKey + ' 没有可标记的收件箱时间线。')
      const known = new Set(timeline.entries.map(entry => entry.id))
      const unknown = eventIds.filter(id => !known.has(id))
      if (unknown.length > 0) throw new Error('已读回执包含当前时间线不存在的事件（' + unknown.join(', ') + '），已拒绝；请刷新后再读。')
      // 服务端只用提交的事件重算版本：版本必须与事件自洽，不能凭客户端文案声明。
      const seenIds = new Set(eventIds)
      const seenMaterial = summarizeMaterial(timeline.entries.filter(entry => seenIds.has(entry.id)))
      if (seenMaterial.revision !== revision) throw new Error('已读回执的版本与提交的事件不一致，已拒绝；请刷新后再读。')
      // 旧页面可能停在新材料到达之前：只记录它真正看过的版本，新材料保持未读。
      const stale = revision !== (timeline.material?.revision ?? '')
      const prior = this.inboxReads.get(issueKey)
      const readIds = new Set([...(prior?.eventIds ?? []).filter(id => known.has(id)), ...eventIds])
      const readMaterial = summarizeMaterial(timeline.entries.filter(entry => readIds.has(entry.id)))
      const receipt = this.inboxReads.markRead({ issueKey, revision: readMaterial.revision, eventIds: [...readIds], material: readMaterial })
      const next = this.inbox()
      return {
        receipt,
        timeline: (next.timelines ?? []).find(item => item.issueKey === issueKey) ?? null,
        stale,
        // 读取只是读取：这里没有任何业务批准。
        approvalGranted: false,
      }
    } catch (error) { throw toRemoteError(error) }
  }

  /**
   * Record one business decision (agree/reject/choose/supplement) for exactly one
   * inbox item, identified by its stable event id. The item must currently exist
   * in this inbox, so a decision can never leak to another issue, space or event.
   * This never grants DSH permissions, never changes capacity and never executes
   * the chosen action; later stages read the recorded decision.
   */
  inboxDecide(eventId, input) {
    try {
      if (!this.decisions) throw new Error('决策记录服务未启用。')
      const snapshot = buildInboxView(this)
      // 同一可信事件 id 先查当前历史事件，再查仍未决的当前待办行（过期历史不
      // 再可达，两处呈现共享同一决定/已读）。id 内含完整仓库键，跨仓不串。
      const event = snapshot.events.find(item => item.id === eventId)
        ?? (snapshot.pending ?? []).find(item => item.id === eventId)
        ?? null
      if (!event) throw new Error('收件箱中没有该事项（可能已过期或不属于当前空间）。')
      if (!event.decisionEligible) throw new Error('该事项不提供收件箱业务决定；请打开来源会话或工单处理。')
      const payload = input !== null && typeof input === 'object' ? input : {}
      const decided = this.decisions.decide(event, payload)
      notifyBoard(this, 'decision')
      return decided
    } catch (error) { throw toRemoteError(error) }
  }

  /**
   * Mark one inbox item read. Read is display bookkeeping only: it never
   * approves, rejects, resumes or changes requirements, and no timeout turns it
   * into a decision later (Q79).
   */
  inboxMarkRead(eventId) {
    try {
      if (!this.decisions) throw new Error('决策记录服务未启用。')
      const snapshot = buildInboxView(this)
      const event = snapshot.events.find(item => item.id === eventId)
        ?? (snapshot.pending ?? []).find(item => item.id === eventId)
        ?? null
      if (!event) throw new Error('收件箱中没有该事项（可能已过期或不属于当前空间）。')
      return this.decisions.markRead(event)
    } catch (error) { throw toRemoteError(error) }
  }

  /** #120 read-only cross-space inspection history from the bounded per-space ledger. */
  inspectionHistory(input) {
    try {
      input = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
      const history = this.supervision?.inspectionHistory ?? null
      if (!history || typeof history.query !== 'function') {
        return { available: false, capacity: 0, spaces: [], records: [], total: 0, totalRetained: 0, countsBySpace: {}, evictedBySpace: {}, limit: 0, pageLimit: 0, offset: 0 }
      }
      const visible = visibleSpacesOf(this)
      const storeList = visible ?? (typeof this.store?.listSpaces === 'function' ? this.store.listSpaces() : [])
      const names = new Map((Array.isArray(storeList) ? storeList : []).map(space => [space.id, space.name]))
      const allowedSpaceIds = visible === null ? null : visible.map(space => space.id)
      const result = history.query({
        spaceId: input.spaceId, status: input.status, verdict: input.verdict, role: input.role, query: input.query,
        from: input.from, to: input.to, limit: input.limit, offset: input.offset, allowedSpaceIds,
      })
      const evictedBySpace = result.evictedBySpace ?? {}
      const spaces = (Array.isArray(storeList) ? storeList : [])
        .filter(space => allowedSpaceIds === null || allowedSpaceIds.includes(space.id))
        .map(space => ({ id: space.id, name: space.name, retained: result.countsBySpace?.[space.id] ?? 0, evicted: evictedBySpace[space.id] ?? 0, capacity: result.limit }))
      return {
        available: true, capacity: result.limit, spaces,
        ...result,
        records: result.records.map(record => ({ ...record, spaceName: names.get(record.spaceId) ?? record.spaceId })),
      }
    } catch (error) { throw toRemoteError(error) }
  }

  /** #120 locate one inspection's native supervisor session and read its original transcript on demand. */
  async inspectionSession(input, signal) {
    try {
      const request = typeof input === 'string' ? { id: input } : (input && typeof input === 'object' ? input : {})
      const history = this.supervision?.inspectionHistory ?? null
      const id = typeof request.id === 'string' ? request.id.trim() : ''
      const requestedSessionId = typeof request.sessionId === 'string' ? request.sessionId.trim() : ''
      let record = null
      if (id !== '') {
        record = typeof history?.get === 'function' ? history.get(id) : undefined
        if (!record) { const error = new Error(`巡检记录不存在或已被本空间淘汰：${id}`); error.code = 'inspection-not-found'; throw error }
      }
      if (requestedSessionId !== '' && record && record.sessionId !== requestedSessionId) { const error = new Error('所请求的会话不是该巡检记录的原生监督会话。'); error.code = 'session-mismatch'; throw error }
      const sessionId = record?.sessionId ?? requestedSessionId
      if (sessionId === '') { const error = new Error('该巡检结果没有关联的原生监督会话。'); error.code = 'inspection-session-missing'; throw error }
      const assertVisible = () => {
        const known = new Set(typeof this.supervision?.inspectionSessionIds === 'function' ? this.supervision.inspectionSessionIds() : [])
        if (!known.has(sessionId)) { const error = new Error('所请求的会话不是已登记的原生监督会话，拒绝读取或定位。'); error.code = 'inspection-session-unverified'; throw error }
        const visible = visibleSpacesOf(this)?.map(space => space.id) ?? []
        const scope = record ? visible.filter(spaceId => spaceId === record.spaceId) : visible
        if (!scope.length || !this.supervision.inspectionSessionIds(scope).includes(sessionId)) {
          const error = new Error('该监督会话所属空间不在当前视图。')
          error.code = 'inspection-not-found'
          throw error
        }
      }
      assertVisible()
      const controller = typeof this.ctx?.get === 'function' ? this.ctx.get('sessionController') : this.ctx?.sessionController
      if (!controller || typeof controller.events !== 'function') { const error = new Error('宿主原生会话服务不可用，无法读取原始历史。'); error.code = 'session-unavailable'; throw error }
      let events
      try {
        const timeout = AbortSignal.timeout(20_000)
        const combined = signal && typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : timeout
        events = await readSessionEvents(controller, sessionId, combined)
      } catch (error) {
        const unavailable = new Error('原生监督会话不可用或已无法读取：' + String(error?.message ?? error).slice(0, 200))
        unavailable.code = 'session-unavailable'
        throw unavailable
      }
      assertVisible()
      const raw = summarizeRawInspectionHistory(events)
      return { ok: true, recordId: record?.id ?? null, sessionId, spaceId: record?.spaceId ?? null, issueKey: record?.issueKey ?? null, role: record?.role ?? null, raw }
    } catch (error) { throw toRemoteError(error) }
  }

  /** #121 per-target patrol controls, scoped to the same visible spaces as inspection history. */
  inspectionTargets() {
    try {
      const supervision = this.supervision
      if (!supervision || typeof supervision.inspectionTargets !== 'function') return { available: false, targets: [], settings: null }
      const visible = visibleSpacesOf(this)
      const storeList = visible ?? (typeof this.store?.listSpaces === 'function' ? this.store.listSpaces() : [])
      const names = new Map((Array.isArray(storeList) ? storeList : []).map(space => [space.id, space.name]))
      const allowedSpaceIds = visible === null ? null : visible.map(space => space.id)
      const result = supervision.inspectionTargets({ allowedSpaceIds })
      const targets = (Array.isArray(result?.targets) ? result.targets : [])
        .filter(target => allowedSpaceIds === null || allowedSpaceIds.includes(target.spaceId))
        .map(target => ({ ...target, spaceName: names.get(target.spaceId) ?? target.spaceId }))
      return { available: true, ...result, targets }
    } catch (error) { throw toRemoteError(error) }
  }

  /** #121 pause or resume patrol for one visible managed target only. */
  async inspectionSetTargetPaused(input, signal) {
    try {
      signal?.throwIfAborted()
      const request = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
      const issueKey = typeof request.issueKey === 'string' ? request.issueKey.trim() : ''
      if (typeof request.paused !== 'boolean') {
        const error = new Error('巡检暂停状态必须是布尔值。')
        error.code = 'inspection-invalid-input'
        throw error
      }
      const supervision = this.supervision
      if (!supervision || typeof supervision.setTargetPaused !== 'function') {
        const error = new Error('生产监督服务未接入，无法控制目标巡检。')
        error.code = 'supervision-unavailable'
        throw error
      }
      const current = this.inspectionTargets().targets.find(target => target.issueKey === issueKey)
      if (issueKey === '' || !current) {
        const error = new Error('巡检目标不存在或所属空间不在当前视图。')
        error.code = 'inspection-not-found'
        throw error
      }
      await supervision.setTargetPaused(issueKey, request.paused)
      const updated = this.inspectionTargets().targets.find(target => target.issueKey === issueKey)
      if (!updated) {
        const error = new Error('巡检目标在操作期间已不可见。')
        error.code = 'inspection-not-found'
        throw error
      }
      return { ok: true, target: updated }
    } catch (error) { throw toRemoteError(error) }
  }

  /** #121 immediate check for one visible enabled target; shares in-flight and concurrency guards with periodic patrol. */
  async inspectionCheckNow(input, signal) {
    try {
      signal?.throwIfAborted()
      const request = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
      const issueKey = typeof request.issueKey === 'string' ? request.issueKey.trim() : ''
      const supervision = this.supervision
      if (!supervision || typeof supervision.checkTargetNow !== 'function') {
        const error = new Error('生产监督服务未接入，无法立即巡检。')
        error.code = 'supervision-unavailable'
        throw error
      }
      const current = this.inspectionTargets().targets.find(target => target.issueKey === issueKey)
      if (issueKey === '' || !current) {
        const error = new Error('巡检目标不存在或所属空间不在当前视图。')
        error.code = 'inspection-not-found'
        throw error
      }
      const summary = await supervision.checkTargetNow(issueKey)
      const checkedList = Array.isArray(summary?.checked) ? summary.checked.filter(Boolean) : []
      const checked = checkedList.find(item => item.issueKey === issueKey) ?? null
      let skipped = null
      if (Array.isArray(summary?.skipped)) skipped = summary.skipped.find(item => item?.issueKey === issueKey) ?? null
      else if (typeof summary?.skipped === 'string') skipped = { issueKey, reason: summary.skipped }
      const updated = this.inspectionTargets().targets.find(target => target.issueKey === issueKey)
      if (!updated) {
        const error = new Error('巡检目标在检查期间已不可见。')
        error.code = 'inspection-not-found'
        throw error
      }
      return {
        ok: true, issueKey, started: checked !== null, checked, skipped,
        target: updated,
        summary: { origin: summary?.origin ?? null, at: summary?.at ?? null, managed: summary?.managed ?? 0, due: summary?.due ?? 0 },
      }
    } catch (error) { throw toRemoteError(error) }
  }

  /** #122: user-pending inbox projection. Native session questions are read
   * verbatim through the session controller (never answered or approved here);
   * team-handled technical items and ordinary progress stay in separate
   * sections so only business authorization choices enter 待你决定. */
  async inboxPriority(signal) {
    try {
      return await inboxPriorityViewOf(this, signal)
    } catch (error) { throw toRemoteError(error) }
  }

  /** Record this answer and route it only to the verified current recipient. Native approvals stay in DSH. */
  async inboxAnswerPending(itemId, input) {
    try {
      if (!this.decisions) throw new Error('决策记录服务未启用。')
      if (typeof itemId !== 'string' || itemId.trim() === '') throw new Error('请提供待决事项 itemId。')
      const view = await inboxPriorityViewOf(this)
      const item = (view.userPending ?? []).find(row => row.id === itemId)
      const payload = input !== null && typeof input === 'object' ? input : {}
      const seen = typeof payload.bindingVersion === 'string' ? payload.bindingVersion : ''
      const storedBefore = this.decisions.view().decisions[itemId] ?? null
      const kind = payload.kind
      const option = kind === 'choose' && typeof payload.option === 'string' ? payload.option.trim() : null
      const note = typeof payload.note === 'string' ? payload.note.trim() : ''
      const sameStoredAnswer = storedBefore !== null && seen !== '' && storedBefore.bindingVersion === seen && ['choose', 'agree', 'reject', 'supplement'].includes(kind) && (
        kind === 'supplement'
          ? storedBefore.history?.at(-1)?.kind === 'supplement' && storedBefore.history.at(-1).note === note && storedBefore.note === note
          : storedBefore.kind === kind && (kind === 'choose' ? storedBefore.option === option : true) && (note === '' || storedBefore.note === note)
      )
      const storedDelivery = storedBefore ? this.decisions.deliveryFor(itemId) : null
      const alreadyDelivered = storedDelivery?.status === 'accepted' || storedDelivery?.status === 'observed' || storedDelivery?.status === 'delivered'
      // #209: after an accepted delivery the native call may close (or briefly
      // re-project without the closed call). An exact retry reads the receipt,
      // never writes again or executes a second native steer. A different answer
      // or stale version still falls through to the binding/stale checks below.
      if (sameStoredAnswer && alreadyDelivered) {
        return { ok: true, duplicate: true, decision: storedBefore, itemId, bindingVersion: seen, nativeApproval: false, deliveredToSession: true, delivery: storedDelivery, continuation: { status: storedDelivery?.status ?? null, reason: storedDelivery?.reason ?? null } }
      }
      if (!item) {
        if (sameStoredAnswer) {
          return { ok: true, duplicate: true, decision: storedBefore, itemId, bindingVersion: seen, nativeApproval: false, deliveredToSession: false, delivery: storedDelivery, continuation: { status: storedDelivery?.status ?? null, reason: storedDelivery?.reason ?? null } }
        }
        throw pendingStaleError('收件箱中没有该待决事项，或已过期/不属于当前空间，未记录。请刷新后重新核对并选择。')
      }
      if (item.nativeApproval) throw new Error('原生审批不在收件箱处理，请打开来源会话使用 DSH 原生审批。')
      // The event is rebuilt only from the live server item. The client submits
      // the opaque version it actually displayed; any change to source, original
      // text, option content/descriptions, availability or basis changes that version.
      const event = pendingBindingEventOf(item)
      const expectedVersion = pendingVersionOf(event)
      const seenVersion = seen
      if (seenVersion === '') {
        throw pendingStaleError('该待决事项缺少所见版本标识，未记录。请刷新后重新核对并选择。')
      }
      if (!matchesPendingVersion(seenVersion, expectedVersion)) {
        throw pendingStaleError('该待决事项的来源、原文或选项已变化，未记录刚才的选择。请刷新后重新核对并选择。')
      }
      if (!item.answerable) throw new Error('该事项缺少可核对的原文或方案，请打开来源入口处理。')
      if (!['choose', 'agree', 'reject', 'supplement'].includes(kind)) throw new Error(`未知的决定类型：${String(kind)}`)
      if (kind === 'supplement' && typeof payload.note === 'string' && payload.note.trim() === '') throw new Error('补充意见不能为空。')
      const result = this.decisions.decide(event, { ...payload, bindingVersion: expectedVersion })
      const continuation = await answerContinuationOf(this).continueAfterAnswer({ item, event, decision: result.decision, viewer: view })
      const decision = continuation.decision ?? result.decision
      return {
        ...result,
        decision,
        itemId: item.id,
        bindingVersion: expectedVersion,
        nativeApproval: false,
        deliveredToSession: continuation.deliveredToSession === true,
        delivery: continuation.delivery ?? null,
        continuation: { status: continuation.status ?? null, reason: continuation.reason ?? null },
      }
    } catch (error) { throw toRemoteError(error) }
  }

  /**
   * Read-only task detail (T43a). Derives one managed issue's detail from the same
   * durable evidence as the board: intake record (requirement excerpt, saved plan,
   * activity flow), execution record (branch, worktree, session lineage) and the
   * live native agent registry. PR/tests/review stay 未接入 in this version. The
   * full repoKey#number identity keeps same-number issues across repositories apart.
   * Never persists, never calls GitHub or a model.
   */
  async taskDetail(repoKey, number, signal) {
    try {
      const key = typeof repoKey === 'string' ? repoKey.trim() : ''
      const issueNumber = Number(number)
      if (key === '' || !Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
        throw new Error('请提供完整仓库键 repoKey 与正整数工单编号。')
      }
      const visibleSpaces = visibleSpacesOf(this)
      const visibleSpaceIds = visibleSpaces === null ? null : new Set(visibleSpaces.map(space => space.id))
      const allIntakes = typeof this.intakeStore?.listTakeovers === 'function' ? this.intakeStore.listTakeovers() : []
      const visibleIntakes = visibleSpaceIds === null ? allIntakes : allIntakes.filter(item => visibleSpaceIds.has(item.spaceId))
      let record = visibleIntakes.find(item => item.repoKey === key && item.number === issueNumber) ?? null
      let detailSpaces = visibleSpaces ?? this.store.listSpaces()
      let detailIntakes = visibleIntakes
      // Per-key lookup prefers visible spaces; only when no visible match exists
      // may it read a verifiable archived space without mixing any other space.
      if (!record && visibleSpaceIds !== null && typeof this.store?.listSpaces === 'function') {
        const allSpaces = this.store.listSpaces({ includeArchived: true })
        const archivedSpaces = (Array.isArray(allSpaces) ? allSpaces : []).filter(space =>
          space && !visibleSpaceIds.has(space.id) && spaceLifecycleOf(space) === 'archived')
        const archivedSpaceIds = new Set(archivedSpaces.map(space => space.id))
        const archivedMatch = allIntakes.find(item =>
          item.repoKey === key && item.number === issueNumber && archivedSpaceIds.has(item.spaceId)) ?? null
        if (archivedMatch) {
          record = archivedMatch
          const matchedSpace = archivedSpaces.find(space => space.id === archivedMatch.spaceId)
          detailSpaces = matchedSpace ? [matchedSpace] : []
          detailIntakes = allIntakes.filter(item => item.spaceId === archivedMatch.spaceId)
        }
      }
      if (!record) throw new Error(`工单 ${key}#${issueNumber} 尚未被 Hive 接管，没有可呈现的详情。`)
      const allExecutions = typeof this.executionStore?.list === 'function' ? this.executionStore.list() : []
      const hasSpace = typeof record.spaceId === 'string' && record.spaceId.trim() !== ''
      const executions = hasSpace ? allExecutions.filter(item => item?.spaceId === record.spaceId) : []
      const issueKey = `${key}#${issueNumber}`
      const execution = executionForSpace(executions, record.spaceId, issueKey)
      let participation = null
      if (hasSpace && typeof this.participationStore?.getIssue === 'function') {
        try {
          const rawPart = this.participationStore.getIssue(issueKey)
          if (rawPart && rawPart.spaceId === record.spaceId) participation = rawPart
        } catch { participation = null }
      }
      const rawWorkRecords = hasSpace && typeof this.workRecordStore?.list === 'function'
        ? this.workRecordStore.list({ spaceId: record.spaceId, issueKey })
        : []
      const workRecords = hasSpace
        ? (Array.isArray(rawWorkRecords) ? rawWorkRecords : []).filter(item => item?.spaceId === record.spaceId && item?.issueKey === issueKey)
        : []
      // Native members under the CURRENT execution session only: the verified
      // sessionController.list parentSessionId ownership. Failures and absent
      // controllers degrade to no children, never to invented members.
      const nativeChildren = []
      if (execution && typeof execution.sessionId === 'string') {
        try {
          const sessionController = typeof this.ctx?.get === 'function' ? this.ctx.get('sessionController') : this.ctx?.sessionController
          if (sessionController && typeof sessionController.list === 'function') {
            const listed = await sessionController.list({}, signal ?? AbortSignal.timeout(10_000))
            for (const row of (Array.isArray(listed?.items) ? listed.items : [])) {
              if (row?.parentSessionId !== execution.sessionId || typeof row?.sessionId !== 'string') continue
              nativeChildren.push({ sessionId: row.sessionId, running: row.running ?? null, origin: row.origin ?? null })
            }
          }
        } catch { /* native list unavailable: no children claimed */ }
      }
      // Resolve live native state for every session the detail can point at:
      // manager main session, execution lineage, native children, parent and
      // child main sessions.
      const sessionIds = [record.mainSessionId, record.takeover?.sessionId]
      if (execution) {
        sessionIds.push(execution.sessionId)
        for (const entry of execution.sessions ?? []) sessionIds.push(entry?.sessionId)
      }
      for (const assignment of participation?.assignments ?? []) {
        if (assignment?.kind === 'participant') sessionIds.push(assignment.sessionId)
      }
      for (const child of nativeChildren) sessionIds.push(child.sessionId)
      for (const other of detailIntakes) {
        if (other.parentKey !== issueKey && `${other.repoKey}#${other.number}` !== (record.parentKey ?? '')) continue
        sessionIds.push(other.mainSessionId, other.takeover?.sessionId)
      }
      const sessionStates = liveSessionStates(this.ctx, sessionIds)
      const { queueByKey } = boardQueueOf(detailIntakes, executions, readyQueueSources(this.store, this.intakeStore))
      const queueEntry = queueByKey.get(issueKey) ?? null
      return buildTaskDetail({
        spaces: detailSpaces,
        record,
        intakes: detailIntakes,
        executions,
        sessionStates,
        nativeChildren,
        queueEntry,
        participation,
        workRecords,
        executionPrs: (typeof this.executionPrStore?.list === 'function' ? this.executionPrStore.list() : []).filter(item => item?.spaceId === record.spaceId),
        reviews: (typeof this.reviewStore?.list === 'function' ? this.reviewStore.list() : []).filter(item => item?.spaceId === record.spaceId),
        integrationMerges: (typeof this.mergeStore?.list === 'function' ? this.mergeStore.list() : []).filter(item => item?.spaceId === record.spaceId),
        finalCandidates: (typeof this.candidateStore?.list === 'function' ? this.candidateStore.list() : []).filter(item => item?.spaceId === record.spaceId),
        mainDeliveries: (typeof this.mainSettleStore?.list === 'function' ? this.mainSettleStore.list() : []).filter(item => item?.spaceId === record.spaceId),
      })
    } catch (error) { throw toRemoteError(error) }
  }

  nativeServices() { return nativeServicesOf(this) }

  /** #209: build once over the same ledger/stores when a fixture did not wire one. */
  answerContinuationFor() { return answerContinuationOf(this) }

  /**
   * T43c native stop from the task board: cancels the managed session's active
   * turn and syncs once, so the effect — manual gate latch, queued-instruction
   * withdrawal, evidence-based seat release — is identical to the native stop
   * inside the session. Refuses issues without a managed execution record.
   */
  async stopIssue(repoKey, number, signal) {
    try {
      signal?.throwIfAborted()
      // Buffered normal messages for a stopped ticket must never fire later;
      // native stop/cancel itself is never routed through or delayed by coalesce.
      try { this.coalesce?.cancelByIssue(repoKey, number) } catch { /* never block native stop */ }
      const result = await stopManagedIssue({ executionStore: this.executionStore, intakeStore: this.intakeStore, ...this.nativeServices(), repoKey, number, signal })
      notifyBoard(this, 'stop-issue', true)
      return result
    } catch (error) { throw toRemoteError(error) }
  }

  async cancelIssues(input, signal) {
    try {
      const result = await cancelBoardIssues(this, input, signal)
      notifyBoard(this, 'cancel-issues', true)
      return result
    } catch (error) { throw toRemoteError(error) }
  }

  // Coalesce inspection/drain/cancel helpers. Kept off REMOTE_EXPORTS so the Web
  // gateway marker list stays unchanged; parameters are bare identifiers without defaults.
  async coalesceStatus(sessionId) {
    try { return this.coalesce?.status(sessionId ?? null) ?? { enabled: false, items: [], batches: [] } }
    catch (error) { throw toRemoteError(error) }
  }

  async coalesceFlush(sessionId) {
    try { return (await this.coalesce?.flush(sessionId ?? null)) ?? { deliveredBatches: 0, deliveredItems: 0, failedBatches: 0 } }
    catch (error) { throw toRemoteError(error) }
  }

  async coalesceCancelTicket(repoKey, number) {
    try { return this.coalesce?.cancelByIssue(repoKey, number) ?? { cancelled: [] } }
    catch (error) { throw toRemoteError(error) }
  }

  /**
   * T43c explicit continue from the task board: delivers exactly one genuine
   * native user message 「继续」 to the managed session; a duplicate click while
   * one is queued or running is a no-op. The lift is folded by the standard
   * manual-gate sync and re-arms exactly one verified resume round.
   */
  async continueIssue(repoKey, number, signal) {
    try {
      signal?.throwIfAborted()
      const result = await continueManagedIssue({
        executionStore: this.executionStore,
        intakeStore: this.intakeStore,
        worktreeStore: this.worktreeStore,
        ...this.nativeServices(),
        repoKey, number, signal,
        afterSettled: async () => {
          try { await this.capacityService?.syncIssue?.(String(repoKey), Number(number)) } catch { /* the settle listener or a later sync owns the lift */ }
          notifyBoard(this, 'continue-settled')
        },
      })
      notifyBoard(this, 'continue-issue', true)
      return result
    } catch (error) { throw toRemoteError(error) }
  }

  /**
   * Adjust the manual priority of one taken-over issue (T44a). The full repository key
   * plus number is the unique identity, so same-number issues in other repositories are
   * never affected. The change is persisted into the shared intake ledger and only
   * influences ordering through the existing deterministic criteria; it never grants
   * start authorization, creates sessions or starts tasks, and a dependency-blocked
   * task stays out of the queue regardless of priority.
   */
  async adjustTaskPriority(repoKey, number, priority) {
    try {
      const key = typeof repoKey === 'string' ? repoKey.trim() : ''
      const issueNumber = Number(number)
      if (key === '' || !Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
        throw new Error('请提供完整仓库键 repoKey 与正整数工单编号。')
      }
      if (typeof this.intakeStore?.setManualPriority !== 'function') throw new Error('接管台账不可用，无法调整人工优先级。')
      const result = this.intakeStore.setManualPriority({ repoKey: key, number: issueNumber, priority, sessionId: null, model: null })
      notifyBoard(this, 'priority')
      return { record: result.record, previousPriority: result.previous, manualPriority: result.manualPriority }
    } catch (error) { throw toRemoteError(error) }
  }

  /**
   * Adjust one ticket's schedule from an authorized manager or repository-owner
   * session. Scope decides whether the stored order is cross-repository
   * (manager) or repository-local (owner); callers cannot use owner scope to
   * reorder another repository. This path never starts, cancels or resumes a task.
   */
  async adjustQueueOrder(input) {
    const { repoKey, number, scope, order, sessionId, model = null } = input ?? {}
    try {
      const key = typeof repoKey === 'string' ? repoKey.trim() : ''
      const issueNumber = Number(number)
      if (!key || !Number.isSafeInteger(issueNumber) || issueNumber <= 0) throw new Error('请提供完整仓库键 repoKey 与正整数工单编号。')
      if (scope !== 'manager' && scope !== 'owner') throw new Error('调度顺序范围只能是 manager（主管跨仓）或 owner（负责人仓内）。')
      if (order !== null && (!Number.isSafeInteger(order) || order <= 0)) throw new Error('调度顺序必须是正整数，或传 null 解除该层安排。')
      if (typeof this.intakeStore?.setQueueOrder !== 'function') throw new Error('接管台账不支持顺序调整。')
      const existing = this.intakeStore.getTakeover({ repoKey: key, number: issueNumber })
      if (!existing) throw new Error('工单 ' + key + '#' + issueNumber + ' 尚未被 Hive 接管。')
      const authority = this.queueAuthority({ sessionId, record: existing, scope, repoKey: key })
      if (authority !== scope) throw new Error('没有权限调整该范围的调度顺序：跨仓顺序仅限当前空间主管，仓内顺序仅限本仓负责人。')
      const result = this.intakeStore.setQueueOrder({ repoKey: key, number: issueNumber, scope, order, sessionId, model })
      return { repoKey: key, number: issueNumber, scope, order: result.order, previous: result.previous, record: result.record }
    } catch (error) { throw toRemoteError(error) }
  }

  /** Read-only view of persisted async owner/maintenance batches and per-repo statuses. */
  ownerTasks(filter) {
    try {
      if (!this.ownerAsync || typeof this.ownerAsync.status !== 'function') {
        return { checkedAt: new Date().toISOString(), zeroWrite: true, batches: [], items: [], counts: { total: 0, queued: 0, waitingLock: 0, running: 0, succeeded: 0, alreadySatisfied: 0, blocked: 0, failed: 0, unknown: 0, paused: 0, revoked: 0, escalated: 0 }, summary: '异步交办服务未启用。' }
      }
      return this.ownerAsync.status(filter ?? {}, { uiAuthorized: true })
    } catch (error) { throw toRemoteError(error) }
  }

  /** Submit a user-initiated async batch action from the Web UI. */
  async submitOwnerTask(input) {
    try {
      if (!this.ownerAsync || typeof this.ownerAsync.submit !== 'function') throw new Error('异步交办服务未启用。')
      const { spaceId, operation, repository, repositories, requestId, action } = input ?? {}
      if (action !== undefined && action !== 'submit') {
        throw new Error('Web 批量提交不接受控制动作：' + String(action))
      }
      if (!['check-status', 'worktree-ignore'].includes(operation)) {
        throw new Error('Web 批量提交仅支持 check-status 或 worktree-ignore：' + String(operation))
      }
      const payload = { spaceId, operation }
      if (repository !== undefined) payload.repository = repository
      if (repositories !== undefined) payload.repositories = repositories
      if (requestId !== undefined) payload.requestId = requestId
      return await this.ownerAsync.submit(payload, { uiAuthorized: true })
    } catch (error) { throw toRemoteError(error) }
  }

  /** Control an existing async owner task (pause, resume, revoke, retry-notification, escalate). */
  async ownerTaskAction(input) {
    try {
      if (!this.ownerAsync || typeof this.ownerAsync.submit !== 'function') throw new Error('异步交办服务未启用。')
      const { action, spaceId, batchId, taskId, requestId, reason } = input ?? {}
      if (!['pause', 'resume', 'revoke', 'retry-notification', 'escalate'].includes(action)) {
        throw new Error('不支持的异步交办动作：' + String(action))
      }
      return await this.ownerAsync.submit({ action, spaceId, batchId, taskId, requestId, reason }, { uiAuthorized: true })
    } catch (error) { throw toRemoteError(error) }
  }

  /** Read-only by default. Only a confirmed Web setup can write to a bound repository. */
  async repositoryAccount(input, signal) {
    try {
      const { spaceId, workspaceId, setup } = input ?? {}
      const workspace = resolveRegisteredWorkspace(this.registry, workspaceId)
      const bound = () => {
        verifyBindingSnapshot(this.registry, workspace)
        const space = this.store.getSpace(spaceId)
        if (!space || (setup && spaceLifecycleOf(space) !== 'active')) throw new Error('空间不存在或未启用。')
        const repo = allSpaceRepos(space).find(item => item.workspaceId === workspace.id)
        if (!repo || repo.workspacePath !== workspace.path) throw new Error('工作区与绑定记录不一致。')
        return repo
      }
      const repo = bound()
      const facts = await inspectRepository(workspace.path)
      assertWorkspaceRoot(workspace, facts)
      const current = () => {
        if (repositoryKey(bound()) !== repositoryKey(facts) || repo.remote?.url !== facts.remote?.url) throw new Error('远端已变更，请核对工作区。')
      }
      current()
      signal?.throwIfAborted()
      if (!setup) return { account: facts.account, accountPlan: await accountPlan(facts, { checkAccess: true, signal }) }
      const account = await pinAccount(facts, setup, current, signal)
      this.store.updateRepository({ spaceId, workspaceId: workspace.id, account })
      return { account, accountPlan: await accountPlan({ ...facts, account }) }
    } catch (error) { throw toRemoteError(error) }
  }

  async inspectWorkspace(workspaceId, signal) {
    try {
      signal?.throwIfAborted()
      const workspace = resolveRegisteredWorkspace(this.registry, workspaceId)
      const [gitFacts, branches] = await Promise.all([
        inspectRepository(workspace.path),
        listWorkspaceBranches(workspace.path),
      ])
      signal?.throwIfAborted()
      assertWorkspaceRoot(workspace, gitFacts)
      return { ...gitFacts, branches, accountPlan: await accountPlan(gitFacts, { checkAccess: true, signal }) }
    } catch (error) { throw toRemoteError(error) }
  }

  /** List existing local and remote-tracking branches of one registered workspace. Runs git only, never gh. */
  async branches(workspaceId) {
    try {
      const workspace = resolveRegisteredWorkspace(this.registry, workspaceId)
      return { branches: await listWorkspaceBranches(workspace.path) }
    } catch (error) { throw toRemoteError(error) }
  }

  async createSpace(name, multiRepoMode, icon, color) {
    try {
      const space = this.store.createSpace({ name, multiRepoMode: multiRepoMode ?? false, icon, color })
      notifyBoard(this, 'space')
      return { space }
    } catch (error) { throw toRemoteError(error) }
  }

  async managerChat(spaceId) {
    this.managerOpens ??= new Map()
    if (this.managerOpens.has(spaceId)) return this.managerOpens.get(spaceId)
    const pending = runManagerExclusive(this, spaceId, async () => {
      const initial = inspectManagerTarget(this, spaceId)
      if (initial.sessionId) return { sessionId: initial.sessionId }
      const { space, repo } = initial
      const workspaceId = repo.workspaceId
      const model = await resolveManagerModel(this, spaceId, repo)
      const before = inspectManagerTarget(this, spaceId)
      if (before.sessionId) return { sessionId: before.sessionId }
      if (before.repo.workspaceId !== workspaceId) throw new Error('主管工作区已变更，请重试。')
      const { sessionId, agent } = await prepareNewManagerSession(this, { workspaceId, model })
      const latest = inspectManagerTarget(this, spaceId)
      if (latest.sessionId) return { sessionId: latest.sessionId }
      if (latest.repo.workspaceId !== workspaceId || !latest.workspace.sessionIds?.includes(sessionId)) throw new Error('主管会话不在目标工作区。')
      this.store.setManagerSession({ spaceId, sessionId })
      await finalizeNewManagerSession(this, { space, spaceId, sessionId, agent })
      return { sessionId }
    }).catch(error => { throw toRemoteError(error) })
    this.managerOpens.set(spaceId, pending)
    try { return await pending } finally { this.managerOpens.delete(spaceId) }
  }

  /** Open or reuse the real native coordination session for ONE root main issue (#334). Never alters space.managerSessionId. */
  async mainIssueChat(repoKey, number) {
    const lockKey = `${typeof repoKey === 'string' ? repoKey.trim() : ''}#${Number(number)}`
    this.mainIssueOpens ??= new Map()
    if (this.mainIssueOpens.has(lockKey)) return this.mainIssueOpens.get(lockKey)
    const pending = runMainIssueExclusive(this, lockKey, async () => {
      const initial = inspectMainIssueTarget(this, repoKey, number)
      if (initial.sessionId) return reuseVerifiedMainIssueSession(this, initial)
      const { ref, space, repo } = initial
      const workspaceId = repo.workspaceId
      const model = await resolveManagerModel(this, space.id, repo)
      const before = inspectMainIssueTarget(this, repoKey, number)
      if (before.sessionId) return reuseVerifiedMainIssueSession(this, before)
      if (before.repo.workspaceId !== workspaceId) throw new Error('协调工作区已变更，请重试。')
      const { sessionId, agent } = await prepareNewManagerSession(this, { workspaceId, model })
      const latest = inspectMainIssueTarget(this, repoKey, number)
      if (latest.sessionId) return reuseVerifiedMainIssueSession(this, latest)
      if (latest.repo.workspaceId !== workspaceId || !latest.workspace.sessionIds?.includes(sessionId)) throw new Error('主单会话不在协调工作区。')
      assertDistinctMainIssueSession(this, latest.space, ref.key, sessionId)
      const saved = this.intakeStore.setCoordinationSession({ ref, spaceId: latest.space.id, sessionId, workspaceId, expectedSessionId: '', reason: 'opened', status: 'active' })
      const guidancePending = await finalizeMainIssueSession(this, { ref, space: latest.space, root: saved.record, sessionId, agent })
      if (guidancePending) this.intakeStore.updateCoordinationSessionStatus({ ref, spaceId: latest.space.id, sessionId, status: 'guidance-pending' })
      return { sessionId, rootKey: ref.key, generation: saved.record.coordinationSession.generation, workspaceId, reused: false, created: true, guidancePending }
    }).catch(error => { throw toRemoteError(error) })
    this.mainIssueOpens.set(lockKey, pending)
    try { return await pending } finally { this.mainIssueOpens.delete(lockKey) }
  }

  /** Switch a root main issue to a fresh native coordination session with CAS expectedSessionId (#334). Retires the old session. */
  async newMainIssueChat(repoKey, number, expectedSessionId) {
    if (typeof expectedSessionId !== 'string') {
      throw new RemoteError('hive/invalid-expected-session', 'expectedSessionId 必须是字符串（未绑定时传空字符串）。', {})
    }
    const lockKey = `${typeof repoKey === 'string' ? repoKey.trim() : ''}#${Number(number)}`
    try {
      return await runMainIssueExclusive(this, lockKey, async () => {
        const initial = inspectMainIssueTarget(this, repoKey, number, { allowArchived: true })
        if ((initial.sessionId ?? '') !== expectedSessionId) {
          throw new RemoteError('hive/main-issue-session-changed', '主单会话已变更，请刷新后重试。', { expectedSessionId, currentSessionId: initial.sessionId })
        }
        const { ref, repo } = initial
        const workspaceId = repo.workspaceId
        const model = await resolveManagerModel(this, initial.space.id, repo)
        const before = inspectMainIssueTarget(this, repoKey, number, { allowArchived: true })
        if ((before.sessionId ?? '') !== expectedSessionId || before.repo.workspaceId !== workspaceId) {
          throw new RemoteError('hive/main-issue-session-changed', '主单会话或工作区已变更，请刷新后重试。', {})
        }
        const { sessionId, agent } = await prepareNewManagerSession(this, { workspaceId, model })
        const latest = inspectMainIssueTarget(this, repoKey, number, { allowArchived: true })
        if ((latest.sessionId ?? '') !== expectedSessionId || latest.repo.workspaceId !== workspaceId || !latest.workspace.sessionIds?.includes(sessionId)) {
          throw new RemoteError('hive/main-issue-session-changed', '主单会话或工作区已变更，请刷新后重试。', {})
        }
        if (latest.sessionId && sessionId === latest.sessionId) throw new Error('新主单会话与原会话相同，请重试。')
        assertDistinctMainIssueSession(this, latest.space, ref.key, sessionId)
        const saved = this.intakeStore.setCoordinationSession({ ref, spaceId: latest.space.id, sessionId, workspaceId, expectedSessionId, reason: expectedSessionId ? 'switched' : 'opened', status: 'active' })
        const guidancePending = await finalizeMainIssueSession(this, { ref, space: latest.space, root: saved.record, sessionId, agent })
        if (guidancePending) this.intakeStore.updateCoordinationSessionStatus({ ref, spaceId: latest.space.id, sessionId, status: 'guidance-pending' })
        return {
          sessionId,
          previousSessionId: latest.sessionId ?? null,
          rootKey: ref.key,
          generation: saved.record.coordinationSession.generation,
          workspaceId,
          guidancePending,
        }
      })
    } catch (error) { throw toRemoteError(error) }
  }

  /** Start a fresh project-manager session, handing over from the current (even archived) manager without unarchiving or copying history. */
  async newManagerChat(spaceId, expectedSessionId) {
    if (typeof spaceId !== 'string' || !spaceId.trim()) {
      throw new RemoteError('hive/invalid-space', '请指定有效的空间 ID。', {})
    }
    if (typeof expectedSessionId !== 'string') {
      throw new RemoteError('hive/invalid-expected-session', 'expectedSessionId 必须是字符串（无现任主管时传空字符串）。', {})
    }
    try {
      return await runManagerExclusive(this, spaceId, async () => {
        const initial = inspectManagerTarget(this, spaceId, { allowArchived: true })
        assertExpectedManager(this, spaceId, initial, expectedSessionId)
        const { space, repo } = initial
        const workspaceId = repo.workspaceId
        const model = await resolveManagerModel(this, spaceId, repo)
        const before = inspectManagerTarget(this, spaceId, { allowArchived: true })
        assertExpectedManager(this, spaceId, before, expectedSessionId)
        if (before.repo.workspaceId !== workspaceId) throw new Error('主管工作区已变更，请重试。')
        const { sessionId, agent } = await prepareNewManagerSession(this, { workspaceId, model })
        const latest = inspectManagerTarget(this, spaceId, { allowArchived: true })
        assertExpectedManager(this, spaceId, latest, expectedSessionId)
        if (latest.repo.workspaceId !== workspaceId || !latest.workspace.sessionIds?.includes(sessionId)) {
          throw new Error('主管会话不在目标工作区。')
        }
        if (latest.sessionId && sessionId === latest.sessionId) {
          throw new Error('新主管会话与原主管相同，请重试。')
        }
        if (!latest.sessionId) {
          this.store.setManagerSession({ spaceId, sessionId })
          const guidancePending = await finalizeNewManagerSession(this, { space, spaceId, sessionId, agent })
          return { sessionId, previousSessionId: null, briefPending: guidancePending }
        }
        const outcome = await this.managerCoordinator.handover(spaceId, {
          targetSessionId: sessionId,
          patch: model ? { model } : {},
          reason: 'new-manager-chat',
        })
        if (outcome?.current?.sessionId && outcome.current.sessionId !== sessionId) {
          throw new Error('交接结果与目标主管会话不一致。')
        }
        const briefPendingFromHandover = Boolean(outcome?.record?.brief && outcome.record.brief.status !== 'delivered')
        const guidancePending = await finalizeNewManagerSession(this, { space, spaceId, sessionId, agent })
        return { sessionId, previousSessionId: latest.sessionId, briefPending: briefPendingFromHandover || guidancePending }
      })
    } catch (error) { throw toRemoteError(error) }
  }

  /** Manager handover and in-flight result continuation (#102). Delegates to the production handover coordinator. */
  managerHandoverStatus(spaceId) {
    try { return this.managerCoordinator.requireSpaceStatus(spaceId) } catch (error) { throw toRemoteError(error) }
  }

  async managerHandover(spaceId, input) {
    try { return await this.managerCoordinator.handover(spaceId, input === undefined ? {} : input) } catch (error) { throw toRemoteError(error) }
  }

  async managerConfigure(spaceId, patch) {
    try { return await this.managerCoordinator.configure(spaceId, patch === undefined ? {} : patch) } catch (error) { throw toRemoteError(error) }
  }

  managerBrief(spaceId) {
    try { return this.managerCoordinator.brief(spaceId) } catch (error) { throw toRemoteError(error) }
  }

  managerOldSession(spaceId, sessionId) {
    try { return this.managerCoordinator.readOldSession(spaceId, sessionId) } catch (error) { throw toRemoteError(error) }
  }

  managerResultArrive(spaceId, input) {
    try { return this.managerCoordinator.arriveResult(spaceId, input === undefined ? {} : input) } catch (error) { throw toRemoteError(error) }
  }

  managerResults(spaceId) {
    try { return this.managerCoordinator.results(spaceId) } catch (error) { throw toRemoteError(error) }
  }

  async managerResultDeliver(spaceId) {
    try { return await this.managerCoordinator.deliverPendingResults(spaceId) } catch (error) { throw toRemoteError(error) }
  }

  async managerRecover() {
    try { return await this.managerCoordinator.recoverAndDeliver() } catch (error) { throw toRemoteError(error) }
  }

  async managerRecoverSession(spaceId, input) {
    try { return await this.managerCoordinator.recoverSession(spaceId, input === undefined ? {} : input) } catch (error) { throw toRemoteError(error) }
  }

  async managerRecoveryStatus(spaceId) {
    try { return await this.managerCoordinator.recoveryStatus(spaceId) } catch (error) { throw toRemoteError(error) }
  }

  /** Repository-owner handover (#175). Each repository has its own identity and generation. */
  ownerHandoverStatus(spaceId, selector) {
    try { return this.ownerCoordinator.requireRepositoryStatus(spaceId, selector === undefined ? null : selector) } catch (error) { throw toRemoteError(error) }
  }

  async ownerHandover(spaceId, input) {
    try { return await this.ownerCoordinator.handover(spaceId, input === undefined ? {} : input) } catch (error) { throw toRemoteError(error) }
  }

  async ownerConfigure(spaceId, input) {
    try { return await this.ownerCoordinator.configure(spaceId, input === undefined ? {} : input) } catch (error) { throw toRemoteError(error) }
  }

  ownerBrief(spaceId, selector) {
    try { return this.ownerCoordinator.brief(spaceId, selector === undefined ? null : selector) } catch (error) { throw toRemoteError(error) }
  }

  ownerOldSession(spaceId, repositoryOrSessionId, maybeSessionId) {
    try { return this.ownerCoordinator.readOldSession(spaceId, repositoryOrSessionId, maybeSessionId) } catch (error) { throw toRemoteError(error) }
  }

  ownerConsultations(spaceId, selector) {
    try { return this.ownerCoordinator.consultations(spaceId, selector === undefined ? null : selector) } catch (error) { throw toRemoteError(error) }
  }

  async ownerRecover() {
    try {
      if (typeof this.lifecycle?.canAct === 'function' && this.lifecycle.canAct() !== true) {
        return { skipped: 'lifecycle-closed', recovered: [], reconciled: [], briefs: [], deliveries: [] }
      }
      const canActSpace = typeof this.canActSpace === 'function' ? this.canActSpace : null
      return await this.ownerCoordinator.recoverAndDeliver(canActSpace ? { canActSpace } : undefined)
    } catch (error) { throw toRemoteError(error) }
  }

  async ownerRecoverSession(spaceId, input) {
    try { return await this.ownerCoordinator.recoverSession(spaceId, input === undefined ? {} : input) } catch (error) { throw toRemoteError(error) }
  }

  async ownerRecoveryStatus(spaceId, selector) {
    try { return await this.ownerCoordinator.recoveryStatus(spaceId, selector === undefined ? null : selector) } catch (error) { throw toRemoteError(error) }
  }

  async deleteSpace(spaceId, confirmedName, updatedAt) {
    try {
      const space = this.store.getSpace(spaceId)
      if (!space || !confirmedName || space.name !== confirmedName || space.updatedAt !== updatedAt) {
        throw new Error('空间已变更或不存在，请刷新后重新确认。')
      }
      const inFlight = listInFlightIssues({ intakeStore: this.intakeStore, executionStore: this.executionStore, spaceId })
      if (inFlight.length) {
        throw new Error(`仍有在途工单 ${inFlight.map(item => item.key).join('、')}。请先完成工单，或在主会话中明确工单去向后解除绑定。`)
      }
      this.store.removeSpace({ spaceId })
      notifyBoard(this, 'space')
      return { spaceId }
    } catch (error) { throw toRemoteError(error) }
  }

  async updateSpace(spaceId, name, icon, color) {
    try {
      const space = this.store.updateSpace({ spaceId, name, icon, color })
      notifyBoard(this, 'space')
      return { space }
    } catch (error) { throw toRemoteError(error) }
  }

  async enableMultiRepo(spaceId, workspaceId, devBranch, accountSetup, signal) {
    try {
      const spaceIdText = String(spaceId ?? '').trim()
      const space = this.store.getSpace(spaceIdText)
      if (!space) throw new Error(`空间不存在：${spaceIdText}`)
      if (space.multiRepoMode && space.coordinationRepo) this.store.assertCoordinationRepoBindable({ spaceId: spaceIdText })
      if (space.repo) {
        const boundWorkspaceId = typeof workspaceId === 'string' && workspaceId.trim() !== '' ? workspaceId.trim() : space.repo.workspaceId
        const workspace = resolveRegisteredWorkspace(this.registry, boundWorkspaceId)
        this.store.assertCoordinationRepoBindable({ spaceId: spaceIdText, workspace })
        const repoFacts = await inspectWorkspaceForPromotion(workspace, signal)
        verifyBindingSnapshot(this.registry, workspace)
        return { space: this.store.enableMultiRepo({ spaceId: spaceIdText, workspace, repoFacts }) }
      }
      const workspace = resolveRegisteredWorkspace(this.registry, workspaceId)
      this.store.assertCoordinationRepoBindable({ spaceId: spaceIdText, workspace })
      const repoFacts = await inspectWorkspaceForCoordination(workspace, devBranch, signal)
      if (accountSetup) repoFacts.account = await pinForBinding(this, workspace, spaceIdText, repoFacts, accountSetup, true, signal)
      verifyBindingSnapshot(this.registry, workspace)
      return { space: this.store.enableMultiRepo({ spaceId: spaceIdText, workspace, repoFacts }) }
    } catch (error) { throw toRemoteError(error) }
  }

  async bindWorkspace(spaceId, workspaceId, devBranch, displayName, accountSetup, signal) {
    try {
      const workspace = resolveRegisteredWorkspace(this.registry, workspaceId)
      const spaceIdText = String(spaceId ?? '').trim()
      this.store.assertBindable({ spaceId: spaceIdText, workspace })
      const repoFacts = await inspectWorkspaceForBinding(workspace, devBranch, signal)
      if (accountSetup) {
        if (displayName != null && (!String(displayName).trim() || String(displayName).trim().length > 80)) throw new Error('请填写有效的仓库显示名。')
        repoFacts.account = await pinForBinding(this, workspace, spaceIdText, repoFacts, accountSetup, false, signal)
      }
      verifyBindingSnapshot(this.registry, workspace)
      // The display name is validated inside the same store commit: an invalid name
      // leaves the space unbound instead of failing after a persisted binding.
      const space = this.store.bindWorkspace({
        spaceId: spaceIdText,
        workspace,
        repoFacts,
        ...(displayName === undefined || displayName === null ? {} : { displayName: String(displayName) }),
      })
      const repository = allSpaceRepos(space).find(repo => repo.workspaceId === workspace.id) ?? null
      let initialization = null
      if (repository && typeof this.repoDescriptions?.initializeRepositoryDescriptionOnBind === 'function') {
        try {
          initialization = await this.repoDescriptions.initializeRepositoryDescriptionOnBind({ spaceId: space.id, workspaceId: workspace.id, repository: workspace.id })
        } catch (error) {
          // Binding is already durable and must remain successful even if an optional initialization integration fails unexpectedly.
          initialization = { spaceId: space.id, workspaceId: workspace.id, status: 'failed', updated: false, delivered: false, skipped: false, trigger: 'binding', reason: String(error?.message ?? error) }
        }
      }
      return { space, repository, initialization }
    } catch (error) { throw toRemoteError(error) }
  }

  /** User-facing trusted Remote endpoint: the Web settings control writes this per-space switch directly. */
  async setRepoDescriptionInitOnBind(spaceId, enabled) {
    try {
      return { space: this.store.updateSpace({ spaceId, repoDescriptionInitOnBind: enabled }) }
    } catch (error) { throw toRemoteError(error) }
  }

  /** Update display name and/or development branch without re-authenticating or changing owner/remote/workspace. */
  async updateRepository(spaceId, workspaceId, displayName, devBranch, signal) {
    try {
      const spaceIdText = String(spaceId ?? '').trim()
      const space = this.store.getSpace(spaceIdText)
      if (!space) throw new Error(`空间不存在：${spaceIdText}`)
      const current = allSpaceRepos(space).find(repo => repo.workspaceId === workspaceId)
      if (!current) throw new Error(`空间「${space.name}」未绑定工作区 ${workspaceId}。`)
      if (current.owner === null && typeof devBranch === 'string' && devBranch.trim() !== '') {
        throw new Error('协调仓库没有开发分支，不能设置开发分支。')
      }
      let branchFacts
      if (typeof devBranch === 'string' && devBranch.trim() !== '' && devBranch.trim() !== current.devBranch?.name) {
        signal?.throwIfAborted()
        branchFacts = await validateDevBranch(current.workspacePath, devBranch.trim())
      }
      verifyBindingSnapshot(this.registry, { id: workspaceId, path: current.workspacePath })
      return this.store.updateRepository({
        spaceId: spaceIdText,
        workspaceId,
        ...(displayName === undefined || displayName === null ? {} : { displayName }),
        ...(branchFacts ? { devBranch: branchFacts } : {}),
      })
    } catch (error) { throw toRemoteError(error) }
  }
  /**
   * First-run wizard state (T53a). Read-only composition over existing stores:
   * spaces, effective role models and supervision availability. Never runs Git
   * or gh, never scans directories and never starts sessions or takeovers.
   */
  async onboarding() {
    try {
      const state = this.onboardingStore?.get ? this.onboardingStore.get() : { version: 1, status: 'pending', completedAt: null, skippedAt: null }
      let models = null
      let catalog = null
      const spaces = this.store.listSpaces()
      if (this.modelSettings) {
        // Catalog absence only means role defaults cannot be displayed; stored
        // global/repository values still show. Read-only, like hive_list_models.
        const llm = typeof this.ctx?.get === 'function' ? this.ctx.get('llm') : this.ctx?.llm
        try { catalog = await readModelCatalog(llm) } catch { catalog = null }
        const globalDescribed = this.modelSettings.describe({ catalog: catalog ?? [] })
        // Per-bound-repository effective view: exact identity, active mode and
        // effective roles only (no inactive custom configuration values).
        const byRepository = spaces.flatMap(space => allSpaceRepos(space)
          .filter(repo => repo?.workspaceId)
          .map(repo => {
            const repoKey = repositoryKey(repo)
            const described = this.modelSettings.describe({ spaceId: space.id, repoKey, catalog: catalog ?? [] })
            const mode = described.repository?.mode ?? 'follow'
            return {
              spaceId: space.id,
              repoKey,
              workspaceId: repo.workspaceId,
              mode,
              roles: mode === 'independent' ? described.roles : globalDescribed.roles,
            }
          }))
          .filter((item, index, all) => all.findIndex(other => other.spaceId === item.spaceId && other.repoKey === item.repoKey) === index)
        models = { ...globalDescribed, byRepository }
      }
      return {
        state,
        models,
        serviceModels: resolveServiceModelsOf(this, catalog),
        catalog,
        supervision: supervisionInfoOf(this),
        spaces,
      }
    } catch (error) { throw toRemoteError(error) }
  }

  /** Persist and immediately apply an independent supervision or diagnosis model choice. */
  async setServiceModel(input, signal) {
    try {
      signal?.throwIfAborted()
      if (!this.modelSettings || typeof this.modelSettings.setService !== 'function') {
        const error = new Error('模型设置存储未接入，无法保存。')
        error.code = 'model-settings-unavailable'
        throw error
      }
      const { service, selection } = input ?? {}
      const llm = typeof this.ctx?.get === 'function' ? this.ctx.get('llm') : this.ctx?.llm
      let catalog = null
      try { catalog = await readModelCatalog(llm) } catch (error) { if (selection !== null) throw error }
      if (selection !== null) validateRoleSelection(catalog, selection)
      signal?.throwIfAborted()
      this.modelSettings.setService({ service, selection })
      const serviceModels = resolveServiceModelsOf(this, catalog)
      const effective = serviceModels[service]
      if (service === 'supervision' && typeof this.supervision?.setSelection === 'function') {
        this.supervision.setSelection(effective.selection ?? { provider: '', model: '' })
      }
      return {
        ok: true,
        service,
        effective,
        serviceModels,
        supervision: supervisionInfoOf(this),
        catalog,
      }
    } catch (error) { throw toRemoteError(error) }
  }

  /**
   * Read-only capability degradation diagnostics for Settings (T53b). Inspects live
   * GitHub read-only auth per bound repo, workspace registration/path presence,
   * execution model catalog membership, external skills service and a bounded
   * supervision model probe. Never mutates stores or blocks unrelated actions.
   */
  async capabilities() {
    try {
      const spaces = this.store.listSpaces()
      const registeredWorkspaces = this.registry.list()
      const llm = typeof this.ctx?.get === 'function' ? this.ctx.get('llm') : this.ctx?.llm
      const skillsService = typeof this.ctx?.get === 'function' ? this.ctx.get('skills') : this.ctx?.skills
      let skillCount = null
      if (skillsService && typeof skillsService.list === 'function') {
        try { const skills = await skillsService.list({ signal: AbortSignal.timeout(5000) }); skillCount = Array.isArray(skills) ? skills.length : null } catch { skillCount = null }
      }
      let catalog = null
      try { catalog = await readModelCatalog(llm) } catch { catalog = null }
      const boundRepos = spaces.flatMap(space => allSpaceRepos(space).map(repo => ({ space, repo })))
      const githubEntries = await Promise.all(boundRepos.map(async ({ space, repo }) => {
        const base = { spaceId: space.id, spaceName: space.name, repoKey: repositoryKey(repo), workspaceId: repo.workspaceId }
        if (!fs.existsSync(repo.workspacePath)) return { ...base, status: 'unknown', detail: `工作区目录不存在（${repo.workspacePath}），未执行只读认证检查` }
        try {
          const facts = await inspectRepository(repo.workspacePath)
          const account = facts.account ?? {}
          return { ...base, status: account.status === 'verified' ? 'ok' : 'unavailable', login: account.login ?? null, detail: account.reason ?? `账号状态：${account.status ?? '未知'}` }
        } catch (error) {
          return { ...base, status: 'unavailable', login: null, detail: String(error?.message ?? error) }
        }
      }))
      const workspaceEntries = boundRepos.map(({ space, repo }) => {
        const ws = registeredWorkspaces.find(item => item.id === repo.workspaceId)
        const pathExists = fs.existsSync(repo.workspacePath)
        const gitMarker = pathExists && fs.existsSync(path.join(repo.workspacePath, '.git'))
        const ok = Boolean(ws) && pathExists && gitMarker
        const problems = [!ws ? '未在原生工作区注册表找到该 workspaceId' : null, !pathExists ? '绑定目录不存在' : (!gitMarker ? '目录缺少 .git 标记' : null)].filter(Boolean)
        return {
          spaceId: space.id, spaceName: space.name, repoKey: repositoryKey(repo), workspaceId: repo.workspaceId,
          status: ok ? 'ok' : 'unavailable', registered: Boolean(ws), pathExists,
          detail: ok ? `工作区已登记且目录可用（${repo.workspacePath}）` : problems.join('；'),
        }
      })
      const modelEntries = boundRepos.map(({ space, repo }) => {
        const resolved = this.modelSettings?.resolveRole
          ? this.modelSettings.resolveRole({ role: 'execution', spaceId: space.id, repoKey: repositoryKey(repo), catalog: catalog ?? [] })
          : { selection: null, source: 'unavailable' }
        const sel = resolved.selection
        const base = { spaceId: space.id, spaceName: space.name, repoKey: repositoryKey(repo) }
        if (catalog === null) return { ...base, status: 'unknown', selection: sel, detail: '无法读取宿主模型目录，未核对执行模型。' }
        if (catalog.length === 0) return { ...base, status: 'unavailable', selection: sel, detail: '宿主模型目录为空。' }
        if (!sel) return { ...base, status: 'unknown', selection: null, detail: '执行角色跟随宿主默认模型，未核对该默认模型。' }
        const found = catalog.some(item => item.provider === sel.provider && item.id === sel.model)
        return {
          ...base, status: found ? 'ok' : 'unavailable', selection: sel,
          detail: found ? `${sel.provider}/${sel.model} 在宿主可用模型目录中（来源 ${resolved.source}）` : `模型 ${sel.provider}/${sel.model} 不在当前宿主可用目录中（来源 ${resolved.source}）`,
        }
      })
      let supervision
      const effectiveSupervision = resolveServiceSelection({
        modelSettings: this.modelSettings,
        service: 'supervision',
        hostConfig: this.supervisionConfig,
        catalog,
      }).selection
      if (this.supervisionConfig?.enabled === false) {
        supervision = { state: 'disabled', detail: '监督开关已显式关闭（enabled=false）' }
      } else if (effectiveSupervision?.provider && effectiveSupervision?.model) {
        const { provider, model } = effectiveSupervision
        const timeoutMs = this.supervisionConfig?.timeoutMs
        const probe = await checkSupervisionModel(llm, { ...effectiveSupervision, timeoutMs })
        supervision = probe.ok
          ? { state: 'ok', detail: `监督模型 ${provider}/${model} 实时流式探测成功（返回示例：${probe.sample}）` }
          : { state: 'unavailable', detail: `监督模型 ${provider}/${model} 探测失败：${probe.error}` }
      } else {
        supervision = { state: 'unavailable', detail: '未配置监督模型 provider/model；请在「设置 → 巡检模型」中选择并保存。' }
      }
      return buildCapabilityDiagnostics({
        checkedAt: new Date().toISOString(),
        externalSkills: { available: Boolean(skillsService), skillCount },
        githubAuth: githubEntries,
        executionModel: modelEntries,
        workspace: workspaceEntries,
        supervision,
      })
    } catch (error) { throw toRemoteError(error) }
  }

  /** Mark the first-run wizard completed; the board becomes the default landing tab. */
  completeOnboarding() {
    try {
      if (!this.onboardingStore?.complete) throw new Error('dsh-ghost-hive: onboarding store unavailable')
      return { state: this.onboardingStore.complete() }
    } catch (error) { throw toRemoteError(error) }
  }

  /** Skip the wizard; the board opens immediately and the wizard stays resumable. */
  skipOnboarding() {
    try {
      if (!this.onboardingStore?.skip) throw new Error('dsh-ghost-hive: onboarding store unavailable')
      return { state: this.onboardingStore.skip() }
    } catch (error) { throw toRemoteError(error) }
  }
  /**
   * Read-only action-authorization view (#106): latest revision, user policy and
   * the complete override chain for one exact target. Never edits policy.
   */
  actionAuthorization(query) {
    return buildActionAuthorizationView(this.startAuthorizationStore, query ?? {})
  }

  /**
   * Capacity controls (T44b / #58), driven from the kanban settings page. The
   * persistent default survives restarts; the temporary override and the pause
   * flag are per-run controls. Pause only stops NEW dispatch/backfill — held
   * seats keep running — and resume backfills strictly below the cap.
   */
  capacity() {
    try {
      if (!this.capacityService || typeof this.capacityService.settings !== 'function') throw new Error('容量控制入口未接入。')
      return { settings: this.capacityService.settings() }
    } catch (error) { throw toRemoteError(error) }
  }

  async setCapacityDefault(value, signal) {
    try {
      signal?.throwIfAborted()
      if (!this.capacityService || typeof this.capacityService.setDefaultCapacity !== 'function') throw new Error('容量控制入口未接入。')
      const settings = await this.capacityService.setDefaultCapacity(value)
      notifyBoard(this, 'capacity')
      return { settings }
    } catch (error) { throw toRemoteError(error) }
  }

  async setCapacityOverride(value, signal) {
    try {
      signal?.throwIfAborted()
      if (!this.capacityService || typeof this.capacityService.setOverrideCapacity !== 'function') throw new Error('容量控制入口未接入。')
      const settings = await this.capacityService.setOverrideCapacity(value ?? null)
      notifyBoard(this, 'capacity')
      return { settings }
    } catch (error) { throw toRemoteError(error) }
  }

  async setReviewCapacityDefault(value, signal) {
    try {
      if (!this.capacityService) throw new Error('容量服务未接入。')
      const settings = await this.capacityService.setDefaultReviewCapacity(value ?? null)
      notifyBoard(this, 'capacity')
      return { settings }
    } catch (error) { throw toRemoteError(error) }
  }
  async setReviewCapacityOverride(value, signal) {
    try {
      if (!this.capacityService) throw new Error('容量服务未接入。')
      const settings = await this.capacityService.setReviewOverrideCapacity(value ?? null)
      notifyBoard(this, 'capacity')
      return { settings }
    } catch (error) { throw toRemoteError(error) }
  }
  async schedulingStatus(signal) {
    try {
      signal?.throwIfAborted()
      return this.scheduling.status()
    } catch (error) { throw toRemoteError(error) }
  }
  async changeScheduling(action, expected, confirmed, signal) {
    try {
      signal?.throwIfAborted()
      const result = await this.scheduling.change(action, expected, confirmed)
      notifyBoard(this, 'scheduling', true)
      return result
    } catch (error) { throw toRemoteError(error) }
  }
  async setCapacityPaused(paused, signal) {
    try {
      signal?.throwIfAborted()
      if (!this.capacityService || typeof this.capacityService.pause !== 'function') throw new Error('容量控制入口未接入。')
      const settings = paused === true ? this.capacityService.pause() : await this.capacityService.resume()
      this.supervision?.noteChange?.()
      notifyBoard(this, 'capacity', true)
      return { settings }
    } catch (error) { throw toRemoteError(error) }
  }

  boardEventsStream(signal) {
    if (!this.boardEvents || typeof this.boardEvents.stream !== 'function') {
      return (async function* () { return })()
    }
    return this.boardEvents.stream(signal)
  }
}

const REMOTE_EXPORTS = ['inspectionHistory', 'inspectionSession', 'inspectionTargets', 'inspectionSetTargetPaused', 'inspectionCheckNow', 'snapshot', 'inspectWorkspace', 'repositoryAccount', 'branches', 'createSpace', 'updateSpace', 'managerChat', 'newManagerChat', 'mainIssueChat', 'newMainIssueChat', 'managerHandoverStatus', 'managerHandover', 'managerConfigure', 'managerBrief', 'managerOldSession', 'managerResultArrive', 'managerResults', 'managerResultDeliver', 'managerRecover', 'managerRecoverSession', 'managerRecoveryStatus', 'ownerHandoverStatus', 'ownerHandover', 'ownerConfigure', 'ownerBrief', 'ownerOldSession', 'ownerConsultations', 'ownerRecover', 'ownerRecoverSession', 'ownerRecoveryStatus', 'deleteSpace', 'enableMultiRepo', 'bindWorkspace', 'setRepoDescriptionInitOnBind', 'updateRepository', 'board', 'capacity', 'setCapacityDefault', 'setCapacityOverride', 'setReviewCapacityDefault', 'setReviewCapacityOverride', 'setCapacityPaused', 'schedulingStatus', 'changeScheduling', 'stopIssue', 'continueIssue', 'taskDetail', 'adjustTaskPriority', 'inbox', 'suggestions', 'inboxPriority', 'inboxAnswerPending', 'reminderRules', 'saveReminderRule', 'setReminderRuleEnabled', 'deleteReminderRule', 'eventNotificationRules', 'saveEventNotificationRule', 'setEventNotificationRuleEnabled', 'deleteEventNotificationRule', 'handoff', 'inboxRetryPreparation', 'inboxDecide', 'inboxMarkRead', 'onboarding', 'setServiceModel', 'completeOnboarding', 'skipOnboarding', 'capabilities', 'markInboxRead', 'actionAuthorization', 'ownerTasks', 'submitOwnerTask', 'ownerTaskAction', 'cancelIssues']
for (const method of REMOTE_EXPORTS) {
  Remote({ name: method })(HiveRemoteService.prototype[method], {
    name: method,
    private: false,
    static: false,
    addInitializer(initializer) { initializer.call(Object.create(HiveRemoteService.prototype)) },
  })
}
Remote({ name: 'boardEvents', mode: 'stream' })(HiveRemoteService.prototype.boardEventsStream, {
  name: 'boardEventsStream',
  private: false,
  static: false,
  addInitializer(initializer) { initializer.call(Object.create(HiveRemoteService.prototype)) },
})

export function registerHiveRemote(ctx, { store, workspaceRegistry, intakeStore = null, executionStore = null, worktreeStore = null, capacityService = null, onboardingStore = null, modelSettings = null, supervisionConfig = null, diagnosisConfig = null, reminders = null, eventNotifications = null, supervisionEntries = null, supervision = null, diagnosis = null, inboxReads = null, decisions = null, answerContinuation = null, lifecycleGate = null, candidateStore = null, mainSettleStore = null, executionPrStore = null, reviewStore = null, adjudicationStore = null, mergeStore = null, repoDescriptions = null, discovery = null, startAuthorizationStore = null, managerHandover = null, ownerHandover = null, managerHandoverStore = null, ownerHandoverStore = null, lifecycle = null, canActSpace = null, queueAuthority = null, workRecordStore = null, participationStore = null, exclusiveResourceStore = null, exchange = null, coalesce = null, suggestions = null, ownerAsync = null, scheduling = null, boardEvents = null }) {
  return new HiveRemoteService(ctx, { store, workspaceRegistry, intakeStore, executionStore, worktreeStore, capacityService, onboardingStore, modelSettings, supervisionConfig, diagnosisConfig, reminders, eventNotifications, supervisionEntries, supervision, diagnosis, inboxReads, decisions, answerContinuation, lifecycleGate, candidateStore, mainSettleStore, executionPrStore, reviewStore, adjudicationStore, mergeStore, repoDescriptions, discovery, startAuthorizationStore, managerHandover, ownerHandover, managerHandoverStore, ownerHandoverStore, lifecycle, canActSpace, queueAuthority, workRecordStore, participationStore, exclusiveResourceStore, exchange, coalesce, suggestions, ownerAsync, scheduling, boardEvents })
}
