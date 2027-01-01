import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { openOfflineStore } from '../plugin/dsh-ghost-hive/lib/offline-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openHiveStore } from '../plugin/dsh-ghost-hive/lib/store.js'
import { allSpaceRepos, repositoryKey } from '../plugin/dsh-ghost-hive/lib/multi-repo.js'
import { createCapacityService } from '../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { executeTakeover, executeProgressQuery, matchOfflineReconcileCommand } from '../plugin/dsh-ghost-hive/lib/intake.js'
import {
  classifyOfflineAction, gateOfflineAction, classifyGithubFailure, isGithubUnavailable,
  requirementDigest, authorizationFingerprint, assessOfflineContext, beginOfflineWork,
  reconcileReconnect, reconcileOutcome, remoteActionBlocked, readWorktreeFacts,
} from '../plugin/dsh-ghost-hive/lib/offline.js'

const execFileAsync = promisify(execFile)
const REPO_KEY = 'github.com/acme-org/service'

function makeIntake(overrides = {}) {
  return {
    spaceId: 'space-1', repoKey: REPO_KEY, host: 'github.com', owner: 'acme-org', repo: 'service', number: 73,
    url: 'https://github.com/acme-org/service/issues/73', title: 'T54a GitHub 离线', issueState: 'OPEN',
    takeover: { state: 'taken-over' },
    startIntent: { requested: true, requestedAt: '2026-12-22T01:00:00.000Z' },
    scope: { state: 'active' }, queue: {}, activity: [],
    ...overrides,
  }
}

function makeExecution(overrides = {}) {
  return {
    id: 'exec-1', spaceId: 'space-1', repoKey: REPO_KEY, number: 73, sessionId: 'session-exec',
    worktreePath: '/tmp/worktree', branch: 'issue/73', baseCommit: 'a'.repeat(40), deliveries: [],
    ...overrides,
  }
}

function makeWorktree(overrides = {}) {
  return { available: true, path: '/tmp/worktree', branch: 'issue/73', head: 'b'.repeat(40), uncommitted: [], conflicts: [], ...overrides }
}

function makeIssue(overrides = {}) {
  return { title: 'T54a GitHub 离线', body: '', state: 'OPEN', ...overrides }
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-offline-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function startedEpisode(t, extra = {}) {
  const store = openOfflineStore(path.join(tempDir(t), 'offline.json'))
  const started = beginOfflineWork({
    store, intake: makeIntake(), execution: makeExecution(), worktree: makeWorktree(),
    receipts: [{ id: 'pr-1', kind: 'pr-create', state: 'created' }], ...extra,
  })
  assert.equal(started.started, true)
  return { store, episode: started.episode }
}

function makeSpaceFor(cwd) {
  return {
    id: 'space-1', name: 'Alpha 单仓空间', multiRepoMode: false,
    repo: {
      workspaceId: 'ws-1', workspacePath: cwd,
      remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
      account: null, devBranch: null, owner: { id: 'owner-1' },
    },
  }
}

function makeCaller(cwd, text = '接管 acme-org/service#73') {
  return {
    session: {
      id: 'session-main',
      header: { cwd, parentSession: null, origin: 'root', delegationDepth: 0 },
      readEvents: async () => [
        { type: 'turn/start' },
        { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
      ],
    },
    model: { current: () => null },
  }
}

function makeRegistry(cwd) {
  const workspace = { id: 'ws-1', path: cwd, sessionIds: ['session-main'] }
  return { get: () => workspace, list: () => [workspace] }
}

function unavailableRead() {
  return async () => { const error = new Error('github unreachable'); error.githubState = 'unavailable'; throw error }
}

test('local work continues offline while remote actions wait', () => {
  const episode = { state: 'offline' }
  assert.equal(classifyOfflineAction('local-commit').kind, 'local')
  assert.equal(gateOfflineAction(episode, 'local-modify').allowed, true)
  assert.equal(gateOfflineAction(episode, 'local-test').allowed, true)
  assert.equal(gateOfflineAction(episode, 'local-review').allowed, true)
  for (const action of ['remote-takeover', 'remote-push', 'remote-pr-create', 'remote-merge', 'remote-close-issue']) {
    const gate = gateOfflineAction(episode, action)
    assert.equal(gate.allowed, false, action)
    assert.equal(gate.state, 'waiting-remote', action)
  }
  assert.equal(gateOfflineAction(episode, 'unclassified-action').allowed, false)
  assert.equal(gateOfflineAction({ state: 'reconciled-ready' }, 'remote-push').allowed, true)
  assert.equal(gateOfflineAction({ state: 'user-decision' }, 'remote-push').allowed, false)
  assert.equal(gateOfflineAction({ state: 'reconciled-wait' }, 'remote-push').allowed, false)
  assert.equal(gateOfflineAction({ state: 'user-decision' }, 'local-test').allowed, true)
  assert.equal(remoteActionBlocked('offline'), true)
  assert.equal(remoteActionBlocked('reconciled-ready'), false)
})

test('GitHub failures are classified and auth is never mistaken for an outage', () => {
  assert.equal(classifyGithubFailure(Object.assign(new Error('getaddrinfo ENOTFOUND github.com'), { code: 'ENOTFOUND' })), 'unavailable')
  assert.equal(classifyGithubFailure(new Error('error connecting to github.com: dial tcp: lookup github.com: no such host')), 'unavailable')
  assert.equal(classifyGithubFailure(new Error('HTTP 401: Bad credentials')), 'auth')
  assert.equal(classifyGithubFailure(new Error('unexpected failure')), 'unknown')
  assert.equal(classifyGithubFailure(Object.assign(new Error('x'), { githubState: 'unavailable' })), 'unavailable')
  assert.equal(isGithubUnavailable(Object.assign(new Error('x'), { remoteUnavailable: true, githubState: 'unavailable' })), true)
  assert.equal(isGithubUnavailable(new Error('HTTP 403 forbidden')), false)
})

test('requirement and authorization digests change only with real changes', () => {
  const issue = makeIssue()
  assert.equal(requirementDigest(issue), requirementDigest({ ...issue }))
  assert.notEqual(requirementDigest(issue), requirementDigest({ ...issue, body: 'changed requirement' }))
  assert.notEqual(requirementDigest(issue), requirementDigest({ ...issue, title: 'renamed' }))
  const intake = makeIntake()
  assert.equal(authorizationFingerprint(intake), authorizationFingerprint(makeIntake()))
  assert.notEqual(authorizationFingerprint(intake), authorizationFingerprint(makeIntake({ queue: { hold: 'user stopped' } })))
  assert.notEqual(authorizationFingerprint(intake), authorizationFingerprint(makeIntake({ startIntent: { requested: false } })))
  assert.notEqual(authorizationFingerprint(intake), authorizationFingerprint(makeIntake({ issueState: 'CLOSED' })))
})

test('context must be authorized and complete before an episode can start', () => {
  assert.deepEqual(assessOfflineContext({ intake: makeIntake(), execution: makeExecution(), worktree: makeWorktree() }), { complete: true, missing: [] })
  const unauthorized = assessOfflineContext({ intake: makeIntake({ startIntent: { requested: false } }), execution: makeExecution(), worktree: makeWorktree() })
  assert.equal(unauthorized.complete, false)
  assert.ok(unauthorized.missing.includes('start-intent'))
  const noSession = assessOfflineContext({ intake: makeIntake(), execution: makeExecution({ sessionId: null }), worktree: makeWorktree() })
  assert.ok(noSession.missing.includes('execution-session'))
  const wrongBranch = assessOfflineContext({ intake: makeIntake(), execution: makeExecution(), worktree: makeWorktree({ branch: 'other' }) })
  assert.ok(wrongBranch.missing.includes('worktree-branch-mismatch'))
  const noTakeover = assessOfflineContext({ intake: makeIntake({ takeover: { state: 'pending' } }), execution: makeExecution(), worktree: makeWorktree() })
  assert.ok(noTakeover.missing.includes('trusted-takeover'))
})

test('begin registers only complete work and endpoint reload keeps the receipts', (t) => {
  const file = path.join(tempDir(t), 'offline.json')
  const store = openOfflineStore(file)
  const refused = beginOfflineWork({ store, intake: makeIntake({ startIntent: { requested: false } }), execution: makeExecution(), worktree: makeWorktree() })
  assert.equal(refused.started, false)
  assert.equal(refused.state, 'waiting-remote')
  assert.equal(store.list().length, 0)
  const started = beginOfflineWork({ store, intake: makeIntake(), execution: makeExecution(), worktree: makeWorktree(), receipts: [{ id: 'pr-1', kind: 'pr-create', state: 'created' }] })
  assert.equal(started.started, true)
  assert.equal(started.episode.state, 'offline')
  assert.equal(started.episode.receipts[0].state, 'succeeded')
  const reused = beginOfflineWork({ store, intake: makeIntake(), execution: makeExecution(), worktree: makeWorktree() })
  assert.equal(reused.started, false)
  assert.equal(reused.reused, true)
  const reloaded = openOfflineStore(file)
  assert.equal(reloaded.getByIssue(REPO_KEY, 73).issueKey, REPO_KEY + '#73')
  fs.writeFileSync(file, JSON.stringify({ version: 1, episodes: [{ id: 'broken' }] }))
  assert.throws(() => openOfflineStore(file), /invalid offline store/)
})

test('reconnect without GitHub stays offline and reports nothing as done', (t) => {
  const { episode } = startedEpisode(t)
  const report = reconcileReconnect({ episode, remote: { available: false, error: 'no such host' }, local: makeWorktree(), intake: makeIntake(), receipts: [] })
  assert.equal(report.state, 'offline')
  assert.deepEqual(report.alreadySucceeded, [])
  assert.deepEqual(report.resendCandidates, [])
  assert.equal(report.userDecisions.length, 0)
})

test('a changed requirement or authorization is handed to the current user', (t) => {
  const { episode } = startedEpisode(t)
  const changedRequirement = reconcileReconnect({ episode, remote: { available: true, issue: makeIssue({ body: 'new requirement' }) }, local: makeWorktree(), intake: makeIntake(), receipts: [] })
  assert.equal(changedRequirement.state, 'user-decision')
  assert.equal(changedRequirement.userDecisions[0].kind, 'requirement-changed')
  const changedAuthorization = reconcileReconnect({ episode, remote: { available: true, issue: makeIssue() }, local: makeWorktree(), intake: makeIntake({ queue: { hold: 'stopped' } }), receipts: [] })
  assert.equal(changedAuthorization.state, 'user-decision')
  assert.ok(changedAuthorization.userDecisions.some(item => item.kind === 'authorization-changed'))
  const closed = reconcileReconnect({ episode, remote: { available: true, issue: makeIssue({ state: 'CLOSED' }) }, local: makeWorktree(), intake: makeIntake(), receipts: [] })
  assert.ok(closed.userDecisions.some(item => item.kind === 'issue-closed'))
  assert.equal(reconcileOutcome(closed).blocked, true)
})

test('already-succeeded receipts are never resent and unknown ones stay pending', (t) => {
  const { episode } = startedEpisode(t)
  const receipts = [
    { id: 'delivery:1', kind: 'native-delivery', state: 'observed' },
    { id: 'delivery:2', kind: 'native-delivery', state: 'unknown' },
    { id: 'pr-9', kind: 'pr-create', state: 'created' },
    { id: 'pr-10', kind: 'pr-create', state: 'unknown' },
  ]
  const report = reconcileReconnect({ episode, remote: { available: true, issue: makeIssue() }, local: makeWorktree(), intake: makeIntake(), receipts })
  assert.ok(report.alreadySucceeded.some(item => item.id === 'pr-1'), 'saved success stays succeeded')
  assert.ok(report.alreadySucceeded.some(item => item.id === 'delivery:1'))
  assert.ok(report.alreadySucceeded.some(item => item.id === 'pr-9' && item.discovered === true))
  assert.ok(report.pendingVerification.some(item => item.id === 'delivery:2'))
  assert.ok(report.pendingVerification.some(item => item.id === 'pr-10'))
  assert.equal(report.resendCandidates.length, 0)
  assert.equal(report.state, 'wait')
  const failed = reconcileReconnect({ episode, remote: { available: true, issue: makeIssue() }, local: makeWorktree(), intake: makeIntake(), receipts: [{ id: 'push-1', kind: 'remote-push', state: 'failed' }] })
  assert.ok(failed.resendCandidates.some(item => item.id === 'push-1'))
  assert.ok(!failed.alreadySucceeded.some(item => item.id === 'push-1'))
})

test('reconcileOutcome maps reports to gating decisions', (t) => {
  const { episode } = startedEpisode(t)
  const ready = reconcileOutcome(reconcileReconnect({ episode, remote: { available: true, issue: makeIssue() }, local: makeWorktree(), intake: makeIntake(), receipts: [] }))
  assert.equal(ready.state, 'ready')
  assert.equal(ready.blocked, false)
  const changed = reconcileOutcome(reconcileReconnect({ episode, remote: { available: true, issue: makeIssue({ body: 'x' }) }, local: makeWorktree(), intake: makeIntake(), receipts: [] }))
  assert.equal(changed.blocked, true)
  assert.equal(changed.requirementChanged, true)
  const offline = reconcileOutcome(reconcileReconnect({ episode, remote: { available: false }, local: makeWorktree(), intake: makeIntake(), receipts: [] }))
  assert.equal(offline.blocked, true)
  assert.ok(offline.note.includes('离线'))
})

test('reconnect records local commits and uncommitted work without rewriting them', async (t) => {
  const root = tempDir(t)
  await execFileAsync('git', ['init', '-b', 'main', root])
  await execFileAsync('git', ['-C', root, 'config', 'user.email', 'hive@example.test'])
  await execFileAsync('git', ['-C', root, 'config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(root, 'a.txt'), 'a\n')
  await execFileAsync('git', ['-C', root, 'add', '.'])
  await execFileAsync('git', ['-C', root, 'commit', '-m', 'initial'])
  fs.writeFileSync(path.join(root, 'b.txt'), 'b\n')
  const facts = await readWorktreeFacts({ worktreePath: root })
  assert.equal(facts.available, true)
  assert.equal(facts.branch, 'main')
  assert.equal(facts.uncommitted.length, 1)
  const { episode } = startedEpisode(t)
  const report = reconcileReconnect({ episode, remote: { available: true, issue: makeIssue() }, local: facts, intake: makeIntake(), receipts: [] })
  assert.equal(report.commits.readable, true)
  assert.equal(report.commits.branch, 'main')
  assert.equal(report.commits.uncommitted.length, 1)
  assert.ok(report.notes.some(note => /分支/.test(note)))
  assert.equal(report.state, 'user-decision')
  assert.equal(reconcileOutcome(report).blocked, true)
  assert.equal(fs.readFileSync(path.join(root, 'b.txt'), 'utf8'), 'b\n')
})

test('offline reconcile command matching is narrow and never matches takeover wording', () => {
  const key = REPO_KEY + '#73'
  assert.equal(matchOfflineReconcileCommand('核对 acme-org/service#73 的离线现场', key), true)
  assert.equal(matchOfflineReconcileCommand('核对acme-org/service#73的离线记录', key), true)
  assert.equal(matchOfflineReconcileCommand('请核对 https://github.com/acme-org/service/issues/73 的离线现场', key), true)
  assert.equal(matchOfflineReconcileCommand('接管 acme-org/service#73', key), false)
  assert.equal(matchOfflineReconcileCommand('接管 acme-org/service#73 并开工', key), false)
  assert.equal(matchOfflineReconcileCommand('核对 acme-org/service#74 的离线现场', key), false)
  assert.equal(matchOfflineReconcileCommand('核对 acme-org/service#73 的离线现场，再接管 acme-org/other#9', key), false)
  assert.equal(matchOfflineReconcileCommand('帮我看看 acme-org/service#73 的离线现场', key), false)
  assert.equal(matchOfflineReconcileCommand('核对 acme-org/service#73 的离线现场？', key), false)
  assert.equal(matchOfflineReconcileCommand('核对的离线现场 acme-org/service#73', key), false)
  assert.equal(matchOfflineReconcileCommand('核。对 acme-org/service#73 的离线现场', key), false)
})

test('takeover waits when GitHub is unreachable and writes nothing', async (t) => {
  const root = tempDir(t)
  const writes = []
  const intakeStore = { listTakeovers: () => [], getTakeover: () => null, takeOver: () => writes.push('takeOver'), takeOverPlan: () => writes.push('takeOverPlan') }
  await assert.rejects(
    executeTakeover({ listSpaces: () => [makeSpaceFor(root)], workspaceRegistry: makeRegistry(root), intakeStore, agent: makeCaller(root), reference: 'acme-org/service#73', readIssue: unavailableRead() }),
    (error) => error.code === 'GITHUB_UNAVAILABLE',
  )
  assert.deepEqual(writes, [])
})

test('progress query keeps the saved plan when GitHub is unreachable', async (t) => {
  const root = tempDir(t)
  const existing = { spaceId: 'space-1', repoKey: REPO_KEY, number: 73, plan: { items: [{ included: true, dependencies: [REPO_KEY + '#1'] }] } }
  const intakeStore = { getTakeover: () => existing, refreshPlan: () => { throw new Error('must not write while offline') } }
  const result = await executeProgressQuery({ listSpaces: () => [makeSpaceFor(root)], workspaceRegistry: makeRegistry(root), intakeStore, agent: makeCaller(root), reference: 'acme-org/service#73', readIssue: unavailableRead() })
  assert.equal(result.waitingRemote, true)
  assert.equal(result.record, existing)
})

test('explicit reconcile command runs before any dependency refresh, for plans with dependencies', async (t) => {
  const root = tempDir(t)
  const existing = {
    spaceId: 'space-1', repoKey: REPO_KEY, number: 73,
    plan: { items: [{ included: true, dependencies: [REPO_KEY + '#1'], dependenciesMissing: [] }] },
    queue: {}, takeover: { state: 'taken-over' }, startIntent: { requested: true }, issueState: 'OPEN',
  }
  let refreshed = false
  const intakeStore = {
    getTakeover: () => existing,
    refreshPlan: () => { refreshed = true; return { refreshed: true } },
    recordProgressQuery: () => ({ recorded: true }),
  }
  let reconciled = false
  const offline = { reconnect: async () => { reconciled = true; return { state: 'wait', outcome: { state: 'wait', blocked: true, note: '离线未通过只读核对：待核实回执 1 项' }, notes: [] } } }
  const result = await executeProgressQuery({
    listSpaces: () => [makeSpaceFor(root)],
    workspaceRegistry: makeRegistry(root),
    intakeStore,
    agent: makeCaller(root, '核对 acme-org/service#73 的离线现场'),
    reference: 'acme-org/service#73',
    readIssue: async () => { throw new Error('must not read GitHub during the explicit reconcile') },
    offline,
  })
  assert.equal(reconciled, true)
  assert.equal(refreshed, false, 'dependency refresh must not run before the reconcile')
  assert.equal(result.offlineReconcile?.blocked, true)
})

test('takeover wording on a plan with dependencies keeps the ordinary refresh path', async (t) => {
  const root = tempDir(t)
  const existing = {
    spaceId: 'space-1', repoKey: REPO_KEY, number: 73,
    plan: { items: [{ included: true, dependencies: [REPO_KEY + '#9'], dependenciesMissing: [] }] },
    queue: {}, takeover: { state: 'taken-over' }, startIntent: { requested: true }, issueState: 'OPEN',
  }
  let refreshed = false
  const intakeStore = {
    getTakeover: () => existing,
    refreshPlan: () => { refreshed = true; return { refreshed: true } },
    recordProgressQuery: () => ({ recorded: true }),
  }
  let reconciled = false
  const offline = { reconnect: async () => { reconciled = true; return { state: 'wait', outcome: { blocked: true, note: 'x' }, notes: [] } } }
  await executeProgressQuery({
    listSpaces: () => [makeSpaceFor(root)],
    workspaceRegistry: makeRegistry(root),
    intakeStore,
    agent: makeCaller(root, '接管 acme-org/service#73'),
    reference: 'acme-org/service#73',
    readIssue: async () => ({ number: 73, title: 't', body: '', state: 'OPEN' }),
    offline,
  })
  assert.equal(reconciled, false, 'takeover wording must never trigger the offline reconcile')
  assert.equal(refreshed, true)
})

function buildService({ t, worktreeDir }) {
  const root = tempDir(t)
  const dir = path.join(root, 'state')
  const executionStore = openExecutionStore(path.join(dir, 'executions.json'))
  const offlineStore = openOfflineStore(path.join(dir, 'offline.json'))
  const intake = makeIntake()
  const hiveStore = openHiveStore(path.join(dir, 'spaces.json'))
  const created = hiveStore.createSpace({ name: 'Alpha 单仓空间', multiRepoMode: false })
  const repo = makeSpaceFor(worktreeDir).repo
  const bound = hiveStore.bindWorkspace({
    spaceId: created.id,
    workspace: { id: 'ws-1', path: worktreeDir, title: 'ws' },
    repoFacts: {
      remote: repo.remote, account: { status: 'unknown', host: 'github.com', login: null, configuredLogin: null, via: 'none', reason: 'fixture', checkedAt: '2026-12-22T01:00:00Z' }, devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev', remote: null },
      owner: { id: 'owner-1', displayName: 'o' }, workspaceId: 'ws-1', workspacePath: worktreeDir, workspaceTitle: 'ws', gitRoot: worktreeDir,
    },
  })
  const space = { ...bound, repo: bound.repo ?? repo }
  intake.spaceId = created.id
  return { executionStore, offlineStore, intake, space, hiveStore, root }
}

test('auto-resume is gated by the offline episode even when the issue read would succeed', async (t) => {
  const root = tempDir(t)
  await execFileAsync('git', ['init', '-b', 'dev', root])
  await execFileAsync('git', ['-C', root, 'config', 'user.email', 'hive@example.test'])
  await execFileAsync('git', ['-C', root, 'config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(root, 'a.txt'), 'a\n')
  await execFileAsync('git', ['-C', root, 'add', '.'])
  await execFileAsync('git', ['-C', root, 'commit', '-m', 'base'])
  fs.writeFileSync(path.join(root, 'feature.txt'), 'f\n')
  await execFileAsync('git', ['-C', root, 'add', '.'])
  await execFileAsync('git', ['-C', root, 'commit', '-m', 'candidate'])
  const { executionStore, offlineStore, intake, space, hiveStore } = buildService({ t, worktreeDir: root })
  const initialIntake = intake
  intake.queue = { ready: true, manualPriority: 0, unlockCount: 0, resume: true, readyAt: '2026-12-22T01:00:00Z' }
  const head = await execFileAsync('git', ['-C', root, 'rev-parse', 'HEAD']).then(r => r.stdout.trim())
  const baseCommit = await execFileAsync('git', ['-C', root, 'rev-parse', 'HEAD~1']).then(r => r.stdout.trim())
  const acquired = executionStore.acquireSeat({ space, intake, slot: { slotId: 'slot-1', status: 'granted', spaceId: space.id, issueKey: intake.repoKey + '#' + intake.number } })
  const executionId = acquired.record.id
  executionStore.update(executionId, next => {
    delete next.autoResendBlocked
    delete next.queue
    next.worktreePath = root
    next.branch = 'dev'
    next.baseCommit = baseCommit
    next.status = 'settled'
    next.sessionId = 'session-exec'
    next.originalSessionId = 'session-exec'
    next.sessions = [{ sessionId: 'session-exec', openedAt: '2026-12-22T01:00:00Z', reason: 'initial', replaces: null, verifiedAt: '2026-12-22T01:00:01Z', workspaceId: 'ws-1' }]
    next.deliveries = [{ id: 'round-1', sessionId: 'session-exec', requestedAt: '2026-12-22T01:00:00Z', acceptedAt: '2026-12-22T01:00:01Z', userSeq: 1, turn: 1, endSeq: 2, endKind: 'completed', status: 'observed', error: null }]
    next.queue = { ready: true, manualPriority: 0, unlockCount: 0, resume: true, readyAt: '2026-12-22T01:00:00Z' }
  })
  executionStore.releaseSeat(executionId, { reason: 'settled:latest-root-turn-ended' })
  const trigger = await execFileAsync('git', ['-C', root, 'rev-parse', 'HEAD']).then(r => r.stdout.trim())
  fs.writeFileSync(path.join(root, 'trigger.txt'), 't\n')
  await execFileAsync('git', ['-C', root, 'add', '.'])
  await execFileAsync('git', ['-C', root, 'commit', '-m', 'trigger resume'])
  executionStore.update(executionId, next => {
    next.resume = { fingerprint: 'f0', headCommit: trigger, checkedCount: 0, deliveryId: 'hive-resume-73-0', attempts: 1, at: '2026-12-22T01:00:05Z' }
    next.autoResendBlocked = undefined
  })
  intake.bodyExcerpt = '## 验收\n- [ ] base\n- [ ] offline-feature.txt\n'
  const issue = makeIssue({ body: intake.bodyExcerpt, state: undefined })
  const readIssue = async () => issue
  const dispatched = []
  const dispatchAttempts = []
  const currentHead = (await execFileAsync('git', ['-C', root, 'rev-parse', 'HEAD'])).stdout.trim()
  const { capacityService } = createCapacityService(
    { get: name => (name === 'sessionController' ? null : null), on: () => {} },
    { multiRepo: { allSpaceRepos, repositoryKey }, store: hiveStore, intakeStore: { listTakeovers: () => [initialIntake] }, executionStore, worktreeStore: null, offlineStore, nativeServices: () => ({}) },
    {
      capacityDispatchOverride: async ({ entry, resume }) => { dispatchAttempts.push({ entry, resume }); return {} },
      capacityReadIssue: readIssue,
      capacityResumeEvidence: async () => ({ headCommit: await execFileAsync('git', ['-C', root, 'rev-parse', 'HEAD']).then(r => r.stdout.trim()), issueState: 'OPEN', body: issue.body }),
      // Screening is synchronous. Model unknown ancestry until the checklist advances.
      capacityResumeScreenEvidence: () => ({ headCommit: currentHead, commitProgress: 'unknown', issueState: 'OPEN', body: issue.body }),
    },
  )
  const r1 = await capacityService.tick()
  assert.equal(r1.skipped[0]?.reason, 'waiting-decision')
  assert.equal(dispatched.length, 0, 'without trusted evidence the resume waits')
  dispatchAttempts.length = 0
  issue.body = '## 验收\n- [x] base\n- [ ] offline-feature.txt\n'
  intake.bodyExcerpt = issue.body
  await capacityService.tick()
  assert.equal(dispatchAttempts.length, 1)
  assert.equal(dispatchAttempts[0].resume.action, 'resume')
  dispatchAttempts.length = 0
  const stored = offlineStore.begin({
    spaceId: intake.spaceId, repoKey: REPO_KEY, number: 73, issueKey: REPO_KEY + '#73', url: intake.url,
    authorization: { fingerprint: authorizationFingerprint(intake) },
    requirement: { digest: requirementDigest({ title: intake.title, body: '' }), title: intake.title, updatedAt: intake.updatedAt },
    worktree: { path: root, branch: 'dev', baseCommit, head: head, sessionId: 'session-exec' },
    review: null, receipts: [], reason: 'test-offline', now: new Date().toISOString(),
  })
  assert.equal(stored.state, 'offline')
  issue.body = intake.bodyExcerpt
  const gate = await capacityService.offline.reconnect(REPO_KEY, 73)
  assert.equal(gate.requirement.changed, true, 'the saved requirement no longer matches the current body')
  assert.equal(gate.outcome.blocked, true, 'a changed requirement blocks remote-dependent actions')
  assert.equal(gate.outcome.requirementChanged, true)
  assert.equal(offlineStore.getByIssue(REPO_KEY, 73).state, 'user-decision', 'a changed requirement is handed to the user')
  const status = await execFileAsync('git', ['-C', root, 'status', '--porcelain=v1']).then(r => r.stdout.trim())
  assert.equal(status, '')
  await capacityService.tick()
  assert.equal(dispatchAttempts.length, 1, 'the injected override still dispatches')
  dispatchAttempts.length = 0
  intake.bodyExcerpt = issue.body
  issue.body = intake.bodyExcerpt
  offlineStore.update(offlineStore.getByIssue(REPO_KEY, 73).id, next => { next.requirement = { digest: requirementDigest({ title: intake.title, body: intake.bodyExcerpt }), title: intake.title, updatedAt: intake.updatedAt } })
  await capacityService.offline.reconnect(REPO_KEY, 73)
  assert.equal(offlineStore.getByIssue(REPO_KEY, 73).state, 'reconciled-ready', 'the aligned snapshot turns the episode ready')
  issue.body = '## 验收\n- [x] base\n- [x] offline-feature.txt\n- [ ] final.txt\n'
  intake.bodyExcerpt = issue.body
  await capacityService.tick()
  assert.equal(dispatchAttempts.length, 1, 'reconciled-ready episode should no longer gate resume')
  dispatchAttempts.length = 0
  const episode2 = offlineStore.begin({
    spaceId: intake.spaceId, repoKey: REPO_KEY, number: 74, issueKey: REPO_KEY + '#74', url: null,
    authorization: { fingerprint: 'fp' },
    requirement: { digest: 'sha256:deadbeef', title: 'stale requirement', updatedAt: '2026-12-22T01:00:00Z' },
    worktree: { path: root, branch: 'dev', baseCommit, head: await execFileAsync('git', ['-C', root, 'rev-parse', 'HEAD']).then(r => r.stdout.trim()), sessionId: 'session-exec' },
    review: null, receipts: [], reason: 'test-offline', now: new Date().toISOString(),
  })
  assert.equal(episode2.state, 'offline')
  const report2 = await capacityService.offline.reconnect(REPO_KEY, 74)
  assert.equal(report2.requirement.changed, true)
  assert.equal(report2.outcome.blocked, true)
  assert.equal(offlineStore.getByIssue(REPO_KEY, 74).state, 'user-decision')
})
