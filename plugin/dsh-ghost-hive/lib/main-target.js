// Main-target resolution for the final delivery tool (T38, #47-shaped): the
// current native turn, the registered main session and the bound workspace are
// all verified before any delivery may be considered. No remote writes happen
// here.
import { parseIssueReference, IssueIntakeError } from './github-issue.js'
import { findCallerRepos, assertSpaceMainSession } from './intake.js'
import { allSpaceRepos, repositoryKey } from './multi-repo.js'
import { directBusinessRepo } from './standalone/model.js'

// Resolve again after asynchronous Git and account checks, just before a write.
export function recheckBusinessDelivery({ listSpaces, workspaceRegistry, agent, intakeStore, intake, repo }) {
  const live = listSpaces().find(item => item.id === intake.spaceId)
  const latest = intakeStore.getTakeover({ repoKey: intake.repoKey, number: intake.number })
  const current = directBusinessRepo(live, latest)
  if (!current || latest.id !== intake.id || latest.takeover.sessionId !== agent.session.id
    || current.workspaceId !== repo.workspaceId || current.workspacePath !== repo.workspacePath
    || current.remote?.url !== repo.remote?.url || current.devBranch?.name !== repo.devBranch?.name
    || current.account?.status !== 'verified' || current.account?.login !== repo.account?.login
    || !findCallerRepos({ listSpaces: () => [live], workspaceRegistry, agent }).some(item => item.repo.workspaceId === current.workspaceId)) {
    throw new IssueIntakeError('MAIN_SESSION_MISMATCH', '独立单接管会话、工作区或交付目标已变化，停止写入。')
  }
}

function missingMainSessionHeader(agent) {
  return typeof agent?.session?.id !== 'string' || agent.session.id.trim() === '' || !agent.session.header
}

function completePlanOf(trusted) {
  if (trusted?.plan?.truncated === true || (trusted?.plan?.ignored ?? []).some(item => String(item?.key ?? '').startsWith('truncated:'))) {
    throw new IssueIntakeError('PLAN_INCOMPLETE', '可信根计划记录了截断，不能证明执行范围完整；零写。')
  }
  const items = Array.isArray(trusted?.plan?.items) ? trusted.plan.items : []
  if (items.length === 0) throw new IssueIntakeError('PLAN_INCOMPLETE', '可信台账没有根计划条目；不能证明执行范围完整，零写。')
  const root = items.find(item => item?.role === 'root')
  if (!root || root.key !== trusted.repoKey + '#' + trusted.number) {
    throw new IssueIntakeError('PLAN_INCOMPLETE', '根计划缺少与主单 ' + trusted.repoKey + '#' + trusted.number + ' 一致的身份；计划可能被截断，零写。')
  }
  const seen = new Set()
  for (const item of items) {
    if (!item || typeof item.key !== 'string' || item.key.trim() === '') throw new IssueIntakeError('PLAN_INCOMPLETE', '计划条目缺少完整标识；计划可能被截断，零写。')
    if (seen.has(item.key)) throw new IssueIntakeError('PLAN_INCOMPLETE', '计划条目重复：' + item.key + '；零写。')
    seen.add(item.key)
  }
  return trusted.plan
}

/**
 * Resolve the main issue target of the final-delivery tool: exactly one intake
 * record for the reference, it must be the root (no parentKey), belong to a
 * space of the caller, be driven from the registered manager session and come
 * from a bound workspace of that space.
 */
export function resolveMainTarget({ store, intakeStore, workspaceRegistry, agent, reference, requirePlan = true }) {
  if (missingMainSessionHeader(agent)) throw new IssueIntakeError('SESSION_REQUIRED', '必须从真实原生主会话调用；缺会话身份零写。')
  if (!workspaceRegistry || typeof workspaceRegistry.get !== 'function') throw new IssueIntakeError('WORKSPACE_MISMATCH', '缺少原生工作区登记入口；无法核对会话成员身份，零写。')
  const ref = parseIssueReference(reference)
  const matches = intakeStore.listTakeovers().filter(item => item.number === ref.number
    && String(item.owner).toLowerCase() === ref.owner.toLowerCase()
    && String(item.repo).toLowerCase() === ref.repo.toLowerCase())
  if (matches.length !== 1) throw new IssueIntakeError('MAIN_NOT_TAKEN_OVER', matches.length === 0 ? '接管台账中没有 ' + ref.key + '。' : ref.key + ' 有 ' + matches.length + ' 条接管记录，无法唯一确定。')
  const intake = matches[0]
  if (intake.parentKey) throw new IssueIntakeError('MAIN_IDENTITY_MISMATCH', '该引用 ' + ref.key + ' 是子单；最终交付候选只以主单为对象。')
  const space = store.getSpace(intake.spaceId)
  if (!space) throw new IssueIntakeError('ISSUE_MISMATCH', '主单所属空间不存在：' + intake.spaceId)
  if (!requirePlan && space.multiRepoMode) {
    const business = directBusinessRepo(space, intake)
    const callers = findCallerRepos({ listSpaces: () => [space], workspaceRegistry, agent })
    if (!business || agent.session.id !== intake.takeover.sessionId || !callers.some(entry => entry.repo.workspaceId === business.workspaceId)) {
      throw new IssueIntakeError('MAIN_SESSION_MISMATCH', '独立业务单只允许原接管会话在本仓工作区直提。')
    }
    return { intake, space, repoBinding: business, callers }
  }
  if (typeof intake.mainSessionId !== 'string' || intake.mainSessionId !== agent.session.id) {
    throw new IssueIntakeError('MAIN_SESSION_MISMATCH', '当前会话 ' + agent.session.id + ' 不是接管该主单登记的协调主会话 ' + String(intake.mainSessionId) + '；零写。')
  }
  assertSpaceMainSession(intakeStore, space, agent.session.id)
  const callers = findCallerRepos({ listSpaces: () => [space], workspaceRegistry, agent })
  if (callers.length === 0) throw new IssueIntakeError('WORKSPACE_MISMATCH', '当前会话不属于空间「' + space.name + '」的任何已登记原生工作区；跨空间或未建立身份时零写。')
  if (requirePlan || intake.plan != null) completePlanOf(intake)
  return { intake, space, repoBinding: callers.find(entry => entry.space.id === space.id)?.repo ?? null, callers, allSpaceRepos: () => allSpaceRepos(space), repositoryKey }
}

/**
 * Resolve one open or delivered issue for idle worktree cleanup preview/authorization.
 * Unlike resolveMainTarget, a child issue participating in a shared worktree or a
 * standalone issue without a plan is allowed, while session and workspace ownership
 * checks remain strict.
 */
export function resolveIdleCleanupTarget({ store, intakeStore, workspaceRegistry, agent, reference }) {
  if (missingMainSessionHeader(agent)) throw new IssueIntakeError('SESSION_REQUIRED', '必须从真实原生主会话调用；缺会话身份零写。')
  if (!workspaceRegistry || typeof workspaceRegistry.get !== 'function') throw new IssueIntakeError('WORKSPACE_MISMATCH', '缺少原生工作区登记入口；无法核对会话成员身份，零写。')
  const ref = parseIssueReference(reference)
  const matches = intakeStore.listTakeovers().filter(item => item.number === ref.number
    && String(item.owner).toLowerCase() === ref.owner.toLowerCase()
    && String(item.repo).toLowerCase() === ref.repo.toLowerCase())
  if (matches.length !== 1) throw new IssueIntakeError('MAIN_NOT_TAKEN_OVER', matches.length === 0 ? '接管台账中没有 ' + ref.key + '。' : ref.key + ' 有 ' + matches.length + ' 条接管记录，无法唯一确定。')
  const intake = matches[0]
  const space = store.getSpace(intake.spaceId)
  if (!space) throw new IssueIntakeError('ISSUE_MISMATCH', '工单所属空间不存在：' + intake.spaceId)
  if (space.multiRepoMode && !intake.parentKey && !intake.plan) {
    const business = directBusinessRepo(space, intake)
    const callers = findCallerRepos({ listSpaces: () => [space], workspaceRegistry, agent })
    if (!business || agent.session.id !== intake.takeover.sessionId || !callers.some(entry => entry.repo.workspaceId === business.workspaceId)) {
      throw new IssueIntakeError('MAIN_SESSION_MISMATCH', '独立业务单只允许原接管会话在本仓工作区查看或授权回收。')
    }
    return { intake, space, repoBinding: business, callers }
  }
  if (typeof intake.mainSessionId !== 'string' || intake.mainSessionId !== agent.session.id) {
    throw new IssueIntakeError('MAIN_SESSION_MISMATCH', '当前会话 ' + agent.session.id + ' 不是接管该工单登记的协调主会话 ' + String(intake.mainSessionId) + '；零写。')
  }
  assertSpaceMainSession(intakeStore, space, agent.session.id)
  const callers = findCallerRepos({ listSpaces: () => [space], workspaceRegistry, agent })
  if (callers.length === 0) throw new IssueIntakeError('WORKSPACE_MISMATCH', '当前会话不属于空间「' + space.name + '」的任何已登记原生工作区；跨空间或未建立身份时零写。')
  return { intake, space, repoBinding: callers.find(entry => entry.space.id === space.id)?.repo ?? null, callers, allSpaceRepos: () => allSpaceRepos(space), repositoryKey }
}
