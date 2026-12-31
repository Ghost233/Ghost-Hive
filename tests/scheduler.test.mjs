import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { createCapacityService } from '../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { openCapacityBackfill, recordHasObservedDelivery, recordHasDeliveredDelivery, SchedulerError } from '../plugin/dsh-ghost-hive/lib/scheduler.js'

const REPO = 'github.com/acme-org/service-alpha'

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-scheduler-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function intakeRecord(number, overrides = {}) {
  return {
    repoKey: REPO, number, spaceId: 'space-a', spaceName: '工作', title: '工单 ' + number,
    createdAt: '2026-12-21T00:00:00.000Z',
    startIntent: { requested: true },
    queue: { ready: true },
    ...overrides,
  }
}

function fakeIntake(records) {
  return { listTakeovers: () => records }
}

function makeDispatch(store, { delay = false } = {}) {
  const calls = []
  async function dispatch({ space, intake, slot, deliveryId }) {
    calls.push({ issueKey: intake.repoKey + '#' + intake.number, slotId: slot.slotId, deliveryId })
    if (delay) await Promise.resolve()
    const { record } = store.acquireSeat({ space, intake, slot })
    store.update(record.id, next => {
      next.deliveries.push({ id: deliveryId, sessionId: 'session-' + intake.number, requestedAt: new Date().toISOString(), acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, status: 'accepted', error: null })
      next.seats.at(-1).deliveryId = deliveryId
    })
    return store.getById(record.id)
  }
  return { calls, dispatch }
}

function heldCount(store) {
  return store.list().filter(record => record.seats.at(-1)?.status === 'held').length
}

function settle(store, number) {
  const record = store.getByIssue(REPO, number)
  if (record?.seats.at(-1)?.status === 'held') store.releaseSeat(record.id, { reason: 'test-settled' })
}

test('a later verified maintenance receipt reopens only the failed fetch through normal admission', async t => {
  const { createOwnerAsyncService } = await import('../plugin/dsh-ghost-hive/lib/owner-async.js')
  const stateDir = tempDir(t)
  const intake = intakeRecord(24, { issueState: 'OPEN' })
  const other = intakeRecord(25, { issueState: 'OPEN' })
  const key = REPO + '#24'
  const intakeStore = fakeIntake([intake, other, intakeRecord(531, { queue: { ready: false, after: key } })])
  const repo = { workspaceId: 'edge', workspacePath: stateDir, remote: { host: 'github.com', owner: 'acme-org', repo: 'service-alpha', name: 'origin' }, devBranch: { remote: 'origin', name: 'origin/test' } }
  const space = { id: intake.spaceId, name: intake.spaceName, repo }
  const store = { getSpace: () => space, listSpaces: () => [space] }
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  function fail(record, code) {
    const issueKey = REPO + '#' + record.number
    const result = executionStore.acquireSeat({ space, intake: record, slot: { slotId: 'slot-' + record.number, status: 'granted', spaceId: space.id, issueKey, resources: [] } })
    executionStore.update(result.record.id, row => { row.status = 'failed'; row.lastError = { phase: 'preparation', code } })
    executionStore.releaseSeat(result.record.id, { reason: 'preparation-failed' })
  }
  fail(intake, 'FETCH_FAILED')
  fail(other, 'WORKSPACE_NOT_ROOT')
  const released = Date.parse(executionStore.getByIssue(REPO, 24).seats.at(-1).releasedAt)
  const at = delta => new Date(released + delta).toISOString()
  const task = { taskId: 'pin', spaceId: space.id, repoKey: REPO, workspaceId: repo.workspaceId, workspacePath: stateDir,
    source: 'delegated-session', delegate: { sessionId: 'native' }, status: 'succeeded', operation: 'account-pin',
    authorizationId: 'grant', startedAt: at(1), finishedAt: at(2), verification: { verified: true, accountFixed: true, remoteVerified: true, ignoreActive: true, branch: 'test' } }
  const grant = { operation: task.operation, status: 'active', targetRepoKeys: [REPO] }
  function boot(patch = {}, later = {}) {
    fs.writeFileSync(path.join(stateDir, 'owner-tasks.json'), JSON.stringify({ version: 1, tasks: { pin: { ...task, ...patch }, ...later }, authorizations: { grant } }))
    const ownerAsync = createOwnerAsyncService({ stateDir, store })
    t.after(() => ownerAsync.dispose())
    const fake = makeDispatch(executionStore, { delay: true })
    const { capacityService } = createCapacityService({}, { executionStore, intakeStore, ownerAsync, store }, {
      capacity: 3, capacityResolveSpace: () => space, capacityDispatchOverride: fake.dispatch,
    })
    return { capacityService, calls: fake.calls }
  }
  for (const patch of [{ startedAt: at(-2), finishedAt: at(-1) }, { workspaceId: 'other' }, { repoKey: 'github.com/acme-org/other' },
    { status: 'failed' }, { verification: { ...task.verification, remoteVerified: false } }, { verification: { ...task.verification, branch: 'main' } },
    { operation: 'check-status' }, { params: { check: true } }, { authorizationId: null }]) {
    assert.deepEqual(boot(patch).capacityService.backfill.preview().wouldGrant, [], JSON.stringify(patch))
  }
  const check = { ...task, operation: 'check-status', authorizationId: null, taskId: 'check', finishedAt: at(5) }
  assert.deepEqual(boot({}, { check }).capacityService.backfill.preview().wouldGrant, [key])
  assert.deepEqual(boot({}, { check: { ...check, verification: { ...check.verification, remoteVerified: false } } }).capacityService.backfill.preview().wouldGrant, [])
  repo.devBranch.name = 'refs/heads/test'
  const { capacityService: service, calls } = boot()
  const preview = () => service.backfill.preview().wouldGrant
  for (const change of [{ hold: { active: true } }, { scope: { state: 'cancelled' } }, { startIntent: { requested: true, revoked: true } }, { queue: { ready: false } }]) {
    const before = { ...intake }
    Object.assign(intake, change)
    assert.deepEqual(preview(), [], JSON.stringify(change))
    for (const k of Object.keys(change)) delete intake[k]
    Object.assign(intake, before)
  }
  service.backfill.setPaused(true)
  assert.deepEqual(preview(), [])
  service.backfill.setPaused(false)
  assert.deepEqual(preview(), [key])
  assert.equal(calls.length, 0)
  await Promise.all([service.tick(), service.tick()])
  assert.deepEqual(calls.map(c => c.issueKey), [key])
  assert.deepEqual(preview(), [])
})

test('preparation retry is bound to the latest failure, original authorization and one issue', async t => {
  const { HiveRemoteService } = await import('../plugin/dsh-ghost-hive/lib/service.js')
  const { buildBoardSnapshot } = await import('../plugin/dsh-ghost-hive/lib/board.js')
  const executionStore = openExecutionStore(path.join(tempDir(t), 'executions.json'))
  const intake = intakeRecord(24, { issueState: 'OPEN' })
  const key = REPO + '#24'
  const records = [intake, intakeRecord(25), intakeRecord(531, { issueState: 'OPEN', queue: { ready: false, after: key } })]
  const intakeStore = fakeIntake(records)
  const space = { id: intake.spaceId, name: intake.spaceName }
  const { record } = executionStore.acquireSeat({ space, intake, slot: { slotId: 'slot-test', status: 'granted', spaceId: space.id, issueKey: key, resources: [] } })
  executionStore.update(record.id, row => { row.status = 'failed'; row.lastError = { phase: 'preparation', code: 'FETCH_FAILED', message: 'private error' } })
  executionStore.releaseSeat(record.id, { reason: 'preparation-failed' })
  const fake = makeDispatch(executionStore, { delay: true })
  const { capacityService } = createCapacityService({}, { executionStore, intakeStore }, {
    capacity: 3, capacityResolveSpace: () => space,
    capacityDispatchOverride: async args => ({ ...await fake.dispatch(args), sessionId: 'session-24' }),
  })
  const service = Object.assign(Object.create(HiveRemoteService.prototype), {
    store: { listSpaces: () => [space] }, intakeStore, executionStore, capacityService, canActSpace: () => true,
  })
  const view = service.inbox()
  assert.equal(view.pending.length, 1)
  const [item] = view.pending
  assert.equal(item.code, 'FETCH_FAILED')
  assert.equal(view.dependencies[0].after, key)
  assert.equal(view.unread.timelines, 1)
  assert.ok(!JSON.stringify(view).includes('private error'))
  const board = buildBoardSnapshot({ intakes: records, executions: executionStore.list() })
  assert.equal(board.rows.find(row => row.key === key).status, 'blocked')
  assert.deepEqual(board.userTodos.map(item => item.key), [key])
  const unsafe = executionStore.list().map(row => ({ ...row, lastError: { ...row.lastError, code: 'private/error' } }))
  const safeBoard = buildBoardSnapshot({ intakes: records, executions: unsafe })
  assert.equal(safeBoard.rows.find(row => row.key === key).currentWork.reason, 'PREPARATION_FAILED')
  const retry = () => service.inboxRetryPreparation(item.id)
  const { collectReadyQueue, partitionReadyQueue } = await import('../plugin/dsh-ghost-hive/lib/ready-queue.js')
  const options = { executionOf: () => executionStore.getByIssue(REPO, 24), startAuthorizationOf: () => true }
  intake.startIntent.requested = false
  assert.equal(service.inbox().pending[0]?.id, item.id)
  assert.equal(partitionReadyQueue(collectReadyQueue([intake], options)).held.length, 1)
  assert.equal((await retry()).status, 'held') // no real batch proof in this dispatcher
  intake.startIntent.requested = true
  assert.ok(!capacityService.backfill.preview().wouldGrant.includes(key))
  assert.ok(capacityService.backfill.preview().wouldGrant.includes(REPO + '#25'))
  intake.queue.hold = 'manual'
  assert.equal((await retry()).status, 'held')
  delete intake.queue.hold
  assert.equal((await service.inboxRetryPreparation('old')).status, 'stale')
  intake.startIntent.revoked = true
  assert.equal((await retry()).status, 'stale')
  intake.startIntent.revoked = false
  capacityService.backfill.setPaused(true)
  assert.equal((await retry()).status, 'paused')
  capacityService.backfill.setPaused(false)
  intake.queue.ready = false
  assert.equal((await retry()).status, 'held')
  intake.queue.ready = true
  assert.equal(fake.calls.length, 0)
  const results = await Promise.all([retry(), retry()])
  assert.equal(results.filter(r => r.status === 'sent').length, 1)
  assert.deepEqual(fake.calls.map(call => call.issueKey), [key])
  assert.equal((await retry()).status, 'stale')
  assert.equal(service.inbox().pending.length, 0)
})

test('concurrent backfill ticks cannot both take the last seat', async (t) => {
  const store = openExecutionStore(path.join(tempDir(t), 'executions.json'))
  const fake = makeDispatch(store, { delay: true })
  const backfill = openCapacityBackfill({ intakeStore: fakeIntake([intakeRecord(1), intakeRecord(2), intakeRecord(3)]), executionStore: store, dispatch: fake.dispatch, capacity: 1 })
  const [first, second] = await Promise.all([backfill.tick(), backfill.tick()])
  assert.equal(fake.calls.length, 1)
  assert.equal(first.granted.length + second.granted.length, 1)
  assert.equal(heldCount(store), 1)
})

test('a settled round triggers exactly one backfill for the next waiting issue', async (t) => {
  const store = openExecutionStore(path.join(tempDir(t), 'executions.json'))
  const fake = makeDispatch(store)
  const records = [intakeRecord(1), intakeRecord(2), intakeRecord(3)]
  const backfill = openCapacityBackfill({ intakeStore: fakeIntake(records), executionStore: store, dispatch: fake.dispatch, capacity: 1 })
  const first = await backfill.tick()
  assert.deepEqual(first.granted, [REPO + '#1'])
  settle(store, 1)
  const second = await backfill.tick()
  assert.deepEqual(second.granted, [REPO + '#2'])
  assert.deepEqual(fake.calls.map(call => call.issueKey), [REPO + '#1', REPO + '#2'])
  settle(store, 2)
  const third = await backfill.tick()
  assert.deepEqual(third.granted, [REPO + '#3'])
  assert.equal(fake.calls.filter(call => call.issueKey === REPO + '#1').length, 1)
})

test('a round released before dispatch returns still triggers one backfill', async (t) => {
  const executionStore = openExecutionStore(path.join(tempDir(t), 'executions.json'))
  const fake = makeDispatch(executionStore)
  const { capacityService } = createCapacityService({}, {
    intakeStore: fakeIntake([intakeRecord(1), intakeRecord(2)]),
    executionStore,
  }, {
    capacity: 1,
    capacityResolveSpace: record => ({ id: record.spaceId, name: record.spaceName }),
    capacityDispatchOverride: async args => {
      const record = await fake.dispatch(args)
      if (args.intake.number === 1) settle(executionStore, 1)
      return { ...executionStore.getById(record.id), sessionId: 'session-' + args.intake.number }
    },
  })

  const first = await capacityService.tick()
  assert.deepEqual(first.granted, [REPO + '#1'])
  assert.deepEqual(fake.calls.map(call => call.issueKey), [REPO + '#1', REPO + '#2'])
  assert.equal(heldCount(executionStore), 1)
})

test('a completed round is not automatically dispatched again', async (t) => {
  const store = openExecutionStore(path.join(tempDir(t), 'executions.json'))
  const fake = makeDispatch(store)
  const backfill = openCapacityBackfill({ intakeStore: fakeIntake([intakeRecord(1), intakeRecord(2)]), executionStore: store, dispatch: fake.dispatch, capacity: 1 })
  await backfill.tick()
  settle(store, 1)
  const next = await backfill.tick()
  assert.deepEqual(next.granted, [REPO + '#2'])
  settle(store, 2)
  const idle = await backfill.tick()
  assert.equal(idle.granted.length, 0)
  assert.equal(fake.calls.length, 2)
})

test('missing readiness, a bare start intent or a hold never get a seat', async (t) => {
  const store = openExecutionStore(path.join(tempDir(t), 'executions.json'))
  const fake = makeDispatch(store)
  const records = [intakeRecord(1), intakeRecord(2, { queue: { ready: false } }), intakeRecord(3, { startIntent: { requested: false } }), intakeRecord(4, { queue: { ready: true, hold: 'stopped' } })]
  const backfill = openCapacityBackfill({ intakeStore: fakeIntake(records), executionStore: store, dispatch: fake.dispatch, capacity: 5 })
  const result = await backfill.tick()
  assert.deepEqual(result.granted, [REPO + '#1'])
  assert.equal(fake.calls.length, 1)
})

test('an exclusive resource conflict skips only that issue', async (t) => {
  const store = openExecutionStore(path.join(tempDir(t), 'executions.json'))
  const fake = makeDispatch(store)
  const resources = new Map([[REPO + '#1', ['db:5433']], [REPO + '#2', ['db:5433']]])
  const backfill = openCapacityBackfill({ intakeStore: fakeIntake([intakeRecord(1), intakeRecord(2), intakeRecord(3)]), executionStore: store, dispatch: fake.dispatch, capacity: 2, resourcesOf: entry => resources.get(entry.key) ?? [] })
  const result = await backfill.tick()
  assert.deepEqual(result.granted, [REPO + '#1', REPO + '#3'])
  assert.deepEqual(result.skipped.filter(item => item.key === REPO + '#2').map(item => item.reason), ['exclusive'])
})

test('shrinking capacity never preempts; backfills only when held drops below the limit', async (t) => {
  const store = openExecutionStore(path.join(tempDir(t), 'executions.json'))
  const fake = makeDispatch(store)
  // #1..#3 fill the 3 seats; #4 and #5 remain waiting (never dispatched).
  const records = [1, 2, 3, 4, 5].map(n => intakeRecord(n))
  const backfill = openCapacityBackfill({ intakeStore: fakeIntake(records), executionStore: store, dispatch: fake.dispatch, capacity: 3 })
  const first = await backfill.tick()
  assert.deepEqual(first.granted, [REPO + '#1', REPO + '#2', REPO + '#3'])
  assert.equal(heldCount(store), 3)
  // Shrink below the held count: no preemption; held seats keep running.
  backfill.setCapacity(1)
  assert.equal(heldCount(store), 3)
  assert.deepEqual((await backfill.tick()).granted, [])
  // Release #1 and #2 (held drops to 1 == limit): still no backfill at the limit.
  settle(store, 1)
  settle(store, 2)
  assert.equal(heldCount(store), 1)
  assert.deepEqual((await backfill.tick()).granted, [])
  // Release #3 (held drops to 0 < limit): backfill exactly one waiting order.
  settle(store, 3)
  const backfillResult = await backfill.tick()
  assert.deepEqual(backfillResult.granted, [REPO + '#4'])
  assert.equal(heldCount(store), 1)
})

test('the backfill entry requires its stores and dispatch function', () => {
  assert.throws(() => openCapacityBackfill({}), error => error instanceof SchedulerError && error.code === 'INTAKE_STORE_REQUIRED')
  assert.throws(() => openCapacityBackfill({ intakeStore: fakeIntake([]) }), error => error.code === 'EXECUTION_STORE_REQUIRED')
})

test('a sync failure while preparing a granted item frees only that reservation and the retry works', async (t) => {
  const store = openExecutionStore(path.join(tempDir(t), 'executions.json'))
  const failFor = new Set([REPO + '#1'])
  const failingDispatch = async ({ space, intake, slot, deliveryId }) => {
    if (failFor.has(intake.repoKey + '#' + intake.number)) throw new Error('dispatch boom')
    const { record } = store.acquireSeat({ space, intake, slot })
    store.update(record.id, next => {
      next.deliveries.push({ id: deliveryId, sessionId: 'session-' + intake.number, requestedAt: new Date().toISOString(), acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, status: 'accepted', error: null })
      next.seats.at(-1).deliveryId = deliveryId
    })
    return store.getById(record.id)
  }
  const backfill = openCapacityBackfill({
    intakeStore: fakeIntake([intakeRecord(1), intakeRecord(2)]),
    executionStore: store,
    dispatch: failingDispatch,
    capacity: 2,
    resolveSpace: record => ({ id: record.spaceId, name: record.spaceName }),
  })
  const first = await backfill.tick()
  const failed = first.results.find(result => !result.ok)
  assert.equal(failed.issueKey, REPO + '#1')
  const broken = backfill.snapshot()
  assert.equal(broken.reservations.length, 0)
  assert.equal(broken.inFlight.length, 0)
  // Release the still-running second issue's seat to mimic a settled round, then
  // confirm the failed issue is not re-dispatched and no reservation is orphaned.
  failFor.clear()
  settle(store, 2)
  const after = await backfill.tick()
  assert.deepEqual(after.results.map(result => result.issueKey), [REPO + '#1'])
  assert.deepEqual(after.results.map(result => result.ok), [true])
  assert.equal(heldCount(store), 1)
})

test('an unknown delivery blocks re-send but never counts as completed', async (t) => {
  const store = openExecutionStore(path.join(tempDir(t), 'executions.json'))
  const fake = makeDispatch(store)
  const backfill = openCapacityBackfill({ intakeStore: fakeIntake([intakeRecord(1), intakeRecord(2)]), executionStore: store, dispatch: fake.dispatch, capacity: 1 })
  const first = await backfill.tick()
  assert.deepEqual(first.granted, [REPO + '#1'])
  const record = store.getByIssue(REPO, 1)
  store.update(record.id, next => { next.deliveries[0].status = 'unknown' })
  const current = store.getByIssue(REPO, 1)
  assert.equal(recordHasObservedDelivery(current), false)
  assert.equal(recordHasDeliveredDelivery(current), true)
  settle(store, 1)
  const second = await backfill.tick()
  // The unknown round must not be re-dispatched; a released seat still serves the
  // waiting issue, which is not the unknown round itself.
  assert.equal(fake.calls.filter(call => call.issueKey === REPO + '#1').length, 1)
  assert.equal(fake.calls.filter(call => call.issueKey === REPO + '#2').length, 1)
  assert.equal(store.getByIssue(REPO, 1).autoResendBlocked, true)
})
test('settle-triggered backfill through the deps wrapper releases exactly one seat', async (t) => {
  const store = openExecutionStore(path.join(tempDir(t), 'executions.json'))
  const fake = makeDispatch(store)
  const releases = []
  const backfill = openCapacityBackfill({
    intakeStore: fakeIntake([intakeRecord(1), intakeRecord(2), intakeRecord(3)]),
    executionStore: store,
    dispatch: fake.dispatch,
    capacity: 1,
    deps: {
      syncExecution: async ({ executionId }) => {
        const record = store.getById(executionId)
        releases.push(record.issueKey)
        const released = store.releaseSeat(executionId, { reason: 'settled' })
        return released.record
      },
    },
  })
  const first = await backfill.tick()
  assert.deepEqual(first.granted, [REPO + '#1'])
  const record = store.getByIssue(REPO, 1)
  await backfill.syncExecution({ executionId: record.id })
  assert.deepEqual(releases, [REPO + '#1'])
  // Wait until the settle-triggered backfill dispatches exactly the next issue.
  for (let attempt = 0; attempt < 100 && fake.calls.filter(call => call.issueKey === REPO + '#2').length === 0; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(fake.calls.filter(call => call.issueKey === REPO + '#2').length, 1)
  assert.equal(fake.calls.filter(call => call.issueKey === REPO + '#3').length, 0)
})

test('a held seat with an accepted delivery keeps occupying; no over-grant to a waiting order', async (t) => {
  const store = openExecutionStore(path.join(tempDir(t), 'executions.json'))
  const fake = makeDispatch(store)
  const space = { id: 'space-a', name: '工作' }
  const intake1 = { repoKey: REPO, number: 1, host: 'github.com', owner: 'acme-org', repo: 'service-alpha' }
  const { record } = store.acquireSeat({ space, intake: intake1, slot: { slotId: 's1', status: 'granted', spaceId: 'space-a', issueKey: REPO + '#1' } })
  store.update(record.id, next => {
    next.deliveries.push({ id: 'd1', sessionId: 'sess-1', requestedAt: new Date().toISOString(), acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, status: 'accepted', error: null })
    next.seats.at(-1).deliveryId = 'd1'
  })
  const backfill = openCapacityBackfill({ intakeStore: fakeIntake([intakeRecord(1), intakeRecord(2)]), executionStore: store, dispatch: fake.dispatch, capacity: 1, resolveSpace: () => space })
  assert.equal(backfill.snapshot().occupied, 1)
  assert.equal(backfill.snapshot().free, 0)
  const result = await backfill.tick()
  assert.deepEqual(result.granted, [])
  assert.equal(fake.calls.length, 0)
})

test('an unknown-but-still-held seat keeps its place; the next order is not over-granted', async (t) => {
  const store = openExecutionStore(path.join(tempDir(t), 'executions.json'))
  const fake = makeDispatch(store)
  const space = { id: 'space-a', name: '工作' }
  const intake1 = { repoKey: REPO, number: 1, host: 'github.com', owner: 'acme-org', repo: 'service-alpha' }
  const { record } = store.acquireSeat({ space, intake: intake1, slot: { slotId: 's1', status: 'granted', spaceId: 'space-a', issueKey: REPO + '#1' } })
  store.update(record.id, next => {
    next.deliveries.push({ id: 'd1', sessionId: 'sess-1', requestedAt: new Date().toISOString(), acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, status: 'unknown', error: 'pending verification' })
    next.seats.at(-1).deliveryId = 'd1'
  })
  const backfill = openCapacityBackfill({ intakeStore: fakeIntake([intakeRecord(1), intakeRecord(2)]), executionStore: store, dispatch: fake.dispatch, capacity: 1, resolveSpace: () => space })
  assert.equal(backfill.snapshot().occupied, 1)
  assert.equal(backfill.snapshot().free, 0)
  const result = await backfill.tick()
  assert.deepEqual(result.granted, [])
  assert.equal(fake.calls.length, 0)
})

test('the freed seat goes to the queue-head waiting order, not by backfill order', async (t) => {
  const store = openExecutionStore(path.join(tempDir(t), 'executions.json'))
  const fake = makeDispatch(store)
  const space = { id: 'space-a', name: '工作' }
  const intake1 = { repoKey: REPO, number: 1, host: 'github.com', owner: 'acme-org', repo: 'service-alpha' }
  const { record } = store.acquireSeat({ space, intake: intake1, slot: { slotId: 's1', status: 'granted', spaceId: 'space-a', issueKey: REPO + '#1' } })
  store.update(record.id, next => {
    next.deliveries.push({ id: 'd1', sessionId: 'sess-1', requestedAt: new Date().toISOString(), acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, status: 'observed', endKind: 'completed', error: null })
    next.seats.at(-1).deliveryId = 'd1'
  })
  store.releaseSeat(record.id, { reason: 'settled' })
  // #2 and #3 both waiting; global order puts #2 first. Only #2 gets the freed seat.
  const backfill = openCapacityBackfill({ intakeStore: fakeIntake([intakeRecord(2), intakeRecord(3)]), executionStore: store, dispatch: fake.dispatch, capacity: 1, resolveSpace: () => space })
  const result = await backfill.tick()
  assert.deepEqual(result.granted, [REPO + '#2'])
  assert.equal(fake.calls.length, 1)
})

test('an exclusive resource conflict skips only that waiting order; independent orders still run', async (t) => {
  const store = openExecutionStore(path.join(tempDir(t), 'executions.json'))
  const fake = makeDispatch(store)
  const space = { id: 'space-a', name: '工作' }
  // #1 still running and holding the exclusive resource db:5433 (seat held).
  const intake1 = { repoKey: REPO, number: 1, host: 'github.com', owner: 'acme-org', repo: 'service-alpha' }
  store.acquireSeat({ space, intake: intake1, slot: { slotId: 's1', status: 'granted', spaceId: 'space-a', issueKey: REPO + '#1', resources: ['db:5433'] } })
  // #2 ran and settled, freeing one seat (capacity 2, one held + one freed).
  const intake2 = { repoKey: REPO, number: 2, host: 'github.com', owner: 'acme-org', repo: 'service-alpha' }
  const { record: r2 } = store.acquireSeat({ space, intake: intake2, slot: { slotId: 's2', status: 'granted', spaceId: 'space-a', issueKey: REPO + '#2' } })
  store.update(r2.id, next => {
    next.deliveries.push({ id: 'd2', sessionId: 'sess-2', requestedAt: new Date().toISOString(), acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, status: 'observed', endKind: 'completed', error: null })
    next.seats.at(-1).deliveryId = 'd2'
  })
  store.releaseSeat(r2.id, { reason: 'settled' })
  // #3 conflicts with #1's held resource; #4 is independent and takes the freed seat.
  const resources = new Map([[REPO + '#3', ['db:5433']]])
  const backfill = openCapacityBackfill({ intakeStore: fakeIntake([intakeRecord(3), intakeRecord(4)]), executionStore: store, dispatch: fake.dispatch, capacity: 2, resourcesOf: entry => resources.get(entry.key) ?? [], resolveSpace: () => space })
  const result = await backfill.tick()
  assert.deepEqual(result.granted, [REPO + '#4'])
  assert.equal(result.skipped.find(item => item.key === REPO + '#3')?.reason, 'exclusive')
})

test('a paused backfill grants nothing while the configured limit stays visible', async (t) => {
  const store = openExecutionStore(path.join(tempDir(t), 'executions.json'))
  const fake = makeDispatch(store)
  const space = { id: 'space-a', name: '工作' }
  const backfill = openCapacityBackfill({ intakeStore: fakeIntake([intakeRecord(1), intakeRecord(2)]), executionStore: store, dispatch: fake.dispatch, capacity: 2, resolveSpace: () => space })
  backfill.setPaused(true)
  const snap = backfill.snapshot()
  assert.equal(snap.paused, true)
  assert.equal(snap.capacity, 2)
  const result = await backfill.tick()
  assert.deepEqual(result.granted, [])
  assert.equal(result.paused, true)
  assert.equal(fake.calls.length, 0)
  // Resume grants up to the configured limit again.
  backfill.setPaused(false)
  const resumed = await backfill.tick()
  assert.deepEqual(resumed.granted, [REPO + '#1', REPO + '#2'])
  assert.equal(fake.calls.length, 2)
})

test('pausing never releases held seats and never backfills over the cap', async (t) => {
  const store = openExecutionStore(path.join(tempDir(t), 'executions.json'))
  const fake = makeDispatch(store)
  const space = { id: 'space-a', name: '工作' }
  const backfill = openCapacityBackfill({ intakeStore: fakeIntake([intakeRecord(1), intakeRecord(2), intakeRecord(3)]), executionStore: store, dispatch: fake.dispatch, capacity: 2, resolveSpace: () => space })
  await backfill.tick()
  assert.equal(heldCount(store), 2)
  const seatIdsBefore = store.list().map(record => record.seats.at(-1).id)
  backfill.setPaused(true)
  const result = await backfill.tick()
  assert.deepEqual(result.granted, [])
  assert.equal(fake.calls.length, 2)
  const seatIdsAfter = store.list().map(record => record.seats.at(-1).id)
  assert.deepEqual(seatIdsAfter, seatIdsBefore)
  assert.equal(heldCount(store), 2)
})

test('preview dry-runs the plan without reserving seats or mutating state', async (t) => {
  const store = openExecutionStore(path.join(tempDir(t), 'executions.json'))
  const fake = makeDispatch(store)
  const space = { id: 'space-a', name: '工作' }
  const backfill = openCapacityBackfill({ intakeStore: fakeIntake([intakeRecord(1), intakeRecord(2), intakeRecord(3)]), executionStore: store, dispatch: fake.dispatch, capacity: 2, resolveSpace: () => space })
  const first = backfill.preview()
  assert.equal(first.capacity, 2)
  assert.equal(first.paused, false)
  assert.equal(first.ready, 3)
  assert.deepEqual(first.wouldGrant, [REPO + '#1', REPO + '#2'])
  assert.equal(first.waitingForCapacity, 1)
  // Repeating previews and real ticks stay deterministic: no reservations leaked.
  const second = backfill.preview()
  assert.deepEqual(second.wouldGrant, first.wouldGrant)
  assert.equal(backfill.snapshot().reservations.length, 0)
  assert.equal(fake.calls.length, 0)
  // A paused preview reports zero grants while the configured limit stays visible.
  backfill.setPaused(true)
  const pausedPreview = backfill.preview()
  assert.equal(pausedPreview.paused, true)
  assert.equal(pausedPreview.capacity, 2)
  assert.deepEqual(pausedPreview.wouldGrant, [])
})

test('preview counts a preparing issue only once after its reserved seat is acquired', async (t) => {
  const store = openExecutionStore(path.join(tempDir(t), 'executions.json'))
  let finishDispatch
  const waitingForDispatch = new Promise(resolve => { finishDispatch = resolve })
  const backfill = openCapacityBackfill({
    intakeStore: fakeIntake([intakeRecord(1), intakeRecord(2)]),
    executionStore: store, capacity: 2,
    async dispatch({ space, intake, slot }) {
      const { record } = store.acquireSeat({ space, intake, slot })
      await waitingForDispatch
      return record
    },
  })
  const dispatch = backfill.start()
  const counts = backfill.preview()
  finishDispatch()
  await Promise.all(dispatch.pending)
  assert.equal(counts.occupied, 2)
  assert.equal(counts.free, 0)
})

test('preview stays strictly read-only for unknown deliveries; the real tick keeps the durable mark', async (t) => {
  const store = openExecutionStore(path.join(tempDir(t), 'executions.json'))
  const fake = makeDispatch(store)
  const space = { id: 'space-a', name: '工作' }
  // #1 ran and its outcome is unknown: a candidate blocked by the anti-resend rule.
  const intake1 = { repoKey: REPO, number: 1, host: 'github.com', owner: 'acme-org', repo: 'service-alpha' }
  const { record } = store.acquireSeat({ space, intake: intake1, slot: { slotId: 's1', status: 'granted', spaceId: 'space-a', issueKey: REPO + '#1' } })
  store.update(record.id, next => {
    next.deliveries.push({ id: 'd1', sessionId: 'sess-1', requestedAt: new Date().toISOString(), acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, status: 'unknown', error: 'pending verification' })
    next.seats.at(-1).deliveryId = 'd1'
  })
  const before = JSON.parse(JSON.stringify(store.list()))
  const backfill = openCapacityBackfill({ intakeStore: fakeIntake([intakeRecord(1), intakeRecord(2)]), executionStore: store, dispatch: fake.dispatch, capacity: 5, resolveSpace: () => space })
  const preview = backfill.preview()
  // The preview blocked the unknown round without touching the store at all.
  assert.equal(preview.skipped.find(item => item.key === REPO + '#1')?.reason, 'blocked')
  assert.deepEqual(JSON.parse(JSON.stringify(store.list())), before)
  assert.equal(store.getByIssue(REPO, 1).autoResendBlocked, false)
  // The real tick keeps the durable anti-resend mark (existing behavior).
  await backfill.tick()
  assert.equal(store.getByIssue(REPO, 1).autoResendBlocked, true)
  assert.deepEqual(fake.calls.map(call => call.issueKey), [REPO + '#2'])
})
