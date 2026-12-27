import { HiveStoreError } from './errors.js'

/** Canonical identity of a bound repository: host/owner/repo when a remote exists, otherwise the workspace ID. */
export function repositoryKey(binding) {
  const remote = binding?.remote
  if (remote?.host && remote?.owner && remote?.repo) {
    const host = remote.host.toLowerCase()
    const foldCase = host === 'github.com'
    const owner = foldCase ? remote.owner.toLowerCase() : remote.owner
    const repo = foldCase ? remote.repo.toLowerCase() : remote.repo
    return `${host}/${owner}/${repo}`
  }
  return `workspace:${binding.workspaceId}`
}

export function displayRepository(binding) {
  if (binding?.remote?.owner && binding?.remote?.repo) return `${binding.remote.owner}/${binding.remote.repo}`
  return binding?.displayName || binding?.repoName || binding?.workspaceId || '未知仓库'
}

export function allSpaceRepos(space) {
  if (space.multiRepoMode) return [space.coordinationRepo, ...(space.businessRepos ?? [])].filter(Boolean)
  return space.repo ? [space.repo] : []
}

/** Resolve a repository selector (workspaceId, full owner/repo, or unambiguous short name) inside one space. */
export function resolveRepository(space, selector) {
  const repos = allSpaceRepos(space)
  if (repos.length === 0) throw new HiveStoreError('SPACE_NOT_BOUND', `空间「${space.name}」尚未绑定工作区。`)
  const text = typeof selector === 'string' ? selector.trim() : ''
  if (!text) {
    if (repos.length === 1) return repos[0]
    throw new HiveStoreError('TARGET_REPOSITORY_REQUIRED', '多仓空间必须显式指定目标仓库（完整 owner/repo 或 workspaceId）。')
  }
  const matches = repos.filter(repo => {
    if (repo.workspaceId === text || repositoryKey(repo) === text) return true
    if (repo.remote?.owner && repo.remote?.repo) {
      const fullName = `${repo.remote.owner}/${repo.remote.repo}`
      if (fullName === text || (repo.remote.host?.toLowerCase() === 'github.com' && fullName.toLowerCase() === text.toLowerCase())) return true
    }
    return repo.repoName === text || repo.displayName === text
  })
  if (matches.length === 0) throw new HiveStoreError('REPOSITORY_NOT_FOUND', `空间「${space.name}」未绑定仓库「${text}」。`)
  if (matches.length > 1) throw new HiveStoreError('AMBIGUOUS_REPOSITORY', `仓库名「${text}」在本空间匹配多个远端仓库，请改用完整 owner/repo 或 workspaceId。`)
  return matches[0]
}

/**
 * Read-only ownership resolution for a full issue reference (space + kind + target repo + issue number).
 * Persists no issue table; formal takeover and ticket lifecycle belong to T15/T16.
 */
export function resolveIssueOwner(space, { issueNumber, kind = 'business', repository } = {}) {
  if (!space) throw new HiveStoreError('SPACE_NOT_FOUND', '空间不存在。')
  const parsed = typeof issueNumber === 'string' && /^\d+$/.test(issueNumber.trim()) ? Number(issueNumber.trim()) : issueNumber
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new HiveStoreError('INVALID_ISSUE_NUMBER', '工单编号必须是正整数。')
  const issueKind = kind ?? 'business'
  if (!['main', 'business'].includes(issueKind)) throw new HiveStoreError('INVALID_ISSUE_KIND', '工单类型必须是 main 或 business。')

  let repo
  if (issueKind === 'main') {
    if (space.multiRepoMode) {
      if (!space.coordinationRepo) throw new HiveStoreError('COORDINATION_REPO_REQUIRED', `空间「${space.name}」尚未指定协调工作区，无法归属主单。`)
      if (repository) {
        const requested = resolveRepository(space, repository)
        if (requested.workspaceId !== space.coordinationRepo.workspaceId) {
          throw new HiveStoreError('MAIN_ISSUE_NOT_IN_COORDINATION_REPO', `主单必须归属协调仓 ${displayRepository(space.coordinationRepo)}，不能归属业务仓 ${displayRepository(requested)}。`)
        }
      }
      repo = space.coordinationRepo
    } else {
      repo = resolveRepository(space, repository)
    }
  } else if (space.multiRepoMode) {
    if (!repository) throw new HiveStoreError('TARGET_REPOSITORY_REQUIRED', '多仓协作空间解析业务单时必须显式指定目标业务仓（完整 owner/repo 或 workspaceId）。')
    repo = resolveRepository(space, repository)
    if (repo === space.coordinationRepo) {
      throw new HiveStoreError('COORDINATION_REPO_NOT_BUSINESS', `协调仓 ${displayRepository(repo)} 只承载主单和整体协调，不能作为业务开发仓库。`)
    }
  } else {
    repo = resolveRepository(space, repository)
  }

  return {
    spaceId: space.id,
    spaceName: space.name,
    issueNumber: parsed,
    kind: issueKind,
    repository: displayRepository(repo),
    repoKey: repositoryKey(repo),
    workspaceId: repo.workspaceId,
    workspacePath: repo.workspacePath,
    devBranch: repo.devBranch?.name ?? null,
    ownerId: repo.owner?.id ?? null,
  }
}
