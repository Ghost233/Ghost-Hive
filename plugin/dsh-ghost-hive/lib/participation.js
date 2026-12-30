import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { parseWorkReference } from './github-issue.js'
import { allSpaceRepos } from './multi-repo.js'
import { workspaceDirectory, matchesBinding } from './workspace.js'
import { findRequestEvidence } from './routing/index.js'
import {
  withIssueLock,
  normalizePolicy,
  matchProhibition,
  sanitizeRecordText,
  hasUncertainWrite,
  newPlanRecord,
  buildPlanWriteHooks,
  deferPlanOffline,
  finalizePlanVerified,
  finalizePlanConflict,
  finalizePlanAmbiguous,
} from './work-record/index.js'
import { readWorktreeFacts } from './offline.js'
import { hasParticipantResourceHold } from './exclusive-resources.js'
import { readGitHubForRecord, readIssueWithViewer, WorkRecordGitHubError } from './work-record/github.js'
import {
  readIssuePlan,
  syncIssuePlan,
  prepareIssuePlan,
  computeParentStatus,
  planSyncWorkKey,
  hasReliablePlanBaseline,
  PLAN_STATES,
} from './work-record/plan.js'

export class ParticipationError extends Error {
  constructor(code, message, details = undefined) {
    super(message)
    this.name = 'ParticipationError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}

const ASSIGNMENT_KINDS = new Set(['participant', 'temporary_helper'])
const CONTEXT_MODES = new Set(['isolated', 'continuous_cross_app'])
const ASSIGNMENT_ID_RE = /^pa-[0-9a-f]{16}$/
const PARTICIPATION_MARKER = '[ghost-hive-participation]'
const STATE_ALIASES = new Map([
  ...Object.entries(PLAN_STATES).flatMap(([key, label]) => [[key, key], [label, key]]),
  ['in-progress', 'in_progress'], ['done', 'completed'], ['canceled', 'cancelled'],
])
const MAX_MERGE_ATTEMPTS = 3
const MANAGE_ACTIONS = new Set(['wait', 'resume', 'release'])
const SESSION_LOST_CODES = new Set([
  'PARTICIPANT_SESSION_INVALID',
  'PARTICIPANT_SESSION_UNAVAILABLE',
  'PARTICIPANT_SPACE_MISMATCH',
  'PARTICIPANT_WORKSPACE_MISMATCH',
])

/** True only when a formal participant holds an active execution/retest state (excludes waiting/reported/failed/cancelled). */
export function isParticipantSessionActive(assignment) {
  return Boolean(
    assignment
    && assignment.kind === 'participant'
    && ['dispatching', 'assigned', 'dispatch-unknown'].includes(assignment.status),
  )
}

function effects() {
  return { grantsPermission: false, transfersPrimaryExecutor: false, redispatches: false }
}

function canonicalPath(value) {
  try { return fs.realpathSync(value) } catch { return path.resolve(String(value)) }
}

function digestJson(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function sanitizeShort(value, maxLen = 120) {
  const res = sanitizeRecordText(String(value ?? '').replace(/\s*·\s*/g, ' / ').trim())
  return res.text.slice(0, maxLen).trim()
}

function normalizeStepState(raw) {
  const key = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  const status = STATE_ALIASES.get(key) ?? STATE_ALIASES.get(typeof raw === 'string' ? raw.trim() : '') ?? null
  if (!status) throw new ParticipationError('INVALID_STEP_STATUS', '无效的步骤状态：' + String(raw ?? ''))
  return status
}

function normalizeApps(raw) {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new ParticipationError('INVALID_APPS', 'apps 必须是字符串数组。')
  const seen = new Set()
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) throw new ParticipationError('INVALID_APPS', 'apps 元素必须是非空字符串。')
    seen.add(item.trim().toLowerCase().slice(0, 64))
  }
  return [...seen].sort()
}

function sameList(a, b) {
  return a.length === b.length && a.every((value, idx) => value === b[idx])
}

function normalizeStepIds(raw) {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ParticipationError('INVALID_STEP_IDS', 'stepIds 必须是非空数组。')
  }
  const seen = new Set()
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) throw new ParticipationError('INVALID_STEP_IDS', 'stepIds 元素必须是非空步骤编号。')
    seen.add(item.trim())
  }
  return [...seen]
}

function formatOwnerLabel(label, kind) {
  const base = sanitizeShort(label, 48)
  return kind === 'temporary_helper' ? `${base}（临时协助·主责汇总）` : `${base}（参与）`
}

function isSubagentHeader(header) {
  return Boolean(header && (header.origin === 'subagent' || header.parentSession))
}

function requireSession(agent) {
  const header = agent?.session?.header ?? {}
  if (!agent?.session?.id || isSubagentHeader(header)) {
    throw new ParticipationError('PARTICIPATION_SESSION_REQUIRED', '参与会话分配与回报只能由正式主会话或正式参与会话执行，子代理或侧会话不能代写。')
  }
  return String(agent.session.id).trim()
}

function managedContext(options, ref) {
  const spaces = typeof options.listSpaces === 'function' ? options.listSpaces() : []
  const intake = options.intakeStore?.getTakeover?.(ref)
  const space = Array.isArray(spaces) ? spaces.find(item => item?.id === intake?.spaceId) : null
  if (!intake || !space) {
    throw new ParticipationError('ISSUE_NOT_MANAGED', `工单 ${ref.owner}/${ref.repo}#${ref.number} 尚未由任何 Hive 空间接管。`)
  }
  const repo = allSpaceRepos(space).find(item => item?.remote
    && item.remote.host?.toLowerCase() === ref.host.toLowerCase()
    && item.remote.owner?.toLowerCase() === ref.owner.toLowerCase()
    && item.remote.repo?.toLowerCase() === ref.repo.toLowerCase()) ?? null
  if (!repo) {
    throw new ParticipationError('PARTICIPATION_ROUTE_MISMATCH', '空间绑定中没有与目标工单匹配的 GitHub 仓库。')
  }
  const account = repo.account
  if (!account || account.status !== 'verified' || typeof account.login !== 'string' || !account.login.trim()
    || (account.host && account.host.toLowerCase() !== ref.host.toLowerCase())) {
    throw new ParticipationError('PARTICIPATION_ACCOUNT_MISMATCH', '仓库绑定账号未核实或与当前 GitHub 主机不符，拒绝操作。')
  }
  const execution = options.executionStore?.getByIssue?.(ref.repoKey, ref.number) ?? null
  return { intake, space, repo, account, execution }
}

function isCurrentExecutor(execution, intake, sessionId) {
  if (!execution || execution.sessionId !== sessionId || execution.spaceId !== intake.spaceId) return false
  return execution.repoKey === intake.repoKey && execution.number === intake.number && execution.issueKey === `${intake.repoKey}#${intake.number}`
}

function resolveLeadAuth(options, ref, context, sessionId) {
  const { intake, space, repo, account, execution } = context
  const headerCwd = options.agent?.session?.header?.cwd
  if (isCurrentExecutor(execution, intake, sessionId)) {
    let cwd = headerCwd
    if (options.workingDirectory?.get) cwd = options.workingDirectory.get(options.agent.session)
    if (typeof execution.worktreePath !== 'string' || !execution.worktreePath || typeof cwd !== 'string' || !cwd.trim() || canonicalPath(cwd) !== canonicalPath(execution.worktreePath)) {
      throw new ParticipationError('PARTICIPATION_ROUTE_MISMATCH', '主执行会话工作目录与登记的执行工作树不一致，拒绝操作。')
    }
    return { role: 'execution', repoPath: execution.worktreePath, expectedLogin: account.login }
  }
  if (repo.owner?.sessionId === sessionId) {
    const workspace = options.workspaceRegistry?.get?.(repo.workspaceId)
    const directory = workspaceDirectory(options.workspaceRegistry, workspace)
    if (!directory || !repo.workspacePath || canonicalPath(directory) !== canonicalPath(repo.workspacePath)) {
      throw new ParticipationError('PARTICIPATION_ROUTE_MISMATCH', '负责人会话来源无法对应目标仓库绑定的真实工作区。')
    }
    if (!Array.isArray(workspace.sessionIds) || !workspace.sessionIds.includes(sessionId)) {
      throw new ParticipationError('PARTICIPATION_ROUTE_MISMATCH', '负责人会话不属于目标仓库绑定工作区的原生会话。')
    }
    if (typeof headerCwd !== 'string' || canonicalPath(headerCwd) !== canonicalPath(repo.workspacePath)) {
      throw new ParticipationError('PARTICIPATION_ROUTE_MISMATCH', '负责人会话工作目录与目标仓库绑定工作区不一致。')
    }
    return { role: 'owner', repoPath: repo.workspacePath, expectedLogin: account.login }
  }
  const managerSessionId = space.managerSessionId || intake.mainSessionId || null
  if (managerSessionId === sessionId) {
    const primary = space.multiRepoMode ? space.coordinationRepo : space.repo
    const workspace = options.workspaceRegistry?.get?.(primary?.workspaceId)
    const directory = workspaceDirectory(options.workspaceRegistry, workspace)
    if (!primary || !directory || !primary.workspacePath || canonicalPath(directory) !== canonicalPath(primary.workspacePath)) {
      throw new ParticipationError('PARTICIPATION_ROUTE_MISMATCH', '主管会话来源无法对应空间主仓（或协调仓）的真实工作区。')
    }
    if (!Array.isArray(workspace.sessionIds) || !workspace.sessionIds.includes(sessionId)) {
      throw new ParticipationError('PARTICIPATION_ROUTE_MISMATCH', '主管会话不属于空间主仓（或协调仓）工作区的原生会话。')
    }
    if (typeof headerCwd !== 'string' || canonicalPath(headerCwd) !== canonicalPath(primary.workspacePath)) {
      throw new ParticipationError('PARTICIPATION_ROUTE_MISMATCH', '主管会话工作目录与空间主仓（或协调仓）工作区不一致。')
    }
    return { role: 'manager', repoPath: repo.workspacePath, expectedLogin: account.login }
  }
  return null
}

function requireLead(options, ref, context, sessionId) {
  const lead = resolveLeadAuth(options, ref, context, sessionId)
  if (!lead) {
    throw new ParticipationError('PARTICIPATION_ROLE_DENIED', `会话 ${sessionId} 不是工单 ${ref.owner}/${ref.repo}#${ref.number} 的主执行者、负责人或主管，无权执行该操作。`)
  }
  return lead
}

function hasConflictingRole(options, context, sessionId) {
  if (context.execution?.sessionId && sessionId === context.execution.sessionId) return 'PARTICIPANT_IS_PRIMARY_EXECUTOR'
  if (options.reviewStore?.hasSession?.(sessionId)) return 'PARTICIPANT_ROLE_CONFLICT'
  if (options.adjudicateStore?.hasSession?.(sessionId)) return 'PARTICIPANT_ROLE_CONFLICT'
  const managerId = context.space.managerSessionId || context.intake.mainSessionId || null
  if (managerId && sessionId === managerId) return 'PARTICIPANT_ROLE_CONFLICT'
  if (context.repo.owner?.sessionId && sessionId === context.repo.owner.sessionId) return 'PARTICIPANT_ROLE_CONFLICT'
  return null
}

/** Verify a formal participant session is live, non-subagent, in the same space, and role-conflict free. */
function verifyParticipantSession(options, context, sessionId) {
  const conflictCode = hasConflictingRole(options, context, sessionId)
  if (conflictCode === 'PARTICIPANT_IS_PRIMARY_EXECUTOR') {
    throw new ParticipationError('PARTICIPANT_IS_PRIMARY_EXECUTOR', '同一工单仅一名主执行者，不能将主执行会话登记为参与者。')
  }
  if (conflictCode) {
    throw new ParticipationError('PARTICIPANT_ROLE_CONFLICT', `会话 ${sessionId} 已承担审查、仲裁、主管或负责人角色，不能作为本单正式参与者。`)
  }
  if (typeof options.sessions?.get !== 'function') {
    throw new ParticipationError('PARTICIPATION_SESSION_UNAVAILABLE', '宿主缺少原生会话查询服务，无法核验参与者会话。')
  }
  const live = options.sessions.get(sessionId)
  if (!live || typeof live !== 'object') {
    throw new ParticipationError('PARTICIPANT_SESSION_INVALID', `参与者会话 ${sessionId} 不存在或已失效，拒绝交办。`)
  }
  if (live.archived === true || live.closed === true) {
    throw new ParticipationError('PARTICIPANT_SESSION_UNAVAILABLE', `参与者会话 ${sessionId} 已归档或关闭，拒绝交办。`)
  }
  if (isSubagentHeader(live.header)) {
    throw new ParticipationError('PARTICIPATION_SESSION_REQUIRED', `会话 ${sessionId} 是子代理或侧会话，不能登记为正式参与者。`)
  }
  if (typeof options.workspaceRegistry?.list !== 'function') {
    throw new ParticipationError('PARTICIPATION_WORKSPACE_UNAVAILABLE', '宿主缺少原生工作区清单服务，无法核验参与者所属空间。')
  }
  const memberWorkspaces = options.workspaceRegistry.list().filter(item => Array.isArray(item?.sessionIds) && item.sessionIds.includes(sessionId))
  if (memberWorkspaces.length === 0) {
    throw new ParticipationError('PARTICIPANT_WORKSPACE_MISMATCH', `参与者会话 ${sessionId} 未登记在任何原生工作区，拒绝交办。`)
  }
  const spaceWorkspace = memberWorkspaces.find(ws =>
    allSpaceRepos(context.space).some(repo => repo.workspaceId === ws.id && matchesBinding(options.workspaceRegistry, ws, repo)))
  if (!spaceWorkspace) {
    throw new ParticipationError('PARTICIPANT_SPACE_MISMATCH', `参与者会话 ${sessionId} 不属于当前工单所在空间的有效绑定工作区，拒绝交办。`)
  }
  return { live, workspaceId: spaceWorkspace.id }
}

function nativeInboxHasRequest(liveSession, requestId) {
  const events = typeof liveSession?.snapshotEvents === 'function' ? liveSession.snapshotEvents() : []
  if (!Array.isArray(events)) return false
  return events.some(event =>
    (event?.type === 'user/message' && event.data?.source?.rpcId === requestId)
    || (event?.type === 'agent/inbox/spliced' && Array.isArray(event.data?.inserted) && event.data.inserted.some(message => message?.source?.rpcId === requestId)))
}

async function probeDeliveryReceipt(options, sessionId, requestId) {
  const liveSession = options.sessions?.get?.(sessionId) ?? null
  const evidence = await findRequestEvidence({
    liveSession,
    sessionController: options.sessionController ?? null,
    sessionId,
    requestId,
  })
  if (evidence?.found || nativeInboxHasRequest(liveSession, requestId)) {
    return { found: true, source: evidence?.source ?? 'inbox', userSeq: evidence?.userSeq ?? null }
  }
  return { found: false, source: null, userSeq: null }
}

async function deliverAssignment(options, { assignment, ref, context, leadSessionId, leadRole, planCommentUrl, nowIso, requestId: explicitRequestId = null, action = null, retestContext = null }) {
  const requestId = explicitRequestId || assignment.delivery?.requestId || ('hive-part-' + assignment.assignmentId)
  const payload = {
    kind: 'hive-participation-assignment',
    version: 1,
    spaceId: context.space.id,
    issueKey: ref.key,
    reference: `${ref.owner}/${ref.repo}#${ref.number}`,
    assignmentId: assignment.assignmentId,
    requestId,
    label: assignment.label,
    stepIds: assignment.stepIds,
    apps: assignment.apps,
    contextMode: assignment.contextMode,
    continuityReason: assignment.continuityReason,
    primaryExecutorSessionId: context.execution?.sessionId ?? null,
    assignedBySessionId: leadSessionId,
    assignedByRole: leadRole,
    planCommentUrl: planCommentUrl ?? null,
    reportTool: 'hive_report_participant_result',
    ...(action ? { action } : {}),
    ...(retestContext && typeof retestContext === 'object' ? retestContext : {}),
  }
  const text = `${PARTICIPATION_MARKER} ${JSON.stringify(payload)}`
  try {
    const res = await options.sessionController.prompt(
      { requestId, sessionId: assignment.sessionId, mode: 'queue', content: [{ type: 'text', text }] },
      new AbortController().signal,
    )
    if (res?.accepted === true) {
      return {
        status: 'assigned',
        delivery: {
          requestId, status: 'delivered', deliveredAt: nowIso,
          confirmedBy: 'prompt-accepted', userSeq: res.userSeq ?? null, error: null,
        },
      }
    }
    if (res?.accepted === false) {
      return {
        status: 'dispatch-failed',
        delivery: {
          requestId, status: 'delivery-rejected', deliveredAt: null,
          confirmedBy: null, userSeq: null, error: 'native sessionController.prompt returned accepted: false',
        },
      }
    }
    const probed = await probeDeliveryReceipt(options, assignment.sessionId, requestId)
    if (probed.found) {
      return {
        status: 'assigned',
        delivery: {
          requestId, status: 'delivered', deliveredAt: nowIso,
          confirmedBy: probed.source, userSeq: probed.userSeq, error: null,
        },
      }
    }
    return {
      status: 'dispatch-unknown',
      delivery: {
        requestId, status: 'delivery-unknown', deliveredAt: null,
        confirmedBy: null, userSeq: null, error: 'native sessionController.prompt returned no acceptance receipt',
      },
    }
  } catch (error) {
    const probed = await probeDeliveryReceipt(options, assignment.sessionId, requestId)
    if (probed.found) {
      return {
        status: 'assigned',
        delivery: {
          requestId, status: 'delivered', deliveredAt: nowIso,
          confirmedBy: probed.source, userSeq: probed.userSeq, error: null,
        },
      }
    }
    return {
      status: 'dispatch-unknown',
      delivery: {
        requestId, status: 'delivery-unknown', deliveredAt: null,
        confirmedBy: null, userSeq: null, error: String(error?.message ?? error).slice(0, 300),
      },
    }
  }
}

function mapGitHubError(error) {
  if (error instanceof WorkRecordGitHubError && ['ACCOUNT_ROUTE_MISMATCH', 'REPO_IDENTITY_MISMATCH', 'AUTH_ROUTE_UNSUPPORTED'].includes(error.code)) {
    throw new ParticipationError(error.code, 'GitHub 实际登录身份或仓库路由与绑定不一致，拒绝操作。')
  }
  throw error
}

function validateStoreDocument(doc) {
  if (!doc || typeof doc !== 'object' || doc.version !== 1 || !doc.issues || typeof doc.issues !== 'object' || Array.isArray(doc.issues)) {
    throw new ParticipationError('INVALID_PARTICIPATION_STORE', '参与会话台账根结构无效。')
  }
  for (const [key, entry] of Object.entries(doc.issues)) {
    if (!entry || typeof entry !== 'object' || entry.issueKey !== key || !Array.isArray(entry.assignments)) {
      throw new ParticipationError('INVALID_PARTICIPATION_STORE', `参与会话台账条目无效：${key}`)
    }
    const ids = new Set()
    for (const a of entry.assignments) {
      if (!a || typeof a !== 'object' || !ASSIGNMENT_ID_RE.test(a.assignmentId ?? '')) {
        throw new ParticipationError('INVALID_PARTICIPATION_STORE', `参与分配编号无效：${key}`)
      }
      if (!ASSIGNMENT_KINDS.has(a.kind) || !CONTEXT_MODES.has(a.contextMode) || !Array.isArray(a.stepIds)) {
        throw new ParticipationError('INVALID_PARTICIPATION_STORE', `参与分配字段无效：${a.assignmentId}`)
      }
      if (ids.has(a.assignmentId)) throw new ParticipationError('INVALID_PARTICIPATION_STORE', `参与分配编号重复：${a.assignmentId}`)
      ids.add(a.assignmentId)
    }
  }
  return doc
}

/** Durable local ledger for formal participants and temporary helpers under each issue. */
export function openParticipationStore(filePath, { beforeWrite = null } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  function persist(next) {
    if (typeof beforeWrite === 'function') beforeWrite()
    const temp = filePath + '.' + process.pid + '.tmp'
    fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, filePath)
  }
  let document
  if (fs.existsSync(filePath)) {
    try { document = validateStoreDocument(JSON.parse(fs.readFileSync(filePath, 'utf8'))) }
    catch (error) {
      if (error instanceof ParticipationError) throw error
      throw new ParticipationError('INVALID_PARTICIPATION_STORE', '参与会话台账无法解析。')
    }
  } else {
    document = { version: 1, issues: {} }
    persist(document)
  }
  function commit(next) {
    validateStoreDocument(next)
    persist(next)
    document = next
  }
  return {
    getIssue(issueKey) {
      const entry = document.issues[issueKey]
      return entry ? structuredClone(entry) : null
    },
    listIssues() {
      return Object.values(document.issues).map(entry => structuredClone(entry))
    },
    hasSession(sessionId, { includeDispatching = false } = {}) {
      if (!sessionId) return false
      const statuses = ['assigned', 'waiting', 'reported', 'dispatch-unknown']
      if (includeDispatching) statuses.push('dispatching')
      return Object.values(document.issues).some(entry =>
        entry.assignments.some(a => a.kind === 'participant' && a.sessionId === sessionId && statuses.includes(a.status)))
    },
    saveIssue(entry) {
      const next = structuredClone(document)
      next.issues[entry.issueKey] = structuredClone(entry)
      commit(next)
      return structuredClone(next.issues[entry.issueKey])
    },
  }
}

function indexPlanTree(steps) {
  const byId = new Map()
  function walk(nodes, parentId, depth) {
    for (const node of Array.isArray(nodes) ? nodes : []) {
      byId.set(node.id, { node, parentId, depth })
      walk(node.children, node.id, depth + 1)
    }
  }
  walk(steps, null, 0)
  return byId
}

function isAncestor(byId, maybeAncestor, id) {
  let cur = byId.get(id)?.parentId ?? null
  while (cur) {
    if (cur === maybeAncestor) return true
    cur = byId.get(cur)?.parentId ?? null
  }
  return false
}

function hasScopeOverlap(byId, idA, idB) {
  return idA === idB || isAncestor(byId, idA, idB) || isAncestor(byId, idB, idA)
}

function cloneStepForSync(node) {
  const out = { id: node.id, title: node.title, status: node.status }
  if (Array.isArray(node.dependsOn) && node.dependsOn.length) out.dependsOn = [...node.dependsOn]
  if (node.owner) out.owner = node.owner
  if (node.blocker) out.blocker = node.blocker
  if (node.reason) out.reason = node.reason
  if (node.link) out.link = node.link
  if (node.requirement) out.requirement = node.requirement
  if (node.stage) out.stage = node.stage
  if (node.blockerKind) out.blockerKind = node.blockerKind
  if (node.responsibility) out.responsibility = node.responsibility
  if (Array.isArray(node.children) && node.children.length) out.children = node.children.map(cloneStepForSync)
  return out
}

function clonePlanForSync(plan) {
  const out = { steps: (plan.steps ?? []).map(cloneStepForSync) }
  if (plan.goal) out.goal = plan.goal
  if (Array.isArray(plan.explicitOrder) && plan.explicitOrder.length) out.explicitOrder = [...plan.explicitOrder]
  if (plan.note) out.note = plan.note
  return out
}

function rollupAncestors(steps) {
  for (const node of steps) {
    if (Array.isArray(node.children) && node.children.length > 0) {
      rollupAncestors(node.children)
      node.status = computeParentStatus(node.children)
    }
  }
}

function applyOwnerUpdates(steps, ownerByStepId) {
  for (const node of steps) {
    if (ownerByStepId.has(node.id)) node.owner = ownerByStepId.get(node.id)
    if (Array.isArray(node.children) && node.children.length) applyOwnerUpdates(node.children, ownerByStepId)
  }
}

function applyStepResultUpdates(steps, updateById) {
  for (const node of steps) {
    const update = updateById.get(node.id)
    if (update) {
      node.status = update.status
      if (update.blocker !== undefined) {
        if (update.blocker) node.blocker = update.blocker
        else delete node.blocker
      } else if (update.status !== 'blocked') {
        delete node.blocker
      }
      if (update.reason !== undefined) {
        if (update.reason) node.reason = update.reason
        else delete node.reason
      } else if (update.status !== 'cancelled') {
        delete node.reason
      }
      if (update.link !== undefined) {
        if (update.link) node.link = update.link
        else delete node.link
      } else if (update.status !== 'split') {
        delete node.link
      }
    }
    if (Array.isArray(node.children) && node.children.length) applyStepResultUpdates(node.children, updateById)
  }
}

function primaryExecutorSummary(saved, liveExecution) {
  const liveId = liveExecution?.sessionId ?? null
  const savedId = saved?.primaryExecutorSessionId ?? null
  return {
    sessionId: liveId,
    transferred: false,
    changedSinceAssignment: Boolean(savedId && liveId && savedId !== liveId),
  }
}

function normalizeParticipantEntry(raw, { leadSessionId, leadRole, primaryExecutorSessionId, nowIso, options, context }) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ParticipationError('INVALID_ASSIGNMENT', '参与者配置必须是对象。')
  }
  const kind = raw.kind === undefined || raw.kind === null || raw.kind === '' ? 'participant' : String(raw.kind).trim()
  if (!ASSIGNMENT_KINDS.has(kind)) {
    throw new ParticipationError('INVALID_ASSIGNMENT_KIND', 'kind 仅支持 participant 或 temporary_helper。')
  }
  const label = sanitizeShort(raw.label, 48)
  if (!label) throw new ParticipationError('INVALID_ASSIGNMENT', '每个参与分配必须提供非空 label。')
  const stepIds = normalizeStepIds(raw.stepIds)
  const apps = normalizeApps(raw.apps)
  const contextMode = raw.contextMode === undefined || raw.contextMode === null || raw.contextMode === '' ? 'isolated' : String(raw.contextMode).trim()
  if (!CONTEXT_MODES.has(contextMode)) {
    throw new ParticipationError('INVALID_CONTEXT_MODE', 'contextMode 仅支持 isolated 或 continuous_cross_app。')
  }
  const continuityReason = raw.continuityReason ? sanitizeShort(raw.continuityReason, 240) : null
  if (contextMode === 'continuous_cross_app' && !continuityReason) {
    throw new ParticipationError('CONTINUITY_REASON_REQUIRED', '声明 continuous_cross_app 时必须填写 continuityReason。')
  }
  if (apps.length >= 2 && contextMode !== 'continuous_cross_app') {
    throw new ParticipationError('CONTEXT_SEPARATION_REQUIRED', `不同应用默认分开上下文（${apps.join(', ')}）；确属跨应用连续流程时，须显式设置 contextMode='continuous_cross_app' 并填写 continuityReason。`)
  }
  const rawSessionId = raw.sessionId === undefined || raw.sessionId === null ? '' : String(raw.sessionId).trim()
  let sessionId = null
  let workspaceId = null
  let summaryOwnerSessionId = null
  if (kind === 'temporary_helper') {
    if (rawSessionId) {
      throw new ParticipationError('TEMPORARY_HELPER_NO_SESSION', '临时协助沿用临时子代理，由领单者汇总，不能绑定为正式参与会话。')
    }
    summaryOwnerSessionId = leadSessionId
  } else {
    if (!rawSessionId) {
      throw new ParticipationError('PARTICIPANT_SESSION_REQUIRED', '正式参与者必须指定 sessionId。')
    }
    const verified = verifyParticipantSession(options, context, rawSessionId)
    sessionId = rawSessionId
    workspaceId = verified.workspaceId
  }
  const assignmentId = 'pa-' + randomBytes(8).toString('hex')
  return {
    assignmentId,
    sessionId,
    workspaceId,
    summaryOwnerSessionId,
    label,
    kind,
    stepIds,
    apps,
    contextMode,
    continuityReason,
    assignedBySessionId: leadSessionId,
    assignedByRole: leadRole,
    assignedAt: nowIso,
    status: kind === 'temporary_helper' ? 'assigned' : 'dispatching',
    delivery: kind === 'temporary_helper'
      ? { requestId: null, status: 'lead-managed', deliveredAt: nowIso, confirmedBy: 'lead-summary', userSeq: null, error: null }
      : { requestId: 'hive-part-' + assignmentId, status: 'pending', deliveredAt: null, confirmedBy: null, userSeq: null, error: null },
    receipts: {},
    lastReport: null,
  }
}

function findSameAttempt(existingActive, candidate) {
  const sortedA = [...candidate.stepIds].sort()
  return existingActive.find(other =>
    other.kind === candidate.kind
    && other.sessionId === candidate.sessionId
    && sameList([...other.stepIds].sort(), sortedA)) ?? null
}

function validateCrossAssignmentRules(existingActive, incoming, planIndex) {
  const pool = [...existingActive]
  for (const candidate of incoming) {
    for (const stepId of candidate.stepIds) {
      if (!planIndex.has(stepId)) {
        throw new ParticipationError('PLAN_STEP_NOT_FOUND', `计划评论中不存在步骤：${stepId}`)
      }
    }
    for (const other of pool) {
      for (const sA of candidate.stepIds) {
        for (const sB of other.stepIds) {
          if (sA === sB) {
            throw new ParticipationError('STEP_ALREADY_ASSIGNED', `步骤 ${sA} 已分配给 ${other.assignmentId}（${other.label}），不能重复分配。`)
          }
          if (hasScopeOverlap(planIndex, sA, sB)) {
            throw new ParticipationError('STEP_SCOPE_OVERLAP', `步骤 ${sA} 与已分配步骤 ${sB}（${other.assignmentId}）存在父子层级重叠。`)
          }
        }
      }
      if (candidate.kind === 'participant' && other.kind === 'participant' && candidate.sessionId === other.sessionId) {
        if (candidate.apps.length > 0 && other.apps.length > 0 && !sameList(candidate.apps, other.apps)) {
          const explicit = candidate.contextMode === 'continuous_cross_app' && Boolean(candidate.continuityReason)
          if (!explicit) {
            throw new ParticipationError('CONTEXT_SEPARATION_REQUIRED', `会话 ${candidate.sessionId} 已承担应用 [${other.apps.join(', ')}]，不同应用默认分开上下文；确属跨应用连续流程时，须显式设置 contextMode='continuous_cross_app' 并填写 continuityReason。`)
          }
        }
      }
    }
    pool.push(candidate)
  }
}

function publicAssignmentView(a) {
  const { receipts, ...rest } = a
  return structuredClone(rest)
}

function aggregateAssignStatus(assignments) {
  if (assignments.some(a => a.status === 'dispatch-unknown' || a.status === 'dispatching')) return 'dispatch-unknown'
  if (assignments.some(a => a.status === 'dispatch-failed')) return 'dispatch-failed'
  if (assignments.length > 0 && assignments.every(a => a.status === 'waiting-capacity')) return 'waiting-capacity'
  if (assignments.length > 0 && assignments.every(a => a.status === 'paused')) return 'paused'
  if (assignments.some(a => a.status === 'waiting-capacity' || a.status === 'paused')) return 'partial'
  if (assignments.some(a => a.status === 'waiting')) return 'waiting'
  if (assignments.length > 0 && assignments.every(a => a.status === 'reported')) return 'reported'
  return 'assigned'
}

function notifySlotReleased(options, payload) {
  if (typeof options.onSlotReleased !== 'function') return
  try { options.onSlotReleased(payload) } catch { /* best-effort backfill wake */ }
}

function checkParticipantCapacity(options, candidate, { ref, context, leadSessionId, plannedCount = 0, action = 'assign' } = {}) {
  if (typeof options.capacityCheck !== 'function') return { allowed: true }
  const verdict = options.capacityCheck({
    issueKey: ref.key,
    spaceId: context.space.id,
    sessionId: candidate.sessionId,
    kind: candidate.kind,
    leadSessionId,
    summaryOwnerSessionId: candidate.summaryOwnerSessionId ?? leadSessionId,
    assignmentId: candidate.assignmentId,
    plannedCount,
    action,
  })
  if (!verdict || typeof verdict !== 'object') return { allowed: true }
  return verdict
}

function preAcquireGate(options, candidate, { ref, context, leadSessionId, action = 'assign' } = {}) {
  if (typeof options.canActInSpace === 'function' && !options.canActInSpace(context.space.id)) {
    return { allowed: false, reason: 'paused', code: 'space-paused', message: '空间已暂停、归档或 Hive 处于停用门禁，未执行参与会话调度。' }
  }
  if (typeof options.isPaused === 'function' && options.isPaused()) {
    return { allowed: false, reason: 'paused', code: 'capacity-paused', message: '全局调度已暂停，未自动唤醒或调度参与会话。' }
  }
  const verdict = checkParticipantCapacity(options, candidate, { ref, context, leadSessionId, plannedCount: 0, action })
  if (!verdict.allowed) {
    const isPaused = verdict.reason === 'paused'
    const code = sanitizeShort(verdict.reason ?? (isPaused ? 'capacity-paused' : 'waiting-capacity'), 80) || 'waiting-capacity'
    return {
      allowed: false,
      reason: isPaused ? 'paused' : 'waiting-capacity',
      code: isPaused ? 'capacity-paused' : code,
      message: verdict.message ?? (isPaused ? '全局调度已暂停，未自动唤醒或调度参与会话。' : '活跃执行会话名额已满，暂不派发参与会话。'),
    }
  }
  return { allowed: true }
}

function gateCandidateBatch(options, candidates, { ref, context, leadSessionId }) {
  const plannedSessions = new Set()
  const allowed = []
  let changed = false
  for (const candidate of candidates) {
    const extra = (candidate.kind === 'participant' && candidate.sessionId && plannedSessions.has(candidate.sessionId))
      ? 0
      : plannedSessions.size
    const verdict = checkParticipantCapacity(options, candidate, { ref, context, leadSessionId, plannedCount: extra, action: 'assign' })
    if (!verdict.allowed) {
      candidate.status = verdict.reason === 'paused' ? 'paused' : 'waiting-capacity'
      candidate.delivery = { ...candidate.delivery, status: 'gated', error: verdict.message ?? null }
      changed = true
    } else {
      if (candidate.kind === 'participant' && candidate.sessionId && verdict.shared !== true) {
        plannedSessions.add(candidate.sessionId)
      }
      allowed.push(candidate)
    }
  }
  return { allowed, changed }
}

async function deliverApprovedParticipants(options, { targets, savedById, existingIssue, ref, context, leadSessionId, leadRole, planCommentUrl, store, nowIso }) {
  for (const candidate of targets) {
    const target = savedById.get(candidate.assignmentId)
    if (candidate.kind === 'participant' && typeof options.checkCapacity === 'function') {
      const capBlock = await checkDispatchCapacity(options, {
        kind: 'participant', issueKey: ref.key, spaceId: context.space.id,
        sessionId: target.sessionId, assignmentId: target.assignmentId, action: 'assign', stepIds: target.stepIds,
      })
      if (capBlock) {
        target.status = capBlock.code === 'paused' ? 'paused' : 'waiting-capacity'
        target.delivery = { ...target.delivery, status: 'gated', error: capBlock.message ?? null }
        existingIssue.updatedAt = nowIso
        store.saveIssue(existingIssue)
        continue
      }
    }
    // Synchronously re-check pause and real capacity right before holding the seat (no await in between).
    const gate = preAcquireGate(options, target, { ref, context, leadSessionId, action: 'assign' })
    if (!gate.allowed) {
      target.status = gate.reason === 'paused' ? 'paused' : 'waiting-capacity'
      target.delivery = { ...target.delivery, status: 'gated', error: gate.message ?? null }
      existingIssue.updatedAt = nowIso
      store.saveIssue(existingIssue)
      continue
    }
    if (candidate.kind !== 'participant') {
      target.status = 'assigned'
      target.delivery = { ...target.delivery, status: 'lead-managed', deliveredAt: nowIso, confirmedBy: 'lead-summary', error: null }
      existingIssue.updatedAt = nowIso
      store.saveIssue(existingIssue)
      continue
    }
    // Persist dispatching intent BEFORE prompting so crashes or unknown receipts cannot trigger blind re-sends.
    target.status = 'dispatching'
    target.delivery = { ...target.delivery, status: 'pending', error: null }
    existingIssue.updatedAt = nowIso
    store.saveIssue(existingIssue)
    const outcome = await deliverAssignment(options, {
      assignment: target,
      ref, context, leadSessionId, leadRole, planCommentUrl, nowIso,
    })
    target.status = outcome.status
    target.delivery = outcome.delivery
    existingIssue.updatedAt = nowIso
    store.saveIssue(existingIssue)
    if (outcome.status === 'dispatch-failed') {
      notifySlotReleased(options, { issueKey: ref.key, assignmentId: target.assignmentId, sessionId: target.sessionId })
    }
  }
}

function checkPauseOrProhibition(options, { spaceId, ref, policy, role, primaryExecutor, message = '空间已暂停、归档或 Hive 处于停用门禁，未执行参与会话调度。' }) {
  if (typeof options.canActInSpace === 'function' && !options.canActInSpace(spaceId)) {
    return {
      status: 'paused', wrote: false, verified: false, delivered: false, ref, role,
      gap: { code: 'space-paused', message },
      primaryExecutor, assignments: [], effects: effects(),
    }
  }
  if (typeof options.isPaused === 'function' && options.isPaused()) {
    return {
      status: 'paused', wrote: false, verified: false, delivered: false, ref, role,
      gap: { code: 'capacity-paused', message: '全局调度已暂停，未自动唤醒或调度参与会话。' },
      primaryExecutor, assignments: [], effects: effects(),
    }
  }
  const prohibited = matchProhibition(policy, ref)
  if (prohibited) {
    return {
      status: 'prohibited', wrote: false, verified: false, delivered: false, ref, role,
      gap: { code: 'explicit-prohibition', message: prohibited.reason || '该工单/仓库/全局策略明确禁止写入或调度，未执行。' },
      primaryExecutor, assignments: [], effects: effects(),
    }
  }
  return null
}

async function checkDispatchCapacity(options, payload) {
  if (typeof options.checkCapacity !== 'function') return null
  const verdict = await options.checkCapacity(payload)
  if (verdict && (verdict.allowed === false || verdict.proceed === false)) {
    const code = sanitizeShort(verdict.reason ?? 'capacity-blocked', 80) || 'capacity-blocked'
    return { code, message: '名额或资源检查未通过（' + code + '），未唤醒参与会话。' }
  }
  return null
}

async function readPlanContext(options, ref, lead, context) {
  const ghOpts = {
    exec: options.exec,
    env: options.env ?? process.env,
    ghPath: options.ghPath ?? 'gh',
    repoPath: lead?.repoPath ?? context.repo.workspacePath,
    expectedLogin: lead?.expectedLogin ?? context.account.login,
    originUrl: options.originUrl ?? null,
    ref,
    signal: options.signal ?? null,
  }
  let preflight
  try { preflight = await readGitHubForRecord(ghOpts) } catch (error) { mapGitHubError(error) }
  const currentPlan = await readIssuePlan({
    ...ghOpts,
    reference: ref.key,
    preflight: { viewer: preflight.viewer, cleanEnv: preflight.env, issue: preflight.issue },
  })
  return { ghOpts, preflight, currentPlan }
}

function appendDeliveryHistory(target) {
  if (!target.delivery) return
  if (!Array.isArray(target.deliveryHistory)) target.deliveryHistory = []
  target.deliveryHistory.push(structuredClone(target.delivery))
}

function readPlanSyncRecord(options, context, ref) {
  if (!options.workStore || typeof options.workStore.get !== 'function') return null
  return options.workStore.get(ref.key, planSyncWorkKey(context.space.id, ref.key)) ?? null
}

function planLedgerAuth(context, leadRole = null, lead = null) {
  const role = leadRole ?? (context.execution ? 'execution' : 'manager')
  const repoPath = lead?.repoPath ?? context.execution?.worktreePath ?? context.repo?.workspacePath ?? null
  const expectedLogin = lead?.expectedLogin ?? context.account?.login ?? null
  return {
    intake: context.intake,
    space: context.space,
    execution: context.execution ?? null,
    route: { repoPath, expectedLogin },
    role,
    source: 'tool',
  }
}

function shouldTrackPlanLedger(planRecord) {
  return !planRecord || planRecord.status === 'verified'
}

/** Assign and natively dispatch formal participants (or record lead-managed temporary helpers). */
export async function assignPlanParticipants(options) {
  const sessionId = requireSession(options.agent)
  const ref = parseWorkReference(options.reference)
  const policy = normalizePolicy(options.policy)
  if (!Array.isArray(options.participants) || options.participants.length === 0) {
    throw new ParticipationError('INVALID_ASSIGNMENT', 'participants 必须是非空数组。')
  }
  const store = options.participationStore
  if (!store) throw new ParticipationError('PARTICIPATION_STORE_MISSING', '缺少参与会话台账。')
  const initialCtx = managedContext(options, ref)
  requireLead(options, ref, initialCtx, sessionId)

  return withIssueLock(ref.key, async () => {
    const context = managedContext(options, ref)
    const lead = requireLead(options, ref, context, sessionId)
    const blocked = checkPauseOrProhibition(options, {
      spaceId: context.space.id, ref, policy, role: lead.role,
      primaryExecutor: primaryExecutorSummary(store.getIssue(ref.key), context.execution),
      message: '空间已暂停、归档或 Hive 处于停用门禁，未自动派发参与会话。',
    })
    if (blocked) return blocked

    const nowIso = (typeof options.now === 'function' ? options.now() : new Date()).toISOString()
    const incoming = options.participants.map(raw => normalizeParticipantEntry(raw, {
      leadSessionId: sessionId,
      leadRole: lead.role,
      primaryExecutorSessionId: context.execution?.sessionId ?? null,
      nowIso,
      options,
      context,
    }))

    const existingIssue = store.getIssue(ref.key) ?? {
      issueKey: ref.key, repoKey: ref.repoKey, number: ref.number, spaceId: context.space.id,
      primaryExecutorSessionId: context.execution?.sessionId ?? null,
      assignments: [], updatedAt: nowIso,
    }
    const existingActive = existingIssue.assignments.filter(a => a.status !== 'cancelled')

    const existingPlanRecord = readPlanSyncRecord(options, context, ref)
    const planSyncBlockedResult = (assignments = []) => {
      if (existingPlanRecord && hasUncertainWrite(existingPlanRecord)) {
        return {
          status: 'unverified', duplicate: false, wrote: false, verified: false, delivered: false,
          ref, role: lead.role, reason: '当前工单存在回执未确认的计划写入，请先恢复核实后再分配参与步骤。',
          primaryExecutor: primaryExecutorSummary(existingIssue, context.execution),
          assignments, effects: effects(),
        }
      }
      if (existingPlanRecord && existingPlanRecord.status === 'needs-decision') {
        return {
          status: 'needs-decision', duplicate: false, wrote: false, verified: false, delivered: false,
          ref, role: lead.role, reason: '当前工单计划存在待决冲突或异常状态，请先处理后再分配参与步骤。',
          primaryExecutor: primaryExecutorSummary(existingIssue, context.execution),
          assignments, effects: effects(),
        }
      }
      return null
    }
    const ghOpts = {
      exec: options.exec,
      env: options.env ?? process.env,
      ghPath: options.ghPath ?? 'gh',
      repoPath: lead.repoPath,
      expectedLogin: lead.expectedLogin,
      originUrl: options.originUrl ?? null,
      ref,
      signal: options.signal ?? null,
    }

    // Retry guard: if the caller repeats an already recorded assignment set for
    // the exact same session and steps, probe unknown receipts without re-sending
    // prompts, and only dispatch assignments that were previously gated (never sent).
    const retryMatches = incoming.map(candidate => findSameAttempt(existingActive, candidate))
    if (retryMatches.every(Boolean)) {
      let changed = false
      const pendingRetry = []
      const settled = []
      for (const prev of retryMatches) {
        if (prev.kind === 'participant' && (prev.status === 'dispatch-unknown' || prev.status === 'dispatching') && prev.delivery?.requestId) {
          const probed = await probeDeliveryReceipt(options, prev.sessionId, prev.delivery.requestId)
          if (probed.found) {
            prev.status = 'assigned'
            prev.delivery = { ...prev.delivery, status: 'delivered', deliveredAt: nowIso, confirmedBy: probed.source, userSeq: probed.userSeq, error: null }
            changed = true
          }
        } else if (prev.status === 'waiting-capacity' || prev.status === 'paused') {
          pendingRetry.push(prev)
        }
        settled.push(prev)
      }
      if (pendingRetry.length === 0) {
        if (changed) {
          existingIssue.updatedAt = nowIso
          store.saveIssue(existingIssue)
        }
        const status = aggregateAssignStatus(settled)
        return {
          status,
          duplicate: true,
          wrote: false,
          verified: status === 'assigned',
          delivered: status === 'assigned',
          ref,
          role: lead.role,
          primaryExecutor: primaryExecutorSummary(existingIssue, context.execution),
          assignments: settled.map(publicAssignmentView),
          effects: effects(),
        }
      }

      const { allowed: approvedRetry, changed: gateChanged } = gateCandidateBatch(options, pendingRetry, { ref, context, leadSessionId: sessionId })
      if (gateChanged) changed = true
      if (approvedRetry.length === 0) {
        if (changed) {
          existingIssue.updatedAt = nowIso
          store.saveIssue(existingIssue)
        }
        const status = aggregateAssignStatus(settled)
        return {
          status,
          duplicate: false,
          wrote: false,
          verified: false,
          delivered: false,
          ref,
          role: lead.role,
          primaryExecutor: primaryExecutorSummary(existingIssue, context.execution),
          assignments: settled.map(publicAssignmentView),
          effects: effects(),
        }
      }

      if (approvedRetry.some(a => a.kind === 'participant') && typeof options.sessionController?.prompt !== 'function') {
        throw new ParticipationError('PARTICIPATION_DELIVERY_UNAVAILABLE', '宿主缺少原生 sessionController.prompt 投递能力，未登记也未写入计划。')
      }
      const retryPlanBlocked = planSyncBlockedResult(settled.map(publicAssignmentView))
      if (retryPlanBlocked) {
        if (changed) {
          existingIssue.updatedAt = nowIso
          store.saveIssue(existingIssue)
        }
        return retryPlanBlocked
      }
      let retryPreflight
      try { retryPreflight = await readGitHubForRecord(ghOpts) } catch (error) { mapGitHubError(error) }
      const retryPlan = await readIssuePlan({
        ...ghOpts,
        reference: ref.key,
        preflight: { viewer: retryPreflight.viewer, cleanEnv: retryPreflight.env, issue: retryPreflight.issue },
      })
      if (retryPlan.status === 'none') {
        throw new ParticipationError('PLAN_NOT_FOUND', '当前工单尚未建立唯一计划评论，请先通过 hive_sync_issue_plan 创建计划。')
      }
      if (retryPlan.status === 'ambiguous') {
        return {
          status: 'ambiguous', wrote: false, verified: false, delivered: false, ref, role: lead.role,
          candidates: retryPlan.candidates, reason: retryPlan.reason,
          primaryExecutor: primaryExecutorSummary(existingIssue, context.execution),
          assignments: settled.map(publicAssignmentView), effects: effects(),
        }
      }
      const nextRetryPlan = clonePlanForSync(retryPlan.plan)
      const retryOwnerMap = new Map()
      for (const a of approvedRetry) {
        const ownerLabel = formatOwnerLabel(a.label, a.kind)
        for (const stepId of a.stepIds) retryOwnerMap.set(stepId, ownerLabel)
      }
      applyOwnerUpdates(nextRetryPlan.steps, retryOwnerMap)
      const preparedRetryPlan = prepareIssuePlan(ref, nextRetryPlan)
      const trackRetryLedger = Boolean(options.workStore && shouldTrackPlanLedger(existingPlanRecord))
      const retryLedgerRecord = trackRetryLedger
        ? (existingPlanRecord ? structuredClone(existingPlanRecord) : newPlanRecord(ref, planLedgerAuth(context, lead.role, lead), preparedRetryPlan, sessionId, nowIso))
        : null
      if (retryLedgerRecord) {
        retryLedgerRecord.pendingPlan = { action: 'update', plan: preparedRetryPlan, baseDigest: retryPlan.comment.digest, basePlan: retryPlan.plan }
      }
      const retryWriteHooks = retryLedgerRecord
        ? buildPlanWriteHooks({ options, record: retryLedgerRecord, now: () => nowIso, sessionId, viewer: retryPreflight.viewer })
        : {}
      const retrySync = await syncIssuePlan({
        ...ghOpts,
        reference: ref.key,
        action: 'update',
        plan: nextRetryPlan,
        expectedCommentDigest: options.expectedCommentDigest ?? retryPlan.comment.digest,
        preflight: { viewer: retryPreflight.viewer, cleanEnv: retryPreflight.env, issue: retryPreflight.issue },
        ...retryWriteHooks,
      })
      if (retryLedgerRecord) {
        if (retrySync.status === 'unchanged') finalizePlanVerified(options, retryLedgerRecord, () => nowIso, sessionId, retryPreflight.viewer, retrySync.comment, retrySync.plan)
        else if (retrySync.status === 'conflict') finalizePlanConflict(options, retryLedgerRecord, () => nowIso, retrySync)
        else if (retrySync.status === 'ambiguous') finalizePlanAmbiguous(options, retryLedgerRecord, () => nowIso, retrySync.candidates, retrySync.reason)
      }
      if (!retrySync.verified) {
        return {
          status: retrySync.status, wrote: retrySync.wrote, verified: false, delivered: false, ref, role: lead.role,
          comment: retrySync.comment ?? null, reason: retrySync.reason ?? null,
          primaryExecutor: primaryExecutorSummary(existingIssue, context.execution),
          assignments: settled.map(publicAssignmentView), effects: effects(),
        }
      }
      const savedRetryById = new Map(existingIssue.assignments.map(a => [a.assignmentId, a]))
      await deliverApprovedParticipants(options, {
        targets: approvedRetry, savedById: savedRetryById, existingIssue,
        ref, context, leadSessionId: sessionId, leadRole: lead.role,
        planCommentUrl: retrySync.comment?.url ?? null, store, nowIso,
      })
      const finalRetry = settled.map(item => savedRetryById.get(item.assignmentId) ?? item)
      const status = aggregateAssignStatus(finalRetry)
      return {
        status,
        duplicate: false,
        wrote: retrySync.wrote,
        verified: status === 'assigned',
        delivered: status === 'assigned',
        ref,
        role: lead.role,
        comment: retrySync.comment,
        primaryExecutor: primaryExecutorSummary(existingIssue, context.execution),
        assignments: finalRetry.map(publicAssignmentView),
        effects: effects(),
      }
    }

    // Pre-gate capacity BEFORE mutating the GitHub plan comment so blocked
    // participants/temporary helpers never claim step ownership.
    const { allowed: allowedIncoming } = gateCandidateBatch(options, incoming, { ref, context, leadSessionId: sessionId })
    if (allowedIncoming.length === 0) {
      const status = aggregateAssignStatus(incoming)
      return {
        status,
        duplicate: false,
        wrote: false,
        verified: false,
        delivered: false,
        ref,
        role: lead.role,
        primaryExecutor: primaryExecutorSummary(existingIssue, context.execution),
        assignments: incoming.map(publicAssignmentView),
        effects: effects(),
      }
    }

    const hasFormalParticipant = allowedIncoming.some(a => a.kind === 'participant')
    if (hasFormalParticipant && typeof options.sessionController?.prompt !== 'function') {
      throw new ParticipationError('PARTICIPATION_DELIVERY_UNAVAILABLE', '宿主缺少原生 sessionController.prompt 投递能力，未登记也未写入计划。')
    }
    const freshPlanBlocked = planSyncBlockedResult([])
    if (freshPlanBlocked) return freshPlanBlocked

    let preflight
    try { preflight = await readGitHubForRecord(ghOpts) } catch (error) {
      if (options.workStore && error instanceof WorkRecordGitHubError && error.transient !== false && existingPlanRecord && hasUncertainWrite(existingPlanRecord)) {
        return {
          status: 'unverified', duplicate: false, wrote: false, verified: false, delivered: false,
          ref, role: lead.role, reason: 'GitHub 暂不可用且存在待核实的计划写入，未派发参与会话。',
          primaryExecutor: primaryExecutorSummary(existingIssue, context.execution),
          assignments: [], effects: effects(),
        }
      }
      mapGitHubError(error)
    }
    const currentPlan = await readIssuePlan({
      ...ghOpts,
      reference: ref.key,
      preflight: { viewer: preflight.viewer, cleanEnv: preflight.env, issue: preflight.issue },
    })
    if (currentPlan.status === 'none') {
      throw new ParticipationError('PLAN_NOT_FOUND', '当前工单尚未建立唯一计划评论，请先通过 hive_sync_issue_plan 创建计划。')
    }
    if (currentPlan.status === 'ambiguous') {
      if (options.workStore && shouldTrackPlanLedger(existingPlanRecord)) {
        const ledgerRecord = existingPlanRecord ?? newPlanRecord(ref, planLedgerAuth(context, lead.role, lead), null, sessionId, nowIso)
        finalizePlanAmbiguous(options, ledgerRecord, () => nowIso, currentPlan.candidates, currentPlan.reason)
      }
      return {
        status: 'ambiguous', wrote: false, verified: false, delivered: false, ref, role: lead.role,
        candidates: currentPlan.candidates, reason: currentPlan.reason,
        primaryExecutor: primaryExecutorSummary(existingIssue, context.execution),
        assignments: [], effects: effects(),
      }
    }
    const planIndex = indexPlanTree(currentPlan.plan.steps)
    validateCrossAssignmentRules(existingActive, incoming, planIndex)

    const nextPlan = clonePlanForSync(currentPlan.plan)
    const ownerByStepId = new Map()
    for (const a of allowedIncoming) {
      const ownerLabel = formatOwnerLabel(a.label, a.kind)
      for (const stepId of a.stepIds) ownerByStepId.set(stepId, ownerLabel)
    }
    applyOwnerUpdates(nextPlan.steps, ownerByStepId)
    const preparedNextPlan = prepareIssuePlan(ref, nextPlan)
    const trackLedger = Boolean(options.workStore && shouldTrackPlanLedger(existingPlanRecord))
    const ledgerRecord = trackLedger
      ? (existingPlanRecord ? structuredClone(existingPlanRecord) : newPlanRecord(ref, planLedgerAuth(context, lead.role, lead), preparedNextPlan, sessionId, nowIso))
      : null
    if (ledgerRecord) {
      ledgerRecord.pendingPlan = { action: 'update', plan: preparedNextPlan, baseDigest: currentPlan.comment.digest, basePlan: currentPlan.plan }
    }
    const writeHooks = ledgerRecord
      ? buildPlanWriteHooks({ options, record: ledgerRecord, now: () => nowIso, sessionId, viewer: preflight.viewer })
      : {}

    const syncResult = await syncIssuePlan({
      ...ghOpts,
      reference: ref.key,
      action: 'update',
      plan: nextPlan,
      expectedCommentDigest: options.expectedCommentDigest ?? currentPlan.comment.digest,
      preflight: { viewer: preflight.viewer, cleanEnv: preflight.env, issue: preflight.issue },
      ...writeHooks,
    })
    if (ledgerRecord) {
      if (syncResult.status === 'unchanged') finalizePlanVerified(options, ledgerRecord, () => nowIso, sessionId, preflight.viewer, syncResult.comment, syncResult.plan)
      else if (syncResult.status === 'conflict') finalizePlanConflict(options, ledgerRecord, () => nowIso, syncResult)
      else if (syncResult.status === 'ambiguous') finalizePlanAmbiguous(options, ledgerRecord, () => nowIso, syncResult.candidates, syncResult.reason)
    }
    if (!syncResult.verified) {
      return {
        status: syncResult.status, wrote: syncResult.wrote, verified: false, delivered: false, ref, role: lead.role,
        comment: syncResult.comment ?? null, reason: syncResult.reason ?? null,
        primaryExecutor: primaryExecutorSummary(existingIssue, context.execution),
        assignments: [], effects: effects(),
      }
    }

    // Hold formal participants in 'waiting-capacity' until the per-participant
    // pre-prompt gate passes, then persist 'dispatching' immediately before
    // each prompt so mid-batch pause/shrink stops later items and unknown
    // receipts never trigger blind re-sends.
    for (const candidate of allowedIncoming) {
      if (candidate.kind === 'participant') {
        candidate.status = 'waiting-capacity'
        candidate.delivery = { ...candidate.delivery, status: 'pending', error: null }
      }
    }
    existingIssue.assignments.push(...incoming)
    existingIssue.primaryExecutorSessionId = context.execution?.sessionId ?? existingIssue.primaryExecutorSessionId
    existingIssue.updatedAt = nowIso
    store.saveIssue(existingIssue)

    const savedById = new Map(existingIssue.assignments.map(a => [a.assignmentId, a]))
    await deliverApprovedParticipants(options, {
      targets: allowedIncoming, savedById, existingIssue,
      ref, context, leadSessionId: sessionId, leadRole: lead.role,
      planCommentUrl: syncResult.comment?.url ?? null, store, nowIso,
    })

    const finalAssignments = incoming.map(c => savedById.get(c.assignmentId))
    const status = aggregateAssignStatus(finalAssignments)
    return {
      status,
      duplicate: false,
      wrote: syncResult.wrote,
      verified: status === 'assigned',
      delivered: status === 'assigned',
      ref,
      role: lead.role,
      comment: syncResult.comment,
      primaryExecutor: primaryExecutorSummary(existingIssue, context.execution),
      assignments: finalAssignments.map(publicAssignmentView),
      effects: effects(),
    }
  })
}

function normalizeReportSteps(rawSteps, assignment) {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    throw new ParticipationError('INVALID_REPORT_STEPS', 'steps 必须是非空数组。')
  }
  const allowed = new Set(assignment.stepIds)
  const seen = new Set()
  return rawSteps.map(raw => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ParticipationError('INVALID_REPORT_STEPS', '回报步骤必须是对象。')
    }
    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    if (!id) throw new ParticipationError('INVALID_REPORT_STEPS', '回报步骤缺少 id。')
    if (!allowed.has(id)) {
      throw new ParticipationError('STEP_OUT_OF_SCOPE', `步骤 ${id} 不在分配范围 [${assignment.stepIds.join(', ')}] 内，不能越界回报。`)
    }
    if (seen.has(id)) throw new ParticipationError('INVALID_REPORT_STEPS', `步骤 ${id} 在同次回报中重复。`)
    seen.add(id)
    const status = normalizeStepState(raw.status)
    const item = { id, status }
    if (raw.blocker !== undefined) item.blocker = raw.blocker ? sanitizeShort(raw.blocker, 240) : ''
    if (raw.reason !== undefined) item.reason = raw.reason ? sanitizeShort(raw.reason, 240) : ''
    if (raw.link !== undefined) item.link = raw.link ? String(raw.link).trim() : ''
    if (status === 'cancelled' && !item.reason) throw new ParticipationError('PLAN_REASON_REQUIRED', `取消步骤 ${id} 必须保留取消原因。`)
    if (status === 'split' && !item.link) throw new ParticipationError('PLAN_LINK_REQUIRED', `已拆分步骤 ${id} 必须提供承接链接或 owner/repo#N。`)
    return item
  })
}

function normalizeNullableText(value) {
  if (value === undefined || value === null) return null
  const text = String(value).trim()
  return text === '' ? null : text
}

function pendingEntryMatches(a, b) {
  if (!a || !b || a.assignmentId !== b.assignmentId) return false
  if (a.receiptId || b.receiptId) return a.receiptId === b.receiptId
  return a.payloadDigest === b.payloadDigest
}

function upsertPendingParticipant(existingList, entry) {
  const list = Array.isArray(existingList) ? structuredClone(existingList) : []
  const idx = list.findIndex(item => pendingEntryMatches(item, entry))
  if (idx >= 0) list[idx] = structuredClone(entry)
  else list.push(structuredClone(entry))
  return list
}

function removeExactPendingParticipant(existingList, entry) {
  if (!Array.isArray(existingList) || existingList.length === 0) return []
  return existingList.filter(item => !(
    item
    && item.assignmentId === entry.assignmentId
    && (item.receiptId ?? null) === (entry.receiptId ?? null)
    && item.payloadDigest === entry.payloadDigest
    && (item.reportedAt ?? null) === (entry.reportedAt ?? null)
  ))
}

function captureExpectedOwners(planSteps, normalizedSteps) {
  const byId = indexPlanTree(planSteps)
  const out = {}
  for (const step of normalizedSteps) {
    const owner = normalizeNullableText(byId.get(step.id)?.node?.owner)
    if (owner) out[step.id] = owner
  }
  return out
}

function buildPendingParticipantEntry({ target, context, ref, sessionId, reportedByKind, receiptId, payloadDigest, normalizedSteps, summary, evidence, planSteps, reportedAt, source, baseDigest }) {
  return {
    assignmentId: target.assignmentId,
    spaceId: context.space.id,
    issueKey: ref.key,
    kind: target.kind,
    sessionId: target.sessionId ?? null,
    reportedBySessionId: sessionId,
    reportedByKind,
    receiptId: receiptId ?? null,
    payloadDigest,
    steps: structuredClone(normalizedSteps),
    summary,
    evidence: [...evidence],
    expectedOwners: captureExpectedOwners(planSteps, normalizedSteps),
    reportedAt,
    source,
    baseDigest: baseDigest ?? null,
  }
}

function finalizeAssignmentReport({ store, issueRecord, assignment, entry, comment, nowIso }) {
  const updated = issueRecord.assignments.find(a => a.assignmentId === assignment.assignmentId)
  if (!updated) return null
  if (
    updated.status === 'cancelled'
    || updated.replacedByAssignmentId
    || updated.status === 'dispatch-failed'
    || updated.status === 'waiting'
    || updated.wait?.active === true
  ) {
    return null
  }
  const reportedAt = entry.reportedAt ?? nowIso
  updated.status = 'reported'
  updated.lastReport = {
    reportedBySessionId: entry.reportedBySessionId,
    reportedByKind: entry.reportedByKind,
    reportedAt,
    receiptId: entry.receiptId ?? null,
    steps: structuredClone(entry.steps),
    summary: entry.summary ?? '',
    evidence: Array.isArray(entry.evidence) ? [...entry.evidence] : [],
    commentDigest: comment?.digest ?? null,
    commentUrl: comment?.url ?? null,
  }
  if (entry.receiptId) {
    if (!updated.receipts || typeof updated.receipts !== 'object') updated.receipts = {}
    updated.receipts[entry.receiptId] = {
      payloadDigest: entry.payloadDigest,
      comment: comment ?? null,
      reportedAt,
    }
  }
  issueRecord.updatedAt = nowIso
  store.saveIssue(issueRecord)
  return updated
}

async function notifyParticipationConfirmed(callback, { spaceId, ref, comment, confirmed, logger }) {
  if (!Array.isArray(confirmed) || confirmed.length === 0 || typeof callback !== 'function') return
  try {
    await callback({
      spaceId,
      issueKey: ref.key,
      ref,
      comment: comment ?? null,
      confirmed: structuredClone(confirmed),
      assignmentIds: confirmed.map(item => item.assignmentId),
    })
  } catch (error) {
    try { logger?.warn?.('dsh-ghost-hive participation confirm callback: ' + String(error?.code ?? error?.message ?? 'failed')) } catch { /* logger optional */ }
  }
}

function verifyPendingEntryAgainstPlan(entry, liveAssignment, planIndex, ref, spaceId) {
  if (!entry || typeof entry !== 'object') return 'invalid-entry'
  if (entry.issueKey !== ref.key || entry.spaceId !== spaceId) return 'scope-mismatch'
  if (!Array.isArray(entry.steps) || entry.steps.length === 0) return 'invalid-steps'
  const summary = typeof entry.summary === 'string' ? entry.summary : ''
  const evidence = Array.isArray(entry.evidence) ? entry.evidence : []
  const expectedDigest = digestJson({ assignmentId: entry.assignmentId, steps: entry.steps, summary, evidence })
  if (expectedDigest !== entry.payloadDigest) return 'payload-digest-mismatch'
  if (!liveAssignment) return 'assignment-missing'
  if (liveAssignment.status === 'cancelled') return 'assignment-cancelled'
  if (liveAssignment.replacedByAssignmentId) return 'assignment-replaced'
  if (liveAssignment.status === 'dispatch-failed') return 'assignment-dispatch-failed'
  if (liveAssignment.status === 'waiting' || liveAssignment.wait?.active === true) return 'assignment-waiting'
  if (liveAssignment.status === 'waiting-capacity' || liveAssignment.status === 'paused') return 'assignment-not-active'
  if (liveAssignment.kind !== entry.kind) return 'assignment-kind-mismatch'
  if (entry.kind === 'participant') {
    if (entry.reportedByKind !== 'participant' || liveAssignment.sessionId !== entry.sessionId || liveAssignment.sessionId !== entry.reportedBySessionId) {
      return 'assignment-session-mismatch'
    }
  } else if (entry.kind === 'temporary_helper') {
    if (entry.reportedByKind !== 'lead_summary') return 'helper-role-mismatch'
  } else {
    return 'assignment-kind-mismatch'
  }
  const allowed = new Set(Array.isArray(liveAssignment.stepIds) ? liveAssignment.stepIds : [])
  for (const step of entry.steps) {
    if (!step || typeof step.id !== 'string' || !allowed.has(step.id)) return 'step-out-of-scope'
    const live = planIndex.get(step.id)?.node ?? null
    if (!live) return 'step-missing-in-plan'
    if (live.status !== step.status) return 'step-mismatch'
    if (normalizeNullableText(live.blocker) !== normalizeNullableText(step.blocker)) return 'step-mismatch'
    if (normalizeNullableText(live.reason) !== normalizeNullableText(step.reason)) return 'step-mismatch'
    if (normalizeNullableText(live.link) !== normalizeNullableText(step.link)) return 'step-mismatch'
    const expectedOwner = entry.expectedOwners && Object.prototype.hasOwnProperty.call(entry.expectedOwners, step.id)
      ? normalizeNullableText(entry.expectedOwners[step.id])
      : null
    if (expectedOwner && normalizeNullableText(live.owner) !== expectedOwner) return 'owner-mismatch'
  }
  return null
}

/**
 * Verify pending participant report receipts against a readback-verified plan
 * and backfill participationStore only when assignment, session, receiptId,
 * payload digest and every step result match.
 */
export async function reconcileConfirmedParticipantReports({
  participationStore,
  ref,
  spaceId,
  pendingReports,
  comment,
  plan,
  now = () => new Date().toISOString(),
  onParticipationConfirmed = null,
  logger = null,
}) {
  if (!Array.isArray(pendingReports) || pendingReports.length === 0) return null
  if (!participationStore || typeof participationStore.getIssue !== 'function' || typeof participationStore.saveIssue !== 'function') {
    return null
  }
  if (!comment?.digest || !plan || !Array.isArray(plan.steps) || plan.valid === false) {
    return { confirmed: [], alreadyApplied: [], rejected: [], retryable: pendingReports.length, remaining: structuredClone(pendingReports) }
  }
  const issueRecord = participationStore.getIssue(ref.key)
  const planIndex = indexPlanTree(plan.steps)
  const confirmed = []
  const alreadyApplied = []
  const rejected = []
  const remaining = []
  const nowIso = typeof now === 'function' ? now() : String(now)

  for (const entry of pendingReports) {
    if (!issueRecord || issueRecord.spaceId !== spaceId) {
      rejected.push({ assignmentId: entry?.assignmentId ?? null, receiptId: entry?.receiptId ?? null, reason: 'assignment-missing' })
      continue
    }
    const liveAssignment = issueRecord.assignments.find(a => a.assignmentId === entry?.assignmentId) ?? null
    const reason = verifyPendingEntryAgainstPlan(entry, liveAssignment, planIndex, ref, spaceId)
    if (reason) {
      rejected.push({ assignmentId: entry?.assignmentId ?? null, receiptId: entry?.receiptId ?? null, reason })
      continue
    }
    if (entry.receiptId && liveAssignment.receipts?.[entry.receiptId]) {
      const prev = liveAssignment.receipts[entry.receiptId]
      if (prev.payloadDigest === entry.payloadDigest) {
        alreadyApplied.push({ assignmentId: entry.assignmentId, receiptId: entry.receiptId })
      } else {
        rejected.push({ assignmentId: entry.assignmentId, receiptId: entry.receiptId, reason: 'receipt-conflict' })
      }
      continue
    }
    try {
      const updated = finalizeAssignmentReport({ store: participationStore, issueRecord, assignment: liveAssignment, entry, comment, nowIso })
      if (!updated) {
        rejected.push({ assignmentId: entry.assignmentId, receiptId: entry.receiptId ?? null, reason: 'assignment-state-changed' })
        continue
      }
      confirmed.push({
        assignmentId: updated.assignmentId,
        kind: updated.kind,
        sessionId: updated.sessionId ?? null,
        reportedBySessionId: entry.reportedBySessionId,
        reportedByKind: entry.reportedByKind,
        receiptId: entry.receiptId ?? null,
        steps: structuredClone(entry.steps),
        commentDigest: comment.digest,
        commentUrl: comment.url ?? null,
      })
    } catch {
      remaining.push(structuredClone(entry))
    }
  }

  if (confirmed.length > 0) {
    await notifyParticipationConfirmed(onParticipationConfirmed, { spaceId, ref, comment, confirmed, logger })
  }
  return { confirmed, alreadyApplied, rejected, retryable: remaining.length, remaining }
}

function resolveTargetAssignment(issueRecord, sessionId, assignmentId) {
  if (!issueRecord) throw new ParticipationError('ASSIGNMENT_NOT_FOUND', '当前工单尚无任何参与分配记录。')
  const active = issueRecord.assignments.filter(a => a.status !== 'cancelled')
  if (assignmentId && String(assignmentId).trim()) {
    const found = active.find(a => a.assignmentId === String(assignmentId).trim())
    if (!found) throw new ParticipationError('ASSIGNMENT_NOT_FOUND', `未找到有效的参与分配：${assignmentId}`)
    return found
  }
  const own = active.filter(a => a.kind === 'participant' && a.sessionId === sessionId)
  if (own.length === 1) return own[0]
  if (own.length > 1) throw new ParticipationError('ASSIGNMENT_ID_REQUIRED', '当前会话在该工单承担多项分配，请显式指定 assignmentId。')
  throw new ParticipationError('ASSIGNMENT_NOT_FOUND', '请指定要回报的 assignmentId。')
}

/** Submit a step-scoped report for one formal participant (self) or temporary helper (lead summary). */
export async function reportParticipantResult(options) {
  const sessionId = requireSession(options.agent)
  const ref = parseWorkReference(options.reference)
  const policy = normalizePolicy(options.policy)
  const store = options.participationStore
  if (!store) throw new ParticipationError('PARTICIPATION_STORE_MISSING', '缺少参与会话台账。')

  return withIssueLock(ref.key, async () => {
    const context = managedContext(options, ref)
    const issueRecord = store.getIssue(ref.key)
    const target = resolveTargetAssignment(issueRecord, sessionId, options.assignmentId)
    if (target.replacedByAssignmentId) {
      throw new ParticipationError('ASSIGNMENT_REPLACED', `分配 ${target.assignmentId} 已被换人接任（${target.replacedByAssignmentId}），不能覆盖状态。`)
    }

    let reportedByKind = 'participant'
    let repoPath = context.repo.workspacePath
    let expectedLogin = context.account.login
    if (target.kind === 'temporary_helper') {
      const lead = resolveLeadAuth(options, ref, context, sessionId)
      if (!lead) {
        throw new ParticipationError('TEMPORARY_HELPER_SUMMARY_BY_LEAD_ONLY', '临时协助的结果必须由领单主责（主执行者、负责人或主管）汇总回报。')
      }
      reportedByKind = 'lead_summary'
      repoPath = lead.repoPath
      expectedLogin = lead.expectedLogin
    } else {
      if (sessionId !== target.sessionId) {
        const isLead = (() => { try { return Boolean(resolveLeadAuth(options, ref, context, sessionId)) } catch { return false } })()
        if (isLead) {
          throw new ParticipationError('PARTICIPANT_SELF_REPORT_REQUIRED', '正式参与者分配的步骤应由对应参与会话自行回报，主责不能代报。')
        }
        throw new ParticipationError('PARTICIPATION_ACCESS_DENIED', `会话 ${sessionId} 无权回报分配 ${target.assignmentId}。`)
      }
      verifyParticipantSession(options, context, sessionId)
      if (target.status === 'dispatch-failed') {
        throw new ParticipationError('ASSIGNMENT_DISPATCH_FAILED', `分配 ${target.assignmentId} 的原生交办已被拒绝，不能回报完成。`)
      }
      if (target.status === 'dispatch-unknown' || target.status === 'dispatching') {
        const probed = await probeDeliveryReceipt(options, sessionId, target.delivery?.requestId)
        if (!probed.found) {
          throw new ParticipationError('ASSIGNMENT_NOT_CONFIRMED', `分配 ${target.assignmentId} 的投递回执尚未核实，拒绝上报。`)
        }
        target.status = 'assigned'
        target.delivery = { ...target.delivery, status: 'delivered', confirmedBy: probed.source, userSeq: probed.userSeq, error: null }
        store.saveIssue(issueRecord)
      }
    }

    const normalizedSteps = normalizeReportSteps(options.steps, target)
    const summary = options.summary ? sanitizeShort(options.summary, 400) : ''
    const evidence = Array.isArray(options.evidence) ? options.evidence.map(e => sanitizeShort(e, 300)).filter(Boolean) : []
    const receiptId = options.receiptId ? String(options.receiptId).trim().slice(0, 120) : null
    const payloadDigest = digestJson({ assignmentId: target.assignmentId, steps: normalizedSteps, summary, evidence })

    if (receiptId && target.receipts?.[receiptId]) {
      const prev = target.receipts[receiptId]
      if (prev.payloadDigest === payloadDigest) {
        return {
          status: 'unchanged', duplicate: true, wrote: false, verified: true, ref,
          primaryExecutor: primaryExecutorSummary(issueRecord, context.execution),
          assignment: publicAssignmentView(target),
          comment: prev.comment ?? null,
          effects: effects(),
        }
      }
      throw new ParticipationError('RECEIPT_CONFLICT', `回执键 ${receiptId} 已对应不同回报内容，拒绝覆盖。`)
    }

    if (target.status === 'waiting' || target.wait?.active === true) {
      throw new ParticipationError('ASSIGNMENT_WAITING', `分配 ${target.assignmentId} 当前处于等待状态，请先经主责恢复（resume）后再上报新结果。`)
    }

    const prohibited = matchProhibition(policy, ref)
    if (prohibited) {
      return {
        status: 'prohibited', duplicate: false, wrote: false, verified: false, ref,
        gap: { code: 'explicit-prohibition', message: prohibited.reason || '该工单/仓库/全局策略明确禁止写入计划评论，未回报。' },
        primaryExecutor: primaryExecutorSummary(issueRecord, context.execution),
        assignment: publicAssignmentView(target),
        comment: null, effects: effects(),
      }
    }

    const pinnedDigest = typeof options.expectedCommentDigest === 'string' && options.expectedCommentDigest.trim() !== ''
      ? options.expectedCommentDigest.trim().toLowerCase() : null
    const existingPlanRecord = readPlanSyncRecord(options, context, ref)
    if (receiptId && Array.isArray(existingPlanRecord?.pendingParticipantReports)) {
      const pendingMatch = existingPlanRecord.pendingParticipantReports.find(item => item?.assignmentId === target.assignmentId && item?.receiptId === receiptId)
      if (pendingMatch) {
        if (pendingMatch.payloadDigest !== payloadDigest) {
          throw new ParticipationError('RECEIPT_CONFLICT', `回执键 ${receiptId} 已存在待核实的不同回报内容，拒绝覆盖。`)
        }
        if (existingPlanRecord.status === 'deferred') {
          return {
            status: 'deferred', duplicate: true, wrote: false, verified: false,
            canContinue: true, ref, comment: existingPlanRecord.baseline?.comment ?? null,
            gap: existingPlanRecord.gap ?? null, primaryExecutor: primaryExecutorSummary(issueRecord, context.execution),
            assignment: publicAssignmentView(target), mergedSteps: normalizedSteps, effects: effects(),
          }
        }
      }
    }
    if (existingPlanRecord && hasUncertainWrite(existingPlanRecord)) {
      return {
        status: 'unverified', duplicate: false, wrote: false, verified: false, ref,
        reason: '当前工单存在回执未确认的计划写入，请先恢复核实后再合并参与结果。',
        primaryExecutor: primaryExecutorSummary(issueRecord, context.execution),
        assignment: publicAssignmentView(target), comment: null, effects: effects(),
      }
    }
    if (existingPlanRecord && existingPlanRecord.status === 'needs-decision') {
      return {
        status: 'needs-decision', duplicate: false, wrote: false, verified: false, ref,
        reason: '当前工单计划存在待决冲突或异常状态，请先处理后再合并参与结果。',
        primaryExecutor: primaryExecutorSummary(issueRecord, context.execution),
        assignment: publicAssignmentView(target), comment: null, effects: effects(),
      }
    }
    const trackLedger = Boolean(options.workStore && shouldTrackPlanLedger(existingPlanRecord))
    const nowStamp = () => (typeof options.now === 'function' ? options.now() : new Date()).toISOString()
    const ghOpts = {
      exec: options.exec, env: options.env ?? process.env, ghPath: options.ghPath ?? 'gh',
      repoPath, expectedLogin, originUrl: options.originUrl ?? null, ref, signal: options.signal ?? null,
    }
    const updateById = new Map(normalizedSteps.map(item => [item.id, item]))
    let syncResult = null
    let ledgerRecord = trackLedger && existingPlanRecord ? structuredClone(existingPlanRecord) : null
    const submittedAt = nowStamp()
    let activePendingEntry = null
    const basePendingList = Array.isArray(existingPlanRecord?.pendingParticipantReports) ? structuredClone(existingPlanRecord.pendingParticipantReports) : []
    for (let attempt = 0; attempt < MAX_MERGE_ATTEMPTS; attempt++) {
      let preflight
      try { preflight = await readGitHubForRecord(ghOpts) } catch (error) {
        if (options.workStore && error instanceof WorkRecordGitHubError && error.transient !== false) {
          if (existingPlanRecord && hasReliablePlanBaseline(existingPlanRecord)) {
            const seedPlan = existingPlanRecord.pendingPlan?.plan ?? existingPlanRecord.baseline.plan
            const seedIndex = indexPlanTree(seedPlan.steps)
            for (const step of normalizedSteps) {
              if (!seedIndex.has(step.id)) {
                throw new ParticipationError('PLAN_STEP_NOT_FOUND', `本地可信计划中不存在步骤：${step.id}`)
              }
            }
            const deferredPlan = clonePlanForSync(seedPlan)
            applyStepResultUpdates(deferredPlan.steps, updateById)
            rollupAncestors(deferredPlan.steps)
            const preparedDeferred = prepareIssuePlan(ref, deferredPlan)
            const baseDigest = existingPlanRecord.pendingPlan?.baseDigest ?? existingPlanRecord.baseline.comment.digest
            const basePlan = existingPlanRecord.pendingPlan?.basePlan ?? existingPlanRecord.baseline.plan
            const pendingEntry = buildPendingParticipantEntry({
              target, context, ref, sessionId, reportedByKind, receiptId, payloadDigest,
              normalizedSteps, summary, evidence, planSteps: seedPlan.steps,
              reportedAt: submittedAt, source: 'deferred', baseDigest,
            })
            existingPlanRecord.pendingPlan = { action: 'update', plan: preparedDeferred, baseDigest, basePlan }
            existingPlanRecord.pendingParticipantReports = upsertPendingParticipant(existingPlanRecord.pendingParticipantReports, pendingEntry)
            existingPlanRecord.markdown = preparedDeferred.markdown
            existingPlanRecord.digest = preparedDeferred.digest
            const deferred = deferPlanOffline(options, existingPlanRecord, nowStamp, 'GitHub 暂不可写，已暂存参与步骤结果待同步，恢复后将与外部更新三方合并。')
            return {
              status: deferred.record.status, duplicate: false, wrote: false, verified: false,
              canContinue: !deferred.escalated, ref, comment: existingPlanRecord.baseline.comment,
              gap: deferred.record.gap, primaryExecutor: primaryExecutorSummary(issueRecord, context.execution),
              assignment: publicAssignmentView(target), mergedSteps: normalizedSteps, effects: effects(),
            }
          }
          return {
            status: 'waiting', waiting: true, canContinue: false, duplicate: false, wrote: false, verified: false,
            ref, comment: null,
            gap: { code: 'requirement-unreadable', message: '首次需求或可靠计划尚未读到，GitHub 不可用时必须等待，不得盲写或丢弃参与结果。' },
            primaryExecutor: primaryExecutorSummary(issueRecord, context.execution),
            assignment: publicAssignmentView(target), effects: effects(),
          }
        }
        mapGitHubError(error)
      }
      const currentPlan = await readIssuePlan({
        ...ghOpts, reference: ref.key,
        preflight: { viewer: preflight.viewer, cleanEnv: preflight.env, issue: preflight.issue },
      })
      if (currentPlan.status === 'none') {
        throw new ParticipationError('PLAN_NOT_FOUND', '当前工单尚未建立唯一计划评论。')
      }
      if (currentPlan.status === 'ambiguous') {
        if (trackLedger) {
          ledgerRecord = ledgerRecord ?? newPlanRecord(ref, planLedgerAuth(context, reportedByKind === 'lead_summary' ? 'execution' : null), null, sessionId, nowStamp())
          finalizePlanAmbiguous(options, ledgerRecord, nowStamp, currentPlan.candidates, currentPlan.reason)
        }
        return {
          status: 'ambiguous', duplicate: false, wrote: false, verified: false, ref,
          candidates: currentPlan.candidates, reason: currentPlan.reason,
          primaryExecutor: primaryExecutorSummary(issueRecord, context.execution),
          assignment: publicAssignmentView(target), comment: null, effects: effects(),
        }
      }
      if (pinnedDigest && currentPlan.comment.digest !== pinnedDigest) {
        if (trackLedger) {
          const remotePlan = currentPlan.plan
          ledgerRecord = ledgerRecord ?? newPlanRecord(ref, planLedgerAuth(context, reportedByKind === 'lead_summary' ? 'execution' : null), null, sessionId, nowStamp())
          finalizePlanConflict(options, ledgerRecord, nowStamp, {
            comment: currentPlan.comment, remote: remotePlan, local: null, base: ledgerRecord.baseline?.plan ?? null,
            conflicts: [{ scope: 'plan', field: 'expectedCommentDigest', reason: '计划评论摘要与 expectedCommentDigest 不符。' }],
            reason: '计划评论摘要与 expectedCommentDigest 不符，未覆盖写入。',
          })
        }
        return {
          status: 'conflict', duplicate: false, wrote: false, verified: false, ref,
          comment: currentPlan.comment, reason: '计划评论摘要与 expectedCommentDigest 不符，未覆盖写入。',
          primaryExecutor: primaryExecutorSummary(issueRecord, context.execution),
          assignment: publicAssignmentView(target), effects: effects(),
        }
      }
      const nextPlan = clonePlanForSync(currentPlan.plan)
      applyStepResultUpdates(nextPlan.steps, updateById)
      rollupAncestors(nextPlan.steps)
      const preparedNextPlan = prepareIssuePlan(ref, nextPlan)
      activePendingEntry = buildPendingParticipantEntry({
        target, context, ref, sessionId, reportedByKind, receiptId, payloadDigest,
        normalizedSteps, summary, evidence, planSteps: currentPlan.plan.steps,
        reportedAt: submittedAt, source: 'write', baseDigest: currentPlan.comment.digest,
      })
      if (trackLedger) {
        ledgerRecord = ledgerRecord ?? newPlanRecord(ref, planLedgerAuth(context, reportedByKind === 'lead_summary' ? 'execution' : null), preparedNextPlan, sessionId, nowStamp())
        ledgerRecord.pendingPlan = { action: 'update', plan: preparedNextPlan, baseDigest: currentPlan.comment.digest, basePlan: currentPlan.plan }
        ledgerRecord.pendingParticipantReports = upsertPendingParticipant(basePendingList, activePendingEntry)
      }
      const writeHooks = ledgerRecord
        ? buildPlanWriteHooks({ options, record: ledgerRecord, now: nowStamp, sessionId, viewer: preflight.viewer })
        : {}
      syncResult = await syncIssuePlan({
        ...ghOpts, reference: ref.key, action: 'update', plan: nextPlan,
        expectedCommentDigest: currentPlan.comment.digest,
        preflight: { viewer: preflight.viewer, cleanEnv: preflight.env, issue: preflight.issue },
        ...writeHooks,
      })
      if (ledgerRecord && syncResult.status === 'unchanged') {
        finalizePlanVerified(options, ledgerRecord, nowStamp, sessionId, preflight.viewer, syncResult.comment, syncResult.plan)
      }
      if (syncResult.status !== 'conflict' || pinnedDigest) break
    }
    if (ledgerRecord && syncResult && !syncResult.verified) {
      if (activePendingEntry && syncResult.wrote !== true && (syncResult.status === 'conflict' || syncResult.status === 'ambiguous')) {
        const cleaned = removeExactPendingParticipant(ledgerRecord.pendingParticipantReports, activePendingEntry)
        if (cleaned.length === 0) delete ledgerRecord.pendingParticipantReports
        else ledgerRecord.pendingParticipantReports = cleaned
      }
      if (syncResult.status === 'conflict') finalizePlanConflict(options, ledgerRecord, nowStamp, syncResult)
      else if (syncResult.status === 'ambiguous') finalizePlanAmbiguous(options, ledgerRecord, nowStamp, syncResult.candidates, syncResult.reason)
    }

    if (!syncResult || !syncResult.verified) {
      return {
        status: syncResult?.status ?? 'unverified', duplicate: false, wrote: Boolean(syncResult?.wrote), verified: false, ref,
        comment: syncResult?.comment ?? null, reason: syncResult?.reason ?? null,
        primaryExecutor: primaryExecutorSummary(issueRecord, context.execution),
        assignment: publicAssignmentView(target), effects: effects(),
      }
    }

    const nowIso = (typeof options.now === 'function' ? options.now() : new Date()).toISOString()
    const entry = activePendingEntry ?? buildPendingParticipantEntry({
      target, context, ref, sessionId, reportedByKind, receiptId, payloadDigest,
      normalizedSteps, summary, evidence, planSteps: syncResult.plan?.steps ?? [],
      reportedAt: nowIso, source: 'write', baseDigest: syncResult.comment?.digest ?? null,
    })
    const updated = finalizeAssignmentReport({ store, issueRecord, assignment: target, entry: { ...entry, reportedAt: nowIso }, comment: syncResult.comment ?? null, nowIso })
    if (!updated) {
      return {
        status: target.status,
        duplicate: false,
        wrote: syncResult.wrote,
        verified: false,
        ref,
        comment: syncResult.comment ?? null,
        reason: '参与者状态已变更为等待/换人/取消，未覆盖其分配状态。',
        primaryExecutor: primaryExecutorSummary(issueRecord, context.execution),
        assignment: publicAssignmentView(target),
        effects: effects(),
      }
    }
    if (options.workStore && activePendingEntry) {
      const latestPlanRecord = readPlanSyncRecord(options, context, ref)
      if (latestPlanRecord && Array.isArray(latestPlanRecord.pendingParticipantReports)) {
        const cleaned = removeExactPendingParticipant(latestPlanRecord.pendingParticipantReports, activePendingEntry)
        if (cleaned.length !== latestPlanRecord.pendingParticipantReports.length) {
          if (cleaned.length === 0) delete latestPlanRecord.pendingParticipantReports
          else latestPlanRecord.pendingParticipantReports = cleaned
          latestPlanRecord.updatedAt = nowIso
          options.workStore.save(latestPlanRecord)
        }
      }
    }
    if (typeof options.onParticipationConfirmed === 'function') {
      await notifyParticipationConfirmed(options.onParticipationConfirmed, {
        spaceId: context.space.id,
        ref,
        comment: syncResult.comment ?? null,
        confirmed: [{
          assignmentId: updated.assignmentId,
          kind: updated.kind,
          sessionId: updated.sessionId ?? null,
          reportedBySessionId: sessionId,
          reportedByKind,
          receiptId,
          steps: structuredClone(normalizedSteps),
          commentDigest: syncResult.comment?.digest ?? null,
          commentUrl: syncResult.comment?.url ?? null,
        }],
        logger: options.logger ?? null,
      })
    } else {
      if (!hasParticipantResourceHold(updated, { exclusiveResourceStore: options.exclusiveResourceStore ?? null, issueKey: ref.key, spaceId: context.space.id })) {
        notifySlotReleased(options, { issueKey: ref.key, assignmentId: updated.assignmentId, sessionId: updated.sessionId })
      }
    }

    return {
      status: 'reported',
      duplicate: false,
      wrote: syncResult.wrote,
      verified: true,
      ref,
      comment: syncResult.comment,
      primaryExecutor: primaryExecutorSummary(issueRecord, context.execution),
      assignment: publicAssignmentView(updated),
      mergedSteps: normalizedSteps,
      effects: effects(),
    }
  })
}

function normalizeHeadPrefix(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

function headsMatch(actual, expected) {
  const a = normalizeHeadPrefix(actual)
  const e = normalizeHeadPrefix(expected)
  if (!a || !e) return false
  return a === e || (e.length >= 7 && a.startsWith(e))
}

async function verifyTakeoverSiteAndVersion(options, context, currentPlan) {
  const expectedDigest = typeof options.expectedCommentDigest === 'string' ? options.expectedCommentDigest.trim().toLowerCase() : ''
  if (!expectedDigest) {
    throw new ParticipationError('VERSION_VERIFICATION_REQUIRED', '原会话失效接任前必须提供 expectedCommentDigest 核对工单计划版本。')
  }
  if (currentPlan.comment.digest !== expectedDigest) {
    return { status: 'conflict', reason: '计划评论摘要与 expectedCommentDigest 不符，请重新核对工单后再接任。' }
  }
  const observedVersion = options.observedVersion ? sanitizeShort(options.observedVersion, 120) : ''
  const siteSummary = options.siteSummary ? sanitizeShort(options.siteSummary, 240) : ''
  const expectedHead = typeof options.expectedHead === 'string' ? options.expectedHead.trim() : ''
  const candidateWt = options.worktreePath || context.execution?.worktreePath || context.repo?.workspacePath || ''
  let worktreeFacts = null
  if (candidateWt) {
    worktreeFacts = await readWorktreeFacts({ exec: options.exec, worktreePath: candidateWt })
  }
  if (expectedHead) {
    if (!worktreeFacts?.available || !headsMatch(worktreeFacts.head, expectedHead)) {
      throw new ParticipationError('SITE_VERIFICATION_FAILED', '实际工作树 HEAD 与 expectedHead 不一致或不可读，拒绝接任。')
    }
  }
  if (!worktreeFacts?.available && !(observedVersion && siteSummary)) {
    throw new ParticipationError('SITE_VERIFICATION_REQUIRED', '接任前须核实可用工作树现场，或同时提供 observedVersion 与 siteSummary。')
  }
  return {
    status: 'ok',
    evidence: {
      commentDigest: currentPlan.comment.digest,
      observedVersion: observedVersion || null,
      siteSummary: siteSummary || null,
      worktreePath: worktreeFacts?.available ? worktreeFacts.path : null,
      head: worktreeFacts?.available ? worktreeFacts.head : null,
      branch: worktreeFacts?.available ? worktreeFacts.branch : null,
      dirtyCount: worktreeFacts?.available ? worktreeFacts.uncommitted.length : null,
    },
  }
}

/**
 * Manage one formal participant assignment:
 * - wait: park only this participant on an ordinary condition (self or lead)
 * - resume: wake/retest only this participant when condition changes, preferring original session;
 *   if original session is invalid, require issue digest + version/site checks before takeover;
 *   dispatch-failed/reported require explicit authorized:true + reason
 * - release: explicitly authorized hand-back that clears only this assignment's step owner(s)
 */
export async function managePlanParticipant(options) {
  const sessionId = requireSession(options.agent)
  const ref = parseWorkReference(options.reference)
  const policy = normalizePolicy(options.policy)
  const action = typeof options.action === 'string' ? options.action.trim() : ''
  if (!MANAGE_ACTIONS.has(action)) {
    throw new ParticipationError('INVALID_PARTICIPANT_ACTION', 'action 仅支持 wait、resume 或 release。')
  }
  const store = options.participationStore
  if (!store) throw new ParticipationError('PARTICIPATION_STORE_MISSING', '缺少参与会话台账。')

  return withIssueLock(ref.key, async () => {
    const context = managedContext(options, ref)
    const issueRecord = store.getIssue(ref.key)
    const target = resolveTargetAssignment(issueRecord, sessionId, options.assignmentId)
    if (target.kind !== 'participant') {
      throw new ParticipationError('PARTICIPATION_WAIT_UNSUPPORTED', '临时协助沿用临时子代理并由主责汇总，不支持独立等待/复测/接任。')
    }
    const nowIso = (typeof options.now === 'function' ? options.now() : new Date()).toISOString()
    const primary = primaryExecutorSummary(issueRecord, context.execution)
    const lead = resolveLeadAuth(options, ref, context, sessionId)

    const reconcileUnknown = async () => {
      if (target.status !== 'dispatch-unknown' && target.status !== 'dispatching') return false
      const probed = await probeDeliveryReceipt(options, target.sessionId, target.delivery?.requestId)
      if (!probed.found) {
        throw new ParticipationError('ASSIGNMENT_NOT_CONFIRMED', `分配 ${target.assignmentId} 的投递回执尚未核实，请先核实原回执再重试或交还。`)
      }
      target.status = 'assigned'
      target.delivery = { ...target.delivery, status: 'delivered', deliveredAt: target.delivery?.deliveredAt ?? nowIso, confirmedBy: probed.source, userSeq: probed.userSeq, error: null }
      if (target.wait?.active === true && String(target.delivery?.requestId ?? '').startsWith('hive-part-retest-')) {
        target.wait = {
          ...target.wait,
          active: false,
          resolvedAt: nowIso,
          resolvedBySessionId: target.lastResume?.bySessionId ?? sessionId,
          resolution: target.lastResume?.conditionChange || 'reconciled',
        }
      }
      issueRecord.updatedAt = nowIso
      store.saveIssue(issueRecord)
      return true
    }

    const assertDeviceWorkClear = () => {
      if (hasParticipantResourceHold(target, {
        exclusiveResourceStore: options.exclusiveResourceStore ?? null,
        issueKey: ref.key,
        spaceId: context.space.id,
        includeWaiting: action !== 'release',
      })) {
        throw new ParticipationError('PARTICIPANT_RESOURCE_ACTIVE', '参与会话仍有关联的独占资源占用、排队或未确认唤醒回执，请先处理该资源。')
      }
    }

    if (action === 'wait') {
      if (!lead && sessionId !== target.sessionId) {
        throw new ParticipationError('PARTICIPATION_ACCESS_DENIED', `会话 ${sessionId} 无权变更分配 ${target.assignmentId} 的等待状态。`)
      }
      if (!lead) verifyParticipantSession(options, context, sessionId)
      assertDeviceWorkClear()
      if (target.status === 'dispatch-failed') {
        throw new ParticipationError('ASSIGNMENT_DISPATCH_FAILED', `分配 ${target.assignmentId} 的原生交办已被拒绝，不能直接登记等待，请先授权重试或交还。`)
      }
      await reconcileUnknown()
      const condition = options.condition ? sanitizeShort(options.condition, 240) : ''
      if (!condition) throw new ParticipationError('WAIT_CONDITION_REQUIRED', '登记等待必须填写具体的 condition。')
      const version = options.version ? sanitizeShort(options.version, 120) : null
      const { currentPlan } = await readPlanContext(options, ref, lead, context)
      if (currentPlan.status === 'none') {
        throw new ParticipationError('PLAN_NOT_FOUND', '当前工单尚未建立唯一计划评论。')
      }
      if (currentPlan.status === 'ambiguous') {
        return { status: 'ambiguous', wrote: false, verified: false, delivered: false, ref, primaryExecutor: primary, assignment: publicAssignmentView(target), candidates: currentPlan.candidates, reason: currentPlan.reason, effects: effects() }
      }
      const pinnedDigest = typeof options.expectedCommentDigest === 'string' && options.expectedCommentDigest.trim() ? options.expectedCommentDigest.trim().toLowerCase() : null
      if (pinnedDigest && currentPlan.comment.digest !== pinnedDigest) {
        return { status: 'conflict', wrote: false, verified: false, delivered: false, ref, primaryExecutor: primary, assignment: publicAssignmentView(target), comment: currentPlan.comment, reason: '计划评论摘要与 expectedCommentDigest 不符。', effects: effects() }
      }
      if (target.status === 'waiting' && target.wait?.active === true
        && target.wait.condition === condition
        && (target.wait.version ?? null) === version
        && target.wait.planDigest === currentPlan.comment.digest) {
        return {
          status: 'waiting', duplicate: true, wrote: false, verified: true, delivered: false,
          ref, primaryExecutor: primary, assignment: publicAssignmentView(target), comment: currentPlan.comment, effects: effects(),
        }
      }
      assertDeviceWorkClear()
      target.wait = {
        active: true,
        condition,
        version,
        planDigest: currentPlan.comment.digest,
        commentUrl: currentPlan.comment.url ?? null,
        registeredAt: nowIso,
        registeredBySessionId: sessionId,
        previousStatus: target.status,
        resolvedAt: null,
        resolvedBySessionId: null,
        resolution: null,
      }
      const wasActive = isParticipantSessionActive(target)
      target.status = 'waiting'
      issueRecord.updatedAt = nowIso
      store.saveIssue(issueRecord)
      if (wasActive) {
        notifySlotReleased(options, { issueKey: ref.key, assignmentId: target.assignmentId, sessionId: target.sessionId })
      }
      return {
        status: 'waiting', duplicate: false, wrote: false, verified: true, delivered: false,
        ref, primaryExecutor: primary, assignment: publicAssignmentView(target), comment: currentPlan.comment, effects: effects(),
      }
    }

    // resume and release are lead-only so pauses, authorization, and capacity are respected.
    if (!lead) {
      throw new ParticipationError('PARTICIPATION_ROLE_DENIED', `会话 ${sessionId} 不是工单 ${ref.owner}/${ref.repo}#${ref.number} 的主执行者、负责人或主管，无权执行 ${action}。`)
    }
    const blocked = checkPauseOrProhibition(options, { spaceId: context.space.id, ref, policy, role: lead.role, primaryExecutor: primary })
    if (blocked) return { ...blocked, assignment: publicAssignmentView(target) }
    assertDeviceWorkClear()

    const reconciled = await reconcileUnknown()
    if (reconciled) {
      return {
        status: 'assigned', reconciled: true, duplicate: true, wrote: false, verified: true, delivered: true,
        ref, role: lead.role, primaryExecutor: primary, assignment: publicAssignmentView(target),
        reason: '原投递回执已核实送达并晋级为 assigned，未重复投递。', effects: effects(),
      }
    }

    if (action === 'release') {
      const reason = options.reason ? sanitizeShort(options.reason, 240) : ''
      if (options.authorized !== true || !reason) {
        throw new ParticipationError('RELEASE_AUTHORIZATION_REQUIRED', '交还/取消参与分配须显式传入 authorized: true 并填写 reason。')
      }
      const { ghOpts, preflight, currentPlan } = await readPlanContext(options, ref, lead, context)
      if (currentPlan.status === 'none') throw new ParticipationError('PLAN_NOT_FOUND', '当前工单尚未建立唯一计划评论。')
      if (currentPlan.status === 'ambiguous') {
        return { status: 'ambiguous', wrote: false, verified: false, delivered: false, ref, role: lead.role, primaryExecutor: primary, assignment: publicAssignmentView(target), candidates: currentPlan.candidates, reason: currentPlan.reason, effects: effects() }
      }
      const nextPlan = clonePlanForSync(currentPlan.plan)
      const ownerByStepId = new Map(target.stepIds.map(stepId => [stepId, '']))
      applyOwnerUpdates(nextPlan.steps, ownerByStepId)
      prepareIssuePlan(ref, nextPlan)
      assertDeviceWorkClear()
      const syncResult = await syncIssuePlan({
        ...ghOpts, reference: ref.key, action: 'update', plan: nextPlan,
        expectedCommentDigest: options.expectedCommentDigest ?? currentPlan.comment.digest,
        preflight: { viewer: preflight.viewer, cleanEnv: preflight.env, issue: preflight.issue },
      })
      if (!syncResult.verified) {
        return {
          status: syncResult.status, wrote: syncResult.wrote, verified: false, delivered: false,
          ref, role: lead.role, comment: syncResult.comment ?? null, reason: syncResult.reason ?? null,
          primaryExecutor: primary, assignment: publicAssignmentView(target), effects: effects(),
        }
      }
      const wasActive = isParticipantSessionActive(target)
      target.status = 'cancelled'
      target.releasedAt = nowIso
      target.releasedBySessionId = sessionId
      target.releaseReason = reason
      if (target.wait?.active === true) {
        target.wait = { ...target.wait, active: false, resolvedAt: nowIso, resolvedBySessionId: sessionId, resolution: 'released: ' + reason }
      }
      issueRecord.updatedAt = nowIso
      store.saveIssue(issueRecord)
      if (wasActive) {
        notifySlotReleased(options, { issueKey: ref.key, assignmentId: target.assignmentId, sessionId: target.sessionId })
      }
      return {
        status: 'cancelled', wrote: syncResult.wrote, verified: true, delivered: false,
        ref, role: lead.role, comment: syncResult.comment, primaryExecutor: primary,
        assignment: publicAssignmentView(target), effects: effects(),
      }
    }

    // action === 'resume'
    const conditionChange = sanitizeShort(options.conditionChange ?? options.resolution ?? '', 240)
    const reason = sanitizeShort(options.reason ?? conditionChange, 240)
    const observedVersion = options.observedVersion ? sanitizeShort(options.observedVersion, 120) : ''
    const { ghOpts, preflight, currentPlan } = await readPlanContext(options, ref, lead, context)
    if (currentPlan.status === 'none') throw new ParticipationError('PLAN_NOT_FOUND', '当前工单尚未建立唯一计划评论。')
    if (currentPlan.status === 'ambiguous') {
      return { status: 'ambiguous', wrote: false, verified: false, delivered: false, ref, role: lead.role, primaryExecutor: primary, assignment: publicAssignmentView(target), candidates: currentPlan.candidates, reason: currentPlan.reason, effects: effects() }
    }

    if (target.status === 'waiting') {
      const planChanged = Boolean(target.wait?.planDigest) && currentPlan.comment.digest !== target.wait.planDigest
      const versionChanged = Boolean(observedVersion) && observedVersion !== (target.wait?.version ?? '')
      if (!conditionChange && !planChanged && !versionChanged) {
        return {
          status: 'waiting', duplicate: false, wrote: false, verified: false, delivered: false,
          ref, role: lead.role, comment: currentPlan.comment, primaryExecutor: primary,
          assignment: publicAssignmentView(target), reason: '等待条件未变化，未重复唤醒参与者。', effects: effects(),
        }
      }
    } else if (target.status === 'reported') {
      if (options.authorized !== true || !reason) {
        throw new ParticipationError('ASSIGNMENT_ALREADY_REPORTED', `分配 ${target.assignmentId} 已回报，如需复测须显式传入 authorized: true 并说明原因。`)
      }
    } else if (target.status === 'dispatch-failed') {
      if (options.authorized !== true || !reason) {
        throw new ParticipationError('ASSIGNMENT_DISPATCH_FAILED', `分配 ${target.assignmentId} 的原生交办已被拒绝，须显式传入 authorized: true 并说明原因后才能安全重试或交还。`)
      }
    } else if (target.status === 'assigned') {
      const sameKey = digestJson({ assignmentId: target.assignmentId, planDigest: currentPlan.comment.digest, conditionChange, observedVersion })
      if (target.lastResume?.resumeKey === sameKey) {
        return {
          status: 'assigned', duplicate: true, wrote: false, verified: true, delivered: true,
          ref, role: lead.role, comment: currentPlan.comment, primaryExecutor: primary,
          assignment: publicAssignmentView(target), effects: effects(),
        }
      }
      if (options.authorized !== true || !reason) {
        throw new ParticipationError('ASSIGNMENT_ALREADY_ACTIVE', `分配 ${target.assignmentId} 当前已处于 active/assigned 状态，不能重复唤醒。`)
      }
    }

    const replacementSessionId = typeof options.replacementSessionId === 'string' && options.replacementSessionId.trim()
      ? options.replacementSessionId.trim()
      : null
    let originalInvalidError = null
    try {
      verifyParticipantSession(options, context, target.sessionId)
    } catch (error) {
      if (error instanceof ParticipationError && SESSION_LOST_CODES.has(error.code)) {
        originalInvalidError = error
      } else {
        throw error
      }
    }

    if (!originalInvalidError) {
      if (replacementSessionId && replacementSessionId !== target.sessionId) {
        throw new ParticipationError('ORIGINAL_SESSION_STILL_VALID', `原参与会话 ${target.sessionId} 仍有效，优先接续原会话，不允许随意更换。`)
      }
      if (typeof options.sessionController?.prompt !== 'function') {
        throw new ParticipationError('PARTICIPATION_DELIVERY_UNAVAILABLE', '宿主缺少原生 sessionController.prompt 投递能力，未唤醒参与会话。')
      }
      const capBlock = await checkDispatchCapacity(options, {
        kind: 'participant', issueKey: ref.key, spaceId: context.space.id,
        sessionId: target.sessionId, assignmentId: target.assignmentId, action: 'resume', stepIds: target.stepIds,
      })
      if (capBlock) {
        return {
          status: 'capacity-blocked', wrote: false, verified: false, delivered: false,
          ref, role: lead.role, gap: capBlock, primaryExecutor: primary,
          assignment: publicAssignmentView(target), effects: effects(),
        }
      }
      // Synchronously re-check pause and real capacity right before holding the seat (no await in between).
      assertDeviceWorkClear()
      const postGate = preAcquireGate(options, target, { ref, context, leadSessionId: sessionId, action: 'resume' })
      if (!postGate.allowed) {
        return {
          status: postGate.reason === 'paused' ? 'paused' : 'capacity-blocked',
          wrote: false, verified: false, delivered: false,
          ref, role: lead.role, gap: { code: postGate.code, message: postGate.message },
          primaryExecutor: primary, assignment: publicAssignmentView(target), effects: effects(),
        }
      }
      const nextSeq = (Number.isSafeInteger(target.retestSeq) ? target.retestSeq : 0) + 1
      const requestId = 'hive-part-retest-' + target.assignmentId + '-' + nextSeq
      const resumeKey = digestJson({ assignmentId: target.assignmentId, planDigest: currentPlan.comment.digest, conditionChange, observedVersion })
      appendDeliveryHistory(target)
      target.retestSeq = nextSeq
      target.status = 'dispatching'
      target.delivery = { requestId, status: 'pending', deliveredAt: null, confirmedBy: null, userSeq: null, error: null }
      target.lastResume = { resumeKey, seq: nextSeq, at: nowIso, bySessionId: sessionId, conditionChange: conditionChange || reason, observedVersion: observedVersion || null, planDigest: currentPlan.comment.digest }
      issueRecord.updatedAt = nowIso
      store.saveIssue(issueRecord)

      const outcome = await deliverAssignment(options, {
        assignment: target, ref, context, leadSessionId: sessionId, leadRole: lead.role,
        planCommentUrl: currentPlan.comment.url ?? null, nowIso, requestId,
        action: 'resume-retest',
        retestContext: {
          retestSeq: nextSeq,
          waitCondition: target.wait?.condition ?? null,
          conditionChange: conditionChange || reason,
          observedVersion: observedVersion || null,
        },
      })
      target.status = outcome.status
      target.delivery = outcome.delivery
      if (outcome.status === 'assigned' && target.wait?.active === true) {
        target.wait = {
          ...target.wait,
          active: false,
          resolvedAt: nowIso,
          resolvedBySessionId: sessionId,
          resolution: conditionChange || (currentPlan.comment.digest !== target.wait.planDigest ? 'plan-changed' : 'version-changed'),
        }
      }
      issueRecord.updatedAt = nowIso
      store.saveIssue(issueRecord)
      if (outcome.status === 'dispatch-failed') {
        notifySlotReleased(options, { issueKey: ref.key, assignmentId: target.assignmentId, sessionId: target.sessionId })
      }
      return {
        status: outcome.status, duplicate: false, takeover: false, wrote: false,
        verified: outcome.status === 'assigned', delivered: outcome.status === 'assigned',
        ref, role: lead.role, comment: currentPlan.comment, primaryExecutor: primary,
        assignment: publicAssignmentView(target), effects: effects(),
      }
    }

    // Original session is invalid -> require verified replacement takeover
    if (!replacementSessionId) {
      return {
        status: 'session-invalid', wrote: false, verified: false, delivered: false,
        ref, role: lead.role, originalSessionId: target.sessionId,
        originalSessionError: originalInvalidError.code,
        requiredChecks: ['replacementSessionId', 'expectedCommentDigest', 'observedVersion', 'worktreeCheck'],
        reason: originalInvalidError.message,
        primaryExecutor: primary, assignment: publicAssignmentView(target), effects: effects(),
      }
    }
    if (replacementSessionId === target.sessionId) {
      throw originalInvalidError
    }
    const verifiedReplacement = verifyParticipantSession(options, context, replacementSessionId)
    if (typeof options.sessionController?.prompt !== 'function') {
      throw new ParticipationError('PARTICIPATION_DELIVERY_UNAVAILABLE', '宿主缺少原生 sessionController.prompt 投递能力，未登记接任。')
    }
    const siteCheck = await verifyTakeoverSiteAndVersion(options, context, currentPlan)
    if (siteCheck.status === 'conflict') {
      return {
        status: 'conflict', wrote: false, verified: false, delivered: false,
        ref, role: lead.role, comment: currentPlan.comment, reason: siteCheck.reason,
        primaryExecutor: primary, assignment: publicAssignmentView(target), effects: effects(),
      }
    }

    const newLabel = options.label ? sanitizeShort(options.label, 48) : target.label
    const newApps = options.apps !== undefined ? normalizeApps(options.apps) : [...(target.apps ?? [])]
    const newContextMode = options.contextMode ? String(options.contextMode).trim() : target.contextMode
    if (!CONTEXT_MODES.has(newContextMode)) throw new ParticipationError('INVALID_CONTEXT_MODE', 'contextMode 仅支持 isolated 或 continuous_cross_app。')
    const newContinuityReason = options.continuityReason ? sanitizeShort(options.continuityReason, 240) : (target.continuityReason ?? null)
    const newAssignmentId = 'pa-' + randomBytes(8).toString('hex')
    const newAssignment = {
      assignmentId: newAssignmentId,
      sessionId: replacementSessionId,
      workspaceId: verifiedReplacement.workspaceId,
      summaryOwnerSessionId: null,
      label: newLabel,
      kind: 'participant',
      stepIds: [...target.stepIds],
      apps: newApps,
      contextMode: newContextMode,
      continuityReason: newContinuityReason,
      assignedBySessionId: sessionId,
      assignedByRole: lead.role,
      assignedAt: nowIso,
      status: 'dispatching',
      delivery: { requestId: 'hive-part-' + newAssignmentId, status: 'pending', deliveredAt: null, confirmedBy: null, userSeq: null, error: null },
      receipts: {},
      lastReport: null,
      replacesAssignmentId: target.assignmentId,
      originalSessionId: target.sessionId,
      takeoverEvidence: { ...siteCheck.evidence, verifiedAt: nowIso },
    }
    const otherActive = issueRecord.assignments.filter(a => a.status !== 'cancelled' && a.assignmentId !== target.assignmentId)
    validateCrossAssignmentRules(otherActive, [newAssignment], indexPlanTree(currentPlan.plan.steps))

    const capBlock = await checkDispatchCapacity(options, {
      kind: 'participant', issueKey: ref.key, spaceId: context.space.id,
      sessionId: replacementSessionId, assignmentId: newAssignmentId, action: 'takeover-retest', stepIds: newAssignment.stepIds,
    })
    if (capBlock) {
      return {
        status: 'capacity-blocked', wrote: false, verified: false, delivered: false,
        ref, role: lead.role, gap: capBlock, primaryExecutor: primary,
        assignment: publicAssignmentView(target), effects: effects(),
      }
    }
    const preSyncGate = preAcquireGate(options, newAssignment, { ref, context, leadSessionId: sessionId, action: 'takeover-retest' })
    if (!preSyncGate.allowed) {
      return {
        status: preSyncGate.reason === 'paused' ? 'paused' : 'capacity-blocked',
        wrote: false, verified: false, delivered: false,
        ref, role: lead.role, gap: { code: preSyncGate.code, message: preSyncGate.message },
        primaryExecutor: primary, assignment: publicAssignmentView(target), effects: effects(),
      }
    }

    const nextPlan = clonePlanForSync(currentPlan.plan)
    const ownerLabel = formatOwnerLabel(newAssignment.label, 'participant')
    applyOwnerUpdates(nextPlan.steps, new Map(newAssignment.stepIds.map(stepId => [stepId, ownerLabel])))
    prepareIssuePlan(ref, nextPlan)
    const syncResult = await syncIssuePlan({
      ...ghOpts, reference: ref.key, action: 'update', plan: nextPlan,
      expectedCommentDigest: currentPlan.comment.digest,
      preflight: { viewer: preflight.viewer, cleanEnv: preflight.env, issue: preflight.issue },
    })
    if (!syncResult.verified) {
      return {
        status: syncResult.status, wrote: syncResult.wrote, verified: false, delivered: false,
        ref, role: lead.role, comment: syncResult.comment ?? null, reason: syncResult.reason ?? null,
        primaryExecutor: primary, assignment: publicAssignmentView(target), effects: effects(),
      }
    }

    // Synchronously re-check pause and real capacity after await syncIssuePlan (no await before saveIssue).
    const postSyncGate = preAcquireGate(options, newAssignment, { ref, context, leadSessionId: sessionId, action: 'takeover-retest' })
    if (!postSyncGate.allowed) {
      return {
        status: postSyncGate.reason === 'paused' ? 'paused' : 'capacity-blocked',
        wrote: syncResult.wrote, verified: false, delivered: false,
        ref, role: lead.role, comment: syncResult.comment ?? null,
        gap: { code: postSyncGate.code, message: postSyncGate.message },
        primaryExecutor: primary, assignment: publicAssignmentView(target), effects: effects(),
      }
    }

    const prevTargetStatus = target.status
    const prevTargetSessionId = target.sessionId
    target.status = 'cancelled'
    target.replacedByAssignmentId = newAssignmentId
    target.replacedAt = nowIso
    target.replaceReason = conditionChange || reason || originalInvalidError.code
    target.originalSessionInvalidCode = originalInvalidError.code
    if (target.wait?.active === true) {
      target.wait = { ...target.wait, active: false, resolvedAt: nowIso, resolvedBySessionId: sessionId, resolution: 'session-replaced' }
    }
    issueRecord.assignments.push(newAssignment)
    issueRecord.updatedAt = nowIso
    store.saveIssue(issueRecord)

    const outcome = await deliverAssignment(options, {
      assignment: newAssignment, ref, context, leadSessionId: sessionId, leadRole: lead.role,
      planCommentUrl: syncResult.comment?.url ?? null, nowIso,
      action: 'takeover-retest',
      retestContext: {
        replacesAssignmentId: target.assignmentId,
        originalSessionId: target.sessionId,
        conditionChange: conditionChange || reason || null,
        observedVersion: siteCheck.evidence.observedVersion,
        takeoverEvidence: newAssignment.takeoverEvidence,
      },
    })
    const saved = issueRecord.assignments.find(a => a.assignmentId === newAssignmentId)
    saved.status = outcome.status
    saved.delivery = outcome.delivery
    issueRecord.updatedAt = nowIso
    store.saveIssue(issueRecord)
    if (outcome.status === 'dispatch-failed') {
      notifySlotReleased(options, { issueKey: ref.key, assignmentId: newAssignmentId, sessionId: replacementSessionId })
    }
    if (isParticipantSessionActive({ kind: 'participant', status: prevTargetStatus }) && prevTargetSessionId !== replacementSessionId) {
      notifySlotReleased(options, { issueKey: ref.key, assignmentId: target.assignmentId, sessionId: prevTargetSessionId })
    }

    return {
      status: outcome.status, duplicate: false, takeover: true,
      originalSessionId: target.sessionId, replacesAssignmentId: target.assignmentId,
      wrote: syncResult.wrote, verified: outcome.status === 'assigned', delivered: outcome.status === 'assigned',
      ref, role: lead.role, comment: syncResult.comment, primaryExecutor: primary,
      assignment: publicAssignmentView(saved), effects: effects(),
    }
  })
}

/** Read-only reconciliation of primary responsibility, participant scopes and merged plan results. */
export async function inspectPlanParticipation(options) {
  const sessionId = requireSession(options.agent)
  const ref = parseWorkReference(options.reference)
  const store = options.participationStore
  if (!store) throw new ParticipationError('PARTICIPATION_STORE_MISSING', '缺少参与会话台账。')
  const context = managedContext(options, ref)
  const issueRecord = store.getIssue(ref.key)
  const lead = resolveLeadAuth(options, ref, context, sessionId)
  const isParticipant = Boolean(issueRecord?.assignments?.some(a => a.status !== 'cancelled' && a.kind === 'participant' && a.sessionId === sessionId))
  if (!lead && !isParticipant) {
    throw new ParticipationError('PARTICIPATION_ACCESS_DENIED', `会话 ${sessionId} 未绑定为工单 ${ref.owner}/${ref.repo}#${ref.number} 的主责或参与会话，无权核对。`)
  }
  const ghOpts = {
    exec: options.exec, env: options.env ?? process.env, ghPath: options.ghPath ?? 'gh',
    repoPath: lead?.repoPath ?? context.repo.workspacePath,
    expectedLogin: lead?.expectedLogin ?? context.account.login,
    originUrl: options.originUrl ?? null, ref, signal: options.signal ?? null,
  }
  let loaded
  try { loaded = await readIssueWithViewer(ghOpts) } catch (error) { mapGitHubError(error) }
  const planResult = await readIssuePlan({
    ...ghOpts, reference: ref.key,
    preflight: { viewer: loaded.viewer, cleanEnv: loaded.env, issue: loaded.issue },
  })
  const planIndex = planResult.plan ? indexPlanTree(planResult.plan.steps) : new Map()
  const activeAssignments = (issueRecord?.assignments ?? []).filter(a => a.status !== 'cancelled')
  const missingResults = []
  let allReported = activeAssignments.length > 0
  let allCompleted = activeAssignments.length > 0
  const assignments = activeAssignments.map(a => {
    const reportedById = new Map((a.lastReport?.steps ?? []).map(s => [s.id, s.status]))
    const liveSteps = a.stepIds.map(stepId => {
      const live = planIndex.get(stepId)?.node ?? null
      const reportedStatus = reportedById.get(stepId) ?? null
      const reported = reportedStatus !== null
      if (!reported) { missingResults.push(stepId); allReported = false }
      if (!live || live.status !== 'completed') allCompleted = false
      return { id: stepId, planStatus: live?.status ?? null, owner: live?.owner ?? null, reportedStatus, reported }
    })
    return { ...publicAssignmentView(a), liveSteps }
  })
  return {
    status: planResult.status,
    wrote: false,
    ref,
    comment: planResult.comment,
    primaryExecutor: primaryExecutorSummary(issueRecord, context.execution),
    hasTemporaryHelpers: activeAssignments.some(a => a.kind === 'temporary_helper'),
    hasContinuousCrossApp: activeAssignments.some(a => a.contextMode === 'continuous_cross_app'),
    allAssignedStepsReported: allReported,
    allAssignedStepsCompleted: allCompleted,
    missingResults,
    assignments,
    effects: effects(),
  }
}

export function renderParticipationResult(value) {
  const refKey = value?.ref ? `${value.ref.owner}/${value.ref.repo}#${value.ref.number}` : ''
  const lines = [`参与协作状态：${value?.status ?? '未知'}（${refKey}）`]
  if (value?.primaryExecutor) {
    lines.push(`主执行者：${value.primaryExecutor.sessionId ?? '未分配'}（未转交：${value.primaryExecutor.transferred === false ? '是' : '否'}）`)
  }
  if (Array.isArray(value?.assignments) && value.assignments.length) {
    for (const a of value.assignments) {
      const kindText = a.kind === 'temporary_helper' ? '临时协助·主责汇总' : '正式参与'
      const ctxText = a.contextMode === 'continuous_cross_app' ? `跨应用连续:${a.continuityReason}` : '隔离上下文'
      const deliveryText = a.delivery?.status ? ` 投递: ${a.delivery.status}` : ''
      const waitText = a.wait?.active ? ` 等待: ${a.wait.condition}` : ''
      const replaceText = a.replacesAssignmentId ? ` 接替: ${a.replacesAssignmentId}` : ''
      lines.push(`- ${a.assignmentId} ${a.label} [${kindText} / ${ctxText}] 步骤: ${a.stepIds.join(', ')} 状态: ${a.status}${deliveryText}${waitText}${replaceText}`)
    }
  }
  if (value?.assignment) {
    const a = value.assignment
    const waitText = a.wait?.active ? ` 等待: ${a.wait.condition}` : ''
    const replaceText = a.replacesAssignmentId ? ` 接替: ${a.replacesAssignmentId}` : ''
    lines.push(`- ${a.assignmentId} ${a.label} 步骤: ${a.stepIds.join(', ')} 状态: ${a.status}${waitText}${replaceText}`)
  }
  if (Array.isArray(value?.missingResults) && value.missingResults.length) {
    lines.push(`待回报步骤：${value.missingResults.join(', ')}`)
  }
  if (value?.gap?.message) lines.push(`阻断：${value.gap.message}`)
  if (value?.reason) lines.push(`说明：${value.reason}`)
  if (value?.comment?.url) lines.push(`计划评论：${value.comment.url}`)
  return lines.join('\n')
}

export { PLAN_STATES, PARTICIPATION_MARKER }
