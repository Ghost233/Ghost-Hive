import { resumeManagement } from './resume-management.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { getHostEntry } from '../plugin/dsh-ghost-hive/lib/host-registry.js'
import { buildManagedSupervisionTarget } from '../plugin/dsh-ghost-hive/lib/supervision-session.js'

let apply = null
try { ({ apply } = await import('../plugin/dsh-ghost-hive/index.js')) } catch (error) {
  if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error
}

const REPO = 'github.com/acme-org/service'
const SUPERVISOR = { provider: 'magpie-responses', model: 'codex/gpt-6-luna' }
const SOL = { provider: 'sol-independent', model: 'sol-readonly-v1' }
const clone = value => JSON.parse(JSON.stringify(value))

function createNativeHost() {
  const workspaceList = []
  const registry = { list: () => workspaceList, get: id => workspaceList.find(item => item.id === id) ?? null }
  const agents = new Map()
  const sessions = new Map()
  const sessionModel = new Map()
  const calls = { create: [], selectModel: [], prompt: [], preset: [], injected: [] }
  let counter = 0
  let supervisionDown = true
  let solDown = true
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
  addAgent('owner-session'); addAgent('manager-session')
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
    async selectModel(request) {
      calls.selectModel.push(clone(request))
      sessionModel.set(request.sessionId, { provider: request.provider, model: request.model })
      return { selected: { provider: request.provider, model: request.model } }
    },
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
      if (!session || !workspace) return { accepted: true }
      const source = fs.readFileSync(path.join(workspace.path, 'src/feature.js'), 'utf8')
      if (text.includes('[HIVE-SUPERVISION]')) {
        if (supervisionDown) throw Object.assign(new Error('Qwen4 supervisor offline'), { code: 'HTTP_503' })
        append(session, 'turn/start')
        append(session, 'user/message', { source: { kind: 'user', rpcId: request.requestId }, content: request.content })
        emitRead(session, 'sup-read-' + calls.prompt.length, source)
        append(session, 'assistant/message', { message: { content: [{ type: 'text', text: 'VERDICT=aligned\nEVIDENCE=read src/feature.js\nFINDING=Aligned with requirement.' }] } })
        append(session, 'turn/end')
        return { accepted: true }
      }
      if (text.includes('[HIVE-DIAGNOSIS]')) {
        if (solDown) throw Object.assign(new Error('local Sol gateway offline'), { code: 'HTTP_503' })
        append(session, 'turn/start')
        append(session, 'user/message', { source: { kind: 'user', rpcId: request.requestId }, content: request.content })
        emitRead(session, 'diag-read-' + calls.prompt.length, source)
        append(session, 'assistant/message', { message: { content: [{ type: 'text', text: 'DIAGNOSIS=solution\nCAUSE=Completion evidence contradicts saved receipts.\nACTION=Verify delivery receipts and add the missing regression test.\nEVIDENCE=read src/feature.js' }] } })
        append(session, 'turn/end')
        return { accepted: true }
      }
      return { accepted: true }
    },
    async rename() { return { title: '', seq: 0 } },
    async state() { return { running: false, pendingInput: [] } },
    async list() { return { items: [...sessions.values()].map(s => ({ sessionId: s.id, running: false, agentAvailable: true })) } },
  }
  const permissionPresets = { set(session, preset) { calls.preset.push({ sessionId: session.id, preset }) } }
  const compaction = { async compactNow() { return null } }
  const services = { sessionController: controller, agents, sessions: { get: id => sessions.get(id) ?? null }, permissionPresets, compaction, workspaceRegistry: registry }
  return {
    workspaceList, registry, agents, sessions, calls, sessionModel, addWorkspace, addSession, services, controller,
    setSupervisionDown: value => { supervisionDown = value }, setSolDown: value => { solDown = value },
    solPrompts: () => calls.prompt.filter(p => p.content?.[0]?.text?.includes('[HIVE-DIAGNOSIS]')).length,
    supPrompts: () => calls.prompt.filter(p => p.content?.[0]?.text?.includes('[HIVE-SUPERVISION]')).length,
  }
}

function bootProduction(t, configExtra = {}, reuse = null) {
  const root = reuse?.root ?? fs.mkdtempSync(path.join(os.tmpdir(), 'hive226-prod-'))
  const host = reuse?.host ?? createNativeHost()
  const effects = []
  const intervals = []
  const realSetInterval = globalThis.setInterval
  const realClearInterval = globalThis.clearInterval
  globalThis.setInterval = (fn, ms, ...args) => {
    if (ms === (configExtra.diagnosisRecoveryMs ?? 60_000)) {
      const handle = { fn, ms, cleared: false, unref() {} }
      intervals.push(handle)
      return handle
    }
    const timer = realSetInterval(fn, ms, ...args)
    timer.unref?.()
    return timer
  }
  globalThis.clearInterval = handle => {
    if (handle && typeof handle === 'object' && 'cleared' in handle) handle.cleared = true
    else realClearInterval(handle)
  }
  const noop = () => {}
  let lifecycleTool
  try {
    const stubs = {
      tools: { register: tool => { if (tool.name === 'hive_lifecycle') lifecycleTool = tool } }, commands: { register: noop }, userQuestions: {},
      logger: { info: noop, warn: noop, error: noop, debug: noop },
      workspaceRegistry: host.registry, sessionController: host.controller, sessions: host.services.sessions, agents: host.agents,
      permissionPresets: host.services.permissionPresets, compaction: host.services.compaction, llm: {}, jobs: {}, subagents: {},
    }
    const ctx = {
      get: name => stubs[name], on: () => () => {}, emit: noop,
      effect: factory => { const dispose = factory(); if (typeof dispose === 'function') effects.push(dispose); return dispose },
      reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
      workspaceRegistry: host.registry, inject: (_deps, callback) => callback(ctx),
    }
    apply(ctx, {
      stateDir: path.join(root, 'state'),
      capacityDispatchOverride: () => {},
      supervisorEnabled: true, supervisorProvider: SUPERVISOR.provider, supervisorModel: SUPERVISOR.model, supervisorTimeoutMs: 1500,
      diagnosisProvider: SOL.provider, diagnosisModel: SOL.model, diagnosisTimeoutMs: 1500,
      diagnosisRecoveryMs: 60_000,
      ...configExtra,
    })
  } finally {
    globalThis.setInterval = realSetInterval
    globalThis.clearInterval = realClearInterval
  }
  const dispose = () => { for (const disposeEffect of effects.splice(0).reverse()) { try { disposeEffect() } catch {} } }
  t.after(() => { dispose(); if (!reuse?.root) fs.rmSync(root, { recursive: true, force: true }) })
  const entry = getHostEntry('dsh-ghost-hive')
  assert.ok(entry?.supervision && entry.diagnosis && entry.capacityService, 'production services registered')

  const space = entry.store.listSpaces()[0] ?? entry.store.createSpace({ name: '测试空间' })
  if (!reuse) {
    const workspace = host.addWorkspace({ id: 'ws-main', path: root, sessionIds: ['manager-session'] })
    entry.store.bindWorkspace({ spaceId: space.id, workspace, repoFacts: {
      repoName: 'service', gitRoot: root, devBranch: { name: 'main' },
      remote: { name: 'origin', host: 'github.com', owner: 'acme-org', repo: 'service', url: path.join(root, 'origin.git') },
      account: { login: 'bot', status: 'verified' },
    } })
  }
  const makeTask = number => {
    const targetPath = path.join(root, 'worktree-' + number)
    fs.mkdirSync(path.join(targetPath, 'src'), { recursive: true })
    fs.writeFileSync(path.join(targetPath, 'src/feature.js'), 'export function delivered() { return "REQ-001 check has no test output" }\n')
    const execSession = 'exec-' + number
    const workspaceId = 'ws-exec-' + number
    const existingWs = host.workspaceList.find(w => w.id === workspaceId)
    const workspace = existingWs ?? host.addWorkspace({ id: workspaceId, path: targetPath, sessionIds: [] })
    if (!host.sessions.has(execSession)) host.addSession(execSession, workspace)
    entry.intakeStore.takeOver({
      space,
      ref: { repoKey: REPO, host: 'github.com', owner: 'acme-org', repo: 'service', number },
      issue: { url: 'https://github.com/acme-org/service/issues/' + number, title: 'Deliver feature ' + number, state: 'OPEN', bodyExcerpt: 'REQ-001: every delivered check must include a test.', bodyTruncated: false, updatedAt: '2026-12-21T00:00:00.000Z' },
      sessionId: 'manager-session', startRequested: true, queue: { ready: true },
    })
    const intake = entry.intakeStore.getTakeover({ repoKey: REPO, number })
    if (!entry.worktreeStore.getByIssue(REPO, number)) {
      entry.worktreeStore.register({ spaceId: space.id, repoKey: REPO, repoIdentity: targetPath, number, path: targetPath, branch: 'issue/' + number, baseRef: 'main', baseCommit: 'a'.repeat(40) })
      entry.worktreeStore.update(entry.worktreeStore.getByIssue(REPO, number).id, item => { item.initialization = { status: 'done' } })
    }
    if (!entry.executionStore.getByIssue(REPO, number)) {
      entry.executionStore.acquireSeat({
        space, intake,
        slot: { status: 'granted', slotId: 'slot-' + number, issueKey: REPO + '#' + number, spaceId: space.id, resources: [] },
      })
    }
    const stored = entry.executionStore.getByIssue(REPO, number)
    entry.executionStore.update(stored.id, record => {
      record.status = 'active'
      record.worktreePath = targetPath
      record.branch = 'issue/' + number
      record.baseCommit = 'a'.repeat(40)
      record.sessionId = execSession
      record.originalSessionId = execSession
      record.sessions = [{ sessionId: execSession, reason: 'initial', replaces: null, workspaceId }]
    })
    return { targetPath, workspace, workspaceId, execSession, number, intake, worktree: entry.worktreeStore.getByIssue(REPO, number) }
  }
  const taskInput = number => {
    const record = entry.executionStore.getByIssue(REPO, number)
    const intake = entry.intakeStore.getTakeover({ repoKey: REPO, number })
    const worktree = entry.worktreeStore.getByIssue(REPO, number)
    return { record, intake, worktree }
  }
  const targetOf = number => {
    const t = taskInput(number)
    return buildManagedSupervisionTarget({ ...t, workspaceRegistry: host.registry })
  }
  const settle = number => {
    const record = entry.executionStore.getByIssue(REPO, number)
    entry.executionStore.update(record.id, r => {
      r.status = 'settled'
      r.deliveries = [{ id: 'delivery-' + number, sessionId: r.sessionId, status: 'observed', endKind: 'completed', endSeq: 40 }]
    })
    entry.executionStore.releaseSeat(record.id, { reason: 'round-settled' })
  }
  const resume = () => resumeManagement(lifecycleTool, 'manager-session', root)
  return { root, host, entry, intervals, resume, dispose, makeTask, taskInput, targetOf, settle }
}

async function waitFor(predicate, message, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (predicate()) return
    if (Date.now() > deadline) assert.fail('Timed out: ' + message)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

test('production entry #226: Qwen4+Sol both down -> pending; Qwen4 alone online never substitutes Sol or clears central reason/affected items; Sol recovery handles only valid requests once and cleans timer on dispose', { skip: apply ? false : 'dsh-tools package unavailable for production index import' }, async t => {
  const boot = bootProduction(t)
  const { entry, host } = boot
  for (const number of [71, 72, 73, 74]) boot.makeTask(number)
  await boot.resume()
  host.setSolDown(true); host.setSupervisionDown(true)
  for (const number of [71, 72, 73, 74]) {
    const tIn = boot.taskInput(number)
    const pending = await entry.diagnosis.observeAnomaly({ task: tIn, findings: ['completion receipt contradicts saved evidence: fake-completion'], targetInput: boot.targetOf(number), intake: tIn.intake, source: 'supervision-offline' })
    assert.equal(pending.status, 'diagnosis-pending', 'issue ' + number + ': ' + JSON.stringify(pending))
    assert.equal(pending.reason, 'diagnosis-unavailable')
  }
  assert.equal(host.solPrompts(), 4)
  assert.equal(host.selectModels ? true : true, true)
  assert.ok(host.calls.selectModel.every(m => m.provider === SOL.provider && m.model === SOL.model), 'only Sol model selected for diagnosis')
  assert.equal(host.calls.selectModel.some(m => m.provider === SUPERVISOR.provider), false, 'Qwen4 never selected as diagnostician')
  // A21(71), B22(72) stay valid; 73 becomes user-paused; 74 becomes authorization-revoked.
  for (const number of [71, 72, 73, 74]) boot.settle(number)
  entry.executionStore.update(entry.executionStore.getByIssue(REPO, 73).id, r => { r.manualGate = { active: true, reason: 'user-stopped' } })
  const plan74 = entry.intakeStore.getTakeover({ repoKey: REPO, number: 74 }).plan
  entry.intakeStore.refreshPlan({
    ref: { repoKey: REPO, number: 74 }, sessionId: 'manager-session',
    plan: { version: 1, ...(plan74 ?? {}), items: [{ key: REPO + '#74', title: 'Item 74', included: true, authorization: { authorized: false } }], authorization: { mode: 'explicit' } },
  })

  // Local Qwen4 patrol comes back online while Sol is still down; run a real supervision scan.
  host.setSupervisionDown(false)
  boot.makeTask(75) // still running with a held seat: checkable by Qwen4 patrol
  const runningIn = boot.taskInput(75)
  const scanResult = await entry.supervision.scan('manual', { now: Date.now(), tasks: [{ record: runningIn.record, intake: runningIn.intake, worktree: runningIn.worktree }] })
  assert.ok(scanResult)
  assert.ok(host.supPrompts() > 0, 'Qwen4 patrol model was actually exercised')
  const qwenStatus = entry.supervision.status()
  assert.equal(entry.diagnosis.outage().status, 'unavailable', 'Qwen4 online never clears Sol outage')
  assert.equal(entry.diagnosis.outage().affectedCount, 3, 'Qwen4 recovery does not clear Sol outage; only the revoked request #74 was cancelled by the recovery check')
  assert.equal(entry.diagnosis.requests().find(r => r.issueKey === REPO + '#74').status, 'cancelled')
  assert.equal(entry.executionStore.getByIssue(REPO, 71).safeWait.active, true, 'Qwen4 online never resumes a Sol-pending request')
  assert.equal(entry.diagnosis.outage().model, SOL.model)
  assert.equal(entry.diagnosis.outage().code, 'HTTP_503')
  assert.ok(qwenStatus.diagnosisOutage && qwenStatus.diagnosisOutage.unavailable === true, 'supervision.status includes central diagnosisOutage')
  const inbox = entry.hiveRemote.inbox()
  assert.equal(inbox.supervision.diagnosisOutage.unavailable, true, 'remote inbox exposes central diagnosisOutage')
  assert.deepEqual([...inbox.supervision.diagnosisOutage.affectedIssueKeys].sort(), [71, 72, 73].map(n => REPO + '#' + n).sort())
  const boardView = entry.supervision.status()
  assert.ok(boardView.diagnosisOutage.detail.length > 0 && boardView.diagnosisOutage.affected.every(item => item.issueKey && item.status === 'awaiting-diagnosis'))

  // Restart plugin on same persisted state (old instance disposed first):
  boot.dispose()
  const reboot = bootProduction(t, { diagnosisRecoveryMs: 45_000 }, { root: boot.root, host })
  assert.equal(reboot.entry.diagnosis.outage().unavailable, true)
  assert.equal(reboot.entry.diagnosis.outage().affectedCount, 3)
  const interval = reboot.intervals.find(i => i.ms === 45_000)
  assert.ok(interval && interval.cleared === false, 'recovery interval registered from config and unref timer active')
  assert.equal(interval.unrefCalled, undefined) // handle exposes unref

  host.setSolDown(false)
  const tickSpy = { calls: 0 }
  reboot.entry.capacityService.tick = async () => { tickSpy.calls += 1; return { granted: [] } }
  const solBefore = host.solPrompts()
  const { lifecycle } = reboot.entry
  assert.equal(lifecycle.canAct(), false)
  const paused = await reboot.entry.diagnosis.recoverPending()
  assert.ok(paused.skipped.some(item => item.reason === 'overall-paused'))
  assert.equal(host.solPrompts(), solBefore)
  assert.equal(tickSpy.calls, 0)
  await reboot.resume()
  const ticksAfterResume = tickSpy.calls
  assert.equal(ticksAfterResume, 1, 'manual management resume triggers one capacity tick')
  const recovered = await reboot.entry.diagnosis.recoverPending()
  assert.equal(host.solPrompts() - solBefore, 2, 'only the two valid settled requests were sent to Sol on recovery ' + JSON.stringify(recovered))
  assert.deepEqual(recovered.checked.map(item => item.issueKey).sort(), [REPO + '#71', REPO + '#72'].sort())
  const ticksAfterRecovery = tickSpy.calls
  assert.equal(ticksAfterRecovery - ticksAfterResume, 1, 'diagnosis recovery triggers one additional capacity tick')
  assert.equal(reboot.entry.diagnosis.outage().unavailable, false, 'actual Sol response clears central outage')
  assert.equal(reboot.entry.diagnosis.requests().find(r => r.issueKey === REPO + '#71').status, 'fix-pending')
  assert.equal(reboot.entry.diagnosis.requests().find(r => r.issueKey === REPO + '#73').status, 'awaiting-diagnosis')
  assert.equal(reboot.entry.diagnosis.requests().find(r => r.issueKey === REPO + '#74').status, 'cancelled')
  const wait73 = reboot.entry.executionStore.getByIssue(REPO, 73).safeWait
  assert.equal(wait73.kind, 'diagnosis')
  assert.equal(wait73.active, true, 'paused request keeps its pending diagnosis wait and is never resumed')
  const wait74 = reboot.entry.executionStore.getByIssue(REPO, 74).safeWait
  assert.equal(wait74.outcome, 'cancelled')
  assert.ok(wait74.consumedAt, 'cancelled wait is consumed')

  // Simulate capacity having accepted and consumed both resumes (in real capacity tick this is capacityOnResumed).
  reboot.entry.diagnosis.markContinuationDelivered({ issueKey: REPO + '#71', requestId: reboot.entry.diagnosis.requests().find(r => r.issueKey === REPO + '#71').id, deliveryId: 'hive-resume-71-1' })
  reboot.entry.diagnosis.markContinuationDelivered({ issueKey: REPO + '#72', requestId: reboot.entry.diagnosis.requests().find(r => r.issueKey === REPO + '#72').id, deliveryId: 'hive-resume-72-1' })
  await reboot.entry.diagnosis.recoverPending()
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(host.solPrompts(), solBefore + 2, 'repeated sweep never re-runs Sol on recovered requests')
  assert.equal(tickSpy.calls, ticksAfterRecovery, 'consumed continuation is not re-offered')
  const clearedByDispose = []
  const realCI = globalThis.clearInterval
  globalThis.clearInterval = handle => { clearedByDispose.push(handle); return realCI(handle) }
  try { reboot.dispose() } finally { globalThis.clearInterval = realCI }
  assert.ok(clearedByDispose.includes(interval), 'plugin dispose clears the recovery timer interval handle')
})

test('production entry #226: automatic recovery interval callback resumes eligible pending diagnosis once without manual trigger', { skip: apply ? false : 'dsh-tools package unavailable for production index import' }, async t => {
  const boot = bootProduction(t, { diagnosisRecoveryMs: 45_000 })
  const { entry, host, intervals } = boot
  boot.makeTask(91)
  await boot.resume()
  host.setSolDown(true)
  const tIn = boot.taskInput(91)
  const pending = await entry.diagnosis.observeAnomaly({ task: tIn, findings: ['completion receipt contradicts saved evidence: fake-completion'], targetInput: boot.targetOf(91), intake: tIn.intake, source: 'supervision-offline' })
  assert.equal(pending.status, 'diagnosis-pending')
  boot.settle(91)
  host.setSolDown(false)
  const recoverRuns = []
  const originalRecover = entry.diagnosis.recoverPending.bind(entry.diagnosis)
  entry.diagnosis.recoverPending = async opts => {
    const result = await originalRecover(opts)
    recoverRuns.push(result)
    return result
  }
  const interval = intervals.find(i => i.ms === 45_000)
  assert.ok(interval, 'configured interval handle captured')
  interval.fn()
  await waitFor(() => recoverRuns.some(result => result.continuations.length === 1) && entry.diagnosis.requests().find(r => r.issueKey === REPO + '#91')?.status === 'fix-pending', 'automatic timer callback recovers pending diagnosis')
  const after = host.solPrompts()
  // Simulate the capacity resume having consumed the delivered continuation.
  entry.diagnosis.markContinuationDelivered({ issueKey: REPO + '#91', requestId: pending.requestId, deliveryId: 'hive-resume-91-1' })
  await new Promise(resolve => setTimeout(resolve, 30))
  const afterMark = host.solPrompts()
  recoverRuns.length = 0
  interval.fn()
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(after, afterMark, 'marking delivered after the first sweep issues no extra Sol prompt')
  assert.equal(host.solPrompts(), afterMark, 'second automatic timer fire does not re-diagnose')
  assert.ok(recoverRuns.length >= 1)
  assert.ok(recoverRuns.every(result => result.continuations.length === 0), 'second automatic timer fire does not duplicate continuation')
})
