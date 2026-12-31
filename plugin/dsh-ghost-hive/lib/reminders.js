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
import { isSummaryIntake } from './owner/convert.js'
import { HISTORY_RETENTION_MS, filterHistoryEvents, isHistoryExpired } from './retention.js'
import { spaceLifecycleOf } from './store.js'
import { allSpaceRepos, repositoryKey, resolveRepository } from './multi-repo.js'
import { resolveCurrentRoleSession, ticketRef, recordMatchesTicket } from './routing/address.js'
import { nativeAlerts } from './inbox/native-alerts.js'
import { isBusinessRepo } from './standalone/model.js'

const MAX_ATTEMPTS = 8
// #139 user-managed timed inbox reminders reuse this ledger and the ONE slow
// host tick (index.js), never a second scheduler. Ordinary notices only enter
// the inbox ledger; an optional native notice is the same non-waking inject.
export const REMINDER_RULE_PREFIX = '[HIVE-REMINDER-RULE] '
export const REMINDER_RULE_SOURCE_KIND = 'hive-reminder-rule'
// #166 timed wake of one fixed native session. Unlike an ordinary reminder
// (inbox row + optional non-waking notice), this sends one native user prompt
// into the stored session id. The native accepted receipt proves admission to
// that session's inbox only; it is never evidence that the work finished.
export const REMINDER_WAKE_PREFIX = '[HIVE-REMINDER-WAKE] '
export const REMINDER_WAKE_REQUEST_PREFIX = 'hive-reminder-wake:'
export const MAX_RULE_TITLE = 120
export const MAX_RULE_MESSAGE = 2000
export const MAX_RULE_INTERVAL_MINUTES = 525600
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
  if (record?.standalone) return resolveStandaloneReminderSession(record, { store, workspaceRegistry })
  const candidate = typeof record?.mainSessionId === 'string' && record.mainSessionId !== '' ? record.mainSessionId : null
  if (candidate === null) return { ok: false, reason: 'no registered main session (takeover session is never used as a fallback)' }
  const sameSpace = intakes.filter(item => item.spaceId === record.spaceId && !item.standalone)
  const registered = new Set(sameSpace.map(item => item.mainSessionId).filter(id => typeof id === 'string' && id !== ''))
  if (registered.size !== 1 || !registered.has(candidate)) {
    return { ok: false, reason: 'main session registration is not unique for this space' }
  }
  if (!workspaceRegistry || typeof workspaceRegistry.list !== 'function') return { ok: false, reason: 'native workspace registry unavailable' }
  const workspace = workspaceRegistry.list().find(item => Array.isArray(item.sessionIds) && item.sessionIds.includes(candidate)) ?? null
  if (!workspace) return { ok: false, reason: 'main session is not a member of any registered workspace' }
  const space = store?.getSpace?.(record.spaceId) ?? null
  if (!space) return { ok: false, reason: 'space binding unavailable' }
  const primary = space.multiRepoMode ? space.coordinationRepo : space.repo
  if (workspace.id !== primary?.workspaceId) return { ok: false, reason: 'main session is outside the coordinating workspace' }
  return { ok: true, sessionId: candidate, workspaceId: workspace.id }
}

/**
 * Standalone business issues are managed by their own repository owner, never
 * by the space's coordination main session. Record snapshots may carry
 * mainSessionId=null (taken over before any coordination intake) or the space's
 * recorded main session, so both are ignored here. Resolve the current business
 * repo owner session from the live binding only
 * and require membership in that business repo's bound workspace; if none is
 * valid, fail closed (unavailable) rather than misdelivering.
 */
export function resolveStandaloneReminderSession(record, { store = null, workspaceRegistry = null } = {}) {
  const space = store?.getSpace?.(record?.spaceId) ?? null
  if (!space) return { ok: false, reason: 'standalone space binding unavailable' }
  const snapshot = record?.standalone
  if (!snapshot || snapshot.repoKey !== record.repoKey) return { ok: false, reason: 'standalone repository does not match intake record' }
  const repo = allSpaceRepos(space).find(item => repositoryKey(item) === record.repoKey) ?? null
  if (!repo || !isBusinessRepo(space, repo)) return { ok: false, reason: 'standalone target is not a business repository of the space' }
  if (snapshot.workspaceId !== repo.workspaceId) return { ok: false, reason: 'standalone workspace does not match current business repository binding' }
  if (snapshot.ownerId && repo.owner?.id && snapshot.ownerId !== repo.owner.id) return { ok: false, reason: 'standalone owner identity does not match current business repository owner' }
  if (!workspaceRegistry || (typeof workspaceRegistry.get !== 'function' && typeof workspaceRegistry.list !== 'function')) return { ok: false, reason: 'native workspace registry unavailable' }
  const workspace = (typeof workspaceRegistry.get === 'function' ? workspaceRegistry.get(repo.workspaceId) ?? null : null)
    ?? (typeof workspaceRegistry.list === 'function' ? workspaceRegistry.list().find(item => item.id === repo.workspaceId) ?? null : null)
  if (!workspace || !Array.isArray(workspace.sessionIds)) return { ok: false, reason: 'business repository workspace is unavailable in native registry' }
  // A non-empty current owner session is the sole authority after reassignment:
  const candidate = repo.owner?.sessionId
  const sessionId = typeof candidate === 'string' && candidate.trim() && workspace.sessionIds.includes(candidate) ? candidate : null
  if (!sessionId) return { ok: false, reason: 'standalone business owner session is unavailable in the bound business workspace' }
  return { ok: true, sessionId, workspaceId: workspace.id }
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

/**
 * Resolve the trusted manager target for ONE space's optional extra notice.
 * Space.managerSessionId and same-space intake.mainSessionId declarations are
 * MERGED: zero declarations, more than one distinct claim (conflict), a session
 * outside the coordinating workspace, and paused/archived spaces all fail
 * closed with an explicit reason. The inbox occurrence itself is independent.
 */
export function resolveSpaceManagerTarget({ spaceId, intakes = [], store = null, workspaceRegistry = null, managerHandoverStore = null } = {}) {
  const space = store?.getSpace?.(spaceId) ?? null
  if (!space) return { ok: false, reason: 'space binding unavailable' }
  const lifecycle = spaceLifecycleOf(space)
  if (lifecycle !== 'active') return { ok: false, lifecycle, reason: 'space is ' + lifecycle + '; extra session notice skipped (inbox delivery continues)' }
  const managerClaim = typeof space.managerSessionId === 'string' && space.managerSessionId.trim() !== '' ? space.managerSessionId.trim() : null
  const declared = new Set()
  for (const record of Array.isArray(intakes) ? intakes : []) {
    if (record?.spaceId !== space.id) continue
    if (typeof record.mainSessionId === 'string' && record.mainSessionId.trim() !== '') declared.add(record.mainSessionId.trim())
  }
  if (managerClaim !== null) declared.add(managerClaim)
  if (declared.size === 0) return { ok: false, lifecycle, reason: 'no registered main session (takeover session is never used as a fallback)' }
  const ledger = managerHandoverStore && typeof managerHandoverStore.getSpace === 'function' ? managerHandoverStore.getSpace(space.id) : null
  const ledgerCurrent = typeof ledger?.current?.sessionId === 'string' && ledger.current.sessionId.trim() !== '' ? ledger.current.sessionId.trim() : null
  const committedHandovers = (Array.isArray(ledger?.history) ? ledger.history : []).filter(item => item && item.kind === 'handover' && item.status === 'committed')
  if (managerClaim !== null) {
    if (committedHandovers.some(item => item.fromSessionId === managerClaim)) {
      return { ok: false, lifecycle, reason: 'space manager session ' + managerClaim + ' has already handed over (retired)' }
    }
    if (ledgerCurrent !== null && ledgerCurrent !== managerClaim) {
      return { ok: false, lifecycle, reason: 'main session registration conflict: space manager ' + managerClaim + ' does not match handover ledger current ' + ledgerCurrent }
    }
  }
  // A committed handover chain ending at the current space manager explains old
  // intake claims that still name retired managers; anything else stays a conflict.
  const retired = new Set()
  if (ledgerCurrent !== null && managerClaim !== null && ledgerCurrent === managerClaim) {
    retired.add(ledgerCurrent)
    let expanded = true
    while (expanded) {
      expanded = false
      for (const item of committedHandovers) {
        if (typeof item.toSessionId !== 'string' || typeof item.fromSessionId !== 'string' || item.fromSessionId === '') continue
        if (retired.has(item.toSessionId) && !retired.has(item.fromSessionId)) {
          retired.add(item.fromSessionId)
          expanded = true
        }
      }
    }
  }
  const effective = new Set()
  for (const claim of declared) {
    if (claim === managerClaim || !retired.has(claim)) effective.add(claim)
  }
  if (effective.size !== 1) return { ok: false, lifecycle, reason: 'main session registration is not unique for this space (manager and intake claims conflict)' }
  const sessionId = [...effective][0]
  if (ledgerCurrent !== null && sessionId !== ledgerCurrent) {
    return { ok: false, lifecycle, reason: 'main session registration conflict: resolved ' + sessionId + ' does not match handover ledger current ' + ledgerCurrent }
  }
  if (!workspaceRegistry || typeof workspaceRegistry.list !== 'function') return { ok: false, lifecycle, reason: 'native workspace registry unavailable' }
  const workspaces = workspaceRegistry.list().filter(item => Array.isArray(item?.sessionIds) && item.sessionIds.includes(sessionId))
  if (workspaces.length === 0) return { ok: false, lifecycle, reason: 'main session is not a member of any registered workspace' }
  const primary = space.multiRepoMode ? space.coordinationRepo : space.repo
  const workspace = workspaces.find(item => item.id === primary?.workspaceId) ?? null
  if (!workspace) return { ok: false, lifecycle, reason: 'main session is outside the coordinating workspace' }
  return { ok: true, sessionId, workspaceId: workspace.id, lifecycle }
}

function registryWorkspacesFor(registry, sessionId) {
  if (!registry || typeof registry.list !== 'function') return null
  try {
    return registry.list().filter(item => Array.isArray(item?.sessionIds) && item.sessionIds.includes(sessionId))
  } catch { return null }
}

export function isArchivedSession(registry, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return false
  try {
    const ids = registry?.archivedSessionIds
    if (Array.isArray(ids)) return ids.includes(sessionId)
    if (ids instanceof Set) return ids.has(sessionId)
  } catch { /* missing archive registry never proves archived */ }
  return false
}

function ownerHandoverLedgerEntry(ownerHandoverStore, spaceId, workspaceId) {
  if (!ownerHandoverStore) return null
  try {
    if (typeof ownerHandoverStore.get === 'function') return ownerHandoverStore.get(spaceId, workspaceId) ?? null
    if (typeof ownerHandoverStore.getSpace === 'function') return ownerHandoverStore.getSpace(spaceId)?.[workspaceId] ?? null
  } catch { return null }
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

// Native prompt receipts (rpcId on the message source or durable inbox splice)
// prove only that the SAME native request entered this fixed session's inbox.
// They are used after a transport error or a crash-sealed row to decide whether
// re-sending is forbidden; they say nothing about model turn completion.
async function probeNativePromptReceipt(sessionId, requestId, { sessionController = null } = {}) {
  if (typeof requestId !== 'string' || requestId === '') return { accepted: false, evidence: null }
  if (!sessionController) return null
  let eventsReadable = false
  if (typeof sessionController.events === 'function') {
    try {
      const page = await sessionController.events({ address: { kind: 'session', sessionId }, maxMessages: 500 }, AbortSignal.timeout(10_000))
      eventsReadable = true
      const records = Array.isArray(page?.records) ? page.records : []
      const events = records.map(record => record?.type === 'event' ? record.event : record).filter(Boolean)
      const inLog = events.some(event => {
        if ((event.type === 'user/message' || event.type === 'user/retry') && event.data?.source?.rpcId === requestId) return true
        return event.type === 'agent/inbox/spliced' && Array.isArray(event.data?.inserted) && event.data.inserted.some(message => message?.source?.rpcId === requestId)
      })
      if (inLog) return { accepted: true, evidence: 'native-session-log' }
    } catch { /* try the live queue below; unreadable means unverified */ }
  }
  // A busy fixed session holds admitted prompts in its durable native pending
  // queue before any inbox/log event exists. Like execution.probeRequest, check
  // both; queue admission is a delivery receipt, never turn/task completion.
  if (typeof sessionController.state === 'function') {
    try {
      const state = await sessionController.state({ sessionId }, AbortSignal.timeout(10_000))
      if (Array.isArray(state?.queue) && state.queue.some(item => item?.rpcId === requestId)) {
        return { accepted: true, evidence: 'native-session-queue' }
      }
    } catch { /* events absence alone cannot prove non-admission */ }
  }
  return eventsReadable ? { accepted: false, evidence: null } : null
}

export async function nativePromptReceiptExists(sessionId, requestId, { sessionController = null } = {}) {
  const observed = await probeNativePromptReceipt(sessionId, requestId, { sessionController })
  return observed === null ? null : observed.accepted
}

/**
 * Deliver one due wake to the ONE fixed session. The controller resumes a cold
 * ordinary session or queues behind a busy turn in the same session; no role,
 * manager, space or alternate session lookup is attempted here.
 */
export async function attemptWakeDelivery({ sessionId, requestId, text, sessionController = null, canSend = null, targetLabel = 'fixed target session' }) {
  if (typeof sessionId !== 'string' || sessionId.trim() === '') return { status: 'unavailable', error: targetLabel + ' id is missing' }
  if (!sessionController || typeof sessionController.prompt !== 'function') return { status: 'unavailable', error: 'host native sessionController.prompt unavailable' }
  if (canSend && !canSend()) return { status: 'cancelled', error: 'rule disabled or deleted before native wake admission' }
  const shortLabel = targetLabel === 'fixed target session' ? 'fixed session' : targetLabel
  try {
    const result = await sessionController.prompt({
      requestId, sessionId, mode: 'queue', content: [{ type: 'text', text }],
    }, AbortSignal.timeout(120_000))
    if (result?.accepted === true) return { status: 'accepted', error: null, evidence: result?.queued === true ? 'native-session-queue' : 'native-prompt-receipt' }
    return { status: 'rejected', error: 'native sessionController.prompt returned accepted: false for ' + shortLabel + ' ' + sessionId }
  } catch (error) {
    const message = String(error?.message ?? error).slice(0, 500)
    const observed = await probeNativePromptReceipt(sessionId, requestId, { sessionController })
    if (observed?.accepted === true) return { status: 'accepted', error: null, evidence: observed.evidence, verifiedFromLog: observed.evidence === 'native-session-log' }
    const code = String(error?.code ?? error?.data?.code ?? '')
    if (code === 'session/not-found' || /not.?found|不存在/i.test(message)) {
      return { status: 'unavailable', error: targetLabel + ' ' + sessionId + ' is unavailable: ' + message }
    }
    return { status: 'unverified', error: 'native prompt outcome unknown for ' + shortLabel + ' ' + sessionId + '; not re-sent: ' + message }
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
export function createReminderService({ ctx, desktop, stateDir, intakeStore, executionStore, store = null, inboxReads = null, logger = null, supervisionEntries = null, now = () => Date.now(), lifecycleGate = null, canActInSpace = null, canWake = null, onWakeBlocked = null, managerHandoverStore = null, ownerHandoverStore = null }) {
  if (!intakeStore || typeof intakeStore.listTakeovers !== 'function') throw new Error('dsh-ghost-hive: reminders need the intake store')
  if (!executionStore || typeof executionStore.list !== 'function') throw new Error('dsh-ghost-hive: reminders need the execution store')
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const filePath = path.join(stateDir, 'reminders.json')
  let document
  let epoch = 0
  // Space lifecycle (paused/archived) and Hive global gate never block ledger
  // reconciliation of existing seals, but must never seal/send a new reminder:
  // leaving the row untouched lets a later active scan deliver it once.
  function canDeliverInSpace(spaceId) {
    if (typeof canActInSpace === 'function') return canActInSpace(spaceId) === true
    if (lifecycleGate && typeof lifecycleGate.canAct === 'function' && !lifecycleGate.canAct()) return false
    if (store && typeof store.getSpace === 'function') {
      const space = store.getSpace(spaceId)
      if (space && spaceLifecycleOf(space) !== 'active') return false
    }
    return true
  }
  if (fs.existsSync(filePath)) {
    document = validateLedger(JSON.parse(fs.readFileSync(filePath, 'utf8')))
  } else {
    document = { version: 1, reminders: {}, timelines: {}, rules: {}, ruleDeliveries: {} }
    persist()
  }
  // T46a: one alert record per issue timeline. Older ledgers are migrated in
  // place without sending anything: existing rows keep their seals and the
  // first scan only seeds the timeline revision they already covered.
  if (typeof document.timelines !== 'object' || document.timelines === null || Array.isArray(document.timelines)) {
    document.timelines = {}
    persist()
  }
  // #139: old ledgers gain the rule maps in place without sending anything.
  for (const key of ['rules', 'ruleDeliveries']) {
    if (typeof document[key] !== 'object' || document[key] === null || Array.isArray(document[key])) {
      document[key] = {}
      persist()
    }
  }

  function persist() {
    const temp = filePath + '.' + process.pid + '.tmp'
    fs.writeFileSync(temp, JSON.stringify(document, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, filePath)
  }

  const svc = name => (typeof ctx?.get === 'function' ? ctx.get(name) : ctx?.[name])
  const clock = () => {
    const value = typeof now === 'function' ? now() : Date.now()
    const ms = typeof value === 'number' ? value : Date.parse(value)
    if (!Number.isFinite(ms)) throw new Error('dsh-ghost-hive: reminder clock returned an invalid time')
    return ms
  }
  const isoOf = ms => new Date(ms).toISOString()
  // Closed disable/awaiting-resume windows refuse automatic wake before sealing.
  const wakeGateOpen = () => {
    if (typeof canWake !== 'function') return true
    try { return canWake() === true } catch { return false }
  }
  const noteWakeBlocked = () => { try { onWakeBlocked?.('reminder-wake') } catch { /* evidence callback is optional */ } }
  const alerts = nativeAlerts({ executionStore, intakeStore, store, svc, clock, allowed: canDeliverInSpace,
    ledger: () => (document.nativeWaits ??= {}), persist, resolveRole: resolveWakeRoleTarget, notice: attemptNoticeDelivery, desktop })
  let alertTimer = null
  let disposed = false
  function checkWaits() {
    if (disposed) return Promise.resolve()
    const generation = epoch
    return alerts.scan(() => generation === epoch && wakeGateOpen()).catch(error => {
      logger?.warn?.('dsh-ghost-hive: native wait check failed ' + String(error?.code ?? 'unavailable'))
    })
  }
  function onWaitEvent(session, event) {
    if (disposed || !wakeGateOpen() || !alerts.event(session?.id, event) || alertTimer !== null) return
    alertTimer = setTimeout(() => { alertTimer = null; void checkWaits() }, 300)
    alertTimer.unref?.()
  }
  function clearWaits() {
    if (alertTimer !== null) clearTimeout(alertTimer)
    alertTimer = null
    alerts.clear()
  }

  const ruleOccurrenceId = (ruleId, scheduledMs) => 'rule:' + ruleId + '@' + isoOf(scheduledMs)
  const noticeCapOf = row => (row?.noticeStatus === 'pending' ? MAX_DEFERRED_ATTEMPTS : MAX_ATTEMPTS)

  function nextOccurrenceAtOrAfter(startMs, intervalMinutes, targetMs) {
    const intervalMs = intervalMinutes * 60_000
    if (targetMs <= startMs) return startMs
    return startMs + Math.ceil((targetMs - startMs) / intervalMs) * intervalMs
  }

  function resolveRuleTarget(spaceId) {
    if (typeof spaceId !== 'string' || spaceId.trim() === '') return null
    return resolveSpaceManagerTarget({ spaceId, intakes: intakeStore.listTakeovers(), store, workspaceRegistry: svc('workspaceRegistry'), managerHandoverStore })
  }

  const ruleModeOf = rule => (rule?.mode === 'wake' ? 'wake' : 'reminder')
  const ruleTargetKindOf = rule => (ruleModeOf(rule) === 'wake' ? (rule?.targetKind === 'role' ? 'role' : 'session') : null)
  const nonEmptyText = value => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null)
  function canonicalTicketOf(value) {
    const ref = ticketRef(value)
    if (!ref || !ref.host) return null
    const host = ref.host.toLowerCase()
    const fold = host === 'github.com'
    return `${host}/${fold ? ref.owner.toLowerCase() : ref.owner}/${fold ? ref.repo.toLowerCase() : ref.repo}#${ref.number}`
  }
  function resolveWakeRoleTarget(rule) {
    const spaceId = nonEmptyText(rule?.spaceId)
    if (spaceId === null) return { ok: false, status: 'unavailable', reason: 'role wake rule is missing spaceId' }
    const space = typeof store?.getSpace === 'function' ? store.getSpace(spaceId) : null
    if (!space) return { ok: false, status: 'unavailable', reason: 'space binding unavailable: ' + spaceId }
    const lifecycle = spaceLifecycleOf(space)
    if (lifecycle !== 'active') return { ok: false, status: 'space-' + lifecycle, lifecycle, reason: 'space is ' + lifecycle + '; role wake skipped' }
    const role = rule?.targetRole
    const registry = svc('workspaceRegistry')
    if (role === 'manager') {
      const checked = resolveSpaceManagerTarget({ spaceId, intakes: intakeStore.listTakeovers(), store, workspaceRegistry: registry, managerHandoverStore })
      if (checked.ok !== true) return { ok: false, status: 'unavailable', lifecycle, reason: checked.reason }
      const routed = resolveCurrentRoleSession({ store, executionStore, intakeStore, space, role: 'manager' })
      if (routed && routed !== checked.sessionId) {
        return { ok: false, status: 'unavailable', lifecycle, reason: 'manager session conflict: routing=' + routed + ', space/intake=' + checked.sessionId }
      }
      const sessionId = routed ?? checked.sessionId
      if (isArchivedSession(registry, sessionId)) {
        return { ok: false, status: 'unavailable', lifecycle, reason: 'manager session ' + sessionId + ' is archived' }
      }
      return { ok: true, sessionId, lifecycle, role: 'manager', spaceId }
    }
    if (role === 'owner') {
      const repoKey = nonEmptyText(rule?.targetRepoKey)
      if (repoKey === null) return { ok: false, status: 'unavailable', lifecycle, reason: 'owner wake rule is missing targetRepoKey' }
      const repos = allSpaceRepos(space).filter(item => repositoryKey(item) === repoKey)
      if (repos.length === 0) return { ok: false, status: 'unavailable', lifecycle, reason: 'bound repository not found in space ' + spaceId + ': ' + repoKey }
      if (repos.length > 1) return { ok: false, status: 'unavailable', lifecycle, reason: 'bound repository is ambiguous in space ' + spaceId + ': ' + repoKey }
      const repo = repos[0]
      if (space.multiRepoMode === true && repo.workspaceId === space.coordinationRepo?.workspaceId) {
        return { ok: false, status: 'unavailable', lifecycle, reason: 'coordination repository is managed by the space manager, not a business repo owner: ' + repoKey }
      }
      const sessionId = resolveCurrentRoleSession({ store, executionStore, intakeStore, space, role: 'owner', repoKey })
      if (!sessionId) return { ok: false, status: 'unavailable', lifecycle, reason: 'repository owner has no active session for ' + repoKey }
      const workspaces = registryWorkspacesFor(registry, sessionId)
      if (workspaces === null) return { ok: false, status: 'unavailable', lifecycle, reason: 'native workspace registry unavailable' }
      if (workspaces.length === 0) return { ok: false, status: 'unavailable', lifecycle, reason: 'owner session ' + sessionId + ' is not a member of any registered workspace' }
      if (!workspaces.some(item => item.id === repo.workspaceId)) {
        return { ok: false, status: 'unavailable', lifecycle, reason: 'owner session ' + sessionId + ' is outside the bound workspace ' + repo.workspaceId }
      }
      if (isArchivedSession(registry, sessionId)) {
        return { ok: false, status: 'unavailable', lifecycle, reason: 'owner session ' + sessionId + ' is archived' }
      }
      const ledger = ownerHandoverLedgerEntry(ownerHandoverStore, spaceId, repo.workspaceId)
      const ownerHistory = Array.isArray(ledger?.history) ? ledger.history : []
      const committedHandovers = ownerHistory.filter(item => item && item.kind === 'handover' && item.status === 'committed')
      const ledgerCurrent = typeof ledger?.current?.sessionId === 'string' && ledger.current.sessionId.trim() !== '' ? ledger.current.sessionId.trim() : null
      if (committedHandovers.some(item => item.fromSessionId === sessionId)) {
        return { ok: false, status: 'unavailable', lifecycle, reason: 'owner session ' + sessionId + ' has already handed over (retired)' }
      }
      if (ledgerCurrent !== null && ledgerCurrent !== sessionId) {
        return { ok: false, status: 'unavailable', lifecycle, reason: 'owner session conflict for ' + repoKey + ': store=' + sessionId + ', handover ledger current=' + ledgerCurrent }
      }
      if (ledgerCurrent === null && committedHandovers.length > 0) {
        return { ok: false, status: 'unavailable', lifecycle, reason: 'owner handover ledger for ' + repoKey + ' has committed history without a current session' }
      }
      return { ok: true, sessionId, lifecycle, role: 'owner', spaceId, repoKey }
    }
    if (role === 'executor') {
      const rawTicket = nonEmptyText(rule?.targetTicket)
      const ref = ticketRef(rawTicket)
      if (!ref || !ref.host) return { ok: false, status: 'unavailable', lifecycle, reason: 'executor wake rule requires canonical host/owner/repo#N ticket: ' + (rawTicket ?? '(empty)') }
      const matches = executionStore.list().filter(record => record.spaceId === space.id && recordMatchesTicket(record, ref))
      if (matches.length === 0) return { ok: false, status: 'unavailable', lifecycle, reason: 'no execution record found in space ' + spaceId + ' for ' + ref.text }
      if (matches.length > 1) return { ok: false, status: 'unavailable', lifecycle, reason: 'multiple execution records match ' + ref.text + ' in space ' + spaceId }
      const record = matches[0]
      const intake = intakeStore.listTakeovers().find(item => item.spaceId === spaceId && item.repoKey === record.repoKey && item.number === record.number)
      if (record.authorizationStop?.active || record.manualGate?.active || record.autoResendBlocked || ['failed', 'cancelled'].includes(record.status)
          || intake?.startIntent?.revoked || intake?.scope?.state === 'cancelled' || intake?.issueState === 'CLOSED' || isSummaryIntake(intake) || intake?.hold?.active || intake?.queue?.hold) {
        return { ok: false, status: 'unavailable', lifecycle, reason: 'executor stopped or ticket inactive: ' + ref.text }
      }
      const sessionId = resolveCurrentRoleSession({ store, executionStore, intakeStore, space, role: 'executor', ticket: ref.text })
      if (!sessionId) return { ok: false, status: 'unavailable', lifecycle, reason: 'executor for ' + ref.text + ' has no active session' }
      if (Array.isArray(record.handovers) && record.handovers.some(item => item?.fromSessionId === sessionId)) {
        return { ok: false, status: 'unavailable', lifecycle, reason: 'executor session ' + sessionId + ' has already handed over ' + ref.text }
      }
      const workspaces = registryWorkspacesFor(registry, sessionId)
      if (workspaces === null) return { ok: false, status: 'unavailable', lifecycle, reason: 'native workspace registry unavailable' }
      if (workspaces.length === 0) return { ok: false, status: 'unavailable', lifecycle, reason: 'executor session ' + sessionId + ' is not a member of any registered workspace' }
      const latestSession = Array.isArray(record.sessions) && record.sessions.length > 0 ? record.sessions[record.sessions.length - 1] : null
      const recordedWorkspaceId = nonEmptyText(latestSession?.workspaceId)
      if (recordedWorkspaceId !== null && !workspaces.some(item => item.id === recordedWorkspaceId)) {
        return { ok: false, status: 'unavailable', lifecycle, reason: 'executor session ' + sessionId + ' is not a member of its recorded workspace ' + recordedWorkspaceId }
      }
      const thisSpaceWorkspaceIds = new Set()
      if (nonEmptyText(space.coordinationRepo?.workspaceId) !== null) thisSpaceWorkspaceIds.add(space.coordinationRepo.workspaceId)
      if (nonEmptyText(space.repo?.workspaceId) !== null) thisSpaceWorkspaceIds.add(space.repo.workspaceId)
      for (const repo of Array.isArray(space.businessRepos) ? space.businessRepos : []) {
        if (nonEmptyText(repo?.workspaceId) !== null) thisSpaceWorkspaceIds.add(repo.workspaceId)
      }
      const otherSpaceWorkspaceIds = new Set()
      if (typeof store?.listSpaces === 'function') {
        for (const other of store.listSpaces({ includeArchived: true }) ?? []) {
          if (!other || other.id === spaceId) continue
          for (const repo of allSpaceRepos(other)) {
            if (nonEmptyText(repo?.workspaceId) !== null) otherSpaceWorkspaceIds.add(repo.workspaceId)
          }
        }
      }
      const sessionWorkspaceIds = workspaces.map(item => item.id)
      if (recordedWorkspaceId !== null) {
        // Per-ticket worktree workspaces are legitimate even when they are not
        // bound to space-main; only workspaces owned by another space are refused.
        if (otherSpaceWorkspaceIds.has(recordedWorkspaceId)) {
          return { ok: false, status: 'unavailable', lifecycle, reason: 'executor session ' + sessionId + ' belongs to another space workspace' }
        }
      } else if (sessionWorkspaceIds.every(id => otherSpaceWorkspaceIds.has(id))) {
        return { ok: false, status: 'unavailable', lifecycle, reason: 'executor session ' + sessionId + ' belongs to another space workspace' }
      }
      if (isArchivedSession(registry, sessionId)) {
        return { ok: false, status: 'unavailable', lifecycle, reason: 'executor session ' + sessionId + ' is archived' }
      }
      return { ok: true, sessionId, lifecycle, role: 'executor', spaceId, ticket: canonicalTicketOf(ref.text) }
    }
    return { ok: false, status: 'unavailable', lifecycle, reason: 'unsupported wake role: ' + String(role) }
  }
  function knownFixedSessionIds() {
    const registry = svc('workspaceRegistry')
    if (!registry || typeof registry.list !== 'function') return null
    const ids = new Set()
    for (const workspace of registry.list()) {
      for (const id of Array.isArray(workspace?.sessionIds) ? workspace.sessionIds : []) {
        if (typeof id === 'string' && id.trim() !== '') ids.add(id)
      }
    }
    return ids
  }

  function ruleEnvelope(row) {
    return REMINDER_RULE_PREFIX + JSON.stringify({
      occurrenceId: row.id, ruleId: row.ruleId, kind: row.kind, title: row.title, message: row.message,
      scheduledAt: row.scheduledAt, triggeredAt: row.triggeredAt, spaceId: row.spaceId ?? null,
      mode: ruleModeOf(row), targetSessionId: row.targetSessionId ?? null,
    })
  }

  function ruleWakeText(row) {
    const roleWake = ruleTargetKindOf(row) === 'role'
    const envelope = {
      occurrenceId: row.id, ruleId: row.ruleId, kind: row.kind, title: row.title, message: row.message,
      scheduledAt: row.scheduledAt, triggeredAt: row.triggeredAt, mode: 'wake',
      ...(roleWake ? { targetKind: 'role', spaceId: row.spaceId ?? null, targetRole: row.targetRole ?? null, targetRepoKey: row.targetRepoKey ?? null, targetTicket: row.targetTicket ?? null } : {}),
      targetSessionId: row.targetSessionId ?? null,
    }
    const note = roleWake
      ? '（这是 Hive 按当前角色规则触发的定时唤醒。投递回执只表示消息已进入本会话收件箱，不代表任务已完成。）'
      : '（这是 Hive 按固定会话规则触发的定时唤醒。投递回执只表示消息已进入本会话收件箱，不代表任务已完成。）'
    return REMINDER_WAKE_PREFIX + JSON.stringify(envelope) + '\n\n' + row.title + (row.message ? '\n\n' + row.message : '') + '\n\n' + note
  }

  function summarizeRule(rule) {
    const mode = ruleModeOf(rule)
    const targetKind = ruleTargetKindOf(rule)
    const roleWake = targetKind === 'role'
    return structuredClone({
      ...rule,
      mode,
      ...(mode === 'wake' ? {
        targetKind,
        targetRole: roleWake ? (rule.targetRole ?? null) : null,
        targetRepoKey: roleWake ? (rule.targetRepoKey ?? null) : null,
        targetTicket: roleWake ? (rule.targetTicket ?? null) : null,
      } : {}),
      targetSessionId: mode === 'wake' && !roleWake ? (rule.targetSessionId ?? null) : null,
      spaceId: mode === 'wake' && !roleWake ? null : (rule.spaceId ?? null),
    })
  }

  /** Add or edit one user-managed reminder rule. Rejects invalid input before any write. */
  function saveRule(input = {}) {
    const source = input !== null && typeof input === 'object' && !Array.isArray(input) ? input : {}
    const nowMs = clock()
    const nowIso = isoOf(nowMs)
    const id = typeof source.id === 'string' && source.id.trim() !== '' ? source.id.trim() : null
    const existing = id === null ? null : document.rules[id] ?? null
    if (id !== null && !existing) throw new Error('定时提醒规则不存在：' + id)
    const title = typeof (source.title ?? existing?.title) === 'string' ? String(source.title ?? existing.title).trim() : ''
    if (title === '') throw new Error('请填写提醒标题。')
    if (title.length > MAX_RULE_TITLE) throw new Error('提醒标题不能超过 ' + MAX_RULE_TITLE + ' 个字符。')
    const messageRaw = source.message !== undefined ? source.message : (existing?.message ?? '')
    if (typeof messageRaw !== 'string') throw new Error('提醒正文必须是文本。')
    const message = messageRaw.trim()
    if (message.length > MAX_RULE_MESSAGE) throw new Error('提醒正文不能超过 ' + MAX_RULE_MESSAGE + ' 个字符。')
    const kind = source.kind ?? existing?.kind
    if (kind !== 'once' && kind !== 'recurring') throw new Error('提醒类型必须是一次性（once）或周期性（recurring）。')
    const startRaw = source.startAt !== undefined ? source.startAt : existing?.startAt
    const startMs = typeof startRaw === 'number' ? startRaw : Date.parse(String(startRaw ?? ''))
    if (!Number.isFinite(startMs)) throw new Error('提醒时间无效，请提供有效的 ISO 时间。')
    let intervalMinutes = null
    if (kind === 'recurring') {
      const value = Number(source.intervalMinutes !== undefined ? source.intervalMinutes : existing?.intervalMinutes)
      if (!Number.isSafeInteger(value) || value < 1 || value > MAX_RULE_INTERVAL_MINUTES) throw new Error('重复间隔必须是 1 到 ' + MAX_RULE_INTERVAL_MINUTES + ' 的整数分钟。')
      intervalMinutes = value
    }
    const modeRaw = source.mode !== undefined ? source.mode : (existing?.mode ?? 'reminder')
    if (modeRaw !== 'reminder' && modeRaw !== 'wake') throw new Error('提醒投递方式必须是普通提醒（reminder）或固定会话唤醒（wake）。')
    const mode = modeRaw
    const previousMode = existing ? ruleModeOf(existing) : null
    const previousTargetKind = existing ? ruleTargetKindOf(existing) : null
    let spaceId = null
    let targetSessionId = null
    let targetKind = null
    let targetRole = null
    let targetRepoKey = null
    let targetTicket = null
    if (mode === 'wake') {
      const targetKindRaw = source.targetKind !== undefined ? source.targetKind : (previousMode === 'wake' ? previousTargetKind : 'session')
      if (targetKindRaw !== 'session' && targetKindRaw !== 'role') throw new Error('唤醒目标类型必须是固定会话（session）或当前角色（role）。')
      targetKind = targetKindRaw
      if (targetKind === 'role') {
        if (nonEmptyText(source.targetSessionId) !== null) {
          throw new Error('按角色唤醒不能同时指定固定目标会话。')
        }
        const roleRaw = source.targetRole !== undefined ? source.targetRole : (previousTargetKind === 'role' ? existing?.targetRole : null)
        if (roleRaw !== 'manager' && roleRaw !== 'owner' && roleRaw !== 'executor') {
          throw new Error('唤醒角色必须是空间主管（manager）、业务仓负责人（owner）或工单执行者（executor）。')
        }
        targetRole = roleRaw
        const roleChanged = !existing || previousTargetKind !== 'role' || existing.targetRole !== targetRole
        const spaceRaw = source.spaceId !== undefined ? source.spaceId : (previousTargetKind === 'role' ? existing?.spaceId : null)
        spaceId = nonEmptyText(spaceRaw)
        if (spaceId === null) throw new Error('按角色唤醒必须指定项目空间。')
        const space = typeof store?.getSpace === 'function' ? store.getSpace(spaceId) : null
        if (!space) throw new Error('项目空间不存在：' + spaceId)
        const explicitRepo = source.targetRepoKey !== undefined ? source.targetRepoKey : source.repository
        const explicitTicket = source.targetTicket !== undefined ? source.targetTicket : source.ticket
        if (targetRole === 'manager') {
          if (nonEmptyText(explicitRepo) !== null || nonEmptyText(explicitTicket) !== null) {
            throw new Error('空间主管唤醒不能同时指定业务仓或工单。')
          }
        } else if (targetRole === 'owner') {
          if (nonEmptyText(explicitTicket) !== null) {
            throw new Error('业务仓负责人唤醒不能同时指定工单。')
          }
          const repoRaw = explicitRepo !== undefined ? explicitRepo : (roleChanged ? null : existing?.targetRepoKey)
          const selector = nonEmptyText(repoRaw)
          if (selector === null) throw new Error('业务仓负责人唤醒必须显式指定目标仓库。')
          const resolvedRepo = resolveRepository(space, selector)
          if (space.multiRepoMode === true && resolvedRepo.workspaceId === space.coordinationRepo?.workspaceId) {
            throw new Error('多仓空间的协调仓由空间主管负责，不能作为业务仓负责人唤醒目标；请改用空间主管角色。')
          }
          targetRepoKey = repositoryKey(resolvedRepo)
        } else if (targetRole === 'executor') {
          if (nonEmptyText(explicitRepo) !== null) {
            throw new Error('工单执行者唤醒不能同时指定仓库；请使用完整 host/owner/repo#N。')
          }
          const ticketRaw = explicitTicket !== undefined ? explicitTicket : (roleChanged ? null : existing?.targetTicket)
          const canonical = canonicalTicketOf(ticketRaw)
          if (canonical === null) throw new Error('工单执行者唤醒必须指定完整规范 host/owner/repo#N。')
          targetTicket = canonical
        }
      } else {
        const explicitSpace = typeof source.spaceId === 'string' ? source.spaceId.trim() : source.spaceId
        if (explicitSpace !== undefined && explicitSpace !== null && explicitSpace !== '') {
          throw new Error('固定会话唤醒面向固定会话，不能同时选择普通提醒的通知空间。')
        }
        if (nonEmptyText(source.targetRole) !== null || nonEmptyText(source.targetRepoKey ?? source.repository) !== null || nonEmptyText(source.targetTicket ?? source.ticket) !== null) {
          throw new Error('固定会话唤醒不能同时指定角色、仓库或工单。')
        }
        const targetRaw = source.targetSessionId !== undefined ? source.targetSessionId : existing?.targetSessionId
        if (typeof targetRaw !== 'string' || targetRaw.trim() === '') throw new Error('请选择要唤醒的固定目标会话。')
        targetSessionId = targetRaw.trim()
        const targetChanged = !existing || previousMode !== 'wake' || previousTargetKind !== 'session' || existing.targetSessionId !== targetSessionId
        if (targetChanged) {
          const known = knownFixedSessionIds()
          if (known === null) throw new Error('无法确认固定目标会话是否存在：原生工作区注册表不可用。')
          if (!known.has(targetSessionId)) throw new Error('固定目标会话不存在或尚未加入原生工作区：' + targetSessionId)
        }
      }
    } else {
      spaceId = source.spaceId !== undefined ? source.spaceId : (previousMode === 'wake' ? null : (existing?.spaceId ?? null))
      if (typeof spaceId === 'string') spaceId = spaceId.trim()
      if (spaceId === '') spaceId = null
      if (spaceId !== null) {
        if (typeof spaceId !== 'string') throw new Error('请选择有效的通知空间或留空仅入收件箱。')
        const space = typeof store?.getSpace === 'function' ? store.getSpace(spaceId) : null
        if (!space) throw new Error('通知空间不存在：' + spaceId)
      }
    }
    const wasEnabled = existing?.enabled === true
    const enabled = source.enabled === undefined ? (existing?.enabled ?? true) : source.enabled === true
    const scheduleChanged = !existing || existing.kind !== kind || existing.startAt !== isoOf(startMs) || (existing.intervalMinutes ?? null) !== intervalMinutes
    let nextDueAt = existing?.nextDueAt ?? null
    let completedAt = existing?.completedAt ?? null
    let finalEnabled = enabled
    if (!existing || scheduleChanged) {
      completedAt = null
      if (kind === 'once') {
        nextDueAt = isoOf(startMs)
        // Editing the time of a completed one-shot rearms it unless the caller explicitly disabled it.
        if (existing?.kind === 'once' && existing.completedAt && source.enabled === undefined) finalEnabled = true
      }
      else nextDueAt = isoOf(nextOccurrenceAtOrAfter(startMs, intervalMinutes, nowMs))
    } else if (enabled && !wasEnabled && kind === 'recurring') {
      nextDueAt = isoOf(nextOccurrenceAtOrAfter(startMs, intervalMinutes, nowMs))
    }
    const rule = {
      ...(existing ?? {}),
      id: existing?.id ?? id ?? randomUUID(),
      title, message, kind, startAt: isoOf(startMs),
      ...(kind === 'recurring' ? { intervalMinutes } : { intervalMinutes: null }),
      mode, spaceId, targetSessionId,
      ...(mode === 'wake' ? { targetKind, targetRole, targetRepoKey, targetTicket } : { targetKind: null, targetRole: null, targetRepoKey: null, targetTicket: null }),
      enabled: finalEnabled,
      nextDueAt, completedAt,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    }
    document.rules[rule.id] = rule
    if (existing && (previousMode !== mode || previousTargetKind !== targetKind || (existing.spaceId ?? null) !== spaceId || (existing.targetSessionId ?? null) !== targetSessionId || (existing.targetRole ?? null) !== targetRole || (existing.targetRepoKey ?? null) !== targetRepoKey || (existing.targetTicket ?? null) !== targetTicket)) {
      // A delivered occurrence keeps its history, but an undelivered ordinary
      // notice bound to the old target must not retry there after an edit.
      for (const [rowId, row] of Object.entries(document.ruleDeliveries)) {
        if (row.ruleId !== rule.id || !['pending', 'unavailable', 'unsupported'].includes(row.noticeStatus)) continue
        document.ruleDeliveries[rowId] = { ...row, noticeStatus: 'cancelled', noticeError: 'rule delivery target changed', updatedAt: nowIso }
      }
    }
    persist()
    return summarizeRule(rule)
  }

  function setRuleEnabled(id, enabled) {
    if (typeof id !== 'string' || !document.rules[id]) throw new Error('定时提醒规则不存在：' + String(id))
    if (typeof enabled !== 'boolean') throw new Error('请明确启用或停用定时提醒规则。')
    const nowMs = clock()
    const nowIso = isoOf(nowMs)
    const existing = document.rules[id]
    const startMs = Date.parse(existing.startAt)
    let nextDueAt = existing.nextDueAt
    let completedAt = existing.completedAt ?? null
    if (enabled === true) {
      if (existing.kind === 'recurring') {
        nextDueAt = isoOf(nextOccurrenceAtOrAfter(startMs, existing.intervalMinutes, nowMs))
      } else if (nextDueAt === null) {
        // A completed one-shot may only be reused after its time is moved into
        // the future: reject before ANY state rewrite instead of arming a past cursor.
        if (existing.completedAt && startMs <= nowMs) throw new Error('一次性提醒已完成且提醒时间已过；请先修改为未来的提醒时间再启用。')
        completedAt = null
        nextDueAt = isoOf(startMs)
      }
    }
    document.rules[id] = { ...existing, enabled, nextDueAt, completedAt, updatedAt: nowIso }
    if (!enabled) {
      for (const [rowId, row] of Object.entries(document.ruleDeliveries)) {
        if (row.ruleId !== id || !['pending', 'unavailable', 'unsupported'].includes(row.noticeStatus)) continue
        document.ruleDeliveries[rowId] = { ...row, noticeStatus: 'cancelled', noticeError: 'rule disabled', updatedAt: nowIso }
      }
    }
    persist()
    return summarizeRule(document.rules[id])
  }

  function deleteRule(id) {
    if (typeof id !== 'string' || !document.rules[id]) return false
    const nowIso = isoOf(clock())
    delete document.rules[id]
    for (const [rowId, row] of Object.entries(document.ruleDeliveries)) {
      if (row.ruleId !== id || !['pending', 'unavailable', 'unsupported'].includes(row.noticeStatus)) continue
      document.ruleDeliveries[rowId] = { ...row, noticeStatus: 'cancelled', noticeError: 'rule deleted', updatedAt: nowIso }
    }
    persist()
    return true
  }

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
          if (record.issueState === 'CLOSED' || record.scope?.state === 'cancelled' || isSummaryIntake(record)) continue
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
          if (!record || record.issueState === 'CLOSED' || record.scope?.state === 'cancelled' || isSummaryIntake(record)) continue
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

  // #139: due rule occurrences are sealed in the SAME ledger before any optional
  // native notice. The inbox row is the delivery proof: one occurrence id, one row.
  async function runRuleSweep(runEpoch, nowMs, nowIso) {
    // 0. A wake sealed right before a crash is reconciled against the fixed
    //    session's native log by its stable rpcId. Accepted -> receipt only;
    //    anything else stays unverified and is never blindly re-sent.
    for (const [rowId, row] of Object.entries(document.ruleDeliveries)) {
      if (runEpoch !== epoch) return
      if (row?.wakeStatus !== 'sending') continue
      const requestId = row.wakeRequestId || (REMINDER_WAKE_REQUEST_PREFIX + row.id)
      const found = typeof row.sessionId === 'string' && row.sessionId !== ''
        ? await probeNativePromptReceipt(row.sessionId, requestId, { sessionController: svc('sessionController') }) : null
      if (runEpoch !== epoch) return
      const evidence = found?.accepted === true ? found.evidence : null
      const accepted = evidence !== null
      document.ruleDeliveries[rowId] = {
        ...row, wakeStatus: accepted ? 'accepted' : 'unverified',
        wakeAcceptedAt: accepted ? (row.wakeAcceptedAt ?? nowIso) : (row.wakeAcceptedAt ?? null),
        wakeEvidence: evidence,
        wakeError: accepted ? null : 'sealed before prompt; native session log could not prove admission, not re-sent',
        updatedAt: nowIso,
      }
      persist()
    }
    // 1. A notice sealed right before a crash is verified against the native log.
    for (const [rowId, row] of Object.entries(document.ruleDeliveries)) {
      if (runEpoch !== epoch) return
      if (row?.noticeStatus !== 'sending') continue
      const found = row.sessionId ? await nativeNoticeExists(row.sessionId, row.id, {
        prefix: REMINDER_RULE_PREFIX, sourceKind: REMINDER_RULE_SOURCE_KIND, idField: 'occurrenceId',
        sessionController: svc('sessionController'),
      }) : null
      if (runEpoch !== epoch) return
      const delivered = found === true
      document.ruleDeliveries[rowId] = {
        ...row, noticeStatus: delivered ? 'delivered' : 'unverified',
        noticeDeliveredAt: delivered ? (row.noticeDeliveredAt ?? nowIso) : (row.noticeDeliveredAt ?? null),
        noticeError: delivered ? null : 'sealed before send; native log could not prove the outcome, not re-sent',
        updatedAt: nowIso,
      }
      persist()
    }
    // 2. Retry a transient notice failure on the SAME occurrence id (never the inbox row: it exists once).
    for (const [rowId, row] of Object.entries(document.ruleDeliveries)) {
      if (runEpoch !== epoch) return
      if (!row || !['pending', 'unavailable', 'unsupported'].includes(row.noticeStatus)) continue
      if (ruleModeOf(row) === 'wake') continue
      if (typeof row.sessionId !== 'string' || row.sessionId === '') continue
      const rule = document.rules[row.ruleId] ?? null
      const retryableRule = rule && (rule.enabled === true || (rule.kind === 'once' && rule.completedAt))
      if (!retryableRule) continue
      if ((row.noticeAttempts ?? 0) >= noticeCapOf(row)) continue
      const sealed = { ...row, noticeStatus: 'sending', noticeAttempts: (row.noticeAttempts ?? 0) + 1, noticeError: null, noticeSealedAt: nowIso, updatedAt: nowIso }
      document.ruleDeliveries[rowId] = sealed
      persist()
      if (runEpoch !== epoch) return
      const outcome = await attemptNoticeDelivery({
        sessionId: row.sessionId, envelope: ruleEnvelope(row), summary: 'Hive 定时提醒：' + row.title,
        agents: svc('agents'), sessionController: svc('sessionController'), sourceKind: REMINDER_RULE_SOURCE_KIND,
        canInject: () => runEpoch === epoch,
      })
      if (runEpoch !== epoch) return
      const delivered = outcome.status === 'delivered'
      document.ruleDeliveries[rowId] = {
        ...sealed, noticeStatus: outcome.status, noticeError: outcome.error ?? null,
        noticeDeliveredAt: delivered ? nowIso : (row.noticeDeliveredAt ?? null), updatedAt: nowIso,
      }
      persist()
    }
    // 3. Fire every active due rule. Cursor + occurrence row are persisted together
    //    BEFORE the optional inject; re-reads and restarts meet the same occurrence id.
    // Iterate ids only, and re-read each rule from the live ledger after every
    // await: edits, disables and deletes made while A is awaiting delivery must
    // govern B/C/D instead of a stale pre-loop snapshot.
    const ruleIds = Object.values(document.rules).sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) || String(a.id).localeCompare(String(b.id))).map(rule => rule.id)
    for (const ruleId of ruleIds) {
      if (runEpoch !== epoch) return
      const rule = document.rules[ruleId]
      if (!rule || rule.enabled !== true) continue
      const cursorMs = typeof rule.nextDueAt === 'string' ? Date.parse(rule.nextDueAt) : NaN
      if (!Number.isFinite(cursorMs) || cursorMs > nowMs) continue
      let scheduledMs = cursorMs
      let nextDueAt = null
      if (rule.kind === 'recurring') {
        const intervalMs = rule.intervalMinutes * 60_000
        // Latest due occurrence at or before now: downtime never emits a burst of stale alerts.
        scheduledMs = cursorMs + Math.floor((nowMs - cursorMs) / intervalMs) * intervalMs
        nextDueAt = isoOf(scheduledMs + intervalMs)
      }
      const rowId = ruleOccurrenceId(rule.id, scheduledMs)
      const existing = document.ruleDeliveries[rowId] ?? null
      const completedAt = rule.kind === 'once' ? (rule.completedAt ?? nowIso) : (rule.completedAt ?? null)
      const nextRule = {
        ...rule,
        nextDueAt,
        enabled: rule.kind === 'once' ? false : rule.enabled,
        completedAt,
        lastTriggeredAt: existing?.triggeredAt ?? nowIso,
        lastTriggerId: rowId,
        updatedAt: nowIso,
      }
      if (existing) {
        if (rule.nextDueAt !== nextDueAt || rule.enabled !== nextRule.enabled || rule.completedAt !== nextRule.completedAt) {
          document.rules[rule.id] = nextRule
          persist()
        }
        continue
      }
      const mode = ruleModeOf(rule)
      const targetKind = ruleTargetKindOf(rule)
      const roleWake = targetKind === 'role'
      if (mode === 'wake' && !wakeGateOpen()) {
        noteWakeBlocked()
        continue
      }
      // Role wake resolves the current holder at due time via routing/address.js.
      // Fixed-session wake NEVER resolves a role or alternate session.
      const roleTarget = roleWake ? resolveWakeRoleTarget(rule) : null
      const fixedId = mode === 'wake' && !roleWake ? nonEmptyText(rule.targetSessionId) : null
      const fixedAvailable = fixedId && knownFixedSessionIds()?.has(fixedId) && !isArchivedSession(svc('workspaceRegistry'), fixedId)
      const wakeSessionId = roleWake ? (roleTarget?.ok === true ? roleTarget.sessionId : null) : (fixedAvailable ? fixedId : null)
      const target = mode === 'reminder' && rule.spaceId ? resolveRuleTarget(rule.spaceId) : null
      const wakeRequestId = mode === 'wake' && wakeSessionId ? REMINDER_WAKE_REQUEST_PREFIX + rowId : null
      const common = {
        id: rowId, ruleId: rule.id, title: rule.title, message: rule.message, kind: rule.kind, intervalMinutes: rule.kind === 'recurring' ? rule.intervalMinutes : null,
        scheduledAt: isoOf(scheduledMs), triggeredAt: nowIso, deliveredAt: nowIso, status: 'delivered', mode,
      }
      const row = mode === 'wake' ? {
        ...common,
        spaceId: roleWake ? (rule.spaceId ?? null) : null,
        targetKind,
        targetRole: roleWake ? (rule.targetRole ?? null) : null,
        targetRepoKey: roleWake ? (rule.targetRepoKey ?? null) : null,
        targetTicket: roleWake ? (rule.targetTicket ?? null) : null,
        targetSessionId: wakeSessionId,
        sessionId: wakeSessionId,
        wakeStatus: wakeSessionId ? 'sending' : (roleWake ? (roleTarget?.status ?? 'unavailable') : 'unavailable'),
        wakeRequestId,
        wakeAcceptedAt: null, wakeEvidence: null,
        wakeError: wakeSessionId ? null : (roleWake ? (roleTarget?.reason ?? 'current role holder could not be resolved') : 'fixed target session missing or archived: ' + (fixedId ?? '')),
        noticeStatus: 'not-requested', noticeAttempts: 0, noticeError: null, noticeDeliveredAt: null, noticeSealedAt: null,
        updatedAt: nowIso,
      } : {
        ...common, spaceId: rule.spaceId ?? null, targetSessionId: null,
        sessionId: target?.ok === true ? target.sessionId : null,
        noticeStatus: !rule.spaceId ? 'not-requested' : target?.ok === true ? 'sending' : (['paused', 'archived'].includes(target?.lifecycle) ? 'space-' + target.lifecycle : 'unavailable'),
        noticeAttempts: rule.spaceId ? 1 : 0,
        noticeError: rule.spaceId && target?.ok !== true ? (target?.reason ?? 'no trusted manager target') : null,
        noticeDeliveredAt: null, noticeSealedAt: rule.spaceId && target?.ok === true ? nowIso : null,
        updatedAt: nowIso,
      }
      document.rules[rule.id] = nextRule
      document.ruleDeliveries[rowId] = row
      persist()
      if (mode === 'wake' && wakeSessionId) {
        if (runEpoch !== epoch) return
        const outcome = await attemptWakeDelivery({
          sessionId: wakeSessionId, requestId: wakeRequestId, text: ruleWakeText(row),
          sessionController: svc('sessionController'), canSend: () => runEpoch === epoch && wakeGateOpen(),
          targetLabel: roleWake ? 'role target session' : 'fixed target session',
        })
        if (runEpoch !== epoch) return
        const accepted = outcome.status === 'accepted'
        document.ruleDeliveries[rowId] = {
          ...row, wakeStatus: outcome.status, wakeError: outcome.error ?? null,
          wakeAcceptedAt: accepted ? nowIso : null,
          wakeEvidence: accepted ? (outcome.evidence ?? 'native-prompt-receipt') : null,
          updatedAt: nowIso,
        }
        persist()
      } else if (mode === 'reminder' && target?.ok === true) {
        if (runEpoch !== epoch) return
        const outcome = await attemptNoticeDelivery({
          sessionId: target.sessionId, envelope: ruleEnvelope(row), summary: 'Hive 定时提醒：' + row.title,
          agents: svc('agents'), sessionController: svc('sessionController'), sourceKind: REMINDER_RULE_SOURCE_KIND,
          canInject: () => runEpoch === epoch,
        })
        if (runEpoch !== epoch) return
        const delivered = outcome.status === 'delivered'
        document.ruleDeliveries[rowId] = {
          ...row, noticeStatus: outcome.status, noticeError: outcome.error ?? null,
          noticeDeliveredAt: delivered ? nowIso : null, updatedAt: nowIso,
        }
        persist()
      }
    }
  }

  // 写封条：先记 sending（同一稳定提醒身份）再 inject；进程在两者之间退出时，
  // 重启后只核对原生日志，绝不盲目重发。T46a 只改变“何时再次提醒”，
  // 不改变通知身份与非唤醒通道：同一问题聚合，实质变化才开新封条。
  async function runScan() {
    const runEpoch = epoch
    const nowMs = clock()
    const now = new Date(nowMs).toISOString()
    // reminderEvents 已套用 30 天地平线：过期历史既不显示也不再生成新提醒，
    // 未决任务投影更不在提醒扫描内（待办不携带旧提醒，不重发）。
    const { intakes, timelines, directAlerts } = reminderEvents(nowMs)
    const timelineByKey = new Map(timelines.map(timeline => [timeline.issueKey, timeline]))
    const recordByKey = new Map(intakes.map(record => [record.repoKey + '#' + record.number, record]))
    // Loading a native agent can cross an owner handover, unbinding or pause.
    const sendNotice = async (issueKey, target, envelope, summary) => {
      const original = recordByKey.get(issueKey)
      const canInject = () => {
        if (runEpoch !== epoch || !original || !canDeliverInSpace(original.spaceId)) return false
        const current = intakeStore.listTakeovers()
        const record = current.find(item => item.spaceId === original.spaceId && item.repoKey === original.repoKey && item.number === original.number)
        if (!record || record.id !== original.id || Boolean(record.standalone) !== Boolean(original.standalone)) return false
        const live = resolveManagerSession(record, current, { store, workspaceRegistry: svc('workspaceRegistry') })
        return live.ok && live.sessionId === target.sessionId && live.workspaceId === target.workspaceId
      }
      const result = await attemptNoticeDelivery({ sessionId: target.sessionId, envelope, summary, agents: svc('agents'), sessionController: svc('sessionController'), canInject })
      return result.status === 'cancelled-disabled' ? { status: 'pending', error: 'reminder target or eligibility changed' } : result
    }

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
      if (!canDeliverInSpace(timeline.spaceId)) continue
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
      const outcome = await sendNotice(timeline.issueKey, target, envelope, summary)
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
      if (!canDeliverInSpace(timeline.spaceId)) continue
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
      const outcome = await sendNotice(timeline.issueKey, target, envelope, summary)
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
      if (!canDeliverInSpace(record.spaceId)) continue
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
      const outcome = await sendNotice(event.issueKey, target, envelope, summaryText)
      if (runEpoch !== epoch) return
      document.reminders[rowId] = { ...document.reminders[rowId], status: outcome.status, deliveredAt: outcome.status === 'delivered' ? new Date().toISOString() : null, error: outcome.error ?? null, updatedAt: new Date().toISOString() }
      persist()
    }
    if (runEpoch !== epoch) return
    await runRuleSweep(runEpoch, nowMs, now)
    if (runEpoch !== epoch) return
    const needsDirectRetry = Object.values(document.reminders).some(row => directAlerts.has(row.id) && (row.status === 'pending' || row.status === 'unavailable' || row.status === 'unsupported') && (row.attempts ?? 0) < attemptCapOf(row))
    const needsRuleNoticeRetry = Object.values(document.ruleDeliveries).some(row => {
      if (!row || !['pending', 'unavailable', 'unsupported'].includes(row.noticeStatus)) return false
      if (typeof row.sessionId !== 'string' || row.sessionId === '') return false
      if ((row.noticeAttempts ?? 0) >= noticeCapOf(row)) return false
      const rule = document.rules[row.ruleId]
      return Boolean(rule && (rule.enabled === true || (rule.kind === 'once' && rule.completedAt)))
    })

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
    scheduleRetry(needsRetry || needsDirectRetry || needsRuleNoticeRetry)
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
    disposed = true
    epoch += 1
    clearWaits()
    if (retryTimer !== null) { clearTimeout(retryTimer); retryTimer = null }
  }
  return {
    scan, checkWaits, onWaitEvent, nativeWaits: alerts.list,
    dispose,
    /**
     * Explicit human-confirmed clear: invalidates in-flight/queued pre-clear
     * scans via epoch, cancels retry timer, resets memory and disk ledger.
     */
    clearAll() {
      epoch += 1
      clearWaits()
      if (retryTimer !== null) { clearTimeout(retryTimer); retryTimer = null }
      document = { version: 1, reminders: {}, timelines: {}, rules: {}, ruleDeliveries: {} }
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
      // #139 rule occurrence rows obey the same 30-day horizon from their own
      // scheduled time. A notice still sealed for verification is kept.
      for (const [id, row] of Object.entries(document.ruleDeliveries)) {
        if (row?.noticeStatus === 'sending' || row?.wakeStatus === 'sending') continue
        const at = row?.scheduledAt ?? row?.triggeredAt ?? row?.updatedAt
        if (at === null || at === undefined) continue
        if (!isHistoryExpired(at, nowMs, retentionMs)) continue
        delete document.ruleDeliveries[id]
        removed += 1
      }
      if (removed > 0 || trimmed > 0) persist()
      return { removed }
    },
    ledger() { return new Map(Object.entries(document.reminders).map(([id, record]) => [id, structuredClone(record)])) },
    /** One record per issue timeline (alerted/read revision); never a task store. */
    timelineAlerts() { return new Map(Object.entries(document.timelines).map(([key, record]) => [key, structuredClone(record)])) },
    /** User-managed timed reminder rules (#139), ordered by creation time. */
    listRules() {
      return Object.values(document.rules).map(summarizeRule).sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) || String(a.id).localeCompare(String(b.id)))
    },
    /** Triggered occurrences in the inbox (stable occurrence id, delivered once). */
    ruleDeliveries() { return Object.values(document.ruleDeliveries).map(row => structuredClone(row)) },
    ruleSummary() {
      const rows = Object.values(document.ruleDeliveries)
      const summary = { rules: Object.keys(document.rules).length, active: Object.values(document.rules).filter(rule => rule.enabled === true).length, delivered: rows.length, noticePending: 0, noticeUnavailable: 0 }
      for (const row of rows) {
        if (['pending', 'sending'].includes(row.noticeStatus)) summary.noticePending += 1
        if (['unavailable', 'unsupported', 'unverified'].includes(row.noticeStatus)) summary.noticeUnavailable += 1
      }
      return summary
    },
    saveRule,
    setRuleEnabled,
    deleteRule,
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
