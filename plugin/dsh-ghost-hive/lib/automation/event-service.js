import path from 'node:path'
import crypto from 'node:crypto'
import { openAutomationStore } from './store.js'
import { ensureLiveAgent, attemptNoticeDelivery, nativeNoticeExists } from '../reminders.js'

export const AUTOMATION_NOTICE_PREFIX = '[HIVE-AUTOMATION] '
export const AUTOMATION_SOURCE_KIND = 'hive-automation'
export const AUTOMATION_ID_FIELD = 'deliveryId'

const nowIso = () => new Date().toISOString()

function spaceStateOf(space) {
  return space?.lifecycle?.state ?? 'active'
}

function positiveMs(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

export function automationDeliveryId(ruleId, eventId, sessionId) {
  return 'auto-' + crypto.createHash('sha256').update(ruleId + '\0' + eventId + '\0' + sessionId).digest('hex').slice(0, 32)
  }

function envelopeFor(row) {
  return AUTOMATION_NOTICE_PREFIX + JSON.stringify({
    deliveryId: row.deliveryId,
    ruleId: row.ruleId,
    eventId: row.eventId,
    issueKey: row.issueKey,
    kind: row.kind,
    summary: row.summary,
  })
}

/**
 * Event automation service (#156). Reuses #137 pollStore changes as the source of
 * truth and persists per-(rule, change, session) delivery receipts in
 * automation.json. Recovery is receipt-driven: delivered rows are never resent,
 * sending/needs-verification rows are verified against native session logs before
 * any retry, and user/space/Hive stop gates are consulted on every tick.
 */
export function createAutomationService(options = {}) {
  const { ctx = null, store, pollStore, executionStore = null, lifecycle = null, stateDir, refreshSource: refreshSourceFn = null, logger = null } = options
  if (!store || typeof store.getSpace !== 'function') throw new Error('dsh-ghost-hive: automation service needs the hive store')
  if (!pollStore || typeof pollStore.listChanges !== 'function') throw new Error('dsh-ghost-hive: automation service needs the poll store')
  const config = options.config ?? {}
  const timers = options.timers ?? { setTimeout, clearTimeout, setInterval, clearInterval }
  const startupDelayMs = positiveMs(config.automationStartupDelayMs, 3_000)
  const intervalMs = positiveMs(config.automationIntervalMs, 60_000)
  const automationStore = options.automationStore ?? openAutomationStore(path.join(stateDir, 'automation.json'))

  const getNative = name => {
    try {
      const viaGet = typeof ctx?.get === 'function' ? ctx.get(name) : null
      return viaGet ?? ctx?.[name] ?? null
    } catch { return ctx?.[name] ?? null }
  }

  let disposed = false
  let startupHandle = null
  let intervalHandle = null
  let chain = Promise.resolve()
  let lastSummary = null

  function gateOpen() { return !lifecycle || typeof lifecycle.canAct !== 'function' || lifecycle.canAct() }

  function manualStopSets() {
    const sessions = new Set()
    const issues = new Set()
    for (const record of executionStore?.list?.() ?? []) {
      if (record?.manualGate?.active !== true && record?.authorizationStop?.active !== true) continue
      if (record.sessionId) sessions.add(record.sessionId)
      if (record.issueKey) issues.add(record.issueKey)
    }
    return { sessions, issues }
  }

  function manuallyStopped(row, manual) {
    return manual.sessions.has(row.sessionId) || (row.issueKey && manual.issues.has(row.issueKey))
  }

  function changeSpaceIdOf(change) {
    return change.spaceId ?? pollStore.get?.(change.issueKey)?.spaceId ?? null
  }

  function matchesRule(rule, change) {
    if (rule.enabled !== true || rule.deleted === true) return false
    if (typeof rule.spaceId !== 'string' || rule.spaceId === '') return false
    const changeSpaceId = changeSpaceIdOf(change)
    if (typeof changeSpaceId !== 'string' || changeSpaceId === '' || changeSpaceId !== rule.spaceId) return false
    if (Array.isArray(rule.kinds) && rule.kinds.length > 0 && !rule.kinds.includes(change.kind)) return false
    return true
  }

  function collect() {
    const activation = automationStore.activation()
    if (!activation) return 0
    const globalBaseline = new Set(activation.baselineChangeIds)
    const rules = automationStore.listRules()
    let created = 0
    for (const change of pollStore.listChanges()) {
      if (!change?.id || globalBaseline.has(change.id)) continue
      const changeSpaceId = changeSpaceIdOf(change)
      for (const rule of rules) {
        if (!matchesRule(rule, change)) continue
        const ruleBaseline = Array.isArray(rule.baselineChangeIds) ? rule.baselineChangeIds : []
        if (ruleBaseline.includes(change.id)) continue
        const deliveryId = automationDeliveryId(rule.id, change.id, rule.target.sessionId)
        const { created: added } = automationStore.registerDelivery({
          deliveryId, ruleId: rule.id, spaceId: changeSpaceId,
          eventId: change.id, issueKey: change.issueKey ?? null, sessionId: rule.target.sessionId,
          kind: change.kind, summary: change.summary ?? '',
        })
        if (added) created += 1
      }
    }
    return created
  }

  async function verifyUncertainRow(row, summary) {
    const found = await nativeNoticeExists(row.sessionId, row.deliveryId, {
      prefix: AUTOMATION_NOTICE_PREFIX, sourceKind: AUTOMATION_SOURCE_KIND, idField: AUTOMATION_ID_FIELD,
      sessionController: getNative('sessionController'),
    })
    if (found === true) {
      automationStore.updateDelivery(row.deliveryId, { status: 'delivered', receipt: { kind: 'native-log', sessionId: row.sessionId, at: nowIso() }, lastError: null })
      summary.verified += 1
    } else {
      if (row.status !== 'needs-verification' || row.lastError === null) {
        automationStore.updateDelivery(row.deliveryId, {
          status: 'needs-verification',
          lastError: found === null ? '原生会话日志暂不可读，投递结果待核实（不盲重发）' : '原生会话日志未找到对应投递信封，保持待核实（不盲重发）',
        })
      }
      summary.needsVerification += 1
    }
  }

  function stillMatches(rule, row) {
    return rule?.target?.sessionId === row.sessionId && matchesRule(rule, row)
  }

  async function sendReadyRow(row, manual, summary) {
    if (!gateOpen()) return
    const rule = automationStore.getRule(row.ruleId)
    if (!stillMatches(rule, row)) {
      automationStore.updateDelivery(row.deliveryId, { status: 'cancelled', lastError: '规则已停用、删除或变更，不再投递旧消息' })
      summary.cancelled += 1
      return
    }
    const space = store.getSpace(row.spaceId)
    if (!space || spaceStateOf(space) !== 'active') return
    if (manuallyStopped(row, manual)) {
      summary.blocked += 1
      return
    }
    const agents = getNative('agents')
    const sessionController = getNative('sessionController')
    const liveAgent = await ensureLiveAgent(row.sessionId, { agents, sessionController })
    if (!liveAgent || typeof liveAgent.inject !== 'function') {
      automationStore.updateDelivery(row.deliveryId, { status: 'pending', lastError: '目标会话暂未加载或暂不可投递，待会话就绪后补投' })
      summary.pending += 1
      return
    }
    if (typeof liveAgent.status === 'string' && liveAgent.status !== 'idle') {
      automationStore.updateDelivery(row.deliveryId, { status: 'pending', lastError: '目标会话正在回合中，延后投递' })
      summary.pending += 1
      return
    }
    // Live agent verified ready and idle; write-ahead immediately before calling inject().
    automationStore.updateDelivery(row.deliveryId, { status: 'sending', attempts: (row.attempts ?? 0) + 1 })
    const result = await attemptNoticeDelivery({
      sessionId: row.sessionId,
      envelope: envelopeFor(row),
      summary: row.summary,
      agents,
      sessionController,
      sourceKind: AUTOMATION_SOURCE_KIND,
      canInject: () => {
        const currentRule = automationStore.getRule(row.ruleId)
        const currentSpace = store.getSpace(row.spaceId)
        return !disposed && gateOpen()
          && stillMatches(currentRule, row)
          && Boolean(currentSpace) && spaceStateOf(currentSpace) === 'active'
          && !manuallyStopped(row, manualStopSets())
      },
    })
    if (result.status === 'delivered') {
      automationStore.updateDelivery(row.deliveryId, { status: 'delivered', receipt: { kind: 'inject', sessionId: row.sessionId, at: nowIso() }, lastError: null })
      summary.delivered += 1
      return
    }
    if (result.status === 'cancelled-disabled') {
      automationStore.updateDelivery(row.deliveryId, { status: row.status === 'pending' ? 'pending' : 'registered', lastError: null })
      return
    }
    if (result.status === 'pending' || result.status === 'unsupported') {
      // Both return from attemptNoticeDelivery before calling agent.inject (proven not sent).
      automationStore.updateDelivery(row.deliveryId, { status: 'pending', lastError: result.error ?? '投递暂缓，下次轮询继续' })
      summary.pending += 1
      return
    }
    // unavailable: inject() threw (possibly after side effect) or agent vanished after pre-check.
    // Only inject errors and crash-after-sending go through native log verification.
    await verifyUncertainRow({ ...row, status: 'sending' }, summary)
  }

  async function runCatchUp({ refreshSource = true } = {}) {
    const baseSummary = { skippedReason: null, firstActivation: false, registered: 0, delivered: 0, verified: 0, alreadyDelivered: 0, needsVerification: 0, pending: 0, cancelled: 0, blocked: 0 }
    if (!gateOpen()) {
      lastSummary = { ...baseSummary, skippedReason: 'hive-inactive' }
      return lastSummary
    }
    const alreadyActivated = automationStore.activation() !== null
    if (refreshSource && typeof refreshSourceFn === 'function' && gateOpen() && !disposed) {
      try { await refreshSourceFn() }
      catch (error) { logger?.warn?.('dsh-ghost-hive automation source refresh failed: ' + String(error?.message ?? error)) }
    }
    if (!gateOpen() || disposed) {
      lastSummary = { ...baseSummary, firstActivation: !alreadyActivated, skippedReason: 'hive-inactive' }
      return lastSummary
    }
    // On first activation, refresh the source first and record the post-refresh snapshot
    // as the baseline so pre-existing/pulled events are never backfilled.
    const firstActivation = !alreadyActivated
    if (firstActivation) {
      automationStore.ensureActivation({ baselineChangeIds: pollStore.listChanges().map(c => c.id) })
    }
    const summary = { ...baseSummary, firstActivation, registered: collect() }

    for (const row of automationStore.listDeliveries({ status: ['sending', 'needs-verification'] })) {
      await verifyUncertainRow(row, summary)
    }
    const manual = manualStopSets()
    for (const row of automationStore.listDeliveries({ status: ['registered', 'pending'] })) {
      if (!gateOpen() || disposed) break
      await sendReadyRow(row, manual, summary)
    }
    summary.alreadyDelivered = automationStore.listDeliveries({ status: 'delivered' }).length
    lastSummary = summary
    return summary
  }

  function catchUp(opts = {}) {
    const run = chain.catch(() => {}).then(() => runCatchUp(opts))
    chain = run.catch(() => {})
    return run
  }

  function launch(startup = false) {
    if (disposed) return
    // Recurring checks consume the shared poll ledger without forcing a new remote scan.
    catchUp({ refreshSource: startup && automationStore.listRules().length > 0 }).catch(error => { try { logger?.warn?.('dsh-ghost-hive automation catch-up failed: ' + String(error?.message ?? error)) } catch { /* optional logger */ } })
  }

  return {
    store: automationStore,
    upsertRule: (args = {}) => {
      const isNew = !automationStore.getRule(args.id)
      return automationStore.upsertRule({
        ...args,
        baselineChangeIds: isNew ? pollStore.listChanges().map(change => change.id) : args.baselineChangeIds,
      })
    },
    setRuleEnabled: (...args) => automationStore.setRuleEnabled(...args),
    removeRule: (...args) => automationStore.removeRule(...args),
    getRule: id => automationStore.getRule(id),
    listRules: (filter = {}) => automationStore.listRules(filter),
    listDeliveries: (filter = {}) => automationStore.listDeliveries(filter),
    collect,
    catchUp,
    status() {
      return { disposed, scheduled: intervalHandle !== null || startupHandle !== null, activation: automationStore.activation(), rules: automationStore.listRules({ includeDeleted: true, includeDisabled: true }), deliveries: automationStore.listDeliveries(), lastSummary }
    },
    start() {
      if (disposed || intervalHandle !== null || startupHandle !== null) return false
      startupHandle = timers.setTimeout(() => launch(true), startupDelayMs)
      startupHandle?.unref?.()
      intervalHandle = timers.setInterval(launch, intervalMs)
      intervalHandle?.unref?.()
      return true
    },
    dispose() {
      disposed = true
      if (startupHandle !== null) { timers.clearTimeout(startupHandle); startupHandle = null }
      if (intervalHandle !== null) { timers.clearInterval(intervalHandle); intervalHandle = null }
    },
  }
  }
