// Ghost Hive inbox derivation (T45 / Q41,73-76).
//
// Pure, read-only projection like the board and the task detail: the inbox
// NEVER persists its own event stream. 全部动态 / 待我处理 / 重要变化 / 交付 /
// 系统 read the SAME derived events (one lane per event); the default order is
// reverse chronological. Every event comes from saved managed-task records and
// native receipts (intake activity, execution seats/deliveries, recorded issue
// state). Routine dynamics (takeover, progress query) stay silent (普通进展不打
// 扰); major/action events carry 原预期/变化/行动/证据 and drive proactive DSH
// reminders whose delivery state lives in the reminder ledger (never a second
// task store).
import { deriveIssueEvents, preparationFailure, majorFactsOf, supervisionEvents, REMINDER_LANES } from './events.js'
import { trustedScopeOf, assertRepoSettledScope, assertCompletePlan, planFingerprintOf } from './main-settle.js'
import { finalCandidateGate } from './final-candidate.js'
import { allSpaceRepos, repositoryKey } from './multi-repo.js'
import { buildTimelines } from './timeline.js'
import { HISTORY_RETENTION_MS, filterHistoryEvents, isHistoryExpired } from './retention.js'
import { discoveryEvents } from './discover/index.js'

export const INBOX_FILTERS = ['all', 'action', 'major', 'delivery', 'system']

function reminderView(reminder) {
  if (!reminder) return null
  return {
    id: reminder.id,
    status: reminder.status,
    firstAlertAt: reminder.firstAlertAt ?? null,
    deliveredAt: reminder.deliveredAt ?? null,
    attempts: reminder.attempts ?? 0,
    error: reminder.error ?? null,
  }
}

/**
 * Public view of ONE timed rule occurrence. Both the inbox projection and the
 * Automation Remote endpoint return this exact shape: the optional native
 * notice state is nested under `notice`, and the occurrence keeps its own
 * interval snapshot so deleting a rule never erases historical meaning.
 */
export function ruleDeliveryView(row) {
  const mode = row.mode === 'wake' ? 'wake' : 'reminder'
  const targetKind = mode === 'wake' ? (row.targetKind === 'role' ? 'role' : 'session') : null
  const event = row.ruleType === 'event' || row.kind === 'event'
  const wake = row.deliveryMode === 'wake'
  return {
    id: row.id, ruleId: row.ruleId ?? null, ruleType: event ? 'event' : 'timed', kind: row.kind ?? null, intervalMinutes: row.intervalMinutes ?? null,
    title: row.title ?? '', message: row.message ?? '',
    deliveryMode: wake ? 'wake' : 'notice',
    ...(event ? { eventId: row.eventId ?? null, eventKind: row.eventKind ?? null, issueKey: row.issueKey ?? null, eventSummary: row.eventSummary ?? '', eventAt: row.eventAt ?? null } : {}),
    scheduledAt: row.scheduledAt ?? null, triggeredAt: row.triggeredAt ?? null, deliveredAt: row.deliveredAt ?? null,
    status: row.status ?? 'delivered', mode, spaceId: row.spaceId ?? null,
    targetKind: event ? row.targetKind ?? (wake ? 'session' : row.spaceId ? 'manager' : null) : targetKind,
    ...(event ? { resolvedSessionId: row.sessionId ?? null } : {}),
    targetRole: event || targetKind === 'role' ? (row.targetRole ?? null) : null,
    targetRepoKey: event || targetKind === 'role' ? (row.targetRepoKey ?? null) : null,
    targetTicket: event || targetKind === 'role' ? (row.targetTicket ?? null) : null,
    targetSessionId: mode === 'wake' ? (row.targetSessionId ?? row.sessionId ?? null) : null,
    notice: {
      status: row.noticeStatus ?? 'not-requested',
      deliveredAt: row.noticeDeliveredAt ?? null,
      error: row.noticeError ?? null,
      ...(wake || row.noticeErrorCode ? { errorCode: row.noticeErrorCode ?? null, note: row.noticeDeliveredNote ?? null } : {}),
    },
    // A native prompt receipt proves inbox admission only. `taskCompletion`
    // stays unknown: this ledger never records model work as completed.
    wake: mode === 'wake' ? {
      status: row.wakeStatus ?? 'unverified',
      sessionId: row.targetSessionId ?? row.sessionId ?? null,
      receiptAt: row.wakeAcceptedAt ?? null,
      error: row.wakeError ?? null,
      evidence: row.wakeEvidence ?? null,
      taskCompletion: 'unknown',
    } : null,
    ...(wake ? {
      targetSessionId: row.targetSessionId ?? row.sessionId ?? null,
      prompt: row.prompt ?? null,
      work: {
        status: row.workStatus ?? 'not-started',
        startedAt: row.workStartedAt ?? null,
        completedAt: row.workCompletedAt ?? null,
        checkedAt: row.workCheckedAt ?? null,
        turn: row.workTurn ?? null,
        endSeq: row.workEndSeq ?? null,
        endKind: row.workEndKind ?? null,
        error: row.workError ?? null,
      },
    } : {}),
  }
}

function pendingAction(record, execution, { id, at, type, major }) {
  return {
    id,
    at: typeof at === 'string' && at !== '' ? at : null,
    lane: 'action',
    current: true,
    type,
    issueKey: record.repoKey + '#' + record.number,
    repoKey: record.repoKey,
    number: record.number,
    spaceId: record.spaceId ?? null,
    spaceName: record.spaceName ?? null,
    title: record.title ?? null,
    url: record.url ?? null,
    sessionId: execution?.sessionId ?? null,
    model: null,
    major: major ?? null,
  }
}

function deliveryFacts(type, delivery, execution) {
  return majorFactsOf({
    lane: 'action', type, at: delivery?.requestedAt ?? execution?.updatedAt ?? null,
    evidence: { deliveryId: delivery?.id ?? null, error: delivery?.error ?? null },
    sessionId: execution?.sessionId ?? null,
  })
}

/**
 * Current pending work, projected independently of the history horizon. An
 * expired action event must not remove the actionable entry: the task is still
 * unresolved in its current execution state. Rows keep the REAL task identity
 * and the ORIGINAL evidence time (never a fabricated 'today'), carry stable ids
 * shared with their historical event, and are never fed to the reminder scan.
 */
export function projectPendingActions({ intakes = [], executions = [] } = {}) {
  const recordByKey = new Map(intakes.map(record => [record.repoKey + '#' + record.number, record]))
  const items = []
  for (const execution of executions) {
    const record = recordByKey.get(String(execution?.issueKey))
    if (!record) continue
    if (record.scope?.state === 'cancelled') continue
    if (record.parentKey && recordByKey.get(record.parentKey)?.scope?.state === 'cancelled') continue
    const key = record.repoKey + '#' + record.number
    const failure = preparationFailure(record, execution)
    if (failure) items.push({ ...pendingAction(record, execution, { ...failure, type: 'preparation-failed' }), code: failure.code })
    for (const delivery of Array.isArray(execution.deliveries) ? execution.deliveries : []) {
      if (delivery?.status === 'unknown') {
        items.push(pendingAction(record, execution, { id: key + '/delivery/' + delivery.id, at: delivery.requestedAt ?? execution.updatedAt, type: 'delivery-unknown', major: deliveryFacts('delivery-unknown', delivery, execution) }))
      } else if (delivery?.status === 'rejected') {
        items.push(pendingAction(record, execution, { id: key + '/delivery/' + delivery.id, at: delivery.requestedAt ?? execution.updatedAt, type: 'delivery-rejected', major: deliveryFacts('delivery-rejected', delivery, execution) }))
      }
    }
    if (execution.autoResendBlocked === true) {
      items.push(pendingAction(record, execution, {
        id: key + '/auto-resend-blocked', at: execution.updatedAt, type: 'auto-resend-blocked',
        major: majorFactsOf({ lane: 'action', type: 'auto-resend-blocked', at: execution.updatedAt, sessionId: execution.sessionId ?? null }),
      }))
    }
    const seat = execution.seats?.at(-1) ?? null
    if (execution.status === 'waiting-input' && seat?.status === 'held') {
      items.push(pendingAction(record, execution, {
        id: key + '/seat/' + seat.id + '/held', at: seat.acquiredAt, type: 'seat-held',
        major: {
          expectation: '派发的执行回合可自行完成或等待答复',
          change: '原生执行会话正在等待人工输入',
          action: '打开任务详情，在该执行会话中答复后继续',
          evidence: ['acquiredAt=' + (seat.acquiredAt ?? '未知'), '名额 ' + (seat.slotId ?? '未知'), ...(seat.deliveryId ? ['回执 ' + seat.deliveryId] : [])],
        },
      }))
    }
  }
  const unique = new Map()
  for (const item of items) if (!unique.has(item.id)) unique.set(item.id, item)
  return [...unique.values()].sort((a, b) => {
    const byAt = String(b.at ?? '').localeCompare(String(a.at ?? ''))
    return byAt !== 0 ? byAt : String(a.id).localeCompare(String(b.id))
  })
}

function workRecordCompleted(record) {
  return {
    title: record.title ?? null,
    summary: record.summary ?? null,
    tradeoffs: Array.isArray(record.tradeoffs) ? [...record.tradeoffs] : [],
    version: record.version ? structuredClone(record.version) : null,
    verification: structuredClone(record.verification ?? []),
    evidence: structuredClone(record.evidence ?? []),
  }
}

/**
 * Current user-pending work-record gaps join the SAME inbox projection as
 * other actionable rows. They are durable until the underlying record changes;
 * a decision here never releases a prohibition or retries a write by itself.
 */
export function projectWorkRecordGaps({ workRecords = [], intakes = [] } = {}) {
  const intakeByKey = new Map(intakes.map(record => [record.repoKey + '#' + record.number, record]))
  const items = []
  for (const record of Array.isArray(workRecords) ? workRecords : []) {
    if (!record || !['prohibited', 'needs-decision'].includes(record.status) || !record.gap) continue
    const issueKey = record.issueKey
    if (typeof issueKey !== 'string' || typeof record.workKey !== 'string') continue
    const intake = intakeByKey.get(issueKey) ?? null
    const completed = workRecordCompleted(record)
    const version = [record.version?.branch, record.version?.commit, record.version?.label].filter(Boolean).join(' · ')
    const evidence = [
      '缺口 ' + record.gap.code,
      '记录 ' + record.workKey + ' · ' + record.status,
      '已完成：' + (record.title ?? issueKey),
    ]
    if (record.summary) evidence.push('摘要：' + record.summary)
    if (version) evidence.push('版本：' + version)
    if (record.verification?.length) evidence.push('验证：' + record.verification.map(entry => (entry.command ? entry.command + ' → ' : '') + entry.result).join('；'))
    items.push({
      id: issueKey + '/work-record/' + record.workKey,
      at: record.updatedAt ?? record.createdAt ?? null,
      lane: 'action',
      current: true,
      type: 'work-record-gap',
      issueKey,
      repoKey: record.ref?.repoKey ?? intake?.repoKey ?? null,
      number: record.ref?.number ?? intake?.number ?? null,
      spaceId: record.spaceId ?? intake?.spaceId ?? null,
      spaceName: intake?.spaceName ?? null,
      title: record.title ?? intake?.title ?? null,
      url: record.ref?.url ?? intake?.url ?? null,
      sessionId: null,
      model: null,
      major: {
        expectation: '已完成的工作成果按有效权限留档到受管工单',
        change: '工作记录未写入（' + record.status + '）：' + record.gap.message,
        action: '集中处理此缺口或重新提交；待决不会自动绕过禁止、权限或不可用等待',
        evidence,
      },
      workRecord: {
        workKey: record.workKey,
        status: record.status,
        gap: { ...record.gap },
        completed,
      },
    })
  }
  return items.sort((a, b) => {
    const byAt = String(b.at ?? '').localeCompare(String(a.at ?? ''))
    return byAt !== 0 ? byAt : String(a.id).localeCompare(String(b.id))
  })
}

function evidenceLine(item) {
  if (item !== null && typeof item === 'object') {
    const exit = Number.isSafeInteger(item.exitCode) ? 'exit ' + item.exitCode : ''
    return [item.command, exit, item.summary].filter(Boolean).join(' · ')
  }
  return String(item ?? '')
}

function awaitingUserContract(exchange) {
  const contract = exchange?.contract
  const escalation = exchange?.escalation
  if (!contract || contract.scope === 'internal-implementation' || contract.status === 'implementation-only') return false
  if (!escalation || escalation.disposition !== 'user') return false
  if (exchange.dispute?.status === 'awaiting-user') return true
  return contract.status === 'pending' && (escalation.status === 'awaiting-user' || exchange.status === 'awaiting-user')
    && (contract.changesRequirements === true || contract.requiresUserDecision === true)
}

/**
 * User-visible pending rows for contract disputes that exceeded manager authority.
 * They reuse the inbox's current-action projection and stay read-only: the row has
 * no decision options, so neither a click nor a read can authorize a contract change.
 */
export function projectPendingUserDecisions({ exchanges = [], intakes = [], spaces = [] } = {}) {
  const bySpace = new Map((Array.isArray(spaces) ? spaces : []).map(space => [space.id, space]))
  const items = []
  for (const exchange of Array.isArray(exchanges) ? exchanges : []) {
    if (!awaitingUserContract(exchange)) continue
    if (bySpace.size > 0 && !bySpace.has(exchange.spaceId)) continue
    const match = String(exchange.ticket ?? '').match(/^([^/]+)\/([^#]+)#(\d+)$/)
    const ticket = match ? { owner: match[1].toLowerCase(), repo: match[2].toLowerCase(), number: Number(match[3]) } : null
    const record = ticket === null ? null : intakes.find(item => item && item.spaceId === exchange.spaceId
      && item.number === ticket.number
      && String(item.repoKey ?? '').toLowerCase().endsWith('/' + ticket.owner + '/' + ticket.repo)) ?? null
    const repoKey = record?.repoKey ?? (ticket ? 'github.com/' + ticket.owner + '/' + ticket.repo : 'unknown')
    const number = record?.number ?? ticket?.number ?? null
    const contract = exchange.contract
    const proposer = exchange.dispute?.positions?.proposer ?? {
      sessionId: exchange.originSessionId, role: exchange.originKind ?? 'executor',
      message: exchange.message, contract, evidence: exchange.evidence,
    }
    const responder = exchange.dispute?.positions?.responder ?? null
    const escalation = exchange.escalation
    const referral = exchange.dispute?.userReferral ?? null
    const evidence = []
    const proposalContract = proposer.contract ?? contract
    evidence.push('提案方 ' + (proposer.sessionId ?? '未知') + '（' + (proposer.role ?? '未知') + '）：'
      + (proposalContract.field ?? '未命名约定') + ' ' + (proposalContract.from ?? '未指定') + ' → ' + (proposalContract.to ?? '未指定'))
    if (proposalContract.reason) evidence.push('提案理由：' + proposalContract.reason)
    if (proposalContract.contractRef) evidence.push('提案公共依据：' + proposalContract.contractRef)
    if (proposer.message) evidence.push('提案说明：' + String(proposer.message).slice(0, 1000))
    for (const item of Array.isArray(proposer.evidence) ? proposer.evidence : []) evidence.push('提案方证据：' + evidenceLine(item))
    if (responder !== null) {
      evidence.push('接收方 ' + (responder.sessionId ?? '未知') + '（' + (responder.role ?? '未知') + '）：'
        + (responder.verdict ?? '未表态') + (responder.contractStatus ? ' · 契约结论 ' + responder.contractStatus : ''))
      if (responder.answer) evidence.push('接收方答复：' + String(responder.answer).slice(0, 1000))
      if (responder.contractRef) evidence.push('接收方公共依据：' + responder.contractRef)
      for (const item of Array.isArray(responder.evidence) ? responder.evidence : []) evidence.push('接收方证据：' + evidenceLine(item))
    }
    if (escalation?.reason === 'beyond-manager-authority') {
      const flags = []
      if (contract.changesRequirements === true) flags.push('提案要求改变原需求或验收范围')
      if (contract.requiresUserDecision === true) flags.push('提案标记需用户决定')
      if (responder?.requiresUserDecision === true || referral?.requiresUserDecision === true) flags.push('接收方标记需用户决定')
      const detail = referral?.basis ?? escalation.detail?.answer ?? contract.reason ?? '超出主管授权'
      evidence.push('越权原因（超出主管授权）：' + [detail, ...flags].filter(Boolean).join('；'))
    } else if (escalation?.reason === 'manager-referred-to-user') {
      evidence.push('越权原因（主管转交用户）：' + (referral?.basis ?? escalation.detail?.basis ?? '主管判断超出授权'))
    } else {
      evidence.push('交用户原因：' + (referral?.basis ?? escalation?.reason ?? '待用户决定'))
    }
    for (const item of Array.isArray(referral?.evidence) ? referral.evidence : []) evidence.push('主管转交依据：' + evidenceLine(item))
    const at = referral?.at ?? escalation?.at ?? escalation?.createdAt ?? exchange.updatedAt ?? exchange.createdAt ?? null
    items.push({
      id: 'exchange/' + exchange.spaceId + '/' + exchange.exchangeId + '/user-decision',
      at: typeof at === 'string' && at !== '' ? at : null,
      lane: 'action',
      current: true,
      type: 'contract-dispute-awaiting-user',
      issueKey: number !== null ? repoKey + '#' + number : String(exchange.ticket ?? exchange.exchangeId),
      repoKey,
      number,
      spaceId: exchange.spaceId ?? null,
      spaceName: bySpace.get(exchange.spaceId)?.name ?? record?.spaceName ?? exchange.spaceName ?? null,
      title: record?.title ?? ('契约分歧 · ' + (exchange.ticket ?? exchange.exchangeId)),
      url: record?.url ?? null,
      sessionId: referral?.bySessionId ?? proposer.sessionId ?? exchange.originSessionId ?? null,
      model: null,
      exchangeId: exchange.exchangeId,
      major: {
        expectation: '公共契约分歧由主管在授权内裁决；超出授权交用户决定',
        change: '契约分歧待用户决定：' + (contract.field ?? '未命名约定') + '（' + (contract.from ?? '未指定') + ' → ' + (contract.to ?? '未指定') + '）',
        action: '由用户作出业务决定；收件箱只展示双方依据与越权原因，不授予权限、不修改契约或原工单范围',
        evidence,
      },
    })
  }
  const unique = new Map()
  for (const item of items) if (!unique.has(item.id)) unique.set(item.id, item)
  return [...unique.values()].sort((a, b) => {
    const byAt = String(b.at ?? '').localeCompare(String(a.at ?? ''))
    return byAt !== 0 ? byAt : String(a.id).localeCompare(String(b.id))
  })
}

// 简单明确的事项提供固定的业务方案；它们只是记录用户的选择，不会授予
// DSH 工具权限、不会扩容，也不会自行执行。复杂事项仍可打开来源会话/工单或
// 带草稿找总管讨论。
export const DECISION_OPTIONS = {
  'delivery-rejected': [{ key: 'retry', label: '显式重试' }, { key: 'hold', label: '暂缓等待' }],
  'delivery-unknown': [{ key: 'retry', label: '显式重试' }, { key: 'hold', label: '暂缓等待' }],
  'auto-resend-blocked': [{ key: 'retry', label: '显式重试' }, { key: 'hold', label: '暂缓等待' }],
  'start-requested': [{ key: 'dispatch', label: '继续派发' }, { key: 'hold', label: '暂缓' }],
  'seat-held': [{ key: 'wait', label: '等待交付' }, { key: 'hold', label: '暂缓' }],
  'issue-closed': [{ key: 'settle', label: '核对并收尾' }, { key: 'reopen', label: '保留待核实' }],
  'work-record-gap': [{ key: 'retry', label: '重新尝试写回一次' }, { key: 'hold', label: '暂缓处理' }],
  'improvement-suggestion': [{ key: 'adopt', label: '采纳建议（仅记录决定）' }, { key: 'decline', label: '不采纳' }],
}

// 只有真正受正式名额影响的待决事项才显示满额等待原因；工单关闭等事项与容量无关。
const CAPACITY_WAIT_TYPES = new Set(['start-requested', 'seat-held', 'delivery-rejected', 'delivery-unknown', 'auto-resend-blocked'])

export function decisionOptionsOf(event) {
  const options = DECISION_OPTIONS[event?.type]
  return Array.isArray(options) ? options.map(item => ({ ...item })) : []
}

// #62 decision/discussion decoration, reused for history events AND current
// pending rows. It only reads the decision ledger and trusted-manager map: a
// decision is bookkeeping on the item itself and never releases a seat,
// authorizes anything or closes the pending row.
function makeDecorator({ decisions = null, managers = null, capacityFull = false, capacity = null, occupied = null } = {}) {
  return function decorateEvent(event) {
    const options = decisionOptionsOf(event)
    event.decisionEligible = options.length > 0
    event.options = options
    event.decision = typeof decisions?.decisionFor === 'function' ? decisions.decisionFor(event.id) : null
    event.read = typeof decisions?.readFor === 'function' ? decisions.readFor(event.id) : null
    // 复杂事项的来源入口：完整仓标识 + 来源会话 + 原始工单链接。
    const manager = managers?.get(event.spaceId) ?? null
    event.manager = manager && typeof manager.sessionId === 'string' ? { sessionId: manager.sessionId } : null
    // 满额只说明原因，绝不自动扩容；独立工作照常推进。仅补充意见不算解决等待。
    event.waiting = capacityFull && CAPACITY_WAIT_TYPES.has(event.type) && !event.decision?.kind
      ? { reason: 'capacity-full', capacity, occupied }
      : null
    return event
  }
}

/**
 * Build the inbox snapshot from connected evidence only.
 *
 * @param intakes persisted intake (takeover) records
 * @param executions persisted execution seat records (native receipts)
 * @param reminderLedger the reminder service ledger (Map reminderId -> record)
 *               or null when the reminder service is unavailable this run
 * @param supervisionEntries saved supervision entries; each interruption or
 *               anomaly episode becomes ONE event with a stable id
 * @param readLedger read receipts (Map issueKey -> receipt) or null
 * @param alertLedger one alert record per issue timeline or null
 * @param decisions the #62 decision ledger service (or null); it supplies
 *               per-item decisions and read marks but never changes events
 * @param managerBySpace Map spaceId -> trusted manager session id (or a Map
 *               holding { sessionId }); absent entries mean no trusted target
 * @param capacitySnapshot live { capacity, occupied } or null
 * @param nowMs current time in ms
 * @param retentionMs history horizon (default 30 days)
 */
export function buildInboxSnapshot({ intakes = [], executions = [], suggestions = [], ownerTasks = [], exchanges = [], spaces = [], supervisionEntries = [], discovery = null, reminderLedger = null, ruleDeliveries = [], eventDeliveries = [], readLedger = null, alertLedger = null, decisions = null, managerBySpace = null, capacitySnapshot = null, workRecords = [], nowMs = Date.now(), retentionMs = HISTORY_RETENTION_MS } = {}) {
  const executionByKey = new Map(executions.map(record => [String(record.issueKey), record]))
  const ledger = reminderLedger instanceof Map ? reminderLedger : null
  const managers = managerBySpace instanceof Map ? managerBySpace : null
  const occupied = Number.isSafeInteger(capacitySnapshot?.occupied) ? capacitySnapshot.occupied : null
  const capacity = Number.isSafeInteger(capacitySnapshot?.capacity) ? capacitySnapshot.capacity : null
  const capacityFull = occupied !== null && capacity !== null && occupied >= capacity
  // Source-level aggregation (Q95): the model-limit aggregate event id is
  // already keyed by space x verified source x class, so several tasks of ONE
  // source derive the SAME id. Merge those into one row instead of pushing a
  // duplicate per task: keep the newest "at", sum the same-source occurrence
  // count, list the contributing issue keys and keep ONE stable reminder key.
  // Every other event id is unique per issue, so ordinary events and other
  // spaces are never merged.
  const merged = new Map()
  const decorateEvent = makeDecorator({ decisions, managers, capacityFull, capacity, occupied })
  const events = []
  for (const entry of supervisionEntries) {
    for (const event of filterHistoryEvents(supervisionEvents(entry), nowMs, retentionMs)) {
      event.major = majorFactsOf(event)
      if (ledger !== null) {
        const view = reminderView(ledger.get(event.id) ?? null)
        if (view) event.reminder = view
      }
      events.push(event)
    }
  }
  for (const record of intakes) {
    const execution = executionByKey.get(record.repoKey + '#' + record.number) ?? null
    // 读取始终套用同一 30 天地平线：即使物理清理尚未运行，也不返回过期历史。
    for (const event of filterHistoryEvents(deriveIssueEvents(record, execution), nowMs, retentionMs)) {
      event.major = majorFactsOf(event)
      if (event.type === 'model-limit' && merged.has(event.id)) {
        const existing = merged.get(event.id)
        const newer = String(event.at ?? '') > String(existing.at ?? '') ? event : existing
        existing.at = newer.at
        existing.sessionId = newer.sessionId ?? existing.sessionId
        existing.evidence = {
          ...newer.evidence,
          occurrences: (existing.evidence?.occurrences ?? 0) + (event.evidence?.occurrences ?? 0),
          issueKeys: [...new Set([...(existing.evidence?.issueKeys ?? [existing.issueKey]), event.issueKey])],
        }
        continue
      }
      if (event.type === 'model-limit') {
        event.evidence = { ...event.evidence, issueKeys: [event.issueKey] }
        merged.set(event.id, event)
      }
      decorateEvent(event)
      events.push(event)
    }
  }
  // #103 discover-only notices are user-visible major events only after the
  // native inject receipt is recorded; pending sends never assert delivery.
  for (const event of filterHistoryEvents(discoveryEvents(discovery ?? {}), nowMs, retentionMs)) {
    event.major = majorFactsOf(event)
    decorateEvent(event)
    events.push(event)
  }
  for (const event of events) {
    // A merged aggregate carries the summed evidence: re-derive its facts so
    // the displayed occurrence count matches the merged row.
    if (event.type === 'model-limit') event.major = majorFactsOf(event)
    if (ledger !== null && REMINDER_LANES.has(event.lane)) {
      const view = reminderView(ledger.get(event.id) ?? null)
      if (view) event.reminder = view
    }
  }
  // 默认时间倒序；同一时刻按事件 id 稳定排序，保证重启/刷新后顺序一致。
  events.sort((a, b) => {
    const byAt = String(b.at ?? '').localeCompare(String(a.at ?? ''))
    return byAt !== 0 ? byAt : String(a.id ?? '').localeCompare(String(b.id ?? ''))
  })

  const filters = { all: events.length, action: 0, major: 0, delivery: 0, system: 0 }
  for (const event of events) {
    if (Object.prototype.hasOwnProperty.call(filters, event.lane)) filters[event.lane] += 1
  }
  // #139: timed user reminders are ordinary inbox notifications, never task
  // events. They keep their own stable occurrence id and obey the same horizon;
  // they never enter issue timelines, pending decisions or reminder re-alerts.
  const notifications = [...(Array.isArray(ruleDeliveries) ? ruleDeliveries : []), ...(Array.isArray(eventDeliveries) ? eventDeliveries : [])]
    .filter(row => row && typeof row.id === 'string' && row.id !== '' && !isHistoryExpired(row.scheduledAt ?? row.triggeredAt ?? row.deliveredAt, nowMs, retentionMs))
    .map(ruleDeliveryView)
    .sort((a, b) => String(b.scheduledAt ?? '').localeCompare(String(a.scheduledAt ?? '')) || String(a.id).localeCompare(String(b.id)))
  filters.all += notifications.length
  filters.system += notifications.length
  // 待我处理 = 30 天内行动事件 + 当前仍未决任务的独立投影。全部动态仍只含
  // 历史事件，待办行不会伪装成今天发生的历史。
  const visibleActionIds = new Set(events.filter(event => event.lane === 'action').map(event => event.id))
  // 过期历史消失后仍可独立处理的当前行：复用同一装饰（决定/已读/总管/满额），
  // 但不附提醒视图，也绝不因此回到旧历史或时间线。
  // 改进建议由 suggestion 台账投影为当前待办行，复用同一装饰（决定/已读/总管）
  // 与 inboxDecide 决定入口；建议状态仍由 decisionService 的唯一决定记录派生。
  const suggestionRows = (Array.isArray(suggestions) ? suggestions : []).map(item => ({
    id: item.id,
    at: item.createdAt,
    lane: 'action',
    current: true,
    type: 'improvement-suggestion',
    issueKey: item.issueKey,
    repoKey: item.repoKey,
    number: item.number,
    spaceId: item.spaceId,
    spaceName: item.spaceName ?? null,
    sessionId: item.proposedBy?.sessionId ?? null,
    title: `[${item.categoryLabel}] ${item.title}`,
    url: item.url ?? null,
    major: {
      expectation: '重复失败或阻塞应定位到具体资料、环境、工具或 Skill 缺口，并由用户决定是否采纳改进。',
      change: `${item.spaceName ?? item.spaceId} · ${item.repoKey}：${item.title}（${item.categoryLabel}缺口，引用 ${item.evidence.length} 条真实证据）`,
      action: `建议方案：${item.proposal}${item.rationale ? '；依据：' + item.rationale : ''}${item.impact ? '；预期影响：' + item.impact : ''}。采纳或不采纳仅记录用户决定，不会自动修改配置、安装 Skill 或改写业务规则。`,
      evidence: item.evidence.map(entry => `${entry.source}/${entry.type} ${entry.issueKey}（${entry.key}${entry.at ? '，' + entry.at : ''}）：${entry.summary}`),
    },
    suggestion: {
      id: item.id, category: item.category, categoryLabel: item.categoryLabel,
      proposal: item.proposal, impact: item.impact ?? null, rationale: item.rationale ?? null,
      status: item.status, evidenceCount: item.evidence.length, evidence: item.evidence,
    },
  }))
  const pending = [
    ...suggestionRows,
    ...(Array.isArray(ownerTasks) ? ownerTasks : []),
    ...projectPendingActions({ intakes, executions }),
    ...projectWorkRecordGaps({ workRecords, intakes }),
    ...projectPendingUserDecisions({ exchanges, intakes, spaces }),
  ]
    .filter(item => !visibleActionIds.has(item.id))
    .map(item => decorateEvent(item))
    .sort((a, b) => {
      const byAt = String(b.at ?? '').localeCompare(String(a.at ?? ''))
      return byAt !== 0 ? byAt : String(a.id).localeCompare(String(b.id))
    })
  filters.action += pending.length

  // 提醒历史：重大/待办事件各自的首次提醒状态。已处理的重大事件仍保留在
  // 这里（及重要变化筛选中），不随工单解决而消失。
  const reminders = []
  for (const event of events) {
    if (!REMINDER_LANES.has(event.lane)) continue
    reminders.push({
      eventId: event.id,
      issueKey: event.issueKey,
      title: event.title,
      lane: event.lane,
      type: event.type,
      at: event.at,
      reminder: reminderView(ledger?.get(event.id) ?? null) ?? null,
    })
  }
  const summary = { delivered: 0, pending: 0, unverified: 0, unavailable: 0, unsupported: 0, total: reminders.length }
  for (const entry of reminders) {
    const status = entry.reminder?.status ?? 'pending'
    if (Object.prototype.hasOwnProperty.call(summary, status)) summary[status] += 1
    else summary.pending += 1
  }

  // T46a: the same issue is ONE timeline. Reads bind to the material revision
  // the reader saw; grouping and reading never rewrite event history (so they
  // cannot renew its retention).
  const reads = readLedger instanceof Map ? readLedger : new Map(Object.entries(readLedger ?? {}))
  const alerts = alertLedger instanceof Map ? alertLedger : new Map(Object.entries(alertLedger ?? {}))
  const timelines = buildTimelines(events, reads)
  for (const timeline of timelines) {
    const record = alerts.get(timeline.issueKey) ?? null
    timeline.alert = record ? {
      alertedRevision: record.alertedRevision ?? null,
      alertCount: record.alertCount ?? 0,
      lastAlertAt: record.lastAlertAt ?? null,
      lastStatus: record.lastStatus ?? null,
      lastError: record.lastError ?? null,
    } : null
    const rows = timeline.entries.map(entry => reminderView(ledger?.get(entry.id))).filter(Boolean)
    rows.sort((a, b) => String(a.deliveredAt ?? a.firstAlertAt ?? '').localeCompare(String(b.deliveredAt ?? b.firstAlertAt ?? '')))
    timeline.reminder = rows.at(-1) ?? null
  }
  const materialUnread = timelines.filter(timeline => timeline.materialUnread)
  const unread = {
    timelines: materialUnread.length,
    material: materialUnread.length,
    pending: materialUnread.filter(timeline => timeline.material?.pending).length,
    changedAfterRead: materialUnread.filter(timeline => timeline.read !== null).length,
    resolved: timelines.filter(timeline => timeline.resolution !== null).length,
  }
  // 同一真实口径：历史事项与当前待办行一起统计；已决定但未解决的待办行
  // 仍算待决（决定不关闭待办），不丢弃。
  const decisionSummary = { pending: 0, decided: 0, read: 0, total: 0 }
  const countedDecisionIds = new Set()
  for (const event of [...events, ...pending]) {
    if (!event.decisionEligible || countedDecisionIds.has(event.id)) continue
    countedDecisionIds.add(event.id)
    decisionSummary.total += 1
    // 只有明确的 agree/reject/choose 才算已决定；补充意见与已读都不算批准。
    if (event.decision?.kind) decisionSummary.decided += 1
    else decisionSummary.pending += 1
    if (event.read) decisionSummary.read += 1
  }

  return {
    generatedAt: new Date(nowMs).toISOString(),
    filters,
    events,
    timelines,
    unread,
    pending,
    reminders,
    reminderSummary: summary,
    dependencies: (() => {
      const intakeByKey = new Map(intakes.map(row => [row.repoKey + '#' + row.number, row]))
      return intakes.filter(row => row.issueState === 'OPEN' && row.scope?.state !== 'cancelled' && !(row.parentKey && intakeByKey.get(row.parentKey)?.scope?.state === 'cancelled') && row.startIntent?.requested && !row.startIntent.revoked && row.queue?.ready === false && typeof row.queue.after === 'string' && row.queue.after)
    })()
      .map(row => ({ issueKey: row.repoKey + '#' + row.number, title: row.title, after: row.queue.after })),
    notifications,
    decisionSummary,
  }
}

function deliveryRepoBinding(space, repoKey) {
  return allSpaceRepos(space).find(repo => repositoryKey(repo) === repoKey) ?? null
}

function latestDeliveryCandidate(candidates, repoKey) {
  return candidates.filter(item => item?.repoKey === repoKey)
    .sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')))
    .at(-1) ?? null
}

function activeDelivery(deliveries, repoKey) {
  return deliveries.find(item => item?.repoKey === repoKey && (item.status === 'approved' || item.status === 'delivered')) ?? null
}

function approvalCommandOf(mainKey, mainNumber, repoKey, candidateCommit) {
  return '批准交付 main=' + mainKey + '#' + mainNumber + ' repo=' + repoKey + ' candidate=' + candidateCommit
}

function deliverMainRefOf(intake, mainKey, mainNumber) {
  if (typeof intake?.owner === 'string' && intake.owner.trim() !== '' && typeof intake?.repo === 'string' && intake.repo.trim() !== '') {
    return intake.owner.trim() + '/' + intake.repo.trim() + '#' + mainNumber
  }
  const parts = String(mainKey ?? '').split('/')
  if (parts.length === 3 && parts[1] && parts[2]) return parts[1] + '/' + parts[2] + '#' + mainNumber
  return mainKey + '#' + mainNumber
}

/**
 * Proven CLOSED override for the inbox main-issue badge: reads ONLY the persisted final
 * complete delivery summary (same space/main, plan fingerprint equal to the CURRENT
 * complete trusted scope) plus its confirmed close receipt and matching delivered
 * per-repo records. Never queries GitHub, never mutates intake.issueState and never
 * grants approval/delivery permission. Partial or unverified settlement returns false.
 */
function provenMainIssueClosed({ space, intake, mainKey, mainNumber, scope, mainDeliveries, summary }) {
  if (!summary || summary.spaceId !== space.id || summary.mainKey !== mainKey || Number(summary.mainNumber) !== mainNumber) return false
  try { assertCompletePlan(intake) } catch { return false }
  if (!summary.planFingerprint || summary.planFingerprint !== planFingerprintOf(intake)) return false
  if (summary.status !== 'settled' || !summary.mainClose?.eventId) return false
  if (!summary.mainCloseAttempt || summary.mainCloseAttempt.state !== 'closed') return false
  if (summary.mainCloseAttempt.number != null && Number(summary.mainCloseAttempt.number) !== mainNumber) return false
  if (!Array.isArray(summary.remaining) || summary.remaining.length !== 0) return false
  const closeReceipt = [...(Array.isArray(summary.receipts) ? summary.receipts : [])].reverse().find(item => item?.phase === 'close')
  if (closeReceipt?.state !== 'confirmed' || !closeReceipt.eventId || String(closeReceipt.eventId) !== String(summary.mainClose.eventId)) return false
  if (scope.repoKeys.size === 0) return false
  const summaryRepos = Array.isArray(summary.repos) ? summary.repos : []
  if (!summaryRepos.every(item => scope.repoKeys.has(item?.repoKey) && item.status === 'delivered')) return false
  try {
    for (const repoKey of scope.repoKeys) {
      assertRepoSettledScope({ trusted: intake, repoKey })
      const summaryRepo = summaryRepos.find(item => item.repoKey === repoKey)
      if (!summaryRepo || !summaryRepo.deliveredVersion || !summaryRepo.approvedVersion) return false
      const record = activeDelivery(mainDeliveries, repoKey)
      if (!record || record.status !== 'delivered' || record.pendingWrite || !record.delivery?.headAfter || !record.approval?.targetBranch) return false
      if (record.delivery.headAfter !== summaryRepo.deliveredVersion || record.approval.candidateCommit !== summaryRepo.approvedVersion) return false
      if (summaryRepo.pr && record.pr?.number !== summaryRepo.pr.number) return false
      const binding = deliveryRepoBinding(space, repoKey)
      if (!binding) return false
      if (binding.devBranch?.name && binding.devBranch.name !== record.approval.targetBranch) return false
    }
  } catch { return false }
  return true
}

/**
 * Read-only delivery-authorization projection for the inbox (T47b, Q60/Q77/Q111).
 *
 * For every root main issue with a trusted plan, one entry per in-scope repository
 * shows the EXACT target repository, official target branch, same-number final PR
 * and full reviewed candidate SHA, plus the already-approved and actually-delivered
 * versions. Nothing here authorizes or merges: merely reading the inbox changes no
 * state. The entry only offers the exact native approval command (and the main
 * session that may send it) when the candidate is currently usable; a moved
 * candidate is shown as a mismatch so an old approval can never be mistaken for
 * the new version. Approvals of other repositories never appear on this entry.
 */
export function buildDeliveryInbox({ spaces = [], intakes = [], candidates = [], deliveries = [], mainSummaries = [] } = {}) {
  const spaceById = new Map((Array.isArray(spaces) ? spaces : []).map(space => [space?.id, space]))
  const items = []
  for (const intake of Array.isArray(intakes) ? intakes : []) {
    if (!intake || intake.parentKey) continue
    const space = spaceById.get(intake.spaceId)
    if (!space) continue
    const mainKey = intake.repoKey
    const mainNumber = intake.number
    if (typeof mainKey !== 'string' || !Number.isSafeInteger(mainNumber)) continue
    const mainIssueKey = mainKey + '#' + mainNumber
    const mainCandidates = (Array.isArray(candidates) ? candidates : []).filter(item => item?.spaceId === space.id && item?.mainKey === mainKey && item?.mainNumber === mainNumber)
    const mainDeliveries = (Array.isArray(deliveries) ? deliveries : []).filter(item => item?.spaceId === space.id && item?.mainKey === mainKey && item?.mainNumber === mainNumber)
    const mainSummary = (Array.isArray(mainSummaries) ? mainSummaries : []).find(item => item?.spaceId === space.id && item?.mainKey === mainKey && Number(item?.mainNumber) === mainNumber) ?? null
    // Only main issues that actually reached a delivery candidate (or an approved
    // delivery) belong here; early planning noise would bury the authorization.
    if (mainCandidates.length === 0 && mainDeliveries.length === 0) continue
    let scope
    try { scope = trustedScopeOf(intake) } catch { scope = { items: new Map(), repoKeys: new Set() } }
    const base = {
      mainKey,
      mainNumber,
      mainIssueKey,
      mainTitle: intake.title ?? null,
      mainUrl: intake.url ?? null,
      mainState: provenMainIssueClosed({ space, intake, mainKey, mainNumber, scope, mainDeliveries, summary: mainSummary }) ? 'CLOSED' : (intake.issueState ?? 'OPEN'),
      spaceId: space.id,
      spaceName: intake.spaceName ?? space.name ?? null,
      sessionId: typeof intake.mainSessionId === 'string' ? intake.mainSessionId : null,
    }
    if (scope.repoKeys.size === 0) {
      items.push({
        ...base,
        id: 'delivery/' + space.id + '/' + mainIssueKey + '/unverified',
        repoKey: null,
        targetBranch: null,
        pr: null,
        candidateId: null,
        reviewedVersion: null,
        approvedVersion: null,
        deliveredVersion: null,
        approvedBy: null,
        status: 'plan-unverified',
        detail: intake?.scope?.state === 'cancelled' ? '主单执行范围已撤销，无法确定分仓交付范围；主单保持开放。' : '可信根计划缺失或为空，无法确定分仓交付范围；主单保持开放。',
        canApprove: false,
        canDeliver: false,
        approvalCommand: null,
        deliverHint: null,
      })
      continue
    }
    for (const repoKey of [...scope.repoKeys].sort()) {
      const binding = deliveryRepoBinding(space, repoKey)
      const candidate = latestDeliveryCandidate(mainCandidates, repoKey)
      const record = activeDelivery(mainDeliveries, repoKey)
      const targetBranch = String(binding?.devBranch?.name ?? '').trim() || candidate?.targetBranch || null
      const reviewedVersion = typeof candidate?.headCommit === 'string' ? candidate.headCommit : null
      const approvedVersion = record?.approval?.candidateCommit ?? null
      const deliveredVersion = record?.delivery?.headAfter ?? null
      const pr = candidate?.pr ? { number: candidate.pr.number, url: candidate.pr.url } : null
      let status
      let detail = null
      if (!candidate) {
        status = 'missing-candidate'
        detail = '该仓尚无最终交付候选；不批准、不关主单。'
      } else if (candidate.status !== 'prepared') {
        status = 'candidate-stale'
        detail = '候选登记状态为 ' + candidate.status + '，尚未递交完成；不批准。'
      } else {
        const gate = finalCandidateGate(candidate)
        if (gate.usable !== true) {
          status = 'candidate-incomplete'
          detail = gate.reason
        } else if ((candidate.gaps ?? []).length > 0) {
          status = 'candidate-incomplete'
          detail = '候选仍有缺口或未联调项：' + (candidate.gaps ?? []).join('；')
        } else {
          try {
            assertRepoSettledScope({ trusted: intake, repoKey, candidate })
          } catch (error) {
            status = 'candidate-incomplete'
            detail = error?.message ?? String(error)
          }
        }
        if (!status) {
          if (candidate.targetBranch && targetBranch && candidate.targetBranch !== targetBranch) {
            status = 'held'
            detail = '候选递交目标 ' + candidate.targetBranch + ' 与当前绑定正式目标 ' + targetBranch + ' 不一致；有歧义时拒绝批准，待用户明确。'
          } else if (!record) status = 'awaiting-approval'
          else if (record.approval?.candidateCommit !== reviewedVersion || record.pr?.number !== pr?.number) {
            status = 'candidate-mismatch'
            detail = '当前候选 ' + reviewedVersion + ' / PR #' + (pr?.number ?? '无') + ' 与已批准 ' + approvedVersion + ' / PR #' + (record.pr?.number ?? '无') + ' 不一致；旧批准不得用于新候选。'
          } else if (targetBranch !== null && record.approval?.targetBranch !== targetBranch) {
            status = 'held'
            detail = '批准目标 ' + record.approval.targetBranch + ' 与当前绑定正式目标 ' + targetBranch + ' 不一致；待重新核对。'
          } else if (record.status === 'delivered') status = 'delivered'
          else if (record.holdReason) { status = 'held'; detail = record.holdReason.code + '：' + record.holdReason.detail }
          else status = 'approved'
        }
      }
      const usable = status === 'awaiting-approval' || status === 'candidate-mismatch'
      const canApprove = usable && targetBranch !== null && reviewedVersion !== null
      const canDeliver = status === 'approved' && record !== null && approvedVersion === reviewedVersion
        && pr !== null && record.pr?.number === pr.number && targetBranch === record.approval?.targetBranch
      items.push({
        ...base,
        id: 'delivery/' + space.id + '/' + mainIssueKey + '/' + repoKey,
        repoKey,
        targetBranch,
        pr,
        candidateId: candidate?.id ?? null,
        reviewedVersion,
        approvedVersion,
        deliveredVersion,
        approvedBy: record?.approval?.approvedBy ?? null,
        status,
        detail,
        canApprove,
        canDeliver,
        approvalCommand: canApprove ? approvalCommandOf(mainKey, mainNumber, repoKey, reviewedVersion) : null,
        deliverHint: canDeliver ? 'hive_deliver_main_delivery main=' + deliverMainRefOf(intake, mainKey, mainNumber) + ' repo=' + repoKey : null,
      })
    }
  }
  const counts = { total: items.length, awaiting: 0, approved: 0, delivered: 0, blocked: 0 }
  for (const item of items) {
    if (item.status === 'awaiting-approval' || item.status === 'candidate-mismatch') counts.awaiting += 1
    else if (item.status === 'approved') counts.approved += 1
    else if (item.status === 'delivered') counts.delivered += 1
    else counts.blocked += 1
  }
  return { items, counts }
}

export default buildInboxSnapshot
