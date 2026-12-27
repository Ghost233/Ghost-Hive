// Read-only projection of existing Hive message receipts (#141). This module
// never sends, retries, inserts or persists anything. Delivery receipts come
// from the channels' own ledgers; "delivered" is transport evidence only and
// is never business completion.
import path from 'node:path'
import { createRedactor } from '../diagnostics.js'
import { allSpaceRepos } from '../multi-repo.js'
import { matchesBinding, assertExecutionWorkspace } from '../workspace.js'

const STATUS_LABEL = { delivered: '已送达', undelivered: '未送达', unknown: '结果不明' }
const CHANNELS = [
  ['execution-dispatch', '任务派发'], ['board-continue', '看板继续'], ['reminder', '提醒'],
  ['consult-request', '咨询请求'], ['consult-reply', '咨询答复'], ['consult-notice', '咨询状态通知'],
  ['exchange-request', '交流请求'], ['exchange-reply', '交流回执'], ['exchange-escalation', '交流升级'],
  ['review-briefing', '审查简报'], ['review-fix', '修复请求'], ['review-manual-notice', '人工变更通知'],
  ['merge-conflict-notice', '冲突通知'],
]
const CHANNEL_LABEL = new Map(CHANNELS)
const ISSUE_KEY = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+){2}#\d+$/
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/
const isObj = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const arr = value => Array.isArray(value) ? value : []
const textOf = (value, max = 260) => { const s = String(value ?? '').trim(); return s.length > max ? s.slice(0, max) + '…' : s }
const issueOf = value => typeof value === 'string' && ISSUE_KEY.test(value) ? value : null
const timeOf = value => typeof value === 'string' && ISO_TIME.test(value) ? value : null
const mapValues = value => value instanceof Map ? [...value.values()] : isObj(value) ? Object.values(value) : []

function entries(input) {
  if (input instanceof Map) return [...input.entries()].map(([key, value]) => ({ key, value }))
  if (Array.isArray(input)) return input.map((value, index) => ({ key: String(value?.id ?? value?.exchangeId ?? value?.replyId ?? index), value }))
  if (isObj(input)) return Object.entries(input).map(([key, value]) => ({ key, value }))
  return []
}

/** Same membership rule as Exchange/Consult: a live bound workspace membership in THIS space. */
function viewerInSpace(space, sessionId, memberships, executions, registry) {
  const matching = executions.filter(record => record.spaceId === space.id && record.sessionId === sessionId)
  if (matching.length) {
    return matching.some(execution => memberships.some(workspace => {
      const expectedId = execution.sessions?.at(-1)?.workspaceId
      if (!execution.worktreePath || (expectedId && workspace.id !== expectedId)) return false
      try { assertExecutionWorkspace(registry, workspace, execution.worktreePath); return true } catch { return false }
    }))
  }
  const repos = allSpaceRepos(space)
  const ownerRepo = repos.find(repo => repo?.owner?.sessionId === sessionId)
  return memberships.some(workspace => (ownerRepo ? [ownerRepo] : repos).some(repo => matchesBinding(registry, workspace, repo)))
}

export function resolveViewerSpaces({ viewerSessionId, spaces, executions, workspaceRegistry }) {
  if (typeof viewerSessionId !== 'string' || viewerSessionId.trim() === '') return { spaces: [], workspaces: [], denied: true }
  const id = viewerSessionId.trim()
  let workspaces
  try { workspaces = workspaceRegistry?.list?.() ?? [] } catch { return { spaces: [], workspaces: [], denied: true } }
  const memberships = arr(workspaces).filter(item => Array.isArray(item?.sessionIds) && item.sessionIds.includes(id))
  if (!memberships.length) return { spaces: [], workspaces: [], denied: true }
  let allowed
  try { allowed = arr(spaces).filter(space => viewerInSpace(space, id, memberships, arr(executions), workspaceRegistry)) } catch { return { spaces: [], workspaces: [], denied: true } }
  return { spaces: allowed, denied: allowed.length === 0 }
}

function ticketRole(role, key) { return issueOf(key) ? role + ' · ' + key : role }

function roleMapFor(spaces, executions, reviews) {
  const map = new Map()
  const put = (sessionId, label) => { if (typeof sessionId === 'string' && sessionId && !map.has(sessionId)) map.set(sessionId, label) }
  for (const space of spaces) {
    if (space.managerSessionId) put(space.managerSessionId, '总管')
    for (const repo of allSpaceRepos(space)) if (repo?.owner?.sessionId) put(repo.owner.sessionId, '负责人' + (repo.owner.displayName ? ' · ' + textOf(repo.owner.displayName, 48) : ''))
  }
  for (const execution of executions) {
    const key = issueOf(execution.issueKey)
    if (execution.sessionId) put(execution.sessionId, '执行者' + (key ? ' · ' + key : ''))
  }
  for (const review of reviews) if (review?.reviewer?.sessionId) put(review.reviewer.sessionId, '审查者' + (issueOf(review.issueKey) ? ' · ' + review.issueKey : ''))
  return map
}

function outcome(status) {
  return STATUS_LABEL[status] ? status : 'unknown'
}
function grant(result, { id, channel, space, issueKey = null, kind = '请求', source, recipient, status, reason, at, ref = null }) {
  const normalized = outcome(status)
  const finalReason = textOf(reason, 320) || (normalized === 'delivered' ? '已获得投递回执；仅表示已送达，不代表业务完成。' : normalized === 'undelivered' ? '通道明确拒绝或未投递；不代表业务已完成。' : '没有足够回执证明已送达或未送达，保留待核实。')
  result.push({
    id: null, rawId: textOf(id, 160), channel, channelLabel: CHANNEL_LABEL.get(channel) ?? channel,
    spaceId: space.id, spaceName: textOf(space.name, 80), issueKey: issueOf(issueKey), kind,
    source: textOf(source, 120) || 'Hive', recipient: textOf(recipient, 120) || '未知目标',
    status: normalized, statusLabel: STATUS_LABEL[normalized], reason: finalReason,
    at: timeOf(at), deliveryOnly: true, businessOutcome: 'not-evaluated',
    completionNote: '投递回执只说明消息到达通道/会话，不代表任务、审查、交流或业务完成。', ref: ref ? textOf(ref, 160) : null,
  })
}

/**
 * Pure projection over already-read ledgers. Every row is scoped by spaceId to
 * spaces the viewer currently belongs to. Unknown shapes degrade to "结果不明",
 * never to delivered.
 */
export function collectMessageFlow(input = {}) {
  const now = timeOf(input.now) ?? new Date().toISOString()
  const spacesInput = arr(input.spaces)
  const executionAll = arr(input.executions)
  const scope = resolveViewerSpaces({ viewerSessionId: input.viewerSessionId, spaces: spacesInput, executions: executionAll, workspaceRegistry: input.workspaceRegistry })
  const spaces = scope.spaces
  const allowedIds = new Set(spaces.map(space => space.id))
  const executions = executionAll.filter(item => allowedIds.has(item.spaceId))
  const reviews = arr(input.reviews).filter(item => allowedIds.has(item.spaceId))
  const conflicts = arr(input.conflicts).filter(item => allowedIds.has(item.spaceId))
  const rawErrors = []
  const readRaw = (source, fn) => { try { return fn() } catch (error) { rawErrors.push({ source, message: error?.message ?? error }); return null } }
  const consultStatus = new Map()
  const exchangeStatus = new Map()
  for (const space of spaces) {
    consultStatus.set(space.id, readRaw('consult', () => input.consult?.getStatus?.(space.id) ?? null))
    exchangeStatus.set(space.id, readRaw('exchange', () => input.exchange?.getStatus?.(space.id) ?? null))
  }
  const sessionIds = new Set()
  const paths = new Set()
  const addId = value => { if (typeof value === 'string' && value) sessionIds.add(value) }
  for (const space of spaces) {
    for (const repo of allSpaceRepos(space)) { if (repo?.owner?.sessionId) sessionIds.add(repo.owner.sessionId); if (repo?.workspacePath) paths.add(repo.workspacePath) }
    if (space.managerSessionId) sessionIds.add(space.managerSessionId)
  }
  for (const ex of executions) { addId(ex.sessionId); if (ex.worktreePath) paths.add(ex.worktreePath); for (const session of arr(ex.sessions)) addId(session?.sessionId); for (const delivery of arr(ex.deliveries)) addId(delivery?.sessionId) }
  for (const review of reviews) {
    addId(review.executorSessionId); addId(review.reviewer?.sessionId); if (review.worktreePath) paths.add(review.worktreePath)
    for (const briefing of arr(review.briefings)) addId(briefing?.sessionId)
    for (const round of arr(review.rounds)) for (const attempt of arr(round?.fixAttempts)) addId(attempt?.sessionId)
  }
  for (const row of mapValues(input.reminders)) if (isObj(row) && allowedIds.has(row.spaceId)) addId(row.sessionId)
  for (const status of consultStatus.values()) {
    for (const item of [...arr(status?.consults), ...arr(status?.replies)]) for (const key of ['fromSessionId', 'toSessionId', 'ownerSessionId', 'sessionId']) addId(item?.[key])
  }
  for (const notice of mapValues(input.consultNotices)) addId(notice?.sessionId)
  for (const status of exchangeStatus.values()) {
    for (const item of [...arr(status?.exchanges), ...arr(status?.escalations), ...arr(status?.replies)]) {
      for (const key of ['originSessionId', 'targetSessionId', 'toSessionId', 'fromSessionId', 'ownerSessionId', 'sessionId']) addId(item?.[key])
      if (isObj(item?.escalation)) for (const key of ['targetSessionId', 'toSessionId', 'originSessionId']) addId(item.escalation[key])
    }
  }
  for (const record of conflicts) for (const delivery of arr(record.deliveries)) addId(delivery?.sessionId)
  for (const workspace of arr(input.workspaces)) { if (workspace?.path) paths.add(workspace.path); for (const id of arr(workspace?.sessionIds)) addId(id) }
  const redact = createRedactor({ paths: [...paths], sessionIds: [...sessionIds] })
  const red = (value, max = 300) => redact(textOf(value, max)).replace(/\b(token|access_token|api_key|apikey|password|secret|authorization)\s*[:=]\s*([^\s,;]+)/gi, '$1=<凭据>')
  const roles = roleMapFor(spaces, executions, reviews)
  const label = (sessionId, fallback = '空间成员') => roles.get(sessionId) ?? fallback
  const redLabel = (value, fallback) => red(value || fallback, 120)
  const sourceErrors = rawErrors.map(error => ({ source: error.source, message: red(error.message, 200) }))
  const rows = []
  const spaceById = new Map(spaces.map(space => [space.id, space]))

  // 1) Execution dispatch and explicit board "continue" receipts.
  for (const ex of executions) {
    const space = spaceById.get(ex.spaceId)
    for (const [index, delivery] of arr(ex.deliveries).entries()) {
      if (!isObj(delivery)) continue
      const s = delivery.status
      let status = 'unknown'
      let reason = delivery.error
      if (s === 'accepted' || s === 'observed') status = 'delivered'
      else if (s === 'rejected') status = 'undelivered'
      if (status === 'delivered') reason = s === 'observed' ? '已在原生会话观察到对应派发请求；不代表任务或业务完成。' : '原生 prompt 已接受；仅入箱，不代表任务或业务完成。'
      else if (!reason) reason = s === 'requested' ? '已登记派发请求，尚未收到原生投递回执；结果待核实。' : '原生投递归属未确认或状态未知，保留待核实。'
      grant(rows, { id: delivery.id ?? ex.dispatchId ?? ex.id + ':' + index, channel: 'execution-dispatch', space, issueKey: ex.issueKey, kind: '派发', source: 'Hive 调度', recipient: ticketRole('执行者', ex.issueKey), status, reason: red(reason), at: delivery.acceptedAt ?? delivery.requestedAt ?? ex.updatedAt, ref: delivery.id ?? null })
    }
    if (isObj(ex.boardContinue)) {
      const c = ex.boardContinue, s = c.status
      let status = 'unknown', reason
      if (s === 'delivered' || s === 'settled') status = 'delivered'
      else if (s === 'rejected' || s === 'superseded-by-stop') status = 'undelivered'
      if (status === 'delivered') reason = s === 'settled' ? '已观察到继续请求落地并结束该轮；不代表任务或业务完成。' : '已观察到继续请求入箱；不代表任务或业务完成。'
      else if (s === 'rejected') reason = '原生明确拒绝继续请求，未送达。'
      else if (s === 'superseded-by-stop') reason = '门闩被新的停止操作取代，本次继续请求未送达。'
      else if (s === 'requested') reason = '继续请求已登记但未留存明确入箱状态（可能在发送前中断），保留待核实且不自动重发。'
      else reason = '继续请求结果不明或无法核对，保留待核实且不会自动重发。'
      grant(rows, { id: c.requestId ?? ex.id + ':continue', channel: 'board-continue', space, issueKey: ex.issueKey, kind: '继续', source: '总管 / 看板继续', recipient: ticketRole('执行者', ex.issueKey), status, reason, at: c.updatedAt ?? c.at, ref: c.requestId ?? null })
    }
  }

  // 2) Reminders (native non-waking notices).
  for (const row of mapValues(input.reminders)) {
    if (!isObj(row) || !allowedIds.has(row.spaceId)) continue
    const space = spaceById.get(row.spaceId), s = row.status
    let status = 'unknown', reason = row.error
    if (s === 'delivered') { status = 'delivered'; reason = '经原生非唤醒通知通道注入；仅入箱，不代表已处理或业务完成。' }
    else if (s === 'unavailable' || s === 'unsupported' || s === 'cancelled-disabled') status = 'undelivered'
    else if (s === 'pending' || s === 'sending') reason ||= '通知尚未获得确认回执，结果待核实。'
    else if (s === 'unverified') reason ||= '原生日志无法证明落地，保持结果不明，不自动重发。'
    else if (!reason) reason = '提醒状态无法映射到明确回执，保持结果不明。'
    grant(rows, { id: row.id, channel: 'reminder', space, issueKey: row.issueKey, kind: '提醒', source: 'Hive 提醒', recipient: label(row.sessionId, '总管'), status, reason: red(reason), at: row.deliveredAt ?? row.updatedAt ?? row.firstAlertAt, ref: row.eventId ?? null })
  }

  // 3) Consultations: requests, owner replies and persistent status notices.
  for (const status of consultStatus.values()) {
    if (!status) continue
    const consults = arr(status.consults), replies = arr(status.replies)
    for (const c of consults) {
      const space = spaceById.get(c.spaceId); if (!space) continue
      let status = 'unknown', reason = c.deliveryError
      if (c.delivered === true) { status = 'delivered'; reason = c.deliveryNote ? red(c.deliveryNote) : '原生 prompt 已接受；仅表示咨询已送达，不代表已答复或业务完成。' }
      else if (c.status === 'delivery-rejected') { status = 'undelivered'; reason ||= '原生明确拒绝咨询投递。' }
      else if (c.status === 'delivery-unknown') reason ||= '投递异常且未在原生入箱记录中确认，结果不明。'
      else if (c.status === 'queued') reason ||= '咨询请求排队中，尚无原生投递回执。'
      else if (!reason) reason = '咨询投递状态未能确认，结果不明。'
      grant(rows, { id: c.consultId ?? c.ownerRequestId, channel: 'consult-request', space, issueKey: c.ticket, kind: '咨询', source: redLabel(c.fromLabel, label(c.fromSessionId)), recipient: label(c.ownerSessionId, '负责人'), status, reason, at: c.createdAt ?? c.updatedAt, ref: c.ownerRequestId ?? c.consultId ?? null })
    }
    for (const r of replies) {
      const space = spaceById.get(r.spaceId); if (!space) continue
      let status = 'unknown', reason = r.routeError
      if (r.routed === true) { status = 'delivered'; reason = r.routeNote ? red(r.routeNote) : '答复已回投至原发起会话；仅表示送达，不代表咨询结论构成业务完成。' }
      else if (r.status === 'route-rejected' || r.status === 'route-forbidden') { status = 'undelivered'; reason ||= '原生明确拒绝回投或原发起会话已失权。' }
      else if (r.status === 'route-failed') reason ||= '回投异常且未在原生入箱记录中确认，结果不明。'
      else if (r.status === 'pending-route') reason ||= '已从负责人答复观察到回执，尚未回投原发起会话。'
      else if (!reason) reason = '答复回投状态未能确认，结果不明。'
      grant(rows, { id: r.replyId ?? r.replyRequestId, channel: 'consult-reply', space, issueKey: r.ticket, kind: '答复', source: label(r.fromSessionId, '负责人'), recipient: label(r.toSessionId, '原发起者'), status, reason, at: r.routedAt ?? r.observedAt, ref: r.replyRequestId ?? r.replyId ?? null })
    }
  }
  for (const notice of mapValues(input.consultNotices)) {
    if (!isObj(notice)) continue
    const space = spaces.find(item => allSpaceRepos(item).some(repo => repo?.owner?.sessionId === notice.sessionId) || item.managerSessionId === notice.sessionId)
    if (!space) continue
    grant(rows, { id: notice.noticeId, channel: 'consult-notice', space, issueKey: null, kind: '状态通知', source: 'Hive 咨询', recipient: label(notice.sessionId), status: 'delivered', reason: '非唤醒状态通知已写入持久通知台账并注入；仅表示送达，不代表业务完成。', at: notice.createdAt, ref: notice.noticeId ?? null })
  }

  // 4) Exchanges: requests, replies, and escalations to the coordination manager.
  for (const space of spaces) {
    const status = exchangeStatus.get(space.id)
    if (!status) continue
    const exchanges = arr(status.exchanges), replies = arr(status.replies)
    const escalationById = new Map(arr(status.escalations).map(item => [item.escalationId, item]))
    for (const ex of exchanges) {
      let state = 'unknown', reason = ex.deliveryError
      if (ex.delivered === true) { state = 'delivered'; reason = ex.deliveryNote ? red(ex.deliveryNote) : '原生 prompt 已接受；仅表示交流请求已送达，不代表达成一致或业务完成。' }
      else if (ex.status === 'delivery-rejected') { state = 'undelivered'; reason ||= '原生明确拒绝交流请求投递。' }
      else if (ex.status === 'delivery-unknown') reason ||= '交流请求投递异常且未在原生入箱记录中确认，结果不明。'
      else if (ex.status === 'queued') reason ||= '交流请求排队中，尚无原生投递回执。'
      else if (ex.status === 'escalated') { state = 'undelivered'; reason ||= '请求超出接收方权限或需要决策，未直接送达接收方，已按原权限升级转交。' }
      else if (!reason) reason = '交流请求投递状态未能确认，结果不明。'
      grant(rows, { id: ex.exchangeId, channel: 'exchange-request', space, issueKey: ex.ticket, kind: '交流', source: redLabel(ex.originLabel, label(ex.originSessionId)), recipient: label(ex.targetSessionId, ex.targetKind === 'owner' ? '负责人' : '执行者'), status: state, reason, at: ex.updatedAt ?? ex.createdAt, ref: ex.requestId ?? ex.exchangeId ?? null })
      if (isObj(ex.escalation)) {
        const esc = ex.escalation, id = esc.escalationId ?? ex.exchangeId + ':escalation'
        const merged = escalationById.get(id) ?? {}
        const s = merged.status ?? esc.status, delivered = merged.delivered ?? esc.delivered
        let es = 'unknown', er = merged.deliveryError ?? esc.deliveryError ?? esc.error
        if (delivered === true) { es = 'delivered'; er = (merged.deliveryNote ?? esc.deliveryNote) ? red(merged.deliveryNote ?? esc.deliveryNote) : '升级消息已投递至空间总管；仅表示送达，不代表问题已裁决或业务完成。' }
        else if (s === 'recording-only' || s === 'not-delivered' || s === 'target-unavailable' || merged.targetSessionId === null) { es = 'undelivered'; er ||= '没有仍在本空间的原生总管会话可接收，升级仅记录未投递。' }
        else if (s === 'delivery-rejected') { es = 'undelivered'; er ||= '原生明确拒绝升级通知。' }
        else if (s === 'delivery-unknown') er ||= '升级投递异常，结果不明。'
        else if (s === 'queued') er ||= '升级通知排队中，尚无原生投递回执。'
        else if (!er) er = '升级投递状态未能确认，结果不明。'
        grant(rows, { id, channel: 'exchange-escalation', space, issueKey: ex.ticket, kind: '升级', source: 'Hive 交流', recipient: merged.targetSessionId ? label(merged.targetSessionId, '总管') : '空间总管', status: es, reason: red(er), at: merged.updatedAt ?? merged.createdAt ?? esc.updatedAt, ref: ex.exchangeId ?? null })
      }
    }
    for (const r of replies) {
      let state = 'unknown', reason = r.routeError
      if (r.routed === true) { state = 'delivered'; reason = r.routeNote ? red(r.routeNote) : '交流回执已回投原发起会话；仅表示送达，不代表业务完成。' }
      else if (r.status === 'route-rejected' || r.status === 'route-forbidden' || r.status === 'delivery-rejected') { state = 'undelivered'; reason ||= r.status === 'route-forbidden' ? '原请求未确认或任一端已不在授权工作区，拒绝回投。' : '原生明确拒绝交流回执。' }
      else if (r.status === 'route-failed' || r.status === 'delivery-unknown') reason ||= '回投异常且未在原生入箱记录中确认，结果不明。'
      else if (r.status === 'pending-route') reason ||= '已观察到答复，尚未回投原发起会话。'
      else if (!reason) reason = '交流回执状态未能确认，结果不明。'
      grant(rows, { id: r.replyId ?? r.replyRequestId, channel: 'exchange-reply', space, issueKey: r.ticket, kind: '回执', source: label(r.fromSessionId, '接收方'), recipient: label(r.toSessionId, '原发起者'), status: state, reason, at: r.routedAt ?? r.updatedAt ?? r.observedAt, ref: r.replyRequestId ?? r.replyId ?? null })
    }
  }

  // 5) Reviews: briefings, fix requests, and manual-change pause notifications.
  for (const review of reviews) {
    const space = spaceById.get(review.spaceId)
    const reviewer = ticketRole('审查者', review.issueKey)
    const executor = ticketRole('执行者', review.issueKey)
    for (const b of arr(review.briefings)) {
      let status = 'unknown', reason = b.detail
      if (b.outcome === 'accepted' || b.outcome === 'observed') { status = 'delivered'; reason = b.outcome === 'observed' ? '已在原生审查会话观察到简报；不代表审查通过或业务完成。' : '原生投递已接受审查简报；仅入箱，不代表审查通过或业务完成。' }
      else if (b.outcome === 'rejected') { status = 'undelivered'; reason ||= '原生明确拒绝审查简报投递。' }
      else if (b.outcome === 'error') reason ||= '审查简报投递异常，未获得确认回执。'
      else if (!reason) reason = '审查简报已登记投递，宿主结果尚未确认。'
      grant(rows, { id: b.deliveryId ?? review.id + ':brief:' + b.round, channel: 'review-briefing', space, issueKey: review.issueKey, kind: '审查简报', source: 'Hive 审查 / 总管', recipient: reviewer, status, reason: red(reason), at: b.at, ref: b.deliveryId ?? null })
    }
    for (const round of arr(review.rounds)) {
      for (const a of arr(round.fixAttempts)) {
        let status = 'unknown', reason = a.detail
        if (a.outcome === 'accepted' || a.outcome === 'observed') { status = 'delivered'; reason = a.outcome === 'observed' ? '已在原执行会话观察到修复请求；不代表修复已完成或通过复审。' : '原生投递已接受修复请求；仅入箱，不代表修复完成或复审通过。' }
        else if (a.outcome === 'rejected') { status = 'undelivered'; reason ||= '原生明确拒绝修复请求或目标并非原执行会话。' }
        else if (a.outcome === 'error') reason ||= '修复投递异常，未获得确认回执。'
        else if (!reason) reason = '修复请求投递结果未确认，保留待核实。'
        grant(rows, { id: a.deliveryId ?? review.id + ':fix:' + round.round, channel: 'review-fix', space, issueKey: review.issueKey, kind: '修复请求', source: reviewer, recipient: executor, status, reason: red(reason), at: a.at, ref: a.deliveryId ?? null })
      }
    }
    for (const change of arr(review.manualChanges)) {
      const n = isObj(change?.notification) ? change.notification : null
      if (!n) continue
      let status = 'unknown', reason = n.detail
      if (n.state === 'delivered') { status = 'delivered'; reason = detailOr(n.detail, '通知入口已确认送达；不代表人工变更已处理或审查恢复。') }
      else if (n.state === 'failed') { status = 'undelivered'; reason ||= '通知入口未确认送达或调用失败。' }
      else if (n.state === 'pending') reason ||= '没有可用送达入口，通知保持待送达（未确认送达）。'
      else reason = '人工变更通知状态未知，保留待核实。'
      grant(rows, { id: review.id + ':manual:' + change.id, channel: 'review-manual-notice', space, issueKey: review.issueKey, kind: '人工变更通知', source: 'Hive 审查监控', recipient: '空间总管', status, reason: red(reason), at: n.at ?? change.at, ref: change.id ?? null })
    }
  }
  function detailOr(value, fallback) { const s = typeof value === 'string' ? value.trim() : ''; return s ? red(s) : fallback }

  // 6) Merge conflict route notices (staged/attempted/sent receipts).
  for (const record of conflicts) {
    const space = spaceById.get(record.spaceId); if (!space) continue
    for (const delivery of arr(record.deliveries)) {
      if (!isObj(delivery)) continue
      const receipt = isObj(delivery.receipt) ? delivery.receipt : null
      const accepted = receipt?.accepted === true
      let status = 'unknown', reason
      if (delivery.status === 'sent' && accepted) { status = 'delivered'; reason = receipt.confirmedByProbe ? '原生不可读或回执丢失后经只读探测确认请求已入箱；不代表冲突已解决或业务完成。' : '原生接收回执已接受；仅入箱，不代表冲突已解决或业务完成。' }
      else if (delivery.status === 'pending' && !(delivery.attempts > 0)) { status = 'undelivered'; reason = '已路由但尚未尝试投递，没有送进原生目标。' }
      else if (delivery.status === 'pending') reason = '已发起原生投递但未获得回执或探测确认，结果不明，不自动重发。'
      else if (delivery.status === 'sent') { status = 'unknown'; reason = '通道标记已发送，但缺少可信的原生接收回执。' }
      else reason = '冲突通知状态无法映射到明确回执，结果不明。'
      grant(rows, { id: delivery.key ?? record.id + ':' + delivery.sessionId, channel: 'merge-conflict-notice', space, issueKey: delivery.request?.issueKey ?? record.issueKey, kind: '冲突通知', source: 'Hive 合入冲突路由', recipient: label(delivery.sessionId, '冲突路由目标'), status, reason, at: delivery.sentAt ?? delivery.lastAttemptAt ?? record.updatedAt, ref: delivery.key ?? null })
    }
  }

  // Redact IDs and sort deterministically (newest first, unknown times last).
  rows.sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')) || a.channel.localeCompare(b.channel) || a.rawId.localeCompare(b.rawId))
  const messages = rows.map((row, index) => {
    const { rawId, ...clean } = row
    return { ...clean, id: 'message-' + String(index + 1).padStart(4, '0'), source: red(clean.source, 120), recipient: red(clean.recipient, 120), reason: red(clean.reason, 320), spaceName: red(clean.spaceName, 80), ref: clean.ref ? red(clean.ref, 160) : null }
  })
  const summary = { total: messages.length, delivered: 0, undelivered: 0, unknown: 0, spaces: spaces.length }
  for (const message of messages) summary[message.status] += 1
  const channels = CHANNELS.map(([id, label]) => {
    const subset = messages.filter(item => item.channel === id)
    const counts = { delivered: 0, undelivered: 0, unknown: 0 }
    for (const item of subset) counts[item.status] += 1
    return { id, label, total: subset.length, ...counts }
  }).filter(item => item.total > 0)
  return {
    version: 1, generatedAt: now, viewerResolved: !scope.denied && spaces.length > 0,
    scope: { spaces: spaces.map(space => ({ name: red(space.name, 80), id: space.id })) },
    summary, channels, messages, sourceErrors,
    notice: scope.denied || spaces.length === 0
      ? '当前会话不在任何已绑定的 Hive 空间中，或空间权限已失效；未返回其他空间的消息记录。'
      : '仅投影当前会话所属空间的既有持久化回执。已送达只表示通道/会话送达，不代表任务、审查、交流或业务完成。',
    labels: { delivered: '已送达（仅投递）', undelivered: '未送达', unknown: '结果不明' },
  }
}
