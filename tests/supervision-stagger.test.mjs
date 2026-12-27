import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fallbackTargets, progressSnapshot, supervisionTargetState, FALLBACK_INTERVAL_MS } from '../plugin/dsh-ghost-hive/lib/supervisor.js'
import { createSupervisionService, resolveSupervisionConfig } from '../plugin/dsh-ghost-hive/lib/supervision-service.js'
import { openSupervisorStore } from '../plugin/dsh-ghost-hive/lib/supervisor.js'

const AT = '2026-12-26T12:00:00.000Z'
const T0 = Date.parse(AT)
const INTERVAL = FALLBACK_INTERVAL_MS
const HALF = INTERVAL / 2
const REPO = 'github.com/acme-org/service'

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-stagger-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

function makeIntake(number, overrides = {}) {
  return {
    id: 'intake-' + number,
    spaceId: 'space-1',
    repoKey: REPO,
    number,
    url: 'https://example.invalid/acme-org/service/issues/' + number,
    title: 'Active target ' + number,
    issueState: 'OPEN',
    bodyExcerpt: '验收：持续运行并按错峰周期核对。',
    bodyTruncated: false,
    ...overrides,
  }
}

function makeActiveRecord(number, worktreePath, overrides = {}) {
  const issueKey = REPO + '#' + number
  const sessionId = 'session-' + number
  return {
    id: 'execution-' + number,
    spaceId: 'space-1',
    repoKey: REPO,
    number,
    issueKey,
    dispatchId: 'dispatch-' + number,
    status: 'active',
    worktreePath,
    branch: 'issue/' + number,
    baseCommit: 'a'.repeat(40),
    seats: [{ id: 'seat-' + number, slotId: 'slot-' + number, status: 'held', deliveryId: 'delivery-' + number, acquiredAt: AT, releasedAt: null, releaseReason: null, releaseCount: 0, duplicateReleaseAttempts: 0, resources: [], evidence: null }],
    sessions: [{ sessionId, openedAt: AT, reason: 'initial', replaces: null, verifiedAt: AT, workspaceId: 'ws-' + number }],
    sessionId,
    originalSessionId: sessionId,
    deliveries: [{ id: 'delivery-' + number, sessionId, requestedAt: AT, acceptedAt: AT, userSeq: 1, turn: 1, endSeq: null, endKind: null, status: 'accepted', error: null }],
    compaction: { count: 0, lastSummarySeq: null, lastEndSeq: null, lastAt: null, lastError: null },
    lastError: null,
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
  }
}

function quietEntry(record, overrides = {}) {
  return {
    issueKey: record.issueKey,
    enabled: true,
    status: 'online',
    lastCheckedAt: AT,
    watermark: progressSnapshot(record),
    eventSeq: 0,
    nextDueAt: null,
    ...overrides,
  }
}

function makeObserver(handler = null) {
  const calls = []
  let active = 0
  let maxActive = 0
  return {
    calls,
    get maxActive() { return maxActive },
    async observe(target, options) {
      calls.push(target.id)
      active += 1
      maxActive = Math.max(maxActive, active)
      try {
        if (handler) return await handler(target, options)
        return aligned()
      } finally {
        active -= 1
      }
    },
  }
}

function aligned() {
  return {
    status: 'aligned', rawVerdict: 'aligned', findings: [], response: 'VERDICT=aligned\nEVIDENCE=read src/feature.js',
    evidence: { found: ['src/feature.js'], missing: [] }, sessionId: 'supervisor-1', reused: false,
    compression: { compacted: false }, targetUnchangedDuringCompaction: true,
  }
}

function createFixture(t, { count = 2, config = {}, observer = makeObserver(), diagnosis = null, timers = undefined, now = () => T0 } = {}) {
  const root = tempRoot(t)
  const stateDir = path.join(root, 'state')
  const spaceStates = new Map()
  const records = []
  const intakes = []
  const worktrees = new Map()
  const workspaces = []
  for (let index = 0; index < count; index += 1) {
    const number = 21 + index
    const targetPath = path.join(root, 'worktree-' + number)
    fs.mkdirSync(path.join(targetPath, 'src'), { recursive: true })
    fs.writeFileSync(path.join(targetPath, 'src/feature.js'), 'export const target = ' + number + '\n')
    const record = makeActiveRecord(number, targetPath, { spaceId: 'space-' + number })
    const intake = makeIntake(number, { spaceId: 'space-' + number })
    const worktree = { repoKey: REPO, number, path: targetPath, branch: record.branch, baseCommit: record.baseCommit, initialization: { status: 'done' } }
    records.push(record)
    intakes.push(intake)
    worktrees.set(record.issueKey, worktree)
    workspaces.push({ id: 'ws-' + number, path: targetPath, sessionIds: [record.sessionId] })
  }
  const executions = { updateCalls: 0, list: () => records, getByIssue: (repoKey, number) => records.find(record => record.repoKey === repoKey && record.number === number) ?? null, getById: id => records.find(record => record.id === id) ?? null, update() { executions.updateCalls += 1 } }
  const spaces = {
    getSpace: spaceId => {
      const state = spaceStates.get(spaceId) ?? 'active'
      return { id: spaceId, lifecycle: state === 'active' ? undefined : { state, since: AT, reason: null } }
    },
  }
  const service = createSupervisionService({
    stateDir,
    intakeStore: { listTakeovers: () => intakes },
    executionStore: executions,
    worktreeStore: { getByIssue: (repoKey, number) => worktrees.get(repoKey + '#' + number) ?? null },
    nativeServices: { workspaceRegistry: { list: () => workspaces, get: id => workspaces.find(workspace => workspace.id === id) ?? null } },
    spaces,
    supervisionSessions: observer,
    diagnosis,
    readEvents: () => [],
    config: { enabled: true, provider: 'host-provider', model: 'host-model', fallbackIntervalMs: INTERVAL, concurrency: 1, ...config },
    timers,
    now,
  })
  t.after(() => service.dispose())
  const tasks = () => records.map((record, index) => ({ record, intake: intakes[index], worktree: worktrees.get(record.issueKey), events: [] }))
  return { root, stateDir, service, records, intakes, worktrees, workspaces, executions, spaceStates, observer, tasks }
}

async function untilReady(predicate) {
  for (let tries = 0; tries < 200 && !predicate(); tries += 1) await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(predicate(), true, 'condition did not become true')
}

test('active target disposition distinguishes valid waits, pause, archive and completion from active work', () => {
  const record = makeActiveRecord(22, '/tmp/not-used')
  assert.equal(supervisionTargetState({ record, intake: makeIntake(22) }).state, 'active')
  assert.equal(supervisionTargetState({ record: { ...record, status: 'waiting-input' }, intake: makeIntake(22) }).state, 'waiting-user')
  assert.equal(supervisionTargetState({ record: { ...record, status: 'waiting-verification' }, intake: makeIntake(22) }).state, 'waiting-external')
  const released = { ...record, seats: [{ ...record.seats[0], status: 'released' }] }
  assert.equal(supervisionTargetState({ record: { ...released, status: 'waiting-input' }, intake: makeIntake(22) }).state, 'active', 'a stale wait without a held seat is not a valid wait')
  assert.equal(supervisionTargetState({ record: { ...released, status: 'waiting-verification' }, intake: makeIntake(22) }).state, 'active', 'released work cannot suppress checks as waiting-external')
  assert.equal(supervisionTargetState({ record, intake: makeIntake(22), space: { lifecycle: { state: 'paused' } } }).state, 'paused')
  assert.equal(supervisionTargetState({ record, intake: makeIntake(22), space: { lifecycle: { state: 'archived' } } }).state, 'archived')
  assert.equal(supervisionTargetState({ record, intake: makeIntake(22, { issueState: 'CLOSED' }) }).state, 'completed')
})

test('periodic fallback staggers due slots, still checks unchanged active work, prioritizes anomalies, and skips valid waits, paused and completed targets', () => {
  const pathA = '/tmp/a'
  const pathB = '/tmp/b'
  const recordA = makeActiveRecord(21, pathA)
  const recordB = makeActiveRecord(22, pathB)
  const intakeA = makeIntake(21)
  const intakeB = makeIntake(22)
  const taskA = { record: recordA, intake: intakeA, entry: quietEntry(recordA, { nextDueAt: T0 }), events: [] }
  const taskB = { record: recordB, intake: intakeB, entry: quietEntry(recordB, { nextDueAt: T0 + HALF }), events: [] }
  const first = fallbackTargets({ tasks: [taskA, taskB], now: T0, intervalMs: INTERVAL })
  assert.deepEqual(first.targets.map(target => target.issueKey), [recordA.issueKey])
  assert.ok(first.targets[0].reasons.includes('periodic-active'), 'unchanged normal work is still checked at its due slot')
  assert.deepEqual(first.skipped, [{ issueKey: recordB.issueKey, reason: 'not-due' }])
  const staggered = fallbackTargets({ tasks: [{ ...taskA, entry: quietEntry(recordA, { nextDueAt: T0 + INTERVAL }) }, taskB], now: T0 + HALF, intervalMs: INTERVAL })
  assert.deepEqual(staggered.targets.map(target => target.issueKey), [recordB.issueKey])
  assert.ok(staggered.targets[0].reasons.includes('periodic-active'))

  const waitingUser = { ...taskA, record: { ...recordA, status: 'waiting-input' }, entry: quietEntry(recordA, { nextDueAt: T0 - INTERVAL }) }
  const waitingExternal = { ...taskA, record: { ...recordA, status: 'waiting-verification' }, entry: quietEntry(recordA, { nextDueAt: T0 - INTERVAL }) }
  for (const [task, reason] of [[waitingUser, 'waiting-user'], [waitingExternal, 'waiting-external']]) {
    const result = fallbackTargets({ tasks: [task], now: T0, intervalMs: INTERVAL })
    assert.equal(result.due, 0)
    assert.deepEqual(result.skipped, [{ issueKey: recordA.issueKey, reason }])
  }
  const paused = { ...taskA, space: { lifecycle: { state: 'paused' } }, entry: quietEntry(recordA, { nextDueAt: T0 - INTERVAL }) }
  assert.deepEqual(fallbackTargets({ tasks: [paused], now: T0, intervalMs: INTERVAL }).skipped, [{ issueKey: recordA.issueKey, reason: 'paused' }])
  const archived = { ...taskA, space: { lifecycle: { state: 'archived' } }, entry: quietEntry(recordA, { nextDueAt: T0 - INTERVAL }) }
  assert.deepEqual(fallbackTargets({ tasks: [archived], now: T0, intervalMs: INTERVAL }).skipped, [{ issueKey: recordA.issueKey, reason: 'archived' }])
  const completed = { ...taskA, intake: makeIntake(21, { issueState: 'CLOSED' }), entry: quietEntry(recordA, { nextDueAt: T0 - INTERVAL }) }
  assert.deepEqual(fallbackTargets({ tasks: [completed], now: T0, intervalMs: INTERVAL }).skipped, [{ issueKey: recordA.issueKey, reason: 'completed' }])
  const inFlight = fallbackTargets({ tasks: [taskA, taskB], now: T0 + HALF, intervalMs: INTERVAL, inFlight: [recordA.issueKey] })
  assert.ok(inFlight.skipped.some(item => item.issueKey === recordA.issueKey && item.reason === 'in-flight'))
  assert.ok(!inFlight.targets.some(target => target.issueKey === recordA.issueKey))

  const anomalyRecord = makeActiveRecord(23, '/tmp/c', { deliveries: [1, 2, 3].map(n => ({ id: 'bad-' + n, status: 'observed', endKind: 'error' })) })
  const anomalyTask = { record: anomalyRecord, intake: makeIntake(23), entry: quietEntry(anomalyRecord, { nextDueAt: T0 }), events: [] }
  const prioritized = fallbackTargets({ tasks: [taskA, anomalyTask], now: T0, intervalMs: INTERVAL })
  assert.deepEqual(prioritized.targets.map(target => target.issueKey), [anomalyRecord.issueKey, recordA.issueKey], 'anomalies are selected before routine checks even when listed later')
  assert.equal(prioritized.targets[0].priority, 'anomaly')
  assert.equal(prioritized.targets[1].priority, 'routine')
  const limited = fallbackTargets({ tasks: [taskA, anomalyTask], now: T0, intervalMs: INTERVAL, limit: 1 })
  assert.deepEqual(limited.targets.map(target => target.issueKey), [anomalyRecord.issueKey])
  assert.ok(limited.skipped.some(item => item.issueKey === recordA.issueKey && item.reason === 'concurrency-limit'))

  const eventFuture = fallbackTargets({ tasks: [{ ...taskA, entry: quietEntry(recordA, { nextDueAt: T0 + HALF }) }], now: T0, intervalMs: 0, respectNextDue: true })
  assert.deepEqual(eventFuture.skipped, [{ issueKey: recordA.issueKey, reason: 'not-due' }], 'an unchanged event scan respects a future stagger slot')
  const eventAnomaly = fallbackTargets({ tasks: [{ ...taskA, record: { ...recordA, status: 'failed' }, entry: quietEntry(recordA, { nextDueAt: T0 + HALF }) }], now: T0, intervalMs: 0, respectNextDue: true })
  assert.deepEqual(eventAnomaly.targets.map(target => target.issueKey), [recordA.issueKey], 'a real anomaly preempts the stagger slot')
})

test('a seat reserved before the executor exists does not consume its first supervision slot', async t => {
  const { service, observer, records } = createFixture(t, { count: 1 })
  const [record] = records
  const ready = structuredClone(record)
  Object.assign(record, { sessionId: null, originalSessionId: null, sessions: [], deliveries: [] })
  record.seats[0].deliveryId = null
  for (const [index, status] of ['preparing', 'prepared'].entries()) {
    record.status = status
    const scan = await service.scan('events', { now: T0 + index * 400 })
    assert.equal(scan.checked.length, 0, 'no failure before the native session is bound')
    assert.ok(scan.skipped.some(item => item.issueKey === record.issueKey && item.reason === 'preparing'))
    assert.equal(service.store.get(record.issueKey)?.checks.length ?? 0, 0)
  }
  Object.assign(record, ready, { status: 'dispatched' })
  const boundAt = T0 + 1900
  const bound = await service.scan('events', { now: boundAt })
  assert.equal(bound.checked[0]?.status, 'online')
  assert.deepEqual(observer.calls, [record.issueKey])
  const later = await service.scan('fallback', { now: boundAt + 1000 })
  assert.equal(later.checked.length, 0)
  assert.equal(service.store.get(record.issueKey).nextDueAt, boundAt + INTERVAL)
})

test('preparing a new executor does not suppress existing targets or hide lost sessions', async t => {
  const { service, observer, records } = createFixture(t)
  const [active, pending] = records
  const ready = structuredClone(pending)
  Object.assign(pending, { status: 'prepared', sessionId: null, originalSessionId: null, sessions: [], deliveries: [] })
  pending.seats[0].deliveryId = null
  await service.scan('events', { now: T0 })
  assert.deepEqual(observer.calls, [active.issueKey])
  assert.equal(service.store.get(active.issueKey).nextDueAt, T0 + INTERVAL)
  Object.assign(pending, ready)
  await service.scan('events', { now: T0 + 2000 })
  assert.equal(service.store.get(pending.issueKey).nextDueAt, T0 + 2000 + HALF)
  assert.deepEqual(observer.calls, [active.issueKey])
  await service.scan('fallback', { now: T0 + 2000 + HALF })
  assert.deepEqual(observer.calls, [active.issueKey, pending.issueKey])
  const lost = { ...ready, status: 'prepared', sessionId: null }
  assert.equal(supervisionTargetState({ record: lost }).checkable, true)
  assert.equal(supervisionTargetState({ record: { ...lost, status: 'active', originalSessionId: null } }).checkable, true)
})

test('two continuously active targets alternate at half-interval phase and persist their next due slot', async (t) => {
  const fixture = createFixture(t)
  const { service, observer, records } = fixture
  const before = structuredClone(records)
  const first = await service.scan('events', { tasks: fixture.tasks(), now: T0 })
  assert.equal(first.due, 1)
  assert.deepEqual(first.checked.map(item => item.issueKey), [records[0].issueKey])
  assert.ok(first.skipped.some(item => item.issueKey === records[1].issueKey && item.reason === 'not-due'))
  assert.equal(service.store.get(records[0].issueKey).nextDueAt, T0 + INTERVAL)
  assert.equal(service.store.get(records[1].issueKey).nextDueAt, T0 + HALF)
  assert.deepEqual(service.store.get(records[0].issueKey).nextDueAt, openSupervisorStore(path.join(fixture.stateDir, 'supervision.json')).get(records[0].issueKey).nextDueAt)

  const second = await service.scan('fallback', { tasks: fixture.tasks(), now: T0 + HALF })
  assert.deepEqual(second.checked.map(item => item.issueKey), [records[1].issueKey])
  assert.ok(second.skipped.some(item => item.issueKey === records[0].issueKey && item.reason === 'not-due'))
  const third = await service.scan('fallback', { tasks: fixture.tasks(), now: T0 + INTERVAL })
  assert.deepEqual(third.checked.map(item => item.issueKey), [records[0].issueKey])
  assert.equal(third.checked[0].status, 'online')
  assert.ok(third.checked[0].triggers.includes('periodic-active'), 'normal running results do not become a skip reason')
  const fourth = await service.scan('fallback', { tasks: fixture.tasks(), now: T0 + INTERVAL + HALF })
  assert.deepEqual(fourth.checked.map(item => item.issueKey), [records[1].issueKey])
  assert.deepEqual(observer.calls, [records[0].issueKey, records[1].issueKey, records[0].issueKey, records[1].issueKey])
  assert.deepEqual(records, before, 'periodic supervision never changes execution records or seats')
  assert.equal(fixture.executions.updateCalls, 0, 'supervision never takes or releases development seats')
})

test('the production fallback timer is armed for the earliest staggered slot, not a full shared period', async (t) => {
  const scheduled = []
  const cleared = []
  const timers = {
    setTimeout(fn, ms) { const id = { fn, ms, active: true }; scheduled.push(id); return id },
    clearTimeout(id) { id.active = false; cleared.push(id) },
  }
  let clock = T0
  const fixture = createFixture(t, { count: 2, timers, now: () => clock })
  const { service } = fixture
  service.noteChange()
  assert.equal(scheduled.length, 2, 'one debounce timer plus one fallback timer')
  const initialFallback = scheduled.find(id => id.ms === INTERVAL)
  assert.ok(initialFallback, 'before the first schedule is known, fall back to one full period')
  await service.scan('events', { tasks: fixture.tasks(), now: T0 })
  const rearmed = scheduled.at(-1)
  assert.notEqual(rearmed, initialFallback, 'the known half-period slot replaces the later shared timer')
  assert.equal(rearmed.ms, HALF)
  assert.ok(cleared.includes(initialFallback), 'the later timer was explicitly cancelled')
  assert.equal(rearmed.active, true)
  assert.equal(service.fallbackScheduled(), true)
})

test('valid waits do not re-analyze, pause and completion stop checking, and running targets keep their independent checks', async (t) => {
  const fixture = createFixture(t)
  const { service, observer, records, intakes, spaceStates } = fixture
  await service.scan('manual', { tasks: fixture.tasks(), now: T0 })
  assert.deepEqual(observer.calls, [records[0].issueKey, records[1].issueKey])
  const callCount = observer.calls.length

  records[0].status = 'waiting-input'
  const waitingUser = await service.scan('fallback', { tasks: fixture.tasks(), now: T0 + INTERVAL })
  assert.deepEqual(waitingUser.checked.map(item => item.issueKey), [records[1].issueKey])
  assert.ok(waitingUser.skipped.some(item => item.issueKey === records[0].issueKey && item.reason === 'waiting-user'))
  assert.equal(observer.calls.length, callCount + 1, 'waiting for user never calls the supervisor again')

  records[0].status = 'waiting-verification'
  const waitingExternal = await service.scan('fallback', { tasks: fixture.tasks(), now: T0 + 2 * INTERVAL })
  assert.deepEqual(waitingExternal.checked.map(item => item.issueKey), [records[1].issueKey])
  assert.ok(waitingExternal.skipped.some(item => item.issueKey === records[0].issueKey && item.reason === 'waiting-external'))
  assert.equal(observer.calls.length, callCount + 2, 'waiting for an external result never calls the supervisor again')

  records[0].status = 'active'
  spaceStates.set(records[0].spaceId, 'paused')
  const paused = await service.scan('fallback', { tasks: fixture.tasks(), now: T0 + 3 * INTERVAL })
  assert.deepEqual(paused.checked.map(item => item.issueKey), [records[1].issueKey])
  assert.ok(paused.skipped.some(item => item.issueKey === records[0].issueKey && item.reason === 'paused'))
  assert.equal(observer.calls.length, callCount + 3, 'paused targets stop checking while the other target keeps running checks')

  spaceStates.set(records[0].spaceId, 'active')
  const resumed = await service.scan('fallback', { tasks: fixture.tasks(), now: T0 + 4 * INTERVAL })
  assert.ok(resumed.checked.some(item => item.issueKey === records[0].issueKey), 'an overdue target is checked again after resume')
  assert.ok(resumed.checked.some(item => item.issueKey === records[1].issueKey))

  intakes[0].issueState = 'CLOSED'
  const completed = await service.scan('fallback', { tasks: fixture.tasks(), now: T0 + 5 * INTERVAL })
  assert.deepEqual(completed.checked.map(item => item.issueKey), [records[1].issueKey])
  assert.ok(completed.skipped.some(item => item.issueKey === records[0].issueKey && item.reason === 'completed'))
  assert.equal(observer.calls.at(-1), records[1].issueKey)
})

function advancedHistory() {
  return { ...aligned(), status: 'unverified', rawVerdict: 'deviation', findings: ['obsolete'],
    reason: 'target-history-advanced-during-compaction', targetUnchangedDuringCompaction: false,
    compression: { compacted: true } }
}

test('target context changes during a compacted observation defer without diagnosing a stale verdict or recording offline', async t => {
  for (const scenario of ['deviation', 'aligned', 'unreadable', 'empty', 'requirement-and-test', 'retry-requirement']) {
    const seen = [], diagnosed = [], anomalies = []
    const observer = makeObserver(target => {
      seen.push(target.evidenceContext.progress.tests.map(test => test.callSeq))
      if (scenario === 'retry-requirement' && seen.length === 1) {
        records[0] = { ...records[0], testRuns: [...records[0].testRuns, { ...run, callSeq: 162 }] }
        return { ...aligned(), compression: { compacted: true }, targetUnchangedDuringCompaction: true }
      }
      if (scenario === 'empty') {
        intakes[0] = { ...intakes[0], bodyExcerpt: '' }
      } else {
        intakes[0] = { ...intakes[0], bodyExcerpt: '新要求' }
      }
      if (scenario === 'requirement-and-test') {
        records[0] = { ...records[0], testRuns: [...records[0].testRuns, { ...run, callSeq: 162 }] }
      }
      const status = ['aligned', 'unreadable'].includes(scenario) ? scenario : 'deviation'
      return {
        ...aligned(),
        status,
        rawVerdict: status,
        findings: status === 'deviation' ? ['stale-finding'] : [],
        compression: { compacted: true },
        targetUnchangedDuringCompaction: true,
      }
    })
    const diagnosis = {
      observeDeviation: async ({ targetInput }) => diagnosed.push(targetInput.target.requirement.text),
      observeAnomaly: async ({ findings }) => anomalies.push(findings),
    }
    const { service, records, intakes } = createFixture(t, { count: 1, observer, diagnosis })
    const record = records[0]
    record.deliveries[0].userSeq = 133
    const run = { sessionId: record.sessionId, cwd: record.worktreePath, branch: record.branch,
      callSeq: 150, head: 'b'.repeat(40), exitCode: 0 }
    record.testRuns = [run]
    const scan = await service.scan('fallback', { force: true })
    assert.equal(seen.length, scenario === 'retry-requirement' ? 2 : 1, scenario)
    assert.equal(scan.checked[0].status, 'unavailable', scenario)
    assert.equal(scan.checked[0].reason, 'supervisor-context-changed-deferred', scenario)
    assert.deepEqual(diagnosed, [], scenario)
    assert.deepEqual(anomalies, [], scenario)
    const entry = service.store.get(record.issueKey)
    assert.equal(entry.checks.length, 1, scenario)
    assert.equal(entry.checks[0].status, 'deferred', scenario)
    assert.equal(entry.checks[0].reason, 'supervisor-context-changed-deferred', scenario)
    assert.equal(entry.interruption ?? null, null, scenario)
  }
})

test('receipts arriving before compaction invalidate a stable verdict and get at most one fresh patrol', async t => {
  for (const change of ['first', 'append', 'again', 'deviation', 'unreadable', 'rewrite', 'other-head', 'none', 'manual', 'path', 'failed']) {
    const seen = [], diagnosed = []
    const observer = makeObserver(target => {
      seen.push(target.evidenceContext.progress.tests.map(test => test.callSeq))
      if (change !== 'none' && (seen.length === 1 || change === 'again')) {
        const next = { ...run, callSeq: 161 + seen.length, head: change === 'other-head' ? 'c'.repeat(40) : run.head }
        const previous = change === 'rewrite' ? [{ ...run, exitCode: 1 }] : records[0].testRuns
        records[0] = { ...records[0], testRuns: [...previous, next] }
      }
      if (seen.length === 1 && ['deviation', 'unreadable'].includes(change)) {
        return { ...aligned(), status: change, rawVerdict: change, findings: ['obsolete'], compression: { compacted: true } }
      }
      return { ...aligned(), compression: { compacted: change !== 'failed' }, pathViolation: change === 'path' }
    })
    const diagnosis = { observeDeviation: async ({ targetInput }) => diagnosed.push(targetInput.target.evidenceContext.progress.tests.length) }
    const { service, records } = createFixture(t, { count: 1, observer, diagnosis })
    const record = records[0]
    record.deliveries[0].userSeq = 133
    const run = { sessionId: record.sessionId, cwd: record.worktreePath, branch: record.branch,
      callSeq: 150, head: 'b'.repeat(40), exitCode: 0 }
    record.testRuns = change === 'first' ? [] : [run]
    const scan = await service.scan(change === 'manual' ? 'manual' : 'fallback', { force: true })
    const refresh = ['first', 'append', 'again', 'deviation', 'unreadable'].includes(change)
    assert.equal(seen.length, refresh ? 2 : 1, change)
    if (refresh) assert.deepEqual(seen[1], [...seen[0], 162])
    assert.equal(service.store.get(record.issueKey).checks.length, 1)
    if (['again', 'rewrite', 'other-head'].includes(change)) {
      assert.equal(scan.checked[0].status, 'unavailable', change)
      assert.deepEqual(diagnosed, [])
    } else if (refresh || change === 'none') {
      assert.equal(scan.checked[0].status, 'online', change)
      assert.deepEqual(diagnosed, [seen.at(-1).length])
    }
  }
})

test('first native receipts can refresh only the current open delivery on one commit', async t => {
  for (const change of ['old', 'mixed', 'reordered', 'ended', 'foreign', 'requirement', 'first', 'batch']) {
    const observed = []
    const observer = makeObserver(target => {
      observed.push(target)
      if (observed.length > 1) return aligned()
      const run = { sessionId: record.sessionId, cwd: record.worktreePath, branch: record.branch,
        callSeq: change === 'old' ? 102 : 140, head: 'b'.repeat(40), exitCode: 1 }
      const testRuns = [run]
      if (change === 'batch') testRuns.push({ ...run, callSeq: 144, exitCode: 0 })
      if (change === 'mixed') testRuns.push({ ...run, callSeq: 144, head: 'c'.repeat(40) })
      if (change === 'reordered') testRuns.push({ ...run, callSeq: 139 })
      if (change === 'requirement') intakes[0].bodyExcerpt = 'Changed'
      const delivery = { ...record.deliveries[0] }
      if (change === 'ended') delivery.endSeq = 164
      if (change === 'foreign') delivery.sessionId = 'other'
      records[0] = { ...record, deliveries: [delivery], testRuns }
      return advancedHistory()
    })
    const { service, records, intakes } = createFixture(t, { count: 1, observer })
    const record = records[0]
    record.deliveries[0].userSeq = 102
    const result = await service.scan('fallback')
    const refresh = change === 'first' || change === 'batch'
    assert.equal(observed.length, refresh ? 2 : 1, change)
    assert.equal(result.checked[0].status, refresh ? 'online' : 'unavailable', change)
    if (refresh) {
      assert.deepEqual(observed[0].evidenceContext.progress.tests, [])
      assert.deepEqual(observed[1].evidenceContext.progress.tests.map(r => [r.callSeq, r.exitCode]),
        change === 'batch' ? [[140, 1], [144, 0]] : [[140, 1]])
    }
  }
})

test('only a same-commit test append in the open delivery reaches a fresh patrol and diagnosis', async t => {
  for (const change of ['ended', 'rewrite', 'commit', 'duplicate', 'requirement', 'old', 'append', 'rollover']) {
    const refresh = change === 'append' || change === 'rollover'
    const observed = [], diagnosed = []
    const diagnosis = { observeDeviation: async ({ targetInput }) => diagnosed.push(targetInput.target) }
    const observer = makeObserver(target => {
      observed.push(target)
      if (observed.length > 1) return aligned()
      const next = { ...run, callSeq: 115, exitCode: 1 }
      if (change === 'old') next.callSeq = 94
      if (change === 'commit') next.head = 'c'.repeat(40)
      if (change === 'duplicate') next.callSeq = 60
      if (change === 'requirement') intakes[0].bodyExcerpt = 'Different work'
      const previous = change === 'rewrite' ? { ...run, exitCode: 1 } : run
      const deliveries = change === 'ended' ? [{ ...record.deliveries[0], endSeq: 128 }] : record.deliveries
      records[0] = { ...record, deliveries, testRuns: [...earlier, previous, next] }
      return advancedHistory()
    })
    const { service, records, intakes } = createFixture(t, { count: 1, observer, diagnosis })
    const record = records[0]
    const run = { sessionId: record.sessionId, cwd: record.worktreePath, branch: record.branch,
      callSeq: 60, head: 'b'.repeat(40), exitCode: 0 }
    const earlier = change === 'rollover' ? Array.from({ length: 7 }, (_, i) => ({ ...run, callSeq: 50 + i })) : []
    record.testRuns = [...earlier, run]
    record.deliveries[0].userSeq = 95
    const scan = await service.scan('fallback')
    assert.equal(observed.length, refresh ? 2 : 1, change)
    if (!refresh) {
      assert.equal(diagnosed.length, 0, change)
      continue
    }
    assert.equal(scan.checked.length, 1)
    assert.equal(observed[0].evidenceContext.progress.tests.length, earlier.length + 1)
    const tests = observed[1].evidenceContext.progress.tests
    assert.equal(tests.length, Math.min(8, earlier.length + 2))
    assert.deepEqual(tests.slice(-2).map(r => [r.callSeq, r.exitCode]), [[60, 0], [115, 1]])
    assert.deepEqual(diagnosed, [observed[1]])
  }
})

test('a periodic executor patrol refreshes an advanced history once without counting a second stall round', async t => {
  const observer = makeObserver(() => observer.calls.length === 1 ? advancedHistory() : aligned())
  const { service, records } = createFixture(t, { count: 1, observer })
  const scan = await service.scan('fallback')
  assert.equal(observer.calls.length, 2)
  assert.equal(scan.checked.length, 1)
  assert.equal(scan.checked[0].native.status, 'aligned')
  assert.deepEqual(scan.checked[0].native.findings, [])
  const entry = service.store.get(records[0].issueKey)
  assert.equal(entry.checks.length, 1)
  assert.equal(entry.nextDueAt, T0 + INTERVAL)
})

test('continued appends stay unverified after one refresh and keep the next periodic slot', async t => {
  const observer = makeObserver(advancedHistory)
  const { service } = createFixture(t, { count: 1, observer })
  const scan = await service.scan('events')
  assert.equal(observer.calls.length, 2)
  assert.equal(scan.checked[0].status, 'unavailable')
  assert.equal(scan.checked[0].reason, 'target-history-advanced-during-compaction')
  assert.equal((await service.scan('fallback', { now: T0 + 1 })).checked.length, 0)
})

test('manual checks, rewritten history, failed compression and changed execution bindings never refresh', async t => {
  for (const scenario of ['manual', 'rewrite', 'compression', 'pause', 'delivery', 'requirement', 'path']) {
    const observer = makeObserver(() => {
      const result = advancedHistory()
      if (scenario === 'rewrite') result.reason = 'target-history-changed-during-compaction'
      if (scenario === 'compression') result.compression.compacted = false
      if (scenario === 'pause') fixture.spaceStates.set(fixture.records[0].spaceId, 'paused')
      if (scenario === 'delivery') fixture.records[0].deliveries[0].id = 'replacement'
      if (scenario === 'requirement') fixture.intakes[0].bodyExcerpt = 'Updated requirement'
      if (scenario === 'path') result.pathViolation = true
      return result
    })
    const fixture = createFixture(t, { count: 1, observer })
    await fixture.service.scan(scenario === 'manual' ? 'manual' : 'fallback')
    assert.equal(observer.calls.length, 1, scenario)
  }
})

test('an invalid wait with a released seat does not suppress checking', async (t) => {
  const fixture = createFixture(t, { count: 1 })
  const { service, observer, records } = fixture
  await service.scan('manual', { tasks: fixture.tasks(), now: T0 })
  assert.equal(observer.calls.length, 1)
  records[0].status = 'waiting-input'
  records[0].seats[0].status = 'released'
  const recovered = await service.scan('fallback', { tasks: fixture.tasks(), now: T0 + INTERVAL })
  assert.deepEqual(recovered.checked.map(item => item.issueKey), [records[0].issueKey])
  assert.equal(observer.calls.length, 2)
})

test('queued release follows the selected seat even when its delivery was registered after selection', async t => {
  for (const binding of ['late', 'missing', 'foreign', 'replaced', 'new-session', 'new-execution']) {
    const changed = ['replaced', 'new-session', 'new-execution'].includes(binding)
    const observer = makeObserver(() => {
      const next = structuredClone(queued)
      const seat = next.seats.at(-1)
      seat.status = 'released'
      if (binding === 'replaced') seat.id = 'replacement-seat'
      if (binding === 'new-session') next.sessionId = 'replacement-session'
      if (binding === 'new-execution') next.id = 'replacement-execution'
      if (binding !== 'missing') {
        seat.deliveryId = 'ci'
        next.deliveries.push({ ...next.deliveries[0], id: 'ci', sessionId: binding === 'foreign' ? 'other' : next.sessionId })
      }
      next.deliveries.push({ ...next.deliveries[0], id: 'unrelated' })
      next.status = 'settled'
      records[1] = next
      return aligned()
    })
    const { service, records } = createFixture(t, { observer })
    const queued = records[1]
    const previous = queued.seats[0]
    previous.status = 'released'
    queued.seats.push({ ...previous, id: 'ci-seat', status: 'held', deliveryId: null })
    await service.scan('manual', { force: true })
    const entry = service.store.get(queued.issueKey)
    assert.equal(entry.lastQueuedSkip?.reason, changed ? 'round-changed' : 'seat-released')
    const expected = binding === 'late' ? 'ci' : changed ? previous.deliveryId : null
    assert.equal(entry.lastQueuedSkip.deliveryId, expected, binding)
    assert.equal(entry.checks.length, 0)
    assert.equal(observer.calls.length, 1)
  }
})

test('queued skips distinguish release and pause without overwriting due times or counting an inspection', async t => {
  for (const reason of ['seat-released', 'paused', 'disabled']) {
    let clock = T0
    const observer = makeObserver(() => {
      if (clock === T0) return aligned()
      clock += 2500
      if (reason === 'paused') fixture.spaceStates.set(queued.spaceId, 'paused')
      if (reason === 'disabled') fixture.service.store.setEnabled(queued.issueKey, false)
      if (reason === 'seat-released') {
        fixture.records[1] = { ...queued, status: 'settled', seats: [{ ...queued.seats[0], status: 'released' }] }
      }
      return aligned()
    })
    const fixture = createFixture(t, { observer, now: () => clock })
    const { service, records } = fixture
    const queued = records[1]
    await service.scan('fallback')
    assert.equal(service.store.get(queued.issueKey).lastQueuedSkip, undefined, 'not due is not a queued skip')
    const due = service.store.get(queued.issueKey).nextDueAt
    clock = T0 + INTERVAL
    await service.scan('manual', { force: true })
    const entry = service.store.get(queued.issueKey)
    assert.equal(entry.lastQueuedSkip?.reason, reason)
    assert.equal(Date.parse(entry.lastQueuedSkip.at) - Date.parse(entry.lastQueuedSkip.selectedAt), 2500)
    assert.equal(entry.nextDueAt, due)
    assert.equal(entry.checks.length, 0)
  }
})

test('the same target never re-enters while its check is still running', async (t) => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const observer = makeObserver(async () => { await gate; return aligned() })
  const fixture = createFixture(t, { count: 1, observer })
  const { service, records } = fixture
  const first = service.scan('manual', { tasks: fixture.tasks(), now: T0 })
  await untilReady(() => observer.calls.length === 1)
  const second = await service.scan('manual', { tasks: fixture.tasks(), now: T0 })
  assert.equal(second.checked.length, 0)
  assert.ok(second.skipped.some(item => item.issueKey === records[0].issueKey && item.reason === 'in-flight'))
  assert.equal(observer.calls.length, 1, 'the running target is not entered a second time')
  release()
  const finished = await first
  assert.equal(finished.checked.length, 1)
  assert.equal(finished.checked[0].status, 'online')
  assert.equal(observer.calls.length, 1)
})

test('configured concurrency runs independent targets together, keeps anomalies first, and isolates observer failures', async (t) => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const combined = makeObserver(async () => { await gate; return aligned() })
  const fixture = createFixture(t, { count: 2, config: { concurrency: 2 }, observer: combined })
  const running = fixture.service.scan('manual', { tasks: fixture.tasks(), now: T0 })
  await untilReady(() => combined.calls.length === 2)
  assert.equal(combined.maxActive, 2, 'two configured checks run concurrently')
  release()
  const result = await running
  assert.equal(result.checked.length, 2)
  assert.equal(resolveSupervisionConfig({ supervisorConcurrency: 3 }).concurrency, 3)
  assert.equal(resolveSupervisionConfig({ supervision: { concurrency: 2 } }).concurrency, 2)
  assert.equal(resolveSupervisionConfig({ supervisorConcurrency: 4, supervision: { concurrency: 2 } }).concurrency, 4)
  assert.equal(resolveSupervisionConfig({ supervisorConcurrency: 0 }).concurrency, 1)
  assert.equal(resolveSupervisionConfig({ supervisorConcurrency: 20 }).concurrency, 20)

  const ordered = createFixture(t, { count: 2 })
  ordered.records[1].deliveries = [1, 2, 3].map(n => ({ id: 'bad-' + n, sessionId: ordered.records[1].sessionId, requestedAt: AT, acceptedAt: AT, userSeq: n, turn: n, endSeq: n, endKind: 'error', status: 'observed', error: null }))
  const priorityResult = await ordered.service.scan('manual', { tasks: ordered.tasks(), now: T0 })
  assert.deepEqual(ordered.observer.calls, [ordered.records[1].issueKey, ordered.records[0].issueKey], 'anomaly is checked before routine work under serial concurrency')
  assert.deepEqual(priorityResult.checked.map(item => item.issueKey), [ordered.records[1].issueKey, ordered.records[0].issueKey])

  const flaky = makeObserver(async target => {
    if (target.id.endsWith('#21')) throw Object.assign(new Error('synthetic observer failure'), { code: 'HTTP_503' })
    return aligned()
  })
  const failed = createFixture(t, { count: 2, config: { concurrency: 2 }, observer: flaky })
  const failures = await failed.service.scan('manual', { tasks: failed.tasks(), now: T0 })
  assert.equal(failures.checked.length, 2)
  const unavailable = failures.checked.find(item => item.issueKey === failed.records[0].issueKey)
  const online = failures.checked.find(item => item.issueKey === failed.records[1].issueKey)
  assert.equal(unavailable.status, 'unavailable')
  assert.equal(unavailable.reason, 'HTTP_503')
  assert.equal(online.status, 'online')
  assert.equal(failed.service.store.get(failed.records[0].issueKey).nextDueAt, T0 + INTERVAL, 'a failed target is retried on its next staggered cycle')
  const notYet = await failed.service.scan('fallback', { tasks: failed.tasks(), now: T0 + 1 })
  assert.ok(notYet.skipped.every(item => item.reason === 'not-due'))
  const retried = await failed.service.scan('fallback', { tasks: failed.tasks(), now: T0 + INTERVAL })
  assert.equal(retried.checked.length, 2, 'other running targets continue and the failed target is retried when due')
})
