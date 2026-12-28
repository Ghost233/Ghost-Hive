import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { missingEvidence, recoverResults } from '../plugin/dsh-ghost-hive/lib/task-return/recover.js'
import { createCapacityService } from '../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openWorktreeStore } from '../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openIterationStore } from '../plugin/dsh-ghost-hive/lib/iteration-store.js'
import { openCapacitySettings } from '../plugin/dsh-ghost-hive/lib/capacity-settings.js'

const REPO = 'github.com/acme-org/service-alpha'
const DEPENDENCY = { key: REPO + '#9', repoKey: REPO, number: 9, title: '上游产物', status: 'waiting', blockers: ['产物未发布'] }
const BODY = ['## 目标', '实现一项能力。', '## 验收标准', '- [x] 第一项已完成', '- [ ] 第二项待做'].join('\n')

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-safe-wait-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function makeIntake(number, title, at) {
  const key = REPO + '#' + number
  return {
    id: 'intake-' + number, spaceId: 'space-a', spaceName: '工作', repoKey: REPO,
    host: 'github.com', owner: 'acme-org', repo: 'service-alpha', repoName: 'service-alpha', number, title,
    url: 'https://' + REPO + '/issues/' + number, bodyExcerpt: BODY, bodyTruncated: false, issueState: 'OPEN', createdAt: at,
    startIntent: { requested: true, at },
    takeover: { state: 'taken-over', takenOverAt: at, sessionId: 'session-main', model: null },
    queue: { ready: true, readyAt: at },
    plan: { items: [{ key, title, included: true, executableScope: 'ready', replanBlocked: null, dependencies: [], dependencyDetails: [], iterationKey: 'iter-1', requirementRevision: 1, queue: { ready: true, readyAt: at, resume: false } }] },
    scope: { state: 'active' }, hold: { active: false },
  }
}

// Persistent stores live as root-level JSON files in the isolated fixture dir.
// Capture content + nanosecond mtime so any rewrite (even identical content) is visible.
function persistentSnapshot(dir) {
  return fs.readdirSync(dir).filter(name => name.endsWith('.json')).sort().map(name => {
    const file = path.join(dir, name)
    const stat = fs.statSync(file, { bigint: true })
    return { name, content: fs.readFileSync(file, 'utf8'), mtimeNs: String(stat.mtimeNs), size: String(stat.size) }
  })
}

async function waitFor(predicate, message) {
  const deadline = Date.now() + 4000
  for (;;) {
    if (await predicate()) return
    if (Date.now() > deadline) assert.fail('timed out: ' + message)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

// Isolated real-git fixture with a loopback native session controller. Native facts
// are modeled explicitly: durable turn/user events, running state, pendingInput,
// active background jobs, subagent join and agent idle status. Pending input stays
// notification-only and is never used as automatic resume permission.
function makeHarness(t, { realPlan = false, batchOnly = false, settings = false, lifecycleGate = null } = {}) {
  const dir = tempRoot(t)
  const checkout = path.join(dir, 'checkout')
  fs.mkdirSync(checkout)
  git(checkout, ['init', '-b', 'dev'])
  git(checkout, ['config', 'user.email', 'safe-wait@test.invalid'])
  git(checkout, ['config', 'user.name', 'Safe Wait Test'])
  fs.writeFileSync(path.join(checkout, '.gitignore'), '.worktree/\n')
  fs.writeFileSync(path.join(checkout, 'README.md'), 'fixture\n')
  git(checkout, ['add', '-A'])
  git(checkout, ['commit', '-m', 'base'])
  const baseCommit = git(checkout, ['rev-parse', 'HEAD'])
  const store = openExecutionStore(path.join(dir, 'executions.json'))
  const worktreeStore = openWorktreeStore(path.join(dir, 'worktrees.json'))
  const iterationStore = openIterationStore(path.join(dir, 'iterations.json'))
  const intakes = [
    makeIntake(7, 'A 等待上游产物', '2026-12-21T00:00:00.000Z'),
    makeIntake(8, 'B 等待补位', '2026-12-21T00:01:00.000Z'),
  ]
  let realIntakeStore = null
  if (realPlan) {
    realIntakeStore = openIntakeStore(path.join(dir, 'intakes.json'))
    const target = number => ({ host: 'github.com', owner: 'acme-org', repo: 'service-alpha', number, repoKey: REPO, key: REPO + '#' + number, url: 'https://' + REPO + '/issues/' + number })
    const issueOf = (ref, title) => ({ url: ref.url, title, state: 'OPEN', labels: [], bodyExcerpt: BODY, bodyTruncated: false, updatedAt: '2026-12-21T00:00:00.000Z' })
    const queue = (ready, readyAt) => ({ ready, readyAt: ready ? readyAt : null, manualPriority: 0, unlockCount: 0, resume: false })
    const rootRef = target(6)
    const aRef = target(7)
    const bRef = target(8)
    const depKey = REPO + '#9'
    const baseItem = (ref, role, overrides) => ({
      key: ref.key, repoKey: REPO, owner: 'acme-org', repo: 'service-alpha', number: ref.number, ...role,
      title: '工单 ' + ref.number, state: 'OPEN', url: ref.url, included: true, missing: [], reason: null,
      readiness: null, executableScope: 'ready', dependencies: [], dependenciesMissing: [], dependencyDetails: [],
      dependencyBlockers: [], artifactRequirements: [], baseBlockers: [], iterationKey: rootRef.key, requirementRevision: 1,
      queue: queue(false, null), ...overrides,
    })
    const rootItem = baseItem(rootRef, {}, { role: 'root', relation: 'root', executableScope: 'takeover-blocked', queue: queue(false, null) })
    const aItem = baseItem(aRef, {}, {
      role: 'child', relationship: 'child', dependencies: [depKey],
      dependencyDetails: [{ ...DEPENDENCY, key: depKey, status: 'ready', blockers: [] }],
      queue: queue(true, '2026-12-21T00:00:00.000Z'),
    })
    const bItem = baseItem(bRef, {}, { role: 'child', relationship: 'child', queue: queue(true, '2026-12-21T00:01:00.000Z') })
    const plan = { version: 1, items: [rootItem, aItem, bItem] }
    realIntakeStore.takeOverPlan({
      space: { id: 'space-a', name: '工作' }, rootRef, rootIssue: issueOf(rootRef, '根单'), plan, sessionId: 'session-main', startRequested: !batchOnly,
      included: [{ item: aItem, ref: aRef, issue: issueOf(aRef, aItem.title) }, { item: bItem, ref: bRef, issue: issueOf(bRef, bItem.title) }],
    })
    if (batchOnly) {
      const handoffPlan = {
        ...plan, planId: 'batch-plan-existing-7-8',
        authorization: { mode: 'confirmed' }, dispatch: { started: true, dispatched: false },
        items: plan.items.map(item => ({ ...item, authorization: { authorized: true } })),
        handoff: { ownerEnvelopes: [] },
      }
      realIntakeStore.registerPlanHandoff({
        space: { id: 'space-a', name: '工作' }, plan: handoffPlan, sessionId: 'session-main',
        entries: [{ ref: aRef, issue: issueOf(aRef, aItem.title) }, { ref: bRef, issue: issueOf(bRef, bItem.title) }],
      })
    }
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
  const workspaces = []
  const created = []
  const prompted = []
  const resumeEvidenceCalls = { screen: 0, dispatch: 0 }
  const agents = new Map()
  const jobsControl = { active: [], list(owner) { return this.active.filter(job => job.owner === owner).map(job => ({ ...job })) } }
  let treeJoinChecks = 0
  let treeJoinAfterChecks = 0
  const subagentsControl = {
    async waitForTreeWork() {
      treeJoinChecks += 1
      return treeJoinChecks <= treeJoinAfterChecks
    },
  }
  let seq = 0
  let tickTime = Date.parse('2026-12-21T01:00:00.000Z')
  const stamp = () => new Date(tickTime += 1000).toISOString()
  const append = (session, type, data) => {
    const event = { seq: ++seq, type, time: stamp(), data }
    session.events.push(event)
    return event
  }
  const agent = id => agents.get(id) ?? { id, status: 'idle', async whenIdle() {} }
  const sessionsOf = () => [...sessions.values()]
  const sessionController = {
    async create({ workspaceId }) {
      const workspace = workspaces.find(item => item.id === workspaceId)
      const id = 'session-' + (sessions.size + 1)
      const session = { id, cwd: workspace?.path ?? null, running: false, events: [], turn: 0, state: { cursor: 0, active: true, running: false, queue: [], pendingInput: [] } }
      sessions.set(id, session)
      agents.set(id, { id, status: 'idle', async whenIdle() {} })
      created.push({ id, workspaceId })
      return { sessionId: id }
    },
    async prompt(request) {
      prompted.push(request)
      const session = sessions.get(request.sessionId)
      assert.ok(session, 'prompt targets an existing original session')
      session.turn += 1
      append(session, 'turn/start', { turn: session.turn })
      append(session, 'user/message', { source: { kind: 'user', rpcId: request.requestId }, content: request.content })
      session.running = true
      agents.get(session.id).status = 'running'
      session.state = { cursor: seq, active: true, running: true, queue: [], pendingInput: [] }
      if (request.requestId.startsWith('hive-resume-')) finish(session)
      return { accepted: true }
    },
    async state({ sessionId }) { return structuredClone(requireSession(sessionId).state) },
    async list() {
      return { items: sessionsOf().map(session => ({ sessionId: session.id, cwd: session.cwd, running: session.running, agentAvailable: true, blank: false })) }
    },
    async events({ address }) {
      return { records: requireSession(address.sessionId).events.map(event => structuredClone(event)), hasMore: false }
    },
  }
  function requireSession(id) {
    const session = sessions.get(id)
    if (!session) { const error = new Error('Session not found'); error.name = 'ApiSessionNotFound'; throw error }
    return session
  }
  function finish(session, { reason = 'completed' } = {}) {
    append(session, 'assistant/message', { message: { source: { provider: 'loopback', model: 'test' }, content: [{ type: 'text', text: 'done' }] } })
    append(session, 'turn/end', { turn: session.turn, reason: { kind: reason } })
    session.running = false
    agents.get(session.id).status = 'idle'
    session.state = { cursor: seq, active: true, running: false, queue: [], pendingInput: [] }
  }
  const ctx = {
    get(name) {
      if (name === 'sessionController') return sessionController
      if (name === 'workspaceRegistry') return {
        list: () => [...workspaces],
        get: id => workspaces.find(item => item.id === id),
        async create(workspacePath, title) {
          const workspace = { id: 'ws-' + (workspaces.length + 1), path: workspacePath, title, sessionIds: [], attachSession: async id => workspace.sessionIds.push(id) }
          workspaces.push(workspace)
          return workspace
        },
      }
      if (name === 'agents') return { get: agent }
      if (name === 'subagents') return subagentsControl
      if (name === 'jobs') return jobsControl
      return undefined
    },
    on() {},
  }
  let dispose = null
  ctx.effect = fn => { dispose = fn }
  const settingsStore = settings ? openCapacitySettings({ filePath: path.join(dir, 'capacity-settings.json'), capacity: 1 }) : null
  const { capacityService, capacityBackfill } = createCapacityService(ctx, {
    multiRepo: { allSpaceRepos: s => [s.repo], repositoryKey: repo => repo.remote.host + '/' + repo.remote.owner + '/' + repo.remote.repo },
    store: { getSpace: () => space },
    intakeStore: realIntakeStore ?? { listTakeovers: () => structuredClone(intakes) },
    executionStore: store,
    worktreeStore,
    iterationStore,
    nativeServices: () => ({ sessionController, agents: ctx.get('agents'), subagents: subagentsControl, jobs: jobsControl }),
  }, {
    capacity: 1,
    capacityResolveSpace: () => space,
    capacityExecutionStore: store,
    ...(batchOnly ? { capacityConfirmationOverride: ({ record }) => ({ applicable: true, allowed: true, authorized: true, planId: 'batch-plan-existing-7-8', state: 'confirmed', reason: null }) } : {}),
    ...(settingsStore ? { capacitySettings: settingsStore } : {}),
    ...(lifecycleGate ? { lifecycleGate } : {}),
    capacityResumeScreenEvidence: (entry, targetIntake, targetRecord) => {
      resumeEvidenceCalls.screen += 1
      return { headCommit: git(targetRecord.worktreePath, ['rev-parse', 'HEAD']) }
    },
    capacityResumeEvidence: async (targetSpace, targetIntake, targetRecord) => {
      resumeEvidenceCalls.dispatch += 1
      const state = await sessionController.state({ sessionId: targetRecord.sessionId })
      return {
        headCommit: git(targetRecord.worktreePath, ['rev-parse', 'HEAD']),
        issueState: 'OPEN', body: targetIntake.bodyExcerpt,
        pendingInput: [...(state.pendingInput ?? [])],
      }
    },
  })
  const recordOf = number => store.getByIssue(REPO, number)
  t.after(() => { try { dispose?.() } catch {} })
  return {
    dir, checkout, baseCommit, store, intakes, intakeStore: realIntakeStore, resumeEvidenceCalls, capacityService, capacityBackfill, sessions, created, prompted, recordOf, finish,
    sessionController, jobsControl, subagentsControl,
    treeJoin: { checks: () => treeJoinChecks, reset: () => { treeJoinChecks = 0 }, trueForFirst: count => { treeJoinChecks = 0; treeJoinAfterChecks = count } },
  }
}


for (const mode of ['rejected', 'missing-proof', 'unknown', 'replaced', 'changed', 'revoked', 'takeover', 'superseded', 'later-turn']) {
  test('released question: ' + mode, async t => {
    const h = makeHarness(t)
    h.intakes.pop()
    await h.capacityService.tick()
    const initial = h.recordOf(7)
    const session = h.sessions.get(initial.sessionId)
    h.intakes[0].bodyExcerpt = BODY.replace('[ ]', '[x]')
    git(initial.worktreePath, ['commit', '--allow-empty', '-m', 'candidate'])
    h.finish(session)
    if (mode === 'missing-proof') {
      const args = { reference: 'acme-org/service-alpha#7', summary: 'done', evidence: [git(initial.worktreePath, ['rev-parse', 'HEAD'])] }
      session.events.at(-2).data.message.content[0].text = 'HIVE-RESULT ' + JSON.stringify({ tool: 'hive_return_task_result', args })
    }
    const notices = []
    const queue = []
    const deps = {
      executionStore: h.store, intakeStore: { getTakeover: () => h.intakes[0] },
      reviewStore: { list: () => [] }, adjudicationStore: { list: () => [] },
      taskReturn: { listReturns: async () => [], listPendingDecisions: () => [], returnResult: () => assert.fail() },
      readEvents: async () => structuredClone(session.events), readQueue: async () => queue,
      canActInSpace: () => true, selection: {},
      agent: id => ({ status: 'idle', inject(message) {
        assert.equal(id, session.id)
        h.jobsControl.active = []
        notices.push(message.id)
        if (mode !== 'unknown') return { accepted: notices.length > 1 }
      } }),
    }
    const resume = async () => h.capacityService.resumeManaged(undefined, missingEvidence(deps, await recoverResults(deps, true)))
    // Keep background sync from releasing the seat during Git reads. Finish the job at injection.
    h.jobsControl.active = [{ id: 'job-1', kind: 'bash', owner: session.id, status: 'running' }]
    const firstReport = await recoverResults(deps, true)
    assert.equal(h.recordOf(7).seats.at(-1).status, 'held')
    await h.capacityService.resumeManaged(undefined, missingEvidence(deps, firstReport))
    assert.equal(notices.length, 1)
    const released = h.recordOf(7)
    assert.equal(released.status, 'settled')
    assert.equal(released.seats.at(-1).status, 'released')
    assert.equal(released.deliveries.at(-1).endKind, 'completed')
    if (mode === 'unknown') {
      await resume()
      queue.push({ id: notices[0], placement: 'context' })
    }
    if (mode === 'changed') git(initial.worktreePath, ['commit', '--allow-empty', '-m', 'intervention'])
    if (mode === 'takeover') h.intakes[0].id = 'different'
    if (mode === 'revoked') h.intakes[0].startIntent.revoked = true
    if (mode === 'superseded') h.store.update(initial.id, next => {
      next.deliveries.at(-1).superseded = { at: new Date().toISOString(), byRevision: 2, reason: '要求已变更' }
    })
    if (mode === 'later-turn') {
      await h.sessionController.prompt({ sessionId: session.id, requestId: 'human', content: [] })
      h.finish(session)
    }
    if (mode === 'replaced') h.store.update(initial.id, next => {
      next.deliveries.push({ ...next.deliveries.at(-1), id: 'other' })
    })
    await resume()
    await resume()
    const retry = mode === 'rejected' || mode === 'missing-proof'
    assert.equal(notices.length, retry ? 2 : 1)
    assert.equal(new Set(notices).size, 1)
    if (retry || mode === 'unknown') assert.equal(h.recordOf(7).resultQuestions.task.status, 'confirmed')
    if (mode === 'superseded') {
      // Normal backfill starts the replacement. It must not inherit the old question.
      assert.deepEqual(h.recordOf(7).seats[0], released.seats[0])
      assert.equal(h.prompted.length, 2)
      assert.notEqual(h.prompted[1].requestId, released.seats[0].deliveryId)
      assert.equal(h.recordOf(7).seats[1].deliveryId, h.prompted[1].requestId)
    } else {
      assert.deepEqual(h.recordOf(7).seats, released.seats)
      assert.equal(h.prompted.length, mode === 'later-turn' ? 2 : 1)
    }
  })
}

for (const mode of ['interrupted', 'legacy', 'aborted', 'board-stop', 'missing', 'user-turn', 'old-stop', 'waiting']) {
  test('managed recovery on real Git worktree: ' + mode, async t => {
    const h = makeHarness(t)
    h.intakes.pop()
    await h.capacityService.tick()
    const initial = h.recordOf(7)
    const file = path.join(initial.worktreePath, 'partial.txt')
    fs.writeFileSync(file, 'kept')
    if (mode === 'missing') h.sessions.delete(initial.sessionId)
    else h.finish(h.sessions.get(initial.sessionId), { reason: mode === 'aborted' ? mode : 'interrupted' })
    if (mode === 'legacy' || mode === 'board-stop') h.store.update(initial.id, next => {
      next.manualGate = { active: true, reason: 'stopped', untilSeq: null, updatedAt: new Date().toISOString() }
      if (mode === 'board-stop') next.boardStop = { status: 'requested', at: next.manualGate.updatedAt }
    })
    if (mode === 'user-turn') {
      const original = h.sessionController.events
      h.sessionController.events = async request => {
        if (h.resumeEvidenceCalls.screen && !h.sessions.get(initial.sessionId).running) {
          await h.sessionController.prompt({ sessionId: initial.sessionId, requestId: 'manual', content: [] })
          h.finish(h.sessions.get(initial.sessionId))
          h.sessionController.events = original
        }
        return original(request)
      }
    }
    if (mode === 'old-stop') h.store.update(initial.id, next => {
      next.manualGate = { active: true, reason: 'stopped', untilSeq: null, updatedAt: '2020-01-01T00:00:00Z' }
    })
    if (mode === 'waiting') h.store.update(initial.id, next => {
      next.registeredWait = { active: true, kind: 'external', condition: '等待 CI', sessionId: initial.sessionId, registeredAt: new Date().toISOString() }
    })
    const missing = []
    const outcome = await h.capacityService.resumeManaged(record => missing.push(record.sessionId))
    assert.deepEqual(missing, mode === 'missing' ? [initial.sessionId] : [])
    const expected = ['interrupted', 'legacy', 'user-turn'].includes(mode) ? 2 : 1
    if (mode === 'user-turn') assert.equal(h.prompted.at(-1).requestId, 'manual')
    assert.equal(h.prompted.length, expected, JSON.stringify(outcome))
    await h.capacityService.resumeManaged()
    assert.equal(h.prompted.length, expected)
    assert.equal(h.created.length, 1)
    assert.equal(h.prompted.at(-1).sessionId, initial.sessionId)
    assert.equal(h.recordOf(7).worktreePath, initial.worktreePath)
    assert.equal(fs.readFileSync(file, 'utf8'), 'kept')
  })
}

function setDependency(h, number, details) {
  const intake = h.intakes.find(item => item.number === number)
  intake.plan.items[0].dependencyDetails = details
}

// Drive the real root-plan fixture to: A safely waiting/released, B holding the
// only seat, and the upstream artifact freshly evidenced ready (wait clearable).
async function reachClearableWaitWhileBHold(h) {
  await h.capacityService.tick()
  const aSession = h.recordOf(7).sessionId
  setDependency(h, 7, [{ ...DEPENDENCY }])
  h.finish(h.sessions.get(aSession))
  await h.capacityService.syncIssue(REPO, 7)
  await waitFor(() => h.recordOf(7).seats.at(-1).status === 'released' && h.recordOf(8)?.status === 'active', 'A waiting released and B backfilled')
  setDependency(h, 7, [{ ...DEPENDENCY, status: 'ready', blockers: [] }])
  return { aSession, bSession: h.recordOf(8).sessionId }
}

test('real persisted dependency wait: running command and unjoined child hold the seat, settle frees/backfills, dependency readiness resumes original session/branch/worktree exactly once', async (t) => {
  const h = makeHarness(t)
  // Capacity is full with A; B is ready but waits for capacity.
  const first = await h.capacityService.tick()
  assert.deepEqual(first.granted, [REPO + '#7'], JSON.stringify({ skipped: first.skipped, results: first.results }))
  const aInitial = h.recordOf(7)
  assert.equal(aInitial.seats.at(-1).status, 'held')
  assert.equal(h.created.length, 1)
  const aSession = aInitial.sessionId
  const aWorktree = aInitial.worktreePath
  const aBranch = aInitial.branch
  assert.equal(git(aWorktree, ['rev-parse', '--abbrev-ref', 'HEAD']), aBranch)
  // Real uncommitted work in A's original worktree must survive the whole switch.
  fs.writeFileSync(path.join(aWorktree, 'in-progress.txt'), 'keep me\n')
  const aHeadBefore = git(aWorktree, ['rev-parse', 'HEAD'])
  const aStatusBefore = git(aWorktree, ['status', '--porcelain=v1'])
  assert.match(aStatusBefore, /in-progress\.txt/)
  // External plan refresh records the real dependency condition: upstream artifact is not published yet.
  setDependency(h, 7, [{ ...DEPENDENCY }])
  // The turn ends, but a background command is still running: the seat must stay held.
  h.finish(h.sessions.get(aSession))
  h.jobsControl.active = [{ id: 'job-1', kind: 'bash', owner: aSession, status: 'running' }]
  await h.capacityService.syncIssue(REPO, 7)
  assert.equal(h.recordOf(7).seats.at(-1).status, 'held')
  assert.equal(h.recordOf(7).safeWait, undefined)
  assert.equal(h.created.length, 1, 'no backfill while the command still runs')
  // Command ends, but the native subagent tree reports work just joined: release must re-verify quiescence, not return early.
  h.jobsControl.active = []
  h.treeJoin.trueForFirst(1)
  await h.capacityService.syncIssue(REPO, 7)
  await waitFor(() => h.recordOf(7).seats.at(-1).status === 'released' && h.created.length === 2 && h.recordOf(8).status === 'active', 'A safe wait released and B backfilled')
  const aWaiting = h.recordOf(7)
  assert.ok(h.treeJoin.checks() >= 2, 'joined=true was followed by a fresh quiescence check: ' + h.treeJoin.checks())
  assert.equal(aWaiting.seats.at(-1).status, 'released')
  assert.equal(aWaiting.safeWait.active, true)
  assert.equal(aWaiting.safeWait.kind, 'dependency')
  assert.deepEqual(aWaiting.safeWait.blockers, ['前置 ' + REPO + '#9（等待产物）', '前置 ' + REPO + '#9 等待：产物未发布'])
  assert.equal(aWaiting.sessionId, aSession)
  assert.equal(aWaiting.worktreePath, aWorktree)
  assert.equal(aWaiting.branch, aBranch)
  const bRecord = h.recordOf(8)
  assert.equal(bRecord.seats.at(-1).status, 'held')
  assert.equal(bRecord.sessionId, h.prompted[1].sessionId)
  assert.match(h.prompted[1].requestId, /^hive-backfill-8-/)
  assert.deepEqual(h.created.map(item => item.id), [aSession, bRecord.sessionId])
  assert.notEqual(bRecord.worktreePath, aWorktree)
  assert.notEqual(bRecord.branch, aBranch)
  assert.equal(h.prompted.length, 2)

  // Upstream artifact is published and the persisted plan evidences ready. B still holds the only seat.
  setDependency(h, 7, [{ ...DEPENDENCY, status: 'ready', blockers: [] }])
  // R3 regression: preview/settings views must remain strictly read-only. A cleared
  // wait is reported as a ready resume candidate waiting for capacity, without
  // rewriting safeWait or touching any persistent file / in-memory record.
  const beforePreviewFiles = persistentSnapshot(h.dir)
  const beforePreviewMemory = JSON.stringify(h.store.list())
  const readyPreview = h.capacityBackfill.preview()
  assert.equal(readyPreview.ready, 1, 'preview sees the cleared-wait resume candidate: ' + JSON.stringify(readyPreview))
  assert.equal(readyPreview.waitingForCapacity, 1, 'preview reports candidate waiting for capacity: ' + JSON.stringify(readyPreview))
  assert.deepEqual(readyPreview.wouldGrant, [])
  assert.ok(readyPreview.skipped.some(item => item.key === REPO + '#7' && item.reason === 'capacity'), JSON.stringify(readyPreview.skipped))
  assert.deepEqual(persistentSnapshot(h.dir), beforePreviewFiles, 'preview must not rewrite any persistent file (content/mtimeNs)')
  assert.equal(JSON.stringify(h.store.list()), beforePreviewMemory, 'preview must not mutate in-memory execution records')
  const previewedWait = h.recordOf(7).safeWait
  assert.equal(previewedWait.active, true, 'preview must leave safeWait.active untouched')
  assert.equal(previewedWait.resolvedAt, null, 'preview must not stamp resolvedAt')
  await h.capacityService.tick()
  await waitFor(() => h.recordOf(7).safeWait?.active === false && Boolean(h.recordOf(7).safeWait?.resolvedAt), 'dependency wait observed cleared')
  const aCleared = h.recordOf(7)
  assert.equal(aCleared.safeWait.kind, 'dependency')
  assert.equal(aCleared.seats.at(-1).status, 'released')
  assert.equal(aCleared.safeWait.consumedAt, null)
  assert.equal(h.prompted.length, 2, 'no A resume while B occupies the only seat')
  assert.equal(h.created.length, 2)

  // B finishes and returns the seat. Concurrent re-entry calls must produce exactly one executor in A's original scene.
  h.finish(h.sessions.get(bRecord.sessionId))
  await Promise.all([
    h.capacityService.syncIssue(REPO, 8),
    h.capacityService.syncIssue(REPO, 8),
    h.capacityService.tick(),
  ])
  await waitFor(() => h.prompted.some(item => item.sessionId === aSession && item.requestId === 'hive-resume-7-1'), 'A re-entered in its original session')
  await new Promise(resolve => setTimeout(resolve, 30))
  const aPrompts = h.prompted.filter(item => item.sessionId === aSession).slice(1)
  assert.equal(aPrompts.length, 1, 'exactly one resumed executor prompt: ' + JSON.stringify(h.prompted.map(p => [p.sessionId, p.requestId])))
  assert.equal(aPrompts[0].requestId, 'hive-resume-7-1')
  const resumeText = aPrompts[0].content[0].text
  assert.match(resumeText, /\[HIVE-RESUME issue=github\.com\/acme-org\/service-alpha#7/)
  assert.match(resumeText, new RegExp('branch=' + aBranch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  const aAfter = h.recordOf(7)
  assert.equal(aAfter.sessionId, aSession)
  assert.equal(aAfter.originalSessionId, aSession)
  assert.equal(aAfter.sessions.length, 1)
  assert.equal(aAfter.worktreePath, aWorktree)
  assert.equal(aAfter.branch, aBranch)
  assert.equal(aAfter.resume?.deliveryId, 'hive-resume-7-1')
  assert.equal(aAfter.safeWait.consumedAt !== null, true)
  assert.equal(aAfter.safeWait.consumedDeliveryId, 'hive-resume-7-1')
  // No second resume: further ticks cannot repeat the consumed condition.
  await h.capacityService.tick()
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(h.prompted.filter(item => item.sessionId === aSession).length, 2)
  // Original worktree and branch are untouched, including the in-progress file.
  assert.equal(git(aWorktree, ['rev-parse', '--abbrev-ref', 'HEAD']), aBranch)
  assert.equal(git(aWorktree, ['rev-parse', 'HEAD']), aHeadBefore)
  assert.equal(fs.readFileSync(path.join(aWorktree, 'in-progress.txt'), 'utf8'), 'keep me\n')
  assert.equal(git(aWorktree, ['status', '--porcelain=v1']), aStatusBefore)
  assert.equal(fs.existsSync(path.join(bRecord.worktreePath, 'in-progress.txt')), false)
  assert.equal(h.created.length, 2)
})

test('batch-only existing ticket with startIntent=false reuses its original session exactly once after a dependency wait', async (t) => {
  const h = makeHarness(t, { realPlan: true, batchOnly: true })
  assert.equal(h.recordOf(7), undefined)
  assert.equal(h.intakeStore.listTakeovers().find(item => item.number === 7).startIntent.requested, false)
  assert.equal(h.intakeStore.listTakeovers().find(item => item.number === 8).startIntent.requested, false)
  const first = await h.capacityService.tick()
  assert.deepEqual(first.granted, [REPO + '#7'], JSON.stringify({ skipped: first.skipped, results: first.results }))
  const aInitial = h.recordOf(7)
  assert.equal(aInitial.seats.at(-1).status, 'held')
  const aSession = aInitial.sessionId
  const aWorktree = aInitial.worktreePath
  const aBranch = aInitial.branch
  fs.writeFileSync(path.join(aWorktree, 'in-progress.txt'), 'keep me\n')
  const aHeadBefore = git(aWorktree, ['rev-parse', 'HEAD'])
  refreshRealDependency(h, 'waiting')
  h.finish(h.sessions.get(aSession))
  await h.capacityService.syncIssue(REPO, 7)
  await waitFor(() => h.recordOf(7).seats.at(-1).status === 'released' && h.created.length === 2 && h.recordOf(8).status === 'active', 'A safe wait released and batch-authorized B backfilled')
  const aWaiting = h.recordOf(7)
  assert.equal(aWaiting.sessionId, aSession)
  assert.equal(aWaiting.worktreePath, aWorktree)
  assert.equal(aWaiting.branch, aBranch)
  assert.equal(aWaiting.safeWait.active, true)
  const bSession = h.recordOf(8).sessionId
  refreshRealDependency(h, 'ready')
  await h.capacityService.tick()
  await waitFor(() => h.recordOf(7).safeWait?.active === false && Boolean(h.recordOf(7).safeWait?.resolvedAt), 'dependency wait observed cleared')
  assert.equal(h.prompted.length, 2, 'no A resume while B holds the only seat')
  h.finish(h.sessions.get(bSession))
  await h.capacityService.syncIssue(REPO, 8)
  await waitFor(() => h.prompted.some(item => item.sessionId === aSession && item.requestId === 'hive-resume-7-1'), 'batch-authorized A re-entered in its original session')
  await new Promise(resolve => setTimeout(resolve, 30))
  const aPrompts = h.prompted.filter(item => item.sessionId === aSession).slice(1)
  assert.equal(aPrompts.length, 1, 'exactly one batch-authorized resume prompt: ' + JSON.stringify(h.prompted.map(p => [p.sessionId, p.requestId])))
  assert.equal(aPrompts[0].requestId, 'hive-resume-7-1')
  const aAfter = h.recordOf(7)
  assert.equal(aAfter.sessionId, aSession)
  assert.equal(aAfter.originalSessionId, aSession)
  assert.equal(aAfter.sessions.length, 1)
  assert.equal(aAfter.worktreePath, aWorktree)
  assert.equal(aAfter.branch, aBranch)
  assert.equal(aAfter.resume?.deliveryId, 'hive-resume-7-1')
  assert.equal(aAfter.safeWait.consumedDeliveryId, 'hive-resume-7-1')
  assert.equal(h.intakeStore.listTakeovers().find(item => item.number === 7).startIntent.requested, false, 'resume never rewrites ownership or persisted start intent')
  await h.capacityService.tick()
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(h.prompted.filter(item => item.sessionId === aSession).length, 2, 'the wait resumes at most once')
  assert.equal(git(aWorktree, ['rev-parse', '--abbrev-ref', 'HEAD']), aBranch)
  assert.equal(git(aWorktree, ['rev-parse', 'HEAD']), aHeadBefore)
  assert.equal(fs.readFileSync(path.join(aWorktree, 'in-progress.txt'), 'utf8'), 'keep me\n')
})

test('reachable in-turn approval/question pending input holds the seat and never grants automatic resume by itself', async (t) => {
  const h = makeHarness(t)
  await h.capacityService.tick()
  const aSession = h.recordOf(7).sessionId
  const session = h.sessions.get(aSession)
  // Real typertGateway approval arrives during the open turn: still running, still pending input.
  session.state.pendingInput = ['approval']
  await h.capacityService.syncIssue(REPO, 7)
  assert.equal(h.recordOf(7).seats.at(-1).status, 'held', 'in-turn approval holds the seat')
  assert.equal(h.recordOf(7).safeWait, undefined, 'pending input is not a persisted safe wait')
  assert.equal(h.created.length, 1, 'no backfill while the turn is open')
  // Approval resolved and the same turn completes normally with no dependency wait and no new commits.
  session.state.pendingInput = []
  h.finish(session)
  await h.capacityService.syncIssue(REPO, 7)
  await waitFor(() => h.recordOf(7).seats.at(-1).status === 'released' && h.created.length === 2 && h.recordOf(8)?.status === 'active', 'normal settle backfilled B')
  const bSession = h.recordOf(8).sessionId
  h.finish(h.sessions.get(bSession))
  await Promise.all([h.capacityService.syncIssue(REPO, 8), h.capacityService.tick()])
  await new Promise(resolve => setTimeout(resolve, 30))
  await h.capacityService.tick()
  assert.equal(h.recordOf(7).safeWait, undefined)
  assert.equal(h.prompted.filter(item => item.sessionId === aSession).length, 1, 'approval/question completion is not automatic resume permission')
  assert.equal(h.created.length, 2)
})
function refreshRealDependency(h, status) {
  const root = h.intakeStore.getTakeover({ repoKey: REPO, number: 6 })
  const plan = structuredClone(root.plan)
  const item = plan.items.find(entry => entry.key === REPO + '#7')
  const blockers = status === 'ready' ? [] : ['产物未发布']
  item.dependencyDetails = [{ ...DEPENDENCY, key: REPO + '#9', status, blockers }]
  item.dependencyBlockers = blockers
  item.executableScope = status === 'ready' ? 'ready' : 'takeover-blocked'
  item.queue = { ...(item.queue ?? {}), ready: status === 'ready', readyAt: status === 'ready' ? '2026-12-21T03:00:00.000Z' : null }
  h.intakeStore.refreshPlan({ ref: { repoKey: REPO, number: 6 }, sessionId: 'session-main', plan, summary: { checked: 1 } })
}

test('real root plan with planless children: settle records wait from the owning plan, B backfills, ready refresh resumes A through screen and fresh dispatch checks', async (t) => {
  const h = makeHarness(t, { realPlan: true })
  const registration = h.intakeStore.listTakeovers()
  const root = registration.find(item => item.number === 6)
  const a = registration.find(item => item.number === 7)
  const b = registration.find(item => item.number === 8)
  assert.ok(root.plan && root.plan.items.length === 3, 'root owns the real persisted plan')
  assert.equal(a.plan, undefined, 'real child registration carries no plan')
  assert.equal(b.plan, undefined, 'real child registration carries no plan')
  assert.equal(a.parentKey, REPO + '#6')
  assert.equal(b.parentKey, REPO + '#6')

  const first = await h.capacityService.tick()
  assert.deepEqual(first.granted, [REPO + '#7'], JSON.stringify({ skipped: first.skipped, results: first.results }))
  const aInitial = h.recordOf(7)
  assert.ok(aInitial?.worktreePath && aInitial?.sessionId, JSON.stringify({ first, aInitial }))
  const aSession = aInitial.sessionId
  const aWorktree = aInitial.worktreePath
  const aBranch = aInitial.branch
  fs.writeFileSync(path.join(aWorktree, 'real-plan-progress.txt'), 'keep me\n')
  const aHeadBefore = git(aWorktree, ['rev-parse', 'HEAD'])
  const aStatusBefore = git(aWorktree, ['status', '--porcelain=v1'])

  // While A is still running, its root plan is refreshed to show a real waiting dependency.
  refreshRealDependency(h, 'waiting')
  assert.equal(h.intakeStore.getTakeover({ repoKey: REPO, number: 6 }).plan.items.find(item => item.key === REPO + '#7').executableScope, 'takeover-blocked')
  assert.equal(h.intakeStore.getTakeover({ repoKey: REPO, number: 7 }).plan, undefined)

  h.finish(h.sessions.get(aSession))
  await h.capacityService.syncIssue(REPO, 7)
  await waitFor(() => h.created.length === 2 && h.recordOf(8)?.status === 'active' && Boolean(h.recordOf(8)?.sessionId), 'B backfilled into the freed seat')
  const aWaiting = h.recordOf(7)
  const bRecord = h.recordOf(8)
  assert.equal(aWaiting.seats.at(-1).status, 'released')
  assert.equal(aWaiting.safeWait.kind, 'dependency')
  assert.equal(aWaiting.safeWait.active, true)
  assert.equal(aWaiting.safeWait.plan.planRootKey, REPO + '#6')
  assert.equal(aWaiting.safeWait.plan.planItemKey, REPO + '#7')
  assert.equal(aWaiting.safeWait.plan.requirementRevision, 1)
  assert.deepEqual(aWaiting.safeWait.plan.dependencies, [REPO + '#9'])
  assert.equal(aWaiting.safeWait.sessionId, aSession)
  assert.equal(aWaiting.safeWait.worktreePath, aWorktree)
  assert.equal(aWaiting.safeWait.branch, aBranch)
  assert.equal(bRecord.seats.at(-1).status, 'held')
  assert.notEqual(bRecord.worktreePath, aWorktree)
  assert.equal(h.prompted.filter(item => item.sessionId === aSession).length, 1)

  // The root plan alone is refreshed to ready while B still fills the only seat.
  const screenBefore = h.resumeEvidenceCalls.screen
  refreshRealDependency(h, 'ready')
  // R3 regression on the REAL root-plan refresh flow: preview before tick must
  // report the cleared-wait candidate waiting for capacity without any write.
  const realFilesBefore = persistentSnapshot(h.dir)
  const realMemoryBefore = JSON.stringify(h.store.list())
  const realPreview = h.capacityBackfill.preview()
  assert.equal(realPreview.ready, 1, JSON.stringify(realPreview))
  assert.equal(realPreview.waitingForCapacity, 1, JSON.stringify(realPreview))
  assert.deepEqual(realPreview.wouldGrant, [])
  assert.ok(realPreview.skipped.some(item => item.key === REPO + '#7' && item.reason === 'capacity'), JSON.stringify(realPreview.skipped))
  assert.deepEqual(persistentSnapshot(h.dir), realFilesBefore, 'real-plan preview must not rewrite any persistent file')
  assert.equal(JSON.stringify(h.store.list()), realMemoryBefore, 'real-plan preview must not mutate in-memory records')
  assert.equal(h.recordOf(7).safeWait.active, true, 'real-plan preview leaves safeWait active')
  assert.equal(h.recordOf(7).safeWait.resolvedAt, null, 'real-plan preview does not stamp resolvedAt')
  await h.capacityService.tick()
  await waitFor(() => h.recordOf(7).safeWait?.active === false && Boolean(h.recordOf(7).safeWait?.resolvedAt), 'screenResume clears the same plan condition')
  assert.ok(h.resumeEvidenceCalls.screen > screenBefore, 'scheduler screenResume judged the planless child with its root plan')
  assert.equal(h.resumeEvidenceCalls.dispatch, 0, 'no fresh dispatch evidence is read while capacity is full')
  assert.equal(h.recordOf(7).safeWait.plan.planRootKey, REPO + '#6')
  assert.equal(h.recordOf(7).safeWait.consumedAt, null)
  assert.equal(h.prompted.filter(item => item.sessionId === aSession).length, 1, 'no A resume while B holds the only seat')
  assert.equal(h.created.length, 2)

  // B finishes: scheduler screenResume grants A, then dispatchDefault re-judges fresh
  // evidence against the current planless child registration + owning root plan.
  const bSession = h.recordOf(8).sessionId
  h.finish(h.sessions.get(bSession))
  await Promise.all([h.capacityService.syncIssue(REPO, 8), h.capacityService.tick()])
  await waitFor(() => h.prompted.some(item => item.sessionId === aSession && item.requestId === 'hive-resume-7-1'), 'A re-entered in its original session')
  const resumed = h.recordOf(7)
  const aPrompts = h.prompted.filter(item => item.sessionId === aSession)
  assert.equal(aPrompts.length, 2)
  assert.equal(aPrompts[1].requestId, 'hive-resume-7-1')
  assert.match(aPrompts[1].content[0].text, new RegExp('branch=' + aBranch))
  assert.equal(resumed.sessionId, aSession)
  assert.equal(resumed.originalSessionId, aSession)
  assert.equal(resumed.sessions.length, 1)
  assert.equal(resumed.worktreePath, aWorktree)
  assert.equal(resumed.branch, aBranch)
  assert.equal(resumed.resume.deliveryId, 'hive-resume-7-1')
  assert.equal(resumed.safeWait.consumedDeliveryId, 'hive-resume-7-1')
  assert.ok(resumed.safeWait.consumedAt)
  assert.equal(h.resumeEvidenceCalls.dispatch, 1, 'dispatchDefault re-judged its own fresh evidence before the single resume')
  assert.equal(git(aWorktree, ['rev-parse', '--abbrev-ref', 'HEAD']), aBranch)
  assert.equal(git(aWorktree, ['rev-parse', 'HEAD']), aHeadBefore)
  assert.equal(fs.readFileSync(path.join(aWorktree, 'real-plan-progress.txt'), 'utf8'), 'keep me\n')
  assert.equal(git(aWorktree, ['status', '--porcelain=v1']), aStatusBefore)
  await new Promise(resolve => setTimeout(resolve, 30))
  await h.capacityService.tick()
  assert.equal(h.prompted.filter(item => item.sessionId === aSession).length, 2, 'consumed wait never resumes twice')
})


for (const state of ['paused', 'disabled']) {
  test(state + ' settings/queue views and ticks are strictly read-only for safeWait; re-enabled tick still wakes the cleared wait', async (t) => {
    let enabled = true
    const h = makeHarness(t, {
      settings: true,
      lifecycleGate: { canAct: () => enabled, recordBlocked() {} },
    })
    const { aSession, bSession } = await reachClearableWaitWhileBHold(h)
    if (state === 'paused') h.capacityService.pause()
    else enabled = false
    const filesBefore = persistentSnapshot(h.dir)
    const memoryBefore = JSON.stringify(h.store.list())
    assert.ok(filesBefore.some(file => file.name === 'executions.json'), 'execution store file is covered')
    if (state === 'paused') assert.ok(filesBefore.some(file => file.name === 'capacity-settings.json'), 'paused capacity settings file is covered')
    const preview = h.capacityBackfill.preview()
    assert.equal(preview.ready, 1, JSON.stringify(preview))
    assert.equal(preview.waitingForCapacity, 1, JSON.stringify(preview))
    assert.deepEqual(preview.wouldGrant, [])
    assert.ok(preview.skipped.some(item => item.key === REPO + '#7' && item.reason === 'capacity'), JSON.stringify(preview.skipped))
    const view = h.capacityService.settings()
    assert.equal(view.queue.ready, 1, JSON.stringify(view.queue))
    assert.equal(view.queue.waitingForCapacity, 1, JSON.stringify(view.queue))
    if (state === 'paused') {
      await h.capacityService.recoverOnStartup()
      assert.deepEqual(persistentSnapshot(h.dir), filesBefore, 'paused restart recovery must not rewrite persisted files')
    }
    const ticked = await h.capacityService.tick()
    assert.deepEqual(ticked.granted, [])
    if (state === 'disabled') assert.ok(ticked.skipped.some(item => item.reason === 'hive-disabled'), JSON.stringify(ticked.skipped))
    const started = h.capacityService.start()
    await Promise.all(started.pending)
    assert.deepEqual(started.granted, [])
    if (state === 'disabled') {
      const blocked = await h.capacityService.syncIssue(REPO, 8)
      assert.equal(blocked.blocked, true)
    }
    assert.deepEqual(persistentSnapshot(h.dir), filesBefore, state + ' views/ticks must not rewrite persisted files')
    assert.equal(JSON.stringify(h.store.list()), memoryBefore, state + ' views/ticks must not mutate in-memory records')
    assert.equal(h.recordOf(7).safeWait.active, true)
    assert.equal(h.recordOf(7).safeWait.resolvedAt, null)
    assert.equal(h.prompted.length, 2, 'no resume dispatched while ' + state)
    // Real state change: unpause / re-enable lets the actual tick persist the
    // cleared wait and wake scheduling; capacity is still full, so no A prompt yet.
    if (state === 'paused') await h.capacityService.resume()
    else enabled = true
    await h.capacityService.tick()
    await waitFor(() => h.recordOf(7).safeWait?.active === false && Boolean(h.recordOf(7).safeWait?.resolvedAt), state + ' re-enabled tick records cleared wait')
    assert.equal(h.prompted.length, 2, 'B still holds the only seat')
    assert.equal(h.recordOf(8).sessionId, bSession)
    assert.equal(h.recordOf(7).sessionId, aSession)
  })
}

test('a user queue item arriving during new session preparation prevents first prompt', async t => {
  const h = makeHarness(t)
  const create = h.sessionController.create
  h.sessionController.create = async request => {
    const result = await create(request)
    h.sessions.get(result.sessionId).state.queue.push({ requestId: 'user' })
    return result
  }
  await h.capacityService.tick()
  assert.ok(h.created.length)
  assert.equal(h.prompted.length, 0)
})

for (const change of ['queued', 'running', 'pending', 'commit', 'held', 'completed', 'revoked']) {
  test('final resume check cancels stale dispatch after ' + change, async t => {
    const h = makeHarness(t)
    const { aSession, bSession } = await reachClearableWaitWhileBHold(h)
    const events = h.sessionController.events
    let changed = false
    h.sessionController.events = async request => {
      if (!changed && request.address.sessionId === aSession && h.resumeEvidenceCalls.dispatch) {
        changed = true
        const { state, cwd } = h.sessions.get(aSession)
        if (change === 'revoked') h.intakes.find(item => item.number === 7).startIntent.requested = false
        if (change === 'completed') {
          await h.sessionController.prompt({ sessionId: aSession, requestId: 'user-work', content: [{ type: 'text', text: '完成剩余工作' }] })
          h.finish(h.sessions.get(aSession))
        }
        if (change === 'queued') state.queue.push({ requestId: 'user' })
        if (change === 'running') state.running = true
        if (change === 'pending') state.pendingInput.push({ kind: 'question' })
        if (change === 'commit') git(cwd, ['commit', '--allow-empty', '-m', 'user update'])
        if (change === 'held') h.intakes.find(item => item.number === 7).hold.active = true
      }
      return events(request)
    }
    h.finish(h.sessions.get(bSession))
    await h.capacityService.syncIssue(REPO, 8)
    await waitFor(() => changed && h.recordOf(7).seats.at(-1).status === 'released', 'final check settled')
    assert.equal(h.prompted.filter(item => item.sessionId === aSession && item.requestId !== 'user-work').length, 1)
  })
}

for (const mode of ['stopped', 'cancelled']) {
  test('a ' + mode + ' task is never auto-resumed when its external dependency later becomes ready', async (t) => {
    const h = makeHarness(t)
    await h.capacityService.tick()
    const aSession = h.recordOf(7).sessionId
    setDependency(h, 7, [{ ...DEPENDENCY }])
    if (mode === 'stopped') {
      // A real native stop: the delivered Hive round ends non-completed and latches the durable manual gate.
      h.finish(h.sessions.get(aSession), { reason: 'aborted' })
    } else {
      h.finish(h.sessions.get(aSession))
      h.intakes.find(item => item.number === 7).scope = { state: 'cancelled' }
    }
    await h.capacityService.syncIssue(REPO, 7)
    await new Promise(resolve => setTimeout(resolve, 30))
    setDependency(h, 7, [{ ...DEPENDENCY, status: 'ready', blockers: [] }])
    await h.capacityService.tick()
    await waitFor(() => h.created.length === 2 && h.recordOf(8)?.status === 'active' && Boolean(h.recordOf(8)?.sessionId), 'B backfilled after A released')
    const bSession = h.recordOf(8).sessionId
    h.finish(h.sessions.get(bSession))
    await Promise.all([h.capacityService.syncIssue(REPO, 8), h.capacityService.tick()])
    await new Promise(resolve => setTimeout(resolve, 40))
    await h.capacityService.tick()
    assert.equal(h.prompted.filter(item => item.sessionId === aSession).length, 1, 'no automatic resume for ' + mode)
    assert.equal(h.recordOf(7).sessionId, aSession, 'original association kept')
    assert.equal(h.created.length, 2, 'no replacement session opened')
  })
}
