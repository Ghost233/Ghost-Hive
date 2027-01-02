import { allSpaceRepos, repositoryKey } from '../multi-repo.js'
import { matchesBinding } from '../workspace.js'
import { nativeWorkQueue } from '../reuse/executor-reuse.js'
import { assertMainIssueSessionAuthorized } from '../coordination/main-issue-session.js'

export class OwnerIntegrationAuthorityError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'OwnerIntegrationAuthorityError'
    this.code = code
  }
}

/** Native session identity on both DSH agent shapes used by the plugin. */
export function callerSessionId(agent) {
  if (typeof agent?.id === 'string' && agent.id.trim() !== '') return agent.id.trim()
  if (typeof agent?.session?.id === 'string' && agent.session.id.trim() !== '') return agent.session.id.trim()
  return ''
}

/** Owner/manager authority belongs only to native main sessions, never delegated subagents or side sessions. */
function assertMainSessionActor(agent) {
  const header = agent?.session?.header ?? agent?.header ?? null
  if (header && (header.origin === 'subagent' || header.parentSession || (header.delegationDepth ?? 0) > 0)) {
    throw new OwnerIntegrationAuthorityError('MAIN_SESSION_REQUIRED', '请在原生主会话中操作，子代理或侧会话不能行使负责人或主管权限。')
  }
}

function hasQueuedWork(value) {
  if (value === undefined || value === null || value === false) return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'number') return value > 0
  if (typeof value === 'string') return value.trim() !== ''
  if (typeof value === 'object') {
    if (typeof value.length === 'number') return value.length > 0
    return Object.keys(value).length > 0
  }
  return Boolean(value)
}

function listWorkspaces(workspaceRegistry) {
  if (!workspaceRegistry || typeof workspaceRegistry.list !== 'function') return []
  const rows = workspaceRegistry.list()
  return Array.isArray(rows) ? rows : []
}

function primaryBinding(space) {
  return space?.multiRepoMode ? space?.coordinationRepo : space?.repo
}

function findBoundWorkspace(workspaceRegistry, sessionId, primary) {
  if (!primary) return null
  const workspace = listWorkspaces(workspaceRegistry).find(item => item?.id === primary.workspaceId)
  if (!workspace || !Array.isArray(workspace.sessionIds) || !workspace.sessionIds.includes(sessionId)) return null
  if (!matchesBinding(workspaceRegistry, workspace, primary)) return null
  return workspace
}

/** The authoritative manager main session: the space registry wins over historical intake claims. */
export function currentManagerSessionId({ space, intake = null, intakeStore = null }) {
  if (typeof space?.managerSessionId === 'string' && space.managerSessionId.trim() !== '') return space.managerSessionId.trim()
  if (intakeStore && typeof intakeStore.listTakeovers === 'function') {
    const claims = new Set(intakeStore.listTakeovers()
      .filter(record => record?.spaceId === space?.id && typeof record.mainSessionId === 'string' && record.mainSessionId.trim() !== '')
      .map(record => record.mainSessionId.trim()))
    if (claims.size > 1) {
      throw new OwnerIntegrationAuthorityError('MANAGER_SESSION_CONFLICT', `空间「${space?.name ?? space?.id}」未登记主管会话且接管记录存在多个冲突 mainSessionId（${[...claims].join(', ')}）；拒绝静默选择。`)
    }
    if (claims.size === 1) return [...claims][0]
  }
  if (typeof intake?.mainSessionId === 'string' && intake.mainSessionId.trim() !== '') return intake.mainSessionId.trim()
  return ''
}

/**
 * Current repository owner authority. The caller must be the owner session currently
 * registered on one bound repository in this space, still a member of that repository's
 * bound workspace, and the space coordinator (manager) must be verifiably idle. A stale,
 * replaced, cross-repository or non-owner session is refused before any store or Git write.
 */
export async function authorizeOwnerRepoAction({
  space,
  agent,
  workspaceRegistry,
  sessionController,
  intakeStore = null,
  intake = null,
  expectedRepoKey = null,
  signal = undefined,
  now = () => new Date().toISOString(),
}) {
  if (!space || typeof space.id !== 'string') throw new OwnerIntegrationAuthorityError('SPACE_REQUIRED', '缺少项目空间，不能确认负责人权限。')
  assertMainSessionActor(agent)
  const caller = callerSessionId(agent)
  if (caller === '') throw new OwnerIntegrationAuthorityError('SESSION_REQUIRED', '必须从真实原生责任会话调用；缺少会话身份，零写入。')
  const owned = allSpaceRepos(space).filter(repo => repo?.owner?.sessionId === caller)
  if (owned.length === 0) throw new OwnerIntegrationAuthorityError('OWNER_REQUIRED', `会话 ${caller} 不是空间「${space.name ?? space.id}」任何仓库的现任负责人，拒绝负责人权限。`)
  if (owned.length > 1) throw new OwnerIntegrationAuthorityError('OWNER_REPO_AMBIGUOUS', `会话 ${caller} 同时登记为多个仓库负责人，无法唯一确认本仓归属。`)
  const repo = owned[0]
  const owner = repo.owner ?? {}
  if (typeof owner.id !== 'string' || owner.id.trim() === '') throw new OwnerIntegrationAuthorityError('OWNER_IDENTITY_INVALID', '仓库负责人登记缺少稳定身份，拒绝授权。')
  if (owner.role !== undefined && owner.role !== null && owner.role !== 'repo-owner') throw new OwnerIntegrationAuthorityError('OWNER_ROLE_INVALID', `仓库负责人角色为 ${owner.role}，不是 repo-owner，拒绝授权。`)
  const repoKey = repositoryKey(repo)
  if (expectedRepoKey !== null && repoKey !== expectedRepoKey) throw new OwnerIntegrationAuthorityError('OWNER_REPO_MISMATCH', `当前负责人只负责 ${repoKey}，不能组织或操作其他仓库 ${expectedRepoKey}。`)
  const ownerWorkspace = findBoundWorkspace(workspaceRegistry, caller, repo)
  if (!ownerWorkspace) throw new OwnerIntegrationAuthorityError('OWNER_WORKSPACE_MISMATCH', `负责人会话 ${caller} 已不属于 ${repoKey} 的绑定工作区，拒绝授权。`)
  const managerSessionId = currentManagerSessionId({ space, intake, intakeStore })
  if (managerSessionId === '') throw new OwnerIntegrationAuthorityError('MANAGER_UNVERIFIED', '未登记空间主管主会话，无法核实主管空闲；负责人不接管集成。')
  if (managerSessionId === caller) throw new OwnerIntegrationAuthorityError('MANAGER_NOT_IDLE', '调用会话同时是登记主管，主管当前不空闲，不能走负责人代行路径。')
  if (!findBoundWorkspace(workspaceRegistry, managerSessionId, primaryBinding(space))) throw new OwnerIntegrationAuthorityError('MANAGER_UNVERIFIED', `登记主管会话 ${managerSessionId} 已不属于空间绑定工作区，无法核实主管空闲。`)
  if (!sessionController || typeof sessionController.state !== 'function') throw new OwnerIntegrationAuthorityError('MANAGER_STATE_UNKNOWN', '宿主不能读取主管会话运行状态，无法核实主管空闲；负责人不接管集成。')
  let state
  try {
    const controller = signal ?? new AbortController().signal
    state = await sessionController.state({ sessionId: managerSessionId }, controller)
  } catch (error) {
    throw new OwnerIntegrationAuthorityError('MANAGER_STATE_UNKNOWN', `读取主管会话 ${managerSessionId} 状态失败（${String(error?.message ?? error).slice(0, 160)}）；无法核实空闲，不接管集成。`)
  }
  if (state?.running === true) throw new OwnerIntegrationAuthorityError('MANAGER_NOT_IDLE', `主管会话 ${managerSessionId} 正在运行，不由负责人代行组织集成。`)
  // Host next-step context is passive. Keep pending decisions and non-array queue guards intact.
  const queue = Array.isArray(state?.queue) ? nativeWorkQueue(state.queue) : state?.queue
  if (hasQueuedWork(state?.pendingInput) || hasQueuedWork(queue)) throw new OwnerIntegrationAuthorityError('MANAGER_NOT_IDLE', `主管会话 ${managerSessionId} 仍有待处理输入或排队请求，不视为空闲，不由负责人代行组织集成。`)
  if (state?.running !== false) throw new OwnerIntegrationAuthorityError('MANAGER_STATE_UNKNOWN', `主管会话 ${managerSessionId} 未返回明确的空闲状态（running=${String(state?.running)}）；不接管集成。`)
  if (!findBoundWorkspace(workspaceRegistry, caller, repo)) throw new OwnerIntegrationAuthorityError('OWNER_WORKSPACE_MISMATCH', '读取主管状态期间负责人已离开工作区，拒绝授权。')
  if (currentManagerSessionId({ space, intake, intakeStore }) !== managerSessionId || !findBoundWorkspace(workspaceRegistry, managerSessionId, primaryBinding(space))) {
    throw new OwnerIntegrationAuthorityError('MANAGER_UNVERIFIED', '读取期间主管登记或工作区归属发生变化，拒绝授权。')
  }
  return {
    kind: 'repo-owner',
    spaceId: space.id,
    ownerId: owner.id,
    ownerSessionId: caller,
    ownerRole: owner.role ?? 'repo-owner',
    repoKey,
    repo,
    managerSessionId,
    managerState: 'idle',
    verifiedAt: now(),
  }
}

/** Registered space manager main session: identity and bound coordination workspace are both checked. */
export function authorizeManagerSession({ space, intake = null, agent, workspaceRegistry, intakeStore = null, expectedRepoKey = null }) {
  assertMainSessionActor(agent)
  const caller = callerSessionId(agent)
  if (caller === '') throw new OwnerIntegrationAuthorityError('SESSION_REQUIRED', '必须从真实原生主会话调用；缺少会话身份，零写入。')
  const managerSessionId = currentManagerSessionId({ space, intake, intakeStore })
  if (managerSessionId === '') throw new OwnerIntegrationAuthorityError('MANAGER_UNVERIFIED', '空间尚未登记主管主会话，拒绝管理操作。')
  if (caller !== managerSessionId) throw new OwnerIntegrationAuthorityError('CALLER_NOT_AUTHORIZED', `调用会话 ${caller} 既不是当前仓库负责人，也不是登记主管主会话 ${managerSessionId}，拒绝操作。`)
  if (!findBoundWorkspace(workspaceRegistry, caller, primaryBinding(space))) throw new OwnerIntegrationAuthorityError('MANAGER_WORKSPACE_MISMATCH', `主管会话 ${caller} 不属于空间绑定工作区，拒绝操作。`)
  if (intake && expectedRepoKey !== null && intake.repoKey !== expectedRepoKey) throw new OwnerIntegrationAuthorityError('REPO_MISMATCH', '目标工单不属于本次受控仓库。')
  return { kind: 'manager', spaceId: space.id, managerSessionId: caller, verifiedAt: new Date().toISOString() }
}

/** Scoped main-issue session OR single current space manager for one root and its children (#334). Final acceptance keeps authorizeManagerSession. */
export function authorizeMainIssueOrManagerSession({ space, rootIntake, targetIntake = rootIntake, agent, workspaceRegistry, intakeStore = null }) {
  return assertMainIssueSessionAuthorized({ space, rootIntake, targetIntake, agent, workspaceRegistry, intakeStore })
}

/**
 * Single entry used by model-visible repository tools: a current owner is authorized only
 * for its own bound repository and only while the manager is idle; the registered manager
 * keeps its normal path. Anyone else is refused.
 */
export async function authorizeRepoToolCall({ space, intake = null, agent, workspaceRegistry, sessionController, intakeStore = null, expectedRepoKey = null, requireOwner = false, signal = undefined }) {
  const caller = callerSessionId(agent)
  const owned = caller === '' ? [] : allSpaceRepos(space).filter(repo => repo?.owner?.sessionId === caller)
  if (owned.length > 0) {
    return authorizeOwnerRepoAction({ space, agent, workspaceRegistry, sessionController, intakeStore, intake, expectedRepoKey, signal })
  }
  if (requireOwner) throw new OwnerIntegrationAuthorityError('OWNER_REQUIRED', `会话 ${caller || '（缺失）'} 不是空间「${space?.name ?? space?.id}」的现任仓库负责人，拒绝组织负责人集成。`)
  return authorizeManagerSession({ space, intake, agent, workspaceRegistry, intakeStore, expectedRepoKey })
}
