// Pure aggregation of approval statistics from native session events (#112 / M6).
// No persistence, no listener and no separate per-approval audit: callers pass
// events already present in DSH native session logs (tool/call, PTC dispatch
// events, approval/asked + approval/decided). This module never grants anything.
import { HISTORY_RETENTION_DAYS, HISTORY_RETENTION_MS } from '../retention.js'
import { classifyToolCall } from './parse.js'

export { HISTORY_RETENTION_DAYS, HISTORY_RETENTION_MS }

const DAY = 24 * 60 * 60 * 1000
export const APPROVAL_STATS_WINDOWS = Object.freeze({ '24h': DAY, '7d': 7 * DAY, '30d': HISTORY_RETENTION_MS })
export const APPROVAL_STATS_WINDOW_MS = APPROVAL_STATS_WINDOWS
export const DEFAULT_APPROVAL_STATS_WINDOW = '7d'
export const DEFAULT_APPROVAL_STATS_SORT = 'usage'
export const APPROVAL_STATS_SORTS = Object.freeze(['usage', 'approvals', 'recent'])

const OUTCOME_KEYS = {
  'allowed-once': 'allowedOnce',
  'rejected': 'rejected',
  'cancelled': 'cancelled',
  'unavailable': 'unavailable',
}

const PARSE_STATUS_KEYS = ['simple', 'compound', 'ambiguous']
const IGNORED_KEYS = ['tooLong', 'sensitive', 'unparseable', 'empty', 'container', 'untimed']
const REASON_KEYS = { 'too-long': 'tooLong', 'sensitive': 'sensitive', 'unparseable': 'unparseable', 'empty': 'empty', 'container': 'container' }

export const UNOBSERVABLE_ITEMS = Object.freeze([
  { id: 'answerer-kind', summary: '原生事件无法区分人工确认、自动应答、授权模型或完全授权；“审批请求”只按 approval/asked 计数，不代表一定由真人作出决定。' },
  { id: 'silent-allow', summary: '未触发审批而直接放行的调用不产生审批决定；“允许”只统计 approval/decided = allowed-once，不把普通执行算作被批准。' },
  { id: 'direct-deny-reason', summary: '未经过审批服务的直接拦截（如策略禁止）不在 approval/* 中；本统计不从工具输出推断拒绝原因。' },
  { id: 'outside-visible-sessions', summary: '只统计 sessionController.list 当前可见且 events 可读的原生会话；不可见、已删除或读取失败的会话不补齐。' },
  { id: 'command-arguments', summary: '按命令与子命令聚合，仅保留不含参数值的选项名形态；不记录参数值或原始输出，不能据此还原完整参数匹配范围。' },
  { id: 'approval-reason', summary: '不统计 approval/asked 的 reason 文本（可能含敏感信息或自由文本）。' },
])

export function normalizeApprovalStatsOptions({ window: windowKey = DEFAULT_APPROVAL_STATS_WINDOW, sort = DEFAULT_APPROVAL_STATS_SORT, nowMs = Date.now() } = {}) {
  if (typeof windowKey !== 'string' || !Object.prototype.hasOwnProperty.call(APPROVAL_STATS_WINDOWS, windowKey)) {
    throw new TypeError('approval stats window must be one of 24h, 7d, 30d')
  }
  if (!APPROVAL_STATS_SORTS.includes(sort)) throw new TypeError('approval stats sort must be one of usage, approvals, recent')
  if (!Number.isFinite(nowMs)) throw new TypeError('approval stats nowMs must be a finite epoch millisecond value')
  return { window: windowKey, sort, nowMs, windowMs: APPROVAL_STATS_WINDOWS[windowKey] }
}

function emptyOutcomes() {
  return { asked: 0, allowedOnce: 0, rejected: 0, cancelled: 0, unavailable: 0, pending: 0, unknown: 0 }
}

function addOutcomes(target, source) {
  for (const key of Object.keys(target)) target[key] += source[key] ?? 0
  return target
}

function countOutcome(target, outcome) {
  if (outcome === null || outcome === undefined) target.pending += 1
  else if (OUTCOME_KEYS[outcome]) target[OUTCOME_KEYS[outcome]] += 1
  else target.unknown += 1
}

function iso(ms) { return Number.isFinite(ms) ? new Date(ms).toISOString() : null }
function maxTime(a, b) { return Math.max(Number.isFinite(a) ? a : -Infinity, Number.isFinite(b) ? b : -Infinity) }
function finiteOrNull(value) { return Number.isFinite(value) ? value : null }

function normalizeAdded(added) {
  if (added === undefined || added === null) return { kind: 'none' }
  if (typeof added === 'function') return { kind: 'predicate', predicate: added }
  if (added instanceof Set) return { kind: 'set', set: added }
  if (Array.isArray(added)) return { kind: 'set', set: new Set(added.filter(item => typeof item === 'string')) }
  throw new TypeError('approval stats added must be an array, Set or predicate')
}

function parseArguments(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value
  if (typeof value === 'string') {
    try { const parsed = JSON.parse(value); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null } catch { return null }
  }
  return null
}

function createRow(classification) {
  return {
    key: classification.groupKey,
    command: classification.command,
    subcommand: classification.subcommand,
    kind: classification.kind,
    uses: 0,
    eligibleUses: 0,
    nonEligibleUses: 0,
    firstUsedAt: null,
    lastUsedAt: null,
    lastApprovalAt: null,
    approvals: emptyOutcomes(),
    parseStatuses: { simple: 0, compound: 0, ambiguous: 0 },
    reasonCounts: new Map(),
    variants: new Map(),
    added: null,
  }
}

function recordReasons(map, reason) {
  const key = reason ?? 'ambiguous'
  map.set(key, (map.get(key) ?? 0) + 1)
}

function topReason(map) {
  let best = null
  for (const [key, count] of map) {
    if (best === null || count > best.count || (count === best.count && key.localeCompare(best.key) < 0)) best = { key, count }
  }
  return best?.key ?? null
}

function ensureVariant(row, classification) {
  const key = classification.shape + '\u0000' + classification.parseStatus
  let variant = row.variants.get(key)
  if (!variant) {
    variant = {
      shape: classification.shape,
      parseStatus: classification.parseStatus,
      uses: 0,
      eligibleUses: 0,
      nonEligibleUses: 0,
      lastUsedAt: null,
      lastApprovalAt: null,
      approvals: emptyOutcomes(),
      reasonCounts: new Map(),
    }
    row.variants.set(key, variant)
  }
  return variant
}

function addUsage(row, classification, time) {
  row.uses += 1
  row.firstUsedAt = Number.isFinite(row.firstUsedAt) ? Math.min(row.firstUsedAt, time) : time
  row.lastUsedAt = maxTime(row.lastUsedAt, time)
  if (row.parseStatuses[classification.parseStatus] !== undefined) row.parseStatuses[classification.parseStatus] += 1
  const variant = ensureVariant(row, classification)
  variant.uses += 1
  variant.lastUsedAt = maxTime(variant.lastUsedAt, time)
  if (classification.quickAddEligible) {
    row.eligibleUses += 1
    variant.eligibleUses += 1
  } else {
    row.nonEligibleUses += 1
    variant.nonEligibleUses += 1
    recordReasons(row.reasonCounts, classification.quickAddReason)
    recordReasons(variant.reasonCounts, classification.quickAddReason)
  }
}

function addApproval(row, classification, askedTime, outcome) {
  row.approvals.asked += 1
  countOutcome(row.approvals, outcome)
  row.lastApprovalAt = maxTime(row.lastApprovalAt, askedTime)
  const variant = ensureVariant(row, classification)
  variant.approvals.asked += 1
  countOutcome(variant.approvals, outcome)
  variant.lastApprovalAt = maxTime(variant.lastApprovalAt, askedTime)
}

function finalizeOutcomes(outcomes, lastAt) {
  return { ...outcomes, lastAt: iso(lastAt) }
}

function finalizeRow(row) {
  const variants = [...row.variants.values()].map(variant => ({
    shape: variant.shape,
    parseStatus: variant.parseStatus,
    uses: variant.uses,
    approvals: finalizeOutcomes(variant.approvals, variant.lastApprovalAt),
    quickAdd: {
      eligible: variant.uses > 0 && variant.nonEligibleUses === 0,
      reason: variant.uses > 0 && variant.nonEligibleUses === 0 ? null : (topReason(variant.reasonCounts) ?? 'no-usage'),
    },
    lastUsedAt: iso(variant.lastUsedAt),
  })).sort((a, b) => b.uses - a.uses || a.shape.localeCompare(b.shape) || a.parseStatus.localeCompare(b.parseStatus))
  const eligible = row.uses > 0 && row.nonEligibleUses === 0
  return {
    key: row.key,
    command: row.command,
    subcommand: row.subcommand,
    kind: row.kind,
    uses: row.uses,
    eligibleUses: row.eligibleUses,
    nonEligibleUses: row.nonEligibleUses,
    approvals: finalizeOutcomes(row.approvals, row.lastApprovalAt),
    firstUsedAt: iso(row.firstUsedAt),
    lastUsedAt: iso(row.lastUsedAt),
    lastApprovalAt: iso(row.lastApprovalAt),
    parseStatuses: { ...row.parseStatuses },
    quickAdd: {
      eligible,
      reason: eligible ? null : (row.uses > 0 ? (topReason(row.reasonCounts) ?? 'ambiguous') : 'no-usage'),
    },
    variants,
    added: row.added,
  }
}

function buildCommands(rows) {
  const order = []
  const byCommand = new Map()
  for (const raw of rows) {
    const identity = raw.kind + '\u0000' + raw.command
    let entry = byCommand.get(identity)
    if (!entry) {
      entry = {
        command: raw.command,
        kind: raw.kind,
        uses: 0,
        eligibleUses: 0,
        nonEligibleUses: 0,
        approvals: emptyOutcomes(),
        lastUsedAt: null,
        lastApprovalAt: null,
        subcommands: [],
      }
      byCommand.set(identity, entry)
      order.push(entry)
    }
    entry.uses += raw.uses
    entry.eligibleUses += raw.eligibleUses
    entry.nonEligibleUses += raw.nonEligibleUses
    addOutcomes(entry.approvals, raw.approvals)
    entry.lastUsedAt = maxTime(entry.lastUsedAt, raw.lastUsedAt)
    entry.lastApprovalAt = maxTime(entry.lastApprovalAt, raw.lastApprovalAt)
    entry.subcommands.push(finalizeRow(raw))
  }
  return order.map(entry => ({
    command: entry.command,
    kind: entry.kind,
    uses: entry.uses,
    eligibleUses: entry.eligibleUses,
    nonEligibleUses: entry.nonEligibleUses,
    approvals: finalizeOutcomes(entry.approvals, entry.lastApprovalAt),
    lastUsedAt: iso(entry.lastUsedAt),
    lastApprovalAt: iso(entry.lastApprovalAt),
    subcommands: entry.subcommands,
  }))
}

/**
 * Aggregate statistics over already-read native events.
 * @param {{sessions?: Array<{sessionId?: string, events?: object[]}>, window?: string, sort?: string, nowMs?: number, added?: Iterable<string>|Set<string>|((row: object) => boolean)|null}} input
 */
export function aggregateApprovalStats({ onUsage, sessions = [], window: windowKey = DEFAULT_APPROVAL_STATS_WINDOW, sort = DEFAULT_APPROVAL_STATS_SORT, nowMs = Date.now(), added = null } = {}) {
  const normalized = normalizeApprovalStatsOptions({ window: windowKey, sort, nowMs })
  const addedInfo = normalizeAdded(added)
  const windowMs = normalized.windowMs
  const windowStart = nowMs - windowMs
  const inWindow = time => Number.isFinite(time) && time <= nowMs && nowMs - time <= windowMs
  const rowsByKey = new Map()
  const ignored = Object.fromEntries(IGNORED_KEYS.map(key => [key, 0]))
  const ignoredApprovals = emptyOutcomes()
  const unattributedApprovals = emptyOutcomes()
  let orphanDecided = 0
  const sessionList = Array.isArray(sessions) ? sessions : []

  const rowIdentity = classification => classification.kind + '\u0000' + classification.groupKey
  const rowFor = classification => {
    const identity = rowIdentity(classification)
    let row = rowsByKey.get(identity)
    if (!row) { row = createRow(classification); rowsByKey.set(identity, row) }
    return row
  }

  for (const session of sessionList) {
    const events = Array.isArray(session?.events) ? session.events : []
    const callInfo = new Map()
    const askedEvents = new Map()
    const decidedEvents = new Map()
    const decidedIds = new Set()
    const seenNestedUsage = new Set()

    const classifyInto = (callId, toolName, rawArgs, time) => {
      const args = parseArguments(rawArgs)
      const classification = classifyToolCall(toolName, args)
      if (args && inWindow(time) && classification.quickAddEligible && (toolName === 'bash' || toolName === classification.command)) onUsage?.(classification, args, session.sessionId)
      const info = { callId, toolName, time, classification, inWindow: inWindow(time) }
      callInfo.set(callId, info)
      return info
    }

    for (const event of events) {
      if (!event || typeof event !== 'object') continue
      const data = event.data && typeof event.data === 'object' ? event.data : {}
      if (event.type === 'tool/call') {
        if (typeof data.callId !== 'string' || data.callId === '') continue
        const info = classifyInto(data.callId, data.name, data.arguments, event.time)
        if (!Number.isFinite(event.time)) { if (info.classification.counted) ignored.untimed += 1; continue }
        if (!info.inWindow) continue
        if (!info.classification.counted) {
          const key = REASON_KEYS[info.classification.reason] ?? 'unparseable'
          ignored[key] += 1
          continue
        }
        addUsage(rowFor(info.classification), info.classification, event.time)
      } else if (event.type === 'tool/ptc-dispatch-start') {
        if (typeof data.subCallId !== 'string' || data.subCallId === '') continue
        if (seenNestedUsage.has(data.subCallId)) continue
        seenNestedUsage.add(data.subCallId)
        const info = classifyInto(data.subCallId, data.name, data.arguments, event.time)
        if (!Number.isFinite(event.time)) { if (info.classification.counted) ignored.untimed += 1; continue }
        if (!info.inWindow) continue
        if (!info.classification.counted) {
          const key = REASON_KEYS[info.classification.reason] ?? 'unparseable'
          ignored[key] += 1
          continue
        }
        addUsage(rowFor(info.classification), info.classification, event.time)
      } else if (event.type === 'tool/ptc-dispatch') {
        if (typeof data.subCallId !== 'string' || data.subCallId === '') continue
        if (seenNestedUsage.has(data.subCallId)) continue
        seenNestedUsage.add(data.subCallId)
        const info = classifyInto(data.subCallId, data.name, data.arguments, event.time)
        if (!Number.isFinite(event.time)) { if (info.classification.counted) ignored.untimed += 1; continue }
        if (!info.inWindow) continue
        if (!info.classification.counted) {
          const key = REASON_KEYS[info.classification.reason] ?? 'unparseable'
          ignored[key] += 1
          continue
        }
        addUsage(rowFor(info.classification), info.classification, event.time)
      } else if (event.type === 'approval/asked') {
        const id = typeof data.id === 'string' && data.id !== '' ? data.id : null
        if (id === null) continue
        if (!askedEvents.has(id)) askedEvents.set(id, { id, toolName: data.toolName, callId: typeof data.callId === 'string' ? data.callId : null, time: event.time })
      } else if (event.type === 'approval/decided') {
        const id = typeof data.id === 'string' && data.id !== '' ? data.id : null
        if (id === null) continue
        decidedEvents.set(id, { outcome: data.outcome ?? null, time: event.time })
        decidedIds.add(id)
      }
    }

    for (const [id, decision] of decidedEvents) if (!askedEvents.has(id) && inWindow(decision.time)) orphanDecided += 1

    for (const approval of askedEvents.values()) {
      if (!inWindow(approval.time)) continue
      const decision = decidedEvents.get(approval.id) ?? null
      const outcome = decision?.outcome ?? null
      const info = approval.callId ? callInfo.get(approval.callId) : null
      if (!info) {
        unattributedApprovals.asked += 1
        countOutcome(unattributedApprovals, outcome)
        continue
      }
      if (!info.classification.counted) {
        ignoredApprovals.asked += 1
        countOutcome(ignoredApprovals, outcome)
        continue
      }
      addApproval(rowFor(info.classification), info.classification, approval.time, outcome)
    }
  }

  const rows = [...rowsByKey.values()]
  for (const row of rows) {
    if (addedInfo.kind === 'set') row.added = addedInfo.set.has(row.key)
    else if (addedInfo.kind === 'predicate') row.added = Boolean(addedInfo.predicate({ key: row.key, command: row.command, subcommand: row.subcommand, kind: row.kind, uses: row.uses, approvals: { ...row.approvals } }))
    else row.added = null
  }
  const hasAdded = addedInfo.kind !== 'none'
  const recentTime = row => Number.isFinite(row.lastUsedAt) ? row.lastUsedAt : (Number.isFinite(row.lastApprovalAt) ? row.lastApprovalAt : -Infinity)
  const sorted = rows.sort((a, b) => {
    if (hasAdded && a.added !== b.added) return a.added ? 1 : -1
    const tie = a.key.localeCompare(b.key) || a.kind.localeCompare(b.kind)
    if (sort === 'usage') return b.uses - a.uses || b.approvals.asked - a.approvals.asked || recentTime(b) - recentTime(a) || tie
    if (sort === 'approvals') return b.approvals.asked - a.approvals.asked || b.uses - a.uses || recentTime(b) - recentTime(a) || tie
    return recentTime(b) - recentTime(a) || b.uses - a.uses || b.approvals.asked - a.approvals.asked || tie
  })
  const commands = buildCommands(sorted)
  const finalized = sorted.map(finalizeRow)
  const totals = {
    uses: 0,
    eligibleUses: 0,
    nonEligibleUses: 0,
    groups: finalized.length,
    commands: commands.length,
    approvals: emptyOutcomes(),
    ignored,
    ignoredApprovals,
    unattributedApprovals,
    orphanDecided,
  }
  for (const row of finalized) {
    totals.uses += row.uses
    totals.eligibleUses += row.eligibleUses
    totals.nonEligibleUses += row.nonEligibleUses
    addOutcomes(totals.approvals, row.approvals)
  }

  return {
    version: 1,
    readOnly: true,
    authorizes: false,
    window: normalized.window,
    windowMs,
    windowStart: iso(windowStart),
    generatedAt: iso(nowMs),
    sort,
    totals,
    groups: finalized,
    commands,
    sessions: { listed: sessionList.length, candidate: sessionList.length, read: sessionList.length, skippedOutsideWindow: 0, failed: 0, truncated: false },
    sources: [],
    observability: {
      source: 'native-session-events',
      scope: '仅统计 sessionController.list 可见的原生会话日志；未另建逐次审批审计。',
      complete: true,
      unobservable: UNOBSERVABLE_ITEMS.map(item => ({ ...item })),
    },
  }
}
