import { resumeManagement } from './resume-management.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../plugin/dsh-ghost-hive/index.js'
import { getHostEntry } from '../plugin/dsh-ghost-hive/lib/host-registry.js'
import { createSupervisionService } from '../plugin/dsh-ghost-hive/lib/supervision-service.js'
import { createDiagnosisService } from '../plugin/dsh-ghost-hive/lib/diagnosis.js'
import { buildManagedSupervisionTarget } from '../plugin/dsh-ghost-hive/lib/supervision-session.js'
import { explicitSupervisionAnomalies } from '../plugin/dsh-ghost-hive/lib/supervisor.js'

const REPO = 'github.com/acme-org/service'
const SUPERVISOR_SELECTION = { provider: 'magpie-responses', model: 'codex/gpt-6-luna' }
const SOL_SELECTION = { provider: 'sol-independent', model: 'sol-readonly-v1' }
const clone = value => JSON.parse(JSON.stringify(value))
const countPrompts = (calls, marker) => calls.prompt.filter(item => item.content?.[0]?.text?.includes(marker)).length

function fakeCompletionRecord(number, targetPath, execSession) {
  return {
    id: 'execution-' + number, spaceId: 'space-1', repoKey: REPO, number, issueKey: REPO + '#' + number, status: 'running',
    seats: [{ id: 'seat-' + number, slotId: 'slot-' + number, status: 'held', acquiredAt: '2026-12-21T10:00:00.000Z' }],
    sessions: [{ sessionId: execSession, reason: 'initial', workspaceId: 'ws-exec' }],
    sessionId: execSession, originalSessionId: execSession, worktreePath: targetPath,
    branch: 'issue/' + number, baseCommit: 'a'.repeat(40),
    deliveries: [{ id: 'delivery-' + number, sessionId: execSession, status: 'observed', endKind: 'completed', endSeq: 12 }],
    compaction: { count: 0 }, tests: [], lastError: null,
  }
}

function normalRecord(number, targetPath, execSession) {
  const record = fakeCompletionRecord(number, targetPath, execSession)
  record.deliveries = [{ id: 'delivery-' + number, sessionId: execSession, status: 'accepted', endKind: null, endSeq: null }]
  return record
}

function buildTargetFixture(root, { number = 22, execSession = 'exec-' + number, extraSessions = [], anomaly = true } = {}) {
  const targetPath = path.join(root, 'worktree-' + number)
  fs.mkdirSync(path.join(targetPath, 'src'), { recursive: true })
  fs.writeFileSync(path.join(targetPath, 'src/feature.js'), 'export function delivered() { return "REQ-001 check has no test output" }\n')
  const workspaceId = 'ws-exec-' + number
  const workspace = { id: workspaceId, path: targetPath, sessionIds: [execSession, ...extraSessions] }
  const record = anomaly ? fakeCompletionRecord(number, targetPath, execSession) : normalRecord(number, targetPath, execSession)
  record.sessions[0].workspaceId = workspaceId
  const intake = {
    id: 'intake-' + number, spaceId: 'space-1', repoKey: REPO, number,
    url: 'https://github.com/acme-org/service/issues/' + number, title: 'Deliver feature ' + number,
    issueState: 'OPEN', bodyExcerpt: 'REQ-001: every delivered check must include a test.', bodyTruncated: false,
  }
  const worktree = { repoKey: REPO, number, path: targetPath, branch: record.branch, baseCommit: record.baseCommit, initialization: { status: 'done' } }
  const registry = { list: () => [workspace], get: id => id === workspace.id ? workspace : null }
  return { targetPath, workspace, record, intake, worktree, registry, task: { record, intake, worktree } }
}

// Shared native controller/session host for real native supervision and Sol diagnosis services.
function createNativeHost() {
  const workspaceList = []
  const registry = { list: () => workspaceList, get: id => workspaceList.find(item => item.id === id) ?? null }
  const agents = new Map()
  const sessions = new Map()
  const calls = { create: [], selectModel: [], prompt: [], preset: [], injected: [] }
  let counter = 0
  let supervisionResponder = null
  let diagnosisResponder = null
  const append = (session, type, data = {}) => {
    const seq = (session.events.at(-1)?.seq ?? 0) + 1
    session.events.push({ seq, type, data })
  }
  const addWorkspace = workspace => { workspaceList.push(workspace); return workspace }
  const addAgent = id => {
    const agent = { id, session: { id }, status: 'idle', inject(message) {
      calls.injected.push({ sessionId: id, message: clone(message) })
      if (!sessions.has(id)) sessions.set(id, { id, events: [] })
      append(sessions.get(id), 'agent/inbox/spliced', { inserted: [clone(message)] })
    } }
    agents.set(id, agent)
    if (!sessions.has(id)) sessions.set(id, { id, events: [] })
    return agent
  }
  const addSession = (id, workspace) => {
    const session = { id, events: [] }
    sessions.set(id, session)
    addAgent(id)
    if (workspace && !workspace.sessionIds.includes(id)) workspace.sessionIds.push(id)
    return session
  }
  addAgent('owner-session')
  addAgent('manager-session')
  const emitRead = (session, callId, text) => {
    append(session, 'tool/call', { callId, name: 'read', arguments: { file_path: 'src/feature.js' } })
    append(session, 'tool/result', { callId, message: { toolCallId: callId, isError: false, content: [{ type: 'text', text }] } })
  }
  const controller = {
    async create(request) {
      calls.create.push(clone(request))
      const workspace = workspaceList.find(item => item.id === request.workspaceId)
      if (!workspace) throw new Error('workspace missing: ' + request.workspaceId)
      const id = 'native-session-' + (++counter)
      addSession(id, workspace)
      return { sessionId: id, agentPreset: null }
    },
    async selectModel(request) { calls.selectModel.push(clone(request)); return { selected: { provider: request.provider, model: request.model } } },
    async events({ address: { sessionId } }) {
      const session = sessions.get(sessionId)
      if (!session) throw new Error('session not found: ' + sessionId)
      return { records: clone(session.events).map(event => ({ type: 'event', event })), hasMore: false }
    },
    async prompt(request) {
      calls.prompt.push(clone(request))
      const text = request.content?.[0]?.text ?? ''
      const session = sessions.get(request.sessionId)
      const workspace = workspaceList.find(item => item.sessionIds.includes(request.sessionId))
      const source = fs.readFileSync(path.join(workspace.path, 'src/feature.js'), 'utf8')
      append(session, 'agent/inbox/spliced', { inserted: [{ id: 'prompt-' + calls.prompt.length, role: 'user', content: request.content, source: { kind: 'user', rpcId: request.requestId } }] })
      if (text.includes('[HIVE-SUPERVISION]')) {
        if (supervisionResponder) {
          const decision = await supervisionResponder({ sessionId: request.sessionId, text })
          if (decision?.throwError) throw decision.throwError
          append(session, 'turn/start')
          emitRead(session, 'sup-read-' + calls.prompt.length, source)
          append(session, 'assistant/message', { message: { content: [{ type: 'text', text: decision.reply }] } })
          append(session, 'turn/end')
          return { accepted: true }
        }
        append(session, 'turn/start')
        emitRead(session, 'sup-read-' + calls.prompt.length, source)
        append(session, 'assistant/message', { message: { content: [{ type: 'text', text: 'VERDICT=deviation\nEVIDENCE=read src/feature.js\nFINDING=REQ-001 still lacks test evidence.' }] } })
        append(session, 'turn/end')
        return { accepted: true }
      }
      if (diagnosisResponder) {
        const decision = await diagnosisResponder({ sessionId: request.sessionId, text })
        if (decision?.throwError) throw decision.throwError
        append(session, 'turn/start')
        emitRead(session, 'diag-read-' + calls.prompt.length, source)
        append(session, 'assistant/message', { message: { content: [{ type: 'text', text: decision.reply }] } })
        append(session, 'turn/end', { reason: { kind: decision.endKind ?? 'completed' } })
        return { accepted: true }
      }
      append(session, 'turn/start')
      emitRead(session, 'diag-read-' + calls.prompt.length, source)
      append(session, 'assistant/message', { message: { content: [{ type: 'text', text: 'DIAGNOSIS=solution\nCAUSE=Completion evidence contradicts saved receipts.\nACTION=Verify delivery receipts and tests before reporting completion.\nEVIDENCE=read src/feature.js' }] } })
      append(session, 'turn/end')
      return { accepted: true }
    },
    async rename() { return { title: '', seq: 0 } },
  }
  const permissionPresets = { set(session, preset) { calls.preset.push({ sessionId: session.id, preset }) } }
  const compaction = {
    async compactNow(agent) {
      const session = sessions.get(agent.session.id)
      const startSeq = (session.events.at(-1)?.seq ?? 0) + 1
      session.events.push({ seq: startSeq, type: 'compaction/start', data: { compactionId: 'cmp-' + calls.prompt.length } })
      session.events.push({ seq: startSeq + 1, type: 'compaction/summary', data: { text: 'summary' } })
      session.events.push({ seq: startSeq + 2, type: 'compaction/end', data: { compactionId: 'cmp-' + calls.prompt.length } })
      return { compactionId: 'cmp-' + calls.prompt.length, startSeq, summarySeq: startSeq + 1, endSeq: startSeq + 2, summary: [{ type: 'text', text: 'summary' }] }
    },
  }
  const services = { sessionController: controller, agents, sessions: { get: id => sessions.get(id) ?? null }, permissionPresets, compaction, workspaceRegistry: registry }
  return {
    workspaceList, registry, agents, sessions, calls, addWorkspace, addSession, services, controller,
    setSupervisionResponder: fn => { supervisionResponder = fn },
    setDiagnosisResponder: fn => { diagnosisResponder = fn },
  }
}

test('managed supervision includes native test receipts only from this session, worktree and branch', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sup-test-receipts-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const { record, registry, intake, worktree } = buildTargetFixture(root)
  const run = { sessionId: record.sessionId, branch: record.branch, cwd: record.worktreePath, rootCallId: 'call-1',
    commandDigest: 'a'.repeat(64), head: 'b'.repeat(40), callSeq: 12, exitCode: 0 }
  record.testRuns = [run, { ...run, sessionId: 'other' }, { ...run, cwd: root }, { ...run, branch: 'other' },
    { ...run, callSeq: 15, rootCallId: 'call-2', exitCode: 1 }]
  const { target } = buildManagedSupervisionTarget({ record, intake, worktree, workspaceRegistry: registry })
  const tests = target.evidenceContext.progress.tests
  assert.deepEqual(tests.map(item => [item.callSeq, item.head, item.exitCode]), [[12, run.head, 0], [15, run.head, 1]])
  assert.ok(tests.every(item => !Object.hasOwn(item, 'commandDigest')))
})

test('explicitSupervisionAnomalies selects deterministic receipt contradictions, not ordinary active work', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive119-explicit-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const bad = buildTargetFixture(root, { number: 31, anomaly: true })
  const good = buildTargetFixture(root, { number: 32, anomaly: false })
  const explicit = explicitSupervisionAnomalies({ record: bad.record, intake: bad.intake, events: [] })
  assert.equal(explicit.length, 1)
  assert.equal(explicit[0].kind, 'fake-completion')
  assert.deepEqual(explicitSupervisionAnomalies({ record: good.record, intake: good.intake, events: [] }), [])
})

test('unit service: active close never calls local patrol, skips periodic timer, hands clear anomaly to Sol and honors overall pause', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive119-unit-off-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const bad = buildTargetFixture(root, { number: 41, anomaly: true })
  const good = buildTargetFixture(root, { number: 42, anomaly: false })
  const observeCalls = []
  const handoffs = []
  const paused = { value: false }
  const observer = { observe: async () => { observeCalls.push(1); throw new Error('patrol must be off') } }
  const diagnosis = {
    observeAnomaly: async input => { handoffs.push(input); return { action: 'diagnosis', status: 'fix-requested', requestId: 'req-1' } },
    observeDeviation: async () => { throw new Error('must not use online deviation path while disabled') },
  }
  const service = createSupervisionService({
    stateDir: path.join(root, 'state'),
    intakeStore: { listTakeovers: () => [bad.intake, good.intake] },
    executionStore: { list: () => [bad.record, good.record], getByIssue: () => bad.record, getById: () => bad.record },
    worktreeStore: { getByIssue: (_repo, n) => (n === 41 ? bad.worktree : good.worktree) },
    nativeServices: { workspaceRegistry: bad.registry },
    supervisionSessions: observer, diagnosis,
    isPaused: () => paused.value,
    config: { enabled: false, provider: SUPERVISOR_SELECTION.provider, model: SUPERVISOR_SELECTION.model },
    timers: { setTimeout: () => ({ unref() {} }), clearTimeout() {} },
  })
  const scan = await service.scan('fallback')
  assert.equal(observeCalls.length, 0)
  assert.equal(service.fallbackScheduled(), false, 'global off arms no periodic patrol timer')
  assert.equal(handoffs.length, 1)
  assert.equal(handoffs[0].task.record.issueKey, bad.record.issueKey)
  assert.ok(handoffs[0].findings.some(item => item.kind === 'fake-completion'))
  assert.equal(scan.checked.find(item => item.issueKey === good.record.issueKey).status, 'disabled')
  paused.value = true
  const pausedScan = await service.scan('fallback')
  assert.equal(pausedScan.skipped, 'overall-paused')
  assert.equal(handoffs.length, 1)
  assert.equal(observeCalls.length, 0)
})

test('offline supervision rechecks the exact execution round before routing a completion contradiction to Sol', t => checkLateObservation(t, 'offline'))

for (const change of ['new delivery', 'seat released', 'in-review', 'fix-requested', 'unchanged']) {
  test('online supervision rechecks the executor before diagnosis: ' + change, t => checkLateObservation(t, change))
}

for (const enabled of [true, false]) {
  test(`queued checks discard a replaced delivery in the same executor session (patrol ${enabled})`, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-queued-round-'))
    t.after(() => fs.rmSync(root, { recursive: true, force: true }))
    const first = buildTargetFixture(root, { number: 51 })
    const second = buildTargetFixture(root, { number: 52 })
    const records = [first.record, second.record]
    const calls = []
    const enter = key => {
      calls.push(key)
      if (key !== first.record.issueKey) return
      const next = structuredClone(second.record)
      next.deliveries.push({ ...next.deliveries[0], id: 'replacement', endSeq: 24 })
      records[1] = next
    }
    const service = createSupervisionService({
      stateDir: path.join(root, 'state'),
      intakeStore: { listTakeovers: () => [first.intake, second.intake] },
      executionStore: { list: () => records, getById: id => records.find(r => r.id === id) },
      worktreeStore: { getByIssue: (_, n) => n === 51 ? first.worktree : second.worktree },
      nativeServices: { workspaceRegistry: { list: () => [first.workspace, second.workspace] } },
      supervisionSessions: { observe: async target => { enter(target.id); return { status: 'aligned', response: 'VERDICT=aligned' } } },
      diagnosis: { observeAnomaly: async ({ task }) => enter(task.record.issueKey) },
      config: { enabled, ...SUPERVISOR_SELECTION, concurrency: 1 },
      timers: { setTimeout: () => ({ unref() {} }), clearTimeout() {} },
    })
    t.after(() => service.dispose())
    const scan = await service.scan('manual', { force: true })
    assert.deepEqual(calls, [first.record.issueKey])
    if (enabled) assert.ok(scan.skipped.some(s => s.issueKey === second.record.issueKey && s.reason === 'target-changed'))
    const key = second.record.issueKey
    const target = svc => svc.inspectionTargets({ allowedSpaceIds: ['space-1'] }).targets.find(row => row.issueKey === key)
    const skip = target(service).lastQueuedSkip
    assert.equal(skip?.reason, 'round-changed')
    assert.equal(skip.deliveryId, 'delivery-52')
    assert.equal(skip.sessionId, second.record.sessionId)
    assert.equal(skip.origin, 'manual')
    assert.ok(Date.parse(skip.at) >= Date.parse(skip.selectedAt))
    assert.deepEqual(service.store.get(key).checks, [])
    assert.equal(service.store.get(key).lastCheckedAt, null)
    assert.equal(service.inspectionHistory.query({}).records.some(r => r.issueKey === key), false)
    assert.equal(target(service).inFlight, false)
    await service.scan('manual', { force: true, issueKeys: [second.record.issueKey] })
    assert.deepEqual(calls, [first.record.issueKey, second.record.issueKey])
    service.dispose()
    const restarted = createSupervisionService({ stateDir: path.join(root, 'state'),
      intakeStore: { listTakeovers: () => [second.intake] }, executionStore: { list: () => records } })
    t.after(() => restarted.dispose())
    assert.deepEqual(target(restarted).lastQueuedSkip, skip)
    assert.deepEqual(restarted.inspectionTargets({ allowedSpaceIds: [] }).targets, [])
    records[1] = { ...records[1], sessionId: 'replacement-session' }
    assert.equal(target(restarted).lastQueuedSkip, undefined)
  })
}

async function checkLateObservation(t, change) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-late-result-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const fx = buildTargetFixture(root, { number: 55 })
  let current = fx.record
  let review = null
  let observations = 0
  const calls = []
  const service = createSupervisionService({
    stateDir: path.join(root, 'state'),
    intakeStore: { listTakeovers: () => [fx.intake] },
    executionStore: { list: () => [current], getByIssue: () => current },
    reviewStore: { getLatestByIssue: () => review },
    worktreeStore: { getByIssue: () => fx.worktree },
    spaces: { getSpace: () => ({ id: 'space-1', lifecycle: { state: 'active' } }) },
    nativeServices: { workspaceRegistry: fx.registry },
    supervisionSessions: { observe: async () => {
      observations++
      current = structuredClone(current)
      if (change === 'offline' || change === 'seat released') {
        current.status = 'settled'
        current.seats[0].status = 'released'
      }
      if (change === 'new delivery') current.deliveries.push({ ...current.deliveries[0], id: 'next' })
      if (change === 'in-review' || change === 'fix-requested') review = { status: change }
      if (change !== 'offline') return { status: 'deviation', rawVerdict: 'deviation', sessionId: 'observer',
        evidence: ['read src/feature.js'], findings: ['Missing test evidence'],
        response: 'VERDICT=deviation\nEVIDENCE=read src/feature.js\nFINDING=Missing test evidence' }
      return { status: 'unavailable', reason: 'target-history-changed-during-compaction' }
    } },
    diagnosis: { observeDeviation: async input => { calls.push(input) }, observeAnomaly: async input => { calls.push(input) } },
    config: { enabled: true, provider: SUPERVISOR_SELECTION.provider, model: SUPERVISOR_SELECTION.model },
    timers: { setTimeout: () => ({ unref() {} }), clearTimeout() {} },
  })
  const scan = await service.scan('manual')
  if (change !== 'offline') assert.equal(scan.checked[0].status, 'online')
  assert.equal(observations, 1)
  assert.equal(calls.length, change === 'unchanged' ? 1 : 0, change)
  if (change !== 'offline' && change !== 'unchanged') {
    assert.equal(scan.checked[0].native.status, 'deviation')
    assert.equal(scan.checked[0].diagnosis.reason, review ? 'independent-review-active' : 'target-changed')
  }
}

test('unit service: accidental offline only hands clear anomaly, never periodic Sol patrol, and respects space pause', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive119-unit-online-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const bad = buildTargetFixture(root, { number: 51, anomaly: true })
  const good = buildTargetFixture(root, { number: 52, anomaly: false })
  let observeCount = 0
  const handoffs = []
  let spacePaused = false
  const observer = {
    observe: async () => {
      observeCount += 1
      return { status: 'unavailable', reason: 'supervisor-prompt-failed', prompted: false }
    },
  }
  const diagnosis = {
    observeAnomaly: async input => { handoffs.push(input); return { action: 'diagnosis', status: 'diagnosis-pending', requestId: 'r-' + handoffs.length } },
  }
  const service = createSupervisionService({
    stateDir: path.join(root, 'state'),
    intakeStore: { listTakeovers: () => [bad.intake, good.intake] },
    executionStore: { list: () => [bad.record, good.record], getByIssue: (repo, n) => (n === 51 ? bad.record : good.record) },
    worktreeStore: { getByIssue: (_repo, n) => (n === 51 ? bad.worktree : good.worktree) },
    spaces: { getSpace: () => ({ id: 'space-1', lifecycle: { state: spacePaused ? 'paused' : 'active' } }) },
    nativeServices: { workspaceRegistry: { list: () => [bad.workspace, good.workspace], get: id => [bad.workspace, good.workspace].find(item => item.id === id) ?? null } },
    supervisionSessions: observer, diagnosis,
    config: { enabled: true, provider: SUPERVISOR_SELECTION.provider, model: SUPERVISOR_SELECTION.model, fallbackIntervalMs: 60000 },
    timers: { setTimeout: () => ({ unref() {} }), clearTimeout() {} },
    now: () => Date.parse('2026-12-21T12:00:00.000Z'),
  })
  const first = await service.scan('manual')
  assert.equal(first.checked.length, 2)
  assert.equal(observeCount, 2, 'local patrol still probes for recovery')
  assert.equal(handoffs.length, 1, 'only clear anomaly goes to Sol; ordinary target is not patrolled by Sol')
  assert.equal(handoffs[0].task.record.issueKey, bad.record.issueKey)
  spacePaused = true
  const second = await service.scan('manual', { tasks: [bad.task] })
  assert.equal(second.due, 0)
  assert.equal(handoffs.length, 1)
})

test('direct diagnosis service deduplicates persistent anomaly across repeat calls, restart and pause without touching native approval', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive119-dedup-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const host = createNativeHost()
  const fx = buildTargetFixture(root, { number: 61 })
  host.addWorkspace(fx.workspace)
  host.addSession(fx.record.sessionId, fx.workspace)
  const stateDir = path.join(root, 'state')
  let paused = false
  let spaceState = 'active'
  const makeService = () => createDiagnosisService({
    stateDir, intakeStore: { listTakeovers: () => [fx.intake] },
    executionStore: { list: () => [fx.record], getByIssue: () => fx.record, getById: () => fx.record },
    reviewStore: { getLatestByIssue: () => null },
    spaces: { getSpace: () => spaceState && ({ lifecycle: { state: spaceState } }) }, nativeServices: host.services, selection: SOL_SELECTION, timeoutMs: 1000, pollMs: 2,
    isPaused: () => paused, now: () => Date.parse('2026-12-21T12:00:00.000Z'),
  })
  const targetInput = { target: { id: fx.record.issueKey, role: 'executor', sessionId: fx.record.sessionId, workspaceId: fx.workspace.id, path: fx.targetPath, requirement: { source: fx.intake.url, title: fx.intake.title, text: fx.intake.bodyExcerpt, complete: true }, evidenceContext: {} } }
  const findings = explicitSupervisionAnomalies({ record: fx.record, intake: fx.intake })
  const service = makeService()
  for (const state of ['archived', null]) {
    spaceState = state
    assert.equal((await service.observeAnomaly({ task: fx.task, findings, targetInput })).status, 'paused')
    assert.equal(host.calls.create.length, 0)
  }
  spaceState = 'active'
  const first = await service.observeAnomaly({ task: fx.task, findings, targetInput, source: 'supervision-disabled' })
  assert.equal(first.status, 'fix-requested')
  assert.equal(first.diagnosis.verdict, 'solution')
  assert.equal(countPrompts(host.calls, '[HIVE-DIAGNOSIS]'), 1)
  assert.equal(countPrompts(host.calls, '[HIVE-SUPERVISION]'), 0)
  assert.equal(host.calls.create.length, 1, 'only independent Sol session created')
  const solSession = host.calls.prompt[0].sessionId
  assert.notEqual(solSession, fx.record.sessionId)
  assert.equal(host.calls.selectModel.find(item => item.sessionId === solSession).provider, SOL_SELECTION.provider)
  assert.ok(host.calls.preset.some(item => item.sessionId === solSession && item.preset === 'read-only'))
  assert.equal(host.calls.injected.length, 1)
  assert.equal(host.calls.injected[0].sessionId, fx.record.sessionId)
  assert.match(host.calls.injected[0].message.content[0].text, /\[HIVE-DIAGNOSIS-FIX/)

  for (let i = 0; i < 3; i += 1) {
    const again = await service.observeAnomaly({ task: fx.task, findings, targetInput, source: 'supervision-disabled' })
    assert.equal(again.requestId, first.requestId)
    assert.equal(again.deduplicated, true)
  }
  const reopened = makeService()
  const afterRestart = await reopened.observeAnomaly({ task: fx.task, findings, targetInput, source: 'supervision-disabled' })
  assert.equal(afterRestart.requestId, first.requestId)
  assert.equal(countPrompts(host.calls, '[HIVE-DIAGNOSIS]'), 1)
  assert.equal(host.calls.injected.length, 1)

  paused = true
  const findings2 = [...findings, { kind: 'overreach', summary: '同时占用多个正式席位', evidence: ['席位 seat-2 held'] }]
  const whilePaused = await reopened.observeAnomaly({ task: fx.task, findings: findings2, targetInput })
  assert.equal(whilePaused.reason, 'overall-paused')
  assert.equal(countPrompts(host.calls, '[HIVE-DIAGNOSIS]'), 1)
  paused = false
  const empty = await reopened.observeAnomaly({ task: fx.task, findings: [], targetInput })
  assert.equal(empty.reason, 'no-explicit-anomaly')
  assert.equal(host.calls.selectModel.some(item => item.sessionId === fx.record.sessionId), false, 'executor model and native approval are never selected or replayed')
  assert.equal(fs.readFileSync(path.join(fx.targetPath, 'src/feature.js'), 'utf8'), 'export function delivered() { return "REQ-001 check has no test output" }\n')
})

function bootProduction(t, configExtra = {}, reuse = null) {
  const root = reuse?.root ?? fs.mkdtempSync(path.join(os.tmpdir(), 'hive119-prod-'))
  const host = reuse?.host ?? createNativeHost()
  for (const cleanup of host.__pluginCleanups ?? []) { try { cleanup() } catch { /* best effort */ } }
  host.__pluginCleanups = []
  if (!reuse) {
    t.after(() => {
      for (const cleanup of host.__pluginCleanups ?? []) { try { cleanup() } catch { /* best effort */ } }
      host.__pluginCleanups = []
      fs.rmSync(root, { recursive: true, force: true })
    })
  }
  let lifecycleTool
  const effects = []
  const noop = () => {}
  const stubs = {
    tools: { register: tool => { if (tool.name === 'hive_lifecycle') lifecycleTool = tool } }, commands: { register: noop }, userQuestions: {},
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: host.registry, sessionController: host.controller, sessions: host.services.sessions, agents: host.agents,
    permissionPresets: host.services.permissionPresets, compaction: host.services.compaction, llm: {}, jobs: {}, subagents: {},
  }
  const ctx = {
    get: name => stubs[name], on: () => () => {}, emit: noop,
    effect: (factory, label) => { const dispose = factory(); if (typeof dispose === 'function') effects.push(dispose); return dispose },
    reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    workspaceRegistry: host.registry,
    inject: (_deps, callback) => callback(ctx),
  }
  apply(ctx, {
    stateDir: path.join(root, 'state'),
    capacityDispatchOverride: () => {},
    ...configExtra,
  })
  const cleanEffects = () => { for (const dispose of effects.splice(0).reverse()) { try { dispose() } catch { /* best effort */ } } }
  host.__pluginCleanups.push(cleanEffects)
  const entry = getHostEntry('dsh-ghost-hive')
  assert.ok(entry?.supervision && entry.diagnosis && entry.capacityService, 'real production entry services registered')
  const space = entry.store.listSpaces()[0] ?? entry.store.createSpace({ name: 'Synthetic probe' })
  const attach = fx => {
    fx.record.spaceId = fx.intake.spaceId = space.id
    host.addWorkspace(fx.workspace)
    if (!entry.store.getSpace(space.id).repo) {
      entry.store.bindWorkspace({
        spaceId: space.id, workspace: fx.workspace,
        repoFacts: {
          gitRoot: fx.targetPath, repoName: 'service',
          remote: { name: 'origin', url: path.join(root, 'origin.git'), host: 'github.com', owner: 'acme-org', repo: 'service' },
          devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
          account: { status: 'verified', login: 'alice', host: 'github.com' },
        },
      })
      entry.store.setManagerSession({ spaceId: space.id, sessionId: 'manager-session' })
      fx.workspace.sessionIds.push('manager-session')
    }
    host.addSession(fx.record.sessionId, fx.workspace)
    entry.worktreeStore.register({ spaceId: space.id, repoKey: fx.record.repoKey, repoIdentity: fx.targetPath, number: fx.record.number, path: fx.targetPath, branch: fx.record.branch, baseRef: 'main', baseCommit: fx.record.baseCommit })
    entry.worktreeStore.update(entry.worktreeStore.getByIssue(fx.record.repoKey, fx.record.number).id, item => { item.initialization = { status: 'done' } })
  }
  const resume = () => resumeManagement(lifecycleTool, 'manager-session', entry.store.getSpace(space.id).repo.workspacePath)
  return { root, host, entry, attach, resume }
}

test('production entry: active close hands clear anomaly directly to independent Sol, pause not auto-handled, resume/restart deduplicated', async t => {
  const boot = bootProduction(t, {
    supervisorEnabled: false, supervisorProvider: SUPERVISOR_SELECTION.provider, supervisorModel: SUPERVISOR_SELECTION.model,
    diagnosisProvider: SOL_SELECTION.provider, diagnosisModel: SOL_SELECTION.model,
  })
  const fx = buildTargetFixture(boot.root, { number: 71, anomaly: true })
  boot.attach(fx)
  await boot.resume()
  assert.equal(boot.entry.supervision.status().status, 'disabled')

  boot.entry.capacityService.pause()
  const paused = await boot.entry.supervision.scan('fallback', { tasks: [fx.task] })
  assert.equal(paused.skipped, 'overall-paused')
  assert.equal(countPrompts(boot.host.calls, '[HIVE-DIAGNOSIS]'), 0, 'global pause is not auto-handled')
  assert.equal(countPrompts(boot.host.calls, '[HIVE-SUPERVISION]'), 0)
  await boot.entry.capacityService.resume()

  const first = await boot.entry.supervision.scan('fallback', { tasks: [fx.task] })
  assert.equal(first.checked[0].status, 'disabled')
  assert.equal(first.checked[0].diagnosis.status, 'fix-requested')
  assert.equal(countPrompts(boot.host.calls, '[HIVE-DIAGNOSIS]'), 1)
  assert.equal(countPrompts(boot.host.calls, '[HIVE-SUPERVISION]'), 0, 'closed local patrol makes zero patrol prompts')
  assert.equal(boot.entry.supervision.fallbackScheduled(), false)

  await boot.entry.supervision.scan('fallback', { tasks: [fx.task] })
  await boot.entry.supervision.scan('manual', { tasks: [fx.task] })
  assert.equal(countPrompts(boot.host.calls, '[HIVE-DIAGNOSIS]'), 1, 'same anomaly is deduplicated across scan origins')
  assert.equal(boot.host.calls.injected.filter(item => item.message.content?.[0]?.text?.includes('[HIVE-DIAGNOSIS-FIX')).length, 1)

  // Reboot same persisted stateDir with a fresh production plugin instance: still deduplicated.
  const reboot = bootProduction(t, {
    supervisorEnabled: false, supervisorProvider: SUPERVISOR_SELECTION.provider, supervisorModel: SUPERVISOR_SELECTION.model,
    diagnosisProvider: SOL_SELECTION.provider, diagnosisModel: SOL_SELECTION.model,
  }, { root: boot.root, host: boot.host })
  const frozen = await reboot.entry.supervision.scan('fallback', { tasks: [fx.task] })
  assert.equal(frozen.skipped, 'overall-paused')
  await reboot.resume()
  const afterRestart = await reboot.entry.supervision.scan('fallback', { tasks: [fx.task] })
  assert.equal(afterRestart.checked[0].diagnosis.deduplicated, true)
  assert.equal(countPrompts(boot.host.calls, '[HIVE-DIAGNOSIS]'), 1)
  assert.equal(countPrompts(boot.host.calls, '[HIVE-SUPERVISION]'), 0)
  assert.equal(boot.host.calls.injected.filter(item => item.message.content?.[0]?.text?.includes('[HIVE-DIAGNOSIS-FIX')).length, 1)
  assert.equal(fs.readFileSync(path.join(fx.targetPath, 'src/feature.js'), 'utf8'), 'export function delivered() { return "REQ-001 check has no test output" }\n')
})

test('production entry: accidental offline hands only clear anomaly to Sol, Sol never patrols normally, recovery patrol resumes without reprocessing same anomaly', async t => {
  const boot = bootProduction(t, {
    supervisorEnabled: true, supervisorProvider: SUPERVISOR_SELECTION.provider, supervisorModel: SUPERVISOR_SELECTION.model,
    supervisorTimeoutMs: 1500, diagnosisTimeoutMs: 1500,
    diagnosisProvider: SOL_SELECTION.provider, diagnosisModel: SOL_SELECTION.model,
  })
  const bad = buildTargetFixture(boot.root, { number: 81, anomaly: true })
  const good = buildTargetFixture(boot.root, { number: 82, anomaly: false })
  boot.attach(bad)
  boot.attach(good)
  await boot.resume()

  boot.host.setSupervisionResponder(async () => ({ throwError: Object.assign(new Error('local model offline'), { code: 'NO_ADAPTER' }) }))
  const first = await boot.entry.supervision.scan('manual', { tasks: [bad.task, good.task] })
  assert.equal(first.checked.length, 2)
  assert.ok(countPrompts(boot.host.calls, '[HIVE-SUPERVISION]') >= 2, 'local patrol probes happened')
  assert.equal(countPrompts(boot.host.calls, '[HIVE-DIAGNOSIS]'), 1, 'only clear anomaly triggered Sol')
  assert.equal(first.checked.find(item => item.issueKey === bad.record.issueKey).diagnosis.status, 'fix-requested')

  await boot.entry.supervision.scan('manual', { tasks: [good.task, bad.task] })
  assert.equal(countPrompts(boot.host.calls, '[HIVE-DIAGNOSIS]'), 1, 'Sol does not take over periodic patrol of normal active tasks')

  const supBefore = countPrompts(boot.host.calls, '[HIVE-SUPERVISION]')
  boot.host.setSupervisionResponder(async () => ({ reply: 'VERDICT=deviation\nEVIDENCE=read src/feature.js\nFINDING=completion receipt contradiction remains' }))
  const recovered = await boot.entry.supervision.scan('manual', { tasks: [bad.task] })
  assert.equal(countPrompts(boot.host.calls, '[HIVE-SUPERVISION]'), supBefore + 1, 'local patrol resumes after recovery')
  assert.equal(recovered.checked[0].status, 'online')
  assert.equal(countPrompts(boot.host.calls, '[HIVE-DIAGNOSIS]'), 1, 'recovery does not reprocess same anomaly in Sol')
  assert.equal(boot.entry.diagnosis.requests().filter(item => item.issueKey === bad.record.issueKey).length, 1)
  assert.equal(boot.host.calls.injected.filter(item => item.message.content?.[0]?.text?.includes('[HIVE-DIAGNOSIS-FIX')).length, 1)
  const solPrompt = boot.host.calls.prompt.find(item => item.content?.[0]?.text?.includes('[HIVE-DIAGNOSIS]'))
  assert.equal(boot.host.calls.selectModel.find(item => item.sessionId === solPrompt.sessionId).provider, SOL_SELECTION.provider)
  assert.ok(boot.host.calls.selectModel.some(item => item.sessionId !== solPrompt.sessionId && item.provider === SUPERVISOR_SELECTION.provider && item.model === SUPERVISOR_SELECTION.model))
})

test('production entry: ordinary deviation correction reaches the original executor with a real inbox receipt and never starts Sol', async t => {
  const boot = bootProduction(t, {
    supervisorEnabled: true, supervisorProvider: SUPERVISOR_SELECTION.provider, supervisorModel: SUPERVISOR_SELECTION.model,
    supervisorTimeoutMs: 1500, diagnosisTimeoutMs: 1500,
    diagnosisProvider: SOL_SELECTION.provider, diagnosisModel: SOL_SELECTION.model,
  })
  const fx = buildTargetFixture(boot.root, { number: 91, anomaly: false })
  boot.attach(fx)
  await boot.resume()
  boot.host.setSupervisionResponder(async () => ({ reply: 'VERDICT=deviation\nEVIDENCE=read src/feature.js\nFINDING=REQ-001 still lacks test evidence.' }))

  boot.entry.capacityService.pause()
  const paused = await boot.entry.supervision.scan('manual', { tasks: [fx.task] })
  assert.equal(paused.skipped, 'overall-paused')
  assert.equal(boot.host.calls.prompt.length, 0, 'overall pause blocks both patrol and diagnosis model calls')
  assert.equal(boot.host.calls.injected.length, 0)
  assert.equal(boot.entry.diagnosis.requests().length, 0)
  await boot.entry.capacityService.resume()

  const scan = await boot.entry.supervision.scan('manual', { tasks: [fx.task] })
  assert.equal(scan.checked[0].status, 'online')
  assert.equal(scan.checked[0].diagnosis.action, 'correction')
  assert.equal(scan.checked[0].diagnosis.status, 'corrected')
  assert.equal(countPrompts(boot.host.calls, '[HIVE-DIAGNOSIS]'), 0, 'ordinary omission never starts independent Sol')
  assert.equal(countPrompts(boot.host.calls, '[HIVE-SUPERVISION]'), 1)
  assert.equal(boot.host.calls.create.length, 1, 'only the read-only supervisor session is created')
  assert.equal(boot.host.calls.selectModel.length, 1)
  assert.equal(boot.host.calls.selectModel[0].provider, SUPERVISOR_SELECTION.provider)
  assert.equal(boot.host.calls.selectModel[0].model, SUPERVISOR_SELECTION.model)
  assert.equal(boot.host.calls.selectModel.some(item => item.model === SOL_SELECTION.model), false)
  assert.equal(boot.host.calls.preset.some(item => item.sessionId === fx.record.sessionId), false, 'correction does not change executor permissions')
  assert.equal(boot.host.calls.injected.length, 1)
  assert.equal(boot.host.calls.injected[0].sessionId, fx.record.sessionId)
  const injected = boot.host.calls.injected[0].message
  assert.ok(injected.source.kind === 'hive-deviation-correction')
  assert.match(injected.content[0].text, /\[HIVE-DEVIATION-CORRECT/)
  const execEvents = boot.host.sessions.get(fx.record.sessionId).events
  const spliced = execEvents.find(event => event.type === 'agent/inbox/spliced' && event.data?.inserted?.some(message => message.id === injected.id))
  assert.ok(spliced, 'the executor native log holds the durable inbox splice receipt')
  assert.equal(execEvents.some(event => event.type === 'turn/start' || event.type === 'user/message'), false, 'notice is non-waking and does not replace execution')
  const stored = boot.entry.diagnosis.requests().find(item => item.issueKey === fx.record.issueKey)
  assert.equal(stored.status, 'corrected')
  assert.equal(stored.correction.status, 'delivered')
  assert.equal(stored.correction.noticeId, injected.id)
  assert.equal(stored.correction.receipt.found, true)
  assert.equal(stored.correction.receipt.source, 'durable-log')
  assert.equal(stored.correction.receipt.seq, spliced.seq)
})

test('production entry: complex deviation records real Sol prompt/turn/read receipts, delivers fix to the executor, and duplicate scans never restart Sol', async t => {
  const boot = bootProduction(t, {
    supervisorEnabled: true, supervisorProvider: SUPERVISOR_SELECTION.provider, supervisorModel: SUPERVISOR_SELECTION.model,
    supervisorTimeoutMs: 1500, diagnosisTimeoutMs: 1500,
    diagnosisProvider: SOL_SELECTION.provider, diagnosisModel: SOL_SELECTION.model,
  })
  const fx = buildTargetFixture(boot.root, { number: 92, anomaly: false })
  boot.attach(fx)
  await boot.resume()
  const original = fs.readFileSync(path.join(fx.targetPath, 'src/feature.js'), 'utf8')
  boot.host.setSupervisionResponder(async () => ({ reply: 'VERDICT=deviation\nEVIDENCE=read src/feature.js\nFINDING=REQ-001 still lacks test evidence.\nFINDING=REQ-002 error handling is absent.' }))

  const first = await boot.entry.supervision.scan('manual', { tasks: [fx.task] })
  assert.equal(first.checked[0].diagnosis.status, 'fix-requested')
  assert.equal(countPrompts(boot.host.calls, '[HIVE-DIAGNOSIS]'), 1)
  assert.equal(countPrompts(boot.host.calls, '[HIVE-SUPERVISION]'), 1)
  assert.equal(boot.host.calls.create.length, 2, 'one supervisor session plus one independent Sol session')
  const solPrompt = boot.host.calls.prompt.find(item => item.content?.[0]?.text?.includes('[HIVE-DIAGNOSIS]'))
  const supervisorPrompt = boot.host.calls.prompt.find(item => item.content?.[0]?.text?.includes('[HIVE-SUPERVISION]'))
  assert.notEqual(solPrompt.sessionId, supervisorPrompt.sessionId)
  assert.notEqual(solPrompt.sessionId, fx.record.sessionId)
  assert.notEqual(solPrompt.sessionId, 'owner-session')
  assert.ok(boot.host.calls.preset.some(item => item.sessionId === solPrompt.sessionId && item.preset === 'read-only'))
  assert.ok(boot.host.calls.selectModel.some(item => item.sessionId === solPrompt.sessionId && item.provider === SOL_SELECTION.provider && item.model === SOL_SELECTION.model))
  assert.ok(boot.host.calls.selectModel.some(item => item.sessionId === supervisorPrompt.sessionId && item.provider === SUPERVISOR_SELECTION.provider && item.model === SUPERVISOR_SELECTION.model))
  assert.equal(boot.host.calls.injected.length, 1)
  assert.equal(boot.host.calls.injected[0].sessionId, fx.record.sessionId)
  const injected = boot.host.calls.injected[0].message
  assert.match(injected.content[0].text, /\[HIVE-DIAGNOSIS-FIX/)
  const execEvents = boot.host.sessions.get(fx.record.sessionId).events
  const spliced = execEvents.find(event => event.type === 'agent/inbox/spliced' && event.data?.inserted?.some(message => message.id === injected.id))
  assert.ok(spliced)
  assert.equal(execEvents.some(event => event.type === 'turn/start' || event.type === 'user/message'), false, 'routing a conclusion does not take over execution')
  const stored = boot.entry.diagnosis.requests().find(item => item.issueKey === fx.record.issueKey)
  assert.equal(stored.status, 'fix-requested')
  assert.equal(stored.diagnosis.sessionId, solPrompt.sessionId)
  assert.equal(stored.diagnosis.lastAttempt.receipt.prompt.found, true)
  assert.equal(stored.diagnosis.lastAttempt.receipt.prompt.source, 'durable-log')
  assert.equal(stored.diagnosis.lastAttempt.receipt.prompt.rpcId, solPrompt.requestId)
  assert.equal(typeof stored.diagnosis.lastAttempt.receipt.turnEndSeq, 'number')
  assert.ok(stored.diagnosis.lastAttempt.receipt.turnEndSeq > stored.diagnosis.lastAttempt.receipt.prompt.seq)
  assert.deepEqual(stored.diagnosis.evidenceFiles, ['src/feature.js'])
  assert.equal(stored.route.status, 'delivered')
  assert.equal(stored.route.noticeId, injected.id)
  assert.equal(stored.route.receipt.found, true)
  assert.equal(stored.route.receipt.source, 'durable-log')
  assert.equal(stored.route.receipt.seq, spliced.seq)

  const second = await boot.entry.supervision.scan('manual', { tasks: [fx.task] })
  assert.equal(second.checked[0].diagnosis.status, 'fix-requested')
  assert.equal(countPrompts(boot.host.calls, '[HIVE-DIAGNOSIS]'), 1, 'duplicate scan never restarts the Sol session or prompt')
  assert.equal(boot.host.calls.create.length, 2)
  assert.equal(boot.host.calls.injected.length, 1, 'the correction conclusion is never replayed')
  assert.equal(boot.entry.diagnosis.requests().filter(item => item.issueKey === fx.record.issueKey).length, 1)
  assert.equal(fs.readFileSync(path.join(fx.targetPath, 'src/feature.js'), 'utf8'), original, 'diagnosis never edits the executor worktree')
})

test('production entry: completed no-solution escalates to the registered owner with a durable receipt and duplicate scans do not restart Sol', async t => {
  const boot = bootProduction(t, {
    supervisorEnabled: true, supervisorProvider: SUPERVISOR_SELECTION.provider, supervisorModel: SUPERVISOR_SELECTION.model,
    supervisorTimeoutMs: 1500, diagnosisTimeoutMs: 1500,
    diagnosisProvider: SOL_SELECTION.provider, diagnosisModel: SOL_SELECTION.model,
  })
  const fx = buildTargetFixture(boot.root, { number: 93, anomaly: false })
  boot.attach(fx)
  await boot.resume()
  const space = boot.entry.store.listSpaces()[0]
  boot.entry.store.setOwnerSession({ spaceId: space.id, sessionId: 'owner-session', workspaceId: fx.workspace.id })
  boot.host.addSession('owner-session', fx.workspace)
  boot.host.setSupervisionResponder(async () => ({ reply: 'VERDICT=deviation\nEVIDENCE=read src/feature.js\nFINDING=REQ-001 still lacks test evidence.\nFINDING=REQ-002 error handling is absent.' }))
  boot.host.setDiagnosisResponder(async () => ({ reply: 'DIAGNOSIS=no-solution\nCAUSE=The product contract contradicts itself and needs an owner decision.\nEVIDENCE=read src/feature.js' }))

  const first = await boot.entry.supervision.scan('manual', { tasks: [fx.task] })
  assert.equal(first.checked[0].diagnosis.status, 'escalated')
  assert.equal(first.checked[0].diagnosis.escalation.targetRole, 'repo-owner')
  assert.equal(first.checked[0].diagnosis.escalation.sessionId, 'owner-session')
  assert.equal(countPrompts(boot.host.calls, '[HIVE-DIAGNOSIS]'), 1)
  assert.equal(boot.host.calls.injected.length, 1)
  assert.equal(boot.host.calls.injected[0].sessionId, 'owner-session')
  const injected = boot.host.calls.injected[0].message
  assert.equal(injected.source.kind, 'hive-diagnosis-escalation')
  assert.match(injected.content[0].text, /\[HIVE-DIAGNOSIS-ESCALATION/)
  assert.match(injected.content[0].text, /targetRole=repo-owner/)
  const ownerEvents = boot.host.sessions.get('owner-session').events
  const spliced = ownerEvents.find(event => event.type === 'agent/inbox/spliced' && event.data?.inserted?.some(message => message.id === injected.id))
  assert.ok(spliced, 'the escalation recipient native log holds the durable inbox splice receipt')
  assert.equal(ownerEvents.some(event => event.type === 'turn/start' || event.type === 'user/message'), false, 'escalation is a non-waking notice, not an automatic model turn')
  assert.equal(boot.host.calls.prompt.some(item => item.sessionId === 'owner-session'), false)
  const stored = boot.entry.diagnosis.requests().find(item => item.issueKey === fx.record.issueKey)
  assert.equal(stored.status, 'escalated')
  assert.equal(stored.diagnosis.verdict, 'no-solution')
  assert.equal(stored.escalation.targetRole, 'repo-owner')
  assert.equal(stored.escalation.sessionId, 'owner-session')
  assert.equal(stored.escalation.status, 'delivered')
  assert.equal(stored.escalation.noticeId, injected.id)
  assert.equal(stored.escalation.receipt.found, true)
  assert.equal(stored.escalation.receipt.source, 'durable-log')
  assert.equal(stored.escalation.receipt.seq, spliced.seq)
  assert.equal(stored.route, null)

  const targetInput = buildManagedSupervisionTarget({ record: fx.record, intake: fx.intake, worktree: fx.worktree, workspaceRegistry: boot.host.registry })
  const repeatedResult = { ok: true, status: 'online', native: { status: 'deviation', rawVerdict: 'deviation', sessionId: first.checked[0].native.sessionId, findings: ['REQ-001 still lacks test evidence.', 'REQ-002 error handling is absent.'] } }
  const second = await boot.entry.diagnosis.observeDeviation({ task: fx.task, result: repeatedResult, targetInput, review: null, intake: fx.intake })
  assert.equal(second.status, 'escalated')
  assert.equal(second.requestId, stored.id)
  const reboot = bootProduction(t, {
    supervisorEnabled: true, supervisorProvider: SUPERVISOR_SELECTION.provider, supervisorModel: SUPERVISOR_SELECTION.model,
    supervisorTimeoutMs: 1500, diagnosisTimeoutMs: 1500,
    diagnosisProvider: SOL_SELECTION.provider, diagnosisModel: SOL_SELECTION.model,
  }, { root: boot.root, host: boot.host })
  await reboot.resume()
  const afterRestart = await reboot.entry.diagnosis.observeDeviation({ task: fx.task, result: repeatedResult, targetInput, review: null, intake: fx.intake })
  assert.equal(afterRestart.status, 'escalated')
  assert.equal(afterRestart.requestId, stored.id)
  assert.equal(countPrompts(boot.host.calls, '[HIVE-DIAGNOSIS]'), 1, 'duplicate scan never restarts Sol')
  assert.equal(boot.host.calls.create.length, 2)
  assert.equal(boot.host.calls.injected.length, 1, 'the owner escalation is never replayed after verified delivery')
  assert.equal(boot.entry.diagnosis.requests().filter(item => item.issueKey === fx.record.issueKey).length, 1)
})
