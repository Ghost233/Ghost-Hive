// Event-driven adaptive timer scheduler for Ghost Hive background loops.
//
// Replaces unconditional fixed-interval idle polling with three modes:
//   - active: pending/retryable work keeps its original business cadence
//   - due:    a known deadline (rule nextDueAt, report/repo interval) wakes on time
//   - idle:   no pending work and no near deadline sleeps for a low-frequency fallback
//
// All timers are unref'd, single-flight, coalesced on event bursts, and fully
// cleared on dispose (including preventing post-dispose reschedules from
// in-flight promises).

export const MAX_TIMEOUT_MS = 2_147_483_647
export const IDLE_FALLBACK_MS = 15 * 60_000
const DEFAULT_DEBOUNCE_MS = 250
const DEFAULT_PERIODIC_RETRY_ATTEMPTS = 8

const KEY_REPORT_RETRY_STATUSES = new Set(['pending', 'unavailable', 'unsupported', 'sending'])
const AUTO_REVIEW_ACTIVE_STATUSES = new Set(['queued', 'starting', 'running'])

function clampMs(value, min = 0, max = MAX_TIMEOUT_MS) {
  const num = Number(value)
  if (!Number.isFinite(num)) return Math.max(0, Math.min(max, IDLE_FALLBACK_MS))
  return Math.max(min, Math.min(max, Math.floor(num)))
}

function safeCall(fn, fallback) {
  if (typeof fn !== 'function') return fallback
  try { return fn() } catch { return fallback }
}

function spaceIsActive(space) {
  return Boolean(space) && (space.lifecycle?.state ?? 'active') === 'active'
}

export function createAdaptiveScheduler({
  name = 'timer',
  run,
  resolveNext = () => ({ mode: 'idle', delayMs: IDLE_FALLBACK_MS, reason: 'default-idle' }),
  canAct = () => true,
  debounceMs = DEFAULT_DEBOUNCE_MS,
  fallbackMs = IDLE_FALLBACK_MS,
  minDelayMs = 0,
  startupDelayMs = null,
  onError = null,
  now = () => Date.now(),
  timers = { setTimeout, clearTimeout },
  unref = true,
} = {}) {
  if (typeof run !== 'function') throw new Error(`event timer "${name}" requires a run function`)
  const safeFallbackMs = clampMs(fallbackMs, Math.max(1, minDelayMs), MAX_TIMEOUT_MS)
  const safeDebounceMs = clampMs(debounceMs, 0, safeFallbackMs)
  const safeMinDelayMs = clampMs(minDelayMs, 0, safeFallbackMs)

  let disposed = false
  let started = false
  let running = false
  let rerunRequested = false
  let rerunReason = null
  let timerHandle = null
  let timerAt = Infinity
  let timerDelayMs = null
  let timerMode = 'idle'
  let timerReason = null
  let lastReason = null
  let lastRunAt = null
  let runCount = 0
  let skipCount = 0
  let currentRun = null

  function clearPending() {
    if (timerHandle !== null) {
      timers.clearTimeout(timerHandle)
      timerHandle = null
    }
    timerAt = Infinity
    timerDelayMs = null
  }

  function arm(delayMs, mode, reason, { force = false } = {}) {
    if (disposed) return false
    const clamped = clampMs(delayMs, 0, MAX_TIMEOUT_MS)
    const targetAt = now() + clamped
    if (!force && timerHandle !== null && timerAt <= targetAt) return false
    clearPending()
    timerMode = mode
    timerReason = reason ?? null
    timerDelayMs = clamped
    timerAt = targetAt
    timerHandle = timers.setTimeout(() => {
      timerHandle = null
      timerAt = Infinity
      timerDelayMs = null
      void execute(timerReason ?? mode)
    }, clamped)
    if (unref) timerHandle?.unref?.()
    return true
  }

  function normalizePlan(raw) {
    if (!raw || typeof raw !== 'object') {
      return { mode: 'idle', delayMs: safeFallbackMs, reason: 'idle-fallback' }
    }
    const mode = raw.mode === 'active' || raw.mode === 'due' || raw.mode === 'idle' ? raw.mode : 'idle'
    const rawDelay = Number.isFinite(raw.delayMs) ? raw.delayMs : safeFallbackMs
    const floor = mode === 'idle' ? safeMinDelayMs : (raw.delayMs === 0 ? 0 : safeMinDelayMs)
    const delayMs = clampMs(rawDelay, floor, MAX_TIMEOUT_MS)
    return { mode, delayMs, reason: typeof raw.reason === 'string' ? raw.reason : mode }
  }

  function reschedule() {
    if (disposed) return
    const plan = normalizePlan(safeCall(resolveNext, null))
    // A failed or space-gated run can leave the same deadline overdue.
    const delay = plan.delayMs === 0 && lastRunAt !== null ? Math.min(30_000, safeFallbackMs) : plan.delayMs
    arm(delay, plan.mode, plan.reason, { force: true })
  }

  async function execute(reason) {
    if (disposed) return undefined
    if (running) {
      rerunRequested = true
      rerunReason = reason ?? rerunReason
      return currentRun
    }
    if (safeCall(canAct, false) !== true) {
      skipCount += 1
      lastReason = 'gated:' + (reason ?? timerMode)
      if (!disposed) arm(safeFallbackMs, 'idle', 'paused', { force: true })
      return undefined
    }
    running = true
    rerunRequested = false
    rerunReason = null
    lastReason = reason ?? null
    runCount += 1
    let outcome
    const runPromise = (async () => {
      try {
        outcome = await run(reason)
      } catch (error) {
        if (typeof onError === 'function') {
          try { onError(error) } catch { /* ignore observer errors */ }
        }
      } finally {
        lastRunAt = now()
        running = false
        currentRun = null
        if (!disposed) {
          if (rerunRequested) {
            const nextReason = rerunReason ?? 'coalesced-event'
            rerunRequested = false
            rerunReason = null
            arm(safeDebounceMs, 'active', nextReason, { force: true })
          } else {
            reschedule()
          }
        }
      }
      return outcome
    })()
    currentRun = runPromise
    return runPromise
  }

  function start() {
    if (disposed || started) return false
    started = true
    if (Number.isFinite(startupDelayMs) && startupDelayMs >= 0) {
      arm(startupDelayMs, 'active', 'startup', { force: true })
    } else {
      reschedule()
    }
    return true
  }

  function notify(reason = 'event', { immediate = false, delayMs } = {}) {
    if (disposed) return false
    if (running) {
      rerunRequested = true
      rerunReason = reason
      return true
    }
    const nextDelay = immediate
      ? 0
      : (delayMs !== undefined ? clampMs(delayMs, 0, MAX_TIMEOUT_MS) : safeDebounceMs)
    return arm(nextDelay, 'active', reason, { force: immediate })
  }

  function runNow(reason = 'manual') {
    if (disposed) return Promise.resolve(undefined)
    if (!running) clearPending()
    return execute(reason)
  }

  function dispose() {
    if (disposed) return
    disposed = true
    rerunRequested = false
    clearPending()
  }

  function status() {
    return {
      name,
      disposed,
      started,
      running,
      scheduled: timerHandle !== null,
      mode: timerMode,
      nextDelayMs: timerDelayMs,
      reason: timerReason,
      lastReason,
      lastRunAt,
      runCount,
      skipCount,
    }
  }

  return { start, notify, runNow, reschedule, dispose, status }
}

export function createTimerRegistry() {
  const schedulers = new Map()
  return {
    register(scheduler) {
      if (!scheduler || typeof scheduler.status !== 'function') {
        throw new Error('timer registry requires a scheduler instance')
      }
      const key = scheduler.status().name
      schedulers.set(key, scheduler)
      return scheduler
    },
    get(name) {
      return schedulers.get(name) ?? null
    },
    startAll() {
      for (const scheduler of schedulers.values()) scheduler.start()
    },
    notify(name, reason, options) {
      return schedulers.get(name)?.notify(reason, options) ?? false
    },
    notifyAll(reason, options) {
      for (const scheduler of schedulers.values()) scheduler.notify(reason, options)
    },
    reschedule(name) {
      schedulers.get(name)?.reschedule()
    },
    rescheduleAll() {
      for (const scheduler of schedulers.values()) if (scheduler.status().started) scheduler.reschedule()
    },
    disposeAll() {
      for (const scheduler of schedulers.values()) scheduler.dispose()
    },
    status() {
      const out = {}
      for (const [key, scheduler] of schedulers.entries()) out[key] = scheduler.status()
      return out
    },
  }
}

export function resolveKeyReportNext({ keyReporting, activeMs = 15_000, fallbackMs = IDLE_FALLBACK_MS } = {}) {
  const rows = safeCall(() => keyReporting?.list?.(), [])
  const hasRetry = Array.isArray(rows) && rows.some(row => row && KEY_REPORT_RETRY_STATUSES.has(row.status))
  return hasRetry
    ? { mode: 'active', delayMs: activeMs, reason: 'key-report-pending' }
    : { mode: 'idle', delayMs: fallbackMs, reason: 'key-report-idle' }
}

function unsentBusyNotice(notice) {
  return notice?.status === 'pending' && notice.error === 'session-busy' && notice.attempts === 0
    && Boolean(notice.noticeId) && !notice.receipt && !notice.verifiedAt
}

function isActionableDiagnosisRequest(item) {
  if (!item || typeof item !== 'object') return false
  if (item.status === 'awaiting-diagnosis') return true
  if (item.status === 'escalation-pending'
    && item.diagnosis?.grounded === true
    && item.diagnosis?.verdict === 'no-solution'
    && item.escalation?.status === 'pending'
    && item.escalation?.error === 'session-busy'
    && item.escalation?.attempts === 0
    && Boolean(item.escalation?.noticeId)) {
    return true
  }
  if (item.status === 'correction-pending' && item.classification?.level === 'simple' && unsentBusyNotice(item.correction)) {
    return true
  }
  if (item.status === 'fix-pending'
    && item.diagnosis?.grounded === true
    && item.diagnosis?.verdict === 'solution'
    && unsentBusyNotice(item.route)
    && item.route?.channel == null
    && Boolean(item.executorSessionId)
    && item.route?.sessionId === item.executorSessionId) {
    return true
  }
  return false
}

export function hasPendingDiagnosisWork({ diagnosis, executionStore } = {}) {
  const requests = safeCall(() => diagnosis?.requests?.(), [])
  const reqList = Array.isArray(requests) ? requests : []
  if (reqList.some(isActionableDiagnosisRequest)) return true
  const executions = safeCall(() => executionStore?.list?.(), [])
  if (!Array.isArray(executions) || executions.length === 0) return false
  const byId = new Map(reqList.map(item => [item?.id, item]))
  return executions.some(record => {
    const wait = record?.safeWait
    if (wait?.kind !== 'diagnosis' || wait.active === true || !wait.resolvedAt || wait.consumedAt || wait.outcome !== 'fix-pending') {
      return false
    }
    const req = byId.get(wait.requestId)
    return Boolean(req && req.status === 'fix-pending')
  })
}

export function resolveDiagnosisRecoveryNext({ diagnosis, executionStore, activeMs = 10_000, fallbackMs = IDLE_FALLBACK_MS } = {}) {
  return hasPendingDiagnosisWork({ diagnosis, executionStore })
    ? { mode: 'active', delayMs: activeMs, reason: 'diagnosis-pending' }
    : { mode: 'idle', delayMs: fallbackMs, reason: 'diagnosis-idle' }
}

export function resolveEventNotificationNext({ eventNotifications, activeMs = 30_000, fallbackMs = IDLE_FALLBACK_MS } = {}) {
  const summary = safeCall(() => eventNotifications?.summary?.(), null)
  const pending = (summary?.noticePending ?? 0) > 0
    || (summary?.noticeUnavailable ?? 0) > 0
    || (summary?.workPending ?? 0) > 0
  return pending
    ? { mode: 'active', delayMs: activeMs, reason: 'event-notification-pending' }
    : { mode: 'idle', delayMs: fallbackMs, reason: 'event-notification-idle' }
}

export function resolveReminderNext({ reminders, nowMs = Date.now(), activeMs = 30_000, fallbackMs = IDLE_FALLBACK_MS } = {}) {
  const rules = safeCall(() => reminders?.listRules?.(), [])
  let earliestDueMs = Infinity
  if (Array.isArray(rules)) {
    for (const rule of rules) {
      if (!rule || rule.enabled !== true || typeof rule.nextDueAt !== 'string') continue
      const dueAt = Date.parse(rule.nextDueAt)
      if (Number.isFinite(dueAt) && dueAt < earliestDueMs) earliestDueMs = dueAt
    }
  }
  const summary = safeCall(() => reminders?.summary?.(), null)
  const ruleSummary = safeCall(() => reminders?.ruleSummary?.(), null)
  const hasRetry = (summary?.pending ?? 0) > 0
    || (summary?.unavailable ?? 0) > 0
    || (ruleSummary?.noticePending ?? 0) > 0
    || (ruleSummary?.noticeUnavailable ?? 0) > 0
  if (Number.isFinite(earliestDueMs)) {
    const remaining = earliestDueMs - nowMs
    if (remaining <= 0) return { mode: 'active', delayMs: 0, reason: 'reminder-rule-overdue' }
    if (hasRetry && activeMs < remaining) return { mode: 'active', delayMs: activeMs, reason: 'reminder-retry' }
    return { mode: 'due', delayMs: clampMs(remaining, 0, MAX_TIMEOUT_MS), reason: 'reminder-rule-due' }
  }
  return hasRetry
    ? { mode: 'active', delayMs: activeMs, reason: 'reminder-retry' }
    : { mode: 'idle', delayMs: fallbackMs, reason: 'reminder-idle' }
}

export function resolveReminderWaitNext({ reminders, activeMs = 30_000, fallbackMs = IDLE_FALLBACK_MS } = {}) {
  const waits = safeCall(() => reminders?.nativeWaits?.(), [])
  return Array.isArray(waits) && waits.length > 0
    ? { mode: 'active', delayMs: activeMs, reason: 'native-wait-active' }
    : { mode: 'idle', delayMs: fallbackMs, reason: 'native-wait-idle' }
}

export function resolvePeriodicReportNext({
  periodicReports,
  nowMs = Date.now(),
  activeMs = 30_000,
  fallbackMs = IDLE_FALLBACK_MS,
  maxAttempts = DEFAULT_PERIODIC_RETRY_ATTEMPTS,
} = {}) {
  const snapshot = safeCall(() => periodicReports?.status?.(), null)
  const spaces = snapshot?.spaces && typeof snapshot.spaces === 'object' ? snapshot.spaces : {}
  const runs = Array.isArray(snapshot?.runs) ? snapshot.runs : []
  let hasEnabled = false
  let hasRetry = false
  let earliestDueMs = Infinity
  for (const [spaceId, config] of Object.entries(spaces)) {
    if (!config || config.enabled !== true) continue
    hasEnabled = true
    const enabledAtMs = Date.parse(config.enabledAt)
    const retryable = runs.some(run => {
      if (!run || run.spaceId !== spaceId) return false
      const startedAtMs = Date.parse(run.startedAt)
      if (Number.isFinite(enabledAtMs) && Number.isFinite(startedAtMs) && startedAtMs < enabledAtMs) return false
      if (run.status === 'sending') return true
      return (run.status === 'pending' || run.status === 'unavailable') && (run.attempts ?? 0) < maxAttempts
    })
    if (retryable) hasRetry = true
    const rawMinutes = Number(config.intervalMinutes)
    const intervalMinutes = Number.isFinite(rawMinutes) && rawMinutes >= 1 ? Math.floor(rawMinutes) : 24 * 60
    const baseMs = Date.parse(config.lastRunAt ?? config.enabledAt)
    if (Number.isFinite(baseMs)) {
      const dueAt = baseMs + intervalMinutes * 60_000
      if (dueAt < earliestDueMs) earliestDueMs = dueAt
    }
  }
  if (!hasEnabled) return { mode: 'idle', delayMs: fallbackMs, reason: 'periodic-report-disabled' }
  if (hasRetry) return { mode: 'active', delayMs: activeMs, reason: 'periodic-report-retry' }
  if (Number.isFinite(earliestDueMs)) {
    const remaining = earliestDueMs - nowMs
    if (remaining <= 0) return { mode: 'active', delayMs: 0, reason: 'periodic-report-overdue' }
    return { mode: 'due', delayMs: clampMs(remaining, 0, MAX_TIMEOUT_MS), reason: 'periodic-report-due' }
  }
  return { mode: 'active', delayMs: activeMs, reason: 'periodic-report-enabled' }
}

export function resolveAutoReviewNext({ reviewPool, activeMs = 30_000, fallbackMs = IDLE_FALLBACK_MS } = {}) {
  const snapshot = safeCall(() => reviewPool?.snapshot?.(), null)
  const entries = Array.isArray(snapshot?.entries) ? snapshot.entries : []
  const hasAutoWork = entries.some(entry => entry?.auto === true && AUTO_REVIEW_ACTIVE_STATUSES.has(entry.status))
  return hasAutoWork
    ? { mode: 'active', delayMs: activeMs, reason: 'auto-review-pending' }
    : { mode: 'idle', delayMs: fallbackMs, reason: 'auto-review-idle' }
}

export function resolveCiFollowUpNext({ ciFollowUp, store, activeMs = 30_000, fallbackMs = IDLE_FALLBACK_MS } = {}) {
  const watches = safeCall(() => ciFollowUp?.store?.list?.(), [])
  if (!Array.isArray(watches) || watches.length === 0) {
    return { mode: 'idle', delayMs: fallbackMs, reason: 'ci-no-watches' }
  }
  const hasActive = watches.some(watch => {
    if (!watch || !watch.spaceId) return false
    const space = safeCall(() => store?.getSpace?.(watch.spaceId), null)
    if (!spaceIsActive(space)) return false
    if (watch.wake?.state === 'pending') return true
    const hasActiveWait = Object.values(watch.waits ?? {}).some(wait => wait?.state === 'active' && wait.candidateSha === watch.candidateSha)
    if (hasActiveWait) return true
    const required = Array.isArray(watch.requiredChecks) ? watch.requiredChecks : []
    return required.some(name => watch.checks?.[name]?.status !== 'success')
  })
  return hasActive
    ? { mode: 'active', delayMs: activeMs, reason: 'ci-watch-active' }
    : { mode: 'idle', delayMs: fallbackMs, reason: 'ci-watch-settled' }
}

export function hasEnabledActiveRepoChecks({ store, repoDescriptions } = {}) {
  const spaces = safeCall(() => store?.listSpaces?.(), [])
  if (!Array.isArray(spaces) || spaces.length === 0) return false
  for (const space of spaces) {
    if (!spaceIsActive(space)) continue
    const status = safeCall(() => repoDescriptions?.repoCheckStatus?.({ spaceId: space.id }), null)
    if (status?.enabled === true) return true
  }
  return false
}

export function resolveRepoCheckNext({
  store,
  repoDescriptions,
  lastResults = null,
  nowMs = Date.now(),
  activeMs = 60_000,
  fallbackMs = IDLE_FALLBACK_MS,
} = {}) {
  if (!hasEnabledActiveRepoChecks({ store, repoDescriptions })) {
    return { mode: 'idle', delayMs: fallbackMs, reason: 'repo-check-disabled' }
  }
  if (!Array.isArray(lastResults)) {
    return { mode: 'active', delayMs: activeMs, reason: 'repo-check-initial' }
  }
  let earliestDueMs = Infinity
  let hasActive = false
  let hasTracked = false
  const intervals = new Map()
  for (const item of lastResults) {
    if (!item || typeof item !== 'object') continue
    if (item.outcome === 'uninitialized' || item.outcome === 'disabled' || item.outcome === 'coordination-skipped') continue
    hasTracked = true
    if (item.outcome === 'pending' || item.outcome === 'checking' || item.outcome === 'failed') {
      hasActive = true
      continue
    }
    if (typeof item.checkedAt === 'string' && item.spaceId) {
      let intervalMinutes = intervals.get(item.spaceId)
      if (intervalMinutes === undefined) {
        const status = safeCall(() => repoDescriptions?.repoCheckStatus?.({ spaceId: item.spaceId }), null)
        if (status?.enabled !== true) continue
        const rawMinutes = Number(status?.intervalMinutes)
        intervalMinutes = Number.isFinite(rawMinutes) && rawMinutes >= 1 ? Math.floor(rawMinutes) : 24 * 60
        intervals.set(item.spaceId, intervalMinutes)
      }
      const dueAt = Date.parse(item.checkedAt) + intervalMinutes * 60_000
      if (Number.isFinite(dueAt) && dueAt < earliestDueMs) earliestDueMs = dueAt
    } else {
      hasActive = true
    }
  }
  if (hasActive) return { mode: 'active', delayMs: activeMs, reason: 'repo-check-active' }
  if (!hasTracked) return { mode: 'idle', delayMs: fallbackMs, reason: 'repo-check-uninitialized' }
  if (Number.isFinite(earliestDueMs)) {
    const remaining = Math.max(activeMs, earliestDueMs - nowMs)
    return { mode: 'due', delayMs: clampMs(remaining, activeMs, MAX_TIMEOUT_MS), reason: 'repo-check-due' }
  }
  return { mode: 'idle', delayMs: fallbackMs, reason: 'repo-check-idle' }
}
