import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { allSpaceRepos, displayRepository, repositoryKey, resolveRepository } from '../multi-repo.js'
import { matchesBinding } from '../workspace.js'
import { spaceLifecycleOf } from '../store.js'
import { redactSensitiveText } from '../redact.js'
import { attemptWakeDelivery, resolveSpaceManagerTarget } from '../reminders.js'
import { openRepoDescriptionStore } from './store.js'
import { validateRepositoryDescription, normalizeRepositoryDescription, RepoDescriptionError, REPO_DESCRIPTION_LIMITS } from './description.js'
import { buildRepoNotePrompt, parseRepoNotes, REPO_NOTE_MARKER } from '../owner/repo-note.js'
import { readRepoVersion, DEFAULT_REPO_CHECK_INTERVAL_MINUTES } from './checks.js'
import { resolveRepositoryInitializationIntent } from './request-intent.js'
import { resolveBindInitSettingIntent } from './bind-init.js'

export { RepoDescriptionError, validateRepositoryDescription, normalizeRepositoryDescription, REPO_DESCRIPTION_LIMITS, REPO_NOTE_MARKER, buildRepoNotePrompt, parseRepoNotes, readRepoVersion, DEFAULT_REPO_CHECK_INTERVAL_MINUTES, resolveBindInitSettingIntent }

const CHECK_CONFIG_VERSION = 1
function normalizeCheckMinutes(value, fallback = DEFAULT_REPO_CHECK_INTERVAL_MINUTES) {
  if (value === undefined || value === null) return fallback
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) throw new RepoDescriptionError('INVALID_CHECK_INTERVAL', '仓库说明检查间隔必须是正数分钟。')
  return Math.max(1, Math.min(525600, Math.round(number)))
}

function messageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  const blocks = Array.isArray(content) ? content : []
  return blocks.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('')
}

function ownerView(repo) {
  return {
    id: repo.owner.id,
    displayName: repo.owner.displayName,
    responsibility: repo.owner.responsibility ?? '',
  }
}

function baseView(space, repo) {
  return {
    spaceId: space.id,
    workspaceId: repo.workspaceId,
    repositoryKey: repositoryKey(repo),
    repoName: repo.repoName ?? repo.displayName ?? repo.workspaceId,
    displayName: repo.displayName ?? repo.repoName ?? repo.workspaceId,
    repository: displayRepository(repo),
  }
}

/**
 * Project-map repository descriptions (#132).
 *
 * Reads are served from local storage and never wake owners. Generation is explicit:
 * it reuses the space's single read-only owner session via consult.ensureOwnerForRepo,
 * queues one marked request, and persists the owner's reply as the authoritative note.
 */
export function createRepoDescriptionService({
  ctx, store, stateDir, consult, managerHandoverStore = null, intakeStore = null,
  assertCoordinator = null, canAct = null, storePath = null, authorizeRead = null,
  now = () => Date.now(), readVersion = readRepoVersion, intervalMinutes = DEFAULT_REPO_CHECK_INTERVAL_MINUTES,
  checksPath = null,
} = {}) {
  if (!ctx || !store) throw new Error('createRepoDescriptionService requires ctx and store')
  const file = storePath ?? path.join(stateDir, 'repo-descriptions.json')
  const descriptions = openRepoDescriptionStore(file)
  const clock = () => { const value = typeof now === 'function' ? now() : now; return Number.isFinite(value) ? value : Date.now() }
  const iso = at => new Date(at).toISOString()
  const checksFile = checksPath ?? path.join(stateDir, 'repo-description-checks.json')
  const readVersionFn = typeof readVersion === 'function' ? readVersion : readRepoVersion
  let checkConfig = loadCheckConfig()
  function loadCheckConfig() {
    const defaults = { enabled: true, intervalMinutes: normalizeCheckMinutes(intervalMinutes) }
    try {
      const parsed = JSON.parse(fs.readFileSync(checksFile, 'utf8'))
      if (parsed && typeof parsed === 'object' && parsed.defaults && typeof parsed.defaults === 'object') {
        return {
          version: CHECK_CONFIG_VERSION,
          defaults: {
            enabled: parsed.defaults.enabled !== false,
            intervalMinutes: normalizeCheckMinutes(parsed.defaults.intervalMinutes, defaults.intervalMinutes),
          },
          spaces: parsed.spaces && typeof parsed.spaces === 'object' && !Array.isArray(parsed.spaces) ? { ...parsed.spaces } : {},
        }
      }
    } catch { /* absent or unreadable config falls back to the default daily schedule */ }
    return { version: CHECK_CONFIG_VERSION, defaults, spaces: {} }
  }
  function persistCheckConfig() {
    fs.mkdirSync(path.dirname(checksFile), { recursive: true })
    const temp = checksFile + '.' + process.pid + '.tmp'
    fs.writeFileSync(temp, JSON.stringify(checkConfig, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, checksFile)
  }
  function checkSettingsFor(spaceId) {
    const own = checkConfig.spaces[spaceId] && typeof checkConfig.spaces[spaceId] === 'object' ? checkConfig.spaces[spaceId] : {}
    return {
      enabled: own.enabled !== undefined ? own.enabled === true : checkConfig.defaults.enabled,
      intervalMinutes: normalizeCheckMinutes(own.intervalMinutes, checkConfig.defaults.intervalMinutes),
      inherited: { enabled: own.enabled === undefined, intervalMinutes: own.intervalMinutes === undefined },
    }
  }
  const locks = new Map()
  let epoch = 0
  let disposed = false

  function mergeIssueKey(existingKeys, issueKey) {
    const list = Array.isArray(existingKeys) ? existingKeys.filter(item => typeof item === 'string' && item !== '') : []
    const key = typeof issueKey === 'string' ? issueKey.trim() : ''
    if (!key || list.includes(key)) return { issueKeys: list, added: false }
    return { issueKeys: [...list, key], added: true }
  }

  function resolveActiveManagerTarget(pending) {
    if (disposed) return null
    const space = store.getSpace(pending.spaceId)
    if (!space || spaceLifecycleOf(space) !== 'active') return null
    if (typeof canAct === 'function' && canAct(space.id) !== true) return null
    if (!allSpaceRepos(space).some(repo => repositoryKey(repo) === pending.repositoryKey)) return null
    const target = resolveSpaceManagerTarget({ spaceId: space.id, store, managerHandoverStore, workspaceRegistry: ctx.workspaceRegistry,
      intakes: intakeStore?.listTakeovers?.().filter(record => !record.standalone) ?? [] })
    if (!target.ok || target.sessionId === pending.ownerSessionId) return null
    return target
  }

  function notifyManager(pending, { status, saved = null, reason = null } = {}) {
    if (pending?.notifyManager !== true) return
    const target = resolveActiveManagerTarget(pending)
    if (!target) return
    const opEpoch = epoch
    const requestId = `hive:repo-note-notify:${pending.requestId}:${status}`
    const repoLabel = pending.repoName ?? pending.repositoryKey ?? pending.workspaceId
    const issueLabel = Array.isArray(pending.issueKeys) && pending.issueKeys.length > 0 ? pending.issueKeys.join('、') : '未指定'
    const text = status === 'ready'
      ? `[HIVE-REPO-NOTE-READY] 仓库「${repoLabel}」说明已就绪（r${saved?.revision ?? 1}），关联工单：${issueLabel}。简介：${saved?.description?.summary ?? ''}。请调用 hive_read_project_map 继续原交办。（系统通知，非用户新授权）`
      : `[HIVE-REPO-NOTE-FAILED] 仓库「${repoLabel}」说明生成失败，关联工单：${issueLabel}。原因：${reason ?? '未知'}。已停止自动重试。（系统通知，非用户新授权）`
    Promise.resolve().then(() => attemptWakeDelivery({
      sessionId: target.sessionId,
      requestId,
      text: redactSensitiveText(text),
      sessionController: ctx.sessionController,
      canSend: () => opEpoch === epoch && resolveActiveManagerTarget(pending)?.sessionId === target.sessionId,
      targetLabel: 'space manager session',
    })).catch(() => {})
  }

  function authorizeProjectRead(space, agent) {
    if (typeof authorizeRead !== 'function') {
      throw new RepoDescriptionError('READ_AUTH_UNAVAILABLE', '缺少项目地图读取权限判定，拒绝读取仓库说明。')
    }
    return authorizeRead({ space, agent })
  }

  function requireSpace(spaceId) {
    const id = typeof spaceId === 'string' ? spaceId.trim() : ''
    if (!id) throw new RepoDescriptionError('SPACE_ID_REQUIRED', '必须提供空间 ID。')
    const space = store.getSpace(id)
    if (!space) throw new RepoDescriptionError('SPACE_NOT_FOUND', `空间不存在：${id}`)
    return space
  }

  function assertActive(space) {
    const lifecycle = spaceLifecycleOf(space)
    if (lifecycle !== 'active') throw new RepoDescriptionError('SPACE_NOT_ACTIVE', `空间「${space.name}」当前为 ${lifecycle}，不能生成仓库说明。`)
    if (typeof canAct === 'function' && canAct(space.id) !== true) {
      throw new RepoDescriptionError('SPACE_NOT_ACTIVE', `空间「${space.name}」当前不可执行操作，不能生成仓库说明。`)
    }
  }

  function resolveBusinessRepo(space, selector) {
    const repo = resolveRepository(space, selector)
    if (space.multiRepoMode && space.coordinationRepo && repo.workspaceId === space.coordinationRepo.workspaceId) {
      throw new RepoDescriptionError('COORDINATION_REPO_SKIPPED', `协调仓库「${displayRepository(repo)}」不生成仓库说明。`)
    }
    return repo
  }

  function assertAuthorizedSource(space, repo, fromSessionId) {
    const sessionId = typeof fromSessionId === 'string' ? fromSessionId.trim() : ''
    if (!sessionId) throw new RepoDescriptionError('INVALID_SOURCE', '缺少原生调用会话身份，无法确认仓库说明请求来源。')
    if (repo.owner.sessionId === sessionId) throw new RepoDescriptionError('OWNER_SELF_REQUEST', '仓库负责人不能向自己请求生成仓库说明。')
    if (typeof assertCoordinator === 'function' && assertCoordinator(space.id, sessionId) === true) return
    const registry = ctx.workspaceRegistry
    const sourceWorkspace = registry?.list?.().find(item => Array.isArray(item.sessionIds) && item.sessionIds.includes(sessionId))
    if (!sourceWorkspace) throw new RepoDescriptionError('INVALID_SOURCE', `发起会话未登记在任何原生工作区：${sessionId}`)
    if (matchesBinding(registry, sourceWorkspace, repo)) return
    if (space.multiRepoMode && space.coordinationRepo && matchesBinding(registry, sourceWorkspace, space.coordinationRepo)) return
    throw new RepoDescriptionError('SOURCE_WORKSPACE_MISMATCH', `发起会话所属工作区「${sourceWorkspace.title ?? sourceWorkspace.id}」无权为该仓库请求生成说明。`)
  }

  function projectItem(space, repo) {
    const key = repositoryKey(repo)
    const record = descriptions.getRecord(space.id, key)
    const pending = descriptions.getPending(space.id, key)
    const hasDescription = Boolean(record?.description)
    const status = hasDescription ? 'ready' : record?.failure ? 'failed' : pending ? 'pending' : 'missing'
    return {
      ...baseView(space, repo),
      owner: ownerView(repo),
      status,
      summary: hasDescription ? record.description.summary : null,
      hasDetail: hasDescription,
      revision: record?.revision ?? 0,
      updatedAt: record?.updatedAt ?? null,
      version: record?.version ?? null,
      checkedAt: record?.checkedAt ?? null,
      check: record?.check ? { ...record.check } : null,
      pending: pending
        ? {
          requestId: pending.requestId,
          createdAt: pending.createdAt,
          delivered: pending.delivered === true,
          refresh: pending.refresh === true,
          check: pending.check === true,
        }
        : null,
      failure: record?.failure ?? null,
    }
  }

  function coordinationView(space) {
    if (!space.multiRepoMode || !space.coordinationRepo) return null
    const repo = space.coordinationRepo
    return {
      ...baseView(space, repo),
      owner: ownerView(repo),
      status: 'skipped',
      skipped: true,
      reason: '协调仓不生成仓库说明。',
    }
  }

  function listProjectMap({ spaceId, agent } = {}) {
    const space = requireSpace(spaceId)
    authorizeProjectRead(space, agent)
    const repositories = allSpaceRepos(space)
      .filter(repo => !(space.multiRepoMode && space.coordinationRepo && repo.workspaceId === space.coordinationRepo.workspaceId))
      .map(repo => projectItem(space, repo))
    return {
      spaceId: space.id,
      spaceName: space.name,
      multiRepoMode: space.multiRepoMode === true,
      coordination: coordinationView(space),
      repositories,
    }
  }

  function readRepositoryDescription({ spaceId, repository, agent } = {}) {
    const space = requireSpace(spaceId)
    authorizeProjectRead(space, agent)
    const repo = resolveBusinessRepo(space, repository)
    const item = projectItem(space, repo)
    const record = descriptions.getRecord(space.id, repositoryKey(repo))
    if (!record?.description) {
      if (item.pending) throw new RepoDescriptionError('DESCRIPTION_PENDING', `仓库「${item.repoName}」的说明正在按需生成中。`)
      const reason = record?.failure?.reason ? `最近一次生成失败：${record.failure.reason}` : '尚未生成；请指定该仓库按需生成。'
      throw new RepoDescriptionError('DESCRIPTION_MISSING', `仓库「${item.repoName}」暂无有效说明：${reason}`)
    }
    return {
      spaceId: space.id,
      spaceName: space.name,
      multiRepoMode: space.multiRepoMode === true,
      coordination: coordinationView(space),
      repository: {
        ...item,
        description: structuredClone(record.description),
        entryPoints: {
          workspacePath: repo.workspacePath,
          devBranch: repo.devBranch?.name ?? null,
          resources: [...(record.description.resources ?? [])],
        },
        generatedAt: record.updatedAt,
        source: record.source ? { ...record.source } : null,
      },
    }
  }

  function withLock(key, task) {
    const previous = locks.get(key) ?? Promise.resolve()
    const run = previous.catch(() => {}).then(task)
    const settled = run.catch(() => {})
    locks.set(key, settled)
    return run.finally(() => { if (locks.get(key) === settled) locks.delete(key) })
  }

  function failPending(pending, reason, { notify = true } = {}) {
    reason = redactSensitiveText(reason)
    // Only the still-current pending request may settle. A late completion
    // from an older request must never clear or overwrite a newer attempt or
    // an already-saved valid version.
    const current = descriptions.getPending(pending.spaceId, pending.repositoryKey)
    if (!current || current.requestId !== pending.requestId) return false
    descriptions.clearPending(pending.spaceId, pending.repositoryKey)
    const at = clock()
    const timestamp = iso(at)
    if (pending.check === true) {
      // A failed scheduled check keeps the previously valid description, its
      // revision/time/source and last confirmed version untouched. Only the
      // failure and attempt time advance so the next retry waits one interval.
      descriptions.recordCheck({
        spaceId: pending.spaceId,
        repositoryKey: pending.repositoryKey,
        checkedAt: timestamp,
        check: { outcome: 'failed', at: timestamp, reason, fromVersion: pending.fromVersion ?? null, toVersion: pending.toVersion ?? null },
        failure: {
          kind: 'version-check',
          reason,
          at: timestamp,
          checkedAt: timestamp,
          requestId: pending.requestId,
          refresh: false,
          manual: false,
          fromVersion: pending.fromVersion ?? null,
          toVersion: pending.toVersion ?? null,
        },
      })
      if (notify) notifyManager(current, { status: 'failed', reason })
      return true
    }
    descriptions.markFailed({
      spaceId: pending.spaceId,
      repositoryKey: pending.repositoryKey,
      workspaceId: pending.workspaceId,
      repoName: pending.repoName,
      workspacePath: pending.workspacePath,
      devBranch: pending.devBranch,
      reason,
      kind: pending.kind ?? 'manual',
      requestId: pending.requestId,
      refresh: pending.refresh === true,
      ownerId: pending.ownerId,
      ownerSessionId: pending.ownerSessionId,
    })
    if (notify) notifyManager(current, { status: 'failed', reason })
    return true
  }

  function applyUnchanged(pending) {
    const current = descriptions.getPending(pending.spaceId, pending.repositoryKey)
    if (!current || current.requestId !== pending.requestId || pending.check !== true) return false
    const at = clock()
    const timestamp = iso(at)
    descriptions.clearPending(pending.spaceId, pending.repositoryKey)
    // Keep the original valid description verbatim: no new revision, source or
    // updatedAt. Only the confirmed version baseline advances.
    descriptions.recordCheck({
      spaceId: pending.spaceId,
      repositoryKey: pending.repositoryKey,
      ...(pending.toVersion ? { version: pending.toVersion } : {}),
      checkedAt: timestamp,
      check: { outcome: 'current', at: timestamp, version: pending.toVersion ?? null },
      clearFailure: true,
    })
    return true
  }

  function applyNote(pending, note) {
    const current = descriptions.getPending(pending.spaceId, pending.repositoryKey)
    if (!current || current.requestId !== pending.requestId) return false
    if (pending.check === true && note.unchanged === true && note.description === null) return applyUnchanged(pending)
    const validation = validateRepositoryDescription(note.description)
    if (!validation.ok) {
      failPending(pending, validation.errors.join('；'))
      return false
    }
    const at = clock()
    const timestamp = iso(at)
    // Associate the valid description only with the version captured when the
    // request was dispatched, never with whatever HEAD happens to be when the
    // reply arrives. A commit made during generation is therefore still
    // detected by the next scheduled check instead of being silently blessed.
    const confirmedVersion = pending.check === true
      ? (pending.toVersion ?? pending.verifiedVersion ?? null)
      : (pending.verifiedVersion ?? null)
    const versionCaptured = typeof confirmedVersion === 'string' && confirmedVersion !== ''
    // Initial generation only: its first scheduled poll must compare HEAD even
    // if it arrives before the configured interval, so a commit between the
    // request-time capture and that first poll is detected instead of blessed.
    // Manual refreshes reset the normal interval from their reply time while
    // still binding the captured request-time version, never the reply HEAD.
    const firstPollAfterInitial = pending.check !== true && pending.refresh !== true && (pending.baseRevision ?? 0) === 0
    descriptions.clearPending(pending.spaceId, pending.repositoryKey)
    const saved = descriptions.saveRecord({
      spaceId: pending.spaceId,
      repositoryKey: pending.repositoryKey,
      workspaceId: pending.workspaceId,
      repoName: pending.repoName,
      workspacePath: pending.workspacePath,
      devBranch: pending.devBranch,
      description: validation.value,
      ...(versionCaptured ? { version: confirmedVersion } : {}),
      checkedAt: timestamp,
      check: versionCaptured
        ? { outcome: 'current', at: timestamp, version: confirmedVersion, ...(firstPollAfterInitial ? { needsVerification: true } : {}) }
        : { outcome: pending.check === true ? 'current' : 'unverified', at: timestamp, version: null },
      source: {
        ownerId: pending.ownerId,
        ownerSessionId: pending.ownerSessionId,
        requestId: pending.requestId,
        promptRequestId: pending.promptRequestId,
        generatedAt: timestamp,
      },
    })
    notifyManager(current, { status: 'ready', saved })
    return true
  }

  function handleSessionEvent(session, event) {
    if (event?.type !== 'assistant/message') return
    const sessionId = typeof session?.id === 'string' ? session.id : ''
    if (!sessionId) return
    const text = messageText(event.data?.message)
    if (!text.includes(REPO_NOTE_MARKER)) return
    const candidates = descriptions.listPending().filter(item => item.ownerSessionId === sessionId)
    if (candidates.length === 0) return
    const parsed = parseRepoNotes(text)
    for (const note of parsed.notes) {
      const pending = candidates.find(item => item.requestId === note.requestId)
      if (!pending) continue
      if (note.unchanged === true && (!Object.prototype.hasOwnProperty.call(note, 'description') || note.description === null)) applyUnchanged(pending)
      else applyNote(pending, note)
    }
    if (parsed.notes.length === 0 && parsed.malformed.length > 0) {
      for (const pending of candidates) {
        if (parsed.notes.some(note => note.requestId === pending.requestId)) continue
        const ids = parsed.malformed.flatMap(item => String(item.raw ?? '').match(/repo-note-[A-Za-z0-9_-]+/g) ?? [])
        if (ids.length > 0 && !ids.includes(pending.requestId)) continue
        failPending(pending, (pending.check === true ? '仓库说明核对回复' : '负责人仓库说明回复') + '格式无法解析，需要 HIVE-REPO-NOTE 后跟包含 requestId 的合法 JSON。')
      }
    }
  }

  const register = () => {
    if (typeof ctx.on !== 'function') return () => {}
    const off = ctx.on('session/event', handleSessionEvent)
    return typeof off === 'function' ? off : () => {}
  }
  let unregister = null
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => {
      unregister = register()
      return () => { if (typeof unregister === 'function') unregister(); unregister = null }
    })
  } else {
    unregister = register()
  }

  async function generateRepositoryDescription({ spaceId, repository, fromSessionId, fromLabel = null, refresh = false, check = false, fromVersion = null, toVersion = null, scheduled = false, bindingInit = false }, issueKey = null) {
    const shouldNotify = issueKey !== null
    const explicitRefresh = refresh === true
    const versionCheck = check === true
    const opEpoch = epoch
    const assertCurrentEpoch = () => {
      if (opEpoch !== epoch) throw new RepoDescriptionError('CLEARED', 'Hive 数据已清除，仓库说明操作已取消。')
    }
    const space = requireSpace(spaceId)
    assertActive(space)
    const repo = resolveBusinessRepo(space, repository)
    // Binding initialization and scheduled checks are authorized by their
    // persisted switch/state and internal callers, never by model selectors.
    if (bindingInit !== true && scheduled !== true) assertAuthorizedSource(space, repo, fromSessionId)
    const key = repositoryKey(repo)
    const lockKey = `${space.id}::${key}`
    return withLock(lockKey, async () => {
      assertCurrentEpoch()
      const current = store.getSpace(space.id)
      if (!current) throw new RepoDescriptionError('SPACE_NOT_FOUND', `空间不存在：${space.id}`)
      assertActive(current)
      const currentRepo = allSpaceRepos(current).find(item => repositoryKey(item) === key)
      if (!currentRepo) throw new RepoDescriptionError('REPOSITORY_NOT_FOUND', `仓库已不在空间「${current.name}」中。`)
      const existing = descriptions.getRecord(space.id, key)
      if (existing?.description && !explicitRefresh && !versionCheck) {
        return {
          ...baseView(space, currentRepo),
          status: 'ready',
          reused: true,
          created: false,
          duplicate: false,
          delivered: false,
          refresh: false,
          requestId: null,
          ownerId: currentRepo.owner.id,
          ownerSessionId: currentRepo.owner.sessionId,
          createdSession: false,
          ...(shouldNotify ? { summary: existing.description.summary, revision: existing.revision ?? 0 } : {}),
        }
      }
      const pending = descriptions.getPending(space.id, key)
      if (pending) {
        const merged = shouldNotify ? mergeIssueKey(pending.issueKeys, issueKey) : { issueKeys: pending.issueKeys, added: false }
        if (shouldNotify && (pending.notifyManager !== true || merged.added)) {
          descriptions.setPending({ ...pending, notifyManager: true, issueKeys: merged.issueKeys })
        }
        return {
          ...baseView(space, currentRepo),
          status: 'pending',
          reused: false,
          created: false,
          duplicate: true,
          delivered: pending.delivered === true,
          refresh: pending.refresh === true || explicitRefresh,
          check: pending.check === true,
          baseRevision: pending.baseRevision ?? 0,
          requestId: pending.requestId,
          ownerId: currentRepo.owner.id,
          ownerSessionId: pending.ownerSessionId,
          createdSession: false,
        }
      }
      if (shouldNotify && existing?.failure) {
        return {
          ...baseView(space, currentRepo),
          status: 'failed',
          reused: false,
          created: false,
          duplicate: true,
          delivered: false,
          failed: true,
          retrySuppressed: true,
          failure: existing.failure,
          reason: existing.failure.reason,
          requestId: existing.failure.requestId ?? null,
          ownerId: currentRepo.owner.id,
          ownerSessionId: currentRepo.owner.sessionId ?? null,
          createdSession: false,
        }
      }
      if (typeof consult?.ensureOwnerForRepo !== 'function') {
        throw new RepoDescriptionError('OWNER_SERVICE_UNAVAILABLE', '负责人服务不可用，无法按需生成仓库说明。')
      }
      let owner
      try {
        owner = await consult.ensureOwnerForRepo({ spaceId: space.id, repository: key })
      } catch (error) {
        if (error?.code === 'CLEARED' || opEpoch !== epoch) throw new RepoDescriptionError('CLEARED', 'Hive 数据已清除，仓库说明操作已取消。')
        throw error
      }
      assertCurrentEpoch()
      let verifiedVersion = null
      if (!versionCheck && typeof readVersionFn === 'function') {
        // Capture the deterministic HEAD BEFORE asking the owner: initial
        // generation and manual refresh are associated with this observed
        // version, not a later read at reply arrival.
        try {
          const observed = await Promise.resolve(readVersionFn(currentRepo.workspacePath))
          if (observed?.ok === true && typeof observed.commit === 'string' && observed.commit !== '') verifiedVersion = observed.commit
        } catch { /* version association stays unverified; generation still proceeds */ }
      }
      assertCurrentEpoch()
      const requestId = `repo-note-${randomUUID()}`
      const promptRequestId = `hive:repo-note:${requestId}`
      const prompt = buildRepoNotePrompt({
        requestId,
        spaceId: space.id,
        repoName: currentRepo.repoName,
        workspaceId: currentRepo.workspaceId,
        workspacePath: currentRepo.workspacePath,
        devBranch: currentRepo.devBranch?.name,
        refresh: explicitRefresh,
        check: versionCheck,
        fromVersion: versionCheck ? fromVersion : null,
        toVersion: versionCheck ? toVersion : null,
        previousDescription: versionCheck ? (existing?.description ?? null) : null,
        verifiedVersion: versionCheck ? null : verifiedVersion,
      })
      const baseRevision = existing?.revision ?? 0
      const record = {
        requestId,
        promptRequestId,
        spaceId: space.id,
        workspaceId: currentRepo.workspaceId,
        repositoryKey: key,
        repoName: currentRepo.repoName,
        workspacePath: currentRepo.workspacePath,
        devBranch: currentRepo.devBranch?.name ?? null,
        ownerId: currentRepo.owner.id,
        ownerSessionId: owner.ownerSessionId,
        fromSessionId: fromSessionId ?? null,
        fromLabel: bindingInit ? 'binding' : (typeof fromLabel === 'string' && fromLabel.trim() ? fromLabel.trim() : null),
        ...(shouldNotify ? { kind: 'issue-handoff' } : {}),
        refresh: explicitRefresh,
        check: versionCheck,
        fromVersion: versionCheck ? fromVersion : null,
        toVersion: versionCheck ? toVersion : null,
        verifiedVersion: versionCheck ? (toVersion ?? null) : verifiedVersion,
        baseRevision,
        createdAt: iso(clock()),
        delivered: false,
        attempts: 0,
        ...(shouldNotify ? { notifyManager: true, issueKeys: mergeIssueKey([], issueKey).issueKeys } : {}),
      }
      descriptions.setPending(record)
      let delivered = false
      let failureReason = null
      try {
        const result = await ctx.sessionController.prompt(
          { requestId: promptRequestId, sessionId: owner.ownerSessionId, mode: 'queue', content: [{ type: 'text', text: prompt }] },
          new AbortController().signal,
        )
        delivered = result?.accepted === true
        if (!delivered) failureReason = '原生会话未接受仓库说明请求。'
      } catch (error) {
        if (opEpoch !== epoch) throw new RepoDescriptionError('CLEARED', 'Hive 数据已清除，仓库说明操作已取消。')
        failureReason = `投递仓库说明请求失败：${String(error?.message ?? error)}`
      }
      assertCurrentEpoch()
      if (delivered) {
        const latest = descriptions.getPending(space.id, key)
        if (latest && latest.requestId === requestId) {
          descriptions.setPending({ ...latest, delivered: true, deliveredAt: iso(clock()), attempts: (latest.attempts ?? 0) + 1 })
        }
      } else {
        failPending(record, failureReason, { notify: !shouldNotify })
        throw new RepoDescriptionError('OWNER_DELIVERY_FAILED', failureReason)
      }
      return {
        ...baseView(space, currentRepo),
        status: 'pending',
        reused: false,
        created: true,
        duplicate: false,
        delivered: true,
        refresh: explicitRefresh,
        check: versionCheck,
        baseRevision,
        requestId,
        ownerId: currentRepo.owner.id,
        ownerSessionId: owner.ownerSessionId,
        createdSession: owner.createdSession === true,
      }
    })
  }

  function repoCheckStatus({ spaceId, spaceIds = null } = {}) {
    const defaults = { ...checkConfig.defaults }
    if (spaceId !== undefined) {
      const space = requireSpace(spaceId)
      const settings = checkSettingsFor(space.id)
      return {
        spaceId: space.id,
        enabled: settings.enabled,
        intervalMinutes: settings.intervalMinutes,
        inherited: settings.inherited,
        default: defaults,
      }
    }
    return {
      enabled: defaults.enabled,
      intervalMinutes: defaults.intervalMinutes,
      default: defaults,
      // Without an explicit target, report only the overrides the caller is
      // actually authorized to see; the tool passes its authorized scope.
      spaces: Object.fromEntries(Object.keys(checkConfig.spaces).filter(id => spaceIds === null || spaceIds.includes(id)).map(id => {
        const settings = checkSettingsFor(id)
        return [id, { enabled: settings.enabled, intervalMinutes: settings.intervalMinutes, inherited: settings.inherited }]
      })),
    }
  }

  function configureRepoChecks({ spaceId, enabled, intervalMinutes } = {}) {
    if (enabled === undefined && intervalMinutes === undefined) {
      throw new RepoDescriptionError('INVALID_CHECK_CONFIG', '至少提供 enabled 或 intervalMinutes。')
    }
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      throw new RepoDescriptionError('INVALID_CHECK_CONFIG', 'enabled 必须是布尔值。')
    }
    const patch = {}
    if (enabled !== undefined) patch.enabled = enabled
    if (intervalMinutes !== undefined) patch.intervalMinutes = normalizeCheckMinutes(intervalMinutes)
    if (spaceId !== undefined) {
      const space = requireSpace(spaceId)
      const previous = checkConfig.spaces[space.id] && typeof checkConfig.spaces[space.id] === 'object' ? checkConfig.spaces[space.id] : {}
      checkConfig.spaces[space.id] = { ...previous, ...patch }
      persistCheckConfig()
      return repoCheckStatus({ spaceId: space.id })
    }
    checkConfig.defaults = { ...checkConfig.defaults, ...patch }
    persistCheckConfig()
    return repoCheckStatus()
  }

  let checkChain = Promise.resolve()
  function tickRepoChecks() {
    const run = checkChain.catch(() => {}).then(runRepoChecks)
    checkChain = run.catch(() => {})
    return run
  }

  async function runRepoChecks() {
    const at = clock()
    const timestamp = iso(at)
    const results = []
    for (const space of store.listSpaces()) {
      const repos = allSpaceRepos(space)
      for (const repo of repos) {
        const key = repositoryKey(repo)
        const item = { spaceId: space.id, repositoryKey: key, repoName: repo.repoName ?? repo.displayName ?? repo.workspaceId }
        if (space.multiRepoMode && space.coordinationRepo && repo.workspaceId === space.coordinationRepo.workspaceId) {
          results.push({ ...item, outcome: 'coordination-skipped' })
          continue
        }
        const record = descriptions.getRecord(space.id, key)
        if (!record?.description) {
          // Never initialized means never visited by the schedule: no Git read,
          // no owner wake, no placeholder record.
          results.push({ ...item, outcome: 'uninitialized' })
          continue
        }
        const settings = checkSettingsFor(space.id)
        const active = spaceLifecycleOf(space) === 'active' && (typeof canAct !== 'function' || canAct(space.id) === true)
        if (!settings.enabled || !active) {
          results.push({ ...item, outcome: 'disabled', version: record.version ?? null })
          continue
        }
        const pending = descriptions.getPending(space.id, key)
        if (pending) {
          results.push({ ...item, outcome: pending.check === true ? 'checking' : 'pending', version: record.version ?? null, requestId: pending.requestId })
          continue
        }
        const intervalMs = settings.intervalMinutes * 60_000
        const last = typeof record.checkedAt === 'string' ? Date.parse(record.checkedAt) : NaN
        const freshBaseline = (record.version === null) && record.check?.outcome !== 'failed'
        const needsVerification = record.check?.needsVerification === true
        if (!freshBaseline && !needsVerification && Number.isFinite(last) && at - last < intervalMs) {
          results.push({
            ...item,
            outcome: at === last && record.check?.outcome === 'current' ? 'current' : 'not-due',
            version: record.version ?? null,
            checkedAt: record.checkedAt ?? null,
          })
          continue
        }
        let observed
        try {
          observed = await Promise.resolve(readVersionFn(repo.workspacePath))
        } catch (error) {
          observed = { ok: false, reason: String(error?.message ?? error) }
        }
        if (!observed || observed.ok !== true || typeof observed.commit !== 'string' || observed.commit === '') {
          const reason = String(observed?.reason ?? '无法读取仓库 Git 版本。')
          descriptions.recordCheck({
            spaceId: space.id,
            repositoryKey: key,
            checkedAt: timestamp,
            check: { outcome: 'failed', at: timestamp, reason, kind: 'version-read' },
            failure: { kind: 'version-read', reason, at: timestamp, checkedAt: timestamp, requestId: null, refresh: false, manual: false },
          })
          results.push({ ...item, outcome: 'failed', reason, version: record.version ?? null })
          continue
        }
        if (freshBaseline) {
          descriptions.recordCheck({
            spaceId: space.id,
            repositoryKey: key,
            version: observed.commit,
            checkedAt: timestamp,
            check: { outcome: 'baseline', at: timestamp, version: observed.commit },
            clearFailure: true,
          })
          results.push({ ...item, outcome: 'baseline', version: observed.commit })
          continue
        }
        if (observed.commit === record.version) {
          descriptions.recordCheck({
            spaceId: space.id,
            repositoryKey: key,
            checkedAt: timestamp,
            check: { outcome: 'current', at: timestamp, version: observed.commit },
            clearFailure: true,
          })
          results.push({ ...item, outcome: 'current', version: observed.commit })
          continue
        }
        // Version changed deterministically: only now wake the owner, with the
        // old/new version and current valid description so unchanged duties can
        // be kept verbatim. The confirmed version advances only on a valid reply.
        try {
          const queued = await requestRepositoryDescription({
            spaceId: space.id,
            repository: key,
            fromSessionId: null,
            fromLabel: '版本核对',
            refresh: false,
            check: true,
            fromVersion: record.version ?? null,
            toVersion: observed.commit,
            scheduled: true,
          })
          results.push({
            ...item,
            outcome: 'queued',
            version: record.version ?? null,
            fromVersion: record.version ?? null,
            toVersion: observed.commit,
            requestId: queued.requestId ?? null,
            ownerSessionId: queued.ownerSessionId ?? null,
          })
        } catch (error) {
          const reason = String(error?.message ?? error)
          if (error?.code !== 'CLEARED') {
            descriptions.recordCheck({
              spaceId: space.id,
              repositoryKey: key,
              checkedAt: timestamp,
              check: { outcome: 'failed', at: timestamp, reason },
              failure: { kind: 'version-check', reason, at: timestamp, checkedAt: timestamp, requestId: null, refresh: false, manual: false },
            })
          }
          results.push({ ...item, outcome: 'failed', reason, version: record.version ?? null })
        }
      }
    }
    return results
  }

  async function requestRepositoryDescription(args = {}) {
    return generateRepositoryDescription(args)
  }

  /** Ensure a repo description after manager handoff; notifies the space's current active manager once on async settlement. */
  async function ensureForIssue({ spaceId, repository, fromSessionId, issueKey = null } = {}) {
    const opEpoch = epoch
    const space = requireSpace(spaceId)
    const target = resolveRepository(space, repository)
    const normalizedIssue = typeof issueKey === 'string' && issueKey.trim() !== '' ? issueKey.trim() : null
    if (space.multiRepoMode && space.coordinationRepo && target.workspaceId === space.coordinationRepo.workspaceId) {
      return { ...baseView(space, target), status: 'skipped', skipped: true, reused: false, created: false, duplicate: false, delivered: false, failed: false, issueKey: normalizedIssue, reason: '协调仓不生成仓库说明。' }
    }
    const repo = resolveBusinessRepo(space, repository)
    const sessionId = typeof fromSessionId === 'string' ? fromSessionId.trim() : ''
    if (!sessionId) throw new RepoDescriptionError('INVALID_SOURCE', '缺少主管会话身份，无法自动补建仓库说明。')
    if (repo.owner.sessionId === sessionId) throw new RepoDescriptionError('OWNER_SELF_REQUEST', '仓库负责人不能向自己请求生成仓库说明。')
    if (typeof assertCoordinator !== 'function' || assertCoordinator(space.id, sessionId) !== true) {
      throw new RepoDescriptionError('COORDINATOR_SESSION_REQUIRED', '仅当前空间主管可触发交办后的仓库说明自动补建。')
    }
    const key = repositoryKey(repo)
    const existing = descriptions.getRecord(space.id, key)
    if (existing?.description) {
      return { ...baseView(space, repo), status: 'ready', skipped: false, reused: true, created: false, duplicate: false, delivered: false, failed: false, summary: existing.description.summary, revision: existing.revision ?? 0, requestId: null, ownerId: repo.owner.id, ownerSessionId: repo.owner.sessionId ?? null, createdSession: false, issueKey: normalizedIssue }
    }
    const active = spaceLifecycleOf(space) === 'active' && (typeof canAct !== 'function' || canAct(space.id) === true)
    if (!active) {
      return { ...baseView(space, repo), status: 'skipped', skipped: true, reused: false, created: false, duplicate: false, delivered: false, failed: false, code: 'SPACE_NOT_ACTIVE', reason: `空间「${space.name}」当前不可执行操作，暂不自动生成仓库说明。`, issueKey: normalizedIssue }
    }
    try {
      const outcome = await generateRepositoryDescription({
        spaceId: space.id, repository: key, fromSessionId: sessionId,
        fromLabel: normalizedIssue ? `交办 ${normalizedIssue}` : '主管交办',
      }, normalizedIssue ?? '')
      return { ...outcome, skipped: false, failed: outcome.status === 'failed', issueKey: normalizedIssue }
    } catch (error) {
      const reason = redactSensitiveText(error?.message ?? error)
      if (error?.code !== 'CLEARED' && opEpoch === epoch && !descriptions.getRecord(space.id, key)?.failure && !descriptions.getPending(space.id, key)) {
        try {
          descriptions.markFailed({
            spaceId: space.id, repositoryKey: key, workspaceId: repo.workspaceId,
            repoName: repo.repoName, workspacePath: repo.workspacePath, devBranch: repo.devBranch?.name ?? null,
            reason, kind: 'issue-handoff', requestId: null, refresh: false,
            ownerId: repo.owner.id, ownerSessionId: repo.owner.sessionId ?? null,
          })
        } catch { /* ignore late write after clear */ }
      }
      const after = descriptions.getRecord(space.id, key)
      return { ...baseView(space, repo), status: 'failed', skipped: false, reused: false, created: false, duplicate: false, delivered: false, failed: true, retrySuppressed: false, failure: after?.failure ?? null, requestId: after?.failure?.requestId ?? null, code: typeof error?.code === 'string' ? error.code : 'REQUEST_FAILED', reason, issueKey: normalizedIssue }
    }
  }

  /**
   * Binding initialization (#142). The switch lives on the space and defaults to
   * off. Only new business bindings call this from the real bind entrypoints;
   * coordination repos are skipped first, repeated requests reuse the single
   * description record without waking, and a failed attempt records stale data
   * while keeping any valid version, revision, and the committed binding intact.
   * The shared generation path captures the real request-time HEAD for the
   * periodic version check. A pending delivery is not an updated description.
   */
  async function initializeRepositoryDescriptionOnBind({ spaceId, workspaceId, repository = null } = {}) {
    const space = requireSpace(spaceId)
    const selector = repository ?? workspaceId
    const target = resolveRepository(space, selector)
    if (space.multiRepoMode && space.coordinationRepo && target.workspaceId === space.coordinationRepo.workspaceId) {
      return {
        ...baseView(space, target), status: 'skipped', skipped: true, updated: false,
        delivered: false, reused: false, created: false, reason: '协调仓不生成仓库说明。',
      }
    }
    const repo = resolveBusinessRepo(space, selector)
    if (space.repoDescriptionInitOnBind !== true) {
      return {
        ...baseView(space, repo), status: 'skipped', skipped: true, updated: false,
        delivered: false, reused: false, created: false, reason: '绑定初始化仓库说明默认关闭。',
      }
    }
    try {
      const outcome = await generateRepositoryDescription({
        spaceId: space.id, repository: repo.workspaceId, fromSessionId: null,
        fromLabel: 'binding', refresh: false, bindingInit: true,
      })
      // Delivery acceptance only queues the owner turn. The authoritative note
      // settles asynchronously through the shared pending/version record path.
      return { ...outcome, skipped: false, updated: false, trigger: 'binding' }
    } catch (error) {
      const reason = String(error?.message ?? error)
      if (error?.code === 'CLEARED') {
        return {
          ...baseView(space, repo), status: 'failed', skipped: false, updated: false,
          delivered: false, reused: false, created: false, trigger: 'binding', reason,
        }
      }
      const latestSpace = store.getSpace(space.id) ?? space
      const latestRepo = allSpaceRepos(latestSpace).find(item => repositoryKey(item) === repositoryKey(repo)) ?? repo
      const latestItem = projectItem(latestSpace, latestRepo)
      // Delivery failures already carry their pending request context. Earlier
      // failures (owner creation, space paused) still need a visible reason.
      if (!latestItem.failure && !latestItem.pending) {
        try {
          descriptions.markFailed({
            spaceId: latestSpace.id, repositoryKey: repositoryKey(latestRepo),
            workspaceId: latestRepo.workspaceId, repoName: latestRepo.repoName,
            workspacePath: latestRepo.workspacePath, devBranch: latestRepo.devBranch?.name ?? null,
            reason, kind: 'manual', requestId: typeof error?.requestId === 'string' ? error.requestId : null,
            refresh: false, ownerId: latestRepo.owner.id, ownerSessionId: latestRepo.owner.sessionId ?? null,
          })
        } catch { /* A cleared store must never be repopulated by a late failure. */ }
        const after = projectItem(store.getSpace(latestSpace.id) ?? latestSpace, latestRepo)
        return {
          ...baseView(latestSpace, latestRepo), owner: ownerView(latestRepo),
          status: after.status, summary: after.summary, hasDetail: after.hasDetail,
          revision: after.revision, updatedAt: after.updatedAt, version: after.version,
          checkedAt: after.checkedAt, check: after.check, pending: after.pending, failure: after.failure,
          skipped: false, updated: false, delivered: false, reused: false, created: false, trigger: 'binding', reason,
        }
      }
      return {
        ...latestItem, status: latestItem.status === 'pending' ? 'failed' : latestItem.status,
        skipped: false, updated: false, delivered: false, reused: false, created: false, trigger: 'binding', reason,
      }
    }
  }

  /**
   * Explicit batch initialization (#133): only user-selected business repositories
   * are handled. Each repository reuses the same single-description store and
   * serialized owner creation as the single request; binding or reading the map
   * never comes here. All selectors and caller authority are checked before the
   * first owner is woken, then each repository settles independently so one
   * failed delivery does not discard or repeat another repository's result.
   */
  async function requestRepositoryDescriptions({ spaceId, repositories, fromSessionId, fromLabel = null, userText = null } = {}) {
    const space = requireSpace(spaceId)
    assertActive(space)
    if (!Array.isArray(repositories) || repositories.length === 0) {
      throw new RepoDescriptionError('REPOSITORIES_REQUIRED', '请显式选择至少一个业务仓库进行批量初始化。')
    }
    const requested = []
    const requestedKeys = new Set()
    for (const selector of repositories) {
      if (typeof selector !== 'string' || selector.trim() === '') {
        throw new RepoDescriptionError('INVALID_REPOSITORY_SELECTOR', '批量初始化中的仓库选择必须是非空字符串（workspaceId、完整 owner/repo 或仓库名）。')
      }
      const repo = resolveRepository(space, selector)
      const key = repositoryKey(repo)
      if (requestedKeys.has(key)) continue
      requestedKeys.add(key)
      requested.push(repo)
    }
    // Trusted current native user text bounds the model's requested selectors. A
    // narrower model request is allowed; an extra selector can never expand scope.
    const { repositoryKeys } = resolveRepositoryInitializationIntent({ space, text: userText })
    const authorized = new Set(repositoryKeys)
    const outsideScope = requested.filter(repo => !authorized.has(repositoryKey(repo)))
    const effective = requested.filter(repo => authorized.has(repositoryKey(repo)))
    if (effective.length === 0) {
      if (outsideScope.length > 0) {
        const names = outsideScope.map(repo => displayRepository(repo) || repo.repoName || repo.workspaceId).join('、')
        throw new RepoDescriptionError('USER_REQUEST_SCOPE_MISMATCH', `模型请求的仓库不在当前原生用户回合明确选择范围内：${names}；未唤醒任何负责人。`)
      }
      throw new RepoDescriptionError('USER_SELECTION_REQUIRED', '模型请求为空，且当前原生用户回合没有明确选择要初始化的仓库；未唤醒任何负责人。')
    }
    const selected = []
    const skipped = []
    for (const repo of effective) {
      if (space.multiRepoMode && space.coordinationRepo && repo.workspaceId === space.coordinationRepo.workspaceId) {
        skipped.push(coordinationView(space))
        continue
      }
      assertAuthorizedSource(space, repo, fromSessionId)
      selected.push(repo)
    }
    const items = []
    for (const repo of selected) {
      const priorOwnerSessionId = repo.owner.sessionId ?? null
      try {
        const outcome = await requestRepositoryDescription({
          spaceId: space.id,
          repository: repo.workspaceId,
          fromSessionId,
          fromLabel,
        })
        items.push(outcome)
      } catch (error) {
        const latestSpace = store.getSpace(space.id) ?? space
        const latestRepo = allSpaceRepos(latestSpace).find(candidate => candidate.workspaceId === repo.workspaceId) ?? repo
        const ownerSessionId = latestRepo.owner.sessionId ?? null
        items.push({
          ...baseView(latestSpace, latestRepo),
          owner: ownerView(latestRepo),
          status: 'failed',
          reused: priorOwnerSessionId !== null,
          created: false,
          duplicate: false,
          delivered: false,
          requestId: null,
          ownerId: latestRepo.owner.id,
          ownerSessionId,
          createdSession: priorOwnerSessionId === null && ownerSessionId !== null,
          error: {
            code: typeof error?.code === 'string' ? error.code : 'REQUEST_FAILED',
            message: String(error?.message ?? error),
          },
        })
      }
    }
    return {
      spaceId: space.id,
      spaceName: space.name,
      multiRepoMode: space.multiRepoMode === true,
      items,
      skipped,
      outsideScope: outsideScope.map(repo => ({
        ...baseView(space, repo),
        owner: ownerView(repo),
        status: 'ignored',
        ignored: true,
        reason: '未被当前原生用户回合选中，未执行。',
      })),
    }
  }


  return {
    listProjectMap,
    readRepositoryDescription,
    requestRepositoryDescription,
    ensureForIssue,
    tickRepoChecks,
    requestRepositoryDescriptions,
    initializeRepositoryDescriptionOnBind,
    repoCheckStatus,
    configureRepoChecks,
    clearAll() {
      epoch += 1
      descriptions.clearAll()
    },
    describeProjectMap: listProjectMap,
    describeRepository: readRepositoryDescription,
    memoryOverview: () => ({ adapterConfigured: false, descriptionStore: 'local', path: file }),
    dispose() {
      disposed = true
      if (typeof unregister === 'function') unregister()
      unregister = null
    },
  }
}
