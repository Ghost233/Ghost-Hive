import { managerFollowThrough } from '../skills/role-protocol.js'
import { normalizeSelection } from '../model-settings.js'
import { listInFlightIssues } from '../lifecycle.js'
import { matchesBinding } from '../workspace.js'
import { allSpaceRepos } from '../multi-repo.js'
import { redactSensitiveText } from '../redact.js'
import { ManagerHandoverError } from './handover-store.js'

const isText = value => typeof value === 'string' && value.trim() !== ''
const clone = value => structuredClone(value)
const safeBriefText = (value, max = 160) => {
  if (value === null || value === undefined) return ''
  return redactSensitiveText(String(value)).replace(/\s+/g, ' ').trim().slice(0, max)
}

async function hasInjection(agent, readSession, sessionId, messageId, kind, deliveryKey) {
  const nativeNotice = message => message?.id === messageId && message.role === 'user' &&
    message.source?.kind === kind && message.source.form === 'notice'
  try {
    const inbox = agent?.session?.id != null && agent.session.id !== sessionId ? null : agent?.inbox
    if (Array.isArray(inbox)) {
      if (inbox.some(item => item?.id === messageId && (item.source ? nativeNotice(item) : item.kind === kind))) return true
    } else if (inbox?.nextStep?.some(nativeNotice) || inbox?.nextTurn?.some(nativeNotice)) return true
  } catch { /* a cold session can still have durable evidence */ }
  try {
    const history = await readSession?.(sessionId)
    return Array.isArray(history) && history.some(event => {
      if (!event || (event.sessionId != null && event.sessionId !== sessionId)) return false
      const { data } = event
      if (event.type === 'agent/inbox/spliced') {
        return Array.isArray(data?.inserted) && data.inserted.some(nativeNotice)
      }
      return event.id === messageId || data?.id === messageId || data?.message?.id === messageId ||
        data?.source?.rpcId === messageId || (deliveryKey != null && data?.source?.rpcId === deliveryKey)
    })
  } catch { return false }
}

async function injectOnce(inject, agent, message) {
  if (!inject || !agent) return { ok: false, error: '原生会话或注入入口不可用' }
  try {
    const receipt = await inject(agent, message)
    if (receipt === false || receipt?.accepted === false) return { ok: false, error: '原生会话明确拒收' }
    return { ok: true }
  } catch (error) {
    return { ok: null, error: String(error?.message ?? error) }
  }
}

// The identity commit reserves the first injection as pending. Only a known rejection can be claimed again.
export async function deliverHandoverBrief({ store, key, sessionId, resolveAgent, inject, readSession, gate, kind, summary, text, previous }) {
  const id = `${kind}-${key.id}`
  const active = () => !gate || gate(key.spaceId)
  let agent
  try { agent = await resolveAgent?.(sessionId) } catch { agent = null }
  if (!active()) return
  const confirmed = previous && await hasInjection(agent, readSession, sessionId, id, kind)
  if (!active() || (!confirmed && previous === 'pending')) return
  let outcome = { ok: true }
  if (!confirmed) {
    const message = { id, kind, summary, text: text() }
    if (previous && !store.markBrief({ ...key, ok: null, expected: 'failed' })) return
    outcome = await injectOnce(inject, agent, message)
  }
  if (!active()) return
  const saved = store.markBrief({ ...key, ...outcome, expected: confirmed ? previous : 'pending' })
  if (saved) return { ...key, status: saved.brief.status, ...(outcome.error ? { error: outcome.error } : {}) }
}

function normalizePatch(patch = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new ManagerHandoverError('INVALID_PATCH', '交接或配置参数无效。')
  const result = {}
  if (Object.prototype.hasOwnProperty.call(patch, 'model')) result.model = patch.model === null ? null : normalizeSelection(patch.model)
  if (Object.prototype.hasOwnProperty.call(patch, 'permissionPreset')) {
    if (patch.permissionPreset !== null && !isText(patch.permissionPreset)) throw new ManagerHandoverError('INVALID_PERMISSION', '权限预设必须是非空字符串或 null。')
    result.permissionPreset = patch.permissionPreset === null ? null : patch.permissionPreset.trim()
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'supplement')) {
    if (typeof patch.supplement !== 'string') throw new ManagerHandoverError('INVALID_SUPPLEMENT', '补充提示必须是字符串。')
    if (patch.supplement.length > 4000) throw new ManagerHandoverError('SUPPLEMENT_TOO_LONG', '补充提示不能超过 4000 个字符。')
    result.supplement = patch.supplement
  }
  return result
}

function formatAuthorizationLine(auth) {
  if (!auth) return '授权状态（仅陈述现有台账记录，不代表新授权或推断批准）：未知'
  const parts = []
  const mode = auth.startMode ?? '未知'
  parts.push(`策略=${mode}${auth.forbidden === true ? '（显式禁止）' : ''}${auth.policyRevision !== null && auth.policyRevision !== undefined ? ` rev=${auth.policyRevision}` : ''}`)
  if (auth.sourceRule) parts.push(`来源=${auth.sourceRule}`)
  parts.push(`开工请求（非审批）=${auth.startRequested?.length ? auth.startRequested.join('、') : '无'}`)
  if (auth.manualDecisions?.length) {
    parts.push(`人工决定=${auth.manualDecisions.map(item => `${item.issueKey}:${item.decision}${item.used ? '(已使用)' : ''}`).join('；')}`)
  }
  if (auth.denials?.length) {
    parts.push(`拒绝记录=${auth.denials.map(item => `${item.issueKey}:${item.reason}`).join('；')}`)
  }
  return `授权状态（仅陈述现有台账记录，不代表新授权或推断批准）：${parts.join('｜')}`
}

function formatBrief(brief) {
  const lines = []
  const outcomes = Array.isArray(brief.outcomes) ? brief.outcomes : []
  lines.push('你是 Ghost Hive 项目主管，承接原项目主管职责。', managerFollowThrough)
  lines.push(`当前有效会话：${brief.manager.sessionId}（第 ${brief.manager.generation} 代）`)
  lines.push(`当前有效模型：${brief.manager.model ? `${brief.manager.model.provider}/${brief.manager.model.model}${brief.manager.model.reasoningEffort ? '/' + brief.manager.model.reasoningEffort : ''}` : '宿主默认'}`)
  lines.push(`当前有效权限预设：${brief.manager.permissionPreset ?? '宿主默认'}`)
  lines.push(`补充提示：${safeBriefText(brief.manager.supplement, 4000) || '未设置'}`)
  lines.push(`旧会话（只可只读查看，不复制历史正文）：${brief.oldSessions.length ? brief.oldSessions.join('、') : '无'}`)
  lines.push(`在办指令（${brief.inFlight.length}）：${brief.inFlight.length ? brief.inFlight.map(item => `${item.key}${item.title ? ' ' + safeBriefText(item.title) : ''}`).join('；') : '无'}`)
  lines.push(`异常（${brief.exceptions.length}）：${brief.exceptions.length ? brief.exceptions.map(item => `${item.issueKey ?? ''}${item.issueKey ? ' ' : ''}${item.kind}:${safeBriefText(item.detail, 240)}`).join('；') : '无'}`)
  lines.push(`待决事项（${brief.pendingDecisions.length}）：${brief.pendingDecisions.length ? brief.pendingDecisions.map(item => `${item.issueKey ?? ''} ${safeBriefText(item.title ?? item.type ?? '')}`.trim()).join('；') : '无'}`)
  lines.push(`已有成果（${outcomes.length}）：${outcomes.length ? outcomes.map(item => `${item.key}${item.status ? '(' + item.status + ')' : ''}${item.summary ? ' ' + safeBriefText(item.summary) : ''}`).join('；') : '无'}`)
  lines.push(formatAuthorizationLine(brief.authorization))
  lines.push(`未反馈结果（${brief.pendingResults.length}）：${brief.pendingResults.length ? brief.pendingResults.map(item => `${item.id}:${safeBriefText(item.summary)}`).join('；') : '无（系统会自动投递）'}`)
  if (brief.recovery) {
    lines.push(`旧会话状态（${brief.recovery.oldSession.sessionId}）：${brief.recovery.oldSession.state}（${safeBriefText(brief.recovery.oldSession.detail, 240)}）`)
    lines.push(`旧会话历史：未知（未核实/未复制旧聊天正文；仅以下列真实台账、任务与在途记录为准）`)
  }
  lines.push('请沿用原职责和最新有效配置处理在途请求；旧会话与本条交接均不代表重开原执行，也不推断或新增任何批准。')
  return lines.join('\n')
}

function formatResult(result) {
  return [
    `[Hive 在途结果 · ${result.kind}] ${result.id}`,
    result.summary,
    result.payload === null ? '' : `详情：${typeof result.payload === 'string' ? result.payload : JSON.stringify(result.payload)}`,
    '请接续处理该结果；原始执行现场未被重启。',
  ].filter(Boolean).join('\n')
}

/**
 * Manager handover + in-flight result continuation. Side effects pass through
 * injectable host adapters so tests and the production plugin entry share one
 * implementation; the durable ledger owns identity and delivery claims.
 */
export function createManagerHandover(options) {
  const {
    handoverStore, intakeStore = null, executionStore = null,
    modelSettings = null, briefSources = null,
  } = options
  const hiveStore = options.hiveStore ?? options.store ?? null
  const hosts = options.hosts ?? {}
  const resolveAgent = hosts.resolveAgent ?? options.resolveAgent ?? null
  const inject = hosts.inject ?? options.inject ?? null
  const permissions = options.permissions ?? (typeof hosts.setPermission === 'function' ? { get: hosts.getPermission, set: hosts.setPermission } : null)
  const resolveEffectiveModel = options.resolveEffectiveModel ?? options.resolveModel ?? null
  const readSession = options.readSession ?? options.readEvents ?? null
  const workspaceRegistry = options.workspaceRegistry ?? hosts.workspaceRegistry ?? null
  const listSessions = options.listSessions ?? hosts.listSessions ?? null
  const canActSpace = options.canActSpace ?? null
  if (!handoverStore) throw new ManagerHandoverError('STORE_REQUIRED', '缺少主管交接台账。')

  function spaceOf(spaceId) {
    const space = hiveStore?.getSpace?.(spaceId)
    if (!space) throw new ManagerHandoverError('SPACE_NOT_FOUND', `空间不存在：${spaceId}`)
    return space
  }
  async function effectiveModel(spaceId) {
    if (typeof resolveEffectiveModel === 'function') {
      const resolved = await resolveEffectiveModel(spaceId)
      const selection = resolved && typeof resolved === 'object' && Object.prototype.hasOwnProperty.call(resolved, 'selection')
        ? resolved.selection
        : resolved
      return selection ? normalizeSelection(selection) : null
    }
    if (modelSettings?.resolveRole) {
      const resolved = await modelSettings.resolveRole({ role: 'space-manager', spaceId, catalog: [] })
      return resolved?.selection ? normalizeSelection(resolved.selection) : null
    }
    return null
  }
  function readPermission(sessionId) {
    if (!isText(sessionId) || typeof permissions?.get !== 'function') return null
    try {
      const live = permissions.get(sessionId)
      return isText(live) ? live.trim() : null
    } catch { return null }
  }
  function ensureBaseline(spaceId) {
    const space = spaceOf(spaceId)
    const existing = handoverStore.getSpace(spaceId)
    if (existing?.current) return existing.current
    const sessionId = space.managerSessionId
    if (!sessionId) throw new ManagerHandoverError('MANAGER_REQUIRED', '空间尚未登记现任项目主管。')
    const model = null
    const permissionPreset = readPermission(sessionId)
    const supplement = ''
    return handoverStore.ensureBaseline({ spaceId, sessionId, model, permissionPreset, supplement })
  }
  function syncProjections(spaceId, record) {
    if (record.kind !== 'handover') return
    const sessionId = record.toSessionId
    if (hiveStore?.replaceManagerSession) hiveStore.replaceManagerSession({ spaceId, sessionId, expectedSessionId: record.fromSessionId })
    if (intakeStore?.reassignMainSession) intakeStore.reassignMainSession({ spaceId, fromSessionId: record.fromSessionId, toSessionId: sessionId })
    if (record.id) handoverStore.markSynced({ spaceId, id: record.id })
  }
  /** Observe live host state without touching the session. Deleted or unresolvable sessions are not restarted. */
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
  /** Validate target session BEFORE any ledger write. Only a valid native root session in this space's coordination/main workspace qualifies. */
  async function validateTargetSession(space, targetSessionId) {
    const primary = space.multiRepoMode ? space.coordinationRepo : space.repo
    if (!primary) throw new ManagerHandoverError('SPACE_NOT_BOUND', `空间「${space.name}」尚未绑定协调工作区，无法交接。`)
    if (!workspaceRegistry || typeof workspaceRegistry.list !== 'function') throw new ManagerHandoverError('TARGET_VERIFY_UNAVAILABLE', '缺少原生工作区登记入口，无法核实接任会话资格。')
    if (typeof listSessions !== 'function') throw new ManagerHandoverError('TARGET_VERIFY_UNAVAILABLE', '缺少原生会话列表入口，无法核实接任会话资格。')
    const listed = await listSessions(targetSessionId)
    const items = Array.isArray(listed?.items) ? listed.items : Array.isArray(listed) ? listed : null
    if (!items) throw new ManagerHandoverError('TARGET_VERIFY_UNAVAILABLE', '原生会话列表不可读，无法核实接任会话资格。')
    const row = items.find(item => item?.sessionId === targetSessionId)
    if (!row) throw new ManagerHandoverError('TARGET_NOT_ROOT', `接任会话不是有效的原生根会话，拒绝交接：${targetSessionId}（未登记会话不可接任）`)
    if (row.parentSessionId || row.origin) throw new ManagerHandoverError('TARGET_NOT_ROOT', `接任会话不是有效的原生根会话，拒绝交接：${targetSessionId}（子代理或旁支会话不可接任）`)
    const parents = new Map()
    for (const item of items) if (typeof item?.sessionId === 'string') parents.set(item.sessionId, typeof item.parentSessionId === 'string' ? item.parentSessionId : null)
    const owners = new Set(allSpaceRepos(space).map(repo => repo?.owner?.sessionId).filter(isText))
    if (owners.size) {
      let cursor = targetSessionId
      const seen = new Set()
      while (cursor && !seen.has(cursor)) {
        if (owners.has(cursor)) throw new ManagerHandoverError('TARGET_OWNER_SESSION', `接任会话是仓库负责人会话，不能接任项目主管：${targetSessionId}`)
        seen.add(cursor)
        cursor = parents.get(cursor) ?? null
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
        if (executionSessions.has(cursor)) throw new ManagerHandoverError('TARGET_EXECUTION_SESSION', `接任会话属于在途执行会话，不能接任项目主管：${targetSessionId}`)
        seen.add(cursor)
        cursor = parents.get(cursor) ?? null
      }
    }
    const workspaces = workspaceRegistry.list() ?? []
    const targetWorkspace = workspaces.find(item => Array.isArray(item?.sessionIds) && item.sessionIds.includes(targetSessionId))
    if (!targetWorkspace || !matchesBinding(workspaceRegistry, targetWorkspace, primary)) {
      throw new ManagerHandoverError('TARGET_OUTSIDE_SPACE_WORKSPACE', `接任会话不属于空间「${space.name}」的协调工作区，拒绝交接：${targetSessionId}`)
    }
    const agent = typeof resolveAgent === 'function' ? await resolveAgent(targetSessionId) : null
    if (!agent) throw new ManagerHandoverError('SESSION_NOT_FOUND', `找不到接任会话：${targetSessionId}`)
    const header = agent.session?.header
    if (!header || header.id !== targetSessionId || header.parentSession || header.origin) {
      throw new ManagerHandoverError('TARGET_NOT_ROOT', `接任会话不是有效的原生根会话，拒绝交接：${targetSessionId}`)
    }
    return agent
  }
  /** Preflight both projections before the single ledger commit so a mismatch can never split the two ledgers. */
  function preflightProjections(spaceId, record) {
    if (record.kind !== 'handover') return
    const space = spaceOf(spaceId)
    if (space.managerSessionId && space.managerSessionId !== record.fromSessionId) {
      throw new ManagerHandoverError('MAIN_SESSION_CHANGED', `空间现任主管会话已变化（当前 ${space.managerSessionId}），拒绝交接。`)
    }
    if (intakeStore?.preflightMainSessionReassignment) {
      intakeStore.preflightMainSessionReassignment({ spaceId, fromSessionId: record.fromSessionId, toSessionId: record.toSessionId })
    }
  }
  async function applyAgentConfig(sessionId, config) {
    const agent = typeof resolveAgent === 'function' ? await resolveAgent(sessionId) : null
    if (!agent) throw new ManagerHandoverError('SESSION_NOT_FOUND', `找不到原生会话：${sessionId}`)
    if (config.model !== undefined) {
      if (config.model === null) {
        if (typeof agent.model?.clear === 'function') await agent.model.clear()
      } else {
        if (typeof agent.model?.select !== 'function') throw new ManagerHandoverError('MODEL_UNAVAILABLE', '会话不支持模型选择。')
        await agent.model.select(clone(config.model))
      }
    }
    if (config.permissionPreset !== undefined && config.permissionPreset !== null) {
      if (!permissions || typeof permissions.set !== 'function') throw new ManagerHandoverError('PERMISSION_UNAVAILABLE', '宿主未提供权限预设设置。')
      await permissions.set(sessionId, config.permissionPreset)
    }
    return agent
  }

  async function startHandover({ spaceId, targetSessionId, patch = {}, reason = null, recovery = null }) {
    if (!isText(targetSessionId)) throw new ManagerHandoverError('TARGET_REQUIRED', '必须指定接任会话。')
    const space = spaceOf(spaceId)
    const existing = handoverStore.getSpace(spaceId)
    const fromSessionId = existing?.current?.sessionId ?? space.managerSessionId ?? null
    if (!fromSessionId) throw new ManagerHandoverError('MANAGER_REQUIRED', '空间尚未登记现任项目主管。')
    if (targetSessionId === fromSessionId) throw new ManagerHandoverError('TARGET_SAME', '接任会话不能与原主管相同。')
    const oldSession = recovery ? await inspectOldSession(fromSessionId) : null
    if (recovery) {
      if (oldSession.usable) throw new ManagerHandoverError('OLD_SESSION_AVAILABLE', `原主管会话 ${fromSessionId} 仍可正常解析，无需损坏恢复；请使用普通交接或先核实会话已损坏。`)
      if (oldSession.state === 'unverified') throw new ManagerHandoverError('OLD_SESSION_UNVERIFIED', `无法核实原主管会话 ${fromSessionId} 状态（宿主会话列表不可读），拒绝接任。`)
    }
    await validateTargetSession(space, targetSessionId)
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
    const current = ensureBaseline(spaceId)
    const rawPatch = normalizePatch(patch)
    const modelExplicit = Object.prototype.hasOwnProperty.call(rawPatch, 'model')
    const latestModel = modelExplicit ? null : await effectiveModel(spaceId)
    const config = {
      model: modelExplicit ? rawPatch.model : (latestModel ?? current.model ?? null),
      permissionPreset: Object.prototype.hasOwnProperty.call(rawPatch, 'permissionPreset')
        ? rawPatch.permissionPreset
        : (readPermission(current.sessionId) ?? current.permissionPreset ?? null),
      supplement: Object.prototype.hasOwnProperty.call(rawPatch, 'supplement') ? rawPatch.supplement : current.supplement ?? '',
    }
    if (recoveryInfo) {
      const unknown = []
      if (!isText(config.permissionPreset)) unknown.push('permission-preset')
      if (!modelExplicit && latestModel === null && current.model === null) unknown.push('model')
      if (!existing?.current && !Object.prototype.hasOwnProperty.call(rawPatch, 'supplement')) unknown.push('supplement')
      recoveryInfo.unknown = unknown
    }
    const pending = handoverStore.begin({ spaceId, kind: 'handover', fromSessionId: current.sessionId, targetSessionId, config, reason: recoveryInfo ? (reason ?? 'old-session-recovery') : reason, recovery: recoveryInfo })
    try {
      await applyAgentConfig(targetSessionId, { model: config.model, permissionPreset: config.permissionPreset })
    } catch (error) {
      try { handoverStore.fail({ spaceId, id: pending.id, error }) } catch { /* ledger failure is surfaced by the original error */ }
      throw new ManagerHandoverError('HANDOVER_FAILED', `交接未生效，保留原主管 ${current.sessionId}：${error?.message ?? error}`)
    }
    try {
      preflightProjections(spaceId, { kind: 'handover', fromSessionId: current.sessionId, toSessionId: targetSessionId })
    } catch (error) {
      try { handoverStore.fail({ spaceId, id: pending.id, error }) } catch { /* preserve original */ }
      throw new ManagerHandoverError('HANDOVER_FAILED', `交接未生效，保留原主管 ${current.sessionId}：${error?.message ?? error}`)
    }
    const record = handoverStore.commit({ spaceId, id: pending.id })
    try {
      syncProjections(spaceId, record)
    } catch (error) {
      // The ledger commit is the only authority. If a projection cannot follow, put every projection back to the original identity before reporting failure.
      const compensationErrors = []
      try {
        const now = spaceOf(spaceId)
        if (now.managerSessionId === targetSessionId && hiveStore?.replaceManagerSession) {
          hiveStore.replaceManagerSession({ spaceId, sessionId: current.sessionId, expectedSessionId: targetSessionId })
        }
      } catch (compensationError) { compensationErrors.push('空间登记回滚：' + String(compensationError?.message ?? compensationError)) }
      try {
        if (intakeStore?.reassignMainSession) intakeStore.reassignMainSession({ spaceId, fromSessionId: targetSessionId, toSessionId: current.sessionId })
      } catch (compensationError) { compensationErrors.push('接管登记回滚：' + String(compensationError?.message ?? compensationError)) }
      let rollbackError = null
      try { handoverStore.rollback({ spaceId, id: record.id, error }) } catch (rollbackFailure) { rollbackError = rollbackFailure }
      const unresolved = rollbackError || compensationErrors.length ? `；回滚未完全确认：${rollbackError?.message ?? compensationErrors.join('；')}` : ''
      throw new ManagerHandoverError('HANDOVER_FAILED', `交接同步失败，已回滚并保留原主管 ${current.sessionId}：${error?.message ?? error}${unresolved}`)
    }
    const brief = buildBrief(spaceId)
    await deliverHandoverBrief({
      store: handoverStore, key: { spaceId, id: record.id },
      sessionId: targetSessionId, resolveAgent, inject, readSession,
      kind: 'hive-handover', summary: 'Hive 项目主管交接',
      text: () => formatBrief(brief),
    })
    const outcome = { current: handoverStore.getSpace(spaceId).current, record: handoverStore.history(spaceId).history.find(item => item.id === record.id), brief }
    if (recoveryInfo) { outcome.recovery = record.recovery ?? recoveryInfo; outcome.unknown = ['old-session-history', 'old-session-content', ...(outcome.recovery.unknown ?? [])] }
    return outcome
  }

  async function configureManager({ spaceId, patch = {}, reason = null }) {
    const current = ensureBaseline(spaceId)
    const rawPatch = normalizePatch(patch)
    if (!Object.keys(rawPatch).length) throw new ManagerHandoverError('NOTHING_TO_CHANGE', '请指定要修改的模型、权限或补充提示。')
    const before = { model: current.model ?? null, permissionPreset: current.permissionPreset ?? null }
    const config = {
      model: Object.prototype.hasOwnProperty.call(rawPatch, 'model') ? rawPatch.model : current.model ?? null,
      permissionPreset: Object.prototype.hasOwnProperty.call(rawPatch, 'permissionPreset') ? rawPatch.permissionPreset : current.permissionPreset ?? null,
      supplement: Object.prototype.hasOwnProperty.call(rawPatch, 'supplement') ? rawPatch.supplement : current.supplement ?? '',
    }
    const pending = handoverStore.begin({ spaceId, kind: 'configure', fromSessionId: current.sessionId, targetSessionId: current.sessionId, config, reason })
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
      try { handoverStore.fail({ spaceId, id: pending.id, error }) } catch { /* preserve original */ }
      throw new ManagerHandoverError('CONFIGURE_FAILED', `配置修改失败，保留原主管身份${rollback ? '（原配置回滚未完全确认：' + rollback + '）' : ''}：${error?.message ?? error}`)
    }
    const record = handoverStore.commit({ spaceId, id: pending.id })
    return { current: handoverStore.getSpace(spaceId).current, record: handoverStore.history(spaceId).history.find(item => item.id === record.id) }
  }

  function collectExceptions(spaceId) {
    const exceptions = []
    if (intakeStore?.listTakeovers) {
      for (const record of intakeStore.listTakeovers().filter(item => item.spaceId === spaceId)) {
        const activity = Array.isArray(record.activity) ? record.activity : []
        for (const entry of activity.filter(item => /error|fail|reject|blocked|stalled|异常|失败/.test(String(item.type ?? ''))).slice(-3)) {
          exceptions.push({ issueKey: `${record.repoKey}#${record.number}`, kind: String(entry.type), detail: safeBriefText(entry.message ?? entry.detail ?? entry.reason ?? entry.at ?? '', 300), at: entry.at ?? null })
        }
      }
    }
    if (executionStore?.list) {
      for (const record of executionStore.list().filter(item => item.spaceId === spaceId)) {
        const issueKey = `${record.repoKey}#${record.number}`
        if (record.manualGate?.active === true) exceptions.push({ issueKey, kind: 'manual-gate', detail: safeBriefText(record.manualGate.reason ?? '人工停止保持中', 300), at: record.manualGate.stoppedAt ?? record.updatedAt ?? null })
        if (record.model?.status === 'failed') exceptions.push({ issueKey, kind: 'model-failed', detail: safeBriefText(record.model.error ?? '模型应用失败', 300), at: record.model.appliedAt ?? null })
        for (const delivery of (record.deliveries ?? []).filter(item => item.endKind === 'error' || item.status === 'failed').slice(-2)) {
          exceptions.push({ issueKey, kind: 'delivery-failed', detail: safeBriefText(delivery.endError ?? delivery.error ?? delivery.id ?? '', 300), at: delivery.requestedAt ?? null })
        }
      }
    }
    return exceptions.slice(0, 20)
  }

  function buildBrief(spaceId) {
    const space = spaceOf(spaceId)
    const ledger = handoverStore.history(spaceId)
    const current = ledger.current
    if (!current) throw new ManagerHandoverError('MANAGER_REQUIRED', '空间尚未登记现任项目主管。')
    const oldSessions = []
    for (const record of ledger.history) {
      if (record.status !== 'committed' || record.kind !== 'handover') continue
      if (record.fromSessionId !== current.sessionId && !oldSessions.includes(record.fromSessionId)) oldSessions.push(record.fromSessionId)
    }
    if (space.managerSessionId && space.managerSessionId !== current.sessionId && !oldSessions.includes(space.managerSessionId)) oldSessions.push(space.managerSessionId)
    let inFlight = []
    if (intakeStore && executionStore) {
      if (typeof executionStore.getByIssue === 'function') inFlight = listInFlightIssues({ intakeStore, executionStore, spaceId })
      else if (typeof intakeStore.listTakeovers === 'function') {
        inFlight = intakeStore.listTakeovers().filter(record => record.spaceId === spaceId)
          .filter(record => record.startIntent?.requested === true && record.issueState !== 'CLOSED' && record.scope?.state !== 'cancelled')
          .map(record => ({ key: record.repoKey + '#' + record.number, title: record.title ?? null }))
      }
    }
    const source = briefSources ?? (typeof options.listExceptionEntries === 'function' ? { pendingDecisions: options.listExceptionEntries } : null)
    let pendingDecisions = []
    try {
      const value = typeof source?.pendingDecisions === 'function' ? source.pendingDecisions({ spaceId }) : []
      pendingDecisions = Array.isArray(value)
        ? value.filter(item => !item.spaceId || item.spaceId === spaceId)
          .map(item => ({ id: item.id ?? null, issueKey: item.issueKey ?? null, type: item.type ?? null, title: safeBriefText(item.title ?? item.summary ?? '') || null }))
          .slice(0, 20)
        : []
    } catch { pendingDecisions = [] }
    const results = handoverStore.listResults(spaceId)
    const deliveredRaw = results.filter(item => item.status === 'delivered')
    const outcomes = []
    const seenOutcomes = new Set()
    const pushOutcome = item => {
      if (!item || !isText(item.key)) return
      const kind = isText(item.kind) ? safeBriefText(item.kind, 40) : 'outcome'
      const key = safeBriefText(item.key, 160)
      const dedupeKey = `${kind}:${key}`
      if (seenOutcomes.has(dedupeKey) || outcomes.length >= 20) return
      seenOutcomes.add(dedupeKey)
      outcomes.push({
        key,
        kind,
        status: isText(item.status) ? safeBriefText(item.status, 40) : null,
        summary: safeBriefText(item.summary) || null,
      })
    }
    try {
      const external = typeof source?.outcomes === 'function' ? source.outcomes({ spaceId }) : []
      if (Array.isArray(external)) for (const item of external) pushOutcome(item)
    } catch { /* outcome source unavailable */ }
    if (typeof intakeStore?.listTakeovers === 'function') {
      for (const record of intakeStore.listTakeovers().filter(item => item.spaceId === spaceId && item.issueState === 'CLOSED')) {
        pushOutcome({ key: `${record.repoKey}#${record.number}`, kind: 'issue-closed', status: 'closed', summary: record.title ?? null })
      }
    }
    for (const item of deliveredRaw) {
      pushOutcome({ key: item.id, kind: item.kind ?? 'result', status: 'delivered', summary: item.summary ?? null })
    }
    const startRequested = typeof intakeStore?.listTakeovers === 'function'
      ? intakeStore.listTakeovers()
        .filter(item => item.spaceId === spaceId && item.startIntent?.requested === true && item.issueState !== 'CLOSED' && item.scope?.state !== 'cancelled')
        .map(item => `${item.repoKey}#${item.number}`)
        .slice(0, 20)
      : []
    let authorization = {
      policyStatus: 'unknown',
      policyRevision: null,
      startMode: null,
      forbidden: null,
      sourceRule: null,
      startRequested,
      manualDecisions: [],
      denials: [],
      note: '仅陈述现有台账记录，不代表新授权或推断批准。',
    }
    if (typeof source?.authorization === 'function') {
      try {
        const raw = source.authorization({ spaceId })
        if (raw && typeof raw === 'object') {
          authorization = {
            policyStatus: isText(raw.policyStatus) ? safeBriefText(raw.policyStatus, 40) : 'verified',
            policyRevision: Number.isSafeInteger(raw.policyRevision) ? raw.policyRevision : null,
            startMode: isText(raw.startMode) ? safeBriefText(raw.startMode, 40) : null,
            forbidden: typeof raw.forbidden === 'boolean' ? raw.forbidden : null,
            sourceRule: isText(raw.sourceRule) ? safeBriefText(raw.sourceRule, 120) : null,
            startRequested,
            manualDecisions: Array.isArray(raw.manualDecisions)
              ? raw.manualDecisions
                .filter(item => isText(item?.issueKey) && (item.decision === 'approved' || item.decision === 'rejected'))
                .slice(0, 20)
                .map(item => ({
                  issueKey: safeBriefText(item.issueKey, 160),
                  decision: item.decision,
                  recordedAt: isText(item.recordedAt) ? item.recordedAt : null,
                  used: Boolean(item.usedAt || item.used),
                }))
              : [],
            denials: Array.isArray(raw.denials)
              ? raw.denials
                .filter(item => isText(item?.issueKey) && isText(item?.reason))
                .slice(0, 20)
                .map(item => ({
                  issueKey: safeBriefText(item.issueKey, 160),
                  reason: safeBriefText(item.reason, 40),
                  recordedAt: isText(item.recordedAt) ? item.recordedAt : null,
                }))
              : [],
            note: '仅陈述现有台账记录，不代表新授权或推断批准。',
          }
        }
      } catch { /* authorization source unavailable */ }
    }
    const latestHandover = [...ledger.history].reverse().find(record => record.kind === 'handover' && record.status === 'committed' && record.toSessionId === current.sessionId && record.generation === current.generation)
    const recovery = latestHandover?.recovery ? clone(latestHandover.recovery) : null
    return {
      spaceId,
      generatedAt: new Date().toISOString(),
      manager: { sessionId: current.sessionId, generation: current.generation, model: current.model, permissionPreset: current.permissionPreset, supplement: safeBriefText(current.supplement, 4000) },
      oldSessions,
      history: ledger.history.map(record => ({ id: record.id, kind: record.kind, status: record.status, fromSessionId: record.fromSessionId, toSessionId: record.toSessionId, generation: record.generation ?? null, committedAt: record.committedAt ?? null, failedAt: record.failedAt ?? null, error: record.error ?? null, model: record.model ?? null, permissionPreset: record.permissionPreset ?? null, supplement: record.supplement ?? '' })),
      inFlight: inFlight.map(item => ({ key: item.key, title: safeBriefText(item.title) || null })),
      exceptions: collectExceptions(spaceId),
      pendingDecisions,
      outcomes,
      authorization,
      pendingResults: results.filter(item => item.status === 'pending' || item.status === 'delivering').map(item => ({ id: item.id, kind: item.kind, summary: safeBriefText(item.summary), arrivedAt: item.arrivedAt, status: item.status })),
      uncertainResults: results.filter(item => item.status === 'uncertain').map(item => ({ id: item.id, kind: item.kind, summary: safeBriefText(item.summary), recipientSessionId: item.recipientSessionId, note: safeBriefText(item.lastError, 240) || null })),
      deliveredResults: deliveredRaw.map(item => ({ id: item.id, recipientSessionId: item.recipientSessionId, deliveredAt: item.deliveredAt })),
      oldSessionContentCopied: false,
      ...(recovery ? {
        recovery,
        unknown: ['old-session-history', 'old-session-content', ...(recovery.unknown ?? [])],
        unknownTranscript: `旧主管会话 ${recovery.oldSession.sessionId} 的聊天历史未知：该会话在恢复时处于 ${recovery.oldSession.state} 状态，未读取、未伪造正文；接任依据仅来自真实台账与任务记录。${(recovery.unknown ?? []).length ? '缺失的角色配置也标为未知：' + recovery.unknown.join('、') + '。' : ''}`,
      } : {}),
    }
  }

  async function deliverPendingResults(spaceId, gate = null) {
    const current = ensureBaseline(spaceId)
    if (handoverStore.getSpace(spaceId)?.pending) return { blocked: true, recipientSessionId: null, delivered: [], errors: [], pending: handoverStore.listResults(spaceId).filter(item => item.status === 'pending').length }
    const delivered = []
    const errors = []
    for (const result of handoverStore.listResults(spaceId)) {
      if (gate && !gate(spaceId)) break
      const uncertain = result.status === 'uncertain'
      if (!uncertain && result.status !== 'pending') continue
      const { sessionId, generation } = uncertain ? result.recipient : current
      const messageId = `hive-result-${result.id}-g${generation}`
      const deliveryKey = uncertain ? result.deliveries.at(-1).key : `${messageId}-a${(result.attempts ?? 0) + 1}`
      let agent
      try { agent = await resolveAgent?.(sessionId) } catch { agent = null }
      if (gate && !gate(spaceId)) break
      const confirmed = await hasInjection(agent, readSession, sessionId, messageId, 'hive-result', deliveryKey)
      if (gate && !gate(spaceId)) break
      if (uncertain && !confirmed) continue
      const key = { spaceId, resultId: result.id, deliveryKey }
      if (!uncertain) {
        const claim = handoverStore.beginDelivery({ ...key, recipientSessionId: sessionId, generation })
        if (!claim.claimed) continue
      } else if (handoverStore.getResult(spaceId, result.id)?.status !== 'uncertain') continue
      const outcome = confirmed ? { ok: true } : await injectOnce(inject, agent, {
        id: messageId, kind: 'hive-result', summary: 'Hive 在途结果', text: formatResult(result), resultId: result.id,
      })
      if (gate && !gate(spaceId)) break
      handoverStore.settleDelivery({ ...key, delivered: outcome.ok, error: outcome.error })
      if (outcome.ok) delivered.push({ id: result.id, recipientSessionId: sessionId, generation })
      else errors.push({ id: result.id, error: outcome.error })
    }
    return {
      blocked: false, recipientSessionId: current.sessionId, delivered, errors,
      pending: handoverStore.listResults(spaceId).filter(item => item.status === 'pending').length,
      results: handoverStore.listResults(spaceId),
    }
  }

  function recoverSync({ spaceIds = null } = {}) {
    const recovered = handoverStore.recoverInterrupted(spaceIds)
    const allowed = Array.isArray(spaceIds) ? new Set(spaceIds) : null
    const reconciled = []
    for (const [spaceId, entry] of Object.entries(handoverStore.snapshot().spaces)) {
      if (allowed && !allowed.has(spaceId)) continue
      for (const record of entry.history) {
        if (record.status === 'committed' && record.kind === 'handover' && record.sync !== 'complete') {
          try { syncProjections(spaceId, record); reconciled.push({ spaceId, id: record.id }) } catch (error) { reconciled.push({ spaceId, id: record.id, error: String(error?.message ?? error) }) }
        }
      }
    }
    return { recovered, reconciled }
  }

  async function recoverBriefs(spaceIds, gate) {
    const outcomes = []
    for (const spaceId of spaceIds) {
      const entry = handoverStore.getSpace(spaceId)
      if (!entry?.current) continue
      for (const record of entry.history) {
        if (record.status !== 'committed' || record.kind !== 'handover') continue
        if (record.toSessionId !== entry.current.sessionId) continue
        if (!['failed', 'pending'].includes(record.brief?.status)) continue
        if (gate && !gate(spaceId)) break
        const outcome = await deliverHandoverBrief({
          store: handoverStore, key: { spaceId, id: record.id },
          sessionId: record.toSessionId, resolveAgent, inject, readSession,
          kind: 'hive-handover', summary: 'Hive 项目主管交接',
          text: () => formatBrief(buildBrief(spaceId)),
          gate, previous: record.brief.status,
        })
        if (outcome) outcomes.push(outcome)
      }
    }
    return outcomes
  }

  async function recoverAndDeliver({ canActSpace: callGate = null } = {}) {
    const gate = typeof callGate === 'function' ? callGate : (typeof canActSpace === 'function' ? canActSpace : null)
    const allSpaceIds = Object.keys(handoverStore.snapshot().spaces)
    const activeSpaceIds = gate ? allSpaceIds.filter(spaceId => { try { return gate(spaceId) === true } catch { return false } }) : allSpaceIds
    const skippedSpaces = allSpaceIds.filter(spaceId => !activeSpaceIds.includes(spaceId))
    if (!activeSpaceIds.length) return { recovered: [], reconciled: [], briefs: [], deliveries: [], ...(skippedSpaces.length ? { skippedSpaces } : {}) }
    const outcome = recoverSync({ spaceIds: activeSpaceIds })
    const briefs = await recoverBriefs(activeSpaceIds, gate)
    const deliveries = []
    for (const spaceId of activeSpaceIds) {
      const entry = handoverStore.getSpace(spaceId)
      if (gate && !gate(spaceId)) continue
      if (entry.current && entry.results && Object.values(entry.results).some(item => item.status === 'pending' || item.status === 'uncertain')) {
        deliveries.push({ spaceId, ...(await deliverPendingResults(spaceId, gate)) })
      }
    }
    return { ...outcome, briefs, deliveries, ...(skippedSpaces.length ? { skippedSpaces } : {}) }
  }

  async function readOldSession(spaceId, sessionId) {
    const ledger = handoverStore.history(spaceId)
    const known = new Set()
    for (const record of ledger.history) { known.add(record.fromSessionId); if (record.status === 'committed') known.add(record.toSessionId) }
    if (ledger.current) known.add(ledger.current.sessionId)
    if (!isText(sessionId) || !known.has(sessionId)) throw new ManagerHandoverError('SESSION_NOT_RELATED', '该会话不是本空间的主管会话，拒绝读取。')
    if (typeof readSession !== 'function') throw new ManagerHandoverError('READ_UNAVAILABLE', '宿主未提供会话只读入口。')
    const availability = await inspectOldSession(sessionId)
    if (!availability.usable) return { sessionId, readOnly: true, available: false, status: 'unknown', contentUnknown: true, events: null, detail: availability.detail }
    try { return { sessionId, readOnly: true, available: true, status: 'available', events: await readSession(sessionId) } }
    catch { return { sessionId, readOnly: true, available: false, status: 'unknown', contentUnknown: true, events: null, detail: '旧会话读取失败；历史内容标为未知，不重建也不复制正文。' } }
  }

  async function recoverSession(spaceId, input = {}) {
    if (!isText(input?.targetSessionId)) throw new ManagerHandoverError('TARGET_REQUIRED', '必须指定接任会话。')
    return startHandover({ spaceId, targetSessionId: input.targetSessionId, patch: input.patch ?? {}, reason: input.reason ?? null, recovery: true })
  }

  async function recoveryStatus(spaceId) {
    const space = spaceOf(spaceId)
    const ledger = handoverStore.getSpace(spaceId)
    const sessionId = ledger?.current?.sessionId ?? space.managerSessionId ?? null
    const session = sessionId ? await inspectOldSession(sessionId) : { sessionId: null, state: 'missing', usable: false, listed: false, resolved: false, detail: '空间未登记主管会话。' }
    const base = { current: ledger?.current ?? null, pending: ledger?.pending ?? null, history: ledger?.history ?? [], results: handoverStore.listResults(spaceId) }
    return {
      ...base,
      session,
      recoverable: Boolean(session.sessionId) && (session.state === 'deleted' || session.state === 'corrupted'),
      oldSessionHistory: session.usable ? null : 'unknown',
      oldSessionContent: session.usable ? null : 'unknown',
    }
  }

  return {
    ensureBaseline, buildBrief, startHandover, configureManager, deliverPendingResults,
    recoverSync, recoverAndDeliver, readOldSession, recoverSession, recoveryStatus,
    status(spaceId) {
      const space = handoverStore.getSpace(spaceId)
      return { current: space?.current ?? null, pending: space?.pending ?? null, history: space?.history ?? [], results: handoverStore.listResults(spaceId) }
    },
    // High-level methods used by the Remote facade / production plugin entry.
    requireSpaceStatus(spaceId) { spaceOf(spaceId); return this.status(spaceId) },
    brief(spaceId) { return buildBrief(spaceId) },
    handover(spaceId, input = {}) {
      if (input?.targetSessionId) return startHandover({ spaceId, targetSessionId: input.targetSessionId, patch: input.patch ?? input, reason: input.reason ?? null, recovery: input.recovery === true || input.recover === true })
      return configureManager({ spaceId, patch: input.patch ?? input, reason: input.reason ?? null })
    },
    configure(spaceId, patch = {}) { return configureManager({ spaceId, patch, reason: patch.reason ?? null }) },
    arriveResult(spaceId, input = {}) {
      spaceOf(spaceId)
      return handoverStore.arriveResult({ spaceId, ...input })
    },
    results(spaceId) { spaceOf(spaceId); return handoverStore.listResults(spaceId) },
  }
}
