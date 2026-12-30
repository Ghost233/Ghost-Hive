// T43c board native stop/continue unit tests.
// Race and receipt discipline with a scripted loopback sessionController:
//  - same-instant duplicate clicks deliver exactly once (persisted gate key);
//  - explicit native rejection is honest (not continued, gate unconsumed,
//    one retry with a fresh attempt);
//  - a lost receipt is reconciled read-only (queued/delivered) and NEVER
//    re-sent; unreadable native state produces no delivery at all;
//  - a consumed gate and unlatched gates never deliver;
//  - stop verifies the cancel receipt + real quiescence, never treats an
//    error as success, withdraws ONLY this record's queued Hive requests and
//    persists a durable gate for a queueing/not-yet-queued task.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { HiveRemoteService } from '../plugin/dsh-ghost-hive/lib/service.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { BOARD_CONTINUE_PREFIX, gateStampOf, stopManagedIssue, continueManagedIssue } from '../plugin/dsh-ghost-hive/lib/board-control.js'
import { syncExecution } from '../plugin/dsh-ghost-hive/lib/execution.js'
import { buildBoardSnapshot } from '../plugin/dsh-ghost-hive/lib/board.js'

const REPO_KEY = 'github.com/acme-org/service'
const ISSUE_KEY = REPO_KEY + '#7'
const GATE = { active: true, reason: 'stopped', untilSeq: null, updatedAt: '2026-12-22T00:00:00.000Z' }

function tmpStore() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-board-control-'))
  return openExecutionStore(path.join(root, 'executions.json'))
}
function spaceOf() { return { id: 'space-1', name: 'Space', multiRepoMode: false } }
function intakeOf(overrides = {}) {
  return {
    spaceId: 'space-1', repoKey: REPO_KEY, number: 7, issueKey: ISSUE_KEY, title: 'issue',
    url: 'https://github.com/acme-org/service/issues/7', issueState: 'OPEN',
    startIntent: { requested: true }, ...overrides,
  }
}
function slotOf() {
  return { slotId: 'slot-1', status: 'granted', spaceId: 'space-1', issueKey: ISSUE_KEY, resources: [], expiresAt: null }
}
function intakeStoreOf(intake) {
  return { listTakeovers: () => [intake] }
}

/** Seed one managed record with verified session lineage. */
function seedRecord(store, { gate = null, deliveries = [], boardContinue = undefined } = {}) {
  const { record } = store.acquireSeat({ space: spaceOf(), intake: intakeOf(), slot: slotOf() })
  return store.update(record.id, next => {
    next.sessionId = 'session-7'
    next.originalSessionId = 'session-7'
    next.worktreePath = '/tmp/wt-7'
    next.sessions.push({ sessionId: 'session-7', openedAt: '2026-12-22T00:00:00.000Z', reason: 'initial', replaces: null, verifiedAt: '2026-12-22T00:00:02.000Z', workspaceId: 'ws-7' })
    next.deliveries.push(...deliveries)
    if (gate) next.manualGate = gate
    if (boardContinue !== undefined) next.boardContinue = boardContinue
  })
}

function observedStopDelivery(id = 'd-1') {
  return { id, sessionId: 'session-7', requestedAt: '2026-12-22T00:00:00.000Z', acceptedAt: '2026-12-22T00:00:01.000Z', userSeq: 2, turn: 1, endSeq: 3, endKind: 'stopped', status: 'observed', error: null }
}
function stoppedHiveTurnEvents() {
  return [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { content: [{ type: 'text', text: '[HIVE-DISPATCH issue=' + ISSUE_KEY + '] 开工' }], source: { kind: 'user', rpcId: 'd-1' } } },
    { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'stopped' } } },
  ]
}

/** Scripted loopback native session controller. */
function fakeNative({ events = [], queue = [], cancelImpl = null, promptImpl = null, eventsError = false, stateError = false } = {}) {
  const calls = { cancel: [], prompt: [], updateQueue: [], state: 0, eventsCalls: 0 }
  const liveEvents = [...events]
  const liveQueue = queue.map((item, index) => (typeof item === 'string' ? { id: 'q' + index, rpcId: item } : item))
  const controller = {
    calls, liveEvents, liveQueue,
    async cancel({ sessionId }) {
      calls.cancel.push(sessionId)
      if (cancelImpl) return cancelImpl()
      return { ok: true }
    },
    async prompt({ requestId, sessionId, content }) {
      calls.prompt.push({ requestId, sessionId, text: content?.[0]?.text })
      if (promptImpl) return promptImpl({ requestId, content, liveEvents, liveQueue })
      const seq = 100 + calls.prompt.length * 10
      liveEvents.push(
        { type: 'turn/start', seq, data: { turn: 9 } },
        { type: 'user/message', seq: seq + 1, data: { content, source: { kind: 'user', rpcId: requestId } } },
        { type: 'turn/end', seq: seq + 2, data: { turn: 9, reason: { kind: 'completed' } } },
      )
      return { accepted: true }
    },
    async updateQueue({ itemId, action }) {
      calls.updateQueue.push({ itemId, action })
      const index = liveQueue.findIndex(item => item.id === itemId)
      if (index >= 0 && action?.kind === 'remove') liveQueue.splice(index, 1)
      return { accepted: true }
    },
    async state() { calls.state += 1; if (stateError) throw new Error('state unreadable'); return { queue: [...liveQueue], running: false, active: true } },
    async events() { calls.eventsCalls += 1; if (eventsError) throw new Error('events unreadable'); return { records: liveEvents.map(event => ({ type: 'event', event })), hasMore: false } },
    async list() { return { items: [{ sessionId: 'session-7', running: false, cwd: '/tmp/wt-7' }] } },
  }
  return controller
}

const noAgents = { get: () => null }
const noSubagents = { waitForTreeWork: async () => false }
const immediate = () => Promise.resolve()

test('formal cancellation stops the managed session, releases its seat and rejects later continue', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-cancel-control-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const executionStore = openExecutionStore(path.join(root, 'executions.json'))
  const intakeStore = openIntakeStore(path.join(root, 'intakes.json'))
  const remote = { host: 'github.com', owner: 'acme-org', repo: 'service' }
  const space = { ...spaceOf(), repo: { remote, workspacePath: root, workspaceId: 'ws-7' } }
  const target = { spaceId: space.id, repoKey: REPO_KEY, number: 7 }
  intakeStore.takeOver({ space, ref: { ...remote, ...target, key: ISSUE_KEY }, sessionId: 'manager', startRequested: true,
    issue: { title: 'issue', url: intakeOf().url, state: 'OPEN' } })
  const record = seedRecord(executionStore, { deliveries: [observedStopDelivery()] })
  executionStore.update(record.id, next => { next.seats.at(-1).deliveryId = 'd-1' })
  const agents = { get: id => ({ id, status: 'idle', whenIdle: immediate }) }
  const native = fakeNative({ events: stoppedHiveTurnEvents() })
  const service = Object.assign(Object.create(HiveRemoteService.prototype), {
    executionStore, intakeStore, store: { getSpace: () => space },
    nativeServices: () => ({ sessionController: native, agents, subagents: noSubagents }),
  })
  const first = await service.cancelIssues({ targets: [target], confirmed: true })
  assert.equal(first.items[0].status, 'blocked')
  assert.equal(executionStore.getByIssue(REPO_KEY, 7).seats.at(-1).status, 'held')
  assert.equal(intakeStore.getTakeover(target).scope, undefined)
  native.list = async () => ({ items: [{ sessionId: 'session-7', running: false, agentAvailable: true, cwd: '/tmp/wt-7' }] })
  const result = await service.cancelIssues({ targets: [target], confirmed: true })
  assert.equal(result.items[0].status, 'cancelled', result.items[0].reason)
  assert.deepEqual(native.calls.cancel, ['session-7', 'session-7'])
  assert.equal(executionStore.getByIssue(REPO_KEY, 7).seats.at(-1).status, 'released')
  const resumed = await continueManagedIssue({ ...continueDeps(executionStore, native), intakeStore })
  assert.equal(resumed.continued, false)
  assert.equal(native.calls.prompt.length, 0)
})


function continueDeps(store, native, { intake = intakeOf(), settleTimeoutMs = 500, afterSettled = null } = {}) {
  return {
    executionStore: store, intakeStore: intakeStoreOf(intake), sessionController: native,
    agents: noAgents, subagents: noSubagents,
    repoKey: REPO_KEY, number: 7, settleTimeoutMs, sleep: immediate, afterSettled,
  }
}

test('continue: same-instant Promise.all double click delivers exactly once via the persisted gate key', async () => {
  const store = tmpStore()
  seedRecord(store, { gate: { ...GATE }, deliveries: [observedStopDelivery()] })
  const native = fakeNative({ events: stoppedHiveTurnEvents() })
  const deps = continueDeps(store, native)
  const [first, second] = await Promise.all([continueManagedIssue(deps), continueManagedIssue(deps)])
  assert.equal(native.calls.prompt.length, 1)
  const delivered = first.continued === true ? first : second
  const duplicate = first.continued === true ? second : first
  assert.equal(delivered.status, 'requested')
  assert.equal(delivered.requestId.startsWith(BOARD_CONTINUE_PREFIX + ISSUE_KEY + ':'), true)
  assert.equal(duplicate.duplicate, true)
  assert.equal(duplicate.continued, false)
  assert.equal(duplicate.requestId, delivered.requestId)
  await new Promise(resolve => setTimeout(resolve, 30))
})

test('continue: explicit native rejection is honest, gate unconsumed, one retry with a fresh attempt', async () => {
  const store = tmpStore()
  seedRecord(store, { gate: { ...GATE }, deliveries: [observedStopDelivery()] })
  let reject = true
  const native = fakeNative({
    events: stoppedHiveTurnEvents(),
    promptImpl: ({ requestId, content, liveEvents }) => {
      if (reject) return { accepted: false, reason: 'session busy' }
      const seq = 200
      liveEvents.push(
        { type: 'turn/start', seq, data: { turn: 9 } },
        { type: 'user/message', seq: seq + 1, data: { content, source: { kind: 'user', rpcId: requestId } } },
        { type: 'turn/end', seq: seq + 2, data: { turn: 9, reason: { kind: 'completed' } } },
      )
      return { accepted: true }
    },
  })
  const deps = continueDeps(store, native)
  const rejected = await continueManagedIssue(deps)
  assert.equal(rejected.continued, false)
  assert.equal(rejected.status, 'rejected')
  assert.match(rejected.reason, /未继续/)
  const recordAfterReject = store.getByIssue(REPO_KEY, 7)
  assert.equal(recordAfterReject.manualGate.active, true, 'gate must stay unconsumed')
  reject = false
  const retried = await continueManagedIssue(deps)
  assert.equal(retried.continued, true)
  assert.notEqual(retried.requestId, rejected.requestId, 'retry is a fresh attempt key')
  assert.equal(native.calls.prompt.length, 2)
  const persistedRetry = store.getByIssue(REPO_KEY, 7).boardContinue
  assert.equal(persistedRetry.requestId, retried.requestId)
  assert.ok(['requested', 'settled'].includes(persistedRetry.status), 'retry is persisted; the follower may already have settled it')
})

test('continue: lost receipt reconciled read-only (queued), duplicate never re-sends', async () => {
  const store = tmpStore()
  seedRecord(store, { gate: { ...GATE }, deliveries: [observedStopDelivery()] })
  const native = fakeNative({
    events: stoppedHiveTurnEvents(),
    promptImpl: ({ requestId, content, liveEvents, liveQueue }) => {
      // The native write landed but the receipt was lost: the request is in
      // the queue and the log shows it delivered with an open turn.
      const seq = 300
      liveQueue.push({ id: 'q-lost', rpcId: requestId })
      liveEvents.push(
        { type: 'turn/start', seq, data: { turn: 9 } },
        { type: 'user/message', seq: seq + 1, data: { content, source: { kind: 'user', rpcId: requestId } } },
      )
      throw new Error('receipt lost')
    },
  })
  const deps = continueDeps(store, native)
  const first = await continueManagedIssue(deps)
  assert.equal(first.continued, true)
  assert.equal(first.status, 'requested')
  assert.equal(native.calls.prompt.length, 1)
  const duplicate = await continueManagedIssue(deps)
  assert.equal(duplicate.duplicate, true)
  assert.equal(native.calls.prompt.length, 1, 'duplicate click must never re-send')
  await new Promise(resolve => setTimeout(resolve, 30))
})

test('continue: missing acknowledgement stays unknown, a later exact receipt never re-sends', async () => {
  const store = tmpStore()
  seedRecord(store, { gate: { ...GATE }, deliveries: [observedStopDelivery()] })
  const native = fakeNative({ events: stoppedHiveTurnEvents(), promptImpl: () => undefined })
  const deps = continueDeps(store, native)
  const first = await continueManagedIssue(deps)
  assert.equal(first.continued, false)
  assert.equal(first.status, 'unknown')
  native.liveQueue.push({ id: 'late-queue-item', rpcId: first.requestId })
  const retry = await continueManagedIssue(deps)
  assert.equal(retry.duplicate, true)
  assert.equal(retry.status, 'requested')
  assert.equal(native.calls.prompt.length, 1)
})

test('continue: unreadable native queue/log produces no delivery and no persistence', async () => {
  const store = tmpStore()
  seedRecord(store, { gate: { ...GATE }, deliveries: [observedStopDelivery()] })
  const native = fakeNative({ events: stoppedHiveTurnEvents(), eventsError: true, stateError: true })
  const result = await continueManagedIssue(continueDeps(store, native))
  assert.equal(result.continued, false)
  assert.equal(result.status, 'unverifiable')
  assert.equal(native.calls.prompt.length, 0)
  assert.equal(store.getByIssue(REPO_KEY, 7).boardContinue, undefined)
})

test('continue: unlatched gate or revoked work order never delivers', async () => {
  const store = tmpStore()
  seedRecord(store, { gate: { active: false, reason: null, untilSeq: null, updatedAt: '2026-12-22T00:00:00.000Z' }, deliveries: [observedStopDelivery()] })
  const native = fakeNative({ events: stoppedHiveTurnEvents() })
  const notHeld = await continueManagedIssue(continueDeps(store, native))
  assert.equal(notHeld.continued, false)
  assert.equal(notHeld.status, 'not-held')
  const store2 = tmpStore()
  seedRecord(store2, { gate: { ...GATE }, deliveries: [observedStopDelivery()] })
  const native2 = fakeNative({ events: stoppedHiveTurnEvents() })
  const closed = await continueManagedIssue(continueDeps(store2, native2, { intake: intakeOf({ issueState: 'CLOSED' }) }))
  assert.equal(closed.continued, false)
  assert.equal(closed.status, 'refused')
  assert.equal(native.calls.prompt.length + native2.calls.prompt.length, 0)
})

test('continue: a consumed gate (settled) never delivers again', async () => {
  const store = tmpStore()
  const gate = { ...GATE }
  seedRecord(store, {
    gate, deliveries: [observedStopDelivery()],
    boardContinue: { gateStamp: gateStampOf(gate), requestId: BOARD_CONTINUE_PREFIX + ISSUE_KEY + ':' + gateStampOf(gate) + ':1', attempt: 1, status: 'settled', at: '2026-12-22T00:05:00.000Z', updatedAt: '2026-12-22T00:05:00.000Z' },
  })
  const native = fakeNative({ events: stoppedHiveTurnEvents() })
  const result = await continueManagedIssue(continueDeps(store, native))
  assert.equal(result.continued, false)
  assert.equal(result.status, 'consumed')
  assert.equal(native.calls.prompt.length, 0)
})

test('stop: a native cancel error still records the intent but never claims the round stopped', async () => {
  const store = tmpStore()
  seedRecord(store, { deliveries: [observedStopDelivery()] })
  const native = fakeNative({ events: stoppedHiveTurnEvents(), cancelImpl: () => { throw new Error('cancel failed') } })
  const result = await stopManagedIssue({ executionStore: store, intakeStore: intakeStoreOf(intakeOf()), sessionController: native, agents: noAgents, subagents: noSubagents, repoKey: REPO_KEY, number: 7 })
  assert.equal(result.stopped, true, 'the explicit stop intent is recorded before the cancel')
  assert.equal(result.cancelled, false)
  assert.equal(result.quiescence, 'unverifiable')
  assert.match(result.quiescenceNote, /回执异常/)
  const persisted = store.getByIssue(REPO_KEY, 7)
  assert.equal(persisted.manualGate.active, true, 'the durable gate latches with the intent')
  assert.equal(persisted.boardStop.status, 'requested')
})

test('stop: a round still open after cancel stays 留待核实 and keeps the seat', async () => {
  const store = tmpStore()
  const record = seedRecord(store, { deliveries: [observedStopDelivery()] })
  store.update(record.id, next => { next.seats.at(-1).status = 'held' })
  const openTurn = [
    { type: 'turn/start', seq: 50, data: { turn: 3 } },
    { type: 'user/message', seq: 51, data: { content: [{ type: 'text', text: 'working' }], source: { kind: 'user', rpcId: 'd-1' } } },
  ]
  const native = fakeNative({ events: openTurn })
  const result = await stopManagedIssue({
    executionStore: store, intakeStore: intakeStoreOf(intakeOf()), sessionController: native,
    agents: noAgents, subagents: noSubagents, repoKey: REPO_KEY, number: 7,
    quiescenceTimeoutMs: 250, sleep: immediate,
  })
  assert.equal(result.stopped, true, 'stop intent is recorded')
  assert.equal(result.quiescence, 'pending', 'real settling is still pending on evidence')
  assert.equal(result.seat, 'held')
  assert.equal(store.getByIssue(REPO_KEY, 7).manualGate.active, true)
})

test('stop: queueing task latches a durable gate and withdraws ONLY this record\'s queued Hive request', async () => {
  const store = tmpStore()
  seedRecord(store, {
    deliveries: [
      observedStopDelivery('d-1'),
      { id: 'd-2', sessionId: 'session-7', requestedAt: '2026-12-22T00:00:02.000Z', acceptedAt: '2026-12-22T00:00:03.000Z', userSeq: null, turn: null, endSeq: null, endKind: null, status: 'accepted', error: null },
    ],
  })
  const native = fakeNative({ events: stoppedHiveTurnEvents(), queue: ['d-2', 'other-session-request'] })
  const result = await stopManagedIssue({ executionStore: store, intakeStore: intakeStoreOf(intakeOf()), sessionController: native, agents: noAgents, subagents: noSubagents, repoKey: REPO_KEY, number: 7 })
  assert.equal(result.stopped, true)
  assert.equal(result.quiescence, 'settled')
  assert.equal(result.manualGate.active, true, 'a queueing stop persists the durable manual gate with the intent')
  assert.equal(result.manualGate.reason, 'stopped')
  assert.deepEqual(result.withdrawn, ['d-2'])
  const persisted = store.getByIssue(REPO_KEY, 7)
  assert.equal(persisted.deliveries.find(delivery => delivery.id === 'd-2').status, 'rejected')
  assert.equal(native.liveQueue.some(item => item.rpcId === 'other-session-request'), true, 'other sessions are never touched')
})

test('stop: a round that really ran latches stopped via the production sync', async () => {
  const store = tmpStore()
  seedRecord(store, { deliveries: [observedStopDelivery()] })
  const native = fakeNative({ events: stoppedHiveTurnEvents() })
  const result = await stopManagedIssue({ executionStore: store, intakeStore: intakeStoreOf(intakeOf()), sessionController: native, agents: noAgents, subagents: noSubagents, repoKey: REPO_KEY, number: 7 })
  assert.equal(result.stopped, true)
  assert.deepEqual(native.calls.cancel, ['session-7'])
  assert.equal(result.manualGate.active, true)
  assert.equal(result.manualGate.reason, 'stopped')
})


test('stop: a queued old board continue is withdrawn exactly, other user messages preserved, and its late turn cannot clear the stop', async () => {
  const store = tmpStore()
  const gate = { ...GATE }
  const K1 = BOARD_CONTINUE_PREFIX + ISSUE_KEY + ':' + gateStampOf(gate) + ':1'
  seedRecord(store, {
    gate, deliveries: [observedStopDelivery()],
    boardContinue: { gateStamp: gateStampOf(gate), requestId: K1, attempt: 1, status: 'requested', at: '2026-12-22T00:04:00.000Z', updatedAt: '2026-12-22T00:04:00.000Z' },
  })
  const native = fakeNative({ events: stoppedHiveTurnEvents(), queue: [K1, 'user-queued-question'] })
  const result = await stopManagedIssue({ executionStore: store, intakeStore: intakeStoreOf(intakeOf()), sessionController: native, agents: noAgents, subagents: noSubagents, repoKey: REPO_KEY, number: 7 })
  assert.equal(result.stopped, true)
  assert.equal(result.boardContinueOutcome, 'withdrawn')
  assert.deepEqual(result.withdrawn, [K1])
  assert.equal(native.liveQueue.some(item => item.rpcId === 'user-queued-question'), true, 'other users\' queued messages are preserved')
  const persisted = store.getByIssue(REPO_KEY, 7)
  assert.equal(persisted.boardContinue.status, 'withdrawn')
  assert.deepEqual(persisted.boardContinueInvalidated, [K1])
  assert.equal(persisted.manualGate.active, true)
  // The withdrawn key arrives LATE in the log: the fold must treat it as a
  // stale automatic instruction and keep the gate latched.
  native.liveEvents.push(
    { type: 'turn/start', seq: 400, data: { turn: 9 } },
    { type: 'user/message', seq: 401, data: { content: [{ type: 'text', text: '继续' }], source: { kind: 'user', rpcId: K1 } } },
    { type: 'turn/end', seq: 402, data: { turn: 9, reason: { kind: 'completed' } } },
  )
  await syncExecution({ executionStore: store, executionId: persisted.id, sessionController: native, agents: noAgents, subagents: noSubagents })
  assert.equal(store.getByIssue(REPO_KEY, 7).manualGate.active, true, 'a late old-continue turn never clears the new stop')
})

test('stop: a claimed old board continue keeps the gate latched; only a fresh explicit continue lifts it', async () => {
  const store = tmpStore()
  const gate = { ...GATE }
  const K1 = BOARD_CONTINUE_PREFIX + ISSUE_KEY + ':' + gateStampOf(gate) + ':1'
  seedRecord(store, {
    gate, deliveries: [observedStopDelivery()],
    boardContinue: { gateStamp: gateStampOf(gate), requestId: K1, attempt: 1, status: 'requested', at: '2026-12-22T00:04:00.000Z', updatedAt: '2026-12-22T00:04:00.000Z' },
  })
  // K1 was delivered and its round is still OPEN (claimed by the host).
  const openContinue = [
    ...stoppedHiveTurnEvents(),
    { type: 'turn/start', seq: 400, data: { turn: 9 } },
    { type: 'user/message', seq: 401, data: { content: [{ type: 'text', text: '继续' }], source: { kind: 'user', rpcId: K1 } } },
  ]
  const native = fakeNative({ events: openContinue })
  const result = await stopManagedIssue({
    executionStore: store, intakeStore: intakeStoreOf(intakeOf()), sessionController: native,
    agents: noAgents, subagents: noSubagents, repoKey: REPO_KEY, number: 7,
    quiescenceTimeoutMs: 250, sleep: immediate,
  })
  assert.equal(result.stopped, true)
  assert.equal(result.boardContinueOutcome, 'claimed', 'a delivered continue cannot be withdrawn')
  assert.equal(result.quiescence, 'pending')
  // The claimed round completes LATE: its completed turn must NOT clear the
  // gate, because the key was invalidated by the explicit stop.
  native.liveEvents.push({ type: 'turn/end', seq: 402, data: { turn: 9, reason: { kind: 'completed' } } })
  let persisted = store.getByIssue(REPO_KEY, 7)
  await syncExecution({ executionStore: store, executionId: persisted.id, sessionController: native, agents: noAgents, subagents: noSubagents })
  persisted = store.getByIssue(REPO_KEY, 7)
  assert.equal(persisted.manualGate.active, true, 'the late claimed continue never clears the stop')
  // Only a genuine fresh explicit continue lifts THIS stop, with a new key.
  const continued = await continueManagedIssue(continueDeps(store, native))
  assert.equal(continued.continued, true)
  assert.notEqual(continued.requestId, K1, 'fresh continue carries a new attempt key')
  const after = store.getByIssue(REPO_KEY, 7)
  await syncExecution({ executionStore: store, executionId: after.id, sessionController: native, agents: noAgents, subagents: noSubagents })
  assert.equal(store.getByIssue(REPO_KEY, 7).manualGate.active, false, 'the fresh explicit continue lifts the gate once')
})

test('stop: a session re-bound while waiting for the control lock is refused before any cancel', async () => {
  const store = tmpStore()
  seedRecord(store, { deliveries: [observedStopDelivery()] })
  const native = fakeNative({ events: stoppedHiveTurnEvents() })
  native.list = async () => ({ items: [{ sessionId: 'session-7', running: false, cwd: '/somewhere/else' }] })
  const result = await stopManagedIssue({ executionStore: store, intakeStore: intakeStoreOf(intakeOf()), sessionController: native, agents: noAgents, subagents: noSubagents, repoKey: REPO_KEY, number: 7 })
  assert.equal(result.stopped, false)
  assert.equal(result.status, 'refused')
  assert.deepEqual(native.calls.cancel, [], 'no cancel against a re-bound session')
  const persisted = store.getByIssue(REPO_KEY, 7)
  assert.equal(persisted.boardStop, undefined)
  assert.ok(!persisted.manualGate)
})

test('board rows expose the T43c control evidence (sessionId, seat, manualGate) read-only', () => {
  const intakes = [{
    spaceId: 'space-1', spaceName: 'Space', repoKey: REPO_KEY, host: 'github.com', owner: 'acme-org', repo: 'service', number: 7,
    title: 'issue', url: 'https://github.com/acme-org/service/issues/7', issueState: 'OPEN',
    takeover: { takenOverAt: '2026-12-22T00:00:00.000Z', sessionId: 'main' },
  }]
  const executions = [{
    id: 'ex-1', issueKey: ISSUE_KEY, repoKey: REPO_KEY, number: 7, spaceId: 'space-1', sessionId: 'session-7',
    createdAt: '2026-12-22T00:00:00.000Z', status: 'settled', worktreePath: null, branch: null, sessions: [],
    seats: [{ acquiredAt: '2026-12-22T00:00:00.000Z', releasedAt: '2026-12-22T00:10:00.000Z', status: 'released', deliveryId: 'd-1' }],
    deliveries: [{ id: 'd-1', sessionId: 'session-7', status: 'observed', userSeq: 2, endSeq: 3, endKind: 'stopped' }],
    manualGate: { active: true, reason: 'stopped', untilSeq: null, updatedAt: '2026-12-22T00:05:00.000Z' },
  }]
  const snapshot = buildBoardSnapshot({ spaces: [{ id: 'space-1', name: 'Space', multiRepoMode: false }], intakes, executions, sessionStates: new Map(), nowMs: Date.parse('2026-12-22T01:00:00.000Z') })
  const row = snapshot.rows.find(item => item.key === ISSUE_KEY)
  assert.equal(row.sessionId, 'session-7')
  assert.equal(row.seat, 'released')
  assert.equal(row.manualGate.active, true)
  assert.equal(row.manualGate.reason, 'stopped')
})
