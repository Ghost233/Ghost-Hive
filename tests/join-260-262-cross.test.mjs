import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { createCapacityService } from '../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { dispatchIssueExecution } from '../plugin/dsh-ghost-hive/lib/execution.js'
import { recoverIssueExecution } from '../plugin/dsh-ghost-hive/lib/recovery.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openWorktreeStore } from '../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openOwnerArrangementStore } from '../plugin/dsh-ghost-hive/lib/owner/arrangement-store.js'
import { createOwnerArrangement } from '../plugin/dsh-ghost-hive/lib/owner/arrangement.js'
import { prepareIssueWorktree } from '../plugin/dsh-ghost-hive/lib/worktree.js'

const execFileAsync = promisify(execFile)
const REPO_KEY = 'github.com/acme-org/join-svc'

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Hive Test',
      GIT_AUTHOR_EMAIL: 'hive@example.invalid',
      GIT_COMMITTER_NAME: 'Hive Test',
      GIT_COMMITTER_EMAIL: 'hive@example.invalid',
    },
  }).trim()
}

function makeFixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hive-join-260-262-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const origin = path.join(root, 'origin.git')
  const checkout = path.join(root, 'checkout')
  const wtRoot = path.join(root, 'worktrees')
  fs.mkdirSync(wtRoot, { recursive: true })
  git(root, ['init', '--bare', origin])
  git(root, ['clone', origin, checkout])
  git(checkout, ['checkout', '-b', 'dev'])
  fs.writeFileSync(path.join(checkout, 'README.md'), 'init\n')
  git(checkout, ['add', 'README.md'])
  git(checkout, ['commit', '-m', 'init'])
  git(checkout, ['push', '-u', 'origin', 'dev'])
  const baseCommit = git(checkout, ['rev-parse', 'HEAD'])
  git(checkout, ['remote', 'set-url', 'origin', 'https://github.com/acme-org/join-svc.git'])
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Hive Test',
    GIT_AUTHOR_EMAIL: 'hive@example.invalid',
    GIT_COMMITTER_NAME: 'Hive Test',
    GIT_COMMITTER_EMAIL: 'hive@example.invalid',
  }
  const localExec = (cmd, args, opts) => {
    if (cmd === 'git' && Array.isArray(args)) {
      const fetchIdx = args.indexOf('fetch')
      if (fetchIdx !== -1 && args[fetchIdx + 2] === 'origin') {
        const rewritten = args.slice()
        rewritten[fetchIdx + 2] = origin
        return execFileAsync(cmd, rewritten, opts)
      }
    }
    return execFileAsync(cmd, args, opts)
  }
  const prepareWorktree = options => prepareIssueWorktree({ ...options, exec: localExec, env: gitEnv })

  const stateDir = path.join(root, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const intakeStore = openIntakeStore(path.join(stateDir, 'intake.json'))
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const worktreeStore = openWorktreeStore(path.join(stateDir, 'worktrees.json'))
  const arrangementStore = openOwnerArrangementStore(path.join(stateDir, 'arrangements.json'))

  const space = {
    id: 'space-join',
    name: 'Join Space',
    multiRepoMode: false,
    worktreeRoot: wtRoot,
    repo: {
      workspaceId: 'ws-main',
      workspaceTitle: 'checkout',
      workspacePath: checkout,
      remote: { name: 'origin', url: 'https://github.com/acme-org/join-svc.git', host: 'github.com', owner: 'acme-org', repo: 'join-svc' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      owner: { id: 'owner-1', role: 'repo-owner', displayName: 'Owner', sessionId: 'owner-session' },
    },
  }

  function makeWorkspace(id, title, dir) {
    const ws = {
      id, title, path: dir, sessionIds: [],
      async attachSession(sessionId) { if (!ws.sessionIds.includes(sessionId)) ws.sessionIds.push(sessionId) },
    }
    return ws
  }
  const workspaces = new Map([
    ['ws-main', makeWorkspace('ws-main', 'checkout', checkout)],
  ])
  const workspaceRegistry = {
    get: id => workspaces.get(id) ?? null,
    list: () => [...workspaces.values()],
    create: async (dir, title) => {
      const id = 'ws-' + (workspaces.size + 1)
      const ws = makeWorkspace(id, title, dir)
      workspaces.set(id, ws)
      return ws
    },
  }

  const sessions = new Map()
  const liveSessions = new Map()
  const workingDirectory = {
    get: session => sessions.get(session.id).cwd,
    async set(agent, cwd) { sessions.get(agent.session.id).cwd = cwd },
  }
  const permissionCalls = []
  let seq = 0
  const calls = { created: [], prompted: [] }
  const sessionController = {
    async create({ workspaceId, cwd } = {}) {
      const sessionId = 'session-' + (++seq)
      const resolvedCwd = cwd ?? workspaces.get(workspaceId)?.path ?? null
      const entry = {
        sessionId,
        cwd: resolvedCwd,
        running: false,
        events: [],
        state: { running: false, queue: [], pendingInput: [] },
      }
      sessions.set(sessionId, entry)
      liveSessions.set(sessionId, { id: sessionId, header: { cwd: resolvedCwd }, permissionPreset: 'default' })
      calls.created.push({ sessionId, cwd: resolvedCwd })
      return { sessionId }
    },
    async list() {
      return {
        items: [...sessions.values()].map(s => ({ sessionId: s.sessionId, cwd: s.cwd, running: s.running })),
      }
    },
    async state({ sessionId }) {
      const s = sessions.get(sessionId)
      if (!s) {
        const err = new Error('session/not-found')
        err.code = 'session/not-found'
        throw err
      }
      return structuredClone(s.state)
    },
    async events({ address }) {
      const s = sessions.get(address.sessionId)
      if (!s) {
        const err = new Error('session/not-found')
        err.code = 'session/not-found'
        throw err
      }
      return { items: structuredClone(s.events), hasMore: false }
    },
    async prompt(request) {
      calls.prompted.push(request)
      const s = sessions.get(request.sessionId)
      if (!s) throw new Error('session/not-found')
      const userSeq = s.events.length + 1
      s.events.push({ type: 'turn/start', seq: userSeq, data: { turn: 1 } })
      s.events.push({
        type: 'user/message',
        seq: userSeq + 1,
        data: { role: 'user', source: { kind: 'user' }, rpcId: request.requestId, content: request.content },
      })
      s.events.push({ type: 'turn/end', seq: userSeq + 2, data: { turn: 1, reason: 'stop' } })
      return { accepted: true }
    },
  }

  const agents = { get: id => (sessions.has(id) ? { id, status: 'idle', session: liveSessions.get(id) } : undefined) }
  const subagents = { list: () => [] }
  const jobs = { list: () => [] }
  const setPermission = (live, preset) => {
    live.permissionPreset = preset
    permissionCalls.push({ sessionId: live.id, preset })
  }

  function addIntake(number, overrides = {}) {
    const ref = {
      key: REPO_KEY + '#' + number,
      repoKey: REPO_KEY,
      host: 'github.com',
      owner: 'acme-org',
      repo: 'join-svc',
      number,
      url: 'https://github.com/acme-org/join-svc/issues/' + number,
    }
    const issue = {
      ...ref,
      title: 'Issue ' + number,
      body: overrides.body ?? ('body ' + number),
      bodyExcerpt: overrides.bodyExcerpt ?? overrides.body ?? ('body ' + number),
      bodyTruncated: false,
      state: 'OPEN',
      stateReason: null,
      labels: ['ready-for-agent'],
      author: 'fixture',
      createdAt: '2026-12-20T00:00:00Z',
      updatedAt: '2026-12-25T00:00:00Z',
    }
    intakeStore.takeOver({
      space,
      ref,
      issue,
      sessionId: 'manager-session',
      startRequested: true,
      startSource: { kind: 'user', sessionId: 'manager-session', message: 'start ' + number },
      queue: { ready: true, manualPriority: 0, readyAt: '2026-12-25T00:00:00Z' },
      worktreeMode: overrides.worktreeMode ?? null,
      workKind: overrides.workKind ?? null,
      verificationTarget: overrides.verificationTarget ?? null,
    })
    return intakeStore.getTakeover({ repoKey: REPO_KEY, number })
  }

  const slotOf = n => ({ status: 'granted', slotId: 'slot-' + n, spaceId: space.id, issueKey: REPO_KEY + '#' + n })

  return {
    root, origin, checkout, wtRoot, baseCommit, gitEnv, prepareWorktree, stateDir, space,
    intakeStore, executionStore, worktreeStore, arrangementStore,
    workspaceRegistry, sessions, liveSessions, workingDirectory, permissionCalls, calls,
    sessionController, agents, subagents, jobs, setPermission,
    addIntake, slotOf,
  }
}

test('capacity-service does not override prior no-worktree mode with noWorktree:false on resume dispatch', async t => {
  const f = makeFixture(t)
  // Intake omits worktreeMode to simulate legacy/cleared intake metadata while
  // the existing execution record is already locked to no-worktree.
  const intake = f.addIntake(101)
  const first = await dispatchIssueExecution({
    space: f.space, intake, slot: f.slotOf(101),
    intakeStore: f.intakeStore, worktreeStore: f.worktreeStore, executionStore: f.executionStore,
    sessionController: f.sessionController, workingDirectory: f.workingDirectory, workspaceRegistry: f.workspaceRegistry,
    agents: f.agents, subagents: f.subagents, jobs: f.jobs,
    liveSessions: f.liveSessions, setPermission: f.setPermission,
    worktreeMode: 'no-worktree', workKind: 'investigation',
    deliveryId: 'd-101-1',
  })
  assert.equal(first.worktreeMode, 'no-worktree')
  assert.equal(first.worktreePath, null)
  assert.equal(f.liveSessions.get(first.sessionId).permissionPreset, 'read-only')
  f.executionStore.update(first.id, next => {
    next.deliveries[0].status = 'observed'
    next.deliveries[0].userSeq = 2
    next.deliveries[0].turn = 1
    next.deliveries[0].endSeq = 3
    next.deliveries[0].endKind = 'completed'
    next.resume = { fingerprint: 'fp-101-1', deliveryId: 'd-101-1', attempts: 1, checkedCount: 0, at: '2026-12-25T00:00:00Z' }
  })
  f.executionStore.releaseSeat(first.id, { reason: 'round-ended', evidence: {} })

  const services = {
    workspaceRegistry: f.workspaceRegistry,
    sessionController: f.sessionController, workingDirectory: f.workingDirectory,
    agents: f.agents,
    subagents: f.subagents,
    jobs: f.jobs,
    sessions: f.liveSessions,
  }
  const { capacityBackfill } = createCapacityService(
    { get: name => services[name] },
    {
      store: { getSpace: () => f.space },
      intakeStore: f.intakeStore,
      executionStore: f.executionStore,
      worktreeStore: f.worktreeStore,
      arrangementStore: f.arrangementStore,
      liveSessions: f.liveSessions,
      setPermission: f.setPermission,
      nativeServices: () => services,
    },
    {
      capacity: 2,
      capacityResolveSpace: () => f.space,
      capacityReadIssue: async () => ({ state: 'OPEN', bodyExcerpt: intake.bodyExcerpt, bodyTruncated: false }),
      capacityResumeEvidence: async () => ({
        issueState: 'OPEN',
        body: '## 验收标准\n- [x] gather logs\n- [ ] verify fix',
        eventsReadable: true,
        events: [],
        nativeRunning: false,
        queueLength: 0,
      }),
      capacityResumeOverride: (entry, record, execution) => ({
        action: 'resume',
        deliveryId: 'd-101-2',
        instruction: 'continue read-only',
        reason: 'test-resume',
        sessionId: execution.sessionId,
      }),
    },
  )

  const ticked = await capacityBackfill.tick()
  assert.equal(ticked.results.length, 1, JSON.stringify({ skipped: ticked.skipped, granted: ticked.granted, results: ticked.results }))
  assert.equal(ticked.results[0].ok, true, ticked.results[0].error)

  const after = f.executionStore.getByIssue(REPO_KEY, 101)
  assert.equal(after.worktreeMode, 'no-worktree')
  assert.equal(after.worktreePath, null)
  assert.equal(after.sessionId, first.sessionId)
  assert.equal(f.worktreeStore.list().length, 0)
  assert.equal(f.liveSessions.get(after.sessionId).permissionPreset, 'read-only')
})

test('capacity-service admission holds SHARED_WORKTREE_NOWORKTREE_CONFLICT for worktreeMode:no-worktree and prior no-worktree execution', async t => {
  const f = makeFixture(t)
  const mkRef = n => ({ key: REPO_KEY + '#' + n, repoKey: REPO_KEY, host: 'github.com', owner: 'acme-org', repo: 'join-svc', number: n, url: 'https://github.com/acme-org/join-svc/issues/' + n })
  const mkIssue = n => ({ ...mkRef(n), title: 'Issue ' + n, body: 'body ' + n, bodyExcerpt: 'body ' + n, bodyTruncated: false, state: 'OPEN', stateReason: null, labels: ['ready-for-agent'], author: 'fixture', createdAt: '2026-12-20T00:00:00Z', updatedAt: '2026-12-25T00:00:00Z' })
  const mkItem = (n, summary = false) => ({
    ...mkRef(n), title: 'Issue ' + n, state: 'OPEN',
    relation: summary ? 'summary' : 'native', role: summary ? 'summary' : 'child',
    summary, included: true, cancelled: false, parentKey: REPO_KEY + '#200',
    dependencies: [], dependenciesMissing: [], dependencyDetails: [], dependencyBlockers: [],
    readiness: { readyToStart: true, blockers: [] },
    executableScope: summary ? 'summary' : 'ready',
    queue: { manualPriority: 0, ready: !summary, readyAt: '2026-12-25T00:00:00Z' },
  })
  f.intakeStore.takeOverPlan({
    space: f.space, rootRef: mkRef(200), rootIssue: mkIssue(200),
    plan: { version: 1, items: [mkItem(200, true), { ...mkItem(201), worktreeMode: 'no-worktree' }, mkItem(202)], root: mkRef(200), complete: true },
    included: [
      { item: mkItem(201), ref: mkRef(201), issue: mkIssue(201) },
      { item: mkItem(202), ref: mkRef(202), issue: mkIssue(202) },
    ],
    sessionId: 'manager-session', startRequested: true,
    startSource: { kind: 'user', sessionId: 'manager-session', message: 'start plan 200' },
  })
  const intake201 = f.intakeStore.getTakeover({ repoKey: REPO_KEY, number: 201 })
  const intake202 = f.intakeStore.getTakeover({ repoKey: REPO_KEY, number: 202 })
  f.intakeStore.takeOver({
    space: f.space, ref: mkRef(201), issue: mkIssue(201),
    sessionId: 'manager-session', startRequested: true,
    startSource: { kind: 'user', sessionId: 'manager-session', message: 'start 201' },
    queue: { ready: true, manualPriority: 0, readyAt: '2026-12-25T00:00:00Z' },
    worktreeMode: 'no-worktree',
  })
  const prior202 = await dispatchIssueExecution({
    space: f.space, intake: intake202, slot: f.slotOf(202),
    intakeStore: f.intakeStore, worktreeStore: f.worktreeStore, executionStore: f.executionStore,
    sessionController: f.sessionController, workingDirectory: f.workingDirectory, workspaceRegistry: f.workspaceRegistry,
    agents: f.agents, subagents: f.subagents, jobs: f.jobs,
    liveSessions: f.liveSessions, setPermission: f.setPermission,
    worktreeMode: 'no-worktree', workKind: 'verification',
    deliveryId: 'd-202-1',
  })
  f.executionStore.releaseSeat(prior202.id, { reason: 'round-ended', evidence: {} })

  // Persist an arrangement combining sharedDelivery with tickets that are
  // no-worktree via intake.worktreeMode (201) or priorRecord.worktreeMode (202).
  const arrangement = createOwnerArrangement({
    spaceId: f.space.id,
    repoKey: REPO_KEY,
    rootKey: REPO_KEY + '#200',
    tickets: [
      { key: REPO_KEY + '#201', sharedDelivery: { key: 'del-200', mode: 'serial' } },
      { key: REPO_KEY + '#202', sharedDelivery: { key: 'del-200', mode: 'serial', fromIssue: 201 } },
    ],
  })
  f.arrangementStore.put(arrangement)

  const services = {
    workspaceRegistry: f.workspaceRegistry,
    sessionController: f.sessionController, workingDirectory: f.workingDirectory,
    agents: f.agents,
    subagents: f.subagents,
    jobs: f.jobs,
    sessions: f.liveSessions,
  }
  const { capacityBackfill } = createCapacityService(
    { get: name => services[name] },
    {
      store: { getSpace: () => f.space },
      intakeStore: f.intakeStore,
      executionStore: f.executionStore,
      worktreeStore: f.worktreeStore,
      arrangementStore: f.arrangementStore,
      liveSessions: f.liveSessions,
      setPermission: f.setPermission,
      nativeServices: () => services,
    },
    {
      capacity: 4,
      capacityResolveSpace: () => f.space,
      capacityReadIssue: async (space, rec) => ({ state: 'OPEN', bodyExcerpt: rec.bodyExcerpt, bodyTruncated: false }),
      capacityResumeOverride: (entry, record, execution) => ({
        action: 'resume',
        deliveryId: 'd-202-2',
        instruction: 'should be held',
        reason: 'test-conflict',
        sessionId: execution.sessionId,
      }),
    },
  )

  const ticked = await capacityBackfill.tick()
  assert.equal(ticked.granted.length, 0)
  const skippedByKey = new Map(ticked.skipped.map(item => [item.issueKey ?? item.key, item]))
  assert.equal(skippedByKey.get(REPO_KEY + '#201')?.reason, 'shared-worktree-noworktree-conflict', JSON.stringify(ticked.skipped))
  assert.equal(skippedByKey.get(REPO_KEY + '#202')?.reason, 'shared-worktree-noworktree-conflict', JSON.stringify(ticked.skipped))
  assert.equal(f.worktreeStore.list().length, 0)
})

test('dispatchIssueExecution enforces no-worktree mutex with sharedDelivery and isolates escalation to a shared worktree with serial lock', async t => {
  const f = makeFixture(t)
  const intake301 = f.addIntake(301)
  const intake302 = f.addIntake(302)

  // worktreeMode:'no-worktree' (without noWorktree:true) conflicts with sharedDelivery.
  await assert.rejects(
    () => dispatchIssueExecution({
      space: f.space, intake: intake301, slot: f.slotOf(301),
      intakeStore: f.intakeStore, worktreeStore: f.worktreeStore, executionStore: f.executionStore,
      sessionController: f.sessionController, workingDirectory: f.workingDirectory, workspaceRegistry: f.workspaceRegistry,
      agents: f.agents, subagents: f.subagents, jobs: f.jobs,
      liveSessions: f.liveSessions, setPermission: f.setPermission,
      worktreeMode: 'no-worktree',
      sharedDelivery: { key: 'del-300', mode: 'serial' },
      deliveryId: 'd-301-conflict',
    }),
    err => err.code === 'SHARED_WORKTREE_NOWORKTREE_CONFLICT',
  )

  // Initial read-only no-worktree dispatch for 301.
  const nw301 = await dispatchIssueExecution({
    space: f.space, intake: intake301, slot: f.slotOf(301),
    intakeStore: f.intakeStore, worktreeStore: f.worktreeStore, executionStore: f.executionStore,
    sessionController: f.sessionController, workingDirectory: f.workingDirectory, workspaceRegistry: f.workspaceRegistry,
    agents: f.agents, subagents: f.subagents, jobs: f.jobs,
    liveSessions: f.liveSessions, setPermission: f.setPermission,
    worktreeMode: 'no-worktree', workKind: 'investigation',
    deliveryId: 'd-301-1',
  })
  f.executionStore.releaseSeat(nw301.id, { reason: 'round-ended', evidence: {} })

  // Implicit continuation with sharedDelivery conflicts because priorRecord is no-worktree.
  await assert.rejects(
    () => dispatchIssueExecution({
      space: f.space, intake: intake301, slot: f.slotOf(301),
      intakeStore: f.intakeStore, worktreeStore: f.worktreeStore, executionStore: f.executionStore,
      sessionController: f.sessionController, workingDirectory: f.workingDirectory, workspaceRegistry: f.workspaceRegistry,
      agents: f.agents, subagents: f.subagents, jobs: f.jobs,
      liveSessions: f.liveSessions, setPermission: f.setPermission,
      sharedDelivery: { key: 'del-300', mode: 'serial' },
      deliveryId: 'd-301-2-conflict',
    }),
    err => err.code === 'SHARED_WORKTREE_NOWORKTREE_CONFLICT',
  )

  // Escalating to main checkout is rejected with WORKTREE_ISOLATION_REQUIRED.
  await assert.rejects(
    () => dispatchIssueExecution({
      space: f.space, intake: intake301, slot: f.slotOf(301),
      intakeStore: f.intakeStore, worktreeStore: f.worktreeStore, executionStore: f.executionStore,
      sessionController: f.sessionController, workingDirectory: f.workingDirectory, workspaceRegistry: f.workspaceRegistry,
      agents: f.agents, subagents: f.subagents, jobs: f.jobs,
      liveSessions: f.liveSessions, setPermission: f.setPermission,
      worktreeMode: 'worktree',
      sharedDelivery: { key: 'del-300', mode: 'serial' },
      deliveryId: 'd-301-main-reject',
      prepareWorktree: async () => ({
        prepared: true, created: false, shared: true, initializationRan: false,
        record: { id: 'wt-bad', path: f.checkout, branch: 'dev', baseCommit: f.baseCommit, sharedDelivery: { key: 'del-300', mode: 'serial', primaryIssueKey: intake301.key } },
      }),
    }),
    err => err.code === 'WORKTREE_ISOLATION_REQUIRED',
  )

  // Escalating to a real isolated shared worktree opens a NEW session and acquires writer lock.
  const esc301 = await dispatchIssueExecution({
    space: f.space, intake: intake301, slot: f.slotOf(301),
    intakeStore: f.intakeStore, worktreeStore: f.worktreeStore, executionStore: f.executionStore,
    sessionController: f.sessionController, workingDirectory: f.workingDirectory, workspaceRegistry: f.workspaceRegistry,
    agents: f.agents, subagents: f.subagents, jobs: f.jobs,
      liveSessions: f.liveSessions, setPermission: f.setPermission,
    worktreeMode: 'worktree',
    sharedDelivery: { key: 'del-300', mode: 'serial' },
    deliveryId: 'd-301-esc',
    prepareWorktree: f.prepareWorktree,
    env: f.gitEnv,
  })
  assert.equal(esc301.worktreeMode, 'worktree')
  assert.equal(esc301.workKind, 'code')
  assert.ok(esc301.escalatedFromNoWorktreeAt)
  assert.equal(esc301.sharedDelivery?.key, 'del-300')
  assert.equal(esc301.issueBaseCommit, esc301.baseCommit)
  assert.notEqual(esc301.sessionId, nw301.sessionId)
  assert.notEqual(esc301.worktreePath, f.checkout)

  // Second ticket cannot concurrently acquire the same shared worktree while 301 holds writer lock.
  await assert.rejects(
    () => dispatchIssueExecution({
      space: f.space, intake: intake302, slot: f.slotOf(302),
      intakeStore: f.intakeStore, worktreeStore: f.worktreeStore, executionStore: f.executionStore,
      sessionController: f.sessionController, workingDirectory: f.workingDirectory, workspaceRegistry: f.workspaceRegistry,
      agents: f.agents, subagents: f.subagents, jobs: f.jobs,
      liveSessions: f.liveSessions, setPermission: f.setPermission,
      sharedDelivery: { key: 'del-300', mode: 'serial', fromIssue: 301 },
      deliveryId: 'd-302-1',
      prepareWorktree: f.prepareWorktree,
      env: f.gitEnv,
    }),
    err => err.code === 'SHARED_WORKTREE_WRITER_CONFLICT',
  )
})

test('recoverIssueExecution preserves no-worktree redispatch without writer lock and refuses shared reopen conflict before releasing seat', async t => {
  const f = makeFixture(t)
  // Part A: no-worktree redispatch skips shared writer check even if worktreeStore has an unrelated entry.
  const intake401 = f.addIntake(401, { worktreeMode: 'no-worktree' })
  const originalPrompt = f.sessionController.prompt
  let rejectOnce = true
  f.sessionController.prompt = async request => {
    if (rejectOnce) {
      rejectOnce = false
      return { accepted: false }
    }
    return originalPrompt(request)
  }
  const nw401 = await dispatchIssueExecution({
    space: f.space, intake: intake401, slot: f.slotOf(401),
    intakeStore: f.intakeStore, worktreeStore: f.worktreeStore, executionStore: f.executionStore,
    sessionController: f.sessionController, workingDirectory: f.workingDirectory, workspaceRegistry: f.workspaceRegistry,
    agents: f.agents, subagents: f.subagents, jobs: f.jobs,
    liveSessions: f.liveSessions, setPermission: f.setPermission,
    worktreeMode: 'no-worktree', workKind: 'investigation',
    deliveryId: 'd-401-1',
  })
  assert.equal(nw401.deliveries[0].status, 'rejected')
  // Inject a stale locked worktree entry for issue 401 held by another issue.
  const staleWt = f.worktreeStore.register({
    spaceId: f.space.id, spaceName: f.space.name,
    repoKey: REPO_KEY, repoIdentity: path.join(f.checkout, '.git'), host: 'github.com', owner: 'acme-org', repo: 'join-svc', number: 401,
    path: path.join(f.wtRoot, 'stale-401'), branch: 'hive/stale-401',
    baseRef: 'refs/heads/dev', baseCommit: f.baseCommit,
    sharedDelivery: { key: 'stale', primaryIssueKey: REPO_KEY + '#401', baseCommit: f.baseCommit, mode: 'serial' },
  }).record
  f.worktreeStore.acquireWriter(staleWt.id, { issueKey: REPO_KEY + '#999', slotId: 'slot-999', baseCommit: f.baseCommit })

  const redisp = await recoverIssueExecution({
    repoKey: REPO_KEY, number: 401, action: 'redispatch',
    executionStore: f.executionStore, intakeStore: f.intakeStore, worktreeStore: f.worktreeStore,
    sessionController: f.sessionController, workingDirectory: f.workingDirectory, workspaceRegistry: f.workspaceRegistry,
    agents: f.agents, subagents: f.subagents, jobs: f.jobs,
    liveSessions: f.liveSessions, setPermission: f.setPermission,
    resolveSpace: () => f.space,
  })
  assert.equal(redisp.redispatch.sessionId, nw401.sessionId)
  assert.equal(
    f.executionStore.getByIssue(REPO_KEY, 401).deliveries.at(-1).eventId,
    `formal-resume:${REPO_KEY}#401:${redisp.redispatch.deliveryId}`,
  )
  assert.equal(f.liveSessions.get(nw401.sessionId).permissionPreset, 'read-only')

  // Part B: shared worktree reopen refuses with SHARED_WORKTREE_WRITER_CONFLICT before releasing seat.
  const intake402 = f.addIntake(402)
  const shared402 = await dispatchIssueExecution({
    space: f.space, intake: intake402, slot: f.slotOf(402),
    intakeStore: f.intakeStore, worktreeStore: f.worktreeStore, executionStore: f.executionStore,
    sessionController: f.sessionController, workingDirectory: f.workingDirectory, workspaceRegistry: f.workspaceRegistry,
    agents: f.agents, subagents: f.subagents, jobs: f.jobs,
    sharedDelivery: { key: 'del-400', mode: 'serial' },
    deliveryId: 'd-402-1',
    prepareWorktree: f.prepareWorktree,
    env: f.gitEnv,
  })
  // Simulate session loss while another ticket (#403) holds the shared writer lock.
  f.sessions.delete(shared402.sessionId)
  f.worktreeStore.releaseWriter(shared402.worktreeId, { issueKey: REPO_KEY + '#402' })
  f.worktreeStore.acquireWriter(shared402.worktreeId, { issueKey: REPO_KEY + '#403', slotId: 'slot-403', baseCommit: f.baseCommit })

  await assert.rejects(
    () => recoverIssueExecution({
      repoKey: REPO_KEY, number: 402, action: 'reopen',
      executionStore: f.executionStore, intakeStore: f.intakeStore, worktreeStore: f.worktreeStore,
      sessionController: f.sessionController, workingDirectory: f.workingDirectory, workspaceRegistry: f.workspaceRegistry,
      agents: f.agents, subagents: f.subagents, jobs: f.jobs,
      resolveSpace: () => f.space,
    }),
    err => err.code === 'SHARED_WORKTREE_WRITER_CONFLICT',
  )
  assert.equal(f.executionStore.getById(shared402.id).seats.at(-1).status, 'held')
})

function makeManagedHost(f, { space = f.space, lifecycleGate = null, readIssue = null } = {}) {
  const services = {
    workspaceRegistry: f.workspaceRegistry,
    sessionController: f.sessionController, workingDirectory: f.workingDirectory,
    agents: f.agents,
    subagents: f.subagents,
    jobs: f.jobs,
    sessions: f.liveSessions,
  }
  return createCapacityService(
    { get: name => services[name] },
    {
      store: { getSpace: () => space },
      intakeStore: f.intakeStore,
      executionStore: f.executionStore,
      worktreeStore: f.worktreeStore,
      arrangementStore: f.arrangementStore,
      liveSessions: f.liveSessions,
      setPermission: f.setPermission,
      nativeServices: () => services,
    },
    {
      capacity: 2,
      lifecycleGate,
      capacityResolveSpace: () => space,
      capacityReadIssue: readIssue ?? (async ({ ref }) => {
        const cur = f.intakeStore.getTakeover(ref)
        return { state: 'OPEN', bodyExcerpt: cur.bodyExcerpt, bodyTruncated: false }
      }),
    },
  ).capacityService
}

function markObservedOpenRound(executionStore, record, deliveryId) {
  executionStore.update(record.id, next => {
    const d = next.deliveries.find(item => item.id === deliveryId) ?? next.deliveries.at(-1)
    d.status = 'observed'
    d.userSeq = 2
    d.turn = 1
    d.endSeq = null
    d.endKind = null
    next.seats.at(-1).status = 'held'
    next.seats.at(-1).deliveryId = d.id
  })
}

test('resumeManaged automatically reopens a lost no-worktree session read-only without git worktree HEAD', async t => {
  const f = makeFixture(t)
  const body = '## 验收标准\n- [ ] 完成现场核查'
  const target = { kind: 'commit', commit: f.baseCommit, version: '1.0.0' }
  const intake = f.addIntake(501, {
    body,
    worktreeMode: 'no-worktree',
    workKind: 'verification',
    verificationTarget: target,
  })
  const first = await dispatchIssueExecution({
    space: f.space, intake, slot: f.slotOf(501),
    intakeStore: f.intakeStore, worktreeStore: f.worktreeStore, executionStore: f.executionStore,
    sessionController: f.sessionController, workingDirectory: f.workingDirectory, workspaceRegistry: f.workspaceRegistry,
    agents: f.agents, subagents: f.subagents, jobs: f.jobs,
    liveSessions: f.liveSessions, setPermission: f.setPermission,
    worktreeMode: 'no-worktree', workKind: 'verification', verificationTarget: target,
    deliveryId: 'd-501-1',
  })
  markObservedOpenRound(f.executionStore, first, 'd-501-1')
  // Lose original session while another unrelated session (e.g. manager) still lives in the bound repo workspace.
  f.sessions.delete(first.sessionId)
  f.liveSessions.delete(first.sessionId)
  f.sessions.set('manager-session', {
    sessionId: 'manager-session', cwd: f.checkout, running: false, events: [],
    state: { running: false, queue: [], pendingInput: [] },
  })
  const host = makeManagedHost(f)
  await host.resumeManaged()

  const after = f.executionStore.getByIssue(REPO_KEY, 501)
  assert.notEqual(after.sessionId, first.sessionId)
  assert.equal(after.originalSessionId, first.sessionId)
  assert.equal(after.worktreeMode, 'no-worktree')
  assert.equal(after.worktreePath, null)
  assert.equal(after.permissionPreset, 'read-only')
  assert.equal(f.liveSessions.get(after.sessionId).permissionPreset, 'read-only')
  assert.equal(f.worktreeStore.list().length, 0)
  assert.equal(after.sessions.length, 2)
  assert.equal(after.sessions.at(-1).reason, 'unrecoverable')
  assert.equal(after.sessions.at(-1).replaces, first.sessionId)
  assert.match(f.calls.prompted.at(-1).content[0].text, /原无工作树只读会话已丢失/)
  assert.match(f.calls.prompted.at(-1).content[0].text, /完成现场核查/)
  assert.equal(after.verificationTarget?.commit, f.baseCommit)
  // Repeating resumeManaged on an already-reopened session does not create a third session.
  await host.resumeManaged()
  assert.equal(f.executionStore.getByIssue(REPO_KEY, 501).sessions.length, 2)
})

test('resumeManaged refuses no-worktree auto-reopen on pause, space/workspace drift, target mismatch/drift, auth revocation, or corrupt worktreePath', async t => {
  const f = makeFixture(t)
  const body = '## 验收标准\n- [ ] 只读验证'
  const target = { kind: 'commit', commit: f.baseCommit, version: '1.0.0' }
  const intake = f.addIntake(502, {
    body,
    worktreeMode: 'no-worktree',
    workKind: 'verification',
    verificationTarget: target,
  })
  const first = await dispatchIssueExecution({
    space: f.space, intake, slot: f.slotOf(502),
    intakeStore: f.intakeStore, worktreeStore: f.worktreeStore, executionStore: f.executionStore,
    sessionController: f.sessionController, workingDirectory: f.workingDirectory, workspaceRegistry: f.workspaceRegistry,
    agents: f.agents, subagents: f.subagents, jobs: f.jobs,
    liveSessions: f.liveSessions, setPermission: f.setPermission,
    worktreeMode: 'no-worktree', workKind: 'verification', verificationTarget: target,
    deliveryId: 'd-502-1',
  })
  markObservedOpenRound(f.executionStore, first, 'd-502-1')
  f.sessions.delete(first.sessionId)
  f.liveSessions.delete(first.sessionId)

  // Prepare an unrelated git repo with its own valid HEAD to prove it can never substitute.
  const unrelatedRepo = path.join(f.root, 'unrelated-repo')
  fs.mkdirSync(unrelatedRepo, { recursive: true })
  git(unrelatedRepo, ['init'])
  fs.writeFileSync(path.join(unrelatedRepo, 'a.txt'), 'unrelated\n')
  git(unrelatedRepo, ['add', 'a.txt'])
  git(unrelatedRepo, ['commit', '-m', 'unrelated'])

  const assertNotReopened = label => {
    const cur = f.executionStore.getById(first.id)
    assert.equal(cur.sessionId, first.sessionId, label + ': sessionId changed')
    assert.equal(cur.seats.at(-1).status, 'held', label + ': seat released')
    assert.equal(f.calls.created.length, 1, label + ': created new session')
    assert.equal(f.calls.prompted.length, 1, label + ': sent new prompt')
  }

  // 1) Paused lifecycle gate.
  await makeManagedHost(f, { lifecycleGate: { canAct: () => false } }).resumeManaged()
  assertNotReopened('paused')

  // 2) Space drift.
  await makeManagedHost(f, { space: { ...f.space, id: 'space-other' } }).resumeManaged()
  assertNotReopened('space-drift')

  // 3) Bound workspace path repointed to unrelated git repo with valid HEAD.
  const wsMain = f.workspaceRegistry.get('ws-main')
  const originalWsPath = wsMain.path
  wsMain.path = unrelatedRepo
  await makeManagedHost(f).resumeManaged()
  assertNotReopened('workspace-drift-unrelated-repo')
  wsMain.path = originalWsPath

  // 4) Target mismatch recorded on execution.
  f.executionStore.update(first.id, next => { next.verificationTarget = { ...target, version: '9.9.9' } })
  await makeManagedHost(f).resumeManaged()
  assertNotReopened('target-mismatch')
  f.executionStore.update(first.id, next => { next.verificationTarget = target })

  // 5) Target drifts during issue recheck.
  await makeManagedHost(f, {
    readIssue: async ({ ref }) => {
      const cur = f.intakeStore.getTakeover(ref)
      f.executionStore.update(first.id, next => { next.verificationTarget = { ...target, label: 'drifted' } })
      return { state: 'OPEN', bodyExcerpt: cur.bodyExcerpt, bodyTruncated: false }
    },
  }).resumeManaged()
  assertNotReopened('target-drift-during-recheck')
  f.executionStore.update(first.id, next => { next.verificationTarget = target })

  // 6) Corrupt no-worktree record carrying an unrelated worktreePath must not fall back to HEAD check.
  f.executionStore.update(first.id, next => { next.worktreePath = unrelatedRepo })
  await makeManagedHost(f).resumeManaged()
  assertNotReopened('corrupt-worktreePath')
  f.executionStore.update(first.id, next => { next.worktreePath = null })

  // 7) Revoked delivery authorization.
  const intakeFile = path.join(f.stateDir, 'intake.json')
  const rawIntake = JSON.parse(fs.readFileSync(intakeFile, 'utf8'))
  const entry502 = rawIntake.intakes.find(item => item.number === 502)
  entry502.startIntent.revoked = true
  fs.writeFileSync(intakeFile, JSON.stringify(rawIntake, null, 2))
  // Reopen store view through a fresh intakeStore passed to a new managed host.
  const reloadedIntake = openIntakeStore(intakeFile)
  const services = {
    workspaceRegistry: f.workspaceRegistry, sessionController: f.sessionController, workingDirectory: f.workingDirectory,
    agents: f.agents, subagents: f.subagents, jobs: f.jobs, sessions: f.liveSessions,
  }
  await createCapacityService(
    { get: name => services[name] },
    {
      store: { getSpace: () => f.space }, intakeStore: reloadedIntake,
      executionStore: f.executionStore, worktreeStore: f.worktreeStore,
      liveSessions: f.liveSessions, setPermission: f.setPermission, nativeServices: () => services,
    },
    {
      capacity: 2, capacityResolveSpace: () => f.space,
      capacityReadIssue: async ({ ref }) => {
        const cur = reloadedIntake.getTakeover(ref)
        return { state: 'OPEN', bodyExcerpt: cur.bodyExcerpt, bodyTruncated: false }
      },
    },
  ).capacityService.resumeManaged()
  assertNotReopened('auth-revoked')
})

test('resumeManaged preserves HEAD verification for normal worktree code-change execution', async t => {
  const f = makeFixture(t)
  const intake = f.addIntake(503, { body: '## 验收标准\n- [ ] 核心实现' })
  const first = await dispatchIssueExecution({
    space: f.space, intake, slot: f.slotOf(503),
    intakeStore: f.intakeStore, worktreeStore: f.worktreeStore, executionStore: f.executionStore,
    sessionController: f.sessionController, workingDirectory: f.workingDirectory, workspaceRegistry: f.workspaceRegistry,
    agents: f.agents, subagents: f.subagents, jobs: f.jobs,
    deliveryId: 'd-503-1',
    prepareWorktree: f.prepareWorktree,
    env: f.gitEnv,
  })
  markObservedOpenRound(f.executionStore, first, 'd-503-1')
  f.sessions.delete(first.sessionId)

  // Moving HEAD during issue recheck must block automatic reopen.
  await makeManagedHost(f, {
    readIssue: async ({ ref }) => {
      const cur = f.intakeStore.getTakeover(ref)
      git(first.worktreePath, ['commit', '--allow-empty', '-m', 'concurrent progress'])
      return { state: 'OPEN', bodyExcerpt: cur.bodyExcerpt, bodyTruncated: false }
    },
  }).resumeManaged()
  assert.equal(f.executionStore.getById(first.id).sessionId, first.sessionId)
  assert.equal(f.executionStore.getById(first.id).seats.at(-1).status, 'held')
  assert.equal(f.calls.created.length, 1)

  // Stable HEAD allows normal managed reopen preserving the same worktree path.
  await makeManagedHost(f).resumeManaged()
  const after = f.executionStore.getById(first.id)
  assert.notEqual(after.sessionId, first.sessionId)
  assert.equal(after.worktreePath, first.worktreePath)
  assert.equal(after.sessions.length, 2)
  assert.equal(after.sessions.at(-1).reason, 'unrecoverable')
})