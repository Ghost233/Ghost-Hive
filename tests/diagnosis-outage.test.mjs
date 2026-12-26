import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createDiagnosisService, openDiagnosisStore } from '../plugin/dsh-ghost-hive/lib/diagnosis.js'
import { buildManagedSupervisionTarget } from '../plugin/dsh-ghost-hive/lib/supervision-session.js'
import { explicitSupervisionAnomalies } from '../plugin/dsh-ghost-hive/lib/supervisor.js'

const REPO = 'github.com/acme-org/service'
const SOL = { provider: 'sol-local', model: 'sol-diagnosis' }
const SUPERVISOR = { provider: 'magpie-responses', model: 'codex/gpt-6-luna' }
const clone = value => JSON.parse(JSON.stringify(value))

function makeHost(t, { issues = [22, 23], solDown = true, now = Date.now } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive226-unit-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const calls = { create: [], prompt: [], selectModel: [], preset: [], injected: [], continuation: [] }
  const agents = new Map()
  const sessions = new Map()
  const workspaces = []
  let seq = 0
  const addWorkspace = (id, p) => { const w = { id, path: p, sessionIds: [] }; workspaces.push(w); return w }
  const addSession = (id, workspace) => {
    const session = { id, events: [] }; sessions.set(id, session)
    agents.set(id, { id, session: { id }, status: 'idle', inject(message) { calls.injected.push({ sessionId: id, message: clone(message) }) } })
    if (workspace && !workspace.sessionIds.includes(id)) workspace.sessionIds.push(id)
    return session
  }
  const append = (session, type, data = {}) => { const s = ++seq; session.events.push({ seq: s, type, data }); return s }
  const registry = { list: () => workspaces, get: id => workspaces.find(w => w.id === id) ?? null }
  let solFailure = solDown ? Object.assign(new Error('local Sol gateway offline'), { code: 'HTTP_503' }) : null
  let solReply = 'DIAGNOSIS=solution\nCAUSE=The delivered change lacks the required regression test.\nACTION=Add the missing test for the delivered behavior and rerun it.\nEVIDENCE=read src/feature.js'
  let solRead = true
  const controller = {
    async create({ workspaceId }) {
      calls.create.push({ workspaceId })
      const workspace = registry.get(workspaceId)
      if (!workspace) throw new Error('workspace missing: ' + workspaceId)
      const id = 'sol-session-' + calls.create.length
      addSession(id, workspace)
      return { sessionId: id }
    },
    async selectModel(request) {
      calls.selectModel.push(clone(request))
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
      if (!text.includes('[HIVE-DIAGNOSIS]')) {
        calls.continuation.push({ executedPrompt: true, sessionId: request.sessionId })
        return { accepted: true }
      }
      if (solFailure) throw solFailure
      const session = sessions.get(request.sessionId)
      append(session, 'turn/start', {})
      append(session, 'user/message', { source: { kind: 'user', rpcId: request.requestId }, content: request.content })
      if (solRead) {
        const callId = 'diag-read-' + calls.prompt.length
        append(session, 'tool/call', { callId, name: 'read', arguments: { file_path: 'src/feature.js' } })
        append(session, 'tool/result', { callId, message: { toolCallId: callId, isError: false, content: [{ type: 'text', text: 'export function delivered() { return "REQ-001 check has no test output" }\n' }] } })
      }
      append(session, 'assistant/message', { message: { content: [{ type: 'text', text: solReply }] } })
      append(session, 'turn/end', { reason: { kind: 'completed' } })
      return { accepted: true }
    },
    async state() { return { running: false, pendingInput: [] } },
    async list() { return { items: [...sessions.values()].map(session => ({ sessionId: session.id, cwd: workspaces.find(w => w.sessionIds.includes(session.id))?.path ?? null, running: false, agentAvailable: true })) } },
    async resolveAgent(id) { return agents.get(id) ?? null },
  }
  const nativeServices = {
    sessionController: controller, agents, sessions: { get: id => sessions.get(id) ?? null },
    permissionPresets: { set: (session, preset) => calls.preset.push({ sessionId: session.id, preset }) }, workspaceRegistry: registry,
  }
  const records = []
  const intakes = []
  const worktrees = []
  const spaces = new Map()
  for (const number of issues) {
    const issueKey = REPO + '#' + number
    const targetPath = path.join(root, 'worktree-' + number)
    fs.mkdirSync(path.join(targetPath, 'src'), { recursive: true })
    fs.writeFileSync(path.join(targetPath, 'src/feature.js'), 'export function delivered() { return "REQ-001 check has no test output" }\n')
    const workspaceId = 'ws-' + number
    const workspace = addWorkspace(workspaceId, targetPath)
    const sessionId = 'exec-' + number
    addSession(sessionId, workspace)
    spaces.set('space-' + number, { id: 'space-' + number, name: 'space ' + number, lifecycle: { state: 'active' } })
    const intake = {
      id: 'intake-' + number, spaceId: 'space-' + number, repoKey: REPO, number, repoName: 'service',
      url: 'https://' + REPO + '/issues/' + number, title: 'Deliver feature ' + number,
      issueState: 'OPEN', bodyExcerpt: 'REQ-001: every delivered check must include a test.', bodyTruncated: false,
      startIntent: { requested: true, at: '2026-12-21T00:00:00.000Z' }, scope: { state: 'active' }, hold: { active: false }, queue: { ready: true },
    }
    const record = {
      id: 'execution-' + number, spaceId: 'space-' + number, repoKey: REPO, number, issueKey, status: 'running',
      seats: [{ id: 'seat-' + number, slotId: 'slot-' + number, status: 'held', acquiredAt: '2026-12-21T10:00:00.000Z' }],
      sessions: [{ sessionId, reason: 'initial', workspaceId }], sessionId, originalSessionId: sessionId, worktreePath: targetPath,
      branch: 'issue/' + number, baseCommit: 'a'.repeat(40),
      deliveries: [{ id: 'delivery-' + number, sessionId, status: 'accepted', endKind: null, endSeq: null }],
      compaction: { count: 0 }, tests: [], lastError: null,
    }
    const worktree = { repoKey: REPO, number, path: targetPath, branch: record.branch, baseCommit: record.baseCommit, initialization: { status: 'done' } }
    records.push(record); intakes.push(intake); worktrees.push(worktree)
  }
  const executionStore = {
    list: () => records,
    getByIssue: (repoKey, number) => records.find(r => r.repoKey === repoKey && r.number === number) ?? null,
    getById: id => records.find(r => r.id === id) ?? null,
    update(id, mutate) { const target = records.find(r => r.id === id); if (!target) return null; const draft = structuredClone(target); mutate(draft); Object.assign(target, draft); return target },
  }
  const intakeStore = { listTakeovers: () => intakes }
  const worktreeStore = { getByIssue: (repoKey, number) => worktrees.find(w => w.repoKey === repoKey && w.number === number) ?? null }
  const ledger = openDiagnosisStore(path.join(stateDir, 'diagnoses.json'))
  const makeService = (extra = {}) => createDiagnosisService({
    stateDir, intakeStore, executionStore, worktreeStore, reviewStore: { getLatestByIssue: () => null },
    spaces: { getSpace: id => spaces.get(id) ?? null }, nativeServices, store: ledger,
    now, selection: SOL, timeoutMs: 500, pollMs: 2,
    continuation: async ({ continuations }) => { calls.continuation.push({ continuations: clone(continuations) }); return { ticked: true } },
    ...extra,
  })
  let service = makeService()
  const taskOf = number => ({ record: records.find(r => r.number === number), intake: intakes.find(i => i.number === number), worktree: worktrees.find(w => w.number === number) })
  const targetOf = number => {
    const task = taskOf(number)
    return buildManagedSupervisionTarget({ record: task.record, intake: task.intake, worktree: task.worktree, workspaceRegistry: registry })
  }
  const observeAnomaly = number => {
    const task = taskOf(number)
    const targetInput = targetOf(number)
    return service.observeAnomaly({ task, findings: ['completion receipt contradicts saved evidence: fake-completion'], targetInput, intake: task.intake, source: 'supervision-offline' })
  }
  const setSolDown = down => { solFailure = down ? Object.assign(new Error('local Sol gateway offline'), { code: 'HTTP_503' }) : null }
  const setSolReply = value => { solReply = value }
  const setSolRead = value => { solRead = value }
  const outagePrompts = () => calls.prompt.filter(item => item.content?.[0]?.text?.includes('[HIVE-DIAGNOSIS]')).length
  return { root, stateDir, calls, records, intakes, worktrees, spaces, agents, sessions, registry, controller, nativeServices, executionStore, intakeStore, worktreeStore, ledger, taskOf, targetOf, observeAnomaly, setSolDown, setSolReply, setSolRead, outagePrompts, service: () => service, reopen: () => { service = makeService(); return service } }
}

function release(h, number, overrides = {}) {
  const record = h.records.find(r => r.number === number)
  record.status = 'settled'
  record.seats.at(-1).status = 'released'
  record.deliveries = [{ id: 'delivery-' + number, sessionId: record.sessionId, status: 'observed', endKind: 'completed', endSeq: 12 }]
  Object.assign(record, overrides)
  return record
}

test('a direct contradiction retains bounded, redacted evidence across Sol outage recovery', async t => {
  const h = makeHost(t, { issues: [61] })
  const task = h.taskOf(61)
  task.record.status = 'active'
  Object.assign(task.record.deliveries[0], { status: 'observed', endKind: 'completed', endSeq: 12 })
  const targetInput = h.targetOf(61)
  const findings = explicitSupervisionAnomalies(task)
  assert.equal(findings[0].kind, 'fake-completion')
  const { summary } = findings[0]
  findings[0].evidence.push('token=never-expose-me', { raw: 'private' }, 'x'.repeat(5000))
  const input = { task, targetInput, findings, source: 'supervision-offline' }
  const first = await h.service().observeAnomaly(input)
  assert.equal(first.status, 'diagnosis-pending')
  const prompt = () => h.calls.prompt.at(-1).content[0].text
  assert.match(prompt(), /最后席位仍为 held：held/)
  assert.match(prompt(), /执行登记状态仍为 active/)
  assert.doesNotMatch(prompt(), /never-expose-me|x{1000}/)
  const saved = openDiagnosisStore(path.join(h.stateDir, 'diagnoses.json')).load().requests[first.requestId]
  assert.equal(saved.signature, summary)
  assert.deepEqual(saved.findings, [summary])
  assert.doesNotMatch(JSON.stringify(saved), /never-expose-me|x{1000}|"raw":"private"/)
  release(h, 61)
  h.setSolDown(false)
  const count = h.outagePrompts()
  await h.reopen().recoverPending()
  assert.equal(h.outagePrompts(), count + 1)
  assert.match(prompt(), /最后席位仍为 held：held/)
  assert.match(prompt(), /执行登记状态仍为 active/)
  await h.service().recoverPending()
  assert.equal(h.outagePrompts(), count + 1)
})

test('capacity receipts require the exact recovered request and cannot replace the original delivery', async t => {
  const h = makeHost(t, { issues: [61, 62] })
  const first = await h.observeAnomaly(61)
  release(h, 61)
  h.setSolDown(false)
  const api = h.service()
  const before = h.outagePrompts()
  assert.equal((await h.observeAnomaly(61)).status, 'diagnosis-pending')
  assert.equal(h.outagePrompts(), before, 'a released seat requires capacity recovery')
  await api.recoverPending()
  const receipt = { issueKey: REPO + '#61', requestId: first.requestId, deliveryId: 'hive-resume-61-1' }
  for (const change of [{ issueKey: REPO + '#62' }, { requestId: 'stale' }, { deliveryId: '' }]) {
    assert.equal(api.markContinuationDelivered({ ...receipt, ...change }), null)
  }
  assert.equal((await h.observeAnomaly(61)).status, 'fix-pending')
  assert.equal(h.calls.injected.length, 0)
  assert.equal(api.markContinuationDelivered(receipt), first.requestId)
  assert.equal(api.markContinuationDelivered({ ...receipt, deliveryId: 'late' }), null)
  assert.equal(api.request(first.requestId).route.deliveryId, receipt.deliveryId)
})

test('an authorization stop blocks diagnosis recovery even with a saved start intent', async t => {
  const h = makeHost(t, { issues: [63] })
  await h.observeAnomaly(63)
  release(h, 63)
  h.records[0].authorizationStop = { active: true }
  h.setSolDown(false)
  const before = h.outagePrompts()
  const result = await h.service().recoverPending()
  assert.equal(h.outagePrompts(), before)
  assert.equal(result.continuations.length, 0)
})

test('Sol outage retains pending request target/evidence and shows one central reason with affected items; recovery resumes only the valid request once and never replays resolved/paused/cancelled/revoked/changed scenes', async t => {
  const h = makeHost(t, { issues: [22, 23, 24, 25, 26, 27, 28, 29] })
  // 22 A valid pending; 23 D resolved by aligned supervision; 24 E user-paused; 25 F scope cancelled; 26 G authorization revoked; 27 H space paused; 28 I context changed; 29 J still valid second.
  for (const number of [22, 23, 24, 25, 26, 27, 28, 29]) {
    const pending = await h.observeAnomaly(number)
    assert.equal(pending.status, 'diagnosis-pending', 'issue ' + number + ' kept pending while Sol is down')
    assert.equal(pending.reason, 'diagnosis-unavailable')
    const stored = h.ledger.load().requests[pending.requestId]
    assert.equal(stored.status, 'awaiting-diagnosis')
    assert.equal(fs.realpathSync(stored.target.path), fs.realpathSync(h.taskOf(number).record.worktreePath), 'target worktree is retained with the request')
    assert.equal(stored.context.sessionId, 'exec-' + number)
    assert.equal(stored.context.worktreePath, h.taskOf(number).record.worktreePath)
    assert.equal(stored.context.branch, 'issue/' + number)
    assert.ok(stored.findings.length > 0)
  }
  const outage = h.service().outage()
  assert.equal(outage.status, 'unavailable')
  assert.equal(outage.unavailable, true)
  assert.equal(outage.reason, 'diagnosis-unavailable')
  assert.equal(outage.code, 'HTTP_503')
  assert.equal(outage.affectedCount, 8)
  assert.deepEqual([...outage.affectedIssueKeys].sort(), [22, 23, 24, 25, 26, 27, 28, 29].map(n => REPO + '#' + n).sort())
  assert.match(outage.detail, /Sol/)
  assert.ok(outage.affected.every(item => item.requestId && item.issueKey && item.status === 'awaiting-diagnosis'))
  assert.equal(h.calls.selectModel.every(item => item.provider === SOL.provider && item.model === SOL.model), true, 'only independent Sol model is selected, never the supervisor/Qwen4 substitute')
  assert.equal(h.calls.selectModel.some(item => item.provider === SUPERVISOR.provider), false)
  assert.equal(h.outagePrompts(), 8, 'one failed Sol attempt per pending request, no other model diagnosis')

  // Sol still unavailable: recovery sweep must not drop requests or call continuation.
  const stillDown = await h.service().recoverPending()
  assert.equal(stillDown.recovered.length, 0)
  assert.equal(stillDown.continuations.length, 0)
  assert.equal(h.calls.continuation.length, 0)
  assert.equal(h.service().outage().status, 'unavailable')
  assert.equal(h.service().outage().affectedCount, 8)
  assert.equal(h.calls.injected.length, 0)

  // D resolved earlier by supervision aligned; settle others after requests exist.
  const aligned = await h.service().observeDeviation({ task: h.taskOf(23), result: { status: 'online', native: { status: 'aligned', findings: [] } }, targetInput: h.targetOf(23), intake: h.intakes.find(i => i.number === 23) })
  assert.equal(aligned.status, 'resolved')
  for (const number of [22, 23, 24, 25, 26, 27, 28, 29]) release(h, number)
  h.records.find(r => r.number === 24).manualGate = { active: true, reason: 'stopped', since: '2026-12-21T11:00:00.000Z' }
  h.intakes.find(i => i.number === 25).scope = { state: 'cancelled' }
  h.intakes.find(i => i.number === 26).startIntent = { requested: false, revokedAt: '2026-12-21T11:00:00.000Z' }
  h.intakes.find(i => i.number === 27).spaceId = 'space-27'
  h.spaces.set('space-27', { id: 'space-27', name: 'paused space', lifecycle: { state: 'paused' } })
  h.records.find(r => r.number === 27).spaceId = 'space-27'
  h.records.find(r => r.number === 28).sessionId = 'exec-28-replaced'

  // Restart persistence: reopen the diagnosis service on the same ledger; pending requests survive.
  const reopened = h.reopen()
  assert.equal(reopened.outage().status, 'unavailable')
  assert.equal(reopened.requests().filter(item => item.status === 'awaiting-diagnosis').length, 7, '23 was resolved before restart; the other seven stay awaiting diagnosis')
  const diskRequests = () => JSON.parse(fs.readFileSync(path.join(h.stateDir, 'diagnoses.json'), 'utf8')).requests

  const beforePrompts = h.outagePrompts()
  h.setSolDown(false)
  const recovered = await reopened.recoverPending()
  const promptedAfterRestore = h.outagePrompts() - beforePrompts
  assert.equal(promptedAfterRestore, 2, 'only the two valid pending requests are sent to Sol after recovery: ' + JSON.stringify(recovered.checked))
  assert.deepEqual(recovered.checked.map(item => item.issueKey).sort(), [REPO + '#22', REPO + '#29'].sort())
  assert.deepEqual(recovered.continuations.map(item => item.issueKey).sort(), [REPO + '#22', REPO + '#29'].sort())
  assert.equal(h.calls.continuation.length, 1, 'one continuation pass is triggered for recovered valid requests')
  assert.deepEqual(h.calls.continuation[0].continuations.map(item => item.issueKey).sort(), [REPO + '#22', REPO + '#29'].sort())
  const skippedReasons = Object.fromEntries(recovered.skipped.map(item => [item.issueKey ?? item.reason, item.reason]))
  assert.equal(recovered.skipped.find(item => item.issueKey === REPO + '#24').reason, 'user-paused')
  assert.equal(recovered.skipped.find(item => item.issueKey === REPO + '#27').reason, 'space-paused')
  assert.equal(recovered.skipped.find(item => item.issueKey === REPO + '#28').reason, 'context-changed')
  assert.equal(recovered.skipped.some(item => item.issueKey === REPO + '#23'), false, 'resolved request is not a recovery candidate')
  assert.equal(diskRequests()[REPO + '#25/diagnosis/1'].status, 'cancelled')
  assert.equal(diskRequests()[REPO + '#25/diagnosis/1'].cancelReason, 'scope-cancelled')
  assert.equal(diskRequests()[REPO + '#26/diagnosis/1'].status, 'cancelled')
  assert.equal(diskRequests()[REPO + '#26/diagnosis/1'].cancelReason, 'authorization-revoked')
  assert.equal(diskRequests()[REPO + '#24/diagnosis/1'].status, 'awaiting-diagnosis')
  assert.equal(diskRequests()[REPO + '#27/diagnosis/1'].status, 'awaiting-diagnosis')
  assert.equal(diskRequests()[REPO + '#28/diagnosis/1'].status, 'awaiting-diagnosis')
  assert.equal(diskRequests()[REPO + '#23/diagnosis/1'].status, 'resolved')
  for (const number of [22, 29]) {
    const stored = diskRequests()[REPO + '#' + number + '/diagnosis/1']
    assert.equal(stored.status, 'fix-pending')
    assert.equal(stored.route.status, 'pending')
    assert.equal(stored.route.channel, 'capacity-resume')
    assert.equal(stored.outage.active, false)
    const recordWait = h.records.find(r => r.number === number).safeWait
    assert.equal(recordWait.kind, 'diagnosis')
    assert.equal(recordWait.active, false)
    assert.ok(recordWait.resolvedAt)
    assert.equal(recordWait.consumedAt, null)
    assert.equal(recordWait.outcome, 'fix-pending')
    assert.equal(recordWait.actions.length, 1)
    assert.match(recordWait.actions[0], /missing test/)
  }
  for (const number of [23, 25, 26]) {
    const wait = h.records.find(r => r.number === number).safeWait
    assert.equal(wait.kind, 'diagnosis')
    assert.equal(wait.active, false)
    assert.ok(wait.resolvedAt)
    assert.ok(wait.consumedAt, 'resolved/cancelled wait is consumed and can never replay')
  }
  assert.equal(h.service().outage().status, 'ok', 'an actual Sol response clears the central outage even though paused requests remain pending')
  assert.equal(h.service().outage().unavailable, false)
  assert.ok(h.service().outage().recoveredAt)
  assert.equal(h.calls.injected.length, 0, 'recovery continuation goes through capacity resume, never a second notice injection')

  // Simulate capacity accepting the resume once for A only; mark delivery and verify no replay.
  const marked = reopened.markContinuationDelivered({ issueKey: REPO + '#22', requestId: REPO + '#22/diagnosis/1', deliveryId: 'hive-resume-22-1' })
  assert.equal(marked, REPO + '#22/diagnosis/1')
  assert.equal(diskRequests()[REPO + '#22/diagnosis/1'].status, 'fix-requested')
  assert.equal(diskRequests()[REPO + '#22/diagnosis/1'].route.status, 'delivered')
  assert.equal(diskRequests()[REPO + '#22/diagnosis/1'].route.deliveryId, 'hive-resume-22-1')
  const again = await reopened.recoverPending()
  assert.equal(h.outagePrompts() - beforePrompts, 2, 'valid requests are never diagnosed twice after recovery')
  assert.equal(again.recovered.length, 0)
  assert.deepEqual(again.continuations.map(item => item.issueKey), [REPO + '#29'], 'only the still-unconsumed recovered request is retried, never the delivered #22')
  assert.equal(h.calls.continuation.length, 2)
  reopened.markContinuationDelivered({ issueKey: REPO + '#29', requestId: REPO + '#29/diagnosis/1', deliveryId: 'hive-resume-29-1' })
  const afterBothDelivered = await reopened.recoverPending()
  assert.equal(afterBothDelivered.continuations.length, 0)
  assert.equal(h.calls.continuation.length, 2, 'continuation is not triggered once all recovered waits are consumed')
  assert.equal(h.outagePrompts() - beforePrompts, 2)

  // Failure after Sol responds: ungrounded/read-free answer stays pending without continuation; next sweep recovers same request once.
  const h2 = makeHost(t, { issues: [31] })
  const pending = await h2.observeAnomaly(31)
  release(h2, 31)
  h2.setSolDown(false)
  h2.setSolRead(false)
  h2.setSolReply('DIAGNOSIS=solution\nCAUSE=guessed\nACTION=do something\nEVIDENCE=memory')
  const ungrounded = await h2.service().recoverPending()
  assert.equal(ungrounded.recovered.length, 0)
  assert.equal(ungrounded.continuations.length, 0)
  assert.equal(h2.calls.continuation.length, 0)
  const stuck = h2.ledger.load().requests[pending.requestId]
  assert.equal(stuck.status, 'awaiting-diagnosis')
  assert.equal(stuck.outage.active, false, 'service outage ends once Sol actually responds, verification failure is not an outage')
  assert.equal(h2.service().outage().status, 'ok')
  h2.setSolRead(true)
  const fixed = await h2.service().recoverPending()
  assert.deepEqual(fixed.continuations.map(item => item.requestId), [pending.requestId])
  assert.equal(h2.calls.continuation.length, 1)
  assert.equal(h2.outagePrompts(), 3, 'failed attempt + verification retry, then never again')
})

test('settled task with an active diagnosis wait is not cancelled as inactive; user pause blocks recovery without cancelling and Sol unavailability reason stays specific', async t => {
  const h = makeHost(t, { issues: [41, 42] })
  const first = await h.observeAnomaly(41)
  release(h, 41)
  assert.equal(h.records[0].safeWait.kind, 'diagnosis')
  // A later supervision observation for settled A must keep the pending request, not treat it as inactive.
  const again = await h.service().observeDeviation({ task: h.taskOf(41), result: { status: 'online', findings: [{ kind: 'fake-completion' }], native: { status: 'deviation', findings: ['completion receipt contradiction remains'] } }, targetInput: h.targetOf(41), intake: h.intakes[0] })
  assert.equal(again.status, 'diagnosis-pending')
  assert.equal(h.ledger.load().requests[first.requestId].status, 'awaiting-diagnosis')
  // Settled and released A is eligible, but overall capacity pause blocks automatic recovery and does not cancel.
  const paused = await createDiagnosisService({
    stateDir: h.stateDir, intakeStore: h.intakeStore, executionStore: h.executionStore, worktreeStore: h.worktreeStore,
    reviewStore: { getLatestByIssue: () => null }, spaces: { getSpace: id => h.spaces.get(id) ?? null }, nativeServices: h.nativeServices,
    store: openDiagnosisStore(path.join(h.stateDir, 'diagnoses.json')), selection: SOL, timeoutMs: 500, pollMs: 2,
    isPaused: () => true, continuation: async () => { h.calls.continuation.push({ pausedTick: true }) },
  })
  h.setSolDown(false)
  const blocked = await paused.recoverPending()
  assert.equal(blocked.skipped[0].reason, 'overall-paused')
  assert.equal(h.ledger.load().requests[first.requestId].status, 'awaiting-diagnosis')
  assert.equal(h.calls.continuation.length, 0)
  assert.equal(h.ledger.load().requests[first.requestId].outage.active, true, 'no Sol attempt occurred, so the outage display is not cleared by a pause')
  // Cancelled request is cleaned without any Sol call.
  h.intakes[0].scope = { state: 'cancelled' }
  const cleaned = await paused.recoverPending()
  assert.equal(cleaned.cancelled[0].reason, 'scope-cancelled')
  assert.equal(JSON.parse(fs.readFileSync(path.join(h.stateDir, 'diagnoses.json'), 'utf8')).requests[first.requestId].status, 'cancelled')
  assert.equal(paused.outage().unavailable, false)
})
test('revocation or cancellation during an in-flight Sol recovery prevents resume after Sol answers; attemptedSince avoids same-scan double attempts', async t => {
  let clock = Date.now()
  const h = makeHost(t, { issues: [51, 52], now: () => clock })
  const p51 = await h.observeAnomaly(51)
  const p52 = await h.observeAnomaly(52)
  release(h, 51); release(h, 52)
  // Same scan: perform a failing Sol probe inside a scan window and verify attemptedSince skips it.
  // The two initial outages precede this scan. Attempts exactly at its start count as this scan.
  clock += 1
  const scanStartedAt = clock
  const downSweep = await h.service().recoverPending({ attemptedSince: scanStartedAt })
  assert.equal(downSweep.recovered.length, 0)
  assert.equal(h.outagePrompts(), 4, 'two requests each attempted Sol once in this scan window')
  const beforeDuplicate = h.outagePrompts()
  const sameScan = await h.service().recoverPending({ attemptedSince: scanStartedAt })
  assert.equal(sameScan.checked.length, 0, 'both requests were attempted in this scan and are skipped by attemptedSince')
  assert.equal(h.outagePrompts(), beforeDuplicate)

  // Wrap controller.prompt so revocation/cancellation happens while Sol is answering.
  const originalPrompt = h.controller.prompt
  let intercepted = 0
  h.controller.prompt = async request => {
    const text = request.content?.[0]?.text ?? ''
    if (text.includes('[HIVE-DIAGNOSIS]') && intercepted < 2) {
      intercepted += 1
      if (intercepted === 1) h.intakes.find(i => i.number === 51).startIntent = { requested: false, revokedAt: new Date().toISOString() }
      if (intercepted === 2) h.intakes.find(i => i.number === 52).scope = { state: 'cancelled' }
    }
    return originalPrompt(request)
  }
  h.setSolDown(false)
  const out = await h.service().recoverPending()
  assert.equal(out.recovered.length, 0)
  assert.deepEqual(out.continuations, [])
  assert.equal(h.calls.continuation.length, 0)
  const r51 = h.ledger.load().requests[p51.requestId]
  const r52 = h.ledger.load().requests[p52.requestId]
  assert.equal(r51.status, 'cancelled')
  assert.equal(r51.cancelReason, 'authorization-revoked')
  assert.equal(r52.status, 'cancelled')
  assert.equal(r52.cancelReason, 'scope-cancelled')
  assert.equal(h.records[0].safeWait.consumedAt !== null, true)
  assert.equal(h.records[1].safeWait.consumedAt !== null, true)
})
