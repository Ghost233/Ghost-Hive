// Ghost Hive proactive reminders (T45 / Q41,73-76).
//
// Major changes and pending-action events proactively remind the space manager
// INSIDE DSH through the host-native, non-waking Agent.inject notice channel
// (the same channel the owner charter uses). Routine dynamics never remind
// (普通进展不打扰). The FIRST alert fires as soon as the event is durably saved —
// no extra review/approval gates it (复核不阻塞首次提醒). Delivery state persists
// in reminders.json next to the other Hive stores; it records notification
// outcomes only and never duplicates task data (不开第二套任务存储). Handled
// events keep their reminder history through the derived event stream itself.
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { deriveIssueEvents, majorFactsOf, supervisionEvents, REMINDER_LANES } from './events.js'
import { buildTimelines, planTimelineAlert, representativeMaterial } from './timeline.js'
import { HISTORY_RETENTION_MS, filterHistoryEvents, isHistoryExpired } from './retention.js'

const MAX_ATTEMPTS = 8
// 可证暂缓（总管回合中）不是失败：给它更长的重试窗口（2s × 150 ≈ 5 分钟），
// 回合结束后仍可投递。不可信目标/通道缺失仍按 MAX_ATTEMPTS 停止。
const MAX_DEFERRED_ATTEMPTS = 150
const attemptCapOf = row => (row?.status === 'pending' ? MAX_DEFERRED_ATTEMPTS : MAX_ATTEMPTS)

export function noticeMessage(content, source) {
  const deepFreeze = value => {
    if (value !== null && typeof value === 'object') {
      for (const key of Object.keys(value)) deepFreeze(value[key])
      Object.freeze(value)
    }
    return value
  }
  return deepFreeze({ id: randomUUID(), role: 'user', content: structuredClone(content), source: structuredClone(source) })
}

// ---- shared native notice primitives (also used by T52b periodic reports) ----

/**
 * Resolve the ONE registered manager main session for a record's space, with
 * the #55 rules: only the unique main session recorded on the space's intake
 * records counts, and it must still be a member of the space's coordinating
 * (or single-repo) workspace. The takeover session is never a fallback.
 */
export function resolveManagerSession(record, intakes, { store = null, workspaceRegistry = null } = {}) {
  const candidate = typeof record?.mainSessionId === 'string' && record.mainSessionId !== '' ? record.mainSessionId : null
  if (candidate === null) return { ok: false, reason: 'no registered main session (takeover session is never used as a fallback)' }
  const sameSpace = intakes.filter(item => item.spaceId === record.spaceId)
  const registered = new Set(sameSpace.map(item => item.mainSessionId).filter(id => typeof id === 'string' && id !== ''))
  if (registered.size !== 1 || !registered.has(candidate)) {
    return { ok: false, reason: 'main session registration is not unique for this space' }
  }
  if (!workspaceRegistry || typeof workspaceRegistry.list !== 'function') return { ok: false, reason: 'native workspace registry unavailable' }
  const workspace = workspaceRegistry.list().find(item => Array.isArray(item.sessionIds) && item.sessionIds.includes(candidate)) ?? null
  if (!workspace) return { ok: false, reason: 'main session is not a member of any registered workspace' }
  const space = store?.getSpace?.(record.spaceId) ?? null
  if (!space) return { ok: false, reason: 'space binding unavailable' }
  const primary = space.homeRepoMode ? space.homeRepo : space.repo
  if (workspace.id !== primary?.workspaceId) return { ok: false, reason: 'main session is outside the coordinating workspace' }
  return { ok: true, sessionId: candidate, workspaceId: workspace.id }
}

export async function ensureLiveAgent(sessionId, { agents = null, sessionController = null } = {}) {
  if (agents && typeof agents.get === 'function') {
    const live = agents.get(sessionId)
    if (live !== undefined && live !== null) return live
  }
  if (sessionController && typeof sessionController.resolveAgent === 'function') {
    const found = await sessionController.resolveAgent(sessionId)
    if (found !== null && typeof found === 'object' && 'error' in found) throw found.error
    if (found?.agent !== undefined) return found.agent
  }
  return null
}

// 已存在的原生 notice 核对：只读会话持久事件（有界），在 user/message 与
// agent/inbox/spliced 中查找携带同一稳定信封 id 的 [PREFIX] 信封。找到 = 可证
// 已送达；找不到 ≠ 从未发送（日志可能滞后），保持待核实。信封字段名可配，
// 周期报告使用 runId 而不是 reminderId。
export async function nativeNoticeExists(sessionId, envelopeId, { prefix = '[HIVE-REMINDER] ', sourceKind = 'hive-reminder', idField = 'reminderId', sessionController = null } = {}) {
  if (!sessionController || typeof sessionController.events !== 'function') return null
  try {
    const page = await sessionController.events({ address: { kind: 'session', sessionId }, maxMessages: 500 }, AbortSignal.timeout(10_000))
    const records = Array.isArray(page?.records) ? page.records : []
    const events = records.map(record => record?.type === 'event' ? record.event : record).filter(Boolean)
    const messages = events.flatMap(event => event.type === 'agent/inbox/spliced' && Array.isArray(event.data?.inserted) ? event.data.inserted : [])
    return messages.some(message => message.source?.kind === sourceKind && (message.content ?? []).some(block => {
      if (block.type !== 'text' || !block.text?.startsWith(prefix)) return false
      try { return JSON.parse(block.text.slice(prefix.length))[idField] === envelopeId } catch { return false }
    }))
  } catch {
    return null
  }
}

// 宿主原生通知能力：非唤醒式 Agent.inject 通知（与负责人章程同一通道）。
// 会话失联（无 live agent 且无法恢复）如实记 unavailable；宿主未提供该能力记
// unsupported。绝不回退到 sessionController.prompt——那会替用户启动一轮回合。
export async function attemptNoticeDelivery({ sessionId, envelope, summary, agents = null, sessionController = null, sourceKind = 'hive-reminder', canInject = null }) {
  const injectable = (agents && typeof agents.get === 'function') || (sessionController && typeof sessionController.resolveAgent === 'function')
  if (!injectable) return { status: 'unsupported', error: 'host native agent/sessionController unavailable this run' }
  try {
    const agent = await ensureLiveAgent(sessionId, { agents, sessionController })
    if (canInject && !canInject()) return { status: 'cancelled-disabled' }
    if (!agent || typeof agent.inject !== 'function') {
      return { status: 'unavailable', error: 'manager session ' + sessionId + ' has no live agent to receive the notice' }
    }
    // 不打断正在执行的回合：agent 处于回合中时转为 pending，由后续 tick 安静重试。
    if (typeof agent.status === 'string' && agent.status !== 'idle') {
      return { status: 'pending', error: 'manager session agent is mid-turn; delivery deferred to a quiet moment' }
    }
    agent.inject(noticeMessage([{ type: 'text', text: envelope }], { kind: sourceKind, form: 'notice', summary }))
    return { status: 'delivered' }
  } catch (error) {
    return { status: 'unavailable', error: String(error?.message ?? error).slice(0, 500) }
  }
}

function validateLedger(document) {
  if (!document || document.version !== 1 || typeof document.reminders !== 'object' || document.reminders === null || Array.isArray(document.reminders)) {
    throw new Error('dsh-ghost-hive: unsupported reminders ledger format')
  }
  return document
}

/**
 * Reminder service over the already-open stores. `ctx` supplies the native
 * agents/sessionController used for the non-waking notice injection.
 */
export function createReminderService({ ctx, stateDir, intakeStore, executionStore, store = null, inboxReads = null, logger = null, supervisionEntries = null }) {
  if (!intakeStore || typeof intakeStore.listTakeovers !== 'function') throw new Error('dsh-ghost-hive: reminders need the intake store')
  if (!executionStore || typeof executionStore.list !== 'function') throw new Error('dsh-ghost-hive: reminders need the execution store')
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const filePath = path.join(stateDir, 'reminders.json')
  let document
  let epoch = 0
  if (fs.existsSync(filePath)) {
    document = validateLedger(JSON.parse(fs.readFileSync(filePath, 'utf8')))
  } else {
    document = { version: 1, reminders: {}, timelines: {} }
    persist()
  }
  // T46a: one alert record per issue timeline. Older ledgers are migrated in
  // place without sending anything: existing rows keep their seals and the
  // first scan only seeds the timeline revision they already covered.
  if (typeof document.timelines !== 'object' || document.timelines === null || Array.isArray(document.timelines)) {
    document.timelines = {}
    persist()
  }

  function persist() {
    const temp = filePath + '.' + process.pid + '.tmp'
    fs.writeFileSync(temp, JSON.stringify(document, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, filePath)
  }

  const svc = name => (typeof ctx?.get === 'function' ? ctx.get(name) : ctx?.[name])

  function reminderEvents(nowMs = Date.now()) {
    const intakes = intakeStore.listTakeovers()
    const executions = executionStore.list()
    const executionByKey = new Map(executions.map(record => [String(record.issueKey), record]))
    const intakeByKey = new Map(intakes.map(record => [record.repoKey + '#' + record.number, record]))
    const events = []
    const directAlerts = new Map()
    for (const record of intakes) {
      const execution = executionByKey.get(record.repoKey + '#' + record.number) ?? null
      // 过期事件不再生成新提醒：历史地平线与收件箱读取一致。
      for (const event of filterHistoryEvents(deriveIssueEvents(record, execution), nowMs)) {
        if (!REMINDER_LANES.has(event.lane)) continue
        event.major = majorFactsOf(event)
        if (event.type === 'model-limit') {
          if (record.issueState === 'CLOSED' || record.scope?.state === 'cancelled') continue
          const previous = directAlerts.get(event.id)
          if (!previous || String(event.at ?? '') > String(previous.event.at ?? '')) directAlerts.set(event.id, { event, record })
          continue
        }
        events.push({ event, record })
      }
    }
    // T50a: supervision alerts reuse the same intake routing and the same
    // stable event id, so one interruption never reminds twice.
    if (typeof supervisionEntries === 'function') {
      for (const entry of supervisionEntries() ?? []) {
        // 与任务事件同一 30 天地平线过滤；已关闭或已撤销范围不再是 active issue 提醒对象。
        for (const event of filterHistoryEvents(supervisionEvents(entry), nowMs)) {
          if (!REMINDER_LANES.has(event.lane)) continue
          const record = intakeByKey.get(event.issueKey)
          if (!record || record.issueState === 'CLOSED' || record.scope?.state === 'cancelled') continue
          event.major = event.major ?? majorFactsOf(event)
          events.push({ event, record })
          directAlerts.set(event.id, { event, record, supervision: true })
        }
      }
    }
    // T46a: the same events, grouped into one timeline per issue with the
    // current read receipts. No second event source and no extra task store.
    const reads = typeof inboxReads?.list === 'function' ? inboxReads.list() : new Map()
    const timelines = buildTimelines(events.map(({ event }) => event), reads)
    return { intakes, timelines, directAlerts }
  }

  // A row's lifetime starts at the EVENT'S own time, never at delivery or
  // retry updates. New and retried rows pin eventAt from the event (an unknown
  // event time stays null and is kept, never guessed); rows written before
  // eventAt existed are pinned from the matching timeline event when it is
  // still identifiable, otherwise the old firstAlertAt fallback stays.
  function eventAtOf(row, event = null) {
    if (row && Object.prototype.hasOwnProperty.call(row, 'eventAt')) return row.eventAt
    return event ? (event.at ?? null) : undefined
  }

  function shortHash(text) {
    let hash = 2166136261
    for (let i = 0; i < text.length; i++) { hash ^= text.charCodeAt(i); hash = Math.imul(hash, 16777619) }
    return (hash >>> 0).toString(16).padStart(8, '0')
  }

  function envelopeOf({ rowId, timeline, event, material, reason, alertNumber, sessionId }) {
    const facts = majorFactsOf(event) ?? null
    return '[HIVE-REMINDER] ' + JSON.stringify({
      reminderId: rowId, eventId: event.id, kind: event.type, lane: event.lane,
      issueKey: timeline.issueKey, title: timeline.title,
      spaceId: timeline.spaceId, spaceName: timeline.spaceName, at: event.at, sessionId,
      timelineId: timeline.issueKey, revision: material.revision, alertNumber, reason,
      readAt: timeline.read?.readAt ?? null,
      expectation: facts?.expectation ?? null, change: facts?.change ?? null,
      action: facts?.action ?? null, evidence: facts?.evidence ?? [],
    })
  }

  // 写封条：先记 sending（同一稳定提醒身份）再 inject；进程在两者之间退出时，
  // 重启后只核对原生日志，绝不盲目重发。T46a 只改变“何时再次提醒”，
  // 不改变通知身份与非唤醒通道：同一问题聚合，实质变化才开新封条。
  async function runScan() {
    const runEpoch = epoch
    const nowMs = Date.now()
    const now = new Date(nowMs).toISOString()
    // reminderEvents 已套用 30 天地平线：过期历史既不显示也不再生成新提醒，
    // 未决任务投影更不在提醒扫描内（待办不携带旧提醒，不重发）。
    const { intakes, timelines, directAlerts } = reminderEvents(nowMs)
    const timelineByKey = new Map(timelines.map(timeline => [timeline.issueKey, timeline]))
    const recordByKey = new Map(intakes.map(record => [record.repoKey + '#' + record.number, record]))

    // 1. 核对封条：上次在 inject 与落账之间退出时，只查原生日志，绝不重发。
    for (const [rowId, existing] of Object.entries(document.reminders)) {
      if (runEpoch !== epoch) return
      if (existing.status !== 'sending' || directAlerts.has(rowId)) continue
      if (!timelineByKey.has(existing.issueKey)) continue
      // 封条身份是行 id（首次提醒即事件 id，再次提醒带版本后缀），核对同一身份。
      const found = await nativeNoticeExists(existing.sessionId, existing.id, { sessionController: svc('sessionController') })
      if (runEpoch !== epoch) return
      const sealedEventAt = eventAtOf(existing, timelineByKey.get(existing.issueKey)?.entries.find(entry => entry.id === existing.eventId) ?? null)
      document.reminders[rowId] = { ...existing, ...(sealedEventAt === undefined ? {} : { eventAt: sealedEventAt }), status: found === true ? 'delivered' : 'unverified', deliveredAt: found === true ? (existing.deliveredAt ?? now) : existing.deliveredAt ?? null, error: found === true ? null : 'sealed before send; native log could not prove the outcome, not re-sent', updatedAt: now }
      const timelineRecord = document.timelines[existing.issueKey]
      if (timelineRecord?.lastRowId === rowId) document.timelines[existing.issueKey] = { ...timelineRecord, lastStatus: document.reminders[rowId].status, lastError: document.reminders[rowId].error, updatedAt: now }
      persist()
    }

    // 2. 重试仍是当前版本的可证暂缓/失败提醒（同一封条、同一非唤醒身份）。
    //    已送达/已核无证的封条天然不在此列，旧事件身份保持稳定。
    for (const timeline of timelines) {
      if (runEpoch !== epoch) return
      const timelineRecord = document.timelines[timeline.issueKey]
      if (!timelineRecord?.lastRowId) continue
      const row = document.reminders[timelineRecord.lastRowId]
      if (!row || !['pending', 'unavailable', 'unsupported'].includes(row.status)) continue
      // 已被更新版本取代的封条不再重试，也不再无限安排定时器。
      if (typeof row.revision === 'string' && row.revision !== timeline.material.revision) {
        const supersededEventAt = eventAtOf(row, timeline.entries.find(entry => entry.id === row.eventId) ?? null)
        document.reminders[row.id] = { ...row, ...(supersededEventAt === undefined ? {} : { eventAt: supersededEventAt }), status: 'unverified', error: 'superseded by a newer material revision; not re-sent', supersededAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
        persist()
        continue
      }
      if ((row.attempts ?? 0) >= attemptCapOf(row)) continue
      const representative = representativeMaterial(timeline)
      const event = timeline.entries.find(entry => entry.id === representative?.eventId) ?? null
      const target = resolveManagerSession(recordByKey.get(timeline.issueKey), intakes, { store, workspaceRegistry: svc('workspaceRegistry') })
      if (!target.ok || !representative || !event) {
        const retryEvent = event ?? timeline.entries.find(entry => entry.id === row.eventId) ?? null
        const retryEventAt = eventAtOf(row, retryEvent)
        document.reminders[row.id] = { ...row, ...(retryEventAt === undefined ? {} : { eventAt: retryEventAt }), sessionId: target.ok ? row.sessionId : null, status: 'unavailable', attempts: (row.attempts ?? 0) + 1, error: target.ok ? 'representative event missing' : target.reason, updatedAt: new Date().toISOString() }
        document.timelines[timeline.issueKey] = { ...timelineRecord, lastStatus: 'unavailable', lastError: document.reminders[row.id].error, updatedAt: new Date().toISOString() }
        persist()
        continue
      }
      const envelope = envelopeOf({ rowId: row.id, timeline, event, material: timeline.material, reason: row.reason ?? 'first-material', alertNumber: row.alertNumber ?? 1, sessionId: target.sessionId })
      const summary = 'Hive 提醒：' + timeline.issueKey + ' ' + (timeline.title ?? '') + ' · ' + event.type
      // 与 #89 原语义一致：重试前先把递增尝试次数的封条落盘，进程在投递与回写之间退出也只核对原生日志。
      document.reminders[row.id] = { ...row, ...(eventAtOf(row, event) === undefined ? {} : { eventAt: eventAtOf(row, event) }), sessionId: target.sessionId, status: 'sending', attempts: (row.attempts ?? 0) + 1, error: null, sealedAt: now, updatedAt: now }
      document.timelines[timeline.issueKey] = { ...timelineRecord, lastStatus: 'sending', lastError: null, updatedAt: now }
      persist()
      if (runEpoch !== epoch) return
      const outcome = await attemptNoticeDelivery({ sessionId: target.sessionId, envelope, summary, agents: svc('agents'), sessionController: svc('sessionController'), canInject: () => runEpoch === epoch })
      if (runEpoch !== epoch) return
      document.reminders[row.id] = { ...document.reminders[row.id], status: outcome.status, deliveredAt: outcome.status === 'delivered' ? new Date().toISOString() : row.deliveredAt ?? null, error: outcome.error ?? null, updatedAt: new Date().toISOString() }
      document.timelines[timeline.issueKey] = { ...document.timelines[timeline.issueKey], lastStatus: outcome.status, lastError: outcome.error ?? null, updatedAt: new Date().toISOString() }
      persist()
    }

    // 3. 每个问题时间线只按“实质变化”决定首次/再次提醒。重复报告与普通补充
    //    得到同一 revision，永远不会开新封条。
    for (const timeline of timelines) {
      if (runEpoch !== epoch) return
      const timelineRecord = document.timelines[timeline.issueKey] ?? null
      const legacyRow = timelineRecord === null
        ? Object.values(document.reminders).filter(row => row.issueKey === timeline.issueKey && row.supervision !== true && row.type !== 'model-limit').sort((a, b) => String(a.updatedAt ?? '').localeCompare(String(b.updatedAt ?? ''))).at(-1) ?? null
        : null
      const plan = legacyRow
        ? { kind: 'seed', revision: timeline.material.revision, material: timeline.material, alertNumber: 1 }
        : planTimelineAlert(timeline, timelineRecord, { nowMs })
      if (!plan) continue
      if (plan.kind === 'seed') {
        document.timelines[timeline.issueKey] = { issueKey: timeline.issueKey, alertedRevision: plan.revision, material: plan.material, alertCount: plan.alertNumber ?? 0, lastRowId: legacyRow?.id ?? null, lastStatus: legacyRow?.status ?? null, lastError: legacyRow?.error ?? null, updatedAt: now }
        persist()
        continue
      }
      if (plan.kind === 'advance') {
        document.timelines[timeline.issueKey] = { ...(timelineRecord ?? { issueKey: timeline.issueKey }), alertedRevision: plan.revision, material: plan.material, updatedAt: now }
        persist()
        continue
      }
      const representative = representativeMaterial(timeline)
      const event = timeline.entries.find(entry => entry.id === representative?.eventId) ?? null
      if (!event) continue
      const rowId = plan.alertNumber === 1 ? event.id : event.id + '/re-alert/' + plan.alertNumber + '/' + shortHash(plan.revision)
      const existing = document.reminders[rowId]
      if (existing && (existing.status === 'delivered' || existing.status === 'unverified' || existing.status === 'sending')) {
        document.timelines[timeline.issueKey] = { ...(timelineRecord ?? { issueKey: timeline.issueKey }), alertedRevision: plan.revision, material: plan.material, alertCount: plan.alertNumber, lastRowId: rowId, lastStatus: existing.status, lastError: existing.error ?? null, updatedAt: now }
        persist()
        continue
      }
      const target = resolveManagerSession(recordByKey.get(timeline.issueKey), intakes, { store, workspaceRegistry: svc('workspaceRegistry') })
      if (!target.ok) {
        document.reminders[rowId] = { id: rowId, eventId: event.id, issueKey: timeline.issueKey, spaceId: timeline.spaceId, title: timeline.title, lane: event.lane, type: event.type, sessionId: null, status: 'unavailable', revision: plan.revision, reason: plan.reason, alertNumber: plan.alertNumber, firstAlertAt: existing?.firstAlertAt ?? now, eventAt: event.at ?? null, attempts: (existing?.attempts ?? 0) + 1, error: target.reason, updatedAt: now }
        document.timelines[timeline.issueKey] = { ...(timelineRecord ?? { issueKey: timeline.issueKey }), alertedRevision: plan.revision, material: plan.material, alertCount: plan.alertNumber, lastRowId: rowId, lastStatus: 'unavailable', lastError: target.reason, updatedAt: now }
        persist()
        continue
      }
      const sessionId = target.sessionId
      const envelope = envelopeOf({ rowId, timeline, event, material: plan.material, reason: plan.reason, alertNumber: plan.alertNumber, sessionId })
      const summary = 'Hive 提醒：' + timeline.issueKey + ' ' + (timeline.title ?? '') + ' · ' + event.type + (plan.reason === 'first-material' ? '' : '（已读后再次变化 ' + plan.reason + '）')
      // 封条先落盘，再投递。
      document.reminders[rowId] = { id: rowId, eventId: event.id, issueKey: timeline.issueKey, spaceId: timeline.spaceId, title: timeline.title, lane: event.lane, type: event.type, sessionId, status: 'sending', revision: plan.revision, reason: plan.reason, alertNumber: plan.alertNumber, firstAlertAt: existing?.firstAlertAt ?? now, eventAt: event.at ?? null, deliveredAt: null, attempts: (existing?.attempts ?? 0) + 1, error: null, sealedAt: now, updatedAt: now }
      document.timelines[timeline.issueKey] = { ...(timelineRecord ?? { issueKey: timeline.issueKey }), alertedRevision: plan.revision, material: plan.material, alertCount: plan.alertNumber, lastRowId: rowId, lastStatus: 'sending', lastError: null, updatedAt: now }
      persist()
      if (runEpoch !== epoch) return
      const outcome = await attemptNoticeDelivery({ sessionId, envelope, summary, agents: svc('agents'), sessionController: svc('sessionController'), canInject: () => runEpoch === epoch })
      if (runEpoch !== epoch) return
      document.reminders[rowId] = { ...document.reminders[rowId], status: outcome.status, deliveredAt: outcome.status === 'delivered' ? new Date().toISOString() : null, error: outcome.error ?? null, updatedAt: new Date().toISOString() }
      document.timelines[timeline.issueKey] = { ...document.timelines[timeline.issueKey], lastStatus: outcome.status, lastError: outcome.error ?? null, updatedAt: new Date().toISOString() }
      persist()
    }

    // 监督告警与模型限额按稳定事件身份投递，复用封条、保留期限和重试。
    for (const { event, record, supervision } of directAlerts.values()) {
      if (runEpoch !== epoch) return
      const rowId = event.id
      const existing = document.reminders[rowId]
      if (existing && (existing.status === 'delivered' || existing.status === 'unverified')) continue
      if (existing && existing.status === 'sending') {
        const found = await nativeNoticeExists(existing.sessionId, rowId, { sessionController: svc('sessionController') })
        if (runEpoch !== epoch) return
        document.reminders[rowId] = { ...existing, status: found === true ? 'delivered' : 'unverified', deliveredAt: found === true ? (existing.deliveredAt ?? now) : existing.deliveredAt ?? null, error: found === true ? null : 'sealed before send; native log could not prove the outcome, not re-sent', updatedAt: now }
        persist()
        continue
      }
      if (existing && !['pending', 'unavailable', 'unsupported'].includes(existing.status)) continue
      if (existing && (existing.attempts ?? 0) >= attemptCapOf(existing)) continue
      const target = resolveManagerSession(record, intakes, { store, workspaceRegistry: svc('workspaceRegistry') })
      if (!target.ok) {
        document.reminders[rowId] = { id: rowId, eventId: event.id, issueKey: event.issueKey, spaceId: record.spaceId, lane: event.lane, type: event.type, ...(supervision === true ? { supervision: true } : {}), sessionId: null, status: 'unavailable', attempts: (existing?.attempts ?? 0) + 1, firstAlertAt: existing?.firstAlertAt ?? now, eventAt: event.at ?? null, error: target.reason, updatedAt: now }
        persist()
        continue
      }
      const envelope = envelopeOf({ rowId, timeline: { issueKey: event.issueKey, title: record.title ?? event.issueKey, spaceId: record.spaceId, spaceName: null, read: null }, event, material: { revision: rowId }, reason: 'first-material', alertNumber: 1, sessionId: target.sessionId })
      const summaryText = (supervision === true ? 'Hive 监督提醒：' : 'Hive 提醒：') + event.issueKey + ' ' + event.type
      document.reminders[rowId] = { id: rowId, eventId: event.id, issueKey: event.issueKey, spaceId: record.spaceId, lane: event.lane, type: event.type, ...(supervision === true ? { supervision: true } : {}), sessionId: target.sessionId, status: 'sending', firstAlertAt: existing?.firstAlertAt ?? now, eventAt: event.at ?? null, deliveredAt: null, attempts: (existing?.attempts ?? 0) + 1, error: null, sealedAt: now, updatedAt: now }
      persist()
      const outcome = await attemptNoticeDelivery({ sessionId: target.sessionId, envelope, summary: summaryText, agents: svc('agents'), sessionController: svc('sessionController'), canInject: () => runEpoch === epoch })
      if (runEpoch !== epoch) return
      document.reminders[rowId] = { ...document.reminders[rowId], status: outcome.status, deliveredAt: outcome.status === 'delivered' ? new Date().toISOString() : null, error: outcome.error ?? null, updatedAt: new Date().toISOString() }
      persist()
    }
    const needsDirectRetry = Object.values(document.reminders).some(row => directAlerts.has(row.id) && (row.status === 'pending' || row.status === 'unavailable' || row.status === 'unsupported') && (row.attempts ?? 0) < attemptCapOf(row))

    // 4. 只为仍可重试的行安排一次合并重试；同一时刻最多一个定时器。
    const needsRetry = Object.values(document.reminders).some(row => {
      if (row.supervision === true || row.type === 'model-limit') return false
      const timeline = timelineByKey.get(row.issueKey)
      if (!timeline) return false
      if (typeof row.revision === 'string' && row.revision !== timeline.material.revision) return false
      return (row.status === 'pending' || row.status === 'unavailable' || row.status === 'unsupported')
        && (row.attempts ?? 0) < attemptCapOf(row)
    })
    if (runEpoch !== epoch) return
    scheduleRetry(needsRetry || needsDirectRetry)
  }

  let retryTimer = null
  function scheduleRetry(needed) {
    if (!needed) {
      if (retryTimer !== null) { clearTimeout(retryTimer); retryTimer = null }
      return
    }
    if (retryTimer !== null) return
    const timerEpoch = epoch
    retryTimer = setTimeout(() => {
      retryTimer = null
      if (timerEpoch !== epoch) return
      scan()
    }, 2000)
    retryTimer.unref?.()
  }

  // 顺序化扫描：store 写入钩子可能并发触发，链式执行保证台账一次只写一遍。
  let chain = Promise.resolve()
  function scan() {
    // 排队时固定 epoch：clearAll/dispose 之前排入的扫描即使后于新扫描执行，也不得按新 epoch 重跑。
    const queuedEpoch = epoch
    chain = chain.then(() => (queuedEpoch !== epoch ? undefined : runScan())).catch(error => {
      try { logger?.warn?.('dsh-ghost-hive reminders: ' + (error?.stack ?? error)) } catch { /* logger optional */ }
    })
    return chain
  }

  /** 注销插件时取消合并后的回调/定时器（index.js 在 ctx.effect 清理里调用）。 */
  function dispose() {
    epoch += 1
    if (retryTimer !== null) { clearTimeout(retryTimer); retryTimer = null }
  }
  return {
    scan,
    dispose,
    /**
     * Explicit human-confirmed clear: invalidates in-flight/queued pre-clear
     * scans via epoch, cancels retry timer, resets memory and disk ledger.
     */
    clearAll() {
      epoch += 1
      if (retryTimer !== null) { clearTimeout(retryTimer); retryTimer = null }
      document = { version: 1, reminders: {}, timelines: {} }
      persist()
    },
    /**
     * Drop ledger rows older than the history horizon. Lifetime starts at
     * firstAlertAt (the event's own age), so later delivery/retry updates never
     * extend it. A sealed 'sending' row is kept: the next scan verifies it
     * against the native log before any decision (never a blind re-send).
     */
    pruneHistory({ nowMs = Date.now(), retentionMs = HISTORY_RETENTION_MS } = {}) {
      let removed = 0
      for (const [id, row] of Object.entries(document.reminders)) {
        if (row?.status === 'sending') continue
        // Event time is the shared clock. Rows written before eventAt existed fall
        // back to firstAlertAt; a known-null event time is kept, never guessed.
        const at = Object.prototype.hasOwnProperty.call(row ?? {}, 'eventAt') ? row.eventAt : (row?.firstAlertAt ?? row?.updatedAt)
        if (at === null || at === undefined) continue
        if (!isHistoryExpired(at, nowMs, retentionMs)) continue
        delete document.reminders[id]
        removed += 1
      }
      // A timeline alert record keeps its aggregate revision (the minimal
      // identity needed to avoid duplicate alerts) but never retains expired
      // event summaries just because the timeline is still active: entries
      // older than their own horizon are trimmed. A timeline with no remaining
      // material entries and no remaining reminder rows is dropped entirely.
      let trimmed = 0
      const rowIssueKeys = new Set(Object.values(document.reminders).map(row => row?.issueKey))
      for (const [key, record] of Object.entries(document.timelines)) {
        const entries = Array.isArray(record?.material?.entries) ? record.material.entries : null
        if (entries === null) continue
        const kept = entries.filter(entry => !isHistoryExpired(entry?.at, nowMs, retentionMs))
        if (kept.length === entries.length) continue
        trimmed += entries.length - kept.length
        if (kept.length === 0 && !rowIssueKeys.has(key)) { delete document.timelines[key]; continue }
        document.timelines[key] = { ...record, material: { ...record.material, entries: kept, count: kept.length } }
      }
      if (removed > 0 || trimmed > 0) persist()
      return { removed }
    },
    ledger() { return new Map(Object.entries(document.reminders).map(([id, record]) => [id, structuredClone(record)])) },
    /** One record per issue timeline (alerted/read revision); never a task store. */
    timelineAlerts() { return new Map(Object.entries(document.timelines).map(([key, record]) => [key, structuredClone(record)])) },
    summary() {
      const summary = { delivered: 0, pending: 0, unverified: 0, unavailable: 0, unsupported: 0, total: Object.keys(document.reminders).length }
      for (const record of Object.values(document.reminders)) {
        if (Object.prototype.hasOwnProperty.call(summary, record.status)) summary[record.status] += 1
        else summary.pending += 1
      }
      return summary
    },
  }
}

export default createReminderService
