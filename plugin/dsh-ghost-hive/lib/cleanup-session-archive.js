// #126 native session archival after delivery cleanup. Only execution, review and
// adjudication sessions whose associated work is all finished and which have been
// idle long enough may be natively archived, and only after independent CLEANUP
// authorization. Native archiveSession keeps the session log and workspace slot;
// nothing here deletes session history or stops running activity.
import { createHash } from 'node:crypto'
import { hasActiveResourceWait, hasUnknownResourceWakeReceipt, RESOURCE_WAIT_KIND } from './exclusive-resources.js'

export const DEFAULT_SESSION_IDLE_MS = 24 * 60 * 60 * 1000
const PENDING_DELIVERY = new Set(['requested', 'accepted', 'unknown'])

const nonEmpty = value => typeof value === 'string' && value.trim() !== ''

function eventTimeMs(event) {
  const raw = event?.time ?? event?.timestamp ?? event?.data?.time
  if (Number.isFinite(raw)) return Number(raw)
  if (typeof raw === 'string' && raw.trim() !== '') { const parsed = Date.parse(raw); return Number.isFinite(parsed) ? parsed : null }
  return null
}

export function inspectSessionEvents(events, nowMs) {
  if (!Array.isArray(events)) return { ok: false, reason: 'SESSION_EVENTS_UNREADABLE' }
  let depth = 0
  let lastTime = null
  for (const event of events) {
    if (event?.type === 'turn/start') depth += 1
    else if (event?.type === 'turn/end') depth = Math.max(0, depth - 1)
    const at = eventTimeMs(event)
    if (at !== null) lastTime = lastTime === null ? at : Math.max(lastTime, at)
  }
  if (lastTime === null || !Number.isFinite(lastTime)) return { ok: false, reason: 'SESSION_ACTIVITY_UNKNOWN' }
  return { ok: true, openTurn: depth > 0, lastTime }
}

const INACTIVE_PARTICIPATION_ARCHIVE = new Set(['released', 'exited', 'left', 'closed', 'completed', 'settled', 'failed', 'cancelled'])

function collectSessionAssociations({ executionStore, reviewStore, adjudicationStore, participationStore = null, exclusiveResourceStore = null }) {
  const sessions = new Map()
  const ensure = (sessionId, spaceId, issueKey) => {
    if (!nonEmpty(sessionId)) return null
    let entry = sessions.get(sessionId)
    if (!entry) { entry = { sessionId, roles: new Set(), spaces: new Set(), issues: new Set(), execs: [], reviews: [], adjudications: [], participations: [], resources: [] }; sessions.set(sessionId, entry) }
    if (nonEmpty(spaceId)) entry.spaces.add(spaceId)
    if (nonEmpty(issueKey)) entry.issues.add(issueKey)
    return entry
  }
  for (const record of executionStore?.list?.() ?? []) {
    if (!record || typeof record !== 'object') continue
    const ids = new Set([record.sessionId, record.originalSessionId, ...(record.sessions ?? []).map(item => item?.sessionId)].filter(nonEmpty))
    const issueKey = record.issueKey ?? (record.repoKey && Number.isSafeInteger(record.number) ? `${record.repoKey}#${record.number}` : null)
    for (const id of ids) {
      const entry = ensure(id, record.spaceId, issueKey)
      if (!entry) continue
      entry.roles.add('execution')
      entry.execs.push(record)
    }
  }
  for (const review of reviewStore?.list?.() ?? []) {
    if (!review || typeof review !== 'object') continue
    const reviewerIds = new Set([review.reviewer?.sessionId, ...(review.rounds ?? []).map(item => item?.reviewerSessionId)].filter(nonEmpty))
    for (const id of reviewerIds) {
      const entry = ensure(id, review.spaceId, review.issueKey)
      if (!entry) continue
      entry.roles.add('reviewer')
      entry.reviews.push(review)
    }
    if (nonEmpty(review.executorSessionId)) {
      const executorEntry = ensure(review.executorSessionId, review.spaceId, review.issueKey)
      if (executorEntry) executorEntry.reviews.push(review)
    }
  }
  for (const adj of adjudicationStore?.list?.() ?? []) {
    if (!adj || typeof adj !== 'object') continue
    if (nonEmpty(adj.adjudicator?.sessionId)) {
      const entry = ensure(adj.adjudicator.sessionId, adj.spaceId, adj.issueKey)
      if (entry) { entry.roles.add('adjudicator'); entry.adjudications.push(adj) }
    }
    for (const party of [adj.executorSessionId, adj.reviewerSessionId]) {
      if (!nonEmpty(party)) continue
      const entry = ensure(party, adj.spaceId, adj.issueKey)
      if (entry) entry.adjudications.push(adj)
    }
  }
  for (const issue of participationStore?.listIssues?.() ?? []) {
    if (!issue || !Array.isArray(issue.assignments)) continue
    for (const assignment of issue.assignments) {
      if (!assignment || !nonEmpty(assignment.sessionId)) continue
      const entry = sessions.get(assignment.sessionId)
      if (entry) entry.participations.push(assignment)
    }
  }
  for (const res of exclusiveResourceStore?.listActive?.() ?? []) {
    if (!res || !nonEmpty(res.sessionId)) continue
    const entry = sessions.get(res.sessionId)
    if (entry) entry.resources.push(res)
  }
  return sessions
}

function workReasons(entry) {
  const reasons = []
  for (const record of entry.execs) {
    if (record.status !== 'settled') reasons.push({ code: 'SESSION_EXECUTION_NOT_SETTLED', detail: `执行登记 ${record.id ?? ''} 状态为 ${record.status}，未全部结束。` })
    if ((record.seats ?? []).some(seat => seat?.status === 'held')) reasons.push({ code: 'SESSION_SEAT_HELD', detail: '会话仍关联持有中的执行名额。' })
    if ((record.deliveries ?? []).some(item => PENDING_DELIVERY.has(item?.status))) reasons.push({ code: 'SESSION_DELIVERY_PENDING', detail: '会话仍有关联的未确认投递。' })
    if (record.safeWait?.kind === RESOURCE_WAIT_KIND && (record.safeWait.active === true || (record.safeWait.resolvedAt && !record.safeWait.consumedAt))) {
      reasons.push({ code: 'SESSION_RESOURCE_WAITING', detail: '会话仍关联未消费的独占资源等待。' })
    }
  }
  for (const review of entry.reviews) {
    if (review.status !== 'passed') reasons.push({ code: 'SESSION_REVIEW_NOT_PASSED', detail: `关联审查 ${review.id ?? ''} 状态为 ${review.status}，相关工作未结束。` })
  }
  for (const adj of entry.adjudications) {
    if (adj.status !== 'concluded') reasons.push({ code: 'SESSION_ADJUDICATION_NOT_CONCLUDED', detail: `关联仲裁 ${adj.id ?? ''} 状态为 ${adj.status}，相关工作未结束。` })
  }
  for (const assignment of entry.participations ?? []) {
    if (hasUnknownResourceWakeReceipt(assignment)) {
      reasons.push({ code: 'SESSION_RESOURCE_RECEIPT_UNKNOWN', detail: '参与者仍有未确认的独占资源唤醒回执。' })
    }
    if (hasActiveResourceWait(assignment)) {
      reasons.push({ code: 'SESSION_RESOURCE_WAITING', detail: '参与者仍有未消费的独占资源等待。' })
    }
    if (nonEmpty(assignment.status) && !INACTIVE_PARTICIPATION_ARCHIVE.has(assignment.status)) {
      reasons.push({ code: 'SESSION_PARTICIPANT_ACTIVE', detail: `参与者状态为 ${assignment.status}，相关工作未结束。` })
    }
  }
  for (const res of entry.resources ?? []) {
    if (res.status === 'held') reasons.push({ code: 'SESSION_RESOURCE_HELD', detail: '会话仍持有独占资源。' })
    else if (res.status === 'waiting') reasons.push({ code: 'SESSION_RESOURCE_WAITING', detail: '会话仍有独占资源排队请求。' })
  }
  return reasons
}

function scopeMatches(entry, { spaceId, scopeIssueKeys }) {
  if (nonEmpty(spaceId) && !entry.spaces.has(spaceId)) return false
  if (Array.isArray(scopeIssueKeys) && scopeIssueKeys.length > 0) {
    const wanted = new Set(scopeIssueKeys)
    return [...entry.issues].some(key => wanted.has(key))
  }
  if (nonEmpty(spaceId)) return entry.spaces.has(spaceId)
  return true
}

async function evaluateCandidateLive(entry, options) {
  const { workspaceRegistry, keepSessionIds = new Set(), getAgent, readEvents, nowMs, idleMs } = options
  const reasons = workReasons(entry)
  if (keepSessionIds.has(entry.sessionId)) reasons.push({ code: 'SESSION_USER_PROTECTED', detail: '属于受保护角色或用户指定保留的会话。' })
  if ((workspaceRegistry?.pinnedSessionIds ?? []).includes(entry.sessionId)) reasons.push({ code: 'SESSION_PINNED_BY_USER', detail: '用户已在原生界面固定该会话。' })
  if ((workspaceRegistry?.archivedSessionIds ?? []).includes(entry.sessionId)) reasons.push({ code: 'SESSION_ALREADY_ARCHIVED', detail: '会话已经归档。' })
  if (typeof getAgent === 'function') {
    const agent = getAgent(entry.sessionId)
    if (agent && typeof agent.status === 'string' && agent.status !== 'idle') reasons.push({ code: 'SESSION_AGENT_RUNNING', detail: `原生会话代理状态为 ${agent.status}。` })
  }
  if (typeof readEvents !== 'function') reasons.push({ code: 'SESSION_EVENTS_UNREADABLE', detail: '无法读取会话事件以核对空闲与回合状态。' })
  else {
    let events = null
    try { events = await readEvents(entry.sessionId) } catch { events = null }
    const inspected = inspectSessionEvents(events, nowMs)
    if (!inspected.ok) reasons.push({ code: inspected.reason, detail: '会话活动时间不可核实，保留不归档。' })
    else {
      if (inspected.openTurn) reasons.push({ code: 'SESSION_TURN_OPEN', detail: '会话仍有未结束的原生回合。' })
      if (nowMs - inspected.lastTime < idleMs) reasons.push({ code: 'SESSION_NOT_IDLE', detail: `最近活动距今不足 ${Math.round(idleMs / 3600000 * 10) / 10} 小时。` })
    }
  }
  const unique = new Map(reasons.map(reason => [reason.code, reason]))
  return [...unique.values()]
}

export function sessionArchiveDigest(plan) {
  return createHash('sha256').update(JSON.stringify((plan.candidates ?? []).map(item => ({ sessionId: item.sessionId, roles: [...item.roles].sort() })).sort((a, b) => a.sessionId.localeCompare(b.sessionId)))).digest('hex')
}

export async function planSessionArchives(options = {}) {
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now()
  const nowMs = nowFn()
  const idleMs = Number.isFinite(options.idleMs) && options.idleMs >= 0 ? options.idleMs : DEFAULT_SESSION_IDLE_MS
  const keepSessionIds = new Set(options.keepSessionIds ?? [])
  const scopeIssueKeys = Array.isArray(options.scopeIssueKeys) ? options.scopeIssueKeys : null
  const associations = collectSessionAssociations(options)
  const candidates = []
  const excluded = []
  for (const entry of associations.values()) {
    if (entry.roles.size === 0) continue
    if (!scopeMatches(entry, { spaceId: options.spaceId ?? null, scopeIssueKeys })) continue
    const reasons = await evaluateCandidateLive(entry, { ...options, keepSessionIds, nowMs, idleMs })
    const item = { sessionId: entry.sessionId, roles: [...entry.roles].sort() }
    if (reasons.length === 0) candidates.push(item)
    else excluded.push({ ...item, reasons })
  }
  candidates.sort((a, b) => a.sessionId.localeCompare(b.sessionId))
  excluded.sort((a, b) => a.sessionId.localeCompare(b.sessionId))
  const plan = { readOnly: true, spaceId: options.spaceId ?? null, idleMs, generatedAt: new Date(nowMs).toISOString(), candidates, excluded, summary: { archivable: candidates.length, excluded: excluded.length } }
  plan.digest = sessionArchiveDigest(plan)
  return plan
}

function recheckScope(entry, options) {
  return scopeMatches(entry, { spaceId: options.spaceId ?? null, scopeIssueKeys: options.scopeIssueKeys ?? null })
}

/**
 * Synchronous final gate run after the last await and immediately before the
 * native archive call. Re-reads authority, user pin/protection, live agent
 * status and fresh store associations (a session may have been reused by
 * another in-flight execution, review or adjudication while events loaded).
 */
function finalSyncReasons(sessionId, options = {}) {
  const reasons = []
  if (typeof options.canArchive === 'function' && !options.canArchive()) reasons.push({ code: 'CLEANUP_AUTHORIZATION_REVOKED', detail: '清理授权或空间可用状态已撤回，停止归档剩余会话。' })
  const keepSessionIds = new Set(options.keepSessionIds ?? [])
  if (keepSessionIds.has(sessionId)) reasons.push({ code: 'SESSION_USER_PROTECTED', detail: '属于受保护角色或用户指定保留的会话。' })
  if ((options.workspaceRegistry?.pinnedSessionIds ?? []).includes(sessionId)) reasons.push({ code: 'SESSION_PINNED_BY_USER', detail: '用户已在原生界面固定该会话。' })
  if (typeof options.getAgent === 'function') {
    const agent = options.getAgent(sessionId)
    if (agent && typeof agent.status === 'string' && agent.status !== 'idle') reasons.push({ code: 'SESSION_AGENT_RUNNING', detail: `原生会话代理状态为 ${agent.status}。` })
  }
  const entry = collectSessionAssociations(options).get(sessionId)
  if (!entry || entry.roles.size === 0) reasons.push({ code: 'SESSION_NOT_OWNED_WORK_ROLE', detail: '会话不再属于已登记的执行/审查/仲裁角色，拒绝归档。' })
  else {
    if (!recheckScope(entry, options)) reasons.push({ code: 'SESSION_SCOPE_CHANGED', detail: '会话已不属于本次清理范围。' })
    reasons.push(...workReasons(entry))
  }
  const unique = new Map(reasons.map(reason => [reason.code, reason]))
  return [...unique.values()]
}

/**
 * Native archive after independent CLEANUP approval. Re-verifies every candidate
 * right before writing; never passes stopActivity, never deletes sessions.
 */
export async function archivePlannedSessions(options = {}) {
  const { plan, workspaceRegistry } = options
  if (!plan || !Array.isArray(plan.candidates)) throw Object.assign(new Error('缺少会话归档计划。'), { code: 'SESSION_ARCHIVE_PLAN_REQUIRED' })
  if (!workspaceRegistry || typeof workspaceRegistry.archiveSession !== 'function') throw Object.assign(new Error('缺少原生工作区归档入口。'), { code: 'WORKSPACE_REGISTRY_REQUIRED' })
  const nowMs = typeof options.now === 'function' ? options.now() : Date.now()
  const idleMs = Number.isFinite(options.idleMs) ? options.idleMs : (plan.idleMs ?? DEFAULT_SESSION_IDLE_MS)
  const keepSessionIds = new Set(options.keepSessionIds ?? [])
  const archived = []
  const preserved = []
  for (const candidate of plan.candidates) {
    if (typeof options.canArchive === 'function' && !options.canArchive()) {
      preserved.push({ sessionId: candidate.sessionId, roles: candidate.roles, reasons: [{ code: 'CLEANUP_AUTHORIZATION_REVOKED', detail: '清理授权或空间可用状态已撤回，停止归档剩余会话。' }] })
      continue
    }
    const reasons = []
    const entry = collectSessionAssociations(options).get(candidate.sessionId)
    if (!entry || entry.roles.size === 0) reasons.push({ code: 'SESSION_NOT_OWNED_WORK_ROLE', detail: '会话不再属于已登记的执行/审查/仲裁角色，拒绝归档。' })
    else if (!recheckScope(entry, options)) reasons.push({ code: 'SESSION_SCOPE_CHANGED', detail: '会话已不属于本次清理范围。' })
    if (reasons.length === 0) {
      const live = await evaluateCandidateLive(entry, { ...options, keepSessionIds, nowMs, idleMs })
      reasons.push(...live.filter(item => item.code !== 'SESSION_ALREADY_ARCHIVED'))
    }
    if (reasons.length === 0) reasons.push(...finalSyncReasons(candidate.sessionId, options))
    if (reasons.length > 0) { preserved.push({ sessionId: candidate.sessionId, roles: candidate.roles, reasons }); continue }
    if ((workspaceRegistry.archivedSessionIds ?? []).includes(candidate.sessionId)) {
      archived.push({ sessionId: candidate.sessionId, roles: candidate.roles, alreadyArchived: true })
      continue
    }
    try {
      // No await between finalSyncReasons and this native call.
      await workspaceRegistry.archiveSession(candidate.sessionId)
    } catch (caught) {
      preserved.push({ sessionId: candidate.sessionId, roles: candidate.roles, reasons: [{ code: 'NATIVE_ARCHIVE_REFUSED', detail: String(caught?.message ?? caught).slice(0, 300) }] })
      continue
    }
    if (!(workspaceRegistry.archivedSessionIds ?? []).includes(candidate.sessionId)) {
      preserved.push({ sessionId: candidate.sessionId, roles: candidate.roles, reasons: [{ code: 'NATIVE_ARCHIVE_NOT_CONFIRMED', detail: '原生归档调用返回，但原生归档集合中仍没有该会话；不视为已归档。' }] })
      continue
    }
    archived.push({ sessionId: candidate.sessionId, roles: candidate.roles })
  }
  return { archived, preserved, summary: { archived: archived.length, preserved: preserved.length } }
}
