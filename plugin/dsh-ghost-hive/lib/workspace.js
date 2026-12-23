import path from 'node:path'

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

export function matchesBinding(registry, workspace, repo) {
  if (!workspace || !repo || workspace.id !== repo.workspaceId) return false
  const directory = workspaceDirectory(registry, workspace)
  return Boolean(directory && repo.workspacePath && path.resolve(directory) === path.resolve(repo.workspacePath))
}

/** A workspace-write execution must only receive the one registered worktree as a write root. */
export function assertExecutionWorkspace(registry, workspace, expectedPath) {
  if (workspaceDirectory(registry, workspace) !== expectedPath) throw new Error('执行工作区主目录与登记工作树不一致。')
  if (workspace.defaultEnvironmentId === undefined) return
  const resources = registry.environments.get(workspace.defaultEnvironmentId)?.resources
  if (resources?.length !== 1 || resources[0].kind !== 'dir' || resources[0].path !== expectedPath) {
    throw new Error('执行工作区必须只包含当前工单的独立工作树，拒绝向其他目录扩展写入范围。')
  }
}
