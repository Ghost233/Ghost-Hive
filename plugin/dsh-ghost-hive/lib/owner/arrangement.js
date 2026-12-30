// Owner in-repo parallel arrangement and manager roll-up (#161).
// Pure policy: no GitHub calls, no model output and no tool argument can grant authority.
// Real intake prerequisites remain authoritative; owner sequencing and executor advice are explicit, adjustable local scheduling.
import { randomUUID } from 'node:crypto'
import { parseIssueReference } from '../github-issue.js'
import { isSummaryIntake } from './convert.js'
import { isNoWorktreeMode, SHARED_DELIVERY_ALLOWED_KEYS, SHARED_DELIVERY_KEY_RE } from '../worktree.js'

export const OWNER_ARRANGEMENT_SCHEMA_VERSION = 1
export const DEFAULT_REWORK_BACKLOG_THRESHOLD = 2
export const EXECUTOR_ADVICE_KINDS = Object.freeze(['defer', 'resume', 'hold', 'priority', 'after', 'rework', 'note'])
const TERMINAL_REWORK_STATUSES = new Set(['repaired', 'delivered', 'new-issue-recorded', 'completed', 'closed', 'done', 'resolved', 'cancelled', 'canceled', 'skipped'])

export class ArrangementError extends Error {
  constructor(code, message) { super(message); this.name = 'ArrangementError'; this.code = code }
}

function nonEmpty(value) { return typeof value === 'string' && value.trim() !== '' }
function finite(value, fallback = 0) { return typeof value === 'number' && Number.isFinite(value) ? value : fallback }
function uniqueStrings(values) { return [...new Set((Array.isArray(values) ? values : []).filter(nonEmpty).map(v => v.trim()))] }
function normalizeKey(ref) {
  const raw = typeof ref === 'string' ? ref.trim() : (ref && typeof ref.key === 'string' ? ref.key.trim() : '')
  if (/^github\.com\/[^/#]+\/[^/#]+#\d+$/.test(raw)) return raw
  if (!raw) return raw
  try { return parseIssueReference(raw).key } catch { /* preserve invalid input for fail-closed validation */ }
  return raw
}
function parseKey(key) {
  const match = /^([^#]+)#(\d+)$/.exec(String(key ?? '').trim())
  if (!match) return null
  return { repoKey: match[1], number: Number(match[2]), key: match[1] + '#' + match[2] }
}
function repoKeyOfRecord(record) {
  if (!record || typeof record !== 'object') return null
  if (nonEmpty(record.repoKey)) return record.repoKey
  for (const field of ['downstreamKey', 'originKey', 'mainKey', 'rootKey', 'issueKey']) {
    const parsed = parseKey(record[field])
    if (parsed) return parsed.repoKey
  }
  return null
}

function normalizeAdviceAfter(raw) {
  if (!Array.isArray(raw) || raw.length === 0) throw new ArrangementError('ADVICE_PAYLOAD_INVALID', '顺序建议需要非空 after 工单引用数组。')
  const keys = raw.map(value => {
    if (!nonEmpty(value)) throw new ArrangementError('ADVICE_PAYLOAD_INVALID', '顺序建议包含无效工单引用。')
    const key = normalizeKey(value)
    const parsed = parseKey(key)
    if (!parsed || !/^[^/#]+\/[^/#]+\/[^/#]+$/.test(parsed.repoKey) || !Number.isSafeInteger(parsed.number) || parsed.number < 1) throw new ArrangementError('ADVICE_PAYLOAD_INVALID', `顺序建议包含无效工单引用：${value}`)
    return parsed.key
  })
  if (new Set(keys).size !== keys.length) throw new ArrangementError('ADVICE_PAYLOAD_INVALID', '顺序建议 after 不应包含重复工单引用。')
  return keys
}

export function normalizeSharedDeliveryOption(raw, { repoKey = null, ticketKey = null } = {}) {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ArrangementError('SHARED_DELIVERY_INVALID', 'sharedDelivery 参数必须是对象。')
  }
  for (const field of Object.keys(raw)) {
    if (!SHARED_DELIVERY_ALLOWED_KEYS.has(field)) {
      throw new ArrangementError('SHARED_DELIVERY_FORBIDDEN_FIELD', `sharedDelivery 不允许指定字段 ${field}（禁止模型指定路径、分支或底层标识）。`)
    }
  }
  const mode = raw.mode ?? 'serial'
  if (!['serial', 'parallel', 'independent'].includes(mode)) {
    throw new ArrangementError('SHARED_DELIVERY_INVALID', `不支持的共享交付模式：${String(mode)}`)
  }
  let key = null
  if (raw.key !== undefined && raw.key !== null) {
    if (typeof raw.key !== 'string' || !SHARED_DELIVERY_KEY_RE.test(raw.key)) {
      throw new ArrangementError('SHARED_DELIVERY_INVALID', 'sharedDelivery.key 必须是安全标识（字母数字开头，仅含字母数字与 ._:-，长度 1–80）。')
    }
    key = raw.key
  }
  let fromIssue = null
  if (raw.fromIssue !== undefined && raw.fromIssue !== null) {
    if (typeof raw.fromIssue === 'number') {
      if (!Number.isSafeInteger(raw.fromIssue) || raw.fromIssue <= 0) {
        throw new ArrangementError('SHARED_DELIVERY_INVALID', 'sharedDelivery.fromIssue 必须是正整数工单号。')
      }
      fromIssue = raw.fromIssue
    } else if (typeof raw.fromIssue === 'string' && raw.fromIssue.trim() !== '') {
      const parsed = parseIssueReference(raw.fromIssue.trim().replace(/^github\.com\//, ''))
      if (repoKey && parsed.repoKey !== repoKey) {
        throw new ArrangementError('OWNER_ARRANGE_CROSS_REPO_FORBIDDEN', 'sharedDelivery.fromIssue 只能引用同一仓库工单。')
      }
      fromIssue = parsed.number
    } else {
      throw new ArrangementError('SHARED_DELIVERY_INVALID', 'sharedDelivery.fromIssue 必须是正整数工单号或同仓完整引用。')
    }
    const self = parseKey(ticketKey)
    if (self && self.number === fromIssue) {
      throw new ArrangementError('SHARED_DELIVERY_INVALID', 'sharedDelivery.fromIssue 不能指向工单自身。')
    }
  }
  if (mode === 'serial' && !key && fromIssue === null) {
    throw new ArrangementError('SHARED_DELIVERY_INVALID', '串行共享工作树必须指定 key 或 fromIssue。')
  }
  return { mode, ...(key ? { key } : {}), ...(fromIssue !== null ? { fromIssue } : {}) }
}

/** Count unfinished rework items in the same space+repo; terminal records and other repos never throttle. */
export function countOpenRework(records, { spaceId = null, repoKey = null } = {}) {
  const list = Array.isArray(records) ? records : []
  return list.filter(record => {
    if (!record || typeof record !== 'object') return false
    if (record.open === false || record.closed === true || record.resolvedAt || record.completedAt) return false
    const status = String(record.status ?? 'open').toLowerCase()
    if (TERMINAL_REWORK_STATUSES.has(status)) return false
    if (spaceId && record.spaceId && record.spaceId !== spaceId) return false
    const recordRepo = repoKeyOfRecord(record)
    if (repoKey && recordRepo && recordRepo !== repoKey) return false
    if (repoKey && !recordRepo && record.repoKey === undefined) return false
    return true
  }).length
}

function normalizePolicy(policy = {}, previous = null) {
  const source = { ...(previous ?? {}), ...(policy ?? {}) }
  const thresholdRaw = source.reworkBacklogThreshold ?? source.threshold
  const threshold = Number.isFinite(thresholdRaw) && thresholdRaw >= 0 ? Math.floor(thresholdRaw) : DEFAULT_REWORK_BACKLOG_THRESHOLD
  return {
    reworkBacklogThreshold: threshold,
    throttleNewOnBacklog: source.throttleNewOnBacklog !== false,
  }
}

export function normalizeArrangementTicket(input, { rootKey = null, repoKey = null, sequence = 0, now = new Date().toISOString() } = {}) {
  const key = normalizeKey(input?.key ?? input?.reference)
  const parsed = parseKey(key)
  if (!parsed) throw new ArrangementError('ARRANGEMENT_TICKET_INVALID', '安排项必须带完整工单引用 owner/repo#N。')
  const ticketRepo = input?.repoKey ?? parsed.repoKey
  if (repoKey && ticketRepo !== repoKey) throw new ArrangementError('OWNER_ARRANGE_CROSS_REPO_FORBIDDEN', '仓内安排只能包含原仓库的工单，不得改变跨仓契约。')
  const isSummary = input?.summary === true || input?.role === 'summary'
  const prerequisites = uniqueStrings(input?.prerequisites ?? input?.dependencies)
  const details = (Array.isArray(input?.prerequisiteDetails) ? input.prerequisiteDetails : Array.isArray(input?.dependencyDetails) ? input.dependencyDetails : []).filter(item => item && nonEmpty(item.key)).map(item => ({
    key: item.key, status: item.status ?? 'unknown', reason: item.reason ?? null, ...(item.evidence !== undefined ? { evidence: structuredClone(item.evidence) } : {}),
  }))
  const kind = input?.kind === 'rework' || input?.rework === true ? 'rework' : 'child'
  const rawAfter = input?.after ?? input?.dependsOn
  if (rawAfter !== undefined && rawAfter !== null && !Array.isArray(rawAfter)) throw new ArrangementError('ARRANGEMENT_TICKET_INVALID', '安排顺序 after 必须是工单引用数组。')
  const after = (rawAfter ?? []).map(value => {
    if (!nonEmpty(value)) throw new ArrangementError('ARRANGEMENT_TICKET_INVALID', '安排顺序包含无效工单引用。')
    const normalized = normalizeKey(value)
    const parsedAfter = parseKey(normalized)
    if (!parsedAfter || !/^[^/#]+\/[^/#]+\/[^/#]+$/.test(parsedAfter.repoKey) || !Number.isSafeInteger(parsedAfter.number) || parsedAfter.number < 1) throw new ArrangementError('ARRANGEMENT_TICKET_INVALID', `安排顺序包含无效工单引用：${value}`)
    return parsedAfter.key
  })
  const noWorktree = isNoWorktreeMode(input)
  const sharedDelivery = normalizeSharedDeliveryOption(input?.sharedDelivery, { repoKey: ticketRepo, ticketKey: parsed.key })
  if (sharedDelivery && noWorktree) {
    throw new ArrangementError('SHARED_WORKTREE_NOWORKTREE_CONFLICT', `${parsed.key} 处于 noWorktree 模式，与共享工作树互斥。`)
  }
  return {
    key: parsed.key,
    repoKey: ticketRepo,
    number: parsed.number,
    title: typeof input?.title === 'string' ? input.title : null,
    role: isSummary ? 'summary' : (input?.role === 'root' ? 'root' : 'child'),
    summary: isSummary,
    executable: !isSummary,
    included: input?.included !== false && input?.excluded !== true,
    cancelled: input?.cancelled === true,
    relation: input?.relation ?? (key === rootKey ? 'root' : 'child'),
    parentKey: input?.parentKey ?? rootKey,
    summaryKey: input?.summaryKey ?? rootKey,
    prerequisites,
    dependenciesMissing: uniqueStrings(input?.dependenciesMissing),
    prerequisiteDetails: details,
    after: uniqueStrings(after),
    priority: finite(input?.priority, 0),
    sequence: Number.isSafeInteger(input?.sequence) ? input.sequence : sequence,
    hold: input?.hold === true,
    holdReason: input?.hold === true ? (input?.holdReason ?? input?.note ?? '负责人暂缓') : null,
    kind,
    readyToStart: input?.readyToStart ?? input?.readiness?.readyToStart ?? (input?.blocked === true ? false : null),
    readinessBlockers: uniqueStrings(input?.readinessBlockers ?? input?.readiness?.blockers),
    executableScope: input?.executableScope ?? null,
    ...(noWorktree ? { noWorktree: true } : {}),
    ...(sharedDelivery ? { sharedDelivery } : {}),
    plannedAt: input?.plannedAt ?? now,
    updatedAt: input?.updatedAt ?? now,
    note: input?.note ?? null,
  }
}

export function createOwnerArrangement({ spaceId, repoKey, rootKey, rootTitle = null, ownerId = null, ownerSessionId = null, managerSessionId = null, tickets = [], policy = {}, now = new Date().toISOString(), id = null } = {}) {
  if (!nonEmpty(spaceId) || !nonEmpty(repoKey) || !nonEmpty(rootKey)) throw new ArrangementError('ARRANGEMENT_INVALID', '安排需要空间、仓库与原工单。')
  const rootParsed = parseKey(rootKey)
  if (!rootParsed || rootParsed.repoKey !== repoKey) throw new ArrangementError('OWNER_ARRANGE_CROSS_REPO_FORBIDDEN', '汇总原单必须属于原仓库。')
  const input = Array.isArray(tickets) ? tickets : []
  const hasRoot = input.some(ticket => normalizeKey(ticket?.key ?? ticket?.reference) === rootKey)
  const rootTicket = hasRoot ? [] : [{ key: rootKey, repoKey, number: rootParsed.number, title: rootTitle, role: 'summary', summary: true, executable: false, relation: 'root', parentKey: null }]
  const normalized = [...rootTicket, ...input].map((ticket, index) => normalizeArrangementTicket({ ...ticket, summaryKey: rootKey, ...(normalizeKey(ticket?.key ?? ticket?.reference) === rootKey ? { role: 'summary', summary: true, executable: false, parentKey: null, relation: 'root' } : {}) }, { rootKey, repoKey, sequence: index, now }))
  const seen = new Set()
  for (const ticket of normalized) {
    if (seen.has(ticket.key)) throw new ArrangementError('ARRANGEMENT_TICKET_DUPLICATE', `安排项重复：${ticket.key}`)
    seen.add(ticket.key)
  }
  const children = normalized.filter(ticket => ticket.key !== rootKey)
  if (children.length === 0) throw new ArrangementError('OWNER_ARRANGE_CHILDREN_REQUIRED', '至少需要一项独立下级任务；正式子单先按授权拆分或接管。')
  const rootItem = normalized.find(ticket => ticket.key === rootKey)
  rootItem.executable = false; rootItem.summary = true; rootItem.role = 'summary'; rootItem.included = true; rootItem.cancelled = false; rootItem.hold = false; rootItem.after = []
  validateAfterGraph(normalized)
  validateSharedDeliveryLinks(normalized)
  return {
    id: id ?? 'arrangement-' + randomUUID(), schemaVersion: OWNER_ARRANGEMENT_SCHEMA_VERSION,
    spaceId, repoKey, rootKey, rootTitle: rootTitle ?? rootItem.title ?? null,
    ownerId, ownerSessionId, managerSessionId,
    revision: 1, createdAt: now, updatedAt: now,
    policy: normalizePolicy(policy), tickets: normalized.map((ticket, index) => ({ ...ticket, sequence: index })),
    advice: [], decisions: [], receipts: [],
  }
}

function validateAfterGraph(tickets) {
  const byKey = new Map(tickets.map(ticket => [ticket.key, ticket]))
  for (const ticket of tickets) {
    for (const after of ticket.after ?? []) {
      if (!byKey.has(after)) throw new ArrangementError('ARRANGEMENT_AFTER_UNKNOWN', `安排顺序引用了不在本安排内的工单：${after}`)
      if (after === ticket.key) throw new ArrangementError('ARRANGEMENT_AFTER_CYCLE', `安排顺序出现循环：${ticket.key}`)
      const target = byKey.get(after)
      if (target.executable !== true || target.summary === true || target.role === 'summary' || target.included !== true || target.cancelled === true) {
        throw new ArrangementError('ARRANGEMENT_AFTER_UNEXECUTABLE', `安排顺序不能指向汇总单或不可执行工单：${after}`)
      }
    }
  }
  const visiting = new Set(), done = new Set()
  const visit = key => {
    if (done.has(key)) return
    if (visiting.has(key)) throw new ArrangementError('ARRANGEMENT_AFTER_CYCLE', `安排顺序出现循环，涉及 ${key}`)
    visiting.add(key)
    for (const predecessor of byKey.get(key)?.after ?? []) visit(predecessor)
    visiting.delete(key); done.add(key)
  }
  for (const ticket of tickets) visit(ticket.key)
}

function validateSharedDeliveryLinks(tickets) {
  const byNumber = new Map(tickets.map(ticket => [ticket.number, ticket]))
  for (const ticket of tickets) {
    if (!ticket.sharedDelivery) continue
    if (ticket.noWorktree === true) {
      throw new ArrangementError('SHARED_WORKTREE_NOWORKTREE_CONFLICT', `${ticket.key} 处于 noWorktree 模式，与共享工作树互斥。`)
    }
    if (ticket.sharedDelivery.fromIssue !== undefined && ticket.sharedDelivery.fromIssue !== null) {
      const target = byNumber.get(ticket.sharedDelivery.fromIssue)
      if (!target) continue
      if (target.key === ticket.key) throw new ArrangementError('SHARED_DELIVERY_INVALID', 'sharedDelivery.fromIssue 不能指向工单自身。')
      if (target.executable !== true || target.summary === true || target.role === 'summary' || target.cancelled === true) {
        throw new ArrangementError('SHARED_DELIVERY_INVALID', `sharedDelivery.fromIssue 不能指向汇总单或已取消工单：${target.key}`)
      }
      if (target.noWorktree === true) {
        throw new ArrangementError('SHARED_WORKTREE_NOWORKTREE_CONFLICT', `${target.key} 处于 noWorktree 模式，不能作为共享工作树来源。`)
      }
      if (ticket.sharedDelivery.mode === 'serial' && target.sharedDelivery?.mode === 'independent') {
        throw new ArrangementError('SHARED_WORKTREE_INDEPENDENT_DELIVERY', `${target.key} 标记为独立交付，不能作为串行共享工作树来源。`)
      }
    }
  }
}

export function updateOwnerArrangement({ arrangement, actorSessionId = null, note = null, adjustments = [], policy = null, now = new Date().toISOString() } = {}) {
  if (!arrangement || !Array.isArray(arrangement.tickets)) throw new ArrangementError('ARRANGEMENT_NOT_FOUND', '没有可调整的负责人安排。')
  const next = structuredClone(arrangement)
  const byKey = new Map(next.tickets.map(ticket => [ticket.key, ticket]))
  const changes = []
  for (const adjustment of Array.isArray(adjustments) ? adjustments : []) {
    const ref = normalizeKey(adjustment?.reference ?? adjustment?.key)
    const ticket = byKey.get(ref)
    if (!ticket) throw new ArrangementError('ARRANGEMENT_TICKET_NOT_FOUND', `${ref || '未知工单'} 不在本次负责人安排内，不能调整。`)
    if (ticket.key === next.rootKey) throw new ArrangementError('SUMMARY_NOT_EXECUTABLE', '主管分配的原单承担汇总，不进入执行安排；请调整其下级任务。')
    const before = { after: [...ticket.after], priority: ticket.priority, hold: ticket.hold, kind: ticket.kind, included: ticket.included, cancelled: ticket.cancelled === true, sharedDelivery: ticket.sharedDelivery ?? null, noWorktree: ticket.noWorktree === true, note: ticket.note }
    if (adjustment.after !== undefined) ticket.after = uniqueStrings(adjustment.after).map(normalizeKey)
    if (adjustment.priority !== undefined) {
      if (!Number.isFinite(adjustment.priority)) throw new ArrangementError('ARRANGEMENT_PRIORITY_INVALID', '人工优先级必须是有限数字。')
      ticket.priority = adjustment.priority
    }
    if (adjustment.hold !== undefined) { ticket.hold = adjustment.hold === true; ticket.holdReason = ticket.hold ? (adjustment.holdReason ?? adjustment.note ?? '负责人暂缓') : null }
    if (adjustment.kind !== undefined) { if (!['child', 'rework'].includes(adjustment.kind)) throw new ArrangementError('ARRANGEMENT_KIND_INVALID', '任务类别只能是普通或返修。'); ticket.kind = adjustment.kind }
    if (adjustment.cancelled !== undefined) ticket.cancelled = adjustment.cancelled === true
    if (adjustment.excluded !== undefined || adjustment.included !== undefined) {
      const include = adjustment.excluded === true ? false : adjustment.included !== false
      ticket.included = include
      if (!include) ticket.excludeReason = adjustment.note ?? adjustment.excludeReason ?? '负责人暂不安排'
      else ticket.excludeReason = null
    } else if (adjustment.exclude === true) { ticket.included = false; ticket.excludeReason = adjustment.note ?? '负责人暂不安排' }
    if (adjustment.note !== undefined) ticket.note = adjustment.note
    if (adjustment.noWorktree !== undefined) {
      if (adjustment.noWorktree === true) ticket.noWorktree = true
      else delete ticket.noWorktree
    }
    if (adjustment.sharedDelivery !== undefined) {
      const normalizedShared = normalizeSharedDeliveryOption(adjustment.sharedDelivery, { repoKey: ticket.repoKey, ticketKey: ticket.key })
      if (normalizedShared) ticket.sharedDelivery = normalizedShared
      else delete ticket.sharedDelivery
    }
    if (ticket.sharedDelivery && ticket.noWorktree === true) {
      throw new ArrangementError('SHARED_WORKTREE_NOWORKTREE_CONFLICT', `${ticket.key} 处于 noWorktree 模式，与共享工作树互斥。`)
    }
    ticket.updatedAt = now
    const after = { after: ticket.after, priority: ticket.priority, hold: ticket.hold, kind: ticket.kind, included: ticket.included, cancelled: ticket.cancelled === true, sharedDelivery: ticket.sharedDelivery ?? null, noWorktree: ticket.noWorktree === true, note: ticket.note }
    if (JSON.stringify(before) !== JSON.stringify(after)) changes.push({ ticketKey: ticket.key, before, after })
  }
  if (policy !== null && policy !== undefined) {
    const beforePolicy = next.policy
    next.policy = normalizePolicy(policy, next.policy)
    if (JSON.stringify(beforePolicy) !== JSON.stringify(next.policy)) changes.push({ policy: { before: beforePolicy, after: next.policy } })
  }
  validateAfterGraph(next.tickets)
  validateSharedDeliveryLinks(next.tickets)
  if (changes.length === 0) return { ...arrangement, changed: false }
  next.revision = (Number.isSafeInteger(arrangement.revision) ? arrangement.revision : 1) + 1
  next.updatedAt = now
  next.decisions = [...(next.decisions ?? []), { id: 'decision-' + randomUUID(), type: 'owner-adjustment', actorSessionId, note, changes, at: now }]
  return { ...next, changed: true }
}

export function recordExecutorAdvice({ arrangement, ticketKey, authorSessionId, kind, note = null, payload = {}, now = new Date().toISOString(), id = null } = {}) {
  if (!arrangement || !Array.isArray(arrangement.advice)) throw new ArrangementError('ARRANGEMENT_NOT_FOUND', '没有可建议的负责人安排。')
  if (!EXECUTOR_ADVICE_KINDS.includes(kind)) throw new ArrangementError('ADVICE_KIND_INVALID', `未知建议类别：${kind}`)
  if (!nonEmpty(authorSessionId)) throw new ArrangementError('EXECUTOR_SESSION_REQUIRED', '建议必须来自已登记的执行会话。')
  const ticket = arrangement.tickets.find(item => item.key === ticketKey)
  if (!ticket || ticket.key === arrangement.rootKey) throw new ArrangementError('ARRANGEMENT_TICKET_NOT_FOUND', '只能对本安排内的执行子单提出建议。')
  const safePayload = structuredClone(payload && typeof payload === 'object' ? payload : {})
  if (kind === 'priority' && !Number.isFinite(safePayload.priority)) throw new ArrangementError('ADVICE_PAYLOAD_INVALID', '优先级建议需要有限的 priority。')
  if (kind === 'after') {
    const after = normalizeAdviceAfter(safePayload.after)
    const probe = structuredClone(arrangement)
    const proposed = probe.tickets.find(item => item.key === ticketKey)
    proposed.after = after
    validateAfterGraph(probe.tickets)
    safePayload.after = after
  }
  const next = structuredClone(arrangement)
  const advice = { id: id ?? 'advice-' + randomUUID(), ticketKey, authorSessionId, kind, note, payload: safePayload, status: 'pending', createdAt: now, updatedAt: now, resolvedAt: null, resolvedBy: null, resolution: null, resolutionNote: null }
  next.advice.push(advice); next.updatedAt = now
  return { ...next, adviceEntry: structuredClone(advice) }
}

export function applyExecutorAdvice({ arrangement, adviceId, decision, actorSessionId, note = null, now = new Date().toISOString() } = {}) {
  if (!arrangement || !Array.isArray(arrangement.advice)) throw new ArrangementError('ARRANGEMENT_NOT_FOUND', '没有可复核的负责人安排。')
  if (!['accept', 'reject'].includes(decision)) throw new ArrangementError('ADVICE_DECISION_INVALID', '只支持采纳或拒绝执行者建议。')
  if (!nonEmpty(actorSessionId)) throw new ArrangementError('OWNER_SESSION_REQUIRED', '建议复核必须来自已登记负责人。')
  const existing = arrangement.advice.find(item => item.id === adviceId)
  if (!existing) throw new ArrangementError('ADVICE_NOT_FOUND', '找不到该执行者建议。')
  if (existing.status !== 'pending') throw new ArrangementError('ADVICE_ALREADY_RESOLVED', `该建议已处理（${existing.status}），不重复应用。`)
  const next = structuredClone(arrangement)
  const advice = next.advice.find(item => item.id === adviceId)
  const ticket = next.tickets.find(item => item.key === advice.ticketKey)
  if (!ticket) throw new ArrangementError('ARRANGEMENT_TICKET_NOT_FOUND', '建议对应的任务已不在安排内。')
  const applied = []
  if (decision === 'accept') {
    if (advice.kind === 'defer' || advice.kind === 'hold') { ticket.hold = true; ticket.holdReason = advice.note ?? '执行者建议暂缓，经负责人采纳'; applied.push('hold') }
    if (advice.kind === 'resume') { ticket.hold = false; ticket.holdReason = null; applied.push('resume') }
    if (advice.kind === 'priority') {
      const priority = advice.payload?.priority
      if (!Number.isFinite(priority)) throw new ArrangementError('ADVICE_PAYLOAD_INVALID', '优先级建议需要有限的 priority。')
      ticket.priority = priority; applied.push('priority')
    }
    if (advice.kind === 'after') {
      const after = normalizeAdviceAfter(advice.payload?.after)
      ticket.after = after; applied.push('after')
    }
    if (advice.kind === 'rework') { ticket.kind = 'rework'; applied.push('rework') }
    if (advice.kind === 'note') { applied.push('note') }
    validateAfterGraph(next.tickets)
  }
  advice.status = decision === 'accept' ? 'accepted' : 'rejected'
  advice.resolvedAt = now; advice.resolvedBy = actorSessionId; advice.resolution = decision; advice.resolutionNote = note; advice.applied = applied
  ticket.updatedAt = now
  // Only a real applied scheduling change bumps the arrangement revision.
  next.updatedAt = now
  next.decisions = [...(next.decisions ?? []), { id: 'decision-' + randomUUID(), type: 'executor-advice', adviceId, actorSessionId, decision, applied, note, at: now }]
  return { ...next, adviceEntry: structuredClone(advice), changed: decision === 'accept' && applied.some(item => item !== 'note') }
}

function planLookup(intakeStore) {
  if (!intakeStore) return null
  let records = []
  try { if (typeof intakeStore.listTakeovers === 'function') records = intakeStore.listTakeovers() ?? [] } catch { records = [] }
  const items = new Map()
  for (const record of records) for (const item of record?.plan?.items ?? []) if (item?.key) items.set(item.key, { item, record })
  return items
}
function dependencyUnresolved(ticket, item) {
  const prerequisites = uniqueStrings(item ? item.dependencies : ticket.prerequisites)
  const missing = uniqueStrings(item ? item.dependenciesMissing : ticket.dependenciesMissing)
  const details = Array.isArray(item?.dependencyDetails) ? item.dependencyDetails : (ticket.prerequisiteDetails ?? [])
  const detailByKey = new Map(details.filter(detail => detail?.key).map(detail => [detail.key, detail]))
  const waiting = []
  for (const key of prerequisites) {
    const detail = detailByKey.get(key)
    // A real prerequisite is satisfied only by verified ready evidence; absent detail is unknown, never success.
    if (detail?.status !== 'ready') waiting.push({ key, kind: 'prerequisite', status: detail?.status ?? 'unknown', reason: detail?.reason ?? '真实前置尚未核实满足（取消、误关或原因不明不视为成功）' })
  }
  for (const key of missing) {
    const detail = detailByKey.get(key)
    waiting.push({ key, kind: 'missing-prerequisite', status: detail?.status ?? 'unknown', reason: detail?.reason ?? '前置依赖未完整读取或无法核实，仅相关单等待' })
  }
  return waiting
}
function executionResultOf(execution) {
  if (!execution) return { state: 'none', usable: false, result: null }
  const deliveries = Array.isArray(execution.deliveries) ? execution.deliveries : []
  const activeDelivery = deliveries.find(delivery => !delivery?.superseded && ['accepted', 'unknown'].includes(delivery?.status) && delivery.endSeq == null)
  const heldSeat = Array.isArray(execution.seats) && execution.seats.at(-1)?.status === 'held'
  if (activeDelivery || heldSeat) return { state: 'running', usable: false, result: null, execution }
  const usableDelivery = deliveries.filter(delivery => delivery && !delivery.superseded && delivery.status === 'observed' && Number.isSafeInteger(delivery.endSeq) && delivery.endKind === 'completed').at(-1)
  if (usableDelivery) {
    const reply = usableDelivery.delivery ?? usableDelivery.result ?? null
    const summary = nonEmpty(usableDelivery.summary) ? usableDelivery.summary
      : nonEmpty(usableDelivery.resultSummary) ? usableDelivery.resultSummary
      : (typeof reply === 'string' ? reply : nonEmpty(reply?.summary) ? reply.summary : nonEmpty(execution.resultSummary) ? execution.resultSummary : null)
    return { state: 'result-ready', usable: true, result: {
      deliveryId: usableDelivery.id ?? null, sessionId: usableDelivery.sessionId ?? execution.sessionId ?? null,
      status: usableDelivery.status, endKind: usableDelivery.endKind, endSeq: usableDelivery.endSeq, completedAt: usableDelivery.observedAt ?? usableDelivery.completedAt ?? null,
      summary, response: reply && typeof reply === 'object' ? structuredClone(reply) : null,
      commit: usableDelivery.commit ?? reply?.commit ?? execution.headCommit ?? execution.candidateCommit ?? execution.candidate?.commit ?? null,
      worktreePath: execution.worktreePath ?? null, branch: execution.branch ?? null,
    }, execution }
  }
  if (deliveries.length > 0 || (Array.isArray(execution.seats) && execution.seats.length > 0)) return { state: 'result-incomplete', usable: false, result: null, execution }
  return { state: 'starting', usable: false, result: null, execution }
}

export function evaluateOwnerArrangement({ arrangement, intakeStore = null, executionStore = null, reworkStore = null, now = new Date().toISOString(), reworkBacklogThreshold = null, backlogOverride = null } = {}) {
  if (!arrangement || !Array.isArray(arrangement.tickets)) throw new ArrangementError('ARRANGEMENT_NOT_FOUND', '没有可评估的负责人安排。')
  const policy = normalizePolicy(arrangement.policy)
  const lookup = planLookup(intakeStore)
  const reworks = typeof reworkStore?.list === 'function' ? reworkStore.list() : Array.isArray(reworkStore) ? reworkStore : []
  const backlogCount = Number.isSafeInteger(backlogOverride) && backlogOverride >= 0 ? backlogOverride : countOpenRework(reworks, { spaceId: arrangement.spaceId, repoKey: arrangement.repoKey })
  const threshold = Number.isSafeInteger(reworkBacklogThreshold) && reworkBacklogThreshold >= 0 ? reworkBacklogThreshold : policy.reworkBacklogThreshold
  const throttled = policy.throttleNewOnBacklog && threshold > 0 && backlogCount >= threshold
  const ticketByKey = new Map(arrangement.tickets.map(ticket => [ticket.key, ticket]))
  const evalByKey = new Map()
  const inProgress = new Set()
  const resolve = key => {
    if (evalByKey.has(key)) return evalByKey.get(key)
    if (inProgress.has(key)) { const cycle = { ...(ticketByKey.get(key) ?? { key }), state: 'blocked', allowed: false, code: 'CYCLE_IN_OWNER_SEQUENCE', reason: '负责人安排顺序出现循环，等待修正。' }; evalByKey.set(key, cycle); return cycle }
    inProgress.add(key)
    const ticket = ticketByKey.get(key)
    if (!ticket) { inProgress.delete(key); return null }
    const current = lookup?.get(key)?.item ?? null
    const base = { ...ticket, execution: null, result: null, waitingFor: [], updatedFromIntake: Boolean(current) }
    const evaluate = () => {
      if (!ticket.included) return { state: 'excluded', allowed: false, code: 'OWNER_EXCLUDED', reason: ticket.excludeReason ?? '负责人已将本单排除在当前安排之外，仍保留原工单归属。' }
      if (ticket.cancelled || current?.cancelled === true || (lookup && current && current.included === false && current.role !== 'gap')) return { state: 'cancelled', allowed: false, code: 'TICKET_CANCELLED', reason: current?.reason ?? '工单已从当前执行范围取消，不派发。' }
      if (ticket.key === arrangement.rootKey || ticket.summary || ticket.role === 'summary' || isSummaryIntake(current)) return { state: 'summary-rollup-only', allowed: false, code: 'SUMMARY_NOT_EXECUTABLE', reason: '汇总工单只接收并展示下级结果，不建立执行会话或工作树，不重复执行。' }
      if (lookup && !current) return { state: 'blocked', allowed: false, code: 'ARRANGEMENT_ITEM_OUT_OF_SCOPE', reason: '该单已不在原安排的当前接管范围内；保留独立归属，需负责人重新核实。' }
      const execution = typeof executionStore?.getByIssue === 'function' ? executionStore.getByIssue(ticket.repoKey, ticket.number) : null
      const executionResult = executionResultOf(execution)
      if (execution) {
        const projection = { execution: { id: execution.id ?? null, sessionId: execution.sessionId ?? null, status: execution.status ?? null, worktreePath: execution.worktreePath ?? null, rework: execution.rework === true || execution.mode === 'rework' }, result: executionResult.result }
        if (executionResult.state === 'result-ready') return { ...projection, state: 'result-ready', allowed: false, code: 'ALREADY_DELIVERED', reason: '已有可用的原生完成结果，不重复派发；结果供主管汇总。' }
        if (executionResult.state === 'running') return { ...projection, state: 'running', allowed: false, code: 'IN_FLIGHT', reason: '执行仍在运行或占用席位，不重复派发。' }
        if (executionResult.state === 'starting') return { ...projection, state: 'running', allowed: false, code: 'IN_FLIGHT', reason: '已有执行现场，等待原生证据，不重复派发。' }
        return { ...projection, state: 'result-incomplete', allowed: false, code: 'EXECUTION_INCOMPLETE', reason: '已有执行记录但没有可用的完成结果（可能等待、被拒、中止或人工停止）；不自动重派。' }
      }
      if (ticket.hold) return { state: 'owner-held', allowed: false, code: 'OWNER_HELD', reason: ticket.holdReason ?? '负责人暂缓派发；原生结果和其他单不受影响。' }
      const waiting = dependencyUnresolved(ticket, current)
      if (current) {
        const scope = current.executableScope
        const readyStart = current.readiness?.readyToStart
        if (waiting.length === 0 && (scope === 'takeover-blocked' || readyStart === false)) {
          const blockers = Array.isArray(current.readiness?.blockers) && current.readiness.blockers.length ? current.readiness.blockers : (Array.isArray(current.missing) ? current.missing : [])
          return { state: 'not-ready', allowed: false, code: 'START_CONDITIONS_NOT_MET', reason: '基础开工条件未满足：' + (blockers.join('；') || '等待授权或仓库条件') }
        }
      } else if (ticket.readyToStart === false || ticket.executableScope === 'takeover-blocked') {
        return { state: 'not-ready', allowed: false, code: 'START_CONDITIONS_NOT_MET', reason: '基础开工条件未满足：' + (ticket.readinessBlockers.join('；') || '等待授权或仓库条件') }
      }
      if (waiting.length > 0) return { state: 'waiting-prerequisite', allowed: false, code: 'PREREQUISITE_NOT_SATISFIED', reason: waiting.map(item => `${item.key}：${item.reason}`).join('；'), waitingFor: waiting }
      const waitingAfter = []
      for (const predecessor of ticket.after ?? []) {
        const state = resolve(predecessor)
        if (state?.state !== 'result-ready') waitingAfter.push({ key: predecessor, kind: 'owner-sequence', status: state?.state ?? 'unknown', reason: `准备接手 ${predecessor}，但尚未取得该前置的可用完成结果（当前：${state?.state ?? '不在安排内'}）` })
      }
      if (waitingAfter.length > 0) return { state: 'waiting-prerequisite', allowed: false, code: 'WAITING_OWNER_SEQUENCE', reason: waitingAfter.map(item => item.reason).join('；'), waitingFor: waitingAfter }
      return { state: 'dispatchable', allowed: true, code: 'READY', reason: '独立条件已满足，可与其他就绪单并行派发。' }
    }
    let outcome = evaluate()
    if (outcome.state === 'dispatchable' && throttled && ticket.kind !== 'rework') outcome = { state: 'throttled-new', allowed: false, code: 'REWORK_BACKLOG', reason: `仓内已有 ${backlogCount} 项未完成返修（阈值 ${threshold}），暂缓派发新单；在跑任务、返修和合规续做不受影响。` }
    const evaluated = { ...base, ...outcome }
    inProgress.delete(key); evalByKey.set(key, evaluated); return evaluated
  }
  const tickets = arrangement.tickets.map(ticket => resolve(ticket.key))
  const dispatchable = tickets.filter(ticket => ticket.allowed).sort((a, b) => (b.priority - a.priority) || (a.sequence - b.sequence)).map(ticket => ticket.key)
  return {
    ...arrangement,
    evaluatedAt: now, tickets, dispatchable,
    backlog: { count: backlogCount, threshold, throttled, enabled: policy.throttleNewOnBacklog },
    counts: {
      total: tickets.length, dispatchable: dispatchable.length,
      waiting: tickets.filter(t => t.state === 'waiting-prerequisite' || t.state === 'throttled-new' || t.state === 'not-ready' || t.state === 'owner-held').length,
      running: tickets.filter(t => t.state === 'running').length,
      resultReady: tickets.filter(t => t.state === 'result-ready').length,
      summary: tickets.filter(t => t.state === 'summary-rollup-only').length,
    },
  }
}

/** Scheduler seam: only narrow hard holds. Existing scheduler gates resume/authorization/capacity unchanged. */
export function arrangementHoldOfEntry(evaluation, entry, execution = null) {
  if (!evaluation || !entry?.key) return null
  const ticket = (evaluation.tickets ?? []).find(item => item.key === entry.key)
  if (!ticket) return null
  const hold = (reason, code = ticket.code, detail = ticket.reason) => ({ reason, code, detail, ...(ticket.waitingFor?.length ? { waitingFor: ticket.waitingFor } : {}) })
  if (ticket.state === 'summary-rollup-only') return { reason: 'summary-rollup-only', code: ticket.code, detail: ticket.reason }
  if (ticket.state === 'excluded') return { reason: 'owner-excluded', code: ticket.code, detail: ticket.reason }
  if (ticket.state === 'owner-held') return { reason: 'owner-held', code: ticket.code, detail: ticket.reason }
  if (ticket.state === 'throttled-new') return { reason: 'rework-backlog', code: ticket.code, detail: ticket.reason }
  if (ticket.state === 'waiting-prerequisite' && !execution) return { reason: 'arrangement-prerequisite', code: ticket.code, detail: ticket.reason, waitingFor: ticket.waitingFor }
  if (ticket.state === 'cancelled') return hold('ticket-cancelled')
  if (ticket.state === 'blocked') return hold('arrangement-blocked')
  if (ticket.state === 'not-ready') return hold('arrangement-not-ready')
  // Existing native rounds are owned by the scheduler's own resume/held-seat gates.
  if (['running', 'result-ready', 'result-incomplete'].includes(ticket.state)) return execution ? null : hold('arrangement-unverified', 'ARRANGEMENT_STATE_UNVERIFIED', '负责人安排缺少与状态对应的真实执行记录，暂不派发（失败关闭）。')
  if (ticket.state === 'dispatchable' && ticket.allowed === true) return null
  // Unknown or structurally inconsistent states fail closed instead of falling through to native dispatch.
  return hold('arrangement-unverified', 'ARRANGEMENT_STATE_UNVERIFIED', '负责人安排状态无法核实，暂不派发（失败关闭）。')
}

function labelOf(state) {
  return ({
    dispatchable: '待派发', running: '执行中', 'result-ready': '已有实际结果', 'result-incomplete': '结果不完整/待核实',
    'waiting-prerequisite': '等待前置', 'throttled-new': '积压返修缓派新单', 'owner-held': '负责人暂缓',
    'not-ready': '基础条件未满足', blocked: '待核实阻塞', cancelled: '已取消', excluded: '未纳入安排',
    'summary-rollup-only': '仅汇总不执行', unarranged: '新发现未安排',
  })[state] ?? state
}

/** Manager/owner read-only roll-up from persisted child evidence. Summary itself can never be a result. */
export function buildOwnerSummaryReport({ arrangement, evaluation = null, intakeStore = null, executionStore = null, reworkStore = null, now = new Date().toISOString(), resultOf = null } = {}) {
  const evaluated = evaluation ?? evaluateOwnerArrangement({ arrangement, intakeStore, executionStore, reworkStore, now })
  const children = []
  for (const ticket of evaluated.tickets) {
    if (ticket.key === arrangement.rootKey) continue
    let result = ticket.result ?? null
    if (result && typeof resultOf === 'function') { try { result = resultOf(ticket, result) ?? result } catch { /* read-only resolver must not hide stored evidence */ } }
    children.push({
      key: ticket.key, title: ticket.title, repoKey: ticket.repoKey, number: ticket.number, role: ticket.role, summary: ticket.summary,
      executable: ticket.executable, included: ticket.included, kind: ticket.kind, parentKey: ticket.parentKey, priority: ticket.priority, sequence: ticket.sequence,
      after: [...ticket.after], state: ticket.state, stateLabel: labelOf(ticket.state),
      gate: { allowed: ticket.allowed, code: ticket.code, reason: ticket.reason }, waitingFor: ticket.waitingFor ?? [],
      execution: ticket.execution ?? null, result: ticket.state === 'result-ready' ? result : null,
      ...(ticket.sharedDelivery ? { sharedDelivery: ticket.sharedDelivery } : {}),
      ...(ticket.noWorktree === true ? { noWorktree: true } : {}),
      advice: (evaluated.advice ?? []).filter(item => item.ticketKey === ticket.key).map(item => ({ id: item.id, kind: item.kind, status: item.status, note: item.note, authorSessionId: item.authorSessionId })),
    })
  }
  // Existing plan children not yet included in the arrangement are visible gaps, never silently omitted.
  const lookup = planLookup(intakeStore)
  const arranged = new Set(evaluated.tickets.map(ticket => ticket.key))
  if (lookup) {
    for (const [key, { item }] of lookup) {
      if (arranged.has(key) || key === arrangement.rootKey || arrangement.repoKey !== item.repoKey) continue
      if (item.iterationKey && item.iterationKey !== arrangement.rootKey) continue
      if (!item.iterationKey && item.parentKey && item.parentKey !== arrangement.rootKey) continue
      if (!item.included || item.cancelled || item.role === 'gap' || item.role === 'evidence' || item.role === 'root') continue
      children.push({ key, title: item.title ?? null, repoKey: item.repoKey ?? null, number: item.number ?? null, role: item.summary ? 'summary' : 'child', summary: item.summary === true,
        executable: item.summary !== true, included: false, kind: 'child', parentKey: item.parentKey ?? arrangement.rootKey, priority: 0, sequence: children.length, after: [],
        state: 'unarranged', stateLabel: labelOf('unarranged'), gate: { allowed: false, code: 'UNARRANGED_CHILD', reason: '已在原单范围内但未纳入当前负责人安排，需核实是否追加安排。' }, waitingFor: [], execution: null, result: null, advice: [] })
    }
  }
  const counts = {
    total: children.length,
    resultReady: children.filter(c => c.state === 'result-ready').length,
    running: children.filter(c => c.state === 'running').length,
    dispatchable: children.filter(c => c.state === 'dispatchable').length,
    waiting: children.filter(c => c.state === 'waiting-prerequisite').length,
    throttled: children.filter(c => c.state === 'throttled-new').length,
    blocked: children.filter(c => ['blocked', 'not-ready', 'result-incomplete', 'owner-held', 'excluded'].includes(c.state)).length,
    summaryOnly: children.filter(c => c.state === 'summary-rollup-only').length,
    cancelled: children.filter(c => c.state === 'cancelled').length,
    unarranged: children.filter(c => c.state === 'unarranged').length,
    pending: children.filter(c => c.state !== 'result-ready' && c.state !== 'cancelled').length,
  }
  const summaryKey = arrangement.rootKey
  const rootExecution = typeof executionStore?.getByIssue === 'function' ? executionStore.getByIssue(arrangement.repoKey, parseKey(summaryKey)?.number) : null
  const complete = children.length > 0 && counts.pending === 0 && counts.cancelled === 0
  return {
    arrangementId: arrangement.id, revision: arrangement.revision, spaceId: arrangement.spaceId, repoKey: arrangement.repoKey,
    assignedKey: summaryKey, rootKey: summaryKey, title: arrangement.rootTitle ?? null,
    summary: true, role: 'summary', executable: false, executionAllowed: false, executionCode: 'SUMMARY_NOT_EXECUTABLE',
    ownerId: arrangement.ownerId ?? null, ownerSessionId: arrangement.ownerSessionId ?? null, managerSessionId: arrangement.managerSessionId ?? null,
    summaryExecutionIgnored: Boolean(rootExecution), summaryExecutionId: rootExecution?.id ?? null,
    evaluatedAt: evaluated.evaluatedAt, backlog: evaluated.backlog, counts, complete,
    children, pendingKeys: children.filter(c => c.state !== 'result-ready' && c.state !== 'cancelled').map(c => c.key),
    missingKeys: children.filter(c => ['unarranged', 'blocked', 'result-incomplete', 'not-ready'].includes(c.state)).map(c => c.key),
    policy: arrangement.policy,
  }
}
