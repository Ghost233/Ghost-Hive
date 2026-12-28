import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'
import { fallbackTargets, progressSnapshot, FALLBACK_INTERVAL_MS } from '../plugin/dsh-ghost-hive/lib/supervisor.js'
import { createSupervisionService } from '../plugin/dsh-ghost-hive/lib/supervision-service.js'
import { createSupervisionSessionService, supervisionRelationKey } from '../plugin/dsh-ghost-hive/lib/supervision-session.js'

const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const hostAnchor = pathToFileURL(path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/package.json')).href
registerHooks({ resolve(specifier, context, nextResolve) { if (specifier.startsWith('@deepseek-ai/')) { try { return nextResolve(specifier, context) } catch { return nextResolve(specifier, { ...context, parentURL: hostAnchor }) } } return nextResolve(specifier, context) } })
const { HiveRemoteService } = await import('../plugin/dsh-ghost-hive/lib/service.js')

const AT = '2026-12-26T12:00:00.000Z'
const T0 = Date.parse(AT)
const INTERVAL = FALLBACK_INTERVAL_MS
const REPO = 'github.com/acme-org/service'
const SELECTION = { provider: 'magpie-responses', model: 'codex/gpt-6-luna' }
const clone = value => JSON.parse(JSON.stringify(value))

function tempRoot(t, prefix = 'hive121-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

function makeIntake(number, overrides = {}) {
  return {
    id: 'intake-' + number,
    spaceId: 'space-' + number,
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
    spaceId: 'space-' + number,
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

function aligned() {
  return {
    status: 'aligned', rawVerdict: 'aligned', findings: [], response: 'VERDICT=aligned\nEVIDENCE=read src/feature.js',
    evidence: { found: ['src/feature.js'], missing: [] }, sessionId: 'supervisor-1', reused: false,
    compression: { compacted: false }, targetUnchangedDuringCompaction: true,
  }
}

function gatedObserver() {
  const calls = []
  const gates = new Map()
  let active = 0
  let maxActive = 0
  return {
    calls,
    get maxActive() { return maxActive },
    hold(id) {
      let release
      const promise = new Promise(resolve => { release = resolve })
      gates.set(id, { promise, release })
      return () => { const gate = gates.get(id); if (gate?.release === release) gates.delete(id); release() }
    },
    async observe(target) {
      const id = target.id
      calls.push(id)
      active += 1
      maxActive = Math.max(maxActive, active)
      try {
        const gate = gates.get(id)
        if (gate) await gate.promise
        return aligned()
      } finally { active -= 1 }
    },
  }
}

function createFixture(t, { count = 2, config = {}, observer = gatedObserver(), now = () => T0 } = {}) {
  const root = tempRoot(t)
  const stateDir = path.join(root, 'state')
  const records = []
  const intakes = []
  const worktrees = new Map()
  const workspaces = []
  for (let index = 0; index < count; index += 1) {
    const number = 21 + index
    const targetPath = path.join(root, 'worktree-' + number)
    fs.mkdirSync(path.join(targetPath, 'src'), { recursive: true })
    fs.writeFileSync(path.join(targetPath, 'src/feature.js'), 'export const target = ' + number + '\n')
    const record = makeActiveRecord(number, targetPath)
    const intake = makeIntake(number)
    const worktree = { repoKey: REPO, number, path: targetPath, branch: record.branch, baseCommit: record.baseCommit, initialization: { status: 'done' } }
    records.push(record)
    intakes.push(intake)
    worktrees.set(record.issueKey, worktree)
    workspaces.push({ id: 'ws-' + number, path: targetPath, sessionIds: [record.sessionId] })
  }
  const executions = { updateCalls: 0, list: () => records, getByIssue: (repoKey, number) => records.find(record => record.repoKey === repoKey && record.number === number) ?? null, getById: id => records.find(record => record.id === id) ?? null, update() { executions.updateCalls += 1 } }
  const spaces = { getSpace: spaceId => ({ id: spaceId, lifecycle: undefined }) }
  const service = createSupervisionService({
    stateDir,
    intakeStore: { listTakeovers: () => intakes },
    executionStore: executions,
    worktreeStore: { getByIssue: (repoKey, number) => worktrees.get(repoKey + '#' + number) ?? null },
    nativeServices: { workspaceRegistry: { list: () => workspaces, get: id => workspaces.find(workspace => workspace.id === id) ?? null } },
    spaces,
    supervisionSessions: observer,
    readEvents: () => [],
    config: { enabled: true, provider: SELECTION.provider, model: SELECTION.model, fallbackIntervalMs: INTERVAL, concurrency: 1, ...config },
    now,
  })
  t.after(() => service.dispose())
  const tasks = () => records.map((record, index) => ({ record, intake: intakes[index], worktree: worktrees.get(record.issueKey), events: [] }))
  return { root, stateDir, service, records, intakes, worktrees, workspaces, executions, observer, tasks, spaces }
}

async function untilReady(predicate, label = 'condition') {
  for (let tries = 0; tries < 400 && !predicate(); tries += 1) await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(predicate(), true, label + ' did not become true')
}

test('fallbackTargets force selects unchanged immediate targets while still honoring paused and in-flight guards', () => {
  const record = makeActiveRecord(21, '/tmp/a')
  const task = { record, intake: makeIntake(21), entry: { issueKey: record.issueKey, enabled: true, status: 'online', lastCheckedAt: AT, watermark: progressSnapshot(record), eventSeq: 0, nextDueAt: T0 + INTERVAL }, events: [] }
  const ordinary = fallbackTargets({ tasks: [task], now: T0, intervalMs: 0 })
  assert.deepEqual(ordinary.skipped, [{ issueKey: record.issueKey, reason: 'no-new-information' }])
  const forced = fallbackTargets({ tasks: [task], now: T0, intervalMs: 0, force: true })
  assert.deepEqual(forced.targets.map(target => target.issueKey), [record.issueKey])
  assert.ok(forced.targets[0].reasons.includes('immediate'))
  const paused = { ...task, entry: { ...task.entry, enabled: false, status: 'disabled' } }
  assert.deepEqual(fallbackTargets({ tasks: [paused], now: T0, intervalMs: 0, force: true }).skipped, [{ issueKey: record.issueKey, reason: 'disabled' }])
  assert.deepEqual(fallbackTargets({ tasks: [task], now: T0, intervalMs: 0, force: true, inFlight: [record.issueKey] }).skipped, [{ issueKey: record.issueKey, reason: 'in-flight' }])
})

test('overlapping immediate and periodic checks do not re-enter the same target and share one global concurrency slot', async t => {
  const observer = gatedObserver()
  const f = createFixture(t, { count: 2, concurrency: 1, observer })
  const [a, b] = f.records.map(record => record.issueKey)
  f.service.store.ensure(a, { enabled: true, nextDueAt: T0 })
  f.service.store.ensure(b, { enabled: true, nextDueAt: T0 + INTERVAL })
  const releaseA = observer.hold(a)
  const periodic = f.service.scan('fallback', { tasks: f.tasks(), now: T0 })
  await untilReady(() => observer.calls.includes(a), 'periodic first target started')
  // Same target requested immediately while its periodic check is running: skipped, never queued twice.
  const duplicate = await f.service.checkTargetNow(a)
  assert.equal(duplicate.checked.length, 0)
  assert.ok(duplicate.skipped.some(item => item.issueKey === a && item.reason === 'in-flight'))
  assert.deepEqual(observer.calls, [a])
  // Another target's immediate check starts a second scan but must wait for the shared slot.
  const immediateB = f.service.checkTargetNow(b)
  await untilReady(() => f.service.inspectionTargets().targets.find(target => target.issueKey === b)?.inFlight === true, 'immediate target queued')
  assert.deepEqual(observer.calls, [a], 'queued target has not entered the model yet')
  assert.equal(observer.maxActive, 1)
  // A periodic tick while both are reserved launches nothing new.
  const overlappingPeriodic = await f.service.scan('fallback', { tasks: f.tasks(), now: T0 + 1 })
  assert.equal(overlappingPeriodic.checked.length, 0)
  assert.ok(overlappingPeriodic.skipped.some(item => item.issueKey === a && item.reason === 'in-flight'))
  assert.ok(overlappingPeriodic.skipped.some(item => item.issueKey === b && item.reason === 'in-flight'))
  assert.deepEqual(observer.calls, [a])
  releaseA()
  const periodicResult = await periodic
  const immediateResult = await immediateB
  assert.deepEqual(observer.calls, [a, b])
  assert.equal(observer.maxActive, 1, 'global concurrency limit holds across overlapping scans')
  assert.deepEqual(periodicResult.checked.map(item => item.issueKey), [a])
  assert.deepEqual(immediateResult.checked.map(item => item.issueKey), [b])
  assert.equal(f.service.inspectionTargets().settings.concurrency, 1)
})

for (const change of ['paused', 'replaced', 'removed']) {
  test(`queued immediate patrol skips an executor ${change} during another check`, async t => {
    const observer = gatedObserver()
    const f = createFixture(t, { count: 2, concurrency: 1, observer })
    const [a, b] = f.records.map(record => record.issueKey)
    const release = observer.hold(a)
    const first = f.service.checkTargetNow(a)
    await untilReady(() => observer.calls.includes(a))
    const second = f.service.checkTargetNow(b)
    await untilReady(() => f.service.inspectionTargets().targets.find(target => target.issueKey === b)?.inFlight)
    if (change === 'paused') f.spaces.getSpace = id => ({ id, lifecycle: { state: 'paused' } })
    if (change === 'removed') f.spaces.getSpace = () => null
    if (change === 'replaced') f.records[1] = { ...f.records[1], sessionId: 'successor' }
    release()
    await first
    const result = await second
    assert.equal(result.checked.length, 0)
    assert.deepEqual(observer.calls, [a])
  })
}

test('two simultaneous immediate checks for one target launch exactly one model call and force bypasses the unchanged skip', async t => {
  const observer = gatedObserver()
  const f = createFixture(t, { count: 1, concurrency: 1, observer })
  const [a] = f.records.map(record => record.issueKey)
  f.service.store.ensure(a, { enabled: true, nextDueAt: T0 + INTERVAL })
  const release = observer.hold(a)
  const first = f.service.checkTargetNow(a)
  await untilReady(() => observer.calls.includes(a), 'first immediate started')
  const second = await f.service.checkTargetNow(a)
  assert.equal(second.checked.length, 0)
  assert.ok(second.skipped.some(item => item.issueKey === a && item.reason === 'in-flight'))
  assert.equal(observer.calls.length, 1)
  release()
  const firstResult = await first
  assert.deepEqual(firstResult.checked.map(item => item.issueKey), [a])
  assert.equal(firstResult.checked[0].status, 'online')
  // After the first real check the watermark is unchanged, yet an immediate request still runs.
  const again = await f.service.checkTargetNow(a)
  assert.deepEqual(again.checked.map(item => item.issueKey), [a])
  assert.equal(again.checked[0].status, 'online')
  assert.equal(observer.calls.length, 2)
})

test('pausing one target skips only that patrol, leaves execution and other targets untouched, and resume keeps patrol available', async t => {
  const observer = gatedObserver()
  const f = createFixture(t, { count: 2, concurrency: 1, observer })
  const [a, b] = f.records.map(record => record.issueKey)
  f.service.store.ensure(a, { enabled: true, nextDueAt: T0 })
  f.service.store.ensure(b, { enabled: true, nextDueAt: T0 })
  const beforeExecution = clone(f.records.map(record => ({ id: record.id, status: record.status, seats: record.seats, sessionId: record.sessionId })))
  const paused = await f.service.setTargetPaused(a, true)
  assert.equal(paused.paused, true)
  assert.equal(paused.enabled, false)
  assert.equal(f.service.store.get(a).enabled, false)
  assert.equal(f.service.store.get(a).status, 'disabled')
  assert.equal(f.service.store.get(b).enabled, true, 'other targets keep their own switch')
  assert.equal(f.executions.updateCalls, 0, 'development execution is never modified by patrol pause')
  const controlSnapshot = f.service.inspectionTargets().targets
  assert.equal(controlSnapshot.find(item => item.issueKey === a).paused, true)
  assert.equal(controlSnapshot.find(item => item.issueKey === b).paused, false)
  const skipped = await f.service.checkTargetNow(a)
  assert.equal(skipped.checked.length, 0)
  assert.ok(skipped.skipped.some(item => item.issueKey === a && item.reason === 'disabled'))
  assert.deepEqual(observer.calls, [])
  const other = await f.service.scan('fallback', { tasks: f.tasks(), now: T0 })
  assert.deepEqual(observer.calls, [b], 'other due targets still patrol while one is paused')
  assert.ok(other.skipped.some(item => item.issueKey === a && item.reason === 'disabled'))
  assert.equal(observer.calls.includes(a), false)
  const resumed = await f.service.setTargetPaused(a, false)
  assert.equal(resumed.paused, false)
  assert.equal(resumed.enabled, true)
  const after = await f.service.scan('fallback', { tasks: f.tasks(), now: T0 + 1 })
  assert.deepEqual(after.checked.map(item => item.issueKey), [a], 'resumed target is due again without touching b')
  assert.deepEqual(observer.calls, [b, a])
  assert.deepEqual(clone(f.records.map(record => ({ id: record.id, status: record.status, seats: record.seats, sessionId: record.sessionId }))), beforeExecution)
})

test('unconfigured supervision marks targets non-checkable and setSelection applies live without restart', async t => {
  const f = createFixture(t, { count: 2, config: { provider: '', model: '' } })
  const before = f.service.inspectionTargets()
  assert.equal(before.settings.configured, false)
  assert.equal(before.targets.length, 2)
  assert.ok(before.targets.every(target => target.paused === false && target.checkable === false && target.reason === 'not-configured'))

  assert.deepEqual(f.service.setSelection({ provider: SELECTION.provider, model: SELECTION.model }), SELECTION)
  const after = f.service.inspectionTargets()
  assert.equal(after.settings.configured, true)
  assert.equal(after.settings.provider, SELECTION.provider)
  assert.equal(after.settings.model, SELECTION.model)
  assert.ok(after.targets.every(target => target.checkable === true && target.reason === null))
})

test('resuming a paused target reuses its existing native supervision session and never touches the target session', async t => {
  const root = tempRoot(t, 'hive121-reuse-')
  const stateDir = path.join(root, 'state')
  const targetPath = path.join(root, 'target')
  fs.mkdirSync(path.join(targetPath, 'src'), { recursive: true })
  fs.writeFileSync(path.join(targetPath, 'src/feature.js'), 'export const delivered = true\n')
  const record = makeActiveRecord(21, targetPath)
  const intake = makeIntake(21)
  const worktree = { repoKey: REPO, number: 21, path: targetPath, branch: record.branch, baseCommit: record.baseCommit, initialization: { status: 'done' } }
  const targetEvents = [{ seq: 1, type: 'turn/start', data: {} }, { seq: 2, type: 'assistant/message', data: { message: { content: 'executor still developing' } } }, { seq: 3, type: 'turn/end', data: { reason: { kind: 'completed' } } }]
  const sessions = new Map([[record.sessionId, { id: record.sessionId, events: clone(targetEvents) }]])
  const workspace = { id: 'ws-21', path: targetPath, sessionIds: [record.sessionId] }
  const registry = { list: () => [workspace], get: id => id === workspace.id ? workspace : undefined }
  const agents = new Map([[record.sessionId, { id: record.sessionId, status: 'idle', session: { id: record.sessionId } }]])
  const calls = { create: [], selectModel: [], prompt: [], compactNow: [], preset: [] }
  let promptCount = 0
  const append = (session, type, data = {}) => { const seq = (session.events.at(-1)?.seq ?? 0) + 1; session.events.push({ seq, type, data }) }
  const controller = {
    async create(request) {
      calls.create.push(clone(request))
      const id = 'supervisor-' + calls.create.length
      workspace.sessionIds.push(id)
      sessions.set(id, { id, events: [] })
      agents.set(id, { id, status: 'idle', session: { id } })
      return { sessionId: id }
    },
    async selectModel(request) {
      calls.selectModel.push(clone(request))
      return { selected: { provider: request.provider, model: request.model } }
    },
    async events({ address: { sessionId } }) {
      const session = sessions.get(sessionId)
      if (!session) throw Object.assign(new Error('session not found'), { code: 'session/not-found' })
      return { records: clone(session.events).map(event => ({ type: 'event', event })), hasMore: false }
    },
    async prompt(request) {
      calls.prompt.push(clone(request))
      promptCount += 1
      const session = sessions.get(request.sessionId)
      append(session, 'turn/start')
      const callId = 'call-' + promptCount
      append(session, 'tool/call', { callId, name: 'read', arguments: { file_path: 'src/feature.js' } })
      append(session, 'tool/result', { callId, message: { isError: false, content: [{ type: 'text', text: fs.readFileSync(path.join(targetPath, 'src/feature.js'), 'utf8') }] } })
      append(session, 'assistant/message', { message: { content: promptCount === 1 ? 'VERDICT=aligned\nEVIDENCE=已读 src/feature.js' : '继续沿用上一轮判断：VERDICT=aligned\nEVIDENCE=仍已读 src/feature.js' } })
      append(session, 'turn/end', { reason: { kind: 'completed' } })
      return { accepted: true }
    },
    async rename() { return { title: 'x', seq: 0 } },
  }
  const permissionPresets = { set(session, preset) { calls.preset.push({ sessionId: session.id, preset }) } }
  const compaction = {
    async compactNow(agent) {
      calls.compactNow.push({ sessionId: agent.session.id })
      const session = sessions.get(agent.session.id)
      const startSeq = (session.events.at(-1)?.seq ?? 0) + 1
      session.events.push({ seq: startSeq, type: 'compaction/start', data: { compactionId: 'cmp-' + calls.compactNow.length } })
      session.events.push({ seq: startSeq + 1, type: 'compaction/summary', data: { text: 'supervisor-only summary' } })
      session.events.push({ seq: startSeq + 2, type: 'compaction/end', data: { compactionId: 'cmp-' + calls.compactNow.length } })
      return { compactionId: 'cmp-' + calls.compactNow.length, startSeq, summarySeq: startSeq + 1, endSeq: startSeq + 2, shadowedSeqs: [1] }
    },
  }
  const services = { sessionController: controller, agents, permissionPresets, compaction, workspaceRegistry: registry, sessions: { get: id => agents.get(id) ?? null } }
  const sessionService = createSupervisionSessionService({ stateDir, services, selection: SELECTION, timeoutMs: 500, pollMs: 2, now: () => T0 })
  const executions = { list: () => [record], getByIssue: () => record, getById: () => record, update() { throw new Error('execution must not be updated by patrol controls') } }
  const service = createSupervisionService({
    stateDir,
    intakeStore: { listTakeovers: () => [intake] },
    executionStore: executions,
    worktreeStore: { getByIssue: () => worktree },
    nativeServices: { workspaceRegistry: registry },
    spaces: { getSpace: id => ({ id, lifecycle: undefined }) },
    supervisionSessions: sessionService,
    readEvents: () => [],
    config: { enabled: true, ...SELECTION, fallbackIntervalMs: INTERVAL, concurrency: 1 },
    now: () => T0,
  })
  t.after(() => service.dispose())
  const targetKey = record.issueKey
  const first = await service.checkTargetNow(targetKey)
  assert.equal(first.checked.length, 1)
  assert.equal(first.checked[0].status, 'online')
  assert.equal(first.checked[0].native.sessionId, 'supervisor-1')
  assert.equal(first.checked[0].native.reused, false)
  assert.equal(calls.create.length, 1)
  assert.equal(calls.prompt.length, 1)
  assert.deepEqual(calls.selectModel[0], { sessionId: 'supervisor-1', ...SELECTION })
  const relationKey = supervisionRelationKey({ role: 'executor', id: targetKey, path: targetPath })
  const relationBefore = sessionService.store.load().relations[relationKey]
  assert.equal(relationBefore.sessionId, 'supervisor-1')
  assert.equal(relationBefore.turns.length, 1)
  const targetBefore = clone(sessions.get(record.sessionId).events)
  const paused = await service.setTargetPaused(targetKey, true)
  assert.equal(paused.paused, true)
  assert.equal(sessions.get(record.sessionId).events.length, targetBefore.length, 'pausing patrol never cancels or edits development')
  const pausedCheck = await service.checkTargetNow(targetKey)
  assert.equal(pausedCheck.checked.length, 0)
  assert.ok(pausedCheck.skipped.some(item => item.issueKey === targetKey && item.reason === 'disabled'))
  assert.equal(calls.prompt.length, 1)
  await service.setTargetPaused(targetKey, false)
  const resumed = await service.checkTargetNow(targetKey)
  assert.equal(resumed.checked.length, 1)
  assert.equal(resumed.checked[0].status, 'online')
  assert.equal(resumed.checked[0].native.sessionId, 'supervisor-1', 'resume keeps the same native supervision session')
  assert.equal(resumed.checked[0].native.reused, true)
  assert.equal(calls.create.length, 1, 'no replacement supervisor was created')
  assert.equal(calls.prompt.length, 2)
  assert.deepEqual(calls.prompt.map(call => call.sessionId), ['supervisor-1', 'supervisor-1'])
  const relationAfter = sessionService.store.load().relations[relationKey]
  assert.equal(relationAfter.sessionId, 'supervisor-1')
  assert.equal(relationAfter.turns.length, 2)
  assert.deepEqual(sessions.get(record.sessionId).events, targetBefore, 'target native history stays untouched')
  assert.equal(calls.preset.every(call => call.preset === 'read-only'), true)
})

test('remote target controls stay within visible spaces, preserve existing history permissions and report skip vs completion', async t => {
  const history = openFakeHistory(t)
  const state = new Map([
    ['github.com/acme-org/alpha#22', { issueKey: 'github.com/acme-org/alpha#22', role: 'executor', spaceId: 'space-a', title: 'alpha', enabled: true, paused: false, checkable: true, inFlight: false, status: 'online', state: 'active', reason: null }],
    ['github.com/acme-org/beta#33', { issueKey: 'github.com/acme-org/beta#33', role: 'executor', spaceId: 'space-b', title: 'beta', enabled: true, paused: false, checkable: true, inFlight: false, status: 'online', state: 'active', reason: null }],
  ])
  const calls = []
  const visible = [{ id: 'space-a', name: '工作' }]
  const supervision = {
    inspectionHistory: history,
    inspectionSessionIds: () => [],
    inspectionTargets: ({ allowedSpaceIds = null } = {}) => ({ targets: [...state.values()].filter(item => allowedSpaceIds === null || allowedSpaceIds.includes(item.spaceId)).map(clone), settings: { enabled: true, overallPaused: false, concurrency: 1, intervalMs: INTERVAL } }),
    async setTargetPaused(issueKey, paused) {
      calls.push(['pause', issueKey, paused])
      const current = state.get(issueKey)
      state.set(issueKey, { ...current, paused, enabled: !paused, checkable: !paused, status: paused ? 'disabled' : 'idle', state: paused ? 'paused' : 'active', reason: paused ? 'paused' : null })
      return state.get(issueKey)
    },
    async checkTargetNow(issueKey) {
      calls.push(['check', issueKey])
      const current = state.get(issueKey)
      if (current.paused) return { origin: 'manual', at: AT, managed: 1, due: 0, checked: [], skipped: [{ issueKey, reason: 'disabled' }] }
      state.set(issueKey, { ...current, status: 'online', lastCheckedAt: AT })
      return { origin: 'manual', at: AT, managed: 1, due: 1, checked: [{ issueKey, status: 'online', native: { sessionId: 'supervisor-a' } }], skipped: [] }
    },
  }
  const store = { listSpaces: () => visible }
  const service = Object.assign(Object.create(HiveRemoteService.prototype), { store, supervision, ctx: { get: () => null }, registry: { list: () => [] } })
  const targets = service.inspectionTargets()
  assert.equal(targets.available, true)
  assert.deepEqual(targets.targets.map(item => [item.issueKey, item.spaceName]), [['github.com/acme-org/alpha#22', '工作']])
  assert.equal(JSON.stringify(targets).includes('beta#33'), false)
  // Existing history query still only returns the visible space.
  assert.equal(service.inspectionHistory({}).records.every(record => record.spaceId === 'space-a'), true)
  const hidden = error => error.code === 'hive/inspection-not-found'
  await assert.rejects(service.inspectionSetTargetPaused({ issueKey: 'github.com/acme-org/beta#33', paused: true }), hidden)
  await assert.rejects(service.inspectionCheckNow({ issueKey: 'github.com/acme-org/beta#33' }), hidden)
  await assert.rejects(service.inspectionSetTargetPaused({ issueKey: 'github.com/acme-org/alpha#22', paused: 'yes' }), error => error.code === 'hive/inspection-invalid-input')
  assert.deepEqual(calls, [], 'hidden or malformed requests never reach supervision')
  const paused = await service.inspectionSetTargetPaused({ issueKey: 'github.com/acme-org/alpha#22', paused: true })
  assert.equal(paused.ok, true)
  assert.equal(paused.target.paused, true)
  const skipped = await service.inspectionCheckNow({ issueKey: 'github.com/acme-org/alpha#22' })
  assert.equal(skipped.started, false)
  assert.equal(skipped.checked, null)
  assert.equal(skipped.skipped.reason, 'disabled')
  await service.inspectionSetTargetPaused({ issueKey: 'github.com/acme-org/alpha#22', paused: false })
  const checked = await service.inspectionCheckNow({ issueKey: 'github.com/acme-org/alpha#22' })
  assert.equal(checked.started, true)
  assert.equal(checked.checked.issueKey, 'github.com/acme-org/alpha#22')
  assert.equal(checked.target.paused, false)
  assert.deepEqual(calls, [['pause', 'github.com/acme-org/alpha#22', true], ['check', 'github.com/acme-org/alpha#22'], ['pause', 'github.com/acme-org/alpha#22', false], ['check', 'github.com/acme-org/alpha#22']])
  // Hiding the space removes the target from view and blocks further control.
  visible.length = 0
  assert.deepEqual(service.inspectionTargets().targets, [])
  await assert.rejects(service.inspectionCheckNow({ issueKey: 'github.com/acme-org/alpha#22' }), hidden)
})

function openFakeHistory(t) {
  const root = tempRoot(t, 'hive121-remote-')
  const file = path.join(root, 'inspection-history.json')
  const records = [
    { id: 'inspection-1', seq: 1, spaceId: 'space-a', issueKey: 'github.com/acme-org/alpha#22', role: 'executor', status: 'online', at: AT, verdict: 'aligned' },
    { id: 'inspection-2', seq: 2, spaceId: 'space-b', issueKey: 'github.com/acme-org/beta#33', role: 'executor', status: 'online', at: AT, verdict: 'aligned' },
  ]
  return {
    query({ allowedSpaceIds = null } = {}) { return { limit: 1000, capacity: 1000, total: allowedSpaceIds === null ? 2 : records.filter(r => allowedSpaceIds.includes(r.spaceId)).length, totalRetained: allowedSpaceIds === null ? 2 : 1, pageLimit: 20, offset: 0, countsBySpace: { 'space-a': 1, 'space-b': 1 }, evictedBySpace: {}, records: records.filter(r => allowedSpaceIds === null || allowedSpaceIds.includes(r.spaceId)).map(clone) } },
    get(id) { return records.find(record => record.id === id) },
  }
}
