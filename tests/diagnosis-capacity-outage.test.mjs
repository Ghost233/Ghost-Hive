import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createCapacityService } from '../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { createDiagnosisService } from '../plugin/dsh-ghost-hive/lib/diagnosis.js'
import { buildManagedSupervisionTarget } from '../plugin/dsh-ghost-hive/lib/supervision-session.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openWorktreeStore } from '../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openIterationStore } from '../plugin/dsh-ghost-hive/lib/iteration-store.js'
import { openCapacitySettings } from '../plugin/dsh-ghost-hive/lib/capacity-settings.js'

const REPO = 'github.com/acme-org/service-alpha'
const SOL = { provider: 'sol-local', model: 'sol-diagnosis' }
const SUPERVISOR = { provider: 'magpie-responses', model: 'codex/gpt-6-luna' }
const BODY = ['## 目标', '实现一项能力。', '## 验收标准', '- [x] 第一项已完成', '- [ ] 第二项待做'].join('\n')

function git(cwd, args) { return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim() }
async function waitFor(predicate, message) {
  const deadline = Date.now() + 4000
  for (;;) { if (await predicate()) return; if (Date.now() > deadline) assert.fail('timed out: ' + message); await new Promise(r => setTimeout(r, 10)) }
}

function makeIntake(number, title, at, overrides = {}) {
  const key = REPO + '#' + number
  return {
    id: 'intake-' + number, spaceId: 'space-a', spaceName: '工作', repoKey: REPO,
    host: 'github.com', owner: 'acme-org', repo: 'service-alpha', repoName: 'service-alpha', number, title,
    url: 'https://' + REPO + '/issues/' + number, bodyExcerpt: BODY, bodyTruncated: false, issueState: 'OPEN', createdAt: at,
    startIntent: { requested: true, at }, takeover: { state: 'taken-over', takenOverAt: at, sessionId: 'session-main', model: null },
    queue: { ready: true, readyAt: at },
    plan: { items: [{ key, title, included: true, executableScope: 'ready', replanBlocked: null, dependencies: [], dependencyDetails: [], iterationKey: 'iter-1', requirementRevision: 1, queue: { ready: true, readyAt: at, resume: false } }] },
    scope: { state: 'active' }, hold: { active: false }, ...overrides,
  }
}

function makeHarness(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive226-cap-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const stateDir = path.join(dir, 'state'); fs.mkdirSync(stateDir, { recursive: true })
  const checkout = path.join(dir, 'checkout'); fs.mkdirSync(checkout)
  git(checkout, ['init', '-b', 'dev'])
  git(checkout, ['config', 'user.email', 'diag-outage@test.invalid'])
  git(checkout, ['config', 'user.name', 'Diagnosis Outage Test'])
  fs.writeFileSync(path.join(checkout, '.gitignore'), '.worktree/\n')
  fs.writeFileSync(path.join(checkout, 'README.md'), 'fixture\n')
  fs.mkdirSync(path.join(checkout, 'src'), { recursive: true })
  fs.writeFileSync(path.join(checkout, 'src/feature.js'), 'export const check = 1\n')
  git(checkout, ['add', '-A']); git(checkout, ['commit', '-m', 'base'])
  const baseCommit = git(checkout, ['rev-parse', 'HEAD'])
  const store = openExecutionStore(path.join(dir, 'executions.json'))
  const worktreeStore = openWorktreeStore(path.join(dir, 'worktrees.json'))
  const iterationStore = openIterationStore(path.join(dir, 'iterations.json'))
  const settingsStore = openCapacitySettings({ filePath: path.join(dir, 'capacity-settings.json'), capacity: 1 })
  const a = makeIntake(7, 'A 待诊断', '2026-12-21T00:00:00.000Z')
  const b = makeIntake(8, 'B 依赖 A', '2026-12-21T00:01:00.000Z')
  b.plan.items[0].dependencies = [REPO + '#7']
  b.plan.items[0].dependencyDetails = [{ key: REPO + '#7', repoKey: REPO, number: 7, title: '上游 A', status: 'waiting', blockers: ['等待 A 的产物'] }]
  b.plan.items[0].executableScope = 'takeover-blocked'
  b.plan.items[0].replanBlocked = [{ reason: '等待前置 ' + REPO + '#7' }]
  b.queue = { ready: false, readyAt: null }
  const c = makeIntake(9, 'C 独立推进', '2026-12-21T00:02:00.000Z')
  const intakes = [a, b, c]
  const intakeStore = { listTakeovers: () => structuredClone(intakes) }
  const space = {
    id: 'space-a', name: '工作', multiRepoMode: false, lifecycle: { state: 'active' },
    repo: {
      workspaceId: 'ws-main', workspaceTitle: 'checkout', workspacePath: checkout,
      repoName: 'service-alpha', displayName: 'service-alpha',
      remote: { name: 'origin', url: 'https://github.com/acme-org/service-alpha.git', host: 'github.com', owner: 'acme-org', repo: 'service-alpha' },
      account: { status: 'verified', login: 'probe', host: 'github.com' },
      devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
      owner: { id: 'owner-1', role: 'repo-owner', displayName: 'Owner' },
    },
  }
  const sessions = new Map(); const workspaces = []; const created = []; const prompted = []; const solPrompts = []; const selectModels = []
  const agents = new Map(); const injected = []
  let solDown = true
  let solReply = 'DIAGNOSIS=solution\nCAUSE=The delivered change lacks the required regression test.\nACTION=Add the missing regression test and rerun it.\nEVIDENCE=read src/feature.js'
  const jobsControl = { active: [], list(owner) { return this.active.filter(job => job.owner === owner).map(job => ({ ...job })) } }
  const subagentsControl = { async waitForTreeWork() { return false } }
  let seq = 0
  const append = (session, type, data) => { const event = { seq: ++seq, type, time: new Date(Date.now()).toISOString(), data }; session.events.push(event); return event }
  const agent = id => agents.get(id) ?? { id, status: 'idle', async whenIdle() {} }
  const registry = {
    list: () => [...workspaces], get: id => workspaces.find(item => item.id === id),
    async create(workspacePath, title) { const workspace = { id: 'ws-' + (workspaces.length + 1), path: workspacePath, title, sessionIds: [], attachSession: async id => { if (!workspace.sessionIds.includes(id)) workspace.sessionIds.push(id) } }; workspaces.push(workspace); return workspace },
  }
  const sessionController = {
    async create({ workspaceId }) {
      const workspace = workspaces.find(item => item.id === workspaceId)
      const id = 'session-' + (sessions.size + 1)
      const session = { id, cwd: workspace?.path ?? null, running: false, events: [], turn: 0, state: { cursor: 0, active: true, running: false, queue: [], pendingInput: [] } }
      sessions.set(id, session)
      agents.set(id, { id, status: 'idle', async whenIdle() {}, inject(message) { injected.push({ sessionId: id, message }) } })
      if (workspace && !workspace.sessionIds.includes(id)) workspace.sessionIds.push(id)
      created.push({ id, workspaceId })
      return { sessionId: id }
    },
    async selectModel(request) { selectModels.push({ ...request }); return { selected: { provider: request.provider, model: request.model } } },
    async prompt(request) {
      const text = request.content?.[0]?.text ?? ''
      const session = sessions.get(request.sessionId)
      assert.ok(session, 'prompt targets an existing session')
      if (text.includes('[HIVE-DIAGNOSIS]')) {
        solPrompts.push({ sessionId: request.sessionId, requestId: request.requestId })
        if (solDown) throw Object.assign(new Error('local Sol gateway offline'), { code: 'HTTP_503' })
        const agentEntry = agents.get(session.id)
        agentEntry.inject = message => injected.push({ sessionId: session.id, message })
        append(session, 'turn/start', { turn: ++session.turn })
        append(session, 'user/message', { source: { kind: 'user', rpcId: request.requestId }, content: request.content })
        const callId = 'sol-read-' + solPrompts.length
        const feature = fs.readFileSync(path.join(session.cwd, 'src/feature.js'), 'utf8')
        append(session, 'tool/call', { callId, name: 'read', arguments: { file_path: 'src/feature.js' } })
        append(session, 'tool/result', { callId, message: { toolCallId: callId, isError: false, content: [{ type: 'text', text: feature }] } })
        append(session, 'assistant/message', { message: { content: [{ type: 'text', text: solReply }] } })
        append(session, 'turn/end', { turn: session.turn, reason: { kind: 'completed' } })
        return { accepted: true }
      }
      prompted.push(request)
      session.turn += 1
      append(session, 'turn/start', { turn: session.turn })
      append(session, 'user/message', { source: { kind: 'user', rpcId: request.requestId }, content: request.content })
      session.running = true
      const agentEntry = agents.get(session.id)
      if (agentEntry) { agentEntry.status = 'running'; agentEntry.inject = message => injected.push({ sessionId: session.id, message }) }
      session.state = { cursor: seq, active: true, running: true, queue: [], pendingInput: [] }
      return { accepted: true }
    },
    async state({ sessionId }) { return structuredClone(requireSession(sessionId).state) },
    async list() { return { items: [...sessions.values()].map(session => ({ sessionId: session.id, cwd: session.cwd, running: session.running, agentAvailable: true, blank: false })) } },
    async events({ address }) { return { records: requireSession(address.sessionId).events.map(event => structuredClone(event)), hasMore: false } },
  }
  function requireSession(id) { const session = sessions.get(id); if (!session) throw new Error('Session not found: ' + id); return session }
  function finish(session) {
    append(session, 'assistant/message', { message: { source: { provider: 'loopback', model: 'test' }, content: [{ type: 'text', text: 'done' }] } })
    append(session, 'turn/end', { turn: session.turn, reason: { kind: 'completed' } })
    session.running = false
    const entry = agents.get(session.id); if (entry) entry.status = 'idle'
    session.state = { cursor: seq, active: true, running: false, queue: [], pendingInput: [] }
  }
  const permissionPresets = { set(session, preset) { /* read-only recorded nowhere required */ } }
  const ctx = {
    get(name) {
      if (name === 'sessionController') return sessionController
      if (name === 'workspaceRegistry') return registry
      if (name === 'agents') return { get: agent }
      if (name === 'sessions') return { get: id => sessions.get(id) ?? null }
      if (name === 'permissionPresets') return permissionPresets
      if (name === 'subagents') return subagentsControl
      if (name === 'jobs') return jobsControl
      return undefined
    },
    on() {},
  }
  let dispose = null
  ctx.effect = fn => { dispose = fn }
  let diagnosis = null
  const continuationCalls = []
  const { capacityService, capacityBackfill } = createCapacityService(ctx, {
    multiRepo: { allSpaceRepos: s => [s.repo], repositoryKey: repo => repo.remote.host + '/' + repo.remote.owner + '/' + repo.remote.repo },
    store: { getSpace: id => id === 'space-a' ? space : null, listSpaces: () => [space] },
    intakeStore, executionStore: store, worktreeStore, iterationStore,
    nativeServices: () => ({ sessionController, agents: ctx.get('agents'), subagents: subagentsControl, jobs: jobsControl }),
  }, {
    capacity: 1, capacityResolveSpace: () => space, capacityExecutionStore: store, capacitySettings: settingsStore,
    capacityResumeScreenEvidence: (entry, targetIntake, targetRecord) => ({ headCommit: git(targetRecord.worktreePath, ['rev-parse', 'HEAD']) }),
    capacityResumeEvidence: async (targetSpace, targetIntake, targetRecord) => {
      const state = await sessionController.state({ sessionId: targetRecord.sessionId })
      return { headCommit: git(targetRecord.worktreePath, ['rev-parse', 'HEAD']), issueState: 'OPEN', body: targetIntake.bodyExcerpt, pendingInput: [...(state.pendingInput ?? [])] }
    },
    capacityOnResumed: ({ record, deliveryId }) => {
      if (diagnosis && typeof diagnosis.markContinuationDelivered === 'function') diagnosis.markContinuationDelivered({ issueKey: record.issueKey, requestId: record.safeWait?.requestId ?? null, deliveryId })
    },
  })
  diagnosis = createDiagnosisService({
    stateDir, intakeStore, executionStore: store, worktreeStore, reviewStore: { getLatestByIssue: () => null },
    spaces: { getSpace: id => id === 'space-a' ? space : null },
    nativeServices: () => ({ sessionController, agents: ctx.get('agents'), sessions: { get: id => sessions.get(id) ?? null }, permissionPresets, workspaceRegistry: registry }),
    selection: SOL, timeoutMs: 500, pollMs: 2,
    continuation: async ({ continuations }) => { continuationCalls.push(structuredClone(continuations)); const result = await capacityService.tick(); return { ticked: true, result } },
  })
  t.after(() => { try { dispose?.() } catch {} })
  return {
    dir, checkout, baseCommit, store, worktreeStore, intakes, intakeStore, space, registry, sessions, workspaces, created, prompted, solPrompts, selectModels, agents, injected,
    capacityService, capacityBackfill, diagnosis, continuationCalls, finish,
    recordOf: number => store.getByIssue(REPO, number),
    setSolDown: value => { solDown = value },
  }
}

test('Sol+Qwen4 outage: A waits diagnosis and releases its seat, dependent B waits while independent C advances; Qwen4 recovery alone never substitutes Sol, and Sol recovery resumes A exactly once with diagnosis guidance', async t => {
  const h = makeHarness(t)
  const first = await h.capacityService.tick()
  assert.deepEqual(first.granted, [REPO + '#7'], JSON.stringify({ skipped: first.skipped, results: first.results }))
  const aRecord = h.recordOf(7)
  assert.equal(aRecord.seats.at(-1).status, 'held')
  const aSession = aRecord.sessionId
  assert.equal(h.created.length, 1, 'only A executor session started')
  assert.equal(h.recordOf(8) ?? null, null, 'dependent B has not started')
  assert.equal(h.recordOf(9) ?? null, null, 'independent C is waiting for the only capacity seat')

  // Both local Qwen4 substitute supervision and independent Sol diagnosis are unavailable:
  // the deterministic fake-completion anomaly is kept as a pending diagnosis request.
  const targetInput = buildManagedSupervisionTarget({ record: aRecord, intake: h.intakes[0], worktree: h.worktreeStore.getByIssue(REPO, 7), workspaceRegistry: h.registry })
  assert.equal(targetInput.error, null)
  const pending = await h.diagnosis.observeAnomaly({
    task: { record: aRecord, intake: h.intakes[0], worktree: h.worktreeStore.getByIssue(REPO, 7) },
    findings: [{ kind: 'fake-completion', summary: '完成回执与已登记证据矛盾，可能是假完成', evidence: ['最后席位仍为 held', '执行登记状态仍为 running'] }],
    targetInput, intake: h.intakes[0], source: 'supervision-offline',
  })
  assert.equal(pending.status, 'diagnosis-pending')
  assert.equal(pending.reason, 'diagnosis-unavailable')
  assert.equal(h.solPrompts.length, 1, 'only Sol was asked once, no substitute model')
  assert.equal(h.selectModels.every(item => item.provider === SOL.provider && item.model === SOL.model), true)
  assert.equal(h.selectModels.some(item => item.provider === SUPERVISOR.provider), false)
  assert.equal(h.recordOf(7).safeWait.kind, 'diagnosis')
  assert.equal(h.recordOf(7).safeWait.active, true)
  assert.equal(h.diagnosis.outage().status, 'unavailable')
  assert.deepEqual(h.diagnosis.outage().affectedIssueKeys, [REPO + '#7'])

  // A's turn ends and its seat settles: the diagnosis wait keeps A parked without holding capacity.
  h.finish(h.sessions.get(aSession))
  await h.capacityService.syncIssue(REPO, 7)
  await waitFor(() => h.recordOf(7).seats.at(-1).status === 'released' && h.recordOf(9)?.status === 'active', 'A diagnosis wait released and C backfilled')
  assert.equal(h.recordOf(7).safeWait.kind, 'diagnosis')
  assert.equal(h.recordOf(7).safeWait.active, true)
  assert.equal(h.recordOf(7).status, 'settled')
  assert.equal(h.recordOf(8) ?? null, null, 'B truly depends on A and must wait')
  assert.equal(h.recordOf(9).seats.at(-1).status, 'held', 'C took the freed seat')
  const cSession = h.recordOf(9).sessionId
  assert.equal(h.prompted.filter(item => item.sessionId === aSession).length, 1, 'A is not resumed while diagnosis is pending')
  assert.equal(h.prompted.filter(item => item.sessionId === cSession).length, 1, 'C actually advanced')
  assert.equal(h.prompted.length, 2)
  assert.equal(h.solPrompts.length, 1, 'no diagnosis retry happened merely because capacity released a seat')

  // C finishes and frees the seat; A still cannot resume while Sol stays down.
  h.finish(h.sessions.get(cSession))
  await h.capacityService.syncIssue(REPO, 9)
  assert.equal(h.recordOf(9).seats.at(-1).status, 'released')
  await h.capacityService.tick()
  assert.equal(h.prompted.length, 2, 'no A or B dispatch while diagnosis remains pending')
  assert.equal(h.solPrompts.length, 1)

  // Qwen4 supervision alone recovers while Sol is still down: supervision status can be online,
  // but the central diagnosis outage remains with its reason and affected item, and no substitute diagnoses A.
  const statusWithQwen4Only = h.diagnosis.outage()
  assert.equal(statusWithQwen4Only.status, 'unavailable')
  assert.equal(statusWithQwen4Only.affectedIssueKeys.includes(REPO + '#7'), true)
  const recoveryWhileDown = await h.diagnosis.recoverPending()
  assert.equal(recoveryWhileDown.recovered.length, 0)
  const attemptsBeforeRestore = h.solPrompts.length
  assert.equal(h.continuationCalls.length, 0)
  assert.equal(h.prompted.length, 2, 'still no A resume')
  assert.equal(h.diagnosis.outage().status, 'unavailable')
  assert.equal(h.recordOf(7).safeWait.active, true)

  // Sol recovers with an actionable solution: the same pending request is diagnosed once and A resumes once through capacity in its original scene.
  h.setSolDown(false)
  const recovered = await h.diagnosis.recoverPending()
  assert.equal(h.solPrompts.length, attemptsBeforeRestore + 1, 'exactly one Sol attempt on recovery after Sol returns')
  assert.deepEqual(recovered.continuations.map(item => item.issueKey), [REPO + '#7'])
  assert.equal(h.continuationCalls.length, 1)
  await waitFor(() => h.prompted.length === 3 && h.prompted[2].sessionId === aSession, 'A resumed in its original session')
  const aResume = h.prompted[2]
  assert.equal(aResume.requestId, 'hive-resume-7-1')
  const resumeText = aResume.content[0].text
  assert.match(resumeText, /\[HIVE-RESUME issue=github\.com\/acme-org\/service-alpha#7/)
  assert.match(resumeText, /missing regression test/)
  const aAfter = h.recordOf(7)
  assert.equal(aAfter.sessionId, aSession)
  assert.equal(aAfter.branch, aRecord.branch)
  assert.equal(aAfter.worktreePath, aRecord.worktreePath)
  assert.equal(aAfter.seats.at(-1).status, 'held')
  assert.equal(aAfter.safeWait.active, false)
  assert.ok(aAfter.safeWait.resolvedAt)
  assert.ok(aAfter.safeWait.consumedAt)
  assert.equal(aAfter.safeWait.consumedDeliveryId, 'hive-resume-7-1')
  assert.equal(aAfter.resume.deliveryId, 'hive-resume-7-1')
  const request = h.diagnosis.requests().find(item => item.issueKey === REPO + '#7')
  assert.equal(request.status, 'fix-requested')
  assert.equal(request.route.status, 'delivered')
  assert.equal(request.route.deliveryId, 'hive-resume-7-1')
  assert.equal(h.injected.length, 0, 'one continuation channel only, no duplicate diagnosis notice')
  assert.equal(h.diagnosis.outage().status, 'ok')
  assert.equal(h.recordOf(8) ?? null, null, 'B still waits for A real completion')
  assert.equal(h.recordOf(9).status, 'settled')

  // Repeated recovery sweeps / capacity ticks never replay the same request or resume again.
  await h.diagnosis.recoverPending()
  await h.capacityService.tick()
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(h.solPrompts.length, attemptsBeforeRestore + 1, 'no second Sol diagnosis for the recovered request')
  assert.equal(h.continuationCalls.length, 1, 'no second continuation pass')
  assert.equal(h.prompted.filter(item => item.sessionId === aSession).length, 2, 'exactly one resume prompt after initial dispatch')
  assert.equal(h.selectModels.some(item => item.provider === SUPERVISOR.provider), false, 'Qwen4 substitute was never used to diagnose')
})
