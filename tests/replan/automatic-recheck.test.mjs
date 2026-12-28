import { waitForReconciliation } from '../resume-management.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { executeTakeover, executeExternalChangeCheck, recheckCompletedDependents } from '../../plugin/dsh-ghost-hive/lib/intake.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openStartAuthorizationStore } from '../../plugin/dsh-ghost-hive/lib/permission/start-policy-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { createCapacityService } from '../../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { dependencyContentDigest } from '../../plugin/dsh-ghost-hive/lib/artifact-dependency.js'
import { fakeAgent, issueFor, reader, refsOf, setup } from './helpers.mjs'

function bindSession(record, sessionId) {
  record.sessionId = sessionId
  record.originalSessionId = sessionId
  record.sessions = [{ sessionId, reason: 'initial', replaces: null }]
}

function makeNative({ events = null, stateError = null, listError = null, stateActive = true, sessionIds = ['sess-101'] } = {}) {
  const sessionId = sessionIds[0]
  const safeEvents = events ?? [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: { source: { kind: 'user', rpcId: 'delivery-1' }, content: [] } },
    { seq: 3, type: 'assistant/message', data: { turn: 1, message: { content: [] } } },
    { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const controller = {
    async events() {
      if (events === 'error') throw new Error('events unavailable')
      return { records: safeEvents.map(event => ({ type: 'event', event })), hasMore: false, cursor: safeEvents.at(-1).seq }
    },
    async state() {
      if (stateError) throw new Error(stateError)
      return { cursor: safeEvents.at(-1).seq, active: stateActive, running: false, queue: [], pendingInput: [] }
    },
    async list() {
      if (listError) throw new Error(listError)
      return { items: sessionIds.map(id => ({ sessionId: id, cwd: '/tmp/isolated-worktree', running: false, agentAvailable: true, blank: false })) }
    },
  }
  return { sessionController: controller, agents: { get: id => ({ id, status: 'idle', whenIdle: async () => {} }) }, subagents: { waitForTreeWork: async () => false }, jobs: { list: () => [] } }
}

async function fixture({ events, stateError, listError, capacity = 1, lifecycleGate = null } = {}) {
  const base = setup()
  const { root, file, space, intakeStore, listSpaces, workspaceRegistry } = base
  const refs = refsOf(100, 101, 102, 103)
  const issues = new Map([
    [refs[100].key, issueFor(refs[100], { title: '迭代 A', subIssues: [refs[101], refs[102], refs[103]].map(ref => ({ ...ref, state: 'OPEN' })) })],
    [refs[101].key, issueFor(refs[101], { title: '上游' })],
    [refs[102].key, issueFor(refs[102], { title: '下游', blockedBy: [{ ...refs[101], state: 'OPEN' }], blockedByTotal: 1 })],
    [refs[103].key, issueFor(refs[103], { title: '独立项' })],
  ])
  const readIssue = reader(issues)
  const agent = text => fakeAgent(text)
  const executionStore = openExecutionStore(path.join(root, 'executions.json'))
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue, agent: agent('接管 acme-org/service-alpha#100 并开工'), reference: 'acme-org/service-alpha#100' })
  const old = issues.get(refs[101].key)
  const body = '## 要构建什么\n基础正文。\n新增功能：必须支持导出。'
  issues.set(refs[101].key, issueFor(refs[101], { title: '上游', body, bodyExcerpt: body, contentDigest: dependencyContentDigest({ title: '上游', body }) }))
  await executeExternalChangeCheck({ listSpaces, workspaceRegistry, intakeStore, executionStore, readIssue, agent: agent('核对 acme-org/service-alpha#100 外部变更'), reference: 'acme-org/service-alpha#100' })
  // A false successful completion lives only in the intake snapshot; the native
  // events below still show the upstream issue OPEN and the acceptance item unchecked.
  void old
  const acquired = executionStore.acquireSeat({ space, intake: intakeStore.getTakeover(refs[101]), slot: { slotId: 'slot-101', status: 'granted', spaceId: space.id, issueKey: refs[101].key } })
  executionStore.update(acquired.record.id, next => {
    bindSession(next, 'sess-101')
    next.deliveries.push({ id: 'delivery-1', sessionId: 'sess-101', requestedAt: 't', acceptedAt: 't', userSeq: 2, turn: 1, endSeq: null, endKind: null, status: 'accepted', error: null, iteration: { iterationKey: refs[100].key, revision: 2 } })
    next.seats.at(-1).deliveryId = 'delivery-1'
  })
  const dispatched = []
  const native = makeNative({ events, stateError, listError })
  const deps = {
    store: { listSpaces, getSpace: id => (id === space.id ? space : null), isRemovedSpace: () => false },
    intakeStore, executionStore, offlineStore: null, nativeServices: () => native,
  }
  const { capacityService, capacityBackfill } = createCapacityService({ get: () => null }, deps, {
    capacity, lifecycleGate,
    capacityReadIssue: readIssue,
    capacityResolveSpace: record => ({ ...space, repo: { repoKey: record.repoKey } }),
    capacitySpaceLifecycle: spaceId => spaceId === space.id ? (space.lifecycle?.state ?? 'active') : null,
    capacityDispatchOverride: async ({ intake, slot }) => {
      dispatched.push(`${intake.repoKey}#${intake.number}`)
      const result = executionStore.acquireSeat({ space, intake, slot })
      executionStore.update(result.record.id, next => {
        bindSession(next, `sess-${intake.number}`)
      })
      return { sessionId: `sess-${intake.number}`, seats: result.record.seats }
    },
  })
  const down = () => intakeStore.getTakeover(refs[100]).plan.items.find(item => item.key === refs[102].key)
  return { base, capacityService, capacityBackfill, executionStore, dispatched, down, refs, issues, readIssue }
}

test('every successful management tick rechecks persisted completions before backfill, so a restart recovers missed events and dispatches a dependents only once', async () => {
  const f = await fixture({ stateError: 'native state unavailable', capacity: 2 })
  assert.equal(f.down().replanBlocked.length, 1)
  const failed = await f.capacityService.tick()
  assert.deepEqual(failed.results.map(result => result.issueKey), [f.refs[103].key])
  assert.equal(f.down().replanBlocked.length, 1)
  assert.deepEqual(f.dispatched, [f.refs[103].key])
  // A restart gets a fresh service over the same files; a real completed native turn
  // recovers the work that was missed while the process was down.
  const upstream = f.issues.get(f.refs[101].key)
  f.issues.set(f.refs[101].key, issueFor(f.refs[101], { title: upstream.title, body: upstream.body, bodyExcerpt: upstream.body, state: 'CLOSED', stateReason: 'COMPLETED', closedAt: '2026-12-22T00:00:00Z' }))
  const native = makeNative()
  const { capacityService } = createCapacityService({ get: () => null }, {
    store: { listSpaces: f.base.listSpaces, getSpace: id => (id === f.base.space.id ? f.base.space : null), isRemovedSpace: () => false },
    intakeStore: f.base.intakeStore, executionStore: f.executionStore, offlineStore: null, nativeServices: () => native,
  }, {
    capacity: 2, capacityReadIssue: f.readIssue,
    capacityResolveSpace: record => ({ ...f.base.space, repo: { repoKey: record.repoKey } }),
    capacitySpaceLifecycle: spaceId => spaceId === f.base.space.id ? (f.base.space.lifecycle?.state ?? 'active') : null,
    capacityDispatchOverride: async ({ intake, slot }) => {
      f.dispatched.push(`${intake.repoKey}#${intake.number}`)
      const result = f.executionStore.acquireSeat({ space: f.base.space, intake, slot })
      f.executionStore.update(result.record.id, next => {
        bindSession(next, `sess-${intake.number}`)
      })
      return { sessionId: `sess-${intake.number}`, seats: result.record.seats }
    },
  })
  await capacityService.tick()
  assert.equal(f.down().replanBlocked, undefined)
  assert.equal(f.down().queue.ready, true)
  assert.equal(f.executionStore.list().filter(record => record.number === 102).length, 1)
  assert.equal(f.executionStore.list().filter(record => record.number === 101).length, 1)
  assert.equal(f.executionStore.list().filter(record => record.number === 103).length, 1)
  const readyAt = f.down().queue.readyAt
  const replanRecords = f.base.intakeStore.getTakeover(f.refs[100]).replans.length
  await capacityService.tick()
  await capacityService.tick()
  assert.equal(f.executionStore.list().filter(record => record.number === 102).length, 1)
  assert.equal(f.executionStore.list().filter(record => record.number === 101).length, 1)
  assert.equal(f.executionStore.list().filter(record => record.number === 103).length, 1)
  assert.equal(f.down().queue.readyAt, readyAt)
  assert.equal(f.base.intakeStore.getTakeover(f.refs[100]).replans.length, replanRecords)
  assert.deepEqual(f.dispatched, [f.refs[103].key, f.refs[102].key])
})

test('a sync-observed completed round rechecks before filling the freed seat; an aborted round, rejected seat release or unknown native evidence never releases or blocks unrelated work', async () => {
  // Aborted native end: seat release is not delivery evidence; the dependent stays blocked.
  const aborted = await fixture({ capacity: 2, events: [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: { source: { kind: 'user', rpcId: 'delivery-1' }, content: [] } },
    { seq: 3, type: 'assistant/message', data: { turn: 1, message: { content: [] } } },
    { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } },
  ] })
  await aborted.capacityService.syncIssue('github.com/acme-org/service-alpha', 101)
  assert.equal(aborted.down().replanBlocked.length, 1)
  assert.equal(aborted.down().queue.ready, false)
  assert.ok(aborted.dispatched.includes(aborted.refs[103].key))
  assert.equal(aborted.dispatched.includes(aborted.refs[102].key), false)

  // Unknown native evidence: the seat stays held, the dependent waits, and a spare seat still serves independent work.
  const unknown = await fixture({ stateError: 'native state unavailable', capacity: 2 })
  const unknownOutcome = await unknown.capacityService.syncIssue('github.com/acme-org/service-alpha', 101)
  assert.equal(unknownOutcome.released, false)
  assert.equal(unknown.down().replanBlocked.length, 1)
  await unknown.capacityService.tick()
  assert.ok(unknown.dispatched.includes(unknown.refs[103].key), 'unrelated ready work still dispatches')
  assert.equal(unknown.dispatched.includes(unknown.refs[102].key), false)

  // Real completed round observed by sync: recheck first, then the dependent takes the freed seat in normal queue order.
  const success = await fixture()
  const successUpstream = success.issues.get(success.refs[101].key)
  success.issues.set(success.refs[101].key, issueFor(success.refs[101], { title: successUpstream.title, body: successUpstream.body, bodyExcerpt: successUpstream.body, state: 'CLOSED', stateReason: 'COMPLETED', closedAt: '2026-12-22T00:00:00Z' }))
  success.base.intakeStore.setManualPriority({ repoKey: success.refs[102].repoKey, number: 102, priority: 9, sessionId: 'session-main-1' })
  assert.equal(success.base.intakeStore.getTakeover(success.refs[102]).queue.manualPriority, 9)
  const outcome = await success.capacityService.syncIssue('github.com/acme-org/service-alpha', 101)
  assert.equal(outcome.released, true)
  assert.equal(success.down().replanBlocked, undefined)
  assert.equal(success.base.intakeStore.getTakeover(success.refs[102]).queue.manualPriority, 9)
  assert.deepEqual(success.dispatched, [success.refs[102].key])
  assert.equal(success.executionStore.list().filter(record => record.number === 102).length, 1)
  assert.equal(success.executionStore.list().filter(record => record.number === 101).length, 1)
})

test('paused spaces are skipped by completion recheck and restart recovery, leaving their rounds and dependents untouched', async () => {
  const f = await fixture({ capacity: 2 })
  f.base.space.lifecycle = { state: 'paused', since: '2026-12-22T00:00:00Z', reason: '现场冻结' }
  const upstream = f.issues.get(f.refs[101].key)
  f.issues.set(f.refs[101].key, issueFor(f.refs[101], { title: upstream.title, body: upstream.body, bodyExcerpt: upstream.body, state: 'CLOSED', stateReason: 'COMPLETED', closedAt: '2026-12-22T00:00:00Z' }))
  const rootBefore = f.base.intakeStore.getTakeover(f.refs[100])
  const recordBefore = f.executionStore.getByIssue(f.refs[101].repoKey, 101)
  const result = await f.capacityService.tick()
  assert.deepEqual(f.dispatched, [])
  assert.equal(result.granted.length, 0)
  const rootAfter = f.base.intakeStore.getTakeover(f.refs[100])
  assert.equal(rootAfter.replans?.length ?? 0, rootBefore.replans?.length ?? 0, 'paused plan must not be replanned')
  assert.equal(f.down().replanBlocked.length, 1)
  assert.equal(f.down().queue.ready, false)
  assert.deepEqual(f.executionStore.getByIssue(f.refs[101].repoKey, 101), recordBefore, 'paused execution is not synced or released on recovery')
  assert.ok(recordBefore)
})

test('one-shot startup recovery obeys the closed lifecycle gate and never retries itself after the gate opens', async () => {
  const gate = { open: false, blocked: [], canAct() { return this.open }, recordBlocked(action) { this.blocked.push(action) } }
  const f = await fixture({ capacity: 2, lifecycleGate: gate })
  const upstream = f.issues.get(f.refs[101].key)
  f.issues.set(f.refs[101].key, issueFor(f.refs[101], { title: upstream.title, body: upstream.body, bodyExcerpt: upstream.body, state: 'CLOSED', stateReason: 'COMPLETED', closedAt: '2026-12-22T00:00:00Z' }))
  const closed = await f.capacityService.recoverOnStartup()
  assert.equal(closed.skipped[0].reason, 'hive-disabled')
  assert.ok(gate.blocked.includes('capacity-startup'))
  assert.deepEqual(f.dispatched, [])
  assert.equal(f.down().replanBlocked.length, 1)
  gate.open = true
  const repeated = await f.capacityService.recoverOnStartup()
  assert.equal(repeated.skipped[0].reason, 'hive-disabled')
  assert.deepEqual(f.dispatched, [], 'opening the gate does not turn a prior restart into a continue command')
  assert.equal(f.down().replanBlocked.length, 1)
})

test('a concurrent scope cancellation is not overwritten by an in-flight stale recheck, and duplicate rechecks are coalesced', async () => {
  const f = await fixture({ capacity: 2 })
  const upstream = f.issues.get(f.refs[101].key)
  f.issues.set(f.refs[101].key, issueFor(f.refs[101], { title: upstream.title, body: upstream.body, bodyExcerpt: upstream.body, state: 'CLOSED', stateReason: 'COMPLETED', closedAt: '2026-12-22T00:00:00Z' }))
  const held = f.executionStore.getByIssue(f.refs[101].repoKey, 101)
  f.executionStore.update(held.id, next => {
    const delivery = next.deliveries.at(-1)
    delivery.endSeq = 4
    delivery.endKind = 'completed'
    delivery.status = 'observed'
  })
  let releaseRead
  let enteredRead
  const entered = new Promise(resolve => { enteredRead = resolve })
  const pausedRead = new Promise(resolve => { releaseRead = resolve })
  let blockedOnce = false
  const delayedRead = async args => {
    if (!blockedOnce) { blockedOnce = true; enteredRead(); await pausedRead }
    return f.readIssue(args)
  }
  const recheck = (readIssue = f.readIssue) => recheckCompletedDependents({
    listSpaces: f.base.listSpaces, intakeStore: f.base.intakeStore, executionStore: f.executionStore,
    readIssue, completedKeys: [f.refs[101].key],
  })
  const stale = recheck(delayedRead)
  await entered
  const duplicate = await recheck()
  assert.equal(duplicate.replans.length, 0, 'same-plan duplicate recheck does not write while another is in flight')
  assert.equal(duplicate.checked.length > 0, true)
  const cancelled = f.base.intakeStore.adjustScope({
    space: f.base.space, rootRef: f.refs[100], sessionId: 'session-main-1', claimMainSession: false,
    changes: [{ action: 'cancel', ref: f.refs[102] }],
  })
  assert.equal(cancelled.adjustments[0].action, 'cancel')
  releaseRead()
  const staleResult = await stale
  assert.equal(staleResult.replans.length, 0)
  assert.equal(staleResult.errors.length, 1)
  const item = f.down()
  assert.equal(item.cancelled, true)
  assert.equal(item.included, false)
  assert.equal(item.executableScope, 'cancelled')
  assert.equal(item.replanBlocked.length, 1)
})


test('two independent completion events arriving together both recheck from the latest plan without an extra call, in either order', async () => {
  for (const order of [[101, 103], [103, 101]]) {
    const { root, space, intakeStore, listSpaces, workspaceRegistry } = setup()
    const refs = refsOf(100, 101, 102, 103, 104)
    const issues = new Map([
      [refs[100].key, issueFor(refs[100], { title: '迭代 A', subIssues: [refs[101], refs[102], refs[103], refs[104]].map(ref => ({ ...ref, state: 'OPEN' })) })],
      [refs[101].key, issueFor(refs[101], { title: '上游一' })],
      [refs[102].key, issueFor(refs[102], { title: '下游一', blockedBy: [{ ...refs[101], state: 'OPEN' }], blockedByTotal: 1 })],
      [refs[103].key, issueFor(refs[103], { title: '上游二' })],
      [refs[104].key, issueFor(refs[104], { title: '下游二', blockedBy: [{ ...refs[103], state: 'OPEN' }], blockedByTotal: 1 })],
    ])
    const readIssue = reader(issues)
    const executionStore = openExecutionStore(path.join(root, 'executions.json'))
    await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue, agent: fakeAgent('接管 acme-org/service-alpha#100 并开工'), reference: 'acme-org/service-alpha#100' })
    for (const number of [101, 103]) Object.assign(issues.get(refs[number].key), { state: 'CLOSED', stateReason: 'COMPLETED', closedAt: '2026-12-22T00:00:00Z' })
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    const reads = []
    const check = number => recheckCompletedDependents({
      listSpaces, intakeStore, executionStore, completedKeys: [refs[number].key],
      readIssue: async args => {
        reads.push(args.ref.number)
        if (args.ref.number === order[0]) { entered.resolve(); await release.promise }
        return readIssue(args)
      },
    })
    const first = check(order[0])
    await entered.promise
    const second = check(order[1])
    release.resolve()
    const [firstResult, secondResult] = await Promise.all([first, second])
    const items = intakeStore.getTakeover(refs[100]).plan.items
    const downOne = items.find(item => item.number === 102)
    const downTwo = items.find(item => item.number === 104)
    assert.equal(downOne.queue.ready, true, 'first dependent is ready')
    assert.equal(downTwo.queue.ready, true, 'second dependent is ready without an extra check')
    assert.equal(downOne.replanBlocked, undefined)
    assert.equal(downTwo.replanBlocked, undefined)
    assert.ok(reads.includes(101) && reads.includes(103), 'both completed upstreams were actually read')
    assert.equal(firstResult.replans.length, 1)
    assert.equal(secondResult.replans.length, 1)
    assert.equal(intakeStore.getTakeover(refs[100]).replans.length, 2)
  }
})

test('concurrent capacity completion syncs backfill both independent dependents once without any extra tick', async () => {
  for (const order of [[101, 103], [103, 101]]) {
  const { root, space, intakeStore, listSpaces, workspaceRegistry } = setup()
  const refs = refsOf(100, 101, 102, 103, 104)
  const issues = new Map([
    [refs[100].key, issueFor(refs[100], { title: '迭代 A', subIssues: [refs[101], refs[102], refs[103], refs[104]].map(ref => ({ ...ref, state: 'OPEN' })) })],
    [refs[101].key, issueFor(refs[101], { title: '上游一' })],
    [refs[102].key, issueFor(refs[102], { title: '下游一', blockedBy: [{ ...refs[101], state: 'OPEN' }], blockedByTotal: 1 })],
    [refs[103].key, issueFor(refs[103], { title: '上游二' })],
    [refs[104].key, issueFor(refs[104], { title: '下游二', blockedBy: [{ ...refs[103], state: 'OPEN' }], blockedByTotal: 1 })],
  ])
  const readIssue = reader(issues)
  const executionStore = openExecutionStore(path.join(root, 'executions.json'))
  await executeTakeover({ listSpaces, workspaceRegistry, intakeStore, readIssue, agent: fakeAgent('接管 acme-org/service-alpha#100 并开工'), reference: 'acme-org/service-alpha#100' })
  for (const number of [101, 103]) {
    const acquired = executionStore.acquireSeat({ space, intake: intakeStore.getTakeover(refs[number]), slot: { slotId: `slot-${number}`, status: 'granted', spaceId: space.id, issueKey: refs[number].key } })
    executionStore.update(acquired.record.id, next => {
      bindSession(next, `sess-${number}`)
      next.deliveries.push({ id: 'delivery-1', sessionId: `sess-${number}`, requestedAt: 't', acceptedAt: 't', userSeq: 2, turn: 1, endSeq: null, endKind: null, status: 'accepted', error: null, iteration: { iterationKey: refs[100].key, revision: 1 } })
      next.seats.at(-1).deliveryId = 'delivery-1'
    })
    Object.assign(issues.get(refs[number].key), { state: 'CLOSED', stateReason: 'COMPLETED', closedAt: '2026-12-22T00:00:00Z' })
  }
  const dispatched = []
  const native = makeNative({ sessionIds: ['sess-101', 'sess-103'] })
  const deps = {
    store: { listSpaces, getSpace: id => (id === space.id ? space : null), isRemovedSpace: () => false },
    intakeStore, executionStore, offlineStore: null, nativeServices: () => native,
  }
  const { capacityService } = createCapacityService({ get: () => null }, deps, {
    capacity: 4, capacityReadIssue: readIssue,
    capacityResolveSpace: record => ({ ...space, repo: { repoKey: record.repoKey } }),
    capacitySpaceLifecycle: spaceId => spaceId === space.id ? (space.lifecycle?.state ?? 'active') : null,
    capacityDispatchOverride: async ({ intake, slot }) => {
      dispatched.push(`${intake.repoKey}#${intake.number}`)
      const result = executionStore.acquireSeat({ space, intake, slot })
      executionStore.update(result.record.id, next => bindSession(next, `sess-${intake.number}`))
      return { sessionId: `sess-${intake.number}`, seats: result.record.seats }
    },
  })
  // Only the real completion events, no explicit tick/query: both callers await
  // their queued recheck and then backfill from the latest plan.
  const outcomes = await Promise.all(order.map(number => capacityService.syncIssue(refs[number].repoKey, number)))
  assert.equal(outcomes.every(outcome => outcome.released), true)
  assert.deepEqual([...dispatched].sort(), [refs[102].key, refs[104].key].sort())
  assert.equal(new Set(dispatched).size, 2)
  const items = intakeStore.getTakeover(refs[100]).plan.items
  assert.equal(items.find(item => item.number === 102).queue.ready, true)
  assert.equal(items.find(item => item.number === 104).queue.ready, true)
  assert.equal(executionStore.list().filter(record => record.number === 102).length, 1)
  assert.equal(executionStore.list().filter(record => record.number === 104).length, 1)
  // A duplicate completion event for an already-open ready item is a no-op.
  await capacityService.syncIssue(refs[101].repoKey, 101)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(dispatched.length, 2)
  }
})

test('the actual registered plugin entry recovers missed completions after restart and fills authorized work without tick or query', async () => {
  const f = await fixture({ capacity: 2 })
  fs.writeFileSync(path.join(f.base.root, 'spaces.json'), JSON.stringify({ version: 1, spaces: [f.base.space], removals: {} }))
  const upstream = f.issues.get(f.refs[101].key)
  f.issues.set(f.refs[101].key, issueFor(f.refs[101], { title: upstream.title, body: upstream.body, bodyExcerpt: upstream.body, state: 'CLOSED', stateReason: 'COMPLETED', closedAt: '2026-12-22T00:00:00Z' }))
  const restartedExecutions = openExecutionStore(path.join(f.base.root, 'executions.json'))
  const replansBeforeStartup = openIntakeStore(f.base.file).getTakeover(f.refs[100]).replans.length
  const native = makeNative()
  const sourceEvents = await fakeAgent('接管 acme-org/service-alpha#100 并开工').session.readEvents()
  sourceEvents.push({ type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } })
  const executionEvents = native.sessionController.events
  native.sessionController.events = request => request.address.sessionId === 'session-main-1'
    ? { records: sourceEvents.map(event => ({ type: 'event', event })), hasMore: false, cursor: 3 }
    : executionEvents(request)
  openStartAuthorizationStore({ filePath: path.join(f.base.root, 'start-authorization.json') }).setMode({ scope: 'global' }, 'full')
  const noop = () => {}
  let lifecycleTool
  const stubs = {
    tools: { register: def => { if (def.name === 'hive_lifecycle') lifecycleTool = def } }, logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: {}, sessionController: native.sessionController, sessions: {}, agents: native.agents,
    permissionPresets: {}, llm: {}, jobs: native.jobs, subagents: native.subagents,
    commands: { register: noop }, userQuestions: {},
  }
  const effects = []
  const ctx = {
    get: name => stubs[name], on: noop, emit: noop,
    effect: fn => { effects.push(fn); return noop },
    reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  const dispatched = []
  let resolveAll
  const allDispatched = new Promise(resolve => { resolveAll = resolve })
  const config = {
    stateDir: f.base.root, capacity: 2, capacityExecutionStore: restartedExecutions,
    capacityReadIssue: f.readIssue,
    capacityResolveSpace: record => ({ ...f.base.space, repo: { repoKey: record.repoKey } }),
    capacityDispatchOverride: async ({ intake, slot }) => {
      dispatched.push(`${intake.repoKey}#${intake.number}`)
      const result = restartedExecutions.acquireSeat({ space: f.base.space, intake, slot })
      restartedExecutions.update(result.record.id, next => {
        bindSession(next, `sess-${intake.number}`)
        next.seats.at(-1).status = 'held'
      })
      if (dispatched.length === 2) resolveAll()
      return { sessionId: `sess-${intake.number}`, seats: restartedExecutions.getById(result.record.id).seats }
    },
  }
  const staged = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-101-entry-'))
  try {
    fs.cpSync(fileURLToPath(new URL('../../plugin/dsh-ghost-hive', import.meta.url)), path.join(staged, 'plugin'), { recursive: true })
    fs.symlinkSync('/Applications/Ghost DSH Station.app/Contents/Resources/node_modules', path.join(staged, 'node_modules'), 'dir')
    const { apply } = await import(pathToFileURL(path.join(staged, 'plugin', 'index.js')).href)
    const { hiveRemote } = apply(ctx, config)
    await waitForReconciliation(lifecycleTool)
    await hiveRemote.changeScheduling('resume', await hiveRemote.schedulingStatus(), true)
    await Promise.race([allDispatched, new Promise((_, reject) => setTimeout(() => reject(new Error('startup recovery did not dispatch within timeout')), 3000))])
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.deepEqual(dispatched, [f.refs[103].key, f.refs[102].key])
    const restartedIntake = openIntakeStore(f.base.file)
    const restartedDown = restartedIntake.getTakeover(f.refs[100]).plan.items.find(item => item.key === f.refs[102].key)
    assert.equal(restartedDown.replanBlocked, undefined)
    assert.equal(restartedDown.queue.ready, true)
    assert.equal(restartedDown.requirementRevision, 1)
    assert.equal(restartedIntake.getTakeover(f.refs[100]).replans.length, replansBeforeStartup + 1, 'only the missed completion adds one replan record')
    assert.equal(restartedExecutions.list().filter(record => record.number === 102).length, 1)
    assert.equal(restartedExecutions.list().filter(record => record.number === 103).length, 1)
    assert.equal(restartedExecutions.list().filter(record => record.number === 101).length, 1)
  } finally {
    for (const fn of effects.reverse()) { try { fn() } catch {} }
    fs.rmSync(staged, { recursive: true, force: true })
  }
})
