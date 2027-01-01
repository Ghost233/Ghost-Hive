import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  MAX_TIMEOUT_MS,
  IDLE_FALLBACK_MS,
  createAdaptiveScheduler,
  createTimerRegistry,
  resolveKeyReportNext,
  hasPendingDiagnosisWork,
  resolveDiagnosisRecoveryNext,
  resolveEventNotificationNext,
  resolveReminderNext,
  resolveReminderWaitNext,
  resolvePeriodicReportNext,
  resolveAutoReviewNext,
  resolveCiFollowUpNext,
  hasEnabledActiveRepoChecks,
  resolveRepoCheckNext,
} from '../plugin/dsh-ghost-hive/lib/event-timers.js'
import { RETENTION_SWEEP_MS } from '../plugin/dsh-ghost-hive/lib/retention.js'
import { getHostEntry } from '../plugin/dsh-ghost-hive/lib/host-registry.js'

function createFakeTimers(startMs = 1_000_000) {
  let current = startMs
  let seq = 1
  const entries = new Map()
  const timers = {
    setTimeout(fn, delay = 0) {
      const id = seq++
      const ms = Math.max(0, Number(delay) || 0)
      entries.set(id, { id, fn, at: current + ms, delay: ms, cleared: false })
      return { id, unref() { return this } }
    },
    clearTimeout(handle) {
      if (!handle) return
      const entry = entries.get(handle.id)
      if (entry) { entry.cleared = true; entries.delete(handle.id) }
    },
  }
  const pending = () => [...entries.values()].sort((a, b) => a.at - b.at || a.id - b.id)
  async function flushMicrotasks(rounds = 6) {
    for (let i = 0; i < rounds; i += 1) await Promise.resolve()
  }
  async function advanceBy(ms) {
    const target = current + ms
    while (true) {
      const next = pending()[0]
      if (!next || next.at > target) break
      current = next.at
      entries.delete(next.id)
      next.fn()
      await flushMicrotasks()
    }
    current = target
    await flushMicrotasks()
  }
  return { timers, now: () => current, pending, advanceBy, flushMicrotasks, count: () => entries.size }
}

test('createAdaptiveScheduler: idle sleeps for fallbackMs, never polls at activeMs', async () => {
  const fake = createFakeTimers(0)
  let runs = 0
  const scheduler = createAdaptiveScheduler({
    name: 'idle-test',
    run: () => { runs += 1 },
    resolveNext: () => ({ mode: 'idle', delayMs: 900_000, reason: 'nothing-pending' }),
    fallbackMs: 900_000,
    debounceMs: 200,
    timers: fake.timers,
    now: fake.now,
  })
  scheduler.start()
  assert.equal(fake.count(), 1)
  assert.equal(scheduler.status().mode, 'idle')
  assert.equal(scheduler.status().nextDelayMs, 900_000)
  await fake.advanceBy(60_000)
  assert.equal(runs, 0, 'no poll during idle window')
  await fake.advanceBy(840_000)
  assert.equal(runs, 1, 'fallback fires once after 15m')
  scheduler.dispose()
  assert.equal(fake.count(), 0)
})

test('createAdaptiveScheduler: notify coalesces bursts and pulls timer earlier without delaying sooner wake', async () => {
  const fake = createFakeTimers(0)
  let runs = 0
  const scheduler = createAdaptiveScheduler({
    name: 'burst-test',
    run: () => { runs += 1 },
    resolveNext: () => ({ mode: 'idle', delayMs: 900_000 }),
    debounceMs: 500,
    fallbackMs: 900_000,
    timers: fake.timers,
    now: fake.now,
  })
  scheduler.start()
  scheduler.notify('event-1')
  assert.equal(fake.pending()[0].delay, 500)
  await fake.advanceBy(200)
  scheduler.notify('event-2')
  scheduler.notify('event-3', { delayMs: 5_000 }) // later than existing 300ms remaining
  assert.equal(fake.pending().length, 1)
  assert.equal(fake.pending()[0].at, 500, 'longer notify never pushes back sooner wake')
  await fake.advanceBy(300)
  assert.equal(runs, 1, 'burst coalesced into a single run')
  scheduler.dispose()
})

test('createAdaptiveScheduler: active cadence keeps business timing then backs off to idle once drained', async () => {
  const fake = createFakeTimers(0)
  let pendingCount = 2
  let runs = 0
  const scheduler = createAdaptiveScheduler({
    name: 'active-test',
    run: () => { runs += 1; if (pendingCount > 0) pendingCount -= 1 },
    resolveNext: () => pendingCount > 0 ? { mode: 'active', delayMs: 30_000 } : { mode: 'idle', delayMs: 900_000 },
    fallbackMs: 900_000,
    debounceMs: 100,
    timers: fake.timers,
    now: fake.now,
  })
  scheduler.start()
  assert.equal(scheduler.status().mode, 'active')
  assert.equal(scheduler.status().nextDelayMs, 30_000)
  await fake.advanceBy(30_000)
  assert.equal(runs, 1)
  assert.equal(scheduler.status().mode, 'active')
  await fake.advanceBy(30_000)
  assert.equal(runs, 2)
  assert.equal(scheduler.status().mode, 'idle')
  assert.equal(scheduler.status().nextDelayMs, 900_000)
  await fake.advanceBy(120_000)
  assert.equal(runs, 2, 'stops polling at 30s once drained')
  scheduler.dispose()
})

test('createAdaptiveScheduler: due wake clamps multi-month deadline to MAX_TIMEOUT_MS and handles single-flight + dispose', async () => {
  const fake = createFakeTimers(0)
  let releaseRun
  let active = 0
  let maxActive = 0
  let runs = 0
  const errors = []
  const scheduler = createAdaptiveScheduler({
    name: 'due-test',
    run: async () => {
      runs += 1
      active += 1
      maxActive = Math.max(maxActive, active)
      if (runs === 1) await new Promise(resolve => { releaseRun = resolve })
      active -= 1
      if (runs === 2) throw new Error('boom')
    },
    resolveNext: () => ({ mode: 'due', delayMs: MAX_TIMEOUT_MS + 10_000 }),
    fallbackMs: MAX_TIMEOUT_MS + 10_000,
    debounceMs: 50,
    onError: error => errors.push(error.message),
    timers: fake.timers,
    now: fake.now,
  })
  scheduler.start()
  assert.equal(scheduler.status().nextDelayMs, MAX_TIMEOUT_MS)
  const p1 = scheduler.runNow('first')
  await fake.flushMicrotasks()
  assert.equal(runs, 1)
  scheduler.notify('while-running-1')
  scheduler.notify('while-running-2')
  releaseRun()
  await p1
  await fake.advanceBy(50)
  assert.equal(runs, 2, 'coalesced follow-up runs once after in-flight finishes')
  assert.equal(maxActive, 1, 'never overlaps')
  assert.deepEqual(errors, ['boom'])
  // Dispose during an in-flight run must prevent post-dispose reschedule.
  scheduler.dispose()
  assert.equal(fake.count(), 0)
  await fake.advanceBy(60_000)
  assert.equal(runs, 2)
})

test('createAdaptiveScheduler: canAct=false skips execution and keeps safety reschedule', async () => {
  const fake = createFakeTimers(0)
  let allowed = false
  let runs = 0
  const scheduler = createAdaptiveScheduler({
    name: 'gate-test',
    canAct: () => allowed,
    run: () => { runs += 1 },
    resolveNext: () => ({ mode: 'active', delayMs: 10_000 }),
    debounceMs: 10,
    timers: fake.timers,
    now: fake.now,
  })
  scheduler.start()
  await fake.advanceBy(10_000)
  assert.equal(runs, 0)
  assert.equal(scheduler.status().skipCount, 1)
  allowed = true
  scheduler.notify('resumed')
  await fake.advanceBy(10)
  assert.equal(runs, 1)
  scheduler.dispose()
})

test('resolveKeyReportNext: active only for pending/unavailable/unsupported/sending rows', () => {
  const idle = resolveKeyReportNext({ keyReporting: { list: () => [{ status: 'delivered' }, { status: 'unverified' }] }, activeMs: 15_000, fallbackMs: IDLE_FALLBACK_MS })
  assert.equal(idle.mode, 'idle')
  assert.equal(idle.delayMs, IDLE_FALLBACK_MS)
  const active = resolveKeyReportNext({ keyReporting: { list: () => [{ status: 'pending' }] }, activeMs: 15_000, fallbackMs: IDLE_FALLBACK_MS })
  assert.equal(active.mode, 'active')
  assert.equal(active.delayMs, 15_000)
})

test('hasPendingDiagnosisWork and resolveDiagnosisRecoveryNext detect only actionable items', () => {
  assert.equal(hasPendingDiagnosisWork({ diagnosis: { requests: () => [{ status: 'resolved' }, { status: 'cancelled' }, { status: 'escalated' }] }, executionStore: { list: () => [] } }), false)
  assert.equal(hasPendingDiagnosisWork({ diagnosis: { requests: () => [{ status: 'awaiting-diagnosis' }] }, executionStore: { list: () => [] } }), true)
  assert.equal(hasPendingDiagnosisWork({
    diagnosis: { requests: () => [{ status: 'escalation-pending', diagnosis: { grounded: true, verdict: 'no-solution' }, escalation: { status: 'pending', error: 'session-busy', attempts: 0, noticeId: 'n-1' } }] },
    executionStore: { list: () => [] },
  }), true)
  assert.equal(hasPendingDiagnosisWork({
    diagnosis: { requests: () => [{ status: 'correction-pending', classification: { level: 'simple' }, correction: { status: 'pending', error: 'session-busy', attempts: 0, noticeId: 'c-1' } }] },
    executionStore: { list: () => [] },
  }), true)
  assert.equal(hasPendingDiagnosisWork({
    diagnosis: { requests: () => [{ status: 'fix-pending', executorSessionId: 's1', diagnosis: { grounded: true, verdict: 'solution' }, route: { status: 'pending', error: 'session-busy', attempts: 0, noticeId: 'r-1', sessionId: 's1' } }] },
    executionStore: { list: () => [] },
  }), true)
  assert.equal(hasPendingDiagnosisWork({
    diagnosis: { requests: () => [{ id: 'req-1', status: 'fix-pending' }] },
    executionStore: { list: () => [{ safeWait: { kind: 'diagnosis', active: false, resolvedAt: '2027-01-01T00:00:00Z', consumedAt: null, outcome: 'fix-pending', requestId: 'req-1' } }] },
  }), true)
  assert.equal(hasPendingDiagnosisWork({
    diagnosis: { requests: () => [{ id: 'req-1', status: 'fix-pending' }] },
    executionStore: { list: () => [{ safeWait: { kind: 'diagnosis', active: false, resolvedAt: '2027-01-01T00:00:00Z', consumedAt: '2027-01-01T00:01:00Z', outcome: 'fix-pending', requestId: 'req-1' } }] },
  }), false)
  assert.equal(resolveDiagnosisRecoveryNext({ diagnosis: { requests: () => [] }, executionStore: { list: () => [] }, activeMs: 10_000, fallbackMs: 900_000 }).mode, 'idle')
  assert.equal(resolveDiagnosisRecoveryNext({ diagnosis: { requests: () => [{ status: 'awaiting-diagnosis' }] }, executionStore: { list: () => [] }, activeMs: 10_000, fallbackMs: 900_000 }).delayMs, 10_000)
})

test('resolveEventNotificationNext, resolveReminderNext, resolveReminderWaitNext', () => {
  const nowMs = Date.parse('2027-01-01T12:00:00.000Z')
  assert.equal(resolveEventNotificationNext({ eventNotifications: { summary: () => ({ noticePending: 0, noticeUnavailable: 0, workPending: 0 }) }, activeMs: 30_000, fallbackMs: 900_000 }).mode, 'idle')
  assert.equal(resolveEventNotificationNext({ eventNotifications: { summary: () => ({ noticePending: 1, noticeUnavailable: 0, workPending: 0 }) }, activeMs: 30_000, fallbackMs: 900_000 }).delayMs, 30_000)
  assert.equal(resolveEventNotificationNext({ eventNotifications: { summary: () => ({ noticePending: 0, noticeUnavailable: 0, workPending: 1 }) }, activeMs: 30_000, fallbackMs: 900_000 }).mode, 'active')

  const remIdle = resolveReminderNext({ reminders: { listRules: () => [{ enabled: false, nextDueAt: '2027-01-01T12:05:00.000Z' }], summary: () => ({ pending: 0, unavailable: 0 }), ruleSummary: () => ({ noticePending: 0, noticeUnavailable: 0 }) }, nowMs, activeMs: 30_000, fallbackMs: 900_000 })
  assert.equal(remIdle.mode, 'idle')
  const remDue = resolveReminderNext({ reminders: { listRules: () => [{ enabled: true, nextDueAt: '2027-01-01T12:02:00.000Z' }], summary: () => ({ pending: 0, unavailable: 0 }), ruleSummary: () => ({ noticePending: 0, noticeUnavailable: 0 }) }, nowMs, activeMs: 30_000, fallbackMs: 900_000 })
  assert.equal(remDue.mode, 'due')
  assert.equal(remDue.delayMs, 120_000)
  const remOverdue = resolveReminderNext({ reminders: { listRules: () => [{ enabled: true, nextDueAt: '2027-01-01T11:59:00.000Z' }], summary: () => ({ pending: 0, unavailable: 0 }), ruleSummary: () => ({ noticePending: 0, noticeUnavailable: 0 }) }, nowMs, activeMs: 30_000, fallbackMs: 900_000 })
  assert.equal(remOverdue.mode, 'active')
  assert.equal(remOverdue.delayMs, 0)
  const remPending = resolveReminderNext({ reminders: { listRules: () => [], summary: () => ({ pending: 1, unavailable: 0 }), ruleSummary: () => ({ noticePending: 0, noticeUnavailable: 0 }) }, nowMs, activeMs: 30_000, fallbackMs: 900_000 })
  assert.equal(remPending.mode, 'active')
  assert.equal(remPending.delayMs, 30_000)

  assert.equal(resolveReminderWaitNext({ reminders: { nativeWaits: () => [] }, activeMs: 30_000, fallbackMs: 900_000 }).mode, 'idle')
  assert.equal(resolveReminderWaitNext({ reminders: { nativeWaits: () => [{ id: 'w1' }] }, activeMs: 30_000, fallbackMs: 900_000 }).mode, 'active')
})

test('resolvePeriodicReportNext: idle when disabled, exact due wake when enabled, active on retryable run', () => {
  const nowMs = Date.parse('2027-01-01T12:00:00.000Z')
  assert.equal(resolvePeriodicReportNext({ periodicReports: { status: () => ({ spaces: {}, runs: [] }) }, nowMs, activeMs: 30_000, fallbackMs: 900_000 }).mode, 'idle')
  const due = resolvePeriodicReportNext({
    periodicReports: { status: () => ({ spaces: { s1: { enabled: true, intervalMinutes: 5, enabledAt: '2027-01-01T11:58:00.000Z', lastRunAt: null } }, runs: [] }) },
    nowMs, activeMs: 30_000, fallbackMs: 900_000,
  })
  assert.equal(due.mode, 'due')
  assert.equal(due.delayMs, 180_000)
  const retry = resolvePeriodicReportNext({
    periodicReports: {
      status: () => ({
        spaces: { s1: { enabled: true, intervalMinutes: 60, enabledAt: '2027-01-01T10:00:00.000Z', lastRunAt: '2027-01-01T11:00:00.000Z' } },
        runs: [{ spaceId: 's1', startedAt: '2027-01-01T11:00:00.000Z', status: 'pending', attempts: 2 }],
      }),
    },
    nowMs, activeMs: 30_000, fallbackMs: 900_000,
  })
  assert.equal(retry.mode, 'active')
  assert.equal(retry.delayMs, 30_000)
  const exhausted = resolvePeriodicReportNext({
    periodicReports: {
      status: () => ({
        spaces: { s1: { enabled: true, intervalMinutes: 60, enabledAt: '2027-01-01T10:00:00.000Z', lastRunAt: '2027-01-01T11:50:00.000Z' } },
        runs: [{ spaceId: 's1', startedAt: '2027-01-01T11:50:00.000Z', status: 'pending', attempts: 8 }],
      }),
    },
    nowMs, activeMs: 30_000, fallbackMs: 900_000,
  })
  assert.equal(exhausted.mode, 'due')
  assert.equal(exhausted.delayMs, 50 * 60_000)
})

test('resolveAutoReviewNext, resolveCiFollowUpNext, resolveRepoCheckNext', () => {
  const nowMs = Date.parse('2027-01-01T12:00:00.000Z')
  assert.equal(resolveAutoReviewNext({ reviewPool: { snapshot: () => ({ entries: [{ auto: false, status: 'queued' }, { auto: true, status: 'settled' }] }) }, activeMs: 30_000, fallbackMs: 900_000 }).mode, 'idle')
  assert.equal(resolveAutoReviewNext({ reviewPool: { snapshot: () => ({ entries: [{ auto: true, status: 'queued', deferred: true }] }) }, activeMs: 30_000, fallbackMs: 900_000 }).mode, 'active')

  const activeStore = { getSpace: id => ({ id, lifecycle: { state: id === 'paused' ? 'paused' : 'active' } }), listSpaces: () => [{ id: 's1', lifecycle: { state: 'active' } }] }
  assert.equal(resolveCiFollowUpNext({ ciFollowUp: { store: { list: () => [] } }, store: activeStore, activeMs: 30_000, fallbackMs: 900_000 }).mode, 'idle')
  assert.equal(resolveCiFollowUpNext({
    ciFollowUp: { store: { list: () => [{ spaceId: 'paused', candidateSha: 'a', requiredChecks: ['ci'], checks: { ci: { status: 'pending' } }, waits: {}, wake: null }] } },
    store: activeStore, activeMs: 30_000, fallbackMs: 900_000,
  }).mode, 'idle')
  assert.equal(resolveCiFollowUpNext({
    ciFollowUp: { store: { list: () => [{ spaceId: 's1', candidateSha: 'a', requiredChecks: ['ci'], checks: { ci: { status: 'success' } }, waits: {}, wake: null }] } },
    store: activeStore, activeMs: 30_000, fallbackMs: 900_000,
  }).mode, 'idle')
  assert.equal(resolveCiFollowUpNext({
    ciFollowUp: { store: { list: () => [{ spaceId: 's1', candidateSha: 'a', requiredChecks: ['ci'], checks: { ci: { status: 'pending' } }, waits: {}, wake: null }] } },
    store: activeStore, activeMs: 30_000, fallbackMs: 900_000,
  }).mode, 'active')

  const repoDescriptions = { repoCheckStatus: ({ spaceId }) => ({ spaceId, enabled: spaceId === 's1', intervalMinutes: 10 }) }
  assert.equal(hasEnabledActiveRepoChecks({ store: activeStore, repoDescriptions }), true)
  assert.equal(resolveRepoCheckNext({ store: { listSpaces: () => [] }, repoDescriptions, lastResults: null, nowMs, activeMs: 60_000, fallbackMs: 900_000 }).mode, 'idle')
  assert.equal(resolveRepoCheckNext({
    store: activeStore, repoDescriptions,
    lastResults: [{ spaceId: 's1', outcome: 'not-due', checkedAt: '2027-01-01T11:55:00.000Z' }],
    nowMs, activeMs: 60_000, fallbackMs: 900_000,
  }).delayMs, 300_000)
  assert.equal(resolveRepoCheckNext({
    store: activeStore, repoDescriptions,
    lastResults: [{ spaceId: 's1', outcome: 'pending' }],
    nowMs, activeMs: 60_000, fallbackMs: 900_000,
  }).mode, 'active')
  assert.equal(resolveRepoCheckNext({
    store: activeStore, repoDescriptions,
    lastResults: [{ spaceId: 's1', outcome: 'uninitialized' }],
    nowMs, activeMs: 60_000, fallbackMs: 900_000,
  }).mode, 'idle')
})

test('createTimerRegistry tracks and disposes named schedulers', () => {
  const fake = createFakeTimers(0)
  const registry = createTimerRegistry()
  registry.register(createAdaptiveScheduler({ name: 'a', run: () => {}, resolveNext: () => ({ mode: 'idle', delayMs: 60_000 }), timers: fake.timers, now: fake.now }))
  registry.register(createAdaptiveScheduler({ name: 'b', run: () => {}, resolveNext: () => ({ mode: 'idle', delayMs: 60_000 }), timers: fake.timers, now: fake.now }))
  registry.startAll()
  assert.equal(fake.count(), 2)
  assert.ok(registry.status().a && registry.status().b)
  registry.disposeAll()
  assert.equal(fake.count(), 0)
  assert.equal(registry.status().a.disposed, true)
  assert.equal(registry.status().b.disposed, true)
})

test('plugin apply() replaces 10s/15s/30s/60s periodic intervals with event-driven timers and cleans up on dispose', async t => {
  const { apply } = await import('../plugin/dsh-ghost-hive/index.js')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-event-timers-'))
  const effects = []
  const intervalCalls = []
  const realSetInterval = globalThis.setInterval
  const realClearInterval = globalThis.clearInterval
  globalThis.setInterval = (fn, ms, ...args) => {
    intervalCalls.push(ms)
    const handle = realSetInterval(fn, ms, ...args)
    handle.unref?.()
    return handle
  }
  const noop = () => {}
  const listeners = new Map()
  const stubs = {
    tools: { register: noop }, commands: { register: noop }, userQuestions: {},
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: { list: () => [], get: () => null },
    sessionController: { list: async () => ({ items: [] }), state: async () => ({ queue: [], pendingInput: [] }), events: async () => ({ records: [], hasMore: false }) },
    sessions: new Map(), agents: new Map(),
    permissionPresets: { set: noop, current: () => null }, compaction: {}, llm: {}, jobs: {}, subagents: {},
  }
  const ctx = {
    get: name => stubs[name],
    on: (event, fn) => { const list = listeners.get(event) ?? []; list.push(fn); listeners.set(event, list); return () => {} },
    off: (event, fn) => { const list = listeners.get(event) ?? []; listeners.set(event, list.filter(x => x !== fn)) },
    emit: noop,
    effect: factory => { const dispose = factory(); if (typeof dispose === 'function') effects.push(dispose); return dispose },
    reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    workspaceRegistry: stubs.workspaceRegistry, inject: (_deps, callback) => callback(ctx),
  }
  try {
    apply(ctx, { stateDir: path.join(root, 'state'), pollEnabled: false, workRecordAutoRecovery: false })
  } finally {
    globalThis.setInterval = realSetInterval
    globalThis.clearInterval = realClearInterval
  }
  t.after(() => {
    for (const dispose of effects.splice(0).reverse()) { try { dispose() } catch {} }
    fs.rmSync(root, { recursive: true, force: true })
  })
  assert.ok(intervalCalls.includes(RETENTION_SWEEP_MS), 'keeps hourly RETENTION_SWEEP_MS interval for existing contract')
  assert.equal(intervalCalls.includes(10_000), false, 'default diagnosis recovery no longer polls on 10s setInterval')
  assert.equal(intervalCalls.includes(15_000), false, 'key reporting no longer polls on 15s setInterval')
  assert.equal(intervalCalls.includes(30_000), false, 'periodic tasks no longer poll on 30s setInterval')
  assert.equal(intervalCalls.includes(60_000), false, 'idle local tasks do not poll every minute')
  const entry = getHostEntry('dsh-ghost-hive')
  assert.ok(entry?.eventTimers, 'exposes eventTimers registry status for diagnostics/verification')
  const subscription = entry.hiveRemote.boardEventsStream(AbortSignal.timeout(3000))[Symbol.asyncIterator]()
  assert.equal((await subscription.next()).value.type, 'ready')
  entry.store.createSpace({ name: 'notification fixture' })
  const notification = await subscription.next()
  assert.equal(notification.value?.type, 'changed')
  assert.doesNotMatch(JSON.stringify(notification.value), /notification fixture/)
  await subscription.return()
  const snapshot = entry.eventTimers.status()
  for (const key of ['keyReporting', 'diagnosisRecovery', 'eventNotifications', 'reminders', 'reminderWaits', 'periodicReports', 'autoReview', 'ciFollowUp', 'repoChecks']) {
    assert.ok(snapshot[key], `missing scheduler ${key}`)
    assert.equal(snapshot[key].mode, 'idle', `scheduler ${key} should start idle with no pending work`)
  }
  for (const dispose of effects.splice(0).reverse()) dispose()
  const afterDispose = entry.eventTimers.status()
  for (const key of Object.keys(afterDispose)) {
    assert.equal(afterDispose[key].disposed, true, `scheduler ${key} must be disposed`)
    assert.equal(afterDispose[key].scheduled, false, `scheduler ${key} must clear timers on dispose`)
  }
})

test('overdue or gated timers cannot spin when a deadline stays in the past', async () => {
  for (const allowed of [false, true]) {
    const clock = createFakeTimers()
    const scheduler = createAdaptiveScheduler({
      timers: clock.timers, now: clock.now, canAct: () => allowed,
      resolveNext: () => ({ mode: 'active', delayMs: 0 }),
      run: async () => {},
    })
    scheduler.start()
    await scheduler.runNow()
    assert.ok(scheduler.status().nextDelayMs >= 1000)
    scheduler.dispose()
  }
})
