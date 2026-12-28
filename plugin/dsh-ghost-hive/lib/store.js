import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { allSpaceRepos, repositoryKey, resolveRepository } from './multi-repo.js'
import { HiveStoreError } from './errors.js'
import { HISTORY_RETENTION_DAYS, HISTORY_RETENTION_MS, isHistoryExpired } from './retention.js'

export { HiveStoreError }

export const SPACE_ICONS = Object.freeze(['hive', 'package', 'layers', 'rocket', 'wrench', 'book'])
export const SPACE_COLORS = Object.freeze(['#4176e6', '#0d9488', '#7c3aed', '#d97706', '#e11d48', '#16a34a'])
export const DEFAULT_SPACE_ICON = 'hive'
export const DEFAULT_SPACE_COLOR = '#4176e6'
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/

export function normalizeSpaceIcon(icon) {
  if (icon === undefined || icon === null || icon === '') return DEFAULT_SPACE_ICON
  if (typeof icon !== 'string' || !SPACE_ICONS.includes(icon)) {
    throw new HiveStoreError('INVALID_SPACE_ICON', '空间图标必须是受支持的图标标识。')
  }
  return icon
}

export function normalizeSpaceColor(color) {
  if (color === undefined || color === null || color === '') return DEFAULT_SPACE_COLOR
  if (typeof color !== 'string' || !HEX_COLOR_RE.test(color.trim())) {
    throw new HiveStoreError('INVALID_SPACE_COLOR', '空间颜色必须是 #RRGGBB 格式的十六进制颜色。')
  }
  return color.trim().toLowerCase()
}

function normalizeDisplayName(value, fieldLabel) {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  if (!trimmed || trimmed.length > 80) {
    throw new HiveStoreError('INVALID_DISPLAY_NAME', `${fieldLabel}不能为空且不超过 80 个字符。`)
  }
  return trimmed
}

export const OWNER_LIMITS = Object.freeze({ displayName: 80, avatar: 16, responsibility: 600, supplement: 1200 })
export const DEFAULT_OWNER_AVATAR = '🏛️'

function validateOwnerText(value, field) {
  if (value === undefined) return
  if (typeof value !== 'string' || value.length > OWNER_LIMITS[field]) {
    throw new Error(`dsh-ghost-hive: invalid owner ${field}`)
  }
}

export const SPACE_LIFECYCLES = ['active', 'paused', 'archived']

/** Effective lifecycle of a space record; records written before T48 have no lifecycle field. */
export function spaceLifecycleOf(space) {
  return space?.lifecycle?.state ?? 'active'
}

function validateLifecycle(space) {
  if (space.lifecycle === undefined || space.lifecycle === null) return
  const lifecycle = space.lifecycle
  if (typeof lifecycle !== 'object' || !SPACE_LIFECYCLES.includes(lifecycle.state)
    || typeof lifecycle.since !== 'string' || lifecycle.since.trim() === ''
    || (lifecycle.reason !== null && typeof lifecycle.reason !== 'string')) {
    throw new Error('dsh-ghost-hive: invalid space lifecycle')
  }
}

function historyTimestamp(record) {
  const value = record?.createdAt ?? record?.occurredAt
  const ts = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(ts) ? ts : null
}

function pruneExpiredHistory(document, nowMs) {
  if (!Array.isArray(document.history) || document.history.length === 0) return { document, removed: 0 }
  // Same contract as lib/retention.js: strictly older than 30 days expires;
  // an unknown timestamp is never guessed and never expires.
  const kept = document.history.filter(item => !isHistoryExpired(historyTimestamp(item), nowMs))
  const removed = document.history.length - kept.length
  return removed === 0 ? { document, removed } : { document: { ...document, history: kept }, removed }
}

export { HISTORY_RETENTION_DAYS, HISTORY_RETENTION_MS }

function validateDocument(document) {
  if (!document || document.version !== 1 || !Array.isArray(document.spaces)) {
    throw new Error('dsh-ghost-hive: unsupported store format')
  }
  if (document.removals !== undefined && (typeof document.removals !== 'object' || document.removals === null || Array.isArray(document.removals))) {
    throw new Error('dsh-ghost-hive: invalid space removals record')
  }
  if (document.history !== undefined && !Array.isArray(document.history)) {
    throw new Error('dsh-ghost-hive: unsupported store format')
  }
  const spaceIds = new Set()
  const workspaceIds = new Set()
  const workspacePaths = new Set()
  const ownerIds = new Set()
  for (const space of document.spaces) {
    if (!space || typeof space.id !== 'string' || typeof space.name !== 'string' || spaceIds.has(space.id)) {
      throw new Error('dsh-ghost-hive: invalid or duplicate space record')
    }
    validateLifecycle(space)
    spaceIds.add(space.id)
    if (space.icon !== undefined && !SPACE_ICONS.includes(space.icon)) throw new Error('dsh-ghost-hive: invalid space icon')
    if (space.color !== undefined && !HEX_COLOR_RE.test(space.color)) throw new Error('dsh-ghost-hive: invalid space color')
    if (space.multiRepoMode !== false && space.multiRepoMode !== true) throw new Error('dsh-ghost-hive: invalid multiRepoMode')
    if (space.repoDescriptionInitOnBind !== undefined && typeof space.repoDescriptionInitOnBind !== 'boolean') throw new Error('dsh-ghost-hive: invalid repoDescriptionInitOnBind')
    if (space.multiRepoMode && (space.repo || !Array.isArray(space.businessRepos))) {
      throw new Error('dsh-ghost-hive: invalid multi-repo space record')
    }
    if (!space.multiRepoMode && space.coordinationRepo) throw new Error('dsh-ghost-hive: single-repo space cannot have a coordination repo')
    const repos = allSpaceRepos(space)
    if (space.multiRepoMode && repos.length > 0 && !space.coordinationRepo) {
      throw new Error('dsh-ghost-hive: business repos require a coordination repo')
    }
    const repoKeys = new Set()
    for (const repo of repos) {
      if (typeof repo.workspaceId !== 'string' || typeof repo.workspacePath !== 'string') {
        throw new Error('dsh-ghost-hive: incomplete repository binding')
      }
      if (workspaceIds.has(repo.workspaceId) || workspacePaths.has(repo.workspacePath)) {
        throw new Error('dsh-ghost-hive: duplicate workspace binding')
      }
      workspaceIds.add(repo.workspaceId)
      workspacePaths.add(repo.workspacePath)
      if (repo.displayName !== undefined && (typeof repo.displayName !== 'string' || !repo.displayName.trim() || repo.displayName.length > 80)) {
        throw new Error('dsh-ghost-hive: invalid repository displayName')
      }
      const key = repositoryKey(repo)
      if (repoKeys.has(key)) throw new Error('dsh-ghost-hive: duplicate repository in space')
      repoKeys.add(key)
      const ownerlessCoordination = space.multiRepoMode && repo === space.coordinationRepo && repo.owner === null
      if (repo.owner === null) {
        if (!ownerlessCoordination) throw new Error('dsh-ghost-hive: invalid or duplicate owner identity')
        // An empty coordination repo has no development seat and therefore no branch.
        if (repo.devBranch !== undefined && repo.devBranch !== null) throw new Error('dsh-ghost-hive: ownerless coordination repo cannot carry a dev branch')
      } else {
        if (!repo.owner || typeof repo.owner.id !== 'string' || ownerIds.has(repo.owner.id)) {
          throw new Error('dsh-ghost-hive: invalid or duplicate owner identity')
        }
        if (repo.owner.sessionId !== undefined && repo.owner.sessionId !== null && (typeof repo.owner.sessionId !== 'string' || repo.owner.sessionId === '')) {
          throw new Error('dsh-ghost-hive: invalid owner sessionId')
        }
        ownerIds.add(repo.owner.id)
        if (repo.owner.displayName !== undefined && (typeof repo.owner.displayName !== 'string' || repo.owner.displayName.trim() === '')) {
          throw new Error('dsh-ghost-hive: invalid owner displayName')
        }
        validateOwnerText(repo.owner.displayName, 'displayName')
        validateOwnerText(repo.owner.avatar, 'avatar')
        validateOwnerText(repo.owner.responsibility, 'responsibility')
        validateOwnerText(repo.owner.supplement, 'supplement')
        if (repo.owner.revision !== undefined && (!Number.isInteger(repo.owner.revision) || repo.owner.revision < 0)) {
          throw new Error('dsh-ghost-hive: invalid owner revision')
        }
      }
    }
  }
  return document
}

// Existing #16/#31 records predate editable owner settings; fill defaults in
// memory without rewriting the file until the next real mutation.
function normalizeDocument(document) {
  for (const space of document.spaces) {
    for (const repo of allSpaceRepos(space)) {
      const owner = repo.owner
      if (owner === null) continue
      if (owner.displayName === undefined) owner.displayName = `${repo.repoName ?? space.name} 仓库负责人`
      if (owner.avatar === undefined) owner.avatar = DEFAULT_OWNER_AVATAR
      if (owner.responsibility === undefined) owner.responsibility = ''
      if (owner.supplement === undefined) owner.supplement = ''
      if (owner.revision === undefined) owner.revision = 0
    }
  }
  return document
}

// Resolve one owner-config target for both the store mutation and the native
// source authorization check. Omitting both selectors keeps the historical
// coordination/sole-repository entry; any explicit blank selector fails closed
// instead of silently falling back, and two disagreeing selectors are rejected.
export function resolveOwnerConfigTarget(space, { repository, workspaceId } = {}) {
  const primary = space?.multiRepoMode ? space.coordinationRepo : space.repo
  if (!primary) throw new HiveStoreError('SPACE_NOT_BOUND', `空间「${space?.name ?? ''}」尚未绑定工作区。`)
  const selected = []
  for (const [name, raw] of [['repository', repository], ['workspaceId', workspaceId]]) {
    if (raw === undefined) continue
    if (typeof raw !== 'string') throw new HiveStoreError('INVALID_OWNER_SETTINGS', `负责人目标 ${name} 必须是字符串。`)
    const text = raw.trim()
    if (text === '') throw new HiveStoreError('INVALID_OWNER_SETTINGS', `负责人目标 ${name} 不能为空。`)
    selected.push(resolveRepository(space, text))
  }
  if (selected.length === 2 && selected[0].workspaceId !== selected[1].workspaceId) {
    throw new HiveStoreError('INVALID_OWNER_SETTINGS', '负责人目标 repository 与 workspaceId 指向不同仓库。')
  }
  const target = selected[0] ?? primary
  if (target.owner === null) throw new HiveStoreError('OWNER_NOT_APPLICABLE', '该协调仓库不设负责人，不能修改负责人配置。')
  if (!target.owner) throw new HiveStoreError('SPACE_NOT_BOUND', `空间「${space.name}」的目标仓库缺少负责人记录。`)
  return target
}

export function openHiveStore(filePath, { beforeWrite, now = () => new Date() } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  let document
  if (fs.existsSync(filePath)) {
    document = normalizeDocument(validateDocument(JSON.parse(fs.readFileSync(filePath, 'utf8'))))
    const pruned = pruneExpiredHistory(document, now().getTime())
    if (pruned.removed > 0) persist(pruned.document)
    document = pruned.document
  } else {
    document = { version: 1, spaces: [], removals: {} }
    persist(document)
  }

  function persist(next) {
    beforeWrite?.()
    const temp = `${filePath}.${process.pid}.tmp`
    fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, filePath)
  }

  function getSpace(spaceId) {
    return document.spaces.find(item => item.id === spaceId)
  }

  function commit(next) {
    validateDocument(next)
    persist(next)
    document = next
  }

  function assertWorkspaceUnbound(workspace) {
    if (!workspace || typeof workspace.id !== 'string' || !workspace.id || typeof workspace.path !== 'string' || !workspace.path) {
      throw new HiveStoreError('INVALID_WORKSPACE', '必须选择已存在的原生 DSH 工作区。')
    }
    const workspacePath = path.resolve(workspace.path)
    for (const other of document.spaces) {
      for (const repo of allSpaceRepos(other)) {
        if (repo.workspaceId === workspace.id || repo.workspacePath === workspacePath) {
          throw new HiveStoreError('WORKSPACE_ALREADY_BOUND', `工作区已绑定到空间「${other.name}」；同一工作区同时只能绑定一个空间。`)
        }
      }
    }
  }

  function createBinding(workspace, repoFacts, { coordination = false } = {}) {
    const workspacePath = path.resolve(workspace.path)
    const now = new Date().toISOString()
    const repoName = repoFacts?.repoName || path.basename(repoFacts?.gitRoot || workspacePath)
    if (coordination && repoFacts?.empty === true) {
      const { remote, account } = verifiedCoordinationIdentity(repoFacts)
      return {
        workspaceId: workspace.id,
        workspaceTitle: workspace.title ?? path.basename(workspacePath),
        workspacePath,
        repoName,
        displayName: repoName,
        remote: structuredClone(remote),
        account: structuredClone(account),
        devBranch: null,
        owner: null,
        boundAt: now,
      }
    }
    if (!repoFacts?.devBranch?.name) throw new HiveStoreError('INVALID_DEV_BRANCH', '必须指定有效的开发分支。')
    if (!repoFacts?.account) throw new HiveStoreError('INVALID_ACCOUNT_FACTS', '缺少账号核对结果。')
    return {
      workspaceId: workspace.id,
      workspaceTitle: workspace.title ?? path.basename(workspacePath),
      workspacePath,
      repoName,
      displayName: repoName,
      remote: repoFacts.remote ?? null,
      account: repoFacts.account,
      devBranch: repoFacts.devBranch,
      owner: {
        id: `owner-${randomUUID()}`,
        role: 'repo-owner',
        displayName: `${repoName} 仓库负责人`,
        avatar: DEFAULT_OWNER_AVATAR,
        responsibility: '',
        supplement: '',
        revision: 0,
        createdAt: now,
        sessionId: null,
      },
      boundAt: now,
    }
  }

  function verifiedCoordinationIdentity(repoFacts) {
    const remote = repoFacts?.remote
    const account = repoFacts?.account
    if (!remote || remote.host?.toLowerCase() !== 'github.com'
      || typeof remote.owner !== 'string' || !remote.owner.trim()
      || typeof remote.repo !== 'string' || !remote.repo.trim()) {
      throw new HiveStoreError('COORDINATION_IDENTITY_UNVERIFIED', '协调仓库缺少可核实的 GitHub 远端身份（owner/repo），未绑定。')
    }
    if (account?.status !== 'verified' || account.host !== 'github.com'
      || typeof account.login !== 'string' || !account.login.trim()) {
      throw new HiveStoreError('COORDINATION_IDENTITY_UNVERIFIED', '协调仓库账号身份尚未核实，未绑定；请先通过只读认证确认 GitHub 账号。')
    }
    return { remote: structuredClone(remote), account: structuredClone(account) }
  }

  function assertBindable({ spaceId, workspace }) {
    const space = getSpace(spaceId)
    if (!space) throw new HiveStoreError('SPACE_NOT_FOUND', `空间不存在：${spaceId}`)
    if (!space.multiRepoMode && space.repo) {
      throw new HiveStoreError('SPACE_ALREADY_BOUND', `空间「${space.name}」已绑定工作区「${space.repo.displayName}」；单仓空间不允许重复绑定或追加第二仓（多仓协作尚未启用）。`)
    }
    if (space.multiRepoMode && !space.coordinationRepo) {
      throw new HiveStoreError('COORDINATION_REPO_REQUIRED', `空间「${space.name}」已启用多仓协作模式，必须先通过 hive_enable_multi_repo 指定协调工作区，才能绑定业务仓库。`)
    }
    assertWorkspaceUnbound(workspace)
  }

  function assertCoordinationRepoBindable({ spaceId, workspace }) {
    const space = getSpace(spaceId)
    if (!space) throw new HiveStoreError('SPACE_NOT_FOUND', `空间不存在：${spaceId}`)
    if (space.multiRepoMode && space.coordinationRepo) {
      throw new HiveStoreError('MULTI_REPO_ALREADY_ENABLED', `空间「${space.name}」已指定协调工作区「${space.coordinationRepo.displayName}」。`)
    }
    if (space.repo) {
      if (workspace && (workspace.id !== space.repo.workspaceId || path.resolve(workspace.path) !== space.repo.workspacePath)) {
        throw new HiveStoreError('MULTI_REPO_ALREADY_ENABLED', `空间「${space.name}」已绑定单仓「${space.repo.displayName}」；请直接将该已绑定工作区指定为协调仓。`)
      }
      return { promoteExisting: true }
    }
    assertWorkspaceUnbound(workspace)
    return { promoteExisting: false }
  }

  return {
    toolRole(sessionId) {
      for (const space of document.spaces) {
        if (space.managerSessionId === sessionId) return 'manager'
        if (allSpaceRepos(space).some(repo => repo.owner?.sessionId === sessionId)) return 'owner'
      }
    },
    listSpaces({ includeArchived = false } = {}) {
      const spaces = includeArchived ? document.spaces : document.spaces.filter(space => spaceLifecycleOf(space) !== 'archived')
      return structuredClone(spaces)
    },
    listHistory() {
      const pruned = pruneExpiredHistory(document, now().getTime())
      if (pruned.removed > 0) commit(pruned.document)
      return structuredClone(document.history ?? [])
    },
    clearAll() {
      commit({ version: 1, spaces: [] })
    },
    getSpace(spaceId) {
      const space = getSpace(spaceId)
      return space ? structuredClone(space) : undefined
    },
    setSpaceLifecycle({ spaceId, state, reason = null }) {
      const existing = getSpace(spaceId)
      if (!existing) throw new HiveStoreError('SPACE_NOT_FOUND', `空间不存在：${spaceId}`)
      if (!SPACE_LIFECYCLES.includes(state)) {
        throw new HiveStoreError('INVALID_LIFECYCLE', `空间状态必须是 ${SPACE_LIFECYCLES.join(' / ')}：${state}`)
      }
      const trimmedReason = typeof reason === 'string' && reason.trim() !== '' ? reason.trim() : null
      const next = structuredClone(document)
      const target = next.spaces.find(item => item.id === spaceId)
      target.lifecycle = { state, since: new Date().toISOString(), reason: trimmedReason }
      target.updatedAt = new Date().toISOString()
      commit(next)
      return structuredClone(target)
    },
    removeSpace({ spaceId }) {
      const existing = getSpace(spaceId)
      if (!existing) throw new HiveStoreError('SPACE_NOT_FOUND', `空间不存在：${spaceId}`)
      const next = structuredClone(document)
      next.spaces = next.spaces.filter(item => item.id !== spaceId)
      next.removals = { ...(next.removals ?? {}), [spaceId]: { name: existing.name, removedAt: new Date().toISOString() } }
      commit(next)
      return structuredClone(existing)
    },
    /** Whether a space id belonged to a space that was unbound (removed). */
    isRemovedSpace(spaceId) {
      return Boolean(document.removals?.[spaceId])
    },
    assertBindable,
    assertCoordinationRepoBindable,
    createSpace({ name, multiRepoMode = false, icon, color }) {
      const trimmed = typeof name === 'string' ? name.trim() : ''
      if (!trimmed || trimmed.length > 80) {
        throw new HiveStoreError('INVALID_SPACE_NAME', '空间名称不能为空且不超过 80 个字符。')
      }
      if (typeof multiRepoMode !== 'boolean') {
        throw new HiveStoreError('INVALID_MULTI_REPO_MODE', 'multiRepoMode 必须是布尔值。')
      }
      const safeIcon = normalizeSpaceIcon(icon)
      const safeColor = normalizeSpaceColor(color)
      const now = new Date().toISOString()
      const space = {
        id: `space-${randomUUID()}`,
        name: trimmed,
        icon: safeIcon,
        color: safeColor,
        multiRepoMode,
        repoDescriptionInitOnBind: false,
        createdAt: now,
        updatedAt: now,
        repo: null,
        ...(multiRepoMode ? { coordinationRepo: null, businessRepos: [] } : {}),
      }
      const next = structuredClone(document)
      next.spaces.push(space)
      commit(next)
      return structuredClone(space)
    },
    setManagerSession({ spaceId, sessionId }) {
      const next = structuredClone(document)
      const target = next.spaces.find(item => item.id === spaceId)
      if (!target || !sessionId || target.managerSessionId) throw new Error('空间不存在或主管已登记。')
      target.managerSessionId = sessionId
      target.updatedAt = new Date().toISOString()
      commit(next)
    },
    /** Explicit manager handover: compare-and-swap the single effective manager session. Old id remains in handover ledger. */
    replaceManagerSession({ spaceId, sessionId, expectedSessionId }) {
      const next = structuredClone(document)
      const target = next.spaces.find(item => item.id === spaceId)
      if (!target || !sessionId) throw new Error('空间不存在或接任主管会话无效。')
      if (target.managerSessionId === sessionId) return
      if (!target.managerSessionId || target.managerSessionId !== expectedSessionId) throw new Error('现任主管会话已变化，拒绝覆盖交接。')
      target.managerSessionId = sessionId
      target.updatedAt = new Date().toISOString()
      commit(next)
    },
    updateSpace({ spaceId, name, icon, color, repoDescriptionInitOnBind }) {
      const space = getSpace(spaceId)
      if (!space) throw new HiveStoreError('SPACE_NOT_FOUND', `空间不存在：${spaceId}`)
      const next = structuredClone(document)
      const target = next.spaces.find(item => item.id === spaceId)
      if (name !== undefined) target.name = normalizeDisplayName(name, '空间名称')
      if (icon !== undefined) target.icon = normalizeSpaceIcon(icon)
      if (color !== undefined) target.color = normalizeSpaceColor(color)
      if (repoDescriptionInitOnBind !== undefined) {
        if (typeof repoDescriptionInitOnBind !== 'boolean') {
          throw new HiveStoreError('INVALID_REPO_DESCRIPTION_INIT_ON_BIND', '绑定初始化仓库说明开关必须是布尔值。')
        }
        target.repoDescriptionInitOnBind = repoDescriptionInitOnBind
      }
      target.updatedAt = new Date().toISOString()
      commit(next)
      return structuredClone(target)
    },
    updateRepository({ spaceId, workspaceId, displayName, devBranch, account }) {
      const space = getSpace(spaceId)
      if (!space) throw new HiveStoreError('SPACE_NOT_FOUND', `空间不存在：${spaceId}`)
      const current = allSpaceRepos(space).find(repo => repo.workspaceId === workspaceId)
      if (!current) throw new HiveStoreError('REPOSITORY_NOT_FOUND', `空间「${space.name}」未绑定工作区 ${workspaceId}。`)
      const next = structuredClone(document)
      const target = next.spaces.find(item => item.id === spaceId)
      const repo = allSpaceRepos(target).find(item => item.workspaceId === workspaceId)
      if (account !== undefined) repo.account = structuredClone(account)
      if (displayName !== undefined) repo.displayName = normalizeDisplayName(displayName, '仓库显示名')
      if (devBranch !== undefined) {
        if (repo.owner === null) {
          throw new HiveStoreError('INVALID_DEV_BRANCH', '协调仓库没有开发分支，不能设置开发分支。')
        }
        if (!devBranch?.name || typeof devBranch.name !== 'string') {
          throw new HiveStoreError('INVALID_DEV_BRANCH', '必须指定有效的开发分支。')
        }
        repo.devBranch = structuredClone(devBranch)
      }
      target.updatedAt = new Date().toISOString()
      commit(next)
      return { space: structuredClone(target), repository: structuredClone(repo) }
    },
    enableMultiRepo({ spaceId, workspace, repoFacts }) {
      const { promoteExisting } = assertCoordinationRepoBindable({ spaceId, workspace })
      let binding
      if (promoteExisting) {
        const existing = getSpace(spaceId).repo
        const identity = verifiedCoordinationIdentity(repoFacts)
        binding = {
          ...existing,
          repoName: repoFacts.repoName || existing.repoName,
          remote: identity.remote,
          account: identity.account,
          devBranch: null,
          owner: null,
        }
      } else {
        binding = createBinding(workspace, repoFacts, { coordination: true })
      }
      const next = structuredClone(document)
      const target = next.spaces.find(item => item.id === spaceId)
      target.multiRepoMode = true
      target.coordinationRepo = binding
      target.repo = null
      target.businessRepos = []
      target.updatedAt = new Date().toISOString()
      commit(next)
      return structuredClone(target)
    },
    bindWorkspace({ spaceId, workspace, repoFacts, displayName }) {
      assertBindable({ spaceId, workspace })
      const binding = createBinding(workspace, repoFacts)
      if (displayName !== undefined) binding.displayName = normalizeDisplayName(displayName, '仓库显示名')
      const key = repositoryKey(binding)
      const now = binding.boundAt
      const next = structuredClone(document)
      const target = next.spaces.find(item => item.id === spaceId)
      if (target.multiRepoMode && allSpaceRepos(target).some(repo => repositoryKey(repo) === key)) {
        throw new HiveStoreError('REPO_ALREADY_BOUND_IN_SPACE', `远端仓库 ${key} 已绑定到空间「${target.name}」；同一空间内同一远端仓库只能绑定一次，独立检出请绑定到其他空间。`)
      }
      if (target.multiRepoMode) target.businessRepos.push(binding)
      else target.repo = binding
      target.updatedAt = now
      commit(next)
      return structuredClone(target)
    },
    setOwnerSession({ spaceId, sessionId, workspaceId }) {
      const space = getSpace(spaceId)
      if (!space) throw new HiveStoreError('SPACE_NOT_FOUND', `空间不存在：${spaceId}`)
      const repos = allSpaceRepos(space)
      if (repos.length === 0) throw new HiveStoreError('SPACE_NOT_BOUND', `空间「${space.name}」尚未绑定工作区。`)
      const repo = space.multiRepoMode
        ? repos.find(item => item.workspaceId === workspaceId)
        : space.repo
      if (!repo) throw new HiveStoreError('REPOSITORY_NOT_FOUND', `空间「${space.name}」未绑定工作区 ${workspaceId ?? '(未指定)'}。`)
      if (repo.owner === null) throw new HiveStoreError('OWNER_NOT_APPLICABLE', '该协调仓库不设负责人，不能登记负责人会话。')
      if (!repo.owner) throw new HiveStoreError('OWNER_NOT_APPLICABLE', '协调仓库不设负责人。')
      const trimmed = typeof sessionId === 'string' ? sessionId.trim() : ''
      if (!trimmed) throw new HiveStoreError('INVALID_OWNER_SESSION', '负责人原生会话 ID 不能为空。')
      const current = repo.owner.sessionId
      if (current === trimmed) return structuredClone(space)
      if (current !== null) {
        throw new HiveStoreError('OWNER_SESSION_CONFLICT', `负责人已绑定永久原生会话 ${current}，不能切换为 ${trimmed}。`)
      }
      const next = structuredClone(document)
      const target = next.spaces.find(item => item.id === spaceId)
      const targetRepo = target.multiRepoMode
        ? allSpaceRepos(target).find(item => item.workspaceId === repo.workspaceId)
        : target.repo
      targetRepo.owner.sessionId = trimmed
      target.updatedAt = new Date().toISOString()
      commit(next)
      return structuredClone(target)
    },
    /** Replace the owner session of one repository after a verified handover; idempotent for the expected target. */
    replaceOwnerSession({ spaceId, workspaceId, sessionId, expectedSessionId }) {
      const space = getSpace(spaceId)
      if (!space) throw new HiveStoreError('SPACE_NOT_FOUND', `空间不存在：${spaceId}`)
      const repos = allSpaceRepos(space)
      if (repos.length === 0) throw new HiveStoreError('SPACE_NOT_BOUND', `空间「${space.name}」尚未绑定工作区。`)
      const repo = space.multiRepoMode ? repos.find(item => item.workspaceId === workspaceId) : space.repo
      if (!repo) throw new HiveStoreError('REPOSITORY_NOT_FOUND', `空间「${space.name}」未绑定工作区 ${workspaceId ?? '(未指定)'}。`)
      const trimmed = typeof sessionId === 'string' ? sessionId.trim() : ''
      if (!trimmed) throw new HiveStoreError('INVALID_OWNER_SESSION', '负责人原生会话 ID 不能为空。')
      const expected = typeof expectedSessionId === 'string' ? expectedSessionId.trim() : ''
      if (!expected) throw new HiveStoreError('INVALID_OWNER_SESSION', '负责人交接必须核对原原生会话 ID。')
      const current = repo.owner.sessionId
      if (current === trimmed) return structuredClone(space)
      if (current === null || current !== expected) {
        throw new HiveStoreError('OWNER_SESSION_CONFLICT', `仓库负责人会话与交接记录不一致（当前 ${current ?? '未登记'}），拒绝切换。`)
      }
      const next = structuredClone(document)
      const target = next.spaces.find(item => item.id === spaceId)
      const targetRepo = target.multiRepoMode
        ? allSpaceRepos(target).find(item => item.workspaceId === repo.workspaceId)
        : target.repo
      targetRepo.owner.sessionId = trimmed
      target.updatedAt = new Date().toISOString()
      commit(next)
      return structuredClone(target)
    },
    updateOwnerSettings({ spaceId, repository, workspaceId, displayName, avatar, responsibility, supplement }) {
      const space = getSpace(spaceId)
      if (!space) throw new HiveStoreError('SPACE_NOT_FOUND', `空间不存在：${spaceId}`)
      const primary = workspaceId !== undefined
        ? allSpaceRepos(space).find(item => item.workspaceId === workspaceId)
        : (space.multiRepoMode ? space.coordinationRepo : space.repo)
      if (!primary) throw new HiveStoreError('SPACE_NOT_BOUND', `空间「${space.name}」尚未绑定工作区。`)
      if (repository === undefined && workspaceId === undefined && primary.owner === null) {
        throw new HiveStoreError('OWNER_NOT_APPLICABLE', '该协调仓库不设负责人，不能修改负责人配置。')
      }
      if ([displayName, avatar, responsibility, supplement].every(value => value === undefined)) {
        throw new HiveStoreError('INVALID_OWNER_SETTINGS', '至少提供一项负责人配置：显示名称、头像、职责或补充提示。')
      }
      const repo = resolveOwnerConfigTarget(space, { repository, workspaceId })
      const next = structuredClone(document)
      const target = next.spaces.find(item => item.id === spaceId)
      const targetRepo = allSpaceRepos(target).find(item => item.workspaceId === repo.workspaceId)
      const owner = targetRepo.owner
      let changed = false
      const apply = (field, raw) => {
        if (raw === undefined) return
        if (typeof raw !== 'string') throw new HiveStoreError('INVALID_OWNER_SETTINGS', `负责人 ${field} 必须是字符串。`)
        const value = raw.trim()
        if (field === 'displayName' && value === '') throw new HiveStoreError('INVALID_OWNER_SETTINGS', '负责人显示名称不能为空。')
        if (value.length > OWNER_LIMITS[field]) throw new HiveStoreError('INVALID_OWNER_SETTINGS', `负责人 ${field} 不能超过 ${OWNER_LIMITS[field]} 个字符。`)
        if (owner[field] !== value) { owner[field] = value; changed = true }
      }
      apply('displayName', displayName)
      apply('avatar', avatar)
      apply('responsibility', responsibility)
      apply('supplement', supplement)
      if (!changed) return structuredClone(target)
      const now = new Date().toISOString()
      owner.revision += 1
      owner.updatedAt = now
      target.updatedAt = now
      commit(next)
      return structuredClone(target)
    },
  }
}
