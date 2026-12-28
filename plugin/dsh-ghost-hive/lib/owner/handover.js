import { normalizeSelection } from '../model-settings.js'
import { listInFlightIssues } from '../lifecycle.js'
import { matchesBinding } from '../workspace.js'
import { allSpaceRepos, resolveRepository, repositoryKey } from '../multi-repo.js'
import { OWNER_LIMITS } from '../store.js'
import { OwnerHandoverError } from './handover-store.js'

const isText = value => typeof value === 'string' && value.trim() !== ''
const clone = value => structuredClone(value)

function normalizePatch(patch = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new OwnerHandoverError('INVALID_PATCH', '负责人交接或配置参数无效。')
  const result = {}
  if (Object.prototype.hasOwnProperty.call(patch, 'model')) result.model = patch.model === null ? null : normalizeSelection(patch.model)
  if (Object.prototype.hasOwnProperty.call(patch, 'permissionPreset')) {
    if (patch.permissionPreset !== null && !isText(patch.permissionPreset)) throw new OwnerHandoverError('INVALID_PERMISSION', '权限预设必须是非空字符串或 null。')
    result.permissionPreset = patch.permissionPreset === null ? null : patch.permissionPreset.trim()
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'supplement')) {
    if (typeof patch.supplement !== 'string') throw new OwnerHandoverError('INVALID_SUPPLEMENT', '补充提示必须是字符串。')
    if (patch.supplement.length > OWNER_LIMITS.supplement) throw new OwnerHandoverError('SUPPLEMENT_TOO_LONG', `补充提示不能超过 ${OWNER_LIMITS.supplement} 个字符。`)
    result.supplement = patch.supplement
  }
  return result
}

function formatModel(model) {
  if (!model) return '宿主默认'
  return `${model.provider}/${model.model}${model.reasoningEffort ? '/' + model.reasoningEffort : ''}`
}

function formatBrief(brief) {
  const owner = brief.owner
  const lines = []
  lines.push(`你是 Ghost Hive 仓库「${brief.repository.displayName}」的仓库负责人，承接原仓库负责人职责。`)
  lines.push(`当前有效会话：${owner.sessionId}（第 ${owner.generation} 代）`)
  lines.push(`负责人身份：${owner.ownerId} · 显示名「${owner.displayName}」`)
  lines.push(`当前有效模型：${formatModel(owner.model)}`)
  lines.push(`当前有效权限预设：${owner.permissionPreset ?? '宿主默认'}`)
  lines.push(`职责：${owner.responsibility || '按仓库职责处理本仓咨询、安排与验收；正式开发交受管执行者。'}`)
  lines.push(`补充提示：${owner.supplement || '未设置'}`)
  lines.push(`旧会话（只可只读查看，不复制历史正文）：${brief.oldSessions.length ? brief.oldSessions.join('、') : '无'}`)
  lines.push(`待办任务（${brief.pendingTasks.length}）：${brief.pendingTasks.length ? brief.pendingTasks.map(item => `${item.key}${item.title ? ' ' + item.title : ''}`).join('；') : '无'}`)
  lines.push(`在途任务（${brief.inFlight.length}）：${brief.inFlight.length ? brief.inFlight.map(item => `${item.key}${item.title ? ' ' + item.title : ''}`).join('；') : '无'}`)
  lines.push(`未决咨询（${brief.pendingConsultations.length}）：${brief.pendingConsultations.length ? brief.pendingConsultations.map(item => `${item.consultId}：${item.question}`).join('；') : '无'}`)
  lines.push(`异常（${brief.exceptions.length}）：${brief.exceptions.length ? brief.exceptions.map(item => `${item.issueKey ?? ''}${item.issueKey ? ' ' : ''}${item.kind}:${item.detail}`).join('；') : '无'}`)
  lines.push(`待决事项（${brief.pendingDecisions.length}）：${brief.pendingDecisions.length ? brief.pendingDecisions.map(item => `${item.issueKey ?? ''} ${item.title ?? item.type ?? ''}`).join('；') : '无'}`)
  if (brief.recovery) {
    lines.push(`旧会话状态（${brief.recovery.oldSession.sessionId}）：${brief.recovery.oldSession.state}（${brief.recovery.oldSession.detail}）`)
    lines.push('旧会话历史：未知（未核实/未复制旧聊天正文；仅以下列真实台账、任务与咨询记录为准）')
  }
  lines.push('请沿用原职责和最新有效配置处理本仓待办与在途任务；旧会话与本条交接均不代表重启原执行或改动其他仓库。')
  return lines.join('\n')
}

function issueKeyMatchesRepo(issueKey, repo, fullKey) {
  if (typeof issueKey !== 'string') return false
  const cut = issueKey.lastIndexOf('#')
  if (cut <= 0) return false
  return repoKeyMatches(issueKey.slice(0, cut), repo, fullKey)
}

function repoKeyMatches(repoKey, repo, fullKey = repositoryKey(repo)) {
  if (typeof repoKey !== 'string' || repoKey === '') return false
  if (repoKey === fullKey || repoKey === `workspace:${repo.workspaceId}` || repoKey === repo.workspaceId) return true
  if (repo.remote?.owner && repo.remote?.repo) return repoKey === `${repo.remote.owner}/${repo.remote.repo}`
  return false
}

/**
 * Repository-owner handover. Reuses the manager handover contract (durable
 * intent, one atomic identity commit, read-only old-session access and restart
 * recovery), scoped strictly to one repository. Pending owner consultations are
 * reassigned through the consult ledger; other repositories, the manager and
 * live executions are never touched.
 */
export function createOwnerHandover(options) {
  const {
    consult = null, intakeStore = null, executionStore = null,
    modelSettings = null, briefSources = null,
  } = options
  const handoverStore = options.handoverStore ?? options.ownerHandoverStore ?? null
  const hiveStore = options.hiveStore ?? options.store ?? null
  const hosts = options.hosts ?? {}
  const resolveAgent = hosts.resolveAgent ?? options.resolveAgent ?? null
  const inject = hosts.inject ?? options.inject ?? null
  const permissions = options.permissions ?? (typeof hosts.setPermission === 'function' ? { get: hosts.getPermission, set: hosts.setPermission } : null)
  const resolveEffectiveModel = options.resolveEffectiveModel ?? options.resolveModel ?? null
  const readSession = options.readSession ?? options.readEvents ?? null
  const workspaceRegistry = options.workspaceRegistry ?? hosts.workspaceRegistry ?? null
  const listSessions = options.listSessions ?? hosts.listSessions ?? null
  if (!handoverStore) throw new OwnerHandoverError('STORE_REQUIRED', '缺少仓库负责人交接台账。')

  function spaceOf(spaceId) {
    const space = hiveStore?.getSpace?.(spaceId)
    if (!space) throw new OwnerHandoverError('SPACE_NOT_FOUND', `空间不存在：${spaceId}`)
    return space
  }
  function repositoryOf(space, selector) {
    try { return resolveRepository(space, selector) } catch (error) {
      if (error?.name === 'HiveStoreError') throw new OwnerHandoverError(error.code ?? 'REPOSITORY_NOT_FOUND', error.message)
      throw error
    }
  }
  function repoFromInput(spaceId, input = {}) {
    const space = spaceOf(spaceId)
    const selector = typeof input === 'string' ? input : input?.repository ?? input?.workspaceId ?? input?.repo ?? input?.repositoryKey ?? null
    return { space, repo: repositoryOf(space, selector) }
  }
  function currentRepository(spaceId, workspaceId) {
    const space = spaceOf(spaceId)
    const repo = allSpaceRepos(space).find(item => item.workspaceId === workspaceId) ?? null
    if (!repo) throw new OwnerHandoverError('REPOSITORY_NOT_FOUND', `空间「${space.name}」未绑定仓库工作区 ${workspaceId}。`)
    return { space, repo }
  }
  async function effectiveModel(spaceId, repo) {
    const key = repositoryKey(repo)
    if (typeof resolveEffectiveModel === 'function') {
      const resolved = await resolveEffectiveModel(spaceId, { repositoryKey: key, workspaceId: repo.workspaceId, role: 'repo-owner' })
      const selection = resolved && typeof resolved === 'object' && Object.prototype.hasOwnProperty.call(resolved, 'selection') ? resolved.selection : resolved
      return selection ? normalizeSelection(selection) : null
    }
    if (modelSettings?.resolveRole) {
      const resolved = await modelSettings.resolveRole({ role: 'repo-owner', spaceId, repoKey: key, catalog: [] })
      return resolved?.selection ? normalizeSelection(resolved.selection) : null
    }
    return null
  }
  function ensureBaseline(spaceId, selector) {
    const { repo } = repoFromInput(spaceId, selector)
    const existing = handoverStore.getRepository({ spaceId, workspaceId: repo.workspaceId })
    if (existing?.current) return existing.current
    const sessionId = repo.owner?.sessionId
    if (!sessionId) throw new OwnerHandoverError('OWNER_REQUIRED', '仓库负责人尚未登记现任原生会话。')
    let permissionPreset = null
    try {
      const live = permissions?.get?.(sessionId)
      if (isText(live)) permissionPreset = live
    } catch { /* host does not expose current preset */ }
    return handoverStore.ensureBaseline({ spaceId, workspaceId: repo.workspaceId, sessionId, model: null, permissionPreset, supplement: repo.owner.supplement ?? '' })
  }
  /** Validate target BEFORE any ledger write. Only a usable root session in this repository's bound workspace qualifies. */
  async function validateTargetSession(space, repo, targetSessionId) {
    if (!workspaceRegistry || typeof workspaceRegistry.list !== 'function') throw new OwnerHandoverError('TARGET_VERIFY_UNAVAILABLE', '缺少原生工作区登记入口，无法核实接任会话资格。')
    if (typeof listSessions !== 'function') throw new OwnerHandoverError('TARGET_VERIFY_UNAVAILABLE', '缺少原生会话列表入口，无法核实接任会话资格。')
    const listed = await listSessions()
    const items = Array.isArray(listed?.items) ? listed.items : Array.isArray(listed) ? listed : null
    if (!items) throw new OwnerHandoverError('TARGET_VERIFY_UNAVAILABLE', '原生会话列表不可读，无法核实接任会话资格。')
    const row = items.find(item => item?.sessionId === targetSessionId)
    if (!row) throw new OwnerHandoverError('TARGET_NOT_ROOT', `接任会话不是有效的原生根会话，拒绝交接：${targetSessionId}（未登记会话不可接任）`)
    if (row.parentSessionId || row.origin) throw new OwnerHandoverError('TARGET_NOT_ROOT', `接任会话不是有效的原生根会话，拒绝交接：${targetSessionId}（子代理或旁支会话不可接任）`)
    const parents = new Map()
    for (const item of items) if (typeof item?.sessionId === 'string') parents.set(item.sessionId, typeof item.parentSessionId === 'string' ? item.parentSessionId : null)

    const allSpaces = typeof hiveStore?.listSpaces === 'function' ? hiveStore.listSpaces({ includeArchived: true }) : [space]
    for (const item of allSpaces) {
      if (item?.managerSessionId === targetSessionId) throw new OwnerHandoverError('TARGET_MANAGER_SESSION', `接任会话是空间主管会话，不能接任仓库负责人：${targetSessionId}`)
    }
    for (const item of allSpaces) {
      for (const bound of allSpaceRepos(item)) {
        if (bound?.owner?.sessionId === targetSessionId) {
          throw new OwnerHandoverError('TARGET_OWNER_SESSION', `接任会话已是仓库负责人会话，不能接任其他或同一仓库负责人：${targetSessionId}`)
        }
      }
    }
    const activeExecutions = (options.executionStore ?? executionStore)?.list?.() ?? []
    const executionSessions = new Set()
    for (const record of activeExecutions) {
      if (!record) continue
      const seats = Array.isArray(record.seats) ? record.seats : null
      const active = seats ? seats.at(-1)?.status === 'held' : Boolean(record.sessionId)
      if (!active) continue
      for (const value of [record.sessionId, record.originalSessionId, ...(record.sessions ?? []).map(item => item?.sessionId), ...(record.deliveries ?? []).map(item => item?.sessionId)]) {
        if (isText(value)) executionSessions.add(value)
      }
    }
    if (executionSessions.size) {
      let cursor = targetSessionId
      const seen = new Set()
      while (cursor && !seen.has(cursor)) {
        if (executionSessions.has(cursor)) throw new OwnerHandoverError('TARGET_EXECUTION_SESSION', `接任会话属于在途执行会话，不能接任仓库负责人：${targetSessionId}`)
        seen.add(cursor)
        cursor = parents.get(cursor) ?? null
      }
    }
    const workspaces = workspaceRegistry.list() ?? []
    const targetWorkspace = workspaces.find(item => Array.isArray(item?.sessionIds) && item.sessionIds.includes(targetSessionId))
    if (!targetWorkspace || targetWorkspace.id !== repo.workspaceId || !matchesBinding(workspaceRegistry, targetWorkspace, repo)) {
      throw new OwnerHandoverError('TARGET_OUTSIDE_REPOSITORY_WORKSPACE', `接任会话不属于仓库「${repo.displayName ?? repo.repoName}」的绑定工作区，拒绝交接：${targetSessionId}`)
    }
    const agent = typeof resolveAgent === 'function' ? await resolveAgent(targetSessionId) : null
    if (!agent) throw new OwnerHandoverError('SESSION_NOT_FOUND', `找不到接任会话：${targetSessionId}`)
    const header = agent.session?.header
    if (!header || header.id !== targetSessionId || header.parentSession || header.origin) {
      throw new OwnerHandoverError('TARGET_NOT_ROOT', `接任会话不是有效的原生根会话，拒绝交接：${targetSessionId}`)
    }
    return agent
  }
  /** Observe live host state without touching or restarting the old session. */
  async function inspectOldSession(sessionId) {
    let listed = null
    let listReadable = false
    try {
      const value = typeof listSessions === 'function' ? await listSessions() : null
      const items = Array.isArray(value?.items) ? value.items : Array.isArray(value) ? value : null
      if (items) { listReadable = true; listed = items.find(item => item?.sessionId === sessionId) ?? null }
    } catch { listReadable = false }
    let resolved = false
    let resolveError = null
    try { resolved = Boolean(typeof resolveAgent === 'function' ? await resolveAgent(sessionId) : null) } catch (error) { resolveError = String(error?.message ?? error) }
    const reportedBad = listed && typeof listed.status === 'string' && /corrupt|error|failed|broken|deleted/i.test(listed.status)
    let state = 'healthy'
    if (!listReadable) state = 'unverified'
    else if (!listed) state = 'deleted'
    else if (reportedBad || !resolved) state = 'corrupted'
    const usable = state === 'healthy'
    return {
      sessionId,
      state,
      usable,
      listed: listReadable ? Boolean(listed) : 'unknown',
      resolved,
      detail: usable ? '旧原生会话仍可正常解析；恢复模式拒绝接管仍在工作的会话。'
        : state === 'deleted' ? '宿主原生会话列表中已不存在该会话；未重启或重建旧会话。'
          : state === 'unverified' ? '宿主原生会话列表不可读，无法核实旧会话是否已删除或损坏；未重启、未重建，也不允许接任。'
          : `宿主无法正常解析旧会话${resolveError ? '：' + resolveError.slice(0, 200) : ''}；未重启或重建旧会话。`,
    }
  }
  async function applyAgentConfig(sessionId, config) {
    const agent = typeof resolveAgent === 'function' ? await resolveAgent(sessionId) : null
    if (!agent) throw new OwnerHandoverError('SESSION_NOT_FOUND', `找不到原生会话：${sessionId}`)
    if (config.model !== undefined) {
      if (config.model === null) {
        if (typeof agent.model?.clear === 'function') await agent.model.clear()
      } else {
        if (typeof agent.model?.select !== 'function') throw new OwnerHandoverError('MODEL_UNAVAILABLE', '会话不支持模型选择。')
        await agent.model.select(clone(config.model))
      }
    }
    if (config.permissionPreset !== undefined && config.permissionPreset !== null) {
      if (!permissions || typeof permissions.set !== 'function') throw new OwnerHandoverError('PERMISSION_UNAVAILABLE', '宿主未提供权限预设设置。')
      await permissions.set(sessionId, config.permissionPreset)
    }
    return agent
  }
  function preflightProjections(spaceId, record) {
    if (record.kind !== 'handover') return
    const { repo } = currentRepository(spaceId, record.workspaceId)
    if (repo.owner?.sessionId !== record.fromSessionId) {
      throw new OwnerHandoverError('OWNER_SESSION_CHANGED', `仓库现任负责人会话已变化（当前 ${repo.owner?.sessionId ?? '未登记'}），拒绝交接。`)
    }
    if (consult && typeof consult.preflightOwnerSessionReassignment === 'function') {
      consult.preflightOwnerSessionReassignment({
        spaceId, repositoryWorkspaceId: record.workspaceId,
        fromSessionId: record.fromSessionId, toSessionId: record.toSessionId,
      })
    }
  }
  async function syncProjections(spaceId, workspaceId, record) {
    if (record.kind !== 'handover') return
    const updatedSpace = hiveStore.replaceOwnerSession({ spaceId, workspaceId, sessionId: record.toSessionId, expectedSessionId: record.fromSessionId })
    const updatedRepo = allSpaceRepos(updatedSpace).find(item => item.workspaceId === workspaceId)
    if (record.supplementExplicit === true && updatedRepo?.owner?.supplement !== record.supplement) {
      hiveStore.updateOwnerSettings({ spaceId, workspaceId, supplement: record.supplement })
    }
    if (consult && typeof consult.adoptOwnerSession === 'function') {
      await consult.adoptOwnerSession({ spaceId, repositoryWorkspaceId: workspaceId, fromSessionId: record.fromSessionId, toSessionId: record.toSessionId, handoverId: record.id })
    }
    handoverStore.markSynced({ spaceId, workspaceId, id: record.id })
  }

  async function startHandover({ spaceId, repository = null, workspaceId = null, targetSessionId, patch = {}, reason = null, recovery = null }) {
    if (!isText(targetSessionId)) throw new OwnerHandoverError('TARGET_REQUIRED', '必须指定接任会话。')
    const space = spaceOf(spaceId)
    const repo = repositoryOf(space, repository ?? workspaceId)
    const existing = handoverStore.getRepository({ spaceId, workspaceId: repo.workspaceId })
    const fromSessionId = existing?.current?.sessionId ?? repo.owner?.sessionId ?? null
    if (!fromSessionId) throw new OwnerHandoverError('OWNER_REQUIRED', '仓库负责人尚未登记现任原生会话。')
    if (targetSessionId === fromSessionId) throw new OwnerHandoverError('TARGET_SAME', '接任会话不能与原负责人相同。')
    const oldSession = recovery ? await inspectOldSession(fromSessionId) : null
    if (recovery) {
      if (oldSession.usable) throw new OwnerHandoverError('OLD_SESSION_AVAILABLE', `原负责人会话 ${fromSessionId} 仍可正常解析，无需损坏恢复；请使用普通交接或先核实会话已损坏。`)
      if (oldSession.state === 'unverified') throw new OwnerHandoverError('OLD_SESSION_UNVERIFIED', `无法核实原负责人会话 ${fromSessionId} 状态（宿主会话列表不可读），拒绝接任。`)
    }
    await validateTargetSession(space, repo, targetSessionId)
    let recoveryInfo = null
    if (recovery) {
      recoveryInfo = {
        mode: 'recovery',
        detectedAt: new Date().toISOString(),
        oldSession,
        oldSessionHistory: 'unknown',
        oldSessionContent: 'unknown',
        recordsSource: 'hive-ledgers',
        executionSessions: 'untouched',
      }
    }
    const rawPatch = normalizePatch(patch)
    const current = ensureBaseline(spaceId, repo.workspaceId)
    let latestModel = null
    try { latestModel = await effectiveModel(spaceId, repo) } catch (error) {
      throw new OwnerHandoverError('MODEL_RESOLVE_FAILED', `无法解析仓库负责人最新有效模型：${error?.message ?? error}`)
    }
    let livePermission = null
    try { livePermission = permissions?.get?.(current.sessionId) ?? null } catch { /* host does not expose current preset */ }
    const supplementExplicit = Object.prototype.hasOwnProperty.call(rawPatch, 'supplement')
    const modelExplicit = Object.prototype.hasOwnProperty.call(rawPatch, 'model')
    const permissionKnown = Object.prototype.hasOwnProperty.call(rawPatch, 'permissionPreset') || isText(livePermission) || isText(current.permissionPreset)
    const config = {
      model: modelExplicit ? rawPatch.model : (latestModel ?? current.model ?? null),
      permissionPreset: Object.prototype.hasOwnProperty.call(rawPatch, 'permissionPreset')
        ? rawPatch.permissionPreset
        : (isText(livePermission) ? livePermission : current.permissionPreset ?? 'read-only'),
      supplement: supplementExplicit ? rawPatch.supplement : (typeof repo.owner?.supplement === 'string' ? repo.owner.supplement : current.supplement ?? ''),
      supplementExplicit,
    }
    if (recoveryInfo) {
      const unknown = []
      if (!isText(config.permissionPreset)) unknown.push('permission-preset')
      if (!modelExplicit && latestModel === null && current.model === null) unknown.push('model')
      if (typeof repo.owner?.supplement !== 'string' && !supplementExplicit) unknown.push('supplement')
      recoveryInfo.unknown = unknown
      if (!isText(livePermission)) recoveryInfo.oldSessionPermission = 'unknown'
      if (!permissionKnown && config.permissionPreset === null) recoveryInfo.permissionUnknown = true
    }
    const pending = handoverStore.begin({ spaceId, workspaceId: repo.workspaceId, kind: 'handover', fromSessionId: current.sessionId, targetSessionId, config, reason: recoveryInfo ? (reason ?? 'old-session-recovery') : reason, recovery: recoveryInfo })
    try {
      await applyAgentConfig(targetSessionId, { model: config.model, permissionPreset: config.permissionPreset })
    } catch (error) {
      try { handoverStore.fail({ spaceId, workspaceId: repo.workspaceId, id: pending.id, error }) } catch { /* preserve original */ }
      throw new OwnerHandoverError('HANDOVER_FAILED', `交接未生效，保留原负责人 ${current.sessionId}：${error?.message ?? error}`)
    }
    try {
      preflightProjections(spaceId, { kind: 'handover', workspaceId: repo.workspaceId, fromSessionId: current.sessionId, toSessionId: targetSessionId })
    } catch (error) {
      try { handoverStore.fail({ spaceId, workspaceId: repo.workspaceId, id: pending.id, error }) } catch { /* preserve original */ }
      throw new OwnerHandoverError('HANDOVER_FAILED', `交接未生效，保留原负责人 ${current.sessionId}：${error?.message ?? error}`)
    }
    const record = handoverStore.commit({ spaceId, workspaceId: repo.workspaceId, id: pending.id })
    try {
      await syncProjections(spaceId, repo.workspaceId, record)
    } catch (error) {
      const compensationErrors = []
      try {
        const nowSpace = spaceOf(spaceId)
        const nowRepo = allSpaceRepos(nowSpace).find(item => item.workspaceId === repo.workspaceId)
        if (nowRepo?.owner?.sessionId === targetSessionId) {
          hiveStore.replaceOwnerSession({ spaceId, workspaceId: repo.workspaceId, sessionId: current.sessionId, expectedSessionId: targetSessionId })
          if (record.supplementExplicit === true && typeof repo.owner?.supplement === 'string' && nowRepo.owner.supplement !== repo.owner.supplement) {
            hiveStore.updateOwnerSettings({ spaceId, workspaceId: repo.workspaceId, supplement: repo.owner.supplement })
          }
        }
      } catch (compensationError) { compensationErrors.push('仓库负责人登记回滚：' + String(compensationError?.message ?? compensationError)) }
      try {
        if (consult && typeof consult.revertOwnerSession === 'function') {
          await consult.revertOwnerSession({ spaceId, repositoryWorkspaceId: repo.workspaceId, fromSessionId: current.sessionId, toSessionId: targetSessionId, handoverId: record.id })
        }
      } catch (compensationError) { compensationErrors.push('咨询路由回滚：' + String(compensationError?.message ?? compensationError)) }
      let rollbackError = null
      try { handoverStore.rollback({ spaceId, workspaceId: repo.workspaceId, id: record.id, error }) } catch (rollbackFailure) { rollbackError = rollbackFailure }
      const unresolved = rollbackError || compensationErrors.length ? `；回滚未完全确认：${rollbackError?.message ?? compensationErrors.join('；')}` : ''
      throw new OwnerHandoverError('HANDOVER_FAILED', `交接同步失败，已回滚并保留原负责人 ${current.sessionId}：${error?.message ?? error}${unresolved}`)
    }
    const brief = buildBrief(spaceId, repo.workspaceId)
    try {
      if (typeof inject !== 'function') throw new OwnerHandoverError('INJECT_UNAVAILABLE', '宿主未提供消息注入。')
      const target = await resolveAgent(targetSessionId)
      if (!target) throw new OwnerHandoverError('SESSION_NOT_FOUND', `找不到接任会话：${targetSessionId}`)
      await inject(target, { id: `hive-owner-handover-${record.id}`, kind: 'hive-owner-handover', summary: 'Hive 仓库负责人交接', text: formatBrief(brief) })
      handoverStore.markBrief({ spaceId, workspaceId: repo.workspaceId, id: record.id, ok: true })
    } catch (error) {
      handoverStore.markBrief({ spaceId, workspaceId: repo.workspaceId, id: record.id, ok: false, error })
    }
    let consultationDelivery = null
    if (consult && typeof consult.deliverPendingOwnerConsultations === 'function') {
      try { consultationDelivery = await deliverPendingConsultations(spaceId, repo.workspaceId) } catch (error) { consultationDelivery = { delivered: [], errors: [{ error: String(error?.message ?? error) }], pending: null } }
    }
    const ledger = handoverStore.history(spaceId, repo.workspaceId)
    const currentAfter = ledger.current
    const outcome = {
      spaceId,
      repositoryWorkspaceId: repo.workspaceId,
      repositoryKey: repositoryKey(repo),
      current: currentAfter,
      owner: currentAfter,
      record: ledger.history.find(item => item.id === record.id),
      brief,
      ...(consultationDelivery ? { consultationDelivery } : {}),
    }
    if (recoveryInfo) { outcome.recovery = record.recovery ?? recoveryInfo; outcome.unknown = ['old-session-history', 'old-session-content', ...(outcome.recovery.unknown ?? [])] }
    return outcome
  }

  async function configureOwner({ spaceId, repository = null, workspaceId = null, patch = {}, reason = null }) {
    const { repo } = repoFromInput(spaceId, repository ?? workspaceId)
    const rawPatch = normalizePatch(patch)
    const current = ensureBaseline(spaceId, repo.workspaceId)
    if (!Object.keys(rawPatch).length) throw new OwnerHandoverError('NOTHING_TO_CHANGE', '请指定要修改的模型、权限或补充提示。')
    const before = { model: current.model ?? null, permissionPreset: current.permissionPreset ?? null }
    const config = {
      model: Object.prototype.hasOwnProperty.call(rawPatch, 'model') ? rawPatch.model : current.model ?? null,
      permissionPreset: Object.prototype.hasOwnProperty.call(rawPatch, 'permissionPreset') ? rawPatch.permissionPreset : current.permissionPreset ?? null,
      supplement: Object.prototype.hasOwnProperty.call(rawPatch, 'supplement') ? rawPatch.supplement : current.supplement ?? '',
      supplementExplicit: Object.prototype.hasOwnProperty.call(rawPatch, 'supplement'),
    }
    const pending = handoverStore.begin({ spaceId, workspaceId: repo.workspaceId, kind: 'configure', fromSessionId: current.sessionId, targetSessionId: current.sessionId, config, reason })
    let rollback = null
    try {
      await applyAgentConfig(current.sessionId, {
        ...(Object.prototype.hasOwnProperty.call(rawPatch, 'model') ? { model: rawPatch.model } : {}),
        ...(Object.prototype.hasOwnProperty.call(rawPatch, 'permissionPreset') ? { permissionPreset: rawPatch.permissionPreset } : {}),
      })
    } catch (error) {
      try {
        await applyAgentConfig(current.sessionId, {
          ...(Object.prototype.hasOwnProperty.call(rawPatch, 'model') ? { model: before.model } : {}),
          ...(Object.prototype.hasOwnProperty.call(rawPatch, 'permissionPreset') ? { permissionPreset: before.permissionPreset } : {}),
        })
      } catch (rollbackError) { rollback = String(rollbackError?.message ?? rollbackError) }
      try { handoverStore.fail({ spaceId, workspaceId: repo.workspaceId, id: pending.id, error }) } catch { /* preserve original */ }
      throw new OwnerHandoverError('CONFIGURE_FAILED', `配置修改失败，保留原负责人身份${rollback ? '（原配置回滚未完全确认：' + rollback + '）' : ''}：${error?.message ?? error}`)
    }
    const record = handoverStore.commit({ spaceId, workspaceId: repo.workspaceId, id: pending.id })
    if (rawPatch.supplement !== undefined && current.sessionId && repo.owner?.supplement !== rawPatch.supplement) {
      hiveStore.updateOwnerSettings({ spaceId, workspaceId: repo.workspaceId, supplement: rawPatch.supplement })
    }
    return {
      spaceId, repositoryWorkspaceId: repo.workspaceId,
      current: handoverStore.getRepository({ spaceId, workspaceId: repo.workspaceId }).current,
      record: handoverStore.history(spaceId, repo.workspaceId).history.find(item => item.id === record.id),
    }
  }

  function collectExceptions(spaceId, repo, fullKey) {
    const exceptions = []
    if (intakeStore?.listTakeovers) {
      for (const record of intakeStore.listTakeovers().filter(item => item.spaceId === spaceId && repoKeyMatches(item.repoKey, repo, fullKey))) {
        const activity = Array.isArray(record.activity) ? record.activity : []
        for (const entry of activity.filter(item => /error|fail|reject|blocked|stalled|异常|失败/.test(String(item.type ?? ''))).slice(-3)) {
          exceptions.push({ issueKey: `${record.repoKey}#${record.number}`, kind: String(entry.type), detail: String(entry.message ?? entry.detail ?? entry.reason ?? entry.at ?? '').slice(0, 300), at: entry.at ?? null })
        }
      }
    }
    if (executionStore?.list) {
      for (const record of executionStore.list().filter(item => item.spaceId === spaceId && repoKeyMatches(item.repoKey, repo, fullKey))) {
        const issueKey = `${record.repoKey}#${record.number}`
        if (record.manualGate?.active === true) exceptions.push({ issueKey, kind: 'manual-gate', detail: String(record.manualGate.reason ?? '人工停止保持中'), at: record.manualGate.stoppedAt ?? record.updatedAt ?? null })
        if (record.model?.status === 'failed') exceptions.push({ issueKey, kind: 'model-failed', detail: String(record.model.error ?? '模型应用失败').slice(0, 300), at: record.model.appliedAt ?? null })
        for (const delivery of (record.deliveries ?? []).filter(item => item.endKind === 'error' || item.status === 'failed').slice(-2)) {
          exceptions.push({ issueKey, kind: 'delivery-failed', detail: String(delivery.endError ?? delivery.error ?? delivery.id ?? '').slice(0, 300), at: delivery.requestedAt ?? null })
        }
      }
    }
    return exceptions.slice(0, 20)
  }

  function collectTasks(spaceId, repo, fullKey) {
    const intake = intakeStore?.listTakeovers ? intakeStore.listTakeovers() : []
    let inFlightKeys = new Set()
    if (intakeStore && executionStore && typeof executionStore.getByIssue === 'function') {
      try {
        inFlightKeys = new Set(listInFlightIssues({ intakeStore, executionStore, spaceId })
          .filter(item => repoKeyMatches(item.repoKey, repo, fullKey)).map(item => item.key))
      } catch { inFlightKeys = new Set() }
    } else {
      for (const record of intake) {
        if (record.spaceId !== spaceId || !repoKeyMatches(record.repoKey, repo, fullKey)) continue
        if (record.startIntent?.requested === true && record.issueState !== 'CLOSED' && record.scope?.state !== 'cancelled') inFlightKeys.add(`${record.repoKey}#${record.number}`)
      }
    }
    const pendingTasks = intake
      .filter(record => record.spaceId === spaceId && repoKeyMatches(record.repoKey, repo, fullKey))
      .filter(record => record.issueState !== 'CLOSED' && record.scope?.state !== 'cancelled')
      .map(record => {
        const key = `${record.repoKey}#${record.number}`
        return { key, repoKey: record.repoKey, number: record.number, title: record.title ?? null, status: inFlightKeys.has(key) ? 'in-flight' : 'pending', startRequested: record.startIntent?.requested === true, issueState: record.issueState ?? null }
      })
    const inFlight = pendingTasks.filter(item => item.status === 'in-flight').map(({ key, repoKey: rk, number, title }) => ({ key, repoKey: rk, number, title }))
    return { pendingTasks, inFlight }
  }

  function pendingConsultationsOf(spaceId, repo) {
    if (!consult || typeof consult.listOwnerConsultations !== 'function') return []
    try {
      return consult.listOwnerConsultations({ spaceId, repositoryWorkspaceId: repo.workspaceId })
        .filter(item => item.status !== 'answered' && item.status !== 'reply-pending')
        .map(item => ({ consultId: item.consultId, ownerId: item.ownerId ?? repo.owner.id, ownerSessionId: item.ownerSessionId ?? null, question: item.question, ticket: item.ticket ?? null, fromSessionId: item.fromSessionId ?? null, fromLabel: item.fromLabel ?? null, status: item.status, createdAt: item.createdAt ?? null }))
    } catch { return [] }
  }

  function buildBrief(spaceId, selector) {
    const { repo } = repoFromInput(spaceId, selector)
    const fullKey = repositoryKey(repo)
    const ledger = handoverStore.history(spaceId, repo.workspaceId)
    const current = ledger.current
    if (!current) throw new OwnerHandoverError('OWNER_REQUIRED', '仓库负责人尚未登记现任原生会话。')
    const oldSessions = []
    for (const record of ledger.history) {
      if (record.status !== 'committed' || record.kind !== 'handover') continue
      if (record.fromSessionId !== current.sessionId && !oldSessions.includes(record.fromSessionId)) oldSessions.push(record.fromSessionId)
    }
    if (repo.owner?.sessionId && repo.owner.sessionId !== current.sessionId && !oldSessions.includes(repo.owner.sessionId)) oldSessions.push(repo.owner.sessionId)
    const latestHandover = [...ledger.history].reverse().find(record => record.kind === 'handover' && record.status === 'committed' && record.toSessionId === current.sessionId && record.generation === current.generation)
    const recovery = latestHandover?.recovery ? clone(latestHandover.recovery) : null
    const { pendingTasks, inFlight } = collectTasks(spaceId, repo, fullKey)
    let pendingDecisions = []
    try {
      const source = briefSources ?? (typeof options.listExceptionEntries === 'function' ? { pendingDecisions: options.listExceptionEntries } : null)
      const value = typeof source?.pendingDecisions === 'function' ? source.pendingDecisions({ spaceId, repositoryKey: fullKey, workspaceId: repo.workspaceId }) : []
      pendingDecisions = Array.isArray(value) ? value.filter(item => !item.spaceId || item.spaceId === spaceId)
        .filter(item => item.issueKey === undefined || item.issueKey === null || issueKeyMatchesRepo(item.issueKey, repo, fullKey))
        .map(item => ({ id: item.id ?? null, issueKey: item.issueKey ?? null, type: item.type ?? null, title: item.title ?? item.summary ?? null })).slice(0, 20) : []
    } catch { pendingDecisions = [] }
    return {
      spaceId,
      repositoryWorkspaceId: repo.workspaceId,
      repositoryKey: fullKey,
      repository: { workspaceId: repo.workspaceId, displayName: repo.displayName ?? repo.repoName, repoName: repo.repoName, devBranch: repo.devBranch?.name ?? null },
      generatedAt: new Date().toISOString(),
      owner: {
        sessionId: current.sessionId, generation: current.generation, ownerId: repo.owner.id,
        model: current.model, permissionPreset: current.permissionPreset, supplement: current.supplement,
        displayName: repo.owner.displayName, avatar: repo.owner.avatar ?? '', responsibility: repo.owner.responsibility ?? '', profileRevision: Number.isInteger(repo.owner.revision) ? repo.owner.revision : 0,
      },
      oldSessions,
      history: ledger.history.map(record => ({ id: record.id, kind: record.kind, status: record.status, fromSessionId: record.fromSessionId, toSessionId: record.toSessionId, generation: record.generation ?? null, committedAt: record.committedAt ?? null, failedAt: record.failedAt ?? null, error: record.error ?? null, model: record.model ?? null, permissionPreset: record.permissionPreset ?? null, supplement: record.supplement ?? '' })),
      pendingTasks,
      inFlight,
      exceptions: collectExceptions(spaceId, repo, fullKey),
      pendingDecisions,
      pendingConsultations: pendingConsultationsOf(spaceId, repo),
      oldSessionContentCopied: false,
      ...(recovery ? {
        recovery,
        unknown: ['old-session-history', 'old-session-content', ...(recovery.unknown ?? [])],
        unknownTranscript: `旧仓库负责人会话 ${recovery.oldSession.sessionId} 的聊天历史未知：该会话在恢复时处于 ${recovery.oldSession.state} 状态，未读取、未伪造正文；接任依据仅来自真实台账、任务与咨询记录。`,
      } : {}),
    }
  }

  async function deliverPendingConsultations(spaceId, selector, gate = null) {
    const { repo } = repoFromInput(spaceId, selector)
    if (!consult || typeof consult.deliverPendingOwnerConsultations !== 'function') {
      return { recipientSessionId: repo.owner?.sessionId ?? null, delivered: [], errors: [], pending: pendingConsultationsOf(spaceId, repo).length }
    }
    const outcome = await consult.deliverPendingOwnerConsultations({ spaceId, repositoryWorkspaceId: repo.workspaceId, ownerSessionId: repo.owner?.sessionId ?? null, canActSpace: gate })
    return { recipientSessionId: repo.owner?.sessionId ?? null, ...outcome }
  }

  async function recoverSync({ spaceIds = null, gate = null } = {}) {
    const recovered = handoverStore.recoverInterrupted(spaceIds)
    const allowed = Array.isArray(spaceIds) ? new Set(spaceIds) : null
    const reconciled = []
    const snapshot = handoverStore.snapshot()
    for (const [spaceId, repos] of Object.entries(snapshot.spaces)) {
      if (allowed && !allowed.has(spaceId)) continue
      for (const [workspaceId, entry] of Object.entries(repos)) {
        for (const record of entry.history) {
          if (record.status === 'committed' && record.kind === 'handover' && record.sync !== 'complete') {
            if (gate && !gate(spaceId)) break
            try { await syncProjections(spaceId, workspaceId, record); reconciled.push({ spaceId, workspaceId, id: record.id }) } catch (error) { reconciled.push({ spaceId, workspaceId, id: record.id, error: String(error?.message ?? error) }) }
          }
        }
      }
    }
    return { recovered, reconciled }
  }

  async function retryFailedBriefs(spaceIds, gate) {
    const outcomes = []
    const snapshot = handoverStore.snapshot()
    for (const spaceId of spaceIds) {
      for (const [workspaceId, entry] of Object.entries(snapshot.spaces[spaceId] ?? {})) {
        if (!entry.current) continue
        for (const record of entry.history) {
          if (record.status !== 'committed' || record.kind !== 'handover') continue
          if (record.toSessionId !== entry.current.sessionId) continue
          if (record.brief?.status !== 'failed') continue
          if (gate && !gate(spaceId)) break
          try {
            if (typeof inject !== 'function') throw new OwnerHandoverError('INJECT_UNAVAILABLE', '宿主未提供消息注入。')
            const agent = typeof resolveAgent === 'function' ? await resolveAgent(entry.current.sessionId) : null
            if (gate && !gate(spaceId)) break
            if (!agent) throw new OwnerHandoverError('SESSION_NOT_FOUND', `找不到现任仓库负责人会话：${entry.current.sessionId}`)
            const brief = buildBrief(spaceId, workspaceId)
            // A lost injection receipt must not leave the brief eligible for another retry.
            handoverStore.markBrief({ spaceId, workspaceId, id: record.id, ok: null })
            await inject(agent, { id: `hive-owner-handover-${record.id}`, kind: 'hive-owner-handover', summary: 'Hive 仓库负责人交接', text: formatBrief(brief) })
            if (gate && !gate(spaceId)) break
            handoverStore.markBrief({ spaceId, workspaceId, id: record.id, ok: true })
            outcomes.push({ spaceId, workspaceId, id: record.id, status: 'delivered' })
          } catch (error) {
            if (gate && !gate(spaceId)) break
            try { handoverStore.markBrief({ spaceId, workspaceId, id: record.id, ok: false, error }) } catch { /* keep original failure */ }
            outcomes.push({ spaceId, workspaceId, id: record.id, status: 'failed', error: String(error?.message ?? error) })
          }
        }
      }
    }
    return outcomes
  }

  async function recoverAndDeliver({ canActSpace = null } = {}) {
    const gate = typeof canActSpace === 'function' ? canActSpace : null
    const allSpaceIds = Object.keys(handoverStore.snapshot().spaces)
    const activeSpaceIds = gate ? allSpaceIds.filter(spaceId => { try { return gate(spaceId) === true } catch { return false } }) : allSpaceIds
    const skippedSpaces = allSpaceIds.filter(spaceId => !activeSpaceIds.includes(spaceId))
    if (!activeSpaceIds.length) return { recovered: [], reconciled: [], briefs: [], deliveries: [], ...(skippedSpaces.length ? { skippedSpaces } : {}) }
    const outcome = await recoverSync({ spaceIds: activeSpaceIds, gate })
    const briefs = await retryFailedBriefs(activeSpaceIds, gate)
    const deliveries = []
    const snapshot = handoverStore.snapshot()
    for (const spaceId of activeSpaceIds) {
      for (const [workspaceId, entry] of Object.entries(snapshot.spaces[spaceId] ?? {})) {
        if (gate && !gate(spaceId)) break
        if (!entry.current || !consult) continue
        const records = typeof consult.listOwnerConsultations === 'function' ? consult.listOwnerConsultations({ spaceId, repositoryWorkspaceId: workspaceId }) : []
        const pending = records.filter(item => item.ownerSessionId === entry.current.sessionId && item.delivered !== true && item.status !== 'answered' && item.status !== 'reply-pending')
        if (!pending.length) continue
        try { deliveries.push({ spaceId, workspaceId, ...(await deliverPendingConsultations(spaceId, workspaceId, gate)) }) } catch (error) { deliveries.push({ spaceId, workspaceId, delivered: [], errors: [{ error: String(error?.message ?? error) }], pending: pending.length }) }
      }
    }
    return { ...outcome, briefs, deliveries, ...(skippedSpaces.length ? { skippedSpaces } : {}) }
  }

  async function readOldSession(spaceId, repositoryOrSessionId, maybeSessionId) {
    const space = spaceOf(spaceId)
    let workspaceId = null
    let sessionId = maybeSessionId
    if (sessionId !== undefined) {
      const repo = repositoryOf(space, repositoryOrSessionId)
      workspaceId = repo.workspaceId
    } else {
      sessionId = repositoryOrSessionId
      for (const repo of allSpaceRepos(space)) {
        const entry = handoverStore.getRepository({ spaceId, workspaceId: repo.workspaceId })
        const known = new Set()
        for (const record of entry?.history ?? []) { known.add(record.fromSessionId); if (record.status === 'committed') known.add(record.toSessionId) }
        if (entry?.current) known.add(entry.current.sessionId)
        if (isText(sessionId) && known.has(sessionId)) { workspaceId = repo.workspaceId; break }
      }
    }
    if (!workspaceId) throw new OwnerHandoverError('SESSION_NOT_RELATED', '该会话不是本仓库的负责人会话，拒绝读取。')
    const ledger = handoverStore.history(spaceId, workspaceId)
    const known = new Set()
    for (const record of ledger.history) { known.add(record.fromSessionId); if (record.status === 'committed') known.add(record.toSessionId) }
    if (ledger.current) known.add(ledger.current.sessionId)
    if (!isText(sessionId) || !known.has(sessionId)) throw new OwnerHandoverError('SESSION_NOT_RELATED', '该会话不是本仓库的负责人会话，拒绝读取。')
    if (typeof readSession !== 'function') throw new OwnerHandoverError('READ_UNAVAILABLE', '宿主未提供会话只读入口。')
    const availability = await inspectOldSession(sessionId)
    if (!availability.usable) return { spaceId, repositoryWorkspaceId: workspaceId, sessionId, readOnly: true, available: false, status: 'unknown', contentUnknown: true, events: null, detail: availability.detail }
    try { return { spaceId, repositoryWorkspaceId: workspaceId, sessionId, readOnly: true, available: true, status: 'available', events: await readSession(sessionId) } }
    catch { return { spaceId, repositoryWorkspaceId: workspaceId, sessionId, readOnly: true, available: false, status: 'unknown', contentUnknown: true, events: null, detail: '旧会话读取失败；历史内容标为未知，不重建也不复制正文。' } }
  }

  async function recoverSession(spaceId, input = {}) {
    if (!isText(input?.targetSessionId)) throw new OwnerHandoverError('TARGET_REQUIRED', '必须指定接任会话。')
    return startHandover({
      spaceId,
      repository: input.repository ?? input.workspaceId ?? input.repo ?? null,
      targetSessionId: input.targetSessionId,
      patch: input.patch ?? {}, reason: input.reason ?? null, recovery: true,
    })
  }

  async function recoveryStatus(spaceId, selector) {
    const { repo } = repoFromInput(spaceId, selector)
    const entry = handoverStore.getRepository({ spaceId, workspaceId: repo.workspaceId })
    const sessionId = entry?.current?.sessionId ?? repo.owner?.sessionId ?? null
    const session = sessionId ? await inspectOldSession(sessionId) : { sessionId: null, state: 'missing', usable: false, listed: false, resolved: false, detail: '仓库未登记负责人会话。' }
    return {
      spaceId, repositoryWorkspaceId: repo.workspaceId, repositoryKey: repositoryKey(repo),
      ownerId: repo.owner.id, ownerSessionId: entry?.current?.sessionId ?? repo.owner?.sessionId ?? null,
      current: entry?.current ?? null, pending: entry?.pending ?? null, history: entry?.history ?? [],
      pendingConsultations: pendingConsultationsOf(spaceId, repo),
      session,
      recoverable: Boolean(session.sessionId) && (session.state === 'deleted' || session.state === 'corrupted'),
      oldSessionHistory: session.usable ? null : 'unknown',
      oldSessionContent: session.usable ? null : 'unknown',
    }
  }

  return {
    ensureBaseline, buildBrief, startHandover, configureOwner, deliverPendingConsultations,
    recoverSync, recoverAndDeliver, readOldSession, recoverSession, recoveryStatus,
    status(spaceId, selector) {
      const { repo } = repoFromInput(spaceId, selector)
      const entry = handoverStore.getRepository({ spaceId, workspaceId: repo.workspaceId })
      return {
        spaceId, repositoryWorkspaceId: repo.workspaceId, repositoryKey: repositoryKey(repo),
        ownerId: repo.owner.id, ownerSessionId: repo.owner?.sessionId ?? null,
        current: entry?.current ?? null, pending: entry?.pending ?? null, history: entry?.history ?? [],
        pendingConsultations: pendingConsultationsOf(spaceId, repo),
      }
    },
    requireRepositoryStatus(spaceId, selector) { repoFromInput(spaceId, selector); return this.status(spaceId, selector) },
    brief(spaceId, selector) { return buildBrief(spaceId, selector) },
    handover(spaceId, input = {}) {
      const target = input?.patch ?? input ?? {}
      if (input?.targetSessionId) return startHandover({ spaceId, repository: input.repository ?? input.workspaceId ?? input.repo ?? null, targetSessionId: input.targetSessionId, patch: target, reason: input.reason ?? null, recovery: input.recovery === true || input.recover === true })
      return configureOwner({ spaceId, repository: input.repository ?? input.workspaceId ?? input.repo ?? null, patch: target, reason: input.reason ?? null })
    },
    configure(spaceId, input = {}) {
      return configureOwner({ spaceId, repository: input.repository ?? input.workspaceId ?? input.repo ?? null, patch: input.patch ?? input, reason: input.reason ?? null })
    },
    consultations(spaceId, selector) {
      const { repo } = repoFromInput(spaceId, selector)
      return pendingConsultationsOf(spaceId, repo)
    },
  }
}
