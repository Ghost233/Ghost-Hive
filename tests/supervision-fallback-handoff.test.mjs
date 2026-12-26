import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../plugin/dsh-ghost-hive/index.js'
import { getHostEntry } from '../plugin/dsh-ghost-hive/lib/host-registry.js'
import { createSupervisionService } from '../plugin/dsh-ghost-hive/lib/supervision-service.js'
import { createDiagnosisService } from '../plugin/dsh-ghost-hive/lib/diagnosis.js'
import { resumeFixture } from '../scripts/hive-supervis-probe/resume-fixture.mjs'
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
  const addWorkspace = workspace => { workspaceList.push(workspace); return workspace }
  const addAgent = id => {
    const agent = { id, session: { id }, status: 'idle', inject(message) { calls.injected.push({ sessionId: id, message: clone(message) }) } }
    agents.set(id, agent)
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
  const append = (session, type, data = {}) => {
    const seq = (session.events.at(-1)?.seq ?? 0) + 1
    session.events.push({ seq, type, data })
  }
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
  }
}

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
  const effects = []
  const noop = () => {}
  const stubs = {
    tools: { register: noop }, commands: { register: noop }, userQuestions: {},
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
    host.addSession(fx.record.sessionId, fx.workspace)
    entry.worktreeStore.register({ spaceId: space.id, repoKey: fx.record.repoKey, repoIdentity: fx.targetPath, number: fx.record.number, path: fx.targetPath, branch: fx.record.branch, baseRef: 'main', baseCommit: fx.record.baseCommit })
    entry.worktreeStore.update(entry.worktreeStore.getByIssue(fx.record.repoKey, fx.record.number).id, item => { item.initialization = { status: 'done' } })
  }
  return { root, host, entry, attach }
}

test('production entry: active close hands clear anomaly directly to independent Sol, pause not auto-handled, resume/restart deduplicated', async t => {
  const boot = bootProduction(t, {
    supervisorEnabled: false, supervisorProvider: SUPERVISOR_SELECTION.provider, supervisorModel: SUPERVISOR_SELECTION.model,
    diagnosisProvider: SOL_SELECTION.provider, diagnosisModel: SOL_SELECTION.model,
  })
  const fx = buildTargetFixture(boot.root, { number: 71, anomaly: true })
  boot.attach(fx)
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
  await resumeFixture(reboot.entry.lifecycle)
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
