import path from 'node:path'
import fs from 'node:fs'

/** Read the current directory on demand. An unreadable environment must never fall back to a stale path. */
export function workspaceDirectory(registry, workspace) {
  if (!workspace) return null
  try {
    const directory = workspace.defaultEnvironmentId === undefined
      ? workspace.path
      : registry.environments.mainDirectory(workspace.defaultEnvironmentId)
    return typeof directory === 'string' && path.isAbsolute(directory) ? directory : null
  } catch {
    return null
  }
}

/** Only this small snapshot crosses into HiveStore. Keep native entities intact for attachSession. */
export function bindingWorkspace(registry, workspace) {
  const directory = workspaceDirectory(registry, workspace)
  if (!directory) throw new Error('无法核实工作区主目录，请检查原生工作区环境。')
  return { id: workspace.id, title: workspace.title, path: directory }
}

export function verifyBindingSnapshot(registry, snapshot) {
  const current = registry.list().find(item => item.id === snapshot.id)
  if (workspaceDirectory(registry, current) !== snapshot.path) throw new Error('工作区主目录已变更，请重新核对仓库。')
}

// SessionController.list reports header.cwd even after a Host directory switch.
export function listedDirectory(row, agents, workingDirectory) {
  const session = agents?.get?.(row?.sessionId)?.session
  return session && workingDirectory?.get ? workingDirectory.get(session) : row?.cwd
}

export function callerDirectory(session) {
  const change = session?.snapshotEvents?.().findLast(event => event.type === 'workspace-root/change')
  return change ? change.data.cwd : session?.header?.cwd
}

export function matchesBinding(registry, workspace, repo) {
  if (!workspace || !repo || workspace.id !== repo.workspaceId) return false
  const directory = workspaceDirectory(registry, workspace)
  return Boolean(directory && repo.workspacePath && path.resolve(directory) === path.resolve(repo.workspacePath))
}

// Workspace membership groups sessions. The session's effective cwd is its write root.
export function worktreeRepository(dir) {
  if (!dir || !path.isAbsolute(dir) || path.basename(path.dirname(dir)) !== '.worktree') return null
  if (!/^(issue-[0-9]+|maint-[a-zA-Z0-9_-]+)$/.test(path.basename(dir))) return null
  try {
    const real = fs.realpathSync(dir)
    return real === path.resolve(dir) ? path.dirname(path.dirname(real)) : null
  } catch { return null }
}

export function repositoryWorkspace(registry, dir, repo) {
  const root = worktreeRepository(dir)
  if (!root) return null
  const matches = registry.list().filter(item => workspaceDirectory(registry, item) === root)
  const workspace = repo?.workspaceId ? registry.get(repo.workspaceId) : matches[0]
  if (!workspace && !registry.environments && !matches.length) return null
  if (!workspace || (!repo && matches.length !== 1) || workspaceDirectory(registry, workspace) !== root
    || (repo && !matchesBinding(registry, workspace, repo))) throw new Error('工单工作树与仓库工作区绑定不一致，拒绝派发。')
  assertExecutionWorkspace(registry, workspace, root)
  return workspace
}

export function ownsDirectory(root, dir) {
  return Boolean(root && (root === dir || root === worktreeRepository(dir)))
}

// Create in the repository first: DSH excludes the header cwd from additional
// writable roots. Attaching a session born in the worktree would grant the repo too.
export async function createInWorkspace({ sessionController, workspaceRegistry, workspace, worktreePath, agents, workingDirectory, signal }) {
  const root = workspaceDirectory(workspaceRegistry, workspace)
  const shared = root !== worktreePath
  if (shared && (!ownsDirectory(root, worktreePath) || !workingDirectory?.set || !workingDirectory.get)) throw new Error('无法隔离工单写入目录，拒绝在仓库主目录执行。')
  const { sessionId } = await sessionController.create({ workspaceId: workspace.id })
  if (shared) {
    const agent = agents?.get?.(sessionId) ?? (await sessionController.resolveAgent({ sessionId }, signal))?.agent
    if (!agent?.session) throw Object.assign(new Error('无法获取执行会话核实写入目录。'), { code: 'DELEGATE_PERMISSION_LOCK_REQUIRED' })
    if (agent.session.header?.cwd !== root || workingDirectory.get(agent.session) !== root) throw new Error('执行会话初始目录与仓库绑定不一致。')
    await workingDirectory.set(agent, worktreePath, signal)
    if (workingDirectory.get(agent.session) !== worktreePath) throw new Error('执行会话未切换至登记工作树，拒绝投递。')
  }
  return { sessionId, workspace }
}

export function assertGroupedSession({ workspaceRegistry, workspace, session, workingDirectory, repo, worktreePath }) {
  assertExecutionWorkspace(workspaceRegistry, workspace, worktreePath)
  if (!session || !matchesBinding(workspaceRegistry, workspace, repo) || session.header?.cwd !== repo.workspacePath
    || workingDirectory?.get?.(session) !== worktreePath || !workspace.sessionIds.includes(session.id)) {
    throw new Error('投递前工作树或仓库归属发生变化，拒绝投递。')
  }
}

export function assertExecutionWorkspace(registry, workspace, expectedPath) {
  const root = workspaceDirectory(registry, workspace)
  if (!ownsDirectory(root, expectedPath)) throw new Error('执行工作区主目录与登记工作树不一致。')
  if (workspace.defaultEnvironmentId === undefined) return
  const resources = registry.environments.get(workspace.defaultEnvironmentId)?.resources
  if (resources?.length !== 1 || resources[0].kind !== 'dir' || resources[0].path !== root) {
    throw new Error('执行工作区必须只包含已核实的单一目录，拒绝向其他目录扩展写入范围。')
  }
}
