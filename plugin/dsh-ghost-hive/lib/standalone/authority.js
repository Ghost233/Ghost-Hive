import { assertMainSessionHeader, findCallerRepos } from '../intake.js'
import { allSpaceRepos, repositoryKey } from '../multi-repo.js'
import { StandaloneError, isBusinessRepo } from './model.js'

/**
 * Resolve a standalone business-repo issue to its owner authority. Management
 * never comes from the coordination manager session and never follows a caller
 * into another repository or space: membership is checked in the exact bound
 * business repo workspace where the standalone issue lives.
 */
export function resolveStandaloneActor({ listSpaces, workspaceRegistry, agent, existing, allowInitiator = false }) {
  assertMainSessionHeader(agent)
  if (!existing?.standalone) {
    throw new StandaloneError('NOT_STANDALONE', '该工单不是业务仓独立单，不能按业务仓独立单路径操作。')
  }
  const standalone = existing.standalone
  if (standalone.repoKey !== existing.repoKey) {
    throw new StandaloneError('STANDALONE_BINDING_INVALID', '独立单记录的仓库与接管记录不一致，需核实。')
  }
  const space = listSpaces().find(item => item.id === existing.spaceId)
  if (!space) throw new StandaloneError('SPACE_NOT_FOUND', `独立单所属空间不存在：${existing.spaceId}`)
  const repo = allSpaceRepos(space).find(item => repositoryKey(item) === existing.repoKey) ?? null
  if (!repo || !isBusinessRepo(space, repo)) {
    throw new StandaloneError('NOT_BUSINESS_REPO', '独立单目标不是该空间已绑定的业务仓，不能按独立单路径操作。')
  }
  if (standalone.ownerId !== repo.owner?.id) {
    throw new StandaloneError('OWNER_IDENTITY_CHANGED', '业务仓负责人身份与独立单记录不一致，需重新核实归属。')
  }
  const sessionId = agent.session?.id
  const caller = findCallerRepos({ listSpaces, workspaceRegistry, agent }).find(entry =>
    entry.space.id === space.id && entry.repo.workspaceId === repo.workspaceId && repositoryKey(entry.repo) === existing.repoKey,
  )
  if (!caller) {
    throw new StandaloneError('REPO_ACCESS_DENIED', '当前会话不属于该业务仓绑定的原生工作区；不能管理或审查其他仓库的独立单。')
  }
  const ownerSessionId = typeof repo.owner.sessionId === 'string' && repo.owner.sessionId.trim() !== '' ? repo.owner.sessionId : null
  if (ownerSessionId !== null && ownerSessionId === sessionId) {
    return { space, repo, role: 'repo-owner', sessionId, ownerId: repo.owner.id, ownerSessionId }
  }
  const initiatedBy = standalone.initiatedBy
  if (allowInitiator && initiatedBy?.kind === 'ordinary-main' && initiatedBy.sessionId === sessionId) {
    return { space, repo, role: 'origin-initiator', sessionId, ownerId: repo.owner.id, ownerSessionId }
  }
  if (ownerSessionId === null) {
    throw new StandaloneError('OWNER_SESSION_UNAVAILABLE', '该业务仓负责人尚无原生会话，独立单等待负责人会话建立后再管理。')
  }
  throw new StandaloneError('OWNER_AUTHORITY_REQUIRED', `独立单由业务仓负责人管理；当前会话 ${sessionId} 不是本仓负责人 ${ownerSessionId}，也不是本单原发起会话。`)
}

/** Only the current business owner may take an explicit management action on a standalone issue. */
export function assertStandaloneOwner({ listSpaces, workspaceRegistry, agent, existing }) {
  const actor = resolveStandaloneActor({ listSpaces, workspaceRegistry, agent, existing, allowInitiator: false })
  if (actor.role !== 'repo-owner') throw new StandaloneError('OWNER_AUTHORITY_REQUIRED', '该操作必须由业务仓负责人在本仓独立单上执行。')
  return actor
}

/** Owner manages the review; the recorded ordinary initiator may also explicitly launch it for the same standalone issue. */
export function assertStandaloneReviewCaller({ listSpaces, workspaceRegistry, agent, existing }) {
  return resolveStandaloneActor({ listSpaces, workspaceRegistry, agent, existing, allowInitiator: true })
}
