// Ghost Hive event derivation shared by the inbox (T45) and the task-detail
// activity flow (T43a).
//
// Events are a PURE projection of durable records: intake activity entries,
// execution seat/delivery records (the native receipts) and the GitHub issue
// state recorded at intake/progress-query time. Nothing here persists, calls
// GitHub or a model. Both surfaces consume the SAME derivation, so an event
// located from the inbox and the same entry queried back from the task detail
// carry the same id and the same fields. The full repoKey#number identity keeps
// same-number issues across repositories and spaces apart everywhere.

import { modelLimitSignalsOf, modelLimitSourceKeyOf, MODEL_LIMIT_LANES } from './model-limits.js'

export const EVENT_LANES = ['activity', 'action', 'major', 'delivery', 'system']

// Lanes double as the five inbox filters: every event belongs to exactly one
// lane and every filter reads this same event array.
//  - activity: routine managed-task dynamics (takeover, progress query). They
//    never disturb the manager (普通进展不打扰) and never create reminders.
//  - action:   the manager still has to do something (rejected/unknown native
//    receipt, auto re-send blocked).
//  - major:    significant changes (formal start, execution dispatched, issue
//    closed). They proactively remind inside DSH even when later resolved.
//  - delivery: native receipts proving a round was delivered/settled.
//  - system:   bookkeeping that is neither user-facing progress nor a delivery
//    (seat returned without any receipt, ignored duplicate release attempts).
const TYPE_LANE = {
  'takeover': 'activity',
  'progress-query': 'activity',
  'start-requested': 'major',
  'issue-closed': 'major',
  'seat-held': 'major',
  'delivery-accepted': 'delivery',
  'delivery-observed': 'delivery',
  'delivery-rejected': 'action',
  'delivery-unknown': 'action',
  'auto-resend-blocked': 'action',
  'seat-released': 'delivery',
  'release-duplicate': 'system',
  // T54b: one AGGREGATE event per issue+class; the lane is chosen per class at
  // derivation time (auth/quota disturb the manager, rate/transient stay quiet).
  'model-limit': 'system',
}

export function laneOfType(type) {
  return TYPE_LANE[type] ?? 'activity'
}

// Lanes whose events proactively remind the manager inside DSH. Routine
// activity deliberately stays out (普通进展不打扰).
export const REMINDER_LANES = new Set(['major', 'action'])

// 重要变化的判据（T46a / Q78）：同一问题聚合到一条时间线后，只有实质变化
// 才重新标未读并提醒。指纹只包含影响判断的事实，不含事件 id、时间戳或回执
// 编号，所以重复报告同一状况得到同一指纹，不会制造新的未读。
//  - thread:     可信的同一问题/决策身份（同一工单内互不相关的问题分开）
//  - category:   authorization 授权范围 / impact 影响 / pending 待决 / conclusion 结论
//  - severity:   越大越需要人处理（仅在同一问题内比较）
//  - pending:    是否需要人决定或核实
export function materialOf(event) {
  if (!event || !REMINDER_LANES.has(event.lane)) return null
  const deliveryStatus = event.evidence?.deliveryStatus ?? null
  // 同一投递通道上的重复回执是同一问题；不同问题靠 seat/authorization/issue 线程区分。
  const deliveryThread = 'delivery'
  const seatThread = event.evidence?.slotId ? 'seat:' + event.evidence.slotId : 'seat:unregistered'
  switch (event.type) {
    case 'preparation-failed':
      return { thread: 'preparation', category: 'pending', severity: 5, pending: true, code: event.evidence.code, fingerprint: 'preparation:' + event.evidence.code }
    case 'start-requested':
      return { thread: 'authorization', category: 'authorization', severity: 2, pending: false, code: 'start-authorized', fingerprint: 'start-requested' }
    case 'seat-held': {
      const severity = deliveryStatus === 'rejected' ? 4 : deliveryStatus === 'unknown' ? 3 : 2
      const code = deliveryStatus === 'rejected' ? 'dispatch-rejected' : deliveryStatus === 'unknown' ? 'dispatch-unknown' : deliveryStatus === 'accepted' || deliveryStatus === 'observed' ? 'dispatch-confirmed' : deliveryStatus === 'requested' ? 'dispatch-requested' : 'seat-reserved'
      return { thread: seatThread, category: severity >= 3 ? 'impact' : 'conclusion', severity, pending: severity >= 3, code, fingerprint: 'seat-held:' + (deliveryStatus ?? 'unregistered') }
    }
    case 'delivery-rejected':
      return { thread: deliveryThread, category: 'pending', severity: 5, pending: true, code: 'delivery-rejected', fingerprint: 'delivery-rejected' }
    case 'delivery-unknown':
      return { thread: deliveryThread, category: 'impact', severity: 4, pending: true, code: 'delivery-unknown', fingerprint: 'delivery-unknown' }
    case 'auto-resend-blocked':
      return { thread: 'authorization', category: 'authorization', severity: 5, pending: true, code: 'auto-resend-blocked', fingerprint: 'auto-resend-blocked' }
    case 'issue-closed':
      return { thread: 'issue', category: 'conclusion', severity: 3, pending: false, code: 'issue-closed', fingerprint: 'issue-closed' }
    default:
      return null
  }
}

function baseEvent(record, type, at, extra = {}) {
  return {
    id: extra.id ?? null,
    at: typeof at === 'string' && at !== '' ? at : null,
    lane: laneOfType(type),
    type,
    issueKey: record.repoKey + '#' + record.number,
    repoKey: record.repoKey,
    number: record.number,
    spaceId: record.spaceId ?? null,
    spaceName: record.spaceName ?? null,
    title: record.title ?? null,
    url: record.url ?? null,
    sessionId: extra.sessionId ?? null,
    model: extra.model ?? null,
    ...extra,
  }
}

// A released preparation seat has no executor to resume. Never retry uncertain deliveries.
export function preparationFailure(record, execution) {
  const seat = execution?.seats?.at(-1)
  // A batch may authorize dispatch without setting the individual start flag.
  if (!record || record.issueState !== 'OPEN' || record.startIntent?.revoked || record.scope?.state === 'cancelled' || record.cancelled ||
      execution?.spaceId !== record.spaceId || execution?.issueKey !== record.repoKey + '#' + record.number ||
      execution.status !== 'failed' || execution.lastError?.phase !== 'preparation' || execution.autoResendBlocked ||
      execution.sessionId || execution.originalSessionId || execution.sessions?.length || !Array.isArray(execution.deliveries) || execution.deliveries.length ||
      seat?.status !== 'released' || seat.releaseReason !== 'preparation-failed' || !seat.id || seat.deliveryId ||
      execution.seats.some(item => item.status === 'held' || item.deliveryId)) return null
  const code = execution.lastError.code
  return { id: execution.issueKey + '/preparation/' + seat.id, at: seat.releasedAt,
    code: /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : 'PREPARATION_FAILED' }
}

function executionEvents(record, execution) {
  const events = []
  if (!execution) return events
  const key = record.repoKey + '#' + record.number
  const failure = preparationFailure(record, execution)
  if (failure) events.push(baseEvent(record, 'preparation-failed', failure.at, {
    id: failure.id, lane: 'major', evidence: { code: failure.code },
  }))
  const hasReceipt = Array.isArray(execution.deliveries) && execution.deliveries.length > 0
  const deliveryById = new Map((execution.deliveries ?? []).map(delivery => [delivery.id, delivery]))
  for (const seat of execution.seats ?? []) {
    if (typeof seat.acquiredAt === 'string') {
      events.push(baseEvent(record, 'seat-held', seat.acquiredAt, {
        id: key + '/seat/' + seat.id + '/held',
        sessionId: execution.sessionId ?? null,
        evidence: {
          slotId: seat.slotId ?? null,
          deliveryId: seat.deliveryId ?? null,
          // 席位预留不等于原生 prompt 送达：只有已登记回执才能证明实际派发。
          deliveryStatus: seat.deliveryId ? (deliveryById.get(seat.deliveryId)?.status ?? null) : null,
          backfill: typeof seat.deliveryId === 'string' && seat.deliveryId.startsWith('hive-backfill-'),
        },
      }))
    }
    if (seat.status === 'released' && typeof seat.releasedAt === 'string') {
      events.push(baseEvent(record, 'seat-released', seat.releasedAt, {
        id: key + '/seat/' + seat.id + '/released',
        lane: hasReceipt || seat.evidence ? 'delivery' : 'system',
        sessionId: execution.sessionId ?? null,
        evidence: {
          slotId: seat.slotId ?? null,
          releaseReason: seat.releaseReason ?? null,
          releaseCount: seat.releaseCount ?? null,
          hasReceipt,
        },
      }))
    }
    if (Number.isSafeInteger(seat.duplicateReleaseAttempts) && seat.duplicateReleaseAttempts > 0 && typeof seat.releasedAt === 'string') {
      events.push(baseEvent(record, 'release-duplicate', seat.releasedAt, {
        id: key + '/seat/' + seat.id + '/duplicate',
        count: seat.duplicateReleaseAttempts,
      }))
    }
  }
  for (const delivery of execution.deliveries ?? []) {
    if (delivery.status === 'requested') continue
    const at = delivery.status === 'accepted' && typeof delivery.acceptedAt === 'string'
      ? delivery.acceptedAt
      : typeof delivery.requestedAt === 'string' ? delivery.requestedAt : execution.updatedAt ?? null
    events.push(baseEvent(record, 'delivery-' + delivery.status, at, {
      id: key + '/delivery/' + delivery.id,
      sessionId: delivery.sessionId ?? execution.sessionId ?? null,
      evidence: {
        deliveryId: delivery.id,
        userSeq: delivery.userSeq ?? null,
        endSeq: delivery.endSeq ?? null,
        endKind: delivery.endKind ?? null,
        error: delivery.error ?? null,
      },
    }))
  }
  // T54b aggregate: every DISTINCT class gets ONE stable event. With a verified
  // source identity (same space + provider from native receipts / registered
  // intake model) the id is SOURCE-keyed, so same-subscription tasks merge into
  // a single event/reminder (同源不刷屏、Q95 跨任务归并); without a verified
  // identity it falls back to per-issue. The payload carries STRUCTURED evidence
  // only (type, time, Retry-After, provider/model attribution) — raw error text
  // is never exposed here.
  const spaceId = record.spaceId ?? execution.spaceId ?? null
  for (const limit of modelLimitSignalsOf(execution)) {
    const sourceKey = modelLimitSourceKeyOf(spaceId, limit.provider ?? null)
    events.push(baseEvent(record, 'model-limit', limit.at ?? execution.updatedAt ?? null, {
      id: sourceKey !== null ? 'model-limit/' + sourceKey + '/' + limit.class : key + '/model-limit/' + limit.class,
      lane: MODEL_LIMIT_LANES[limit.class] ?? 'system',
      sessionId: execution.sessionId ?? null,
      evidence: {
        limitClass: limit.class,
        origin: limit.origin,
        occurrences: limit.occurrences,
        retryAfterSeconds: limit.retryAfterSeconds,
        retryAfterAt: limit.retryAfterAt ?? null,
        provider: limit.provider ?? null,
        model: limit.model ?? null,
        at: limit.at ?? null,
      },
    }))
  }
  if (execution.autoResendBlocked === true) {
    events.push(baseEvent(record, 'auto-resend-blocked', execution.updatedAt ?? null, {
      id: key + '/auto-resend-blocked',
      sessionId: execution.sessionId ?? null,
    }))
  }
  return events
}

function intakeEvents(record) {
  const events = []
  const activity = Array.isArray(record.activity) ? record.activity : []
  activity.forEach((entry, index) => {
    if (!entry || typeof entry.type !== 'string' || typeof entry.at !== 'string') return
    events.push(baseEvent(record, entry.type, entry.at, {
      // Stable per-entry id when persisted; legacy entries keep their old index id.
      id: record.repoKey + '#' + record.number + '/activity/' + (typeof entry.id === 'string' && entry.id !== '' ? entry.id : index),
      sessionId: typeof entry.sessionId === 'string' ? entry.sessionId : null,
      model: entry.model ?? null,
      recheck: entry.recheck ?? null,
    }))
  })
  if (record.issueState === 'CLOSED') {
    events.push(baseEvent(record, 'issue-closed', record.issueClosedAt ?? record.issueUpdatedAt ?? null, {
      id: record.repoKey + '#' + record.number + '/issue-closed',
      evidence: {
        closedAt: record.issueClosedAt ?? null,
        issueUpdatedAt: record.issueUpdatedAt ?? null,
      },
    }))
  }
  return events
}

/**
 * Derive every saved event for ONE managed issue. `execution` is the matching
 * execution registration (or null). The result is unsorted; callers sort.
 */
export function deriveIssueEvents(record, execution = null) {
  if (!record) return []
  return [...intakeEvents(record), ...executionEvents(record, execution)]
}

/**
 * 重要变化的四要素：原预期 / 变化 / 行动 / 证据。证据是记录里的具体值
 * （时间、席位、回执编号），绝不虚构；没有已登记证据的字段如实给未知。
 */
export function majorFactsOf(event) {
  if (event.lane !== 'major' && event.lane !== 'action') return null
  const at = event.at ?? '未知时间'
  switch (event.type) {
    case 'preparation-failed':
      return { expectation: '准备执行工作树', change: '开工准备失败，未派发', action: '排除阻塞后在收件箱重新检查并继续', evidence: [event.evidence.code] }
    case 'start-requested':
      return {
        expectation: '工单已接管，等待正式开工授权',
        change: '已记录正式开工意图，无需二次审批',
        action: '进入就绪队列，等待名额补位派发执行',
        evidence: ['startIntent.requestedAt=' + at, event.sessionId ? '主会话 ' + event.sessionId : '主会话未知'],
      }
    case 'seat-held': {
      // 席位预留只证明名额被占用；实际影响按已登记的回执状态如实区分。
      const deliveryStatus = event.evidence?.deliveryStatus ?? null
      const confirmed = deliveryStatus === 'accepted' || deliveryStatus === 'observed'
      const change = confirmed
        ? '已派发执行并占用一个正式名额'
        : deliveryStatus === 'rejected'
          ? '派发被原生回执拒绝，席位保留待人工处理'
          : deliveryStatus === 'unknown'
            ? '原生投递结果未知，席位保留待核实'
            : deliveryStatus === 'requested'
              ? '名额已预留，原生投递尚未确认'
              : '名额已预留，尚无原生回执'
      return {
        expectation: '就绪工单等待正式名额',
        change,
        action: confirmed
          ? '等待回合交付；若会话请求答复请及时处理'
          : '先核实原生会话是否收到派发，再决定显式重试；不重复投递',
        evidence: [
          'acquiredAt=' + at,
          event.evidence?.slotId ? '名额 ' + event.evidence.slotId : null,
          event.evidence?.deliveryId ? '回执 ' + event.evidence.deliveryId : null,
          '回执状态 ' + (deliveryStatus ?? '未登记'),
          event.evidence?.backfill ? '补位派发' : null,
        ].filter(Boolean),
      }
    }
    case 'issue-closed':
      return {
        expectation: '工单按接管计划执行中',
        change: 'GitHub 工单已关闭（接管时记录的 issueState=CLOSED）',
        action: '核对交付与收尾；重大变化提醒历史保留在收件箱',
        evidence: [
          event.evidence?.closedAt ? 'closedAt=' + event.evidence.closedAt : null,
          event.evidence?.issueUpdatedAt ? 'issueUpdatedAt=' + event.evidence.issueUpdatedAt : null,
        ].filter(Boolean),
      }
    case 'delivery-rejected':
      return {
        expectation: '派发的执行回合被原生会话接受',
        change: '原生回执拒绝该回合投递',
        action: '人工确认原因后显式重试；自动补发已被阻断',
        evidence: [
          event.evidence?.deliveryId ? '回执 ' + event.evidence.deliveryId : null,
          event.evidence?.error ? 'error=' + event.evidence.error : null,
        ].filter(Boolean),
      }
    case 'delivery-unknown':
      return {
        expectation: '派发的执行回合被原生会话接受',
        change: '原生投递结果未知（保留待核实）',
        action: '人工核实会话收件后决定重试；未知回执阻断自动补发',
        evidence: [
          event.evidence?.deliveryId ? '回执 ' + event.evidence.deliveryId : null,
          event.evidence?.error ? 'error=' + event.evidence.error : null,
        ].filter(Boolean),
      }
    case 'auto-resend-blocked':
      return {
        expectation: '受阻回合可自动补发',
        change: '执行登记已阻断自动补发（unknown/rejected 回执）',
        action: '人工处理后显式重试，等待自动循环不会恢复',
        evidence: ['updatedAt=' + at, event.sessionId ? '执行会话 ' + event.sessionId : null].filter(Boolean),
      }
    case 'model-limit': {
      // 四要素按错误原因给出；行动一栏写死边界：不改用户上限、不换供应
      // 商、不额外付费、不覆盖人工停止。
      const klass = event.evidence?.limitClass ?? 'unknown'
      const byClass = {
        'transient': {
          change: '模型服务短时故障，执行回合按退避等待恢复',
          action: '退避结束后自动复核；不改用户设定上限、不换供应商/模型、不额外付费',
        },
        'rate-limited': {
          change: '模型服务限流，自动补发遵守 Retry-After 重试时间',
          action: '重试时间到达前不自动重试；不改用户设定上限、不换供应商/模型、不额外付费',
        },
        'quota-exhausted': {
          change: '共享模型额度耗尽，相关执行暂缓',
          action: '请人工恢复额度或调整安排；不自动扩容、不换供应商、不额外付费',
        },
        'auth-config': {
          change: '模型服务认证/配置错误，自动重试已停止',
          action: '请人工检查凭据与配置；绝不自动更换供应商或代付费用',
        },
      }
      const facts = byClass[klass] ?? { change: '模型服务错误（类别未知）', action: '等待人工核对' }
      return {
        expectation: '模型服务正常响应，执行回合按工单继续',
        change: facts.change,
        action: facts.action,
        evidence: [
          '类别 ' + klass,
          event.evidence?.provider ? '来源供应商 ' + event.evidence.provider : null,
          event.evidence?.model ? '模型 ' + event.evidence.model : null,
          event.evidence?.at ? '时间 ' + event.evidence.at : null,
          Number.isSafeInteger(event.evidence?.occurrences) ? '同源累计 ' + event.evidence.occurrences + ' 次（聚合为一条）' : null,
          event.evidence?.retryAfterSeconds !== null && event.evidence?.retryAfterSeconds !== undefined ? 'Retry-After=' + event.evidence.retryAfterSeconds + 's' : null,
          event.evidence?.retryAfterAt ? 'Retry-At=' + event.evidence.retryAfterAt : null,
        ].filter(Boolean),
      }
    }
    default:
      return null
  }
}

/**
 * Inbox events for one saved supervision entry (T50a). Each interruption and
 * each open finding episode has ONE stable id, so the reminder ledger can
 * deliver it exactly once no matter how many checks observe the same episode.
 * An interruption the user closed on purpose is not an event at all: active
 * close is not an unexpected outage.
 */
export function supervisionEvents(entry) {
  if (!entry || typeof entry.issueKey !== 'string' || entry.issueKey === '') return []
  const split = entry.issueKey.lastIndexOf('#')
  const repoKey = split > 0 ? entry.issueKey.slice(0, split) : entry.issueKey
  const number = split > 0 ? Number(entry.issueKey.slice(split + 1)) : NaN
  const base = {
    issueKey: entry.issueKey,
    repoKey,
    number: Number.isSafeInteger(number) ? number : null,
    spaceId: null,
    spaceName: null,
    title: '监督 · ' + entry.issueKey,
    url: null,
    sessionId: null,
    model: null,
    lane: 'major',
  }
  const events = []
  const interruptions = Array.isArray(entry.interruptions) && entry.interruptions.length > 0
    ? entry.interruptions
    : (entry.interruption ? [entry.interruption] : [])
  for (const interruption of interruptions) {
    if (!interruption || typeof interruption.id !== 'string') continue
    const closedByUser = interruption.status === 'closed-by-user'
    events.push({
      ...base,
      id: interruption.id,
      at: interruption.since ?? null,
      type: 'supervision-interruption',
      // 主动关闭只保留可查历史，不再进入提醒通道（不是意外中断）。
      lane: closedByUser ? 'system' : 'major',
      evidence: { status: interruption.status, since: interruption.since ?? null, recoveredAt: interruption.recoveredAt ?? null },
      major: closedByUser ? null : {
        expectation: '监督在线，异常可被检查',
        change: interruption.status === 'recovered' ? '监督曾意外离线，现已恢复' : '监督意外离线（不是主动关闭）',
        action: '在收件箱核对原因；调度与续做继续，不中断执行',
        evidence: ['since=' + (interruption.since ?? '未知'), interruption.recoveredAt ? 'recoveredAt=' + interruption.recoveredAt : '尚未恢复'].filter(Boolean),
      },
    })
  }
  for (const alert of Array.isArray(entry.alerts) ? entry.alerts : []) {
    if (!alert || typeof alert.id !== 'string') continue
    events.push({
      ...base,
      id: alert.id,
      at: alert.openedAt ?? alert.lastSeenAt ?? null,
      type: 'supervision-' + (alert.kind ?? 'finding'),
      evidence: { status: alert.status ?? null, summary: alert.summary ?? null, evidence: Array.isArray(alert.evidence) ? alert.evidence : [] },
      major: {
        expectation: '任务按已确认的验收推进',
        change: alert.summary ?? ('监督发现 ' + (alert.kind ?? '异常')),
        action: '按证据核对；监督只建议，不改变权限或调度',
        evidence: (Array.isArray(alert.evidence) ? alert.evidence : []).slice(0, 4),
      },
    })
  }
  // T50b: a verified or owner-routed suggestion reuses the same stable id and
  // reminder lane as the T50a alerts. A rejected claim has no record here, so
  // it never reaches the owner as an actionable event.
  for (const suggestion of Array.isArray(entry.suggestions) ? entry.suggestions : []) {
    if (!suggestion || typeof suggestion.id !== 'string') continue
    if (suggestion.status !== 'verified' && suggestion.status !== 'routed') continue
    const routed = suggestion.authority === 'owner'
    events.push({
      ...base,
      id: suggestion.id,
      at: suggestion.openedAt ?? suggestion.lastSeenAt ?? null,
      type: 'supervision-suggestion-' + (suggestion.kind ?? 'unknown'),
      evidence: { status: suggestion.status, kind: suggestion.kind ?? null, target: suggestion.target ?? null, summary: suggestion.summary ?? null, evidence: Array.isArray(suggestion.evidence) ? suggestion.evidence : [] },
      major: {
        expectation: routed ? '优先级、需求与交付由负责人或用户决定' : '依赖与重复执行按已核实证据处理',
        change: suggestion.summary ?? ('监督建议 ' + (suggestion.kind ?? '未知')),
        action: routed ? '交负责人或用户决定；不自动变更优先级、需求、验收、合并、发布或扩容' : '由负责人核对证据后处理；监督不改变队列',
        evidence: (Array.isArray(suggestion.evidence) ? suggestion.evidence : []).slice(0, 4),
      },
    })
  }
  return events
}

export default deriveIssueEvents
