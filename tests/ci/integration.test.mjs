// Isolated production-path verification for #155: real capacity scheduler +
// resume dispatch with a loopback native session controller and simulated GitHub CI.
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

const REPO = 'github.com/acme-org/service-alpha'
const NUMBER = 7
const OLD = 'a'.repeat(40)
const CUR = 'b'.repeat(40)
const BODY = '## 验收标准\n- [ ] 当前候选失败后在实际执行现场排查并回报结果'

function makeHarness(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-ci-integration-'))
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
  const intake = {
    repoKey: REPO, number: NUMBER, spaceId: 'space-a', spaceName: '工作', title: '按当前候选跟进 CI',
    host: 'github.com', owner: 'acme-org', repo: 'service-alpha', issueKey: REPO + '#' + NUMBER,
    issueState: 'OPEN', issueUpdatedAt: '2026-12-21T00:00:00.000Z', bodyExcerpt: BODY, bodyTruncated: false,
    startIntent: { requested: true }, queue: { ready: true },
    takeover: { state: 'taken-over', takenOverAt: '2026-12-21T00:00:00.000Z', sessionId: 'session-main', model: null },
  }
  const space = {
    id: 'space-a', name: '工作', multiRepoMode: false,
    repo: {
      workspaceId: 'ws-main', workspaceTitle: 'checkout', workspacePath: checkout,
      repoName: 'service-alpha', displayName: 'service-alpha',
      remote: { name: 'origin', url: 'https://github.com/acme-org/service-alpha.git', host: 'github.com', owner: 'acme-org', repo: 'service-alpha' },
      account: { status: 'verified', login: 'probe', host: 'github.com' },
      devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
      owner: { id: 'owner-1', role: 'repo-owner', displayName: 'Owner' },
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
  // Simulated GitHub CLI. Only the read-only PR check query is accepted.
  const github = {
    headRefOid: CUR,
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
  const ci = createCiFollowUpService({
    store: ciStore, executionStore,
    readChecks,
    requestTick: async () => capacityService ? capacityService.tick() : { granted: [], results: [] },
  })
  const created2 = createCapacityService(ctx, {
    multiRepo: { allSpaceRepos: s => [s.repo], repositoryKey: repo => repo.remote.host + '/' + repo.remote.owner + '/' + repo.remote.repo },
    store: { getSpace: () => space },
    intakeStore: { listTakeovers: () => [structuredClone(intake)] },
    executionStore,
    worktreeStore,
    nativeServices: () => ({ sessionController, agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: null }),
  }, {
    capacity: 10,
    capacityResolveSpace: () => space,
    capacityExecutionStore: executionStore,
    capacityResumeEvidence: async () => ({ headCommit: currentHead(), issueState: 'OPEN', body: BODY }),
    capacityCiEvidence: (intakeRecord, record, currentHead) => ci.evidenceFor(intakeRecord.repoKey, intakeRecord.number, record, { currentHead }),
    capacityOnResumeDelivered: payload => ci.noteResumeDelivered(payload),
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
  const watch = () => ciStore.get(REPO + '#' + NUMBER)
  return { dir, checkout, baseCommit, executionStore, ciStore, intake, space, ci, service: capacityService, github, readChecks, prompted, created, sessions, record, settleRound, watch, setPromptAccepted: value => { promptAccepted = value === true } }
}
function observeInput(sha, checks, prNumber = 42) { return { repoKey: REPO, number: NUMBER, prNumber, candidateSha: sha, checks } }

test('real resume dispatch: failure while held waits, release resumes the current executor once, replay does not repeat', async (t) => {
  const h = makeHarness(t)
  const CUR = h.baseCommit
  const first = await h.service.tick()
  assert.deepEqual(first.granted, [REPO + '#' + NUMBER])
  assert.equal(h.prompted.length, 1)
  const current = h.record()
  assert.equal(current.sessionId, 'session-1')
  assert.equal(current.deliveries[0].status, 'accepted')
  h.ci.registerCandidate({ repoKey: REPO, number: NUMBER, prNumber: 42, candidateSha: CUR, requiredChecks: ['build', 'test'] })

  // GitHub head moved to CURRENT and reports a failure only after the executor still holds its seat.
  h.github.headRefOid = CUR
  h.github.rollup = [
    { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'FAILURE', id: 21, attempt: 1 },
    { __typename: 'CheckRun', name: 'test', status: 'IN_PROGRESS', id: 22, attempt: 1 },
    { __typename: 'CheckRun', name: 'unrelated', status: 'COMPLETED', conclusion: 'FAILURE', id: 23 },
  ]
  const observed = await h.ci.refresh({ repoKey: REPO, number: NUMBER })
  assert.equal(observed.needsModel, true)
  assert.deepEqual(observed.wake.failedChecks, ['build'])
  assert.ok(observed.ignoredChecks.includes('unrelated'))
  await h.ci.flush()
  assert.equal(h.prompted.length, 1, 'no resume prompt while the executor seat is still held')
  const pending = h.watch()
  assert.equal(pending.wake.state, 'pending', 'pending wake preserved for recovery')
  const ghCalls = h.github.calls.filter(call => call.command === 'gh')
  assert.equal(ghCalls.length, 1)
  assert.ok(ghCalls[0].args.includes('headRefOid,statusCheckRollup'))

  h.settleRound(1)
  assert.equal(h.record().seats.at(-1).status, 'released')
  const resumed = await h.service.tick()
  const resumeResult = resumed.results.find(item => item.ok)
  assert.ok(resumeResult, JSON.stringify(resumed.results))
  assert.equal(h.prompted.length, 2)
  const secondPrompt = h.prompted[1]
  assert.match(secondPrompt.requestId, /^hive-ci-7-/)
  assert.equal(secondPrompt.sessionId, 'session-1', 'delivered to the current effective executor, not another session')
  assert.match(secondPrompt.content[0].text, /\[HIVE-CI-FOLLOWUP issue=github\.com\/acme-org\/service-alpha#7/)
  assert.match(secondPrompt.content[0].text, /build/)
  assert.match(secondPrompt.content[0].text, /实际排查/)
  assert.equal(h.created.length, 1, 'no replacement session')
  const after = h.record()
  assert.equal(after.resume.deliveryId, secondPrompt.requestId)
  const dispatched = h.watch()
  assert.equal(dispatched.wake.state, 'dispatched')
  assert.equal(dispatched.wake.deliveryId, secondPrompt.requestId)
  assert.equal(dispatched.wake.receipt.status, 'accepted')
  assert.equal(dispatched.wake.sessionId, 'session-1')
  assert.equal(dispatched.lastInvestigated.deliveryId, secondPrompt.requestId)

  // Repeated observation/replay after dispatch only updates queue state; it does not investigate twice.
  h.settleRound(2)
  const replay = await h.ci.refresh({ repoKey: REPO, number: NUMBER })
  assert.equal(replay.needsModel, false)
  assert.equal(replay.wake.state, 'dispatched')
  await h.ci.flush()
  const idle = await h.service.tick()
  assert.equal(idle.granted.length, 0)
  assert.equal(h.prompted.length, 2)
  assert.equal(h.watch().history.filter(entry => entry.kind === 'investigation-dispatched').length, 1)
})

test('simultaneous failure-triggered follow-up and unified scheduler tick investigate exactly once', async (t) => {
  const h = makeHarness(t)
  const CUR = h.baseCommit
  await h.service.tick()
  h.ci.registerCandidate({ repoKey: REPO, number: NUMBER, prNumber: 42, candidateSha: CUR, requiredChecks: ['build'] })
  h.settleRound(1)
  const observed = h.ci.observe(observeInput(CUR, [{ name: 'build', status: 'failure' }]))
  assert.equal(observed.needsModel, true)
  // Model-driven follow-up tick is queued in a microtask; the unified scheduler
  // is also explicitly ticked in the same window.
  const explicitTick = h.service.tick()
  const queuedTick = h.ci.flush()
  await Promise.all([explicitTick, queuedTick])
  // A trailing tick (e.g. a timer firing after seating) must not double-dispatch.
  await h.service.tick()
  assert.equal(h.prompted.length, 2, 'exactly one investigation prompt in total')
  assert.equal(h.created.length, 1)
  assert.equal(h.watch().wake.state, 'dispatched')
  assert.equal(h.watch().history.filter(entry => entry.kind === 'investigation-dispatched').length, 1)
})

test('GitHub read failure leaves waits and pending work untouched; recovered rerun success releases only its own wait', async (t) => {
  const h = makeHarness(t)
  const CUR = h.baseCommit
  await h.service.tick()
  h.ci.registerCandidate({ repoKey: REPO, number: NUMBER, prNumber: 42, candidateSha: CUR, requiredChecks: ['build', 'test'] })
  h.settleRound(1)
  h.github.readError = new Error('simulated GitHub outage')
  h.github.headRefOid = CUR
  const failedRead = await h.ci.refresh({ repoKey: REPO, number: NUMBER })
  assert.match(failedRead.error, /simulated GitHub outage/)
  assert.equal(failedRead.needsModel, false)
  assert.equal(h.prompted.length, 1)
  assert.deepEqual(h.ci.evidenceFor(REPO, NUMBER).remainingChecks, ['build', 'test'])
  assert.ok(h.watch().history.some(entry => entry.kind === 'read-failed'))

  h.github.readError = null
  // Recovery returns an old-commit success, a current build failure, and an unrelated check.
  h.github.rollup = [
    { __typename: 'StatusContext', context: 'test', state: 'SUCCESS', id: 1, headSha: OLD },
    { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'FAILURE', id: 31, attempt: 1 },
    { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE', id: 32 },
  ]
  const recovered = await h.ci.refresh({ repoKey: REPO, number: NUMBER })
  assert.equal(recovered.needsModel, true)
  assert.deepEqual(recovered.updated.map(item => item.name), ['build'])
  assert.ok(recovered.ignoredChecks.includes('test'))
  await h.ci.flush()
  assert.equal(h.prompted.length, 2)
  assert.equal(h.created.length, 1)
  assert.match(h.prompted[1].requestId, /^hive-ci-7-/)

  // Rerun succeeds for build; test still active because stale old-commit success never released it.
  h.github.rollup = [
    { __typename: 'StatusContext', context: 'test', state: 'SUCCESS', id: 1, headSha: OLD },
    { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS', id: 33, attempt: 2 },
    { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE', id: 32 },
  ]
  const success = await h.ci.refresh({ repoKey: REPO, number: NUMBER })
  assert.equal(success.needsModel, false)
  assert.deepEqual(success.activeWaits, ['test'], 'build rerun success released only build wait; test still waiting')
  assert.equal(h.ci.evidenceFor(REPO, NUMBER).state, 'waiting')
  await h.ci.flush()
  assert.equal(h.prompted.length, 2, 'rerun success or unrelated lint failure does not wake again')
})

test('rejected CI investigation retries with a new stable key after recovery and actually investigates once', async (t) => {
  const h = makeHarness(t)
  const CUR = h.baseCommit
  await h.service.tick()
  h.settleRound(1)
  h.ci.registerCandidate({ repoKey: REPO, number: NUMBER, prNumber: 42, candidateSha: CUR, requiredChecks: ['build'] })
  h.setPromptAccepted(false)
  const observed = h.ci.observe(observeInput(CUR, [{ name: 'build', status: 'failure', runId: 10, attempt: 1 }]))
  assert.equal(observed.needsModel, true)
  await h.ci.flush()
  assert.equal(h.prompted.length, 2, 'one attempted investigation was explicitly rejected')
  const rejected = h.record()
  assert.equal(rejected.deliveries.length, 2)
  const rejectedId = rejected.deliveries[1].id
  assert.equal(rejected.deliveries[1].status, 'rejected')
  assert.equal(rejected.seats.at(-1).status, 'released', 'rejected attempt released its seat')
  assert.equal(h.watch().wake.state, 'pending', 'rejected delivery did not close the investigation')
  assert.equal(h.watch().lastInvestigated, null)

  h.setPromptAccepted(true)
  const resumed = await h.service.tick()
  const ok = resumed.results.find(item => item.ok)
  assert.ok(ok, JSON.stringify(resumed))
  assert.equal(h.prompted.length, 3)
  const retried = h.prompted[2]
  assert.notEqual(retried.requestId, rejectedId, 'an explicitly rejected delivery is retried under a fresh stable retry key')
  assert.equal(retried.sessionId, rejected.deliveries[0].sessionId)
  assert.match(retried.content[0].text, /实际排查/)
  const after = h.record()
  assert.equal(after.deliveries.at(-1).status, 'accepted')
  assert.equal(after.resume.deliveryId, retried.requestId)
  assert.equal(h.watch().wake.state, 'dispatched')
  assert.equal(h.watch().wake.deliveryId, retried.requestId)
  assert.equal(h.watch().history.filter(entry => entry.kind === 'investigation-dispatched').length, 1)
  // Repeated ticks/replay never send an accepted investigation again.
  await h.service.tick()
  await h.ci.refresh({ repoKey: REPO, number: NUMBER }).catch(() => null)
  assert.equal(h.prompted.length, 3)
  assert.equal(h.created.length, 1)
})

test('a failure rejected while offline followed by rerun success dispatches nothing after recovery', async (t) => {
  const h = makeHarness(t)
  const CUR = h.baseCommit
  await h.service.tick()
  h.settleRound(1)
  h.ci.registerCandidate({ repoKey: REPO, number: NUMBER, prNumber: 42, candidateSha: CUR, requiredChecks: ['build'] })
  h.setPromptAccepted(false)
  h.ci.observe(observeInput(CUR, [{ name: 'build', status: 'failure', runId: 10, attempt: 1 }]))
  await h.ci.flush()
  assert.equal(h.prompted.length, 2)
  assert.equal(h.record().deliveries[1].status, 'rejected')
  assert.equal(h.watch().wake.state, 'pending')
  // While the session is still unavailable, the rerun succeeds and clears the wake.
  const success = h.ci.observe(observeInput(CUR, [{ name: 'build', status: 'success', runId: 11, attempt: 2 }]))
  assert.equal(success.needsModel, false)
  assert.equal(success.wake.state, 'cancelled')
  h.setPromptAccepted(true)
  const afterRecovery = await h.service.tick()
  assert.equal(afterRecovery.granted.length, 0)
  assert.equal(h.prompted.length, 2, 'no new investigation is dispatched after recovery')
  assert.equal(h.watch().wake.state, 'cancelled')
})

test('old candidate failure/wait after the worktree advances to a new commit never wakes the new HEAD', async (t) => {
  const h = makeHarness(t)
  const OLD_CANDIDATE = h.baseCommit
  await h.service.tick()
  h.ci.registerCandidate({ repoKey: REPO, number: NUMBER, prNumber: 42, candidateSha: OLD_CANDIDATE, requiredChecks: ['build', 'test'] })
  const observed = h.ci.observe(observeInput(OLD_CANDIDATE, [
    { name: 'build', status: 'failure', runId: 10, attempt: 1 },
    { name: 'test', status: 'pending', runId: 11, attempt: 1 },
  ]))
  assert.equal(observed.needsModel, true)
  await h.ci.flush()
  assert.equal(h.prompted.length, 1, 'seat is still held so pending investigation waits')
  assert.equal(h.watch().wake.state, 'pending')

  // The executor commits a new candidate locally and releases its seat.
  const worktree = h.record().worktreePath
  const git = args => execFileSync('git', ['-C', worktree, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  fs.writeFileSync(path.join(worktree, 'new-work.txt'), 'new candidate work\n')
  git(['add', 'new-work.txt'])
  git(['commit', '-m', 'new candidate'])
  const moved = git(['rev-parse', 'HEAD'])
  assert.notEqual(moved, OLD_CANDIDATE)
  h.executionStore.update(h.record().id, next => { next.resume = { headCommit: moved, checkedCount: 0, fingerprint: 'baseline-at-new-head', attempts: 0, deliveryId: 'hive-resume-seed', at: new Date().toISOString() } })
  h.settleRound(1)
  assert.equal(h.record().seats.at(-1).status, 'released')

  const stale = h.ci.evidenceFor(REPO, NUMBER, h.record())
  assert.equal(stale.state, 'stale')
  assert.equal(stale.stale, true)
  assert.equal(stale.currentHead, moved)
  const afterMove = await h.service.tick()
  assert.equal(afterMove.granted.length, 0, 'old candidate failure does not dispatch to the new HEAD')
  assert.equal(h.prompted.length, 1)
  // Late old-candidate observations are ignored too, including a wait release/failure replay.
  const late = h.ci.observe(observeInput(OLD_CANDIDATE, [
    { name: 'build', status: 'failure', runId: 12, attempt: 2 },
    { name: 'test', status: 'success', runId: 13, attempt: 2 },
  ]))
  assert.equal(late.ignored, true)
  assert.equal(late.reason, 'stale-current-head')
  assert.equal(late.needsModel, false)
  await h.service.tick()
  assert.equal(h.prompted.length, 1)
})
