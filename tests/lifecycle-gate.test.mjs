import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openLifecycleGate, describeInFlight, reconcileDisableWindow, settingsDigest, diffSettings, LifecycleError, analyzeGlobalContinueInstruction, bindResumeAuthorization, manualResumeWithAuthorization, normalizeRemoteRefs, diffRemoteRefs, authorizeGlobalOperator, selectRemoteBaseline, compareRemoteVersion } from '../plugin/dsh-ghost-hive/lib/lifecycle-gate.js'
import { createCapacityService } from '../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { superviseIssue } from '../plugin/dsh-ghost-hive/lib/supervisor.js'
import { recoverIssueExecution } from '../plugin/dsh-ghost-hive/lib/recovery.js'

const REPO = 'github.com/acme-org/service-alpha'

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-lifecycle-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('each load closes management and fences previous instances even without teardown', async t => {
  const dir = tempDir(t)
  const load = () => openLifecycleGate(path.join(dir, 'lifecycle.json'), { startup: true })
  const first = load()
  assert.equal(first.canAct(), false)
  assert.equal(first.isManuallyPaused(), false)
  assert.throws(() => first.manualResume(), { code: 'RECONCILE_REQUIRED' })
  first.recordReconciliation({ report: { entries: [] } })
  first.manualResume()
  const executions = openExecutionStore(path.join(dir, 'executions.json'))
  heldRecord(executions)
  const second = load()
  assert.equal(second.canAct(), false)
  assert.equal(first.isCurrentLoad(), false)
  const report = await reconcileDisableWindow({ window: second.snapshot().window, executionStore: executions, nativeState: async () => ({ running: true }) })
  assert.deepEqual(report.stillRunning, [REPO + '#1'])
  second.recordReconciliation({ report })
  assert.throws(() => first.manualResume(), { code: 'WINDOW_CHANGED' })
  second.manualResume()
  assert.equal(first.canAct(), false)
  second.beginDisable({ reason: 'settings' })
  assert.equal(second.isManuallyPaused(), true)
  const third = load()
  assert.equal(third.isManuallyPaused(), false)
  assert.equal(second.isManuallyPaused(), false)
  assert.equal(third.snapshot().reconciliations.at(-1).entries.length, 1)
  third.dispose()
  assert.equal(third.isCurrentLoad(), false)
  assert.throws(() => third.recordReconciliation({ report }), { code: 'WINDOW_CHANGED' })
})

test('load checks a released execution with an open issue and isolates an unreadable PR', async t => {
  const dir = tempDir(t)
  const executionStore = openExecutionStore(path.join(dir, 'executions.json'))
  const record = heldRecord(executionStore)
  executionStore.update(record.id, next => {
    next.deliveries[0].endKind = 'completed'
  })
  executionStore.releaseSeat(record.id, { reason: 'completed' })
  const report = await reconcileDisableWindow({
    window: { reason: 'plugin-loaded', inFlight: [] }, executionStore,
    intakeStore: { listTakeovers: () => [intakeRecord(1)] },
    nativeState: async () => ({ running: false, listed: true }),
    issueState: async () => ({ state: 'OPEN' }),
    pullRequests: async () => { throw new Error('offline') },
  })
  assert.equal(report.entries[0].pullRequests, null)
  assert.deepEqual(report.unverified, [REPO + '#1'])
})

function intakeRecord(number, overrides = {}) {
  return { repoKey: REPO, number, spaceId: 'space-a', spaceName: '工作', title: '工单 ' + number, startIntent: { requested: true }, queue: { ready: true }, issueState: 'OPEN', ...overrides }
}

function heldRecord(store, number = 1) {
  const { record } = store.acquireSeat({
    space: { id: 'space-a', name: '工作' },
    intake: { repoKey: REPO, number, host: 'github.com', owner: 'acme-org', repo: 'service-alpha' },
    slot: { slotId: 'slot-' + number, status: 'granted', spaceId: 'space-a', issueKey: REPO + '#' + number },
  })
  store.update(record.id, next => {
    next.sessionId = 'session-' + number
    next.originalSessionId = 'session-' + number
    next.sessions.push({ sessionId: 'session-' + number, replaces: null, reason: 'initial', at: new Date().toISOString() })
    next.worktreePath = '/work/tree-' + number
    next.deliveries.push({ id: 'delivery-' + number, sessionId: 'session-' + number, status: 'accepted', endKind: null })
  })
  return store.getById(record.id)
}

test('a fresh gate is active and persists its disabled window across reopen', (t) => {
  const file = path.join(tempDir(t), 'lifecycle.json')
  const gate = openLifecycleGate(file, { now: () => '2026-12-22T00:00:00.000Z' })
  assert.equal(gate.canAct(), true)
  assert.equal(gate.phase(), 'active')
  gate.beginDisable({ reason: 'plugin-disposed', inFlight: [{ issueKey: REPO + '#1', sessionId: 's1' }], settings: { spaceIds: ['space-a'] } })
  assert.equal(gate.canAct(), false)
  const reopened = openLifecycleGate(file)
  assert.equal(reopened.canAct(), false)
  assert.equal(reopened.phase(), 'disabled')
  assert.equal(reopened.snapshot().window.inFlight.length, 1)
  assert.equal(reopened.snapshot().generation, 1)
})

test('a second disable cleanup cannot overwrite the original in-flight picture', (t) => {
  const gate = openLifecycleGate(path.join(tempDir(t), 'lifecycle.json'))
  gate.beginDisable({ inFlight: [{ issueKey: REPO + '#1' }] })
  gate.beginDisable({ inFlight: [] })
  assert.equal(gate.snapshot().window.inFlight.length, 1)
  assert.equal(gate.snapshot().generation, 1)
})

test('describeInFlight keeps only work whose seat is held or whose delivery is still open', (t) => {
  const store = openExecutionStore(path.join(tempDir(t), 'executions.json'))
  heldRecord(store, 1)
  const settled = heldRecord(store, 2)
  store.releaseSeat(settled.id, { reason: 'settled' })
  store.update(settled.id, next => { next.deliveries[0].status = 'observed'; next.deliveries[0].endKind = 'completed' })
  const entries = describeInFlight({ executionStore: store, intakeStore: { listTakeovers: () => [intakeRecord(1), intakeRecord(2)] }, headCommit: () => 'abc123' })
  assert.deepEqual(entries.map(entry => entry.issueKey), [REPO + '#1'])
  assert.equal(entries[0].seat.status, 'held')
  assert.equal(entries[0].headCommit, 'abc123')
  assert.equal(entries[0].intake.issueState, 'OPEN')
})

test('reconciliation records artifacts that appeared during the window and never opens the gate', async (t) => {
  const dir = tempDir(t)
  const store = openExecutionStore(path.join(dir, 'executions.json'))
  const gate = openLifecycleGate(path.join(dir, 'lifecycle.json'))
  const record = heldRecord(store, 1)
  gate.beginDisable({ inFlight: describeInFlight({ executionStore: store, intakeStore: { listTakeovers: () => [intakeRecord(1)] }, headCommit: () => 'head-before' }) })
  store.update(record.id, next => { next.deliveries.push({ id: 'delivery-9', sessionId: 'session-1', status: 'accepted', endKind: null }) })
  const report = await reconcileDisableWindow({
    window: gate.snapshot().window,
    executionStore: store,
    intakeStore: { listTakeovers: () => [intakeRecord(1, { issueState: 'CLOSED' })] },
    nativeState: async () => ({ running: false, pendingInput: [], listed: true }),
    headCommit: async () => 'head-after',
    countCommits: async () => 2,
    settings: { before: { spaceIds: ['a'] }, after: { spaceIds: ['a', 'b'] }, diff: diffSettings({ spaceIds: ['a'] }, { spaceIds: ['a', 'b'] }) },
  })
  assert.equal(report.entries.length, 1)
  assert.equal(report.entries[0].newCommits, 2)
  assert.equal(report.entries[0].newDeliveries.length, 1)
  assert.equal(report.entries[0].issueStateBefore, 'OPEN')
  assert.equal(report.entries[0].issueStateAfter, 'CLOSED')
  assert.equal(report.entries[0].decision, 'await_manual_resume')
  assert.deepEqual(report.changedArtifacts, [REPO + '#1'])
  gate.recordReconciliation({ report, settings: report.settings })
  assert.equal(gate.phase(), 'awaiting-manual-resume')
  assert.equal(gate.canAct(), false)
})

test('an in-flight native turn is observed, never restarted', async (t) => {
  const dir = tempDir(t)
  const store = openExecutionStore(path.join(dir, 'executions.json'))
  heldRecord(store, 1)
  const gate = openLifecycleGate(path.join(dir, 'lifecycle.json'))
  gate.beginDisable({ inFlight: describeInFlight({ executionStore: store, headCommit: () => null }) })
  const report = await reconcileDisableWindow({ window: gate.snapshot().window, executionStore: store, nativeState: async () => ({ running: true, pendingInput: [], listed: true }), headCommit: () => null })
  assert.equal(report.entries[0].decision, 'observe_inflight_no_restart')
  assert.deepEqual(report.stillRunning, [REPO + '#1'])
})

test('manual resume is refused until a reconciliation exists, then opens exactly once', (t) => {
  const gate = openLifecycleGate(path.join(tempDir(t), 'lifecycle.json'))
  gate.beginDisable({})
  assert.throws(() => gate.manualResume(), error => error instanceof LifecycleError && error.code === 'RECONCILE_REQUIRED')
  gate.recordReconciliation({ report: { entries: [] } })
  const resumed = gate.manualResume({ note: '人工确认' })
  assert.equal(resumed.phase, 'active')
  assert.equal(gate.canAct(), true)
  assert.equal(resumed.manualResume.note, '人工确认')
})

test('a closed gate stops capacity dispatch and resume without calling the dispatcher', async (t) => {
  const store = openExecutionStore(path.join(tempDir(t), 'executions.json'))
  const calls = []
  let gate = openLifecycleGate(path.join(tempDir(t), 'lifecycle.json'))
  const records = [intakeRecord(1)]
  const { capacityService } = createCapacityService({}, {
    intakeStore: { listTakeovers: () => records },
    executionStore: store,
  }, {
    capacity: 1,
    lifecycleGate: gate,
    capacityResolveSpace: record => ({ id: record.spaceId, name: record.spaceName }),
    capacityDispatchOverride: async args => { calls.push(args.intake.number); return { sessionId: 'session-1', seats: [{ status: 'held' }] } },
    capacityResumeOverride: () => ({ action: 'resume', deliveryId: 'resume-1', instruction: '继续' }),
  })
  gate.beginDisable({})
  const blocked = await capacityService.tick()
  assert.deepEqual(blocked.granted, [])
  assert.deepEqual(blocked.skipped, [{ reason: 'hive-disabled' }])
  assert.deepEqual(calls, [])
  assert.equal(gate.snapshot().blocked['capacity-tick'], 1)
  gate.recordReconciliation({ report: { entries: [] } })
  gate.manualResume()
  const allowed = await capacityService.tick()
  assert.deepEqual(allowed.granted, [REPO + '#1'])
  assert.deepEqual(calls, [1])
})

test('supervision makes no model request while the gate is closed', async (t) => {
  const gate = openLifecycleGate(path.join(tempDir(t), 'lifecycle.json'))
  gate.beginDisable({})
  let streamed = 0
  const result = await superviseIssue({
    record: { issueKey: REPO + '#1' },
    store: { get: () => ({ enabled: true }), ensure: () => ({ enabled: true }) },
    config: { enabled: true },
    llm: { stream: () => { streamed += 1; throw new Error('must not be called') } },
    supervisionSelection: { provider: 'p', model: 'm' },
    gate,
  })
  assert.equal(result.status, 'disabled')
  assert.equal(result.reason, 'hive-disabled')
  assert.equal(streamed, 0)
})

test('settings digest and diff expose bindings added across the window', () => {
  const before = settingsDigest({ store: { listSpaces: () => [{ id: 'space-a' }] }, intakeStore: { listTakeovers: () => [intakeRecord(1)] }, executionStore: { list: () => [{ issueKey: REPO + '#1' }] } })
  const after = settingsDigest({ store: { listSpaces: () => [{ id: 'space-a' }, { id: 'space-b' }] }, intakeStore: { listTakeovers: () => [intakeRecord(1), intakeRecord(2)] }, executionStore: { list: () => [{ issueKey: REPO + '#1' }] } })
  const diff = diffSettings(before, after)
  assert.deepEqual(diff.spaceIds, { added: ['space-b'], removed: [] })
  assert.deepEqual(diff.intakeKeys, { added: [REPO + '#2'], removed: [] })
  assert.deepEqual(diff.executionKeys, { added: [], removed: [] })
})

test('only a direct current-turn global continue authorizes a resume', () => {
  for (const text of ['继续 Hive 调度', '请继续 Hive', '恢复 Hive 运行', 'resume hive', 'continue the hive']) assert.equal(analyzeGlobalContinueInstruction(text).kind, 'continue', text)
  for (const text of ['', 'Hive 现在怎么样？', '要不要继续 Hive', '继续 Hive 吗', '他说继续 Hive', '先别继续 Hive', '不要恢复 Hive', '继续 #12 的派单', '如果继续 Hive 会怎样']) {
    assert.notEqual(analyzeGlobalContinueInstruction(text).kind, 'continue', text)
  }
})

test('a continue is bound to the reconciled window and a stale verdict is refused', (t) => {
  const gate = openLifecycleGate(path.join(tempDir(t), 'lifecycle.json'))
  assert.equal(bindResumeAuthorization({ lifecycle: gate, userText: '继续 Hive' }).kind, 'not-disabled')
  gate.beginDisable({})
  assert.equal(bindResumeAuthorization({ lifecycle: gate, userText: '继续 Hive' }).kind, 'reconcile-required')
  gate.recordReconciliation({ report: { entries: [] } })
  const verdict = bindResumeAuthorization({ lifecycle: gate, userText: '继续 Hive' })
  assert.equal(verdict.kind, 'continue')
  assert.equal(verdict.generation, gate.snapshot().generation)
  assert.throws(() => manualResumeWithAuthorization({ lifecycle: gate, verdict: { kind: 'continue', generation: verdict.generation + 1, disabledAt: verdict.disabledAt } }), error => error.code === 'WINDOW_CHANGED')
  assert.throws(() => manualResumeWithAuthorization({ lifecycle: gate, verdict: { kind: 'continue' } }), error => error.code === 'WINDOW_CHANGED')
  const resumed = manualResumeWithAuthorization({ lifecycle: gate, verdict, note: '确认' })
  assert.equal(resumed.phase, 'active')
})

test('remote refs are normalized across tracking and ls-remote names', () => {
  const before = normalizeRemoteRefs({ 'refs/remotes/origin/dev': 'a'.repeat(40) })
  const after = normalizeRemoteRefs({ 'refs/heads/dev': 'b'.repeat(40) })
  assert.deepEqual(before, { 'heads/dev': 'a'.repeat(40) })
  assert.deepEqual(diffRemoteRefs(before, after), [{ ref: 'heads/dev', before: 'a'.repeat(40), after: 'b'.repeat(40) }])
})

test('remote verification is changed only with a baseline; missing or unreadable stays unverified', async (t) => {
  const dir = tempDir(t)
  const store = openExecutionStore(path.join(dir, 'executions.json'))
  heldRecord(store, 1)
  const run = async (remoteTracking, remoteState) => {
    const gate = openLifecycleGate(path.join(dir, 'lifecycle-' + Math.random().toString(16).slice(2) + '.json'))
    gate.beginDisable({ inFlight: describeInFlight({ executionStore: store, headCommit: () => null, remoteBaseline: () => remoteTracking }) })
    const report = await reconcileDisableWindow({ window: gate.snapshot().window, executionStore: store, headCommit: () => null, remoteState })
    return report.entries[0].remote
  }
  const baseline = { refs: { 'refs/remotes/origin/dev': 'a' }, branch: 'dev', url: 'fixture' }
  const changed = await run(baseline, async () => ({ refs: { 'refs/heads/dev': 'b' }, branch: 'dev', url: 'fixture' }))
  assert.equal(changed.status, 'changed')
  assert.deepEqual(changed.changed, [{ ref: 'heads/dev', before: 'a', after: 'b' }])
  const unchanged = await run(baseline, async () => ({ refs: { 'refs/heads/dev': 'a' }, branch: 'dev', url: 'fixture' }))
  assert.equal(unchanged.status, 'unchanged')
  const noBaseline = await run({ refs: null, branch: 'dev', error: 'no tracking refs' }, async () => ({ refs: { 'refs/heads/dev': 'b' }, branch: 'dev' }))
  assert.equal(noBaseline.status, 'unverified')
  const unreadable = await run(baseline, async () => ({ error: 'remote unavailable', branch: 'dev' }))
  assert.equal(unreadable.status, 'unverified')
})

test('other remote branches are context only: only the bound branch is compared', () => {
  const baseline = { refs: { 'refs/remotes/origin/dev': 'a', 'refs/remotes/origin/feature': 'f', 'refs/remotes/origin/HEAD': 'a' }, branch: 'dev', url: 'fixture' }
  assert.deepEqual(selectRemoteBaseline(baseline), { known: true, reason: null, ref: 'heads/dev', sha: 'a' })
  const remote = compareRemoteVersion({ baseline, read: { refs: { 'refs/heads/dev': 'b' }, branch: 'dev', url: 'fixture' } })
  assert.equal(remote.status, 'changed')
  assert.deepEqual(remote.changed, [{ ref: 'heads/dev', before: 'a', after: 'b' }])
  assert.ok(!remote.changed.some(item => item.ref.includes('feature')))
  const same = compareRemoteVersion({ baseline, read: { refs: { 'refs/heads/dev': 'a' }, branch: 'dev', url: 'fixture' } })
  assert.equal(same.status, 'unchanged')
})

test('an ambiguous or missing target ref and a changed binding stay unverified', () => {
  const ambiguous = { refs: { 'refs/remotes/origin/dev': 'a', 'refs/remotes/upstream/dev': 'b' }, branch: 'dev' }
  assert.equal(selectRemoteBaseline(ambiguous).known, false)
  assert.equal(compareRemoteVersion({ baseline: ambiguous, read: { refs: { 'refs/heads/dev': 'a' }, branch: 'dev' } }).status, 'unverified')
  const noBranch = { refs: { 'refs/remotes/origin/dev': 'a' } }
  assert.equal(compareRemoteVersion({ baseline: noBranch, read: { refs: { 'refs/heads/dev': 'a' } } }).status, 'unverified')
  const rebound = compareRemoteVersion({ baseline: { refs: { 'refs/remotes/origin/dev': 'a' }, branch: 'dev', url: 'one' }, read: { refs: { 'refs/heads/dev': 'a' }, branch: 'dev', url: 'two' } })
  assert.equal(rebound.status, 'unverified')
  assert.equal(rebound.bindingChanged, true)
})

test('a session read failure stays unknown instead of rendering as stopped', async (t) => {
  const dir = tempDir(t)
  const store = openExecutionStore(path.join(dir, 'executions.json'))
  heldRecord(store, 1)
  const gate = openLifecycleGate(path.join(dir, 'lifecycle.json'))
  gate.beginDisable({ inFlight: describeInFlight({ executionStore: store, headCommit: () => null }) })
  const failed = await reconcileDisableWindow({ window: gate.snapshot().window, executionStore: store, headCommit: () => null, issueState: async () => ({ state: 'OPEN' }), nativeState: async () => { throw new Error('state unavailable') } })
  assert.deepEqual(failed.unverified, [failed.entries[0].issueKey])
  assert.equal(failed.entries[0].nativeStatus, 'unverified')
  assert.equal(failed.entries[0].nativeRunning, null)
  assert.equal(failed.entries[0].decision, 'unverified_keep_closed')
  const listed = await reconcileDisableWindow({ window: gate.snapshot().window, executionStore: store, headCommit: () => null, nativeState: async () => ({ running: false, listed: false }) })
  assert.equal(listed.entries[0].nativeStatus, 'unverified')
  const idle = await reconcileDisableWindow({ window: gate.snapshot().window, executionStore: store, headCommit: () => null, nativeState: async () => ({ running: false, listed: true }) })
  assert.equal(idle.entries[0].nativeStatus, 'idle')
  assert.equal(idle.entries[0].decision, 'await_manual_resume')
})
test('a verified issue-state read is distinguished from an unreadable one', async (t) => {
  const dir = tempDir(t)
  const store = openExecutionStore(path.join(dir, 'executions.json'))
  heldRecord(store, 1)
  const intakes = { listTakeovers: () => [intakeRecord(1, { issueState: 'OPEN' })] }
  const gate = openLifecycleGate(path.join(dir, 'lifecycle.json'))
  gate.beginDisable({ inFlight: describeInFlight({ executionStore: store, intakeStore: intakes, headCommit: () => null }) })
  const verified = await reconcileDisableWindow({ window: gate.snapshot().window, executionStore: store, intakeStore: intakes, headCommit: () => null, issueState: async () => ({ state: 'CLOSED', source: 'github' }) })
  assert.equal(verified.entries[0].issueStateStatus, 'verified')
  assert.equal(verified.entries[0].issueStateAfter, 'CLOSED')
  assert.ok(verified.changedArtifacts.includes(REPO + '#1'))
  const failed = await reconcileDisableWindow({ window: gate.snapshot().window, executionStore: store, intakeStore: intakes, headCommit: () => null, issueState: async () => { throw new Error('gh unavailable') } })
  assert.equal(failed.entries[0].issueStateStatus, 'unverified')
  assert.equal(failed.entries[0].issueStateAfter, null)
  assert.deepEqual(failed.unverified, [REPO + '#1'])
  assert.ok(!failed.changedArtifacts.includes(REPO + '#1'))
})

test('the public recovery entry refuses while the gate is closed before touching the ledger', async (t) => {
  const dir = tempDir(t)
  const store = openExecutionStore(path.join(dir, 'executions.json'))
  const record = heldRecord(store, 1)
  const gate = openLifecycleGate(path.join(dir, 'lifecycle.json'))
  gate.beginDisable({})
  await assert.rejects(
    recoverIssueExecution({ repoKey: REPO, number: 1, action: 'inspect', executionStore: store, intakeStore: { listTakeovers: () => [intakeRecord(1)] }, sessionController: {}, gate }),
    error => String(error.message).includes('停用')
  )
  assert.equal(store.getById(record.id).seats.at(-1).status, 'held')
  assert.equal(store.getById(record.id).deliveries.length, 1)
})

test('a global action requires a registered main session, never a subagent or a low-privilege session', () => {
  const mainAgent = { session: { id: 'session-main', header: { parentSession: null, origin: 'user', delegationDepth: 0 } } }
  const subAgent = { session: { id: 'session-child', header: { parentSession: 'session-main', origin: 'subagent', delegationDepth: 1 } } }
  const intakeStore = { listTakeovers: () => [{ mainSessionId: 'session-main' }] }
  const header = agent => { const h = agent?.session?.header; if (!h || h.parentSession || h.origin === 'subagent' || (h.delegationDepth ?? 0) > 0) throw new Error('MAIN_SESSION_REQUIRED') }
  assert.deepEqual(authorizeGlobalOperator({ agent: mainAgent, intakeStore, assertMainSession: header }), { sessionId: 'session-main' })
  assert.throws(() => authorizeGlobalOperator({ agent: subAgent, intakeStore, assertMainSession: header }), /MAIN_SESSION_REQUIRED/)
  assert.throws(() => authorizeGlobalOperator({ agent: { session: { id: 'session-other' } }, intakeStore }), error => error.code === 'MAIN_SESSION_REQUIRED')
  assert.throws(() => authorizeGlobalOperator({ agent: mainAgent, intakeStore: { listTakeovers: () => [] } }), error => error.code === 'MAIN_SESSION_REQUIRED')
})

test('current manager can resume before first intake, but a child or replaced manager cannot', async () => {
  const { isSchedulingManager } = await import('../plugin/dsh-ghost-hive/lib/manager/authority.js')
  const space = { id: 's', multiRepoMode: true, coordinationRepo: { workspaceId: 'w' }, managerSessionId: 'manager' }
  const registry = new Map([['w', { sessionIds: ['manager'] }]])
  const records = []
  const check = (id, child = false) => authorizeGlobalOperator({
    agent: { session: { id, header: { parentSession: child ? 'parent' : null } } },
    assertMainSession: agent => { if (agent.session.header.parentSession) throw Error('child') },
    intakeStore: { listTakeovers: () => [] },
    isCurrentManager: sid => isSchedulingManager(sid, [space], records, registry),
  })
  assert.equal(check('manager').sessionId, 'manager')
  assert.throws(() => check('other'), error => error.code === 'MAIN_SESSION_REQUIRED')
  assert.throws(() => check('manager', true), /child/)
  const denied = () => assert.throws(() => check('manager'), error => error.code === 'MAIN_SESSION_REQUIRED')
  records.push({ spaceId: 's', mainSessionId: 'other' })
  denied()
  records.pop()
  space.managerSessionId = 'new'
  denied()
  space.managerSessionId = 'manager'
  registry.clear()
  denied()
})

test('settings require a current reconciliation and explicit confirmation for each window', async t => {
  const lifecycle = openLifecycleGate(path.join(tempDir(t), 'gate.json'))
  let resumed = 0
  const { createSchedulingControl } = await import('../plugin/dsh-ghost-hive/lib/lifecycle-gate.js')
  const control = createSchedulingControl({ lifecycle, pause: () => lifecycle.beginDisable(),
    queue: () => ({ dispatchable: [{}], waitingAuthorization: [], held: [{}] }),
    reconcile: () => lifecycle.recordReconciliation({ report: { entries: [{}], stillRunning: [], unverified: [{}], changedArtifacts: [] } }),
    afterResume: () => { resumed++ },
  })
  const active = control.status()
  assert.equal(active.ready, 1)
  await assert.rejects(control.change('pause', active, false))
  const off = await control.change('pause', active, true)
  await assert.rejects(control.change('resume', off, true))
  const checked = await control.change('reconcile', off, false)
  assert.equal(checked.unverified, 1)
  assert.equal(lifecycle.canAct(), false)
  await assert.rejects(control.change('resume', checked, false))
  await assert.rejects(control.change('resume', { ...checked, checkedAt: 'old' }, true))
  const on = await control.change('resume', checked, true)
  assert.equal(on.phase, 'active')
  assert.equal(resumed, 1)
  const offAgain = await control.change('pause', on, true)
  assert.equal(offAgain.checkedAt, null)
  await control.change('reconcile', offAgain, false)
  await assert.rejects(control.change('resume', checked, true))
  assert.equal(lifecycle.canAct(), false)
})
