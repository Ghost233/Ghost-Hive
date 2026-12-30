// Native controller and background-job verification for exclusive resource holds (#269).
// Protects QR-scan / human-confirmation holds (manual-hold) and unknown disconnects
// against preemption or timeout-based unlocking. Reclaims only when native evidence
// proves the controller is gone (not-found with empty list/jobs/subtree) or, for
// non-manual active holds, completely dormant with no active background work.
// Recovery always preserves app data (preserveData=true).
import { readSessionEvents, summarizeTurns, activeJobsFor } from './execution.js'
import { ExclusiveResourceError, normalizeResourceId, normalizeResourceIds } from './exclusive-resources.js'

function sameResourceSet(left, right) {
  return left.length === right.length && left.every((id, index) => id === right[index])
}

function isNotFoundError(error) {
  if (error === null || error === undefined) return false
  return error?.name === 'ApiSessionNotFound'
    || error?.code === 'session/not-found'
    || /session\/not-found|session not found|SessionNotFound/i.test(String(error?.message ?? error))
}

function hasRunningSubtree(rows, rootSessionId) {
  for (const row of rows) {
    let parent = row?.parentSessionId ?? null
    let guard = 0
    while (parent !== null && guard < 64) {
      if (parent === rootSessionId) {
        if (row?.running === true) return true
        break
      }
      const next = rows.find(item => item?.sessionId === parent)
      if (!next) break
      parent = next.parentSessionId ?? null
      guard += 1
    }
  }
  return false
}

function sliceError(error, max = 160) {
  return String(error?.message ?? error ?? '').slice(0, max)
}

function leaseSnapshot(entry) {
  return {
    spaceId: entry.spaceId,
    issueKey: entry.issueKey,
    sessionId: entry.sessionId,
    resourceIds: [...entry.resourceIds],
    holdState: entry.holdState ?? 'active',
    holdSince: entry.holdSince ?? null,
    readySequence: entry.readySequence,
    acquiredAt: entry.acquiredAt ?? null,
  }
}

function sameLeaseSnapshot(left, right) {
  return left.spaceId === right.spaceId
    && left.issueKey === right.issueKey
    && left.sessionId === right.sessionId
    && left.resourceIds.length === right.resourceIds.length
    && left.resourceIds.every((id, index) => id === right.resourceIds[index])
    && (left.holdState ?? 'active') === (right.holdState ?? 'active')
    && (left.holdSince ?? null) === (right.holdSince ?? null)
    && left.readySequence === right.readySequence
    && (left.acquiredAt ?? null) === (right.acquiredAt ?? null)
}

function reverifyLiveBeforeCommit(entry, decision, native) {
  const holdState = entry?.holdState ?? 'active'
  const evidence = { ...decision.evidence }
  if (native?.jobs && typeof native.jobs.list === 'function') {
    const found = activeJobsFor(native.jobs, entry.sessionId)
    if (found.some(job => job.error)) {
      return {
        action: 'keep',
        state: 'blocked',
        code: 'jobs-unreadable',
        reason: '回收前复查后台任务失败（' + sliceError(found.find(job => job.error)?.error) + '）；保留占用，不回收。',
        evidence: { ...evidence, jobsReadable: false, activeJobs: null },
      }
    }
    if (found.length > 0) {
      return {
        action: 'keep',
        state: holdState === 'manual-hold' ? 'protected' : 'blocked',
        code: 'active-jobs',
        reason: '回收前复查发现新活跃后台任务（' + found.map(job => job.id).join(', ') + '）；保留占用，不回收。',
        evidence: { ...evidence, jobsReadable: true, activeJobs: found.length },
      }
    }
  } else {
    return {
      action: 'keep',
      state: 'blocked',
      code: 'jobs-unreadable',
      reason: '回收前后台任务服务不可用；保留占用，不回收。',
      evidence: { ...evidence, jobsReadable: false, activeJobs: null },
    }
  }
  if (decision.code === 'controller-dormant') {
    if (typeof native?.agents?.get !== 'function') {
      return {
        action: 'keep',
        state: 'blocked',
        code: 'agent-unknown',
        reason: '回收前无法复查控制方 Agent 状态；保留占用，不回收。',
        evidence: { ...evidence, agentPresent: null },
      }
    }
    let present = null
    try { present = Boolean(native.agents.get(entry.sessionId)) } catch { present = null }
    if (present === null) {
      return {
        action: 'keep',
        state: 'blocked',
        code: 'agent-unknown',
        reason: '回收前复查控制方 Agent 状态失败；保留占用，不回收。',
        evidence: { ...evidence, agentPresent: null },
      }
    }
    if (present === true) {
      return {
        action: 'keep',
        state: 'protected',
        code: 'controller-active',
        reason: '回收前复查发现控制方 Agent 已重新活跃；保留占用，不回收。',
        evidence: { ...evidence, agentPresent: true },
      }
    }
  }
  return decision
}

/**
 * Read-only native probe of the current resource holder's controller, subtree,
 * and background jobs. Missing/unreadable services are recorded explicitly so
 * evaluation fails closed instead of assuming absence.
 */
export async function probeResourceHolder(entry, native = {}, { signal = null } = {}) {
  const sessionId = entry?.sessionId ?? null
  const abort = signal ?? AbortSignal.timeout(5000)
  const sessionController = native?.sessionController ?? null
  const agents = native?.agents ?? null
  const jobs = native?.jobs ?? null

  const probe = {
    sessionId,
    sessionStatus: 'service-unavailable',
    sessionError: null,
    listReadable: false,
    listError: null,
    row: null,
    subtreeRunning: null,
    jobsReadable: false,
    jobsError: null,
    activeJobs: null,
    agentAvailable: null,
    agentPresent: null,
    running: null,
    queue: null,
    pendingInput: null,
    openTurn: null,
    hasTurn: null,
    stateIncomplete: false,
  }

  if (jobs && typeof jobs.list === 'function') {
    const found = activeJobsFor(jobs, sessionId)
    if (found.some(job => job.error)) {
      probe.jobsError = sliceError(found.find(job => job.error)?.error)
    } else {
      probe.jobsReadable = true
      probe.activeJobs = found.map(job => ({ id: job.id, kind: job.kind, status: job.status }))
    }
  } else {
    probe.jobsError = '后台任务服务不可用'
  }

  if (typeof agents?.get === 'function') {
    try {
      probe.agentPresent = Boolean(agents.get(sessionId))
    } catch {
      probe.agentPresent = null
    }
  }

  if (!sessionController || typeof sessionController.list !== 'function' || typeof sessionController.state !== 'function') {
    probe.sessionError = '原生会话服务不可用'
    probe.listError = '原生会话列表服务不可用'
    return probe
  }

  let rows = null
  try {
    const listed = await sessionController.list({}, abort)
    if (Array.isArray(listed?.items)) {
      rows = listed.items
      probe.listReadable = true
      probe.row = rows.find(item => item?.sessionId === sessionId) ?? null
      probe.subtreeRunning = hasRunningSubtree(rows, sessionId)
      if (typeof probe.row?.agentAvailable === 'boolean') {
        probe.agentAvailable = probe.row.agentAvailable
      }
    } else {
      probe.listError = '原生会话列表格式不可读'
    }
  } catch (error) {
    probe.listError = sliceError(error)
  }

  let state = null
  let stateError = null
  try {
    state = await sessionController.state({ sessionId }, abort)
  } catch (error) {
    stateError = error
  }

  let events = null
  let eventsError = null
  try {
    events = await readSessionEvents(sessionController, sessionId, abort, { strict: true })
  } catch (error) {
    eventsError = error
  }

  if (isNotFoundError(stateError) && isNotFoundError(eventsError)) {
    probe.sessionStatus = 'not-found'
    probe.sessionError = null
    return probe
  }

  if (state === null || events === null) {
    probe.sessionStatus = 'unreadable'
    probe.sessionError = sliceError(stateError ?? eventsError ?? '原生会话不可读')
    return probe
  }

  probe.sessionStatus = 'readable'
  probe.running = typeof state?.running === 'boolean' ? state.running : null
  probe.queue = Array.isArray(state?.queue) ? state.queue.length : null
  probe.pendingInput = Array.isArray(state?.pendingInput) ? state.pendingInput.length : null
  probe.stateIncomplete = probe.running === null || probe.queue === null || probe.pendingInput === null

  const turns = summarizeTurns(events)
  probe.openTurn = turns.open === true
  probe.hasTurn = turns.starts > 0
  return probe
}

function evidenceSummary(probe) {
  return {
    sessionStatus: probe.sessionStatus,
    listReadable: probe.listReadable,
    subtreeRunning: probe.subtreeRunning,
    jobsReadable: probe.jobsReadable,
    activeJobs: Array.isArray(probe.activeJobs) ? probe.activeJobs.length : null,
    agentAvailable: probe.agentAvailable,
    agentPresent: probe.agentPresent,
    running: probe.running,
    queue: probe.queue,
    pendingInput: probe.pendingInput,
    openTurn: probe.openTurn,
  }
}

/**
 * Pure decision function from a held resource entry + fresh native probe.
 * Absence of evidence never triggers reclamation; timeouts are never consulted.
 */
export function evaluateResourceRecovery(entry, probe, { manualOperationEnded = false, confirmedBy = null } = {}) {
  const holdState = entry?.holdState ?? 'active'
  const evidence = evidenceSummary(probe)

  if (!probe.jobsReadable) {
    return {
      action: 'keep',
      state: 'blocked',
      code: 'jobs-unreadable',
      reason: '后台任务状态不可读（' + (probe.jobsError ?? '未知原因') + '），无法确认无在跑后台操作；保留占用，不按超时回收。',
      evidence,
    }
  }
  if (probe.activeJobs.length > 0) {
    const ids = probe.activeJobs.map(job => job.id).join(', ')
    return {
      action: 'keep',
      state: holdState === 'manual-hold' ? 'protected' : 'blocked',
      code: 'active-jobs',
      reason: '控制方仍有在跑后台任务（' + ids + '）；保留占用，不回收。',
      evidence,
    }
  }
  if (!probe.listReadable) {
    return {
      action: 'keep',
      state: 'blocked',
      code: 'list-unreadable',
      reason: '原生会话列表不可读（' + (probe.listError ?? '未知原因') + '），无法核实子会话状态；保留占用，不按超时回收。',
      evidence,
    }
  }
  if (probe.subtreeRunning === true) {
    return {
      action: 'keep',
      state: holdState === 'manual-hold' ? 'protected' : 'blocked',
      code: 'subtree-running',
      reason: '控制方存在在跑子会话，可能继续操作设备；保留占用，不回收。',
      evidence,
    }
  }
  if (probe.sessionStatus === 'service-unavailable' || probe.sessionStatus === 'unreadable') {
    return {
      action: 'keep',
      state: 'blocked',
      code: 'controller-unreadable',
      reason: '无法读取控制方原生会话状态（' + (probe.sessionError ?? '未知原因') + '）；保留占用并等待核实，不按超时抢占。',
      evidence,
    }
  }
  if (probe.sessionStatus === 'not-found') {
    if (probe.row !== null) {
      return {
        action: 'keep',
        state: 'blocked',
        code: 'controller-unreadable',
        reason: '原生会话列表仍存在控制方记录，但状态/日志返回不存在；存在矛盾，保留占用待核实。',
        evidence,
      }
    }
    if (holdState === 'manual-hold') {
      if (manualOperationEnded !== true) {
        return {
          action: 'keep',
          state: 'blocked',
          code: 'manual-hold-unverified',
          reason: '资源处于人工暂留状态（' + (entry?.holdReason ?? '等待人工确认') + '），原控制方会话已不存在（not-found），但仅凭会话失联或重启不能断定扫码/人工操作已结束；保留占用并保留应用数据，请核实实际操作已结束后由本空间管理者通过 reconcile(requestId="' + (entry?.requestId ?? '') + '", confirmManualEnded=true) 确认交还。',
          evidence,
        }
      }
      return {
        action: 'reclaim',
        state: 'recovered',
        code: 'manual-hold-confirmed-ended',
        releaseReason: 'recovery-manual-hold-confirmed-ended',
        reason: '原控制方会话已确认不存在（not-found），无在跑子会话与后台任务，且经授权确认人工操作已结束；已安全回收并保留应用数据。',
        evidence: { ...evidence, manualOperationEndedConfirmed: true, ...(confirmedBy ? { confirmedBy } : {}) },
      }
    }
    return {
      action: 'reclaim',
      state: 'recovered',
      code: 'owner-not-found',
      releaseReason: 'recovery-owner-not-found',
      reason: '原控制方会话已确认不存在（not-found），且无在跑子会话与后台任务；已安全回收并保留应用数据。',
      evidence,
    }
  }

  // sessionStatus === 'readable'
  if (probe.row === null) {
    return {
      action: 'keep',
      state: 'blocked',
      code: 'controller-unreadable',
      reason: '原生会话列表缺少控制方记录，与状态读取结果不一致；保留占用待核实。',
      evidence,
    }
  }
  if (holdState === 'manual-hold') {
    return {
      action: 'keep',
      state: 'protected',
      code: 'manual-hold',
      reason: '资源处于人工暂留状态（' + (entry?.holdReason ?? '等待人工确认') + '），控制方会话仍存在；保护现场，不抢占、不按超时回收。',
      evidence,
    }
  }
  if (probe.stateIncomplete) {
    return {
      action: 'keep',
      state: 'blocked',
      code: 'controller-unreadable',
      reason: '控制方原生状态字段不完整，无法确认空闲；保留占用待核实。',
      evidence,
    }
  }
  if (probe.running === true || probe.row.running === true) {
    return { action: 'keep', state: 'protected', code: 'controller-active', reason: '控制方会话正在运行，保留占用。', evidence }
  }
  if (probe.pendingInput > 0) {
    return { action: 'keep', state: 'protected', code: 'pending-input', reason: '控制方会话有待用户答复项，保留占用。', evidence }
  }
  if (probe.queue > 0) {
    return { action: 'keep', state: 'protected', code: 'queue-non-empty', reason: '控制方会话仍有排队输入，保留占用。', evidence }
  }
  if (probe.openTurn === true) {
    return {
      action: 'keep',
      state: 'blocked',
      code: 'open-turn',
      reason: '控制方会话回合仍开放（可能异常中断），需先核对回合状态；保留占用，不按超时回收。',
      evidence,
    }
  }
  if (probe.agentAvailable === true || probe.agentPresent === true) {
    return { action: 'keep', state: 'protected', code: 'controller-active', reason: '控制方会话仍在线可用，保留占用。', evidence }
  }
  if (probe.agentAvailable === null || probe.agentPresent === null) {
    return {
      action: 'keep',
      state: 'blocked',
      code: 'agent-unknown',
      reason: '无法确定控制方 Agent 在线状态；保留占用并说明阻塞，不按超时抢占。',
      evidence,
    }
  }
  return {
    action: 'reclaim',
    state: 'recovered',
    code: 'controller-dormant',
    releaseReason: 'recovery-controller-dormant',
    reason: '原控制方已确认休眠且无开放回合、无待答、无队列、无在跑子会话与后台任务；已安全回收并保留应用数据。',
    evidence,
  }
}

/**
 * Verify held exclusive resources against live native evidence and reclaim only
 * confirmed-dead (or non-manual dormant) leases while preserving app data.
 */
export async function reconcileExclusiveResourceHolds({
  store,
  native,
  resourceId = null,
  resourceIds = null,
  requestId = null,
  spaceId = null,
  confirmManualEnded = false,
  confirmedBy = null,
  canCommit = null,
  onReclaimed = null,
  signal = null,
} = {}) {
  const normRequestId = typeof requestId === 'string' && requestId.trim() !== '' ? requestId.trim() : null
  const hasSingle = resourceId !== null && resourceId !== undefined && String(resourceId).trim() !== ''
  const hasGroup = resourceIds !== undefined && resourceIds !== null
  if (hasSingle && hasGroup) {
    throw new ExclusiveResourceError('RESOURCE_ID_INVALID', '请勿同时提供 resourceId 和 resourceIds。')
  }
  const normResourceId = hasSingle
    ? normalizeResourceId(String(resourceId))
    : null
  const normResourceIds = hasGroup ? normalizeResourceIds(resourceIds) : null
  const normSpaceId = typeof spaceId === 'string' && spaceId.trim() !== '' ? spaceId.trim() : null

  if (confirmManualEnded === true) {
    if (!normRequestId) {
      throw new ExclusiveResourceError('RESOURCE_CONFIRM_TARGET_REQUIRED', '确认人工暂留操作已结束必须指定具体的 requestId，不能留空或仅凭 resourceId 批量/模糊确认；未释放或补位任何资源。')
    }
    const target = store.getRequest(normRequestId)
    if (!target) {
      throw new ExclusiveResourceError('RESOURCE_NOT_FOUND', '未找到确认目标对应的独占资源请求（' + normRequestId + '），拒绝确认且不释放或补位任何资源。')
    }
    if (target.status !== 'held') {
      throw new ExclusiveResourceError('RESOURCE_CONFIRM_TARGET_STALE', '确认目标请求已不是持有状态（当前为 ' + target.status + '，' + normRequestId + '），拒绝将确认套用到其他或新持有人；未释放或补位任何资源。')
    }
    if (normSpaceId && target.spaceId !== normSpaceId) {
      throw new ExclusiveResourceError('RESOURCE_CONFIRM_FORBIDDEN', '确认目标请求不属于当前空间（' + normRequestId + '），拒绝跨空间确认交还；未释放或补位任何资源。')
    }
    if (normResourceIds && !sameResourceSet(target.resourceIds, normResourceIds)) {
      throw new ExclusiveResourceError('RESOURCE_CONFIRM_TARGET_MISMATCH', '确认目标 requestId（' + normRequestId + '）与指定的整组 resourceIds（' + normResourceIds.join(', ') + '）不一致，拒绝拆分或错配确认；未释放或补位任何资源。')
    }
    if (normResourceId && (target.resourceIds.length !== 1 || target.resourceIds[0] !== normResourceId)) {
      throw new ExclusiveResourceError('RESOURCE_CONFIRM_TARGET_MISMATCH', '确认目标 requestId（' + normRequestId + '）与指定的 resourceId（' + normResourceId + '）不一致，拒绝确认；未释放或补位任何资源。')
    }
    if ((target.holdState ?? 'active') !== 'manual-hold') {
      throw new ExclusiveResourceError('RESOURCE_CONFIRM_NOT_MANUAL_HOLD', '确认目标请求当前不是人工暂留状态（' + (target.holdState ?? 'active') + '，' + normRequestId + '），请使用普通 reconcile 核实；未释放或补位任何资源。')
    }
  }

  const held = store.listActive().filter(entry => {
    if (entry.status !== 'held') return false
    if (normRequestId && entry.requestId !== normRequestId) return false
    if (normResourceIds && !sameResourceSet(entry.resourceIds, normResourceIds)) return false
    if (normResourceId && !entry.resourceIds.includes(normResourceId)) return false
    if (normSpaceId && entry.spaceId !== normSpaceId) return false
    return true
  })
  if (confirmManualEnded === true && (held.length !== 1 || held[0].requestId !== normRequestId)) {
    throw new ExclusiveResourceError('RESOURCE_CONFIRM_TARGET_AMBIGUOUS', '确认目标 requestId（' + normRequestId + '）未唯一对应单个持有中的人工暂留请求（匹配 ' + held.length + ' 项），拒绝确认且不释放或补位任何资源。')
  }
  const reclaimed = []
  const kept = []
  const blocked = []

  const summaryFor = (current, state, code, reason, evidence = null) => ({
    requestId: current.requestId,
    resourceId: current.resourceId,
    resourceIds: [...current.resourceIds],
    spaceId: current.spaceId,
    issueKey: current.issueKey,
    sessionId: current.sessionId,
    holdState: current.holdState,
    state,
    code,
    reason,
    evidence,
  })

  for (const entry of held) {
    const expected = leaseSnapshot(entry)
    if (typeof canCommit === 'function' && canCommit() !== true) {
      kept.push(summaryFor(entry, 'protected', 'commit-cancelled', '恢复核实已中止（管理暂停、卸载或回收权限已失效）；保留占用。'))
      continue
    }
    const probe = await probeResourceHolder(entry, native, { signal })
    if (typeof canCommit === 'function' && canCommit() !== true) {
      kept.push(summaryFor(entry, 'protected', 'commit-cancelled', '异步取证期间管理暂停、卸载或回收权限已失效；放弃回收并保留占用。'))
      continue
    }
    const latest = store.getRequest(entry.requestId)
    if (!latest || latest.status !== 'held') {
      continue
    }
    if (!sameLeaseSnapshot(latest, expected)) {
      kept.push(summaryFor(latest, 'protected', 'state-changed', '核实期间资源持有者、资源集合或暂留状态已变化；保留当前状态，不使用旧证据回收或覆盖。'))
      continue
    }
    let decision = evaluateResourceRecovery(latest, probe, { manualOperationEnded: confirmManualEnded === true, confirmedBy })
    if (decision.action === 'reclaim') {
      decision = reverifyLiveBeforeCommit(latest, decision, native)
      if (decision.action === 'reclaim') {
        if (typeof canCommit === 'function' && canCommit() !== true) {
          kept.push(summaryFor(latest, 'protected', 'commit-cancelled', '回收落盘前管理暂停、卸载或回收权限已失效；放弃回收并保留占用。'))
          continue
        }
        const result = store.reclaim({
          requestId: latest.requestId,
          releaseReason: decision.releaseReason,
          code: decision.code,
          reason: decision.reason,
          evidence: decision.evidence,
          expected,
        })
        if (result.reclaimed) {
          onReclaimed?.(result.entry)
          reclaimed.push(result)
          continue
        }
        if (result.reason === 'stale-snapshot' || result.reason === 'manual-hold-protected') {
          const current = result.entry ?? latest
          kept.push(summaryFor(current, 'protected', result.reason === 'stale-snapshot' ? 'state-changed' : 'manual-hold', '回收落盘前状态已变化或处于人工暂留保护；已放弃回收。'))
          continue
        }
        continue
      }
    }
    const rec = store.recordRecovery({
      requestId: latest.requestId,
      state: decision.state,
      code: decision.code,
      reason: decision.reason,
      evidence: decision.evidence,
      expected,
    })
    if (rec?.reason === 'stale-snapshot') {
      const current = rec.entry ?? latest
      kept.push(summaryFor(current, 'protected', 'state-changed', '写入核实结果前资源状态已变化；保留当前状态，不使用旧证据覆盖。'))
      continue
    }
    const summary = summaryFor(latest, decision.state, decision.code, decision.reason, decision.evidence)
    if (decision.state === 'blocked') blocked.push(summary)
    else kept.push(summary)
  }

  return { checked: held.length, reclaimed, kept, blocked }
}
