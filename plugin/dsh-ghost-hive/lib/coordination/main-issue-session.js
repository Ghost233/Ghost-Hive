// Scoped per-coordination-main-issue native sessions (#334).
//
// Preserves the single space manager (space.managerSessionId / intake.mainSessionId)
// and existing approvals/final-acceptance duties. A root issue's optional
// `coordinationSession` binds one real native session in the coordination workspace
// to that single root (and its own children), with append-only retirement history.
// Without `coordinationSession`, every existing single-manager path behaves unchanged.

import { matchesBinding } from '../workspace.js'
import { spaceLifecycleOf } from '../store.js'

const nonEmpty = value => typeof value === 'string' && value.trim() !== ''

export class MainIssueSessionError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'MainIssueSessionError'
    this.code = code
  }
}

export function rootKeyOfRecord(record) {
  if (!record || typeof record !== 'object') return null
  if (nonEmpty(record.repoKey) && Number.isSafeInteger(record.number) && record.number > 0) {
    return `${record.repoKey}#${record.number}`
  }
  return null
}

export function isMainIssueRoot(record) {
  if (!record || typeof record !== 'object') return false
  if (record.standalone) return false
  if (nonEmpty(record.parentKey)) return false
  return record.role === 'root' || Boolean(record.plan)
}

/** Validate persisted `coordinationSession` metadata on a root intake record. */
export function validateCoordinationSession(value) {
  if (value === undefined || value === null) return
  if (typeof value !== 'object' || Array.isArray(value)
    || value.version !== 1
    || !nonEmpty(value.sessionId)
    || !nonEmpty(value.workspaceId)
    || !Number.isSafeInteger(value.generation) || value.generation < 1
    || !['active', 'guidance-pending'].includes(value.status)
    || !nonEmpty(value.openedAt)
    || !nonEmpty(value.updatedAt)
    || !Array.isArray(value.history)) {
    throw new Error('dsh-ghost-hive: invalid intake coordinationSession')
  }
  for (const entry of value.history) {
    if (!entry || typeof entry !== 'object'
      || !nonEmpty(entry.sessionId)
      || !Number.isSafeInteger(entry.generation) || entry.generation < 1
      || !nonEmpty(entry.replacedAt)) {
      throw new Error('dsh-ghost-hive: invalid intake coordinationSession history entry')
    }
  }
}

/** Return the active bound coordination session ID for a root record, or null. */
export function activeCoordinationSessionId(record) {
  if (!isMainIssueRoot(record)) return null
  const cs = record?.coordinationSession
  if (!cs || cs.version !== 1 || !nonEmpty(cs.sessionId)) return null
  return cs.sessionId.trim()
}

/** True when sessionId previously held this root's coordination session and was replaced. */
export function isRetiredCoordinationSession(record, sessionId) {
  if (!nonEmpty(sessionId)) return false
  const target = sessionId.trim()
  const cs = record?.coordinationSession
  if (!cs || !Array.isArray(cs.history)) return false
  if (activeCoordinationSessionId(record) === target) return false
  return cs.history.some(entry => entry?.sessionId === target)
}

/** Read-only projection exposed on taskDetail and board rows. */
export function summarizeCoordinationSession(record, allIntakes = []) {
  if (!record || record.standalone) return null
  const root = resolveRootForIntake(record, allIntakes)
  if (!root || !isMainIssueRoot(root) || !root.coordinationSession?.sessionId) return null
  const cs = root.coordinationSession
  return {
    rootKey: rootKeyOfRecord(root),
    sessionId: cs.sessionId,
    workspaceId: cs.workspaceId,
    generation: cs.generation,
    status: cs.status,
    openedAt: cs.openedAt,
    updatedAt: cs.updatedAt,
    inherited: root.id !== record?.id,
    previousSessions: Array.isArray(cs.history)
      ? cs.history.map(item => ({ sessionId: item.sessionId, generation: item.generation, replacedAt: item.replacedAt, reason: item.reason ?? null }))
      : [],
  }
}

/** Same-space owning root lookup for a root or child intake record. */
export function resolveRootForIntake(intake, intakes = []) {
  if (!intake || typeof intake !== 'object') return null
  if (!nonEmpty(intake.parentKey)) return intake
  const list = Array.isArray(intakes) ? intakes : []
  return list.find(item =>
    item && item.spaceId === intake.spaceId && rootKeyOfRecord(item) === intake.parentKey,
  ) ?? null
}

/**
 * Resolve feedback/joint recipient for one intake record:
 * - If its same-space owning root has an active `coordinationSession`, route there.
 * - Otherwise keep the existing space-manager fallback unchanged.
 */
export function resolveCoordinationRecipientForIntake({ space, intake, intakes = [], fallback = null }) {
  const root = resolveRootForIntake(intake, intakes)
  const coordSessionId = activeCoordinationSessionId(root)
  if (coordSessionId) {
    return {
      sessionId: coordSessionId,
      route: 'main-issue-session',
      rootKey: rootKeyOfRecord(root),
      coordinationGeneration: root.coordinationSession.generation,
    }
  }
  const spaceManager = nonEmpty(space?.managerSessionId) ? space.managerSessionId.trim() : null
  const recorded = (Array.isArray(intakes) ? intakes : [])
    .find(item => item?.spaceId === space?.id && nonEmpty(item?.mainSessionId))?.mainSessionId?.trim() ?? null
  const parentMain = nonEmpty(root?.mainSessionId) ? root.mainSessionId.trim() : null
  const target = spaceManager ?? parentMain ?? recorded ?? (nonEmpty(fallback) ? fallback.trim() : null)
  return {
    sessionId: target,
    route: 'manager',
    rootKey: rootKeyOfRecord(root),
    coordinationGeneration: null,
  }
}

/**
 * Verify whether a bound coordination session is still present in the space's
 * primary coordination workspace and not archived.
 */
export function isSessionArchived(workspaceRegistry, sessionId) {
  if (!workspaceRegistry || !nonEmpty(sessionId)) return false
  const archived = workspaceRegistry.archivedSessionIds
  const target = sessionId.trim()
  return archived instanceof Set ? archived.has(target) : Array.isArray(archived) && archived.includes(target)
}

/** Classify a session's active and retired main-issue bindings within one space. */
export function coordinationSessionRolesInSpace(intakes, spaceId, sessionId) {
  const activeRoots = []
  const retiredRoots = []
  if (!nonEmpty(spaceId) || !nonEmpty(sessionId)) return { activeRoots, retiredRoots }
  const target = sessionId.trim()
  for (const item of Array.isArray(intakes) ? intakes : []) {
    if (!item || item.spaceId !== spaceId || !isMainIssueRoot(item)) continue
    if (activeCoordinationSessionId(item) === target) activeRoots.push(item)
    else if (isRetiredCoordinationSession(item, target)) retiredRoots.push(item)
  }
  return { activeRoots, retiredRoots }
}

export function isCoordinationSessionUsable(space, sessionId, workspaceRegistry) {
  if (!space || !nonEmpty(sessionId) || !workspaceRegistry) return false
  return Boolean(primaryWorkspaceFor(space, workspaceRegistry, sessionId.trim()))
    && !isSessionArchived(workspaceRegistry, sessionId)
}

/**
 * Resolve a key-reporting target for `joint-ready` events: routes to the root's
 * active coordination session when bound inside the coordination workspace,
 * falling back to the single space manager resolver otherwise.
 */
export function resolveJointReadyTarget({ space, candidate, intakes = [], workspaceRegistry = null, fallback }) {
  if (space && spaceLifecycleOf(space) === 'active' && candidate?.mainKey && Number.isSafeInteger(candidate?.mainNumber)) {
    const root = (Array.isArray(intakes) ? intakes : []).find(item =>
      item && item.spaceId === space.id && item.repoKey === candidate.mainKey && item.number === candidate.mainNumber && isMainIssueRoot(item))
    const sessionId = activeCoordinationSessionId(root)
    if (sessionId && workspaceRegistry && isCoordinationSessionUsable(space, sessionId, workspaceRegistry)) {
      const primary = space.multiRepoMode ? space.coordinationRepo : space.repo
      return { ok: true, sessionId, workspaceId: primary.workspaceId, route: 'main-issue-session', rootKey: rootKeyOfRecord(root) }
    }
  }
  return fallback()
}

function assertNativeRootActor(agent) {
  const header = agent?.session?.header ?? agent?.header ?? null
  if (header && (header.origin === 'subagent' || header.parentSession || (header.delegationDepth ?? 0) > 0)) {
    throw new MainIssueSessionError('MAIN_SESSION_REQUIRED', '请在原生主会话中操作，子代理或侧会话不能行使主单会话权限。')
  }
}

function callerIdOf(agent) {
  if (nonEmpty(agent?.id)) return agent.id.trim()
  if (nonEmpty(agent?.session?.id)) return agent.session.id.trim()
  return ''
}

function primaryWorkspaceFor(space, workspaceRegistry, sessionId) {
  const primary = space?.multiRepoMode ? space?.coordinationRepo : space?.repo
  if (!primary || !workspaceRegistry) return null
  const list = typeof workspaceRegistry.list === 'function' ? workspaceRegistry.list() : []
  const workspace = workspaceRegistry.get?.(primary.workspaceId)
    ?? (Array.isArray(list) ? list : []).find(item => item?.id === primary.workspaceId)
    ?? null
  if (!workspace || !Array.isArray(workspace.sessionIds) || !workspace.sessionIds.includes(sessionId)) return null
  if (!matchesBinding(workspaceRegistry, workspace, primary)) return null
  return workspace
}

/**
 * Authorize a scoped coordination action on ONE root (or its direct children):
 * - Single current space manager keeps full authority across all roots.
 * - Root's active coordinationSession is authorized ONLY for its own root and
 *   its own children; retired sessions, other roots, repo owners, execution
 *   sessions, subagents and wrong workspaces are refused.
 */
export function assertMainIssueSessionAuthorized({ space, rootIntake, targetIntake = rootIntake, agent, workspaceRegistry, intakeStore = null }) {
  if (!space || !nonEmpty(space.id)) throw new MainIssueSessionError('SPACE_REQUIRED', '缺少项目空间，无法核验主单会话权限。')
  if (!rootIntake || !isMainIssueRoot(rootIntake) || rootIntake.spaceId !== space.id) {
    throw new MainIssueSessionError('MAIN_ISSUE_REQUIRED', '仅支持对当前空间内的协调主单核验主单会话权限。')
  }
  assertNativeRootActor(agent)
  const caller = callerIdOf(agent)
  if (!caller) throw new MainIssueSessionError('SESSION_REQUIRED', '必须从真实原生会话调用；缺少会话身份，零写入。')
  const rootKey = rootKeyOfRecord(rootIntake)
  const target = targetIntake ?? rootIntake
  if (target.spaceId !== space.id || (target.id !== rootIntake.id && rootKeyOfRecord(target) !== rootKey && target.parentKey !== rootKey)) {
    throw new MainIssueSessionError('MAIN_ISSUE_SCOPE_FORBIDDEN', `目标工单不属于主单 ${rootKey} 的管理范围，拒绝越权操作。`)
  }
  if (!primaryWorkspaceFor(space, workspaceRegistry, caller)) {
    throw new MainIssueSessionError('WORKSPACE_MISMATCH', `会话 ${caller} 不属于空间「${space.name}」的协调工作区，拒绝操作。`)
  }
  if (isSessionArchived(workspaceRegistry, caller)) {
    throw new MainIssueSessionError('MAIN_ISSUE_SESSION_ARCHIVED', `会话 ${caller} 已归档，拒绝继续操作。`)
  }
  // Single space manager retains authority across all main issues.
  const spaceManager = nonEmpty(space.managerSessionId) ? space.managerSessionId.trim() : null
  let fallbackManager = spaceManager
  if (!fallbackManager && typeof intakeStore?.listTakeovers === 'function') {
    const claims = new Set(intakeStore.listTakeovers()
      .filter(record => record?.spaceId === space.id && nonEmpty(record?.mainSessionId))
      .map(record => record.mainSessionId.trim()))
    if (claims.size === 1) [fallbackManager] = claims
  }
  if (fallbackManager && caller === fallbackManager) {
    return { kind: 'manager', spaceId: space.id, rootKey, managerSessionId: caller }
  }
  if (isRetiredCoordinationSession(rootIntake, caller)) {
    throw new MainIssueSessionError('MAIN_ISSUE_SESSION_RETIRED', `会话 ${caller} 已从主单 ${rootKey} 更换停用，拒绝继续操作。`)
  }
  const active = activeCoordinationSessionId(rootIntake)
  if (!active || caller !== active) {
    throw new MainIssueSessionError('MAIN_ISSUE_SESSION_MISMATCH', `会话 ${caller} 不是主单 ${rootKey} 的现任主单会话（现任：${active ?? '未绑定'}），也不是空间主管，拒绝操作。`)
  }
  return {
    kind: 'main-issue-session',
    spaceId: space.id,
    rootKey,
    sessionId: caller,
    generation: rootIntake.coordinationSession.generation,
    managerSessionId: fallbackManager ?? null,
  }
}

export function mainIssueSessionGuidance({ spaceId, rootKey, title = '', managerSessionId = null }) {
  const label = title ? `${rootKey}（${title}）` : rootKey
  return [
    `你是 Ghost Hive 协调主单会话，空间 ID ${spaceId}，仅负责主单 ${label} 及其下属子单。`,
    `本会话权限限定在本主单范围内：不得调整或越权操作其他主单；不得替代空间主管进行最终验收、正式合入、关单或主管交接。`,
    `现任空间主管会话：${managerSessionId ?? '尚未登记'}；跨仓或跨需求无法解决的冲突交由空间主管处理。`,
    `共享逻辑分工由仓库负责人统一协调，结论写在负责修改的 Issue；子单反馈与联验结果会路由回本主单。普通评论不改变业务要求或授予新权限。`,
    `更换会话或遗漏提醒后，请以原单正文、唯一计划评论和实际代码为准恢复分工，不要依赖口头记忆或重复派发。`,
  ].join('\n')
}
