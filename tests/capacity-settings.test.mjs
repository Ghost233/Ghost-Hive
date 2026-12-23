import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openCapacitySettings, DEFAULT_CAPACITY } from '../plugin/dsh-ghost-hive/lib/capacity-settings.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { createCapacityService, createCapacityGate, composeCapacityBeforePrompt } from '../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { dispatchIssueExecution } from '../plugin/dsh-ghost-hive/lib/execution.js'

const REPO = 'github.com/acme-org/service-alpha'

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-capacity-settings-'))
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

function makeDispatch(store, calls) {
  const space = { id: 'space-a', name: '工作' }
  async function dispatch({ intake, slot, deliveryId }) {
    calls.push(intake.repoKey + '#' + intake.number)
    const { record } = store.acquireSeat({ space, intake, slot })
    store.update(record.id, next => {
      next.deliveries.push({ id: deliveryId, sessionId: 'session-' + intake.number, requestedAt: new Date().toISOString(), acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, status: 'accepted', error: null })
      next.seats.at(-1).deliveryId = deliveryId
    })
    return { ...store.getById(record.id), sessionId: 'session-' + intake.number }
  }
  return dispatch
}

function heldCount(store) {
  return store.list().filter(record => record.seats.at(-1)?.status === 'held').length
}

test('settings default falls back to the initial capacity and persists across reopen', (t) => {
  const dir = tempDir(t)
  const file = path.join(dir, 'capacity.json')
  const first = openCapacitySettings({ filePath: file })
  assert.equal(first.defaultCapacity(), DEFAULT_CAPACITY)
  assert.equal(first.setDefaultCapacity(15), 15)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).defaultCapacity, 15)
  const reopened = openCapacitySettings({ filePath: file })
  assert.equal(reopened.defaultCapacity(), 15)
})

test('the temporary override is per-run only; the global pause persists across reopen', (t) => {
  const dir = tempDir(t)
  const file = path.join(dir, 'capacity.json')
  const settings = openCapacitySettings({ filePath: file })
  settings.setDefaultCapacity(10)
  settings.setOverrideCapacity(5)
  settings.setPaused(true)
  assert.equal(settings.effectiveCapacity(), 0)
  assert.equal(settings.configuredCapacity(), 5)
  // The pause is durable (Q91/Q92)...
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).paused, true)
  const reopened = openCapacitySettings({ filePath: file })
  assert.equal(reopened.paused(), true)
  assert.equal(reopened.effectiveCapacity(), 0)
  // ...while the temporary override is discarded on restart.
  assert.equal(reopened.overrideCapacity(), null)
  assert.equal(reopened.configuredCapacity(), 10)
  // An explicit resume lifts the persisted pause.
  reopened.setPaused(false)
  assert.equal(reopened.paused(), false)
  assert.equal(reopened.effectiveCapacity(), 10)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).paused, false)
})

test('a failed persist keeps the previous default everywhere (atomic write-then-commit)', (t) => {
  const dir = tempDir(t)
  const file = path.join(dir, 'capacity.json')
  const settings = openCapacitySettings({ filePath: file })
  settings.setDefaultCapacity(10)
  // Simulate a real unwritable state: make the directory read-only AFTER the
  // file exists. The temp-file write must fail and nothing may change.
  fs.chmodSync(dir, 0o500)
  try {
    assert.throws(() => settings.setDefaultCapacity(7))
    // In-memory state, the durable file and every derived limit stay at 10.
    assert.equal(settings.defaultCapacity(), 10)
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).defaultCapacity, 10)
    assert.equal(settings.effectiveCapacity(), 10)
    assert.ok(!fs.existsSync(file + '.tmp-' + process.pid))
  } finally {
    fs.chmodSync(dir, 0o700)
  }
})

test('settings accept presets and custom values; invalid values are rejected', (t) => {
  const dir = tempDir(t)
  const settings = openCapacitySettings({ filePath: path.join(dir, 'capacity.json') })
  for (const preset of [5, 10, 15, 20, 7, 0]) assert.equal(settings.setDefaultCapacity(preset), preset)
  const invalid = fn => assert.throws(fn, err => err?.code === 'CAPACITY_INVALID')
  invalid(() => settings.setDefaultCapacity(-1))
  invalid(() => settings.setDefaultCapacity(10001))
  invalid(() => settings.setDefaultCapacity(1.5))
  assert.equal(settings.setOverrideCapacity(8), 8)
  assert.equal(settings.setOverrideCapacity(null), null)
  invalid(() => settings.setOverrideCapacity('x'))
  // A rejected write never touches the persisted default.
  assert.equal(settings.defaultCapacity(), 0)
})

test('pause blocks every tick while held seats stay untouched; resume backfills only below the cap', async (t) => {
  const dir = tempDir(t)
  const store = openExecutionStore(path.join(dir, 'executions.json'))
  const calls = []
  const { capacityService } = createCapacityService({}, {
    intakeStore: fakeIntake([intakeRecord(1), intakeRecord(2), intakeRecord(3)]),
    executionStore: store,
  }, {
    capacitySettingsPath: path.join(dir, 'capacity.json'),
    capacityResolveSpace: record => ({ id: record.spaceId, name: record.spaceName }),
    capacityDispatchOverride: makeDispatch(store, calls),
  })

  const initial = capacityService.settings()
  assert.equal(initial.defaultCapacity, DEFAULT_CAPACITY)
  assert.equal(initial.effectiveCapacity, DEFAULT_CAPACITY)

  // Pause before anything runs: no grant, no interruption possible.
  const paused = capacityService.pause()
  assert.equal(paused.paused, true)
  assert.equal(paused.effectiveCapacity, 0)
  const tickWhilePaused = await capacityService.tick()
  assert.deepEqual(tickWhilePaused.granted, [])
  assert.equal(calls.length, 0)
  assert.equal(heldCount(store), 0)

  // Resume backfills up to the default cap.
  const resumed = await capacityService.resume()
  assert.equal(resumed.paused, false)
  assert.equal(resumed.granted.length, DEFAULT_CAPACITY >= 3 ? 3 : DEFAULT_CAPACITY)
  assert.equal(heldCount(store), Math.min(3, DEFAULT_CAPACITY))
})

test('pause never preempts: held seats survive pause and shrink with identical seat ids', async (t) => {
  const dir = tempDir(t)
  const store = openExecutionStore(path.join(dir, 'executions.json'))
  const calls = []
  const { capacityService } = createCapacityService({}, {
    intakeStore: fakeIntake([intakeRecord(1), intakeRecord(2), intakeRecord(3)]),
    executionStore: store,
  }, {
    capacity: 2,
    capacitySettingsPath: path.join(dir, 'capacity.json'),
    capacityResolveSpace: record => ({ id: record.spaceId, name: record.spaceName }),
    capacityDispatchOverride: makeDispatch(store, calls),
  })
  await capacityService.tick()
  assert.equal(heldCount(store), 2)
  const seatIdsBefore = store.list().filter(r => r.seats.at(-1)?.status === 'held').map(r => r.seats.at(-1).id)

  // Shrink to 1 and pause: nothing is preempted and no new dispatch happens.
  const shrunk = await capacityService.setOverrideCapacity(1)
  assert.equal(shrunk.configuredCapacity, 1)
  assert.equal(calls.length, 2)
  const paused = capacityService.pause()
  assert.equal(paused.paused, true)
  assert.equal(paused.occupied, 2)
  const tickWhilePaused = await capacityService.tick()
  assert.deepEqual(tickWhilePaused.granted, [])
  assert.equal(calls.length, 2)
  const seatIdsAfter = store.list().filter(r => r.seats.at(-1)?.status === 'held').map(r => r.seats.at(-1).id)
  assert.deepEqual(seatIdsAfter, seatIdsBefore)

  // Release one seat while still paused: the settle-triggered path is paused too.
  const released = store.list().find(r => r.seats.at(-1)?.status === 'held')
  store.releaseSeat(released.id, { reason: 'settled' })
  await capacityService.tick()
  assert.equal(calls.length, 2)

  // Resume with occupancy (1) at the cap (1): nothing is granted.
  const resumedAtCap = await capacityService.resume()
  assert.equal(resumedAtCap.granted.length, 0)
  assert.equal(heldCount(store), 1)

  // Raising the limit above occupancy backfills exactly the deficit (#3 is the
  // only remaining waiting order, so one grant even though two seats are free).
  const raised = await capacityService.setOverrideCapacity(3)
  assert.equal(raised.granted.length, 1)
  assert.equal(heldCount(store), 2)
})

test('clearing the temporary override restores the persisted default as the effective limit', async (t) => {
  const dir = tempDir(t)
  const settingsPath = path.join(dir, 'capacity.json')
  const store = openExecutionStore(path.join(dir, 'executions.json'))
  const calls = []
  const makeService = () => createCapacityService({}, {
    intakeStore: fakeIntake([intakeRecord(1), intakeRecord(2), intakeRecord(3), intakeRecord(4), intakeRecord(5), intakeRecord(6)]),
    executionStore: store,
  }, {
    capacitySettingsPath: settingsPath,
    capacityResolveSpace: record => ({ id: record.spaceId, name: record.spaceName }),
    capacityDispatchOverride: makeDispatch(store, calls),
  }).capacityService

  const first = makeService()
  await first.setDefaultCapacity(2)
  await first.setOverrideCapacity(6)
  await first.tick()
  assert.equal(heldCount(store), 6)

  // New run (restart simulation): the override is gone, the default persisted.
  const second = makeService()
  const snapshot = second.settings()
  assert.equal(snapshot.defaultCapacity, 2)
  assert.equal(snapshot.overrideCapacity, null)
  assert.equal(snapshot.effectiveCapacity, 2)
  assert.equal(snapshot.occupied, 6)
  const cleared = await second.setOverrideCapacity(null)
  assert.equal(cleared.effectiveCapacity, 2)
  assert.equal('granted' in cleared, false)
  // Above-cap occupancy: no new dispatch, no preemption.
  assert.equal(calls.length, 6)
  assert.equal(heldCount(store), 6)
})

test('capacity controls stay unavailable when no settings store is wired', async (t) => {
  const dir = tempDir(t)
  const store = openExecutionStore(path.join(dir, 'executions.json'))
  const calls = []
  const { capacityService } = createCapacityService({}, {
    intakeStore: fakeIntake([intakeRecord(1)]),
    executionStore: store,
  }, {
    capacity: 1,
    capacityResolveSpace: record => ({ id: record.spaceId, name: record.spaceName }),
    capacityDispatchOverride: makeDispatch(store, calls),
  })
  assert.equal(capacityService.settings(), null)
  await assert.rejects(() => capacityService.setDefaultCapacity(5), /未接入/)
  await assert.rejects(() => capacityService.setOverrideCapacity(5), /未接入/)
  assert.throws(() => capacityService.pause(), /未接入/)
  await assert.rejects(() => capacityService.resume(), /未接入/)
  const tick = await capacityService.tick()
  assert.deepEqual(tick.granted, [REPO + '#1'])
})

test('a duplicate resume on an already-active entry runs no new tick', async (t) => {
  const dir = tempDir(t)
  const store = openExecutionStore(path.join(dir, 'executions.json'))
  const calls = []
  const { capacityService } = createCapacityService({}, {
    intakeStore: fakeIntake([intakeRecord(1), intakeRecord(2), intakeRecord(3)]),
    executionStore: store,
  }, {
    capacitySettingsPath: path.join(dir, 'capacity.json'),
    capacityResolveSpace: record => ({ id: record.spaceId, name: record.spaceName }),
    capacityDispatchOverride: makeDispatch(store, calls),
  })
  capacityService.pause()
  const first = await capacityService.resume()
  assert.equal(first.granted.length, 3)
  assert.equal(calls.length, 3)
  // Stale double-click / duplicate request: already active, no new tick.
  const duplicate = await capacityService.resume()
  assert.equal('granted' in duplicate, false)
  assert.equal(duplicate.paused, false)
  assert.equal(calls.length, 3)
  // Still resumable with a real transition afterwards.
  capacityService.pause()
  const real = await capacityService.resume()
  assert.equal('granted' in real, true)
  assert.equal(calls.length, 3)
})

test('the pre-prompt gate cancels rounds paused or shrunk after their reservation', async (t) => {
  const dir = tempDir(t)
  const store = openExecutionStore(path.join(dir, 'executions.json'))
  const settings = openCapacitySettings({ filePath: path.join(dir, 'capacity.json') })
  const gate = createCapacityGate({ settings, executionStore: store })
  const space = { id: 'space-a', name: '工作' }
  const acquire = number => store.acquireSeat({
    space,
    intake: { repoKey: REPO, number, host: 'github.com', owner: 'acme-org', repo: 'service-alpha' },
    slot: { slotId: 'slot-' + number, status: 'granted', spaceId: 'space-a', issueKey: REPO + '#' + number },
  }).record

  // Fresh state: everything within the effective limit passes.
  settings.setDefaultCapacity(2)
  const record = acquire(1)
  assert.deepEqual(await gate(store.getById(record.id)), { proceed: true })

  // Pause after the round reserved its seat: cancel before any prompt.
  settings.setPaused(true)
  const pausedVerdict = await gate(store.getById(record.id))
  assert.equal(pausedVerdict.proceed, false)
  assert.equal(pausedVerdict.reason, 'paused-after-reserve')
  assert.equal(pausedVerdict.evidence.seatId, record.seats.at(-1).id)
  settings.setPaused(false)

  // Shrink below occupancy after two rounds reserved: cancel the uncovered one.
  const second = acquire(2)
  settings.setDefaultCapacity(1)
  const shrunkVerdict = await gate(store.getById(second.id))
  assert.equal(shrunkVerdict.proceed, false)
  assert.equal(shrunkVerdict.reason, 'capacity-reduced-after-reserve')
  assert.equal(shrunkVerdict.evidence.held, 2)
  assert.equal(shrunkVerdict.evidence.limit, 1)

  // A round within the current limit passes even while another is cancelled:
  // releasing one seat leaves two held under a two-seat limit, which is covered.
  store.releaseSeat(second.id, { reason: 'settled' })
  settings.setDefaultCapacity(2)
  const third = acquire(3)
  assert.deepEqual(await gate(store.getById(third.id)), { proceed: true })
})

test('composeCapacityBeforePrompt runs manual first and lets the latest capacity state stop the write', async (t) => {
  const dir = tempDir(t)
  const store = openExecutionStore(path.join(dir, 'executions.json'))
  const settings = openCapacitySettings({ filePath: path.join(dir, 'capacity.json') })
  settings.setDefaultCapacity(2)
  const capacityGate = createCapacityGate({ settings, executionStore: store })
  const record = { seats: [{ id: 'seat-x', status: 'held' }] }

  // No gates at all -> null (dispatchIssueExecution skips the check).
  assert.equal(composeCapacityBeforePrompt({ capacityGate: null, manualBeforePrompt: null }), null)

  // Capacity only (regular dispatch): the gate verdict passes through.
  const capacityOnly = composeCapacityBeforePrompt({ capacityGate, manualBeforePrompt: null })
  assert.deepEqual(await capacityOnly(record), { proceed: true })

  // Manual veto short-circuits and the capacity gate is never consulted.
  let capacityCalls = 0
  const countingGate = async fresh => { capacityCalls += 1; return capacityGate(fresh) }
  const manualVeto = composeCapacityBeforePrompt({
    capacityGate: countingGate,
    manualBeforePrompt: async () => ({ proceed: false, reason: 'manual-held' }),
  })
  assert.deepEqual(await manualVeto(record), { proceed: false, reason: 'manual-held' })
  assert.equal(capacityCalls, 0)

  // The async manual read pauses DURING its execution: the capacity gate runs
  // last on the chain, sees the newest state and stops the write.
  const pausingManual = async () => { settings.setPaused(true); return { proceed: true } }
  const chain = composeCapacityBeforePrompt({ capacityGate, manualBeforePrompt: pausingManual })
  const verdict = await chain(record)
  assert.equal(verdict.proceed, false)
  assert.equal(verdict.reason, 'paused-after-reserve')
  settings.setPaused(false)
})

test('a pause landing during preparation vetoes the round at the real dispatch entry: no prompt, this round seat only', async (t) => {
  const dir = tempDir(t)
  const store = openExecutionStore(path.join(dir, 'executions.json'))
  const settings = openCapacitySettings({ filePath: path.join(dir, 'capacity.json') })
  settings.setDefaultCapacity(2)
  const capacityGate = createCapacityGate({ settings, executionStore: store })
  const beforePrompt = composeCapacityBeforePrompt({ capacityGate, manualBeforePrompt: null })
  const prompted = []
  const nativeContext = { worktreePath: '/tmp' }
  const controller = {
    async create() { return { sessionId: 'session-test-1' } },
    async prompt(request) { prompted.push(request); return { accepted: true } },
    async state() { return { cursor: 0, active: true, running: false, queue: [], pendingInput: [] } },
    async list() { return { items: [{ sessionId: 'session-test-1', cwd: nativeContext.worktreePath }] } },
    async events() { return { records: [], hasMore: false } },
  }
  const agents = { get: () => null, list: () => [] }
  const intake = {
    repoKey: REPO, number: 9, host: 'github.com', owner: 'acme-org', repo: 'service-alpha',
    spaceId: 'space-a', title: '工单 9', url: 'https://github.com/acme-org/service-alpha/issues/9',
    takeover: { state: 'taken-over' }, startIntent: { requested: true },
  }
  const space = { id: 'space-a', name: '工作', repo: { workspacePath: dir, remote: { owner: 'acme-org', repo: 'service-alpha' }, devBranch: { name: 'dev' } } }
  const slot = { slotId: 'slot-9', status: 'granted', spaceId: 'space-a', issueKey: REPO + '#9' }
  const registryWorkspaces = new Map()
  const workspaceRegistry = {
    list: () => [...registryWorkspaces.values()],
    async create(canonical, title) {
      const workspace = { id: 'ws-' + (registryWorkspaces.size + 1), path: canonical, title, sessionIds: [], async attachSession(sessionId) { workspace.sessionIds.push(sessionId) } }
      registryWorkspaces.set(workspace.id, workspace)
      return workspace
    },
    get: id => registryWorkspaces.get(id) ?? null,
  }
  const dispatchArgs = {
    space, intake, slot, executionStore: store, sessionController: controller,
    workspaceRegistry,
    agents, subagents: {}, jobs: null, deliveryId: 'delivery-9-1', beforePrompt,
    // The pause lands while preparation crosses its await.
    prepareWorktree: async () => { settings.setPaused(true); const wt = path.join(dir, 'wt-9'); fs.mkdirSync(wt, { recursive: true }); nativeContext.worktreePath = wt; return { record: { id: 'wt-9', path: wt, branch: 'hive/9', baseCommit: 'abc123' } } },
  }
  await assert.rejects(
    () => dispatchIssueExecution(dispatchArgs),
    error => error?.code === 'MANUAL_HELD_CANCELLED' && String(error.message).includes('paused-after-reserve'),
  )
  // The prompt was never written and exactly this round's seat was released.
  assert.equal(prompted.length, 0)
  const record = store.getByIssue(REPO, 9)
  assert.equal(record.seats.at(-1).status, 'released')
  assert.equal(record.seats.at(-1).releaseReason, 'manual-gate-latched-precheck')
  assert.equal(record.seats.at(-1).releaseCount, 1)

  // A later explicit resume re-dispatches the same issue normally.
  settings.setPaused(false)
  await dispatchIssueExecution({ ...dispatchArgs, deliveryId: 'delivery-9-2', prepareWorktree: async () => ({ record: { id: 'wt-9', path: path.join(dir, 'wt-9'), branch: 'hive/9', baseCommit: 'abc123' } }) })
  assert.equal(prompted.length, 1)
  assert.equal(store.getByIssue(REPO, 9).seats.at(-1).status, 'held')
})
