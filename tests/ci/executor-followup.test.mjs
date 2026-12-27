// Isolated production-path verification for #171: real #155 CI ledger + real
// unified capacity/resume dispatch + one-shot executor follow-up ledger.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openWorktreeStore } from '../../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openCiStore } from '../../plugin/dsh-ghost-hive/lib/ci/store.js'
import { createCiFollowUpService } from '../../plugin/dsh-ghost-hive/lib/ci/follow-up.js'
import { createGhCiCheckReader } from '../../plugin/dsh-ghost-hive/lib/ci/github.js'
import { createCapacityService } from '../../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { openExecutorFollowUpStore, createExecutorFollowUpService } from '../../plugin/dsh-ghost-hive/lib/ci/executor-followup.js'

const REPO = 'github.com/acme-org/service-alpha'
const ISSUE_KEY = REPO + '#7'
const NUMBER = 7
const BODY = '## 验收标准\n- [ ] 当前候选检查完成后继续核实并推进本工单\n- [ ] 未满足条件时仍按 Issue 等待，不重开开发'

function makeHarness(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-followup-integration-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const checkout = path.join(dir, 'checkout')
  fs.mkdirSync(checkout)
  const git = args => execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git(['init', '-b', 'dev'])
  git(['config', 'user.email', 'ci@test.invalid'])
  git(['config', 'user.name', 'CI Test'])
  fs.writeFileSync(path.join(checkout, '.gitignore'), '.worktree/\n')
  fs.writeFileSync(path.join(checkout, 'README.md'), 'fixture\n')
  git(['add', '-A'])
  git(['commit', '-m', 'base'])
  const baseCommit = git(['rev-parse', 'HEAD'])

  const executionStore = openExecutionStore(path.join(dir, 'executions.json'))
  const worktreeStore = openWorktreeStore(path.join(dir, 'worktrees.json'))
  const ciStore = openCiStore(path.join(dir, 'ci-follow-up.json'))
  const followUpStore = openExecutorFollowUpStore(path.join(dir, 'follow-ups.json'))
  const clock = { now: Date.parse('2026-12-25T00:00:00.000Z') }
  const state = {
    intake: {
      repoKey: REPO, number: NUMBER, spaceId: 'space-a', spaceName: '工作', title: '执行者安排一次性跟进',
      host: 'github.com', owner: 'acme-org', repo: 'service-alpha', issueKey: ISSUE_KEY,
      issueState: 'OPEN', issueUpdatedAt: '2026-12-25T00:00:00.000Z', bodyExcerpt: BODY, bodyTruncated: false,
      startIntent: { requested: true }, queue: { ready: true },
      takeover: { state: 'taken-over', takenOverAt: '2026-12-25T00:00:00.000Z', sessionId: 'session-main', model: null },
    },
    space: {
      id: 'space-a', name: '工作', multiRepoMode: false,
      repo: {
        workspaceId: 'ws-main', workspaceTitle: 'checkout', workspacePath: checkout,
        repoName: 'service-alpha', displayName: 'service-alpha',
        remote: { name: 'origin', url: 'https://github.com/acme-org/service-alpha.git', host: 'github.com', owner: 'acme-org', repo: 'service-alpha' },
        account: { status: 'verified', login: 'probe', host: 'github.com' },
        devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
        owner: { id: 'owner-1', role: 'repo-owner', displayName: 'Owner' },
      },
    },
  }
  const sessions = new Map()
  let promptAccepted = true
  const created = []
  const prompted = []
  const workspaces = []
  const sessionController = {
    async create({ workspaceId }) {
      const workspace = workspaces.find(item => item.id === workspaceId)
      const id = 'session-' + (sessions.size + 1)
      sessions.set(id, { id, cwd: workspace?.path ?? checkout, running: false })
      created.push({ id, workspaceId })
      return { sessionId: id }
    },
    async prompt(request) {
      prompted.push(request)
      if (!promptAccepted) return { accepted: false, reason: 'simulated offline / session unavailable' }
      sessions.get(request.sessionId).running = false
      return { accepted: true }
    },
    async state({ sessionId }) {
      const session = sessions.get(sessionId)
      if (!session) { const error = new Error('Session not found'); error.name = 'ApiSessionNotFound'; throw error }
      return { running: session.running, active: true, queue: [], pendingInput: [] }
    },
    async list() {
      return { items: [...sessions.values()].map(session => ({ sessionId: session.id, cwd: session.cwd, running: session.running, agentAvailable: true, blank: false })) }
    },
    async events({ address }) {
      if (!sessions.has(address.sessionId)) { const error = new Error('Session not found'); error.name = 'ApiSessionNotFound'; throw error }
      return { records: [], hasMore: false }
    },
  }
  const ctx = {
    get(name) {
      if (name === 'sessionController') return sessionController
      if (name === 'workspaceRegistry') return {
        list: () => [...workspaces],
        get: id => workspaces.find(item => item.id === id),
        async create(workspacePath, title) { const workspace = { id: 'ws-' + (workspaces.length + 1), path: workspacePath, title, sessionIds: [], attachSession: async id => workspace.sessionIds.push(id) }; workspaces.push(workspace); return workspace },
      }
      if (name === 'agents') return { get: id => ({ id, status: 'idle', whenIdle: async () => {} }) }
      if (name === 'subagents') return { waitForTreeWork: async () => false }
      return undefined
    },
    on() {},
  }
  const github = {
    headRefOid: baseCommit,
    rollup: [],
    calls: [],
    readError: null,
    async exec(command, args, options) {
      github.calls.push({ command, args, options })
      if (command !== 'gh' || args[0] !== 'pr' || args[1] !== 'view') throw new Error('unexpected read command: ' + command + ' ' + args.join(' '))
      if (github.readError) throw github.readError
      return { stdout: JSON.stringify({ headRefOid: github.headRefOid, statusCheckRollup: github.rollup }), stderr: '' }
    },
  }
  const readChecks = createGhCiCheckReader({ exec: github.exec, env: {} })
  let capacityService = null
  let followUps = null
  const ci = createCiFollowUpService({
    store: ciStore, executionStore, readChecks,
    requestTick: async () => capacityService ? capacityService.tick() : { granted: [], results: [] },
    onObserved: ({ repoKey, number }) => followUps ? followUps.onCiObserved(repoKey, number) === true : false,
  })
  const created2 = createCapacityService(ctx, {
    multiRepo: { allSpaceRepos: s => [s.repo], repositoryKey: repo => repo.remote.host + '/' + repo.remote.owner + '/' + repo.remote.repo },
    store: { getSpace: () => state.space },
    intakeStore: { listTakeovers: () => [structuredClone(state.intake)] },
    executionStore, worktreeStore,
    nativeServices: () => ({ sessionController, agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: null }),
  }, {
    capacity: 10,
    capacityResolveSpace: () => state.space,
    capacityExecutionStore: executionStore,
    capacityResumeEvidence: async () => ({ headCommit: currentHead(), issueState: state.intake.issueState, body: BODY }),
    capacityCiEvidence: (intakeRecord, record, currentHeadValue) => ci.evidenceFor(intakeRecord.repoKey, intakeRecord.number, record, { currentHead: currentHeadValue }),
    capacityFollowUpEvidence: (intakeRecord, record, head, ciEvidence) => followUps.evidenceFor(intakeRecord.repoKey, intakeRecord.number, record, { ci: ciEvidence }),
    capacityOnResumeDelivered: payload => {
      ci.noteResumeDelivered(payload)
      followUps.noteResumeDelivered(payload)
      if (typeof capacityOnResumeDeliveredHook === 'function') capacityOnResumeDeliveredHook(payload)
    },
  })
  capacityService = created2.capacityService
  const record = () => executionStore.getByIssue(REPO, NUMBER)
  const currentHead = () => {
    const worktree = record()?.worktreePath
    if (!worktree || !fs.existsSync(worktree)) return null
    try { return execFileSync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return null }
  }
  const settleRound = n => {
    const current = record()
    executionStore.update(current.id, next => {
      const delivery = next.deliveries[n - 1]
      delivery.status = 'observed'
      delivery.endKind = 'completed'
    })
    executionStore.releaseSeat(current.id, { reason: 'test-settled' })
  }
  const watch = () => ciStore.get(ISSUE_KEY)
  let capacityOnResumeDeliveredHook = null
  function newFollowUps({ autoStart = false, store = followUpStore } = {}) {
    if (followUps) followUps.dispose()
    followUps = createExecutorFollowUpService({
      store,
      hiveStore: { getSpace: id => id === state.space.id ? state.space : null },
      intakeStore: { listTakeovers: () => [structuredClone(state.intake)] },
      executionStore,
      now: () => clock.now,
      gateOpen: () => state.gateOpen !== false,
      spaceLifecycle: spaceId => spaceId === state.space.id ? (state.space.lifecycle?.state ?? 'active') : 'missing',
      ciEvidence: (repoKey, number, current) => ci.evidenceFor(repoKey, number, current, { currentHead: currentHead() }),
      refreshCi: async ({ repoKey, number }) => { await ci.refresh({ repoKey, number }); await ci.flush() },
      requestTick: async () => capacityService.tick(),
      autoStart,
    })
    return followUps
  }
  newFollowUps()
  const agent = (id = 'session-1', header = {}) => ({ session: { id, header: { origin: 'main', cwd: checkout, ...header } } })
  return { dir, checkout, baseCommit, executionStore, ciStore, followUpStore, state, clock, intake: state.intake, space: state.space, ci, service: capacityService, github, readChecks, prompted, created, sessions, record, settleRound, watch, agent, get followUps() { return followUps }, newFollowUps, setPromptAccepted: value => { promptAccepted = value === true }, setOnResumeDeliveredHook: fn => { capacityOnResumeDeliveredHook = fn } }
}
function observeInput(sha, checks, prNumber = 42) { return { repoKey: REPO, number: NUMBER, prNumber, candidateSha: sha, checks } }

async function prepareWaitingCi(t, { requiredChecks = ['build', 'test'] } = {}) {
  const h = makeHarness(t)
  const first = await h.service.tick()
  assert.deepEqual(first.granted, [ISSUE_KEY])
  assert.equal(h.prompted.length, 1)
  assert.equal(h.record().sessionId, 'session-1')
  h.ci.registerCandidate({ repoKey: REPO, number: NUMBER, prNumber: 42, candidateSha: h.baseCommit, requiredChecks })
  // Let the native post-prompt sync finish before simulating the next turn/end.
  await new Promise(resolve => setImmediate(resolve))
  h.settleRound(1)
  return h
}

test('validation rejects out-of-bounds requests without creating any schedule', async (t) => {
  const h = await prepareWaitingCi(t)
  const base = { agent: h.agent(), reference: 'acme-org/service-alpha#7', delaySeconds: 60 }
  const rejects = (patch, code) => assert.throws(() => h.followUps.schedule({ ...base, ...patch }), error => error.code === code, code)
  rejects({ agent: h.agent('session-1', { origin: 'subagent' }) }, 'FOLLOWUP_SUBAGENT_FORBIDDEN')
  rejects({ agent: h.agent('session-1', { parentSession: 'session-main' }) }, 'FOLLOWUP_SUBAGENT_FORBIDDEN')
  rejects({ agent: { session: { id: '' } } }, 'FOLLOWUP_SESSION_REQUIRED')
  rejects({ agent: h.agent('session-other') }, 'FOLLOWUP_NOT_CURRENT_EXECUTOR')
  rejects({ reference: 'acme-org/service-alpha#8' }, 'FOLLOWUP_ISSUE_NOT_MANAGED')
  for (const delaySeconds of [0, -1, 1.5, 86401, '60', null, NaN]) rejects({ delaySeconds }, 'FOLLOWUP_DELAY_INVALID')
  rejects({ intervalSeconds: 60 }, 'FOLLOWUP_PERIODIC_NOT_ALLOWED')
  rejects({ repeat: true }, 'FOLLOWUP_PERIODIC_NOT_ALLOWED')
  rejects({ cron: '*/5 * * * *' }, 'FOLLOWUP_PERIODIC_NOT_ALLOWED')
  rejects({ note: 'x'.repeat(501) }, 'FOLLOWUP_NOTE_INVALID')
  rejects({ reference: 'not-a-reference' }, 'FOLLOWUP_REFERENCE_INVALID')
  h.space.lifecycle = { state: 'paused', since: '2026-12-25T00:00:00.000Z', reason: null }
  rejects({}, 'FOLLOWUP_SPACE_INACTIVE')
  h.space.lifecycle = { state: 'active', since: '2026-12-25T00:00:00.000Z', reason: null }
  h.state.gateOpen = false
  rejects({}, 'FOLLOWUP_HIVE_DISABLED')
  h.state.gateOpen = true
  h.intake.queue.hold = 'paused'
  rejects({}, 'FOLLOWUP_ISSUE_NOT_ACTIVE')
  h.intake.queue.hold = null
  h.intake.scope = { state: 'cancelled' }
  rejects({}, 'FOLLOWUP_ISSUE_NOT_ACTIVE')
  h.intake.scope = null
  h.executionStore.update(h.record().id, next => { next.manualGate = { active: true, reason: 'stopped', untilSeq: 1, updatedAt: '2026-12-25T00:00:00.000Z' } })
  rejects({}, 'FOLLOWUP_EXECUTION_HELD')
  h.executionStore.update(h.record().id, next => { next.manualGate = null })
  // A request naming a different issue cannot address it even from another current executor.
  h.intake.number = 8; h.intake.issueKey = REPO + '#8'; h.intake.repoKey = REPO
  rejects({ reference: 'acme-org/service-alpha#8' }, 'FOLLOWUP_NOT_CURRENT_EXECUTOR')
  h.intake.number = NUMBER; h.intake.issueKey = ISSUE_KEY; h.intake.repoKey = REPO
  assert.equal(h.followUpStore.list().length, 0, 'all rejected requests leave no schedule')
  assert.equal(h.prompted.length, 1, 'rejected scheduling never wakes a session')
  const ok = h.followUps.schedule(base)
  assert.equal(ok.followUp.status, 'scheduled')
  assert.equal(ok.followUp.delaySeconds, 60)
  assert.equal(h.followUpStore.list().length, 1)
  rejects({}, 'FOLLOWUP_ALREADY_SCHEDULED')
  assert.equal(h.prompted.length, 1)
})

test('due while current CI waits is unmet: stays waiting on the issue and never wakes', async (t) => {
  const h = await prepareWaitingCi(t)
  const scheduled = h.followUps.schedule({ agent: h.agent(), reference: 'acme-org/service-alpha#7', delaySeconds: 60 })
  assert.equal(scheduled.followUp.status, 'scheduled')
  assert.equal(h.prompted.length, 1, 'schedule itself does not start a model turn')
  h.clock.now += 61_000
  await h.followUps.tickDue()
  await h.followUps.flush()
  assert.equal(h.prompted.length, 1, 'unmet condition keeps waiting without waking')
  assert.equal(h.followUpStore.list()[0].status, 'unmet')
  assert.deepEqual(h.ci.evidenceFor(REPO, NUMBER, h.record()).remainingChecks, ['build', 'test'])
  await h.service.tick()
  assert.equal(h.prompted.length, 1, 'capacity tick also leaves the unmet follow-up waiting')
})

test('early CI completion, due timer, background polling and explicit ticks advance exactly once', async (t) => {
  const h = await prepareWaitingCi(t)
  h.followUps.schedule({ agent: h.agent(), reference: 'acme-org/service-alpha#7', delaySeconds: 60, note: '检查完成后继续核实' })
  h.github.headRefOid = h.baseCommit
  h.github.rollup = [
    { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS', id: 41, attempt: 1 },
    { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS', id: 42, attempt: 1 },
  ]
  // CI completes early while the due timer and explicit ticks overlap in the same window.
  const early = h.ci.refresh({ repoKey: REPO, number: NUMBER })
  h.clock.now += 61_000
  const timer = h.followUps.tickDue()
  const explicit = h.service.tick()
  const [earlyResult] = await Promise.all([early, timer, explicit])
  assert.equal(earlyResult.needsModel, false)
  await h.ci.flush()
  await h.followUps.flush()
  // Trailing poll/timer/tick replays must not wake again.
  await h.ci.backgroundTick()
  await h.ci.flush()
  await h.followUps.tickDue()
  await h.service.tick()
  assert.equal(h.prompted.length, 2, 'initial dispatch plus exactly one follow-up wake')
  const wake = h.prompted[1]
  assert.match(wake.requestId, /^hive-followup-7-/)
  assert.equal(wake.sessionId, 'session-1')
  assert.match(wake.content[0].text, /\[HIVE-FOLLOWUP issue=github\.com\/acme-org\/service-alpha#7/)
  assert.match(wake.content[0].text, /一次性跟进/)
  const after = h.record()
  assert.equal(after.deliveries.filter(item => item.id.startsWith('hive-followup-7-')).length, 1)
  assert.equal(after.deliveries[1].status, 'accepted')
  assert.equal(after.seats.at(-1).status, 'held')
  const row = h.followUpStore.list()[0]
  assert.equal(row.status, 'consumed')
  assert.equal(row.advancedBy, 'followup-wake')
  assert.equal(row.deliveryId, wake.requestId)
  assert.equal(h.followUpStore.list().filter(item => item.status === 'consumed').length, 1)
})

test('early CI failure is advanced by the CI investigation path once and consumes the follow-up', async (t) => {
  const h = await prepareWaitingCi(t, { requiredChecks: ['build'] })
  h.followUps.schedule({ agent: h.agent(), reference: 'acme-org/service-alpha#7', delaySeconds: 60 })
  h.github.headRefOid = h.baseCommit
  h.github.rollup = [{ __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'FAILURE', id: 51, attempt: 1 }]
  const observed = await h.ci.refresh({ repoKey: REPO, number: NUMBER })
  assert.equal(observed.needsModel, true)
  await h.ci.flush()
  h.clock.now += 61_000
  await h.followUps.tickDue()
  await h.service.tick()
  assert.equal(h.prompted.length, 2, 'only the CI investigation prompt, no second follow-up prompt')
  assert.match(h.prompted[1].requestId, /^hive-ci-7-/)
  assert.equal(h.followUpStore.list()[0].status, 'consumed')
  assert.equal(h.followUpStore.list()[0].advancedBy, 'ci-investigate')
})

test('paused space, held/cancelled issue and manual stop prevent a scheduled follow-up from waking', async (t) => {
  for (const mutate of [
    h => { h.intake.startIntent.revoked = true },
    h => { h.executionStore.update(h.record().id, next => { next.authorizationStop = { active: true } }) },
    h => { h.intake.queue.hold = 'paused' },
    h => { h.intake.scope = { state: 'cancelled' } },
    h => { h.intake.issueState = 'CLOSED' },
    h => { h.space.lifecycle = { state: 'paused', since: '2026-12-25T00:00:00.000Z', reason: null } },
    h => { h.executionStore.update(h.record().id, next => { next.manualGate = { active: true, reason: 'stopped', untilSeq: 1, updatedAt: '2026-12-25T00:00:00.000Z' } }) },
  ]) {
    const h = await prepareWaitingCi(t)
    h.followUps.schedule({ agent: h.agent(), reference: 'acme-org/service-alpha#7', delaySeconds: 60 })
    mutate(h)
    h.clock.now += 61_000
    await h.followUps.tickDue()
    await h.followUps.flush()
    await h.service.tick()
    assert.equal(h.prompted.length, 1, 'never wakes a paused/cancelled/held task')
    assert.equal(h.followUpStore.list()[0].status, 'cancelled')
    assert.equal(h.record().deliveries.filter(item => item.id.startsWith('hive-followup-7-')).length, 0)
  }
})

test('restart reconciles persisted receipts and actual CI state: unknown never resent, verified ready advances once', async (t) => {
  // 1) Crash after dispatch with an unknown delivery receipt: restart never resends.
  {
    const h = await prepareWaitingCi(t)
    const scheduled = h.followUps.schedule({ agent: h.agent(), reference: 'acme-org/service-alpha#7', delaySeconds: 60 })
    const current = h.record()
    h.executionStore.update(current.id, next => {
      next.deliveries.push({ id: scheduled.followUp.deliveryIdBase, sessionId: current.sessionId, status: 'unknown', requestedAt: new Date(h.clock.now).toISOString() })
    })
    h.clock.now += 61_000
    h.followUps.dispose()
    const restarted = h.newFollowUps({ autoStart: false })
    await restarted.start()
    await restarted.flush()
    await h.service.tick()
    assert.equal(h.prompted.length, 1, 'unknown receipt blocks re-send after restart')
    assert.equal(h.followUpStore.list()[0].status, 'unverified')
  }
  // 2) Due passed while offline and CI is still waiting: restart verifies unmet, no wake.
  {
    const h = await prepareWaitingCi(t)
    h.followUps.schedule({ agent: h.agent(), reference: 'acme-org/service-alpha#7', delaySeconds: 60 })
    h.clock.now += 61_000
    h.followUps.dispose()
    const restarted = h.newFollowUps({ autoStart: false })
    await restarted.start()
    await restarted.flush()
    assert.equal(h.prompted.length, 1)
    assert.equal(h.followUpStore.list()[0].status, 'unmet')
  }
  // 3) CI already completed while offline, no prior delivery: restart verifies actual state and advances once.
  {
    const h = await prepareWaitingCi(t)
    h.followUps.schedule({ agent: h.agent(), reference: 'acme-org/service-alpha#7', delaySeconds: 60 })
    // Persist the completed CI facts directly, as if the observation landed while this process was down.
    h.ci.store.update(ISSUE_KEY, draft => {
      draft.checks.build = { name: 'build', status: 'success', rawStatus: 'SUCCESS', generation: 0, runId: 61, attempt: 1, observedAt: new Date(h.clock.now).toISOString() }
      draft.checks.test = { name: 'test', status: 'success', rawStatus: 'SUCCESS', generation: 0, runId: 62, attempt: 1, observedAt: new Date(h.clock.now).toISOString() }
      for (const wait of Object.values(draft.waits)) { wait.state = 'released'; wait.releasedAt = new Date(h.clock.now).toISOString(); wait.releaseReason = 'check-success' }
      draft.updatedAt = new Date(h.clock.now).toISOString()
      return draft
    })
    h.github.headRefOid = h.baseCommit
    h.github.rollup = [
      { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS', id: 61, attempt: 1 },
      { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS', id: 62, attempt: 1 },
    ]
    h.clock.now += 61_000
    h.followUps.dispose()
    const restarted = h.newFollowUps({ autoStart: false })
    await restarted.start()
    await restarted.flush()
    await h.service.tick()
    assert.equal(h.prompted.length, 2, 'verified ready follow-up wakes once after restart')
    assert.match(h.prompted[1].requestId, /^hive-followup-7-/)
    assert.equal(h.record().deliveries.filter(item => item.id.startsWith('hive-followup-7-')).length, 1)
    assert.equal(h.followUpStore.list()[0].status, 'consumed')
  }
})

test('restart after an accepted receipt that missed its hook does not dispatch again', async (t) => {
  const h = await prepareWaitingCi(t)
  const scheduled = h.followUps.schedule({ agent: h.agent(), reference: 'acme-org/service-alpha#7', delaySeconds: 60 })
  // Simulate an accepted follow-up delivery persisted before the crash, while the
  // follow-up record itself never got its final consumed write.
  h.executionStore.update(h.record().id, next => {
    next.deliveries.push({ id: scheduled.followUp.deliveryIdBase + '-r2', sessionId: next.sessionId, status: 'accepted', requestedAt: new Date(h.clock.now).toISOString() })
  })
  h.clock.now += 61_000
  h.followUps.dispose()
  const restarted = h.newFollowUps({ autoStart: false })
  await restarted.start()
  await restarted.flush()
  await h.service.tick()
  assert.equal(h.prompted.length, 1)
  assert.equal(h.followUpStore.list()[0].status, 'consumed')
  assert.equal(h.followUpStore.list()[0].advancedBy, 'restart-receipt')
})

test('resume guidance exposes a dedicated follow-up prompt and keeps unmet/ready rules deterministic', async () => {
  const { classifyResume, planResume } = await import('../../plugin/dsh-ghost-hive/lib/resume-guidance.js')
  const record = { issueKey: ISSUE_KEY, worktreePath: '/tmp/w', branch: 'issue/171', baseCommit: 'a'.repeat(40), sessionId: 's1', resume: null, deliveries: [{ id: 'hive-dispatch-7', sessionId: 's1', status: 'observed', endKind: 'completed' }], seats: [{ status: 'released' }] }
  const intake = { repoKey: REPO, number: NUMBER, issueState: 'OPEN', bodyExcerpt: BODY, bodyTruncated: false, plan: { items: [] } }
  const ready = { state: 'ready', followupId: 'followup-7-1', deliveryId: 'hive-followup-7-abc', reason: '当前候选必需检查已提前完成，推进一次性跟进', candidateSha: 'b'.repeat(40) }
  const decision = planResume({ record, intake, evidence: { headCommit: 'a'.repeat(40), body: BODY, issueState: 'OPEN', followup: ready } })
  assert.equal(decision.action, 'resume')
  assert.equal(decision.deliveryId, 'hive-followup-7-abc')
  assert.match(decision.instruction, /\[HIVE-FOLLOWUP/)
  assert.match(decision.instruction, /一次性跟进已触发/)
  const waiting = classifyResume({ record, intake, evidence: { headCommit: 'a'.repeat(40), body: BODY, issueState: 'OPEN', ci: { state: 'waiting', reason: '等待检查' }, followup: { state: 'unmet', followupId: 'followup-7-1' } } })
  assert.equal(waiting.state, 'waiting-ci')
})

async function waitingExecutor(t) {
  const { registerExecutionWait } = await import('../../plugin/dsh-ghost-hive/lib/supervision/handoff.js')
  const h = makeHarness(t)
  await h.service.tick()
  await new Promise(resolve => setImmediate(resolve))
  h.settleRound(1)
  const register = (condition, resolveRegisteredAt) => registerExecutionWait({
    executionStore: h.executionStore, issueKey: ISSUE_KEY, sessionId: h.record().sessionId,
    condition, resolveRegisteredAt, at: new Date(h.clock.now).toISOString(),
  }).wait
  const schedule = () => h.followUps.schedule({ agent: h.agent(), reference: 'acme-org/service-alpha#7', delaySeconds: 60 }).followUp
  const wait = register('first check')
  const first = schedule()
  h.clock.now += 10_000
  register(wait.condition, wait.registeredAt)
  return { h, first, register, schedule }
}

test('a resolved wait frees the schedule before its deadline, without replacing an active timer', async t => {
  const { h, first, schedule } = await waitingExecutor(t)
  const replacement = schedule()
  assert.notEqual(first.id, replacement.id)
  assert.equal(h.followUpStore.get(ISSUE_KEY, first.id).status, 'cancelled')
  assert.throws(schedule, { code: 'FOLLOWUP_ALREADY_SCHEDULED' })
  h.clock.now += 60_000
  await Promise.all([h.followUps.tickDue(), h.service.tick()])
  await h.followUps.flush()
  assert.equal(h.prompted.length, 2)
  assert.equal(h.record().deliveries.at(-1).id, replacement.deliveryIdBase)
})

test('restart cannot apply an old timer to a later registered wait', async t => {
  const { h, first, register } = await waitingExecutor(t)
  h.clock.now += 1_000
  const later = register('first check')
  h.clock.now += 1_000
  register(later.condition, later.registeredAt)
  h.clock.now += 60_000
  const store = openExecutorFollowUpStore(h.followUpStore.filePath)
  assert.equal(store.active(ISSUE_KEY).waitRegisteredAt, first.waitRegisteredAt)
  assert.notEqual(first.waitRegisteredAt, later.registeredAt)
  const restarted = h.newFollowUps({ store })
  await restarted.start()
  await restarted.flush()
  assert.equal(h.prompted.length, 1)
  assert.equal(store.get(ISSUE_KEY, first.id).status, 'cancelled')
})

test('resolving a wait cannot replace a timer whose delivery is unknown', async t => {
  const { h, first, schedule } = await waitingExecutor(t)
  h.executionStore.update(h.record().id, row => {
    row.deliveries.push({ id: first.deliveryIdBase, sessionId: row.sessionId, status: 'unknown', requestedAt: first.requestedAt })
  })
  assert.throws(schedule, { code: 'FOLLOWUP_ALREADY_SCHEDULED' })
  assert.equal(h.followUpStore.active(ISSUE_KEY).id, first.id)
  await h.newFollowUps().start()
  assert.equal(h.followUpStore.get(ISSUE_KEY, first.id).status, 'unverified')
  assert.equal(h.prompted.length, 1)
})

test('a wait resolved by its executor before follow-up delivery never reacquires a seat', async t => {
  const h = makeHarness(t)
  await h.service.tick()
  await new Promise(resolve => setImmediate(resolve))
  h.settleRound(1)
  const at = delta => new Date(h.clock.now + delta).toISOString()
  const wait = { active: true, kind: 'external', condition: 'upstream check', issueKey: ISSUE_KEY,
    sessionId: h.record().sessionId, registeredAt: at(-20_000) }
  h.executionStore.update(h.record().id, row => { row.registeredWait = wait })
  const schedule = () => h.followUps.schedule({ agent: h.agent(), reference: 'acme-org/service-alpha#7', delaySeconds: 60 })
  schedule()
  h.clock.now += 45_000
  h.executionStore.update(h.record().id, row => { row.registeredWait = { ...wait, active: false, resolvedAt: at(0) } })
  h.clock.now += 15_000
  await h.followUps.tickDue()
  await h.followUps.flush()
  assert.equal(h.prompted.length, 1)
  assert.equal(h.record().seats.length, 1)
  assert.equal(h.followUpStore.list()[0].status, 'cancelled')
  schedule()
  h.clock.now += 60_000
  await h.followUps.tickDue()
  await h.followUps.flush()
  assert.equal(h.prompted.length, 2, 'a later schedule is independent of the old wait')
})

test('no CI watch: a scheduled follow-up stays waiting before dueAt and advances only at due time', async (t) => {
  const h = makeHarness(t)
  const first = await h.service.tick()
  assert.deepEqual(first.granted, [ISSUE_KEY])
  assert.equal(h.prompted.length, 1)
  h.settleRound(1)
  assert.equal(h.watch(), null, 'fixture has no active CI watch')
  const scheduled = h.followUps.schedule({ agent: h.agent(), reference: 'acme-org/service-alpha#7', delaySeconds: 300 })
  assert.equal(scheduled.followUp.status, 'scheduled')
  assert.equal(scheduled.followUp.candidateSha, null)
  h.clock.now += 1_000
  const early = h.followUps.evidenceFor(REPO, NUMBER, h.record())
  assert.equal(early.state, 'waiting', 'without a planned CI wait, dueAt cannot be bypassed')
  await h.followUps.tickDue()
  await h.service.tick()
  await h.followUps.flush()
  assert.equal(h.prompted.length, 1, 'nothing wakes 299 seconds before dueAt')
  assert.equal(h.followUpStore.list()[0].status, 'scheduled')
  assert.equal(h.followUpStore.active(ISSUE_KEY)?.id, scheduled.followUp.id)
  assert.equal(h.record().deliveries.filter(item => item.id.startsWith('hive-followup-7-')).length, 0)
  h.clock.now += 299_000
  await h.followUps.tickDue()
  await h.followUps.flush()
  assert.equal(h.prompted.length, 2, 'due time advances exactly once')
  assert.match(h.prompted[1].requestId, /^hive-followup-7-/)
  assert.equal(h.record().deliveries.filter(item => item.id.startsWith('hive-followup-7-')).length, 1)
  assert.equal(h.followUpStore.list()[0].status, 'consumed')
  await h.followUps.tickDue()
  await h.service.tick()
  assert.equal(h.prompted.length, 2, 'trailing replays never advance again')
})

test('a planned current-candidate CI wait may still advance early when its required checks are now complete', async (t) => {
  const h = await prepareWaitingCi(t)
  const scheduled = h.followUps.schedule({ agent: h.agent(), reference: 'acme-org/service-alpha#7', delaySeconds: 300 })
  assert.equal(scheduled.followUp.status, 'scheduled')
  assert.equal(scheduled.followUp.plannedCiWait, true)
  h.github.headRefOid = h.baseCommit
  h.github.rollup = [
    { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS', id: 71, attempt: 1 },
    { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS', id: 72, attempt: 1 },
  ]
  h.clock.now += 1_000
  const observed = await h.ci.refresh({ repoKey: REPO, number: NUMBER })
  assert.equal(observed.needsModel, false)
  await h.ci.flush()
  await h.followUps.flush()
  assert.equal(h.prompted.length, 2, 'verified early completion advances once before dueAt')
  assert.match(h.prompted[1].requestId, /^hive-followup-7-/)
  assert.equal(h.followUpStore.list()[0].status, 'consumed')
  await h.followUps.tickDue()
  await h.service.tick()
  assert.equal(h.prompted.length, 2)
})

test('Hive disabled keeps an active follow-up paused across restart/tick and advances once after recovery', async (t) => {
  const h = makeHarness(t)
  const first = await h.service.tick()
  assert.deepEqual(first.granted, [ISSUE_KEY])
  assert.equal(h.prompted.length, 1)
  await new Promise(resolve => setTimeout(resolve, 30))
  h.settleRound(1)
  const scheduled = h.followUps.schedule({ agent: h.agent(), reference: 'acme-org/service-alpha#7', delaySeconds: 60 })
  h.clock.now += 61_000
  h.state.gateOpen = false
  h.followUps.dispose()
  const restarted = h.newFollowUps({ autoStart: false })
  await restarted.start()
  await restarted.flush()
  await restarted.tickDue()
  await h.service.tick()
  await restarted.flush()
  assert.equal(h.prompted.length, 1, 'Hive disabled never dispatches')
  const paused = h.followUpStore.get(ISSUE_KEY, scheduled.followUp.id)
  assert.equal(paused.status, 'scheduled', 'blocked is non-terminal, not cancelled')
  assert.equal(paused.finishedAt, undefined, 'blocked never writes finishedAt')
  assert.equal(h.followUpStore.active(ISSUE_KEY)?.id, scheduled.followUp.id)
  assert.equal(h.record().deliveries.filter(item => item.id.startsWith('hive-followup-7-')).length, 0)
  h.state.gateOpen = true
  await restarted.tickDue()
  await restarted.flush()
  assert.equal(h.prompted.length, 2, 'recovery re-verifies and advances exactly once')
  assert.match(h.prompted[1].requestId, /^hive-followup-7-/)
  assert.equal(h.followUpStore.list()[0].status, 'consumed')
  assert.equal(h.followUpStore.list()[0].advancedBy, 'followup-wake')
  await restarted.tickDue()
  await h.service.tick()
  assert.equal(h.prompted.length, 2, 'never advances twice after recovery')
})

test('autoResendBlocked pauses an overdue follow-up without cancelling it and resumes only after the block clears', async (t) => {
  const h = makeHarness(t)
  const first = await h.service.tick()
  assert.deepEqual(first.granted, [ISSUE_KEY])
  await new Promise(resolve => setTimeout(resolve, 30))
  h.settleRound(1)
  const scheduled = h.followUps.schedule({ agent: h.agent(), reference: 'acme-org/service-alpha#7', delaySeconds: 60 })
  h.executionStore.update(h.record().id, next => { next.autoResendBlocked = true })
  h.clock.now += 61_000
  await h.followUps.tickDue()
  await h.followUps.flush()
  assert.equal(h.prompted.length, 1, 'blocked auto-resend never wakes')
  const paused = h.followUpStore.get(ISSUE_KEY, scheduled.followUp.id)
  assert.equal(paused.status, 'scheduled')
  assert.equal(paused.finishedAt, undefined)
  assert.equal(h.followUpStore.active(ISSUE_KEY)?.id, scheduled.followUp.id)
  h.executionStore.update(h.record().id, next => { next.autoResendBlocked = false })
  await h.followUps.tickDue()
  await h.followUps.flush()
  assert.equal(h.prompted.length, 2, 'clearing the block re-verifies and advances exactly once')
  assert.equal(h.followUpStore.list()[0].status, 'consumed')
  await h.followUps.tickDue()
  await h.service.tick()
  assert.equal(h.prompted.length, 2)
})
