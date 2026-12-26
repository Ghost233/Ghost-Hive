import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { assertStandaloneScene, assertStandaloneSceneSync, assertStandaloneRecoveryCaller } from '../../plugin/dsh-ghost-hive/lib/standalone/index.js'
import { executeProgressQuery } from '../../plugin/dsh-ghost-hive/lib/intake.js'
import { dispatchIssueExecution } from '../../plugin/dsh-ghost-hive/lib/execution.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { createCapacityService } from '../../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { recoverIssueExecution } from '../../plugin/dsh-ghost-hive/lib/recovery.js'
import { allSpaceRepos, repositoryKey } from '../../plugin/dsh-ghost-hive/lib/multi-repo.js'

const BIZ_KEY = 'github.com/acme-org/alpha'
const COORD_KEY = 'github.com/acme-org/coord'

function tempRoot(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hive138-scene-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}
function git(cwd, args) { return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim() }
function initRepo(dir, name) {
  fs.mkdirSync(dir, { recursive: true })
  git(dir, ['init', '-b', 'dev'])
  git(dir, ['config', 'user.email', 'hive@example.test'])
  git(dir, ['config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(dir, 'README.md'), '# ' + name + '\n')
  git(dir, ['add', '.'])
  git(dir, ['commit', '-m', 'initial'])
  git(dir, ['remote', 'add', 'origin', `https://github.com/acme-org/${name}.git`])
}
function makeAgent(id, cwd, text = '查看进度', { open = true } = {}) {
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
    ...(open ? [] : [{ type: 'turn/end', seq: 3, data: { turn: 1, reason: 'completed' } }]),
  ]
  return { session: { id, header: { id, cwd }, readEvents: async () => events } }
}
function makeFixture(t) {
  const root = tempRoot(t)
  const coordDir = path.join(root, 'coord')
  const bizDir = path.join(root, 'alpha')
  const wtDir = path.join(root, 'wt-alpha-42')
  initRepo(coordDir, 'coord')
  initRepo(bizDir, 'alpha')
  git(bizDir, ['worktree', 'add', '-b', 'issue/42', wtDir, 'dev'])
  const coordinationRepo = { workspaceId: 'ws-coord', workspacePath: coordDir, remote: { name: 'origin', url: 'https://github.com/acme-org/coord.git', host: 'github.com', owner: 'acme-org', repo: 'coord' }, owner: { id: 'owner-coord', sessionId: 'session-main' } }
  const bizRepo = { workspaceId: 'ws-biz', workspacePath: bizDir, remote: { name: 'origin', url: 'https://github.com/acme-org/alpha.git', host: 'github.com', owner: 'acme-org', repo: 'alpha' }, owner: { id: 'owner-biz', sessionId: 'session-owner', role: 'repo-owner' } }
  const space = { id: 'space-1', name: 'Multi', multiRepoMode: true, coordinationRepo, businessRepos: [bizRepo], repo: bizRepo, lifecycle: { state: 'active' } }
  const intake = {
    id: 'intake-biz-42', spaceId: space.id, repoKey: BIZ_KEY, host: 'github.com', owner: 'acme-org', repo: 'alpha', number: 42,
    url: 'https://github.com/acme-org/alpha/issues/42', title: 'Standalone recovery', issueState: 'OPEN',
    takeover: { state: 'taken-over', sessionId: 'session-origin' },
    startIntent: { requested: true, sessionId: 'session-origin' },
    queue: { ready: true },
    standalone: {
      version: 1, kind: 'business-repo-standalone', workspaceId: 'ws-biz', repoKey: BIZ_KEY,
      ownerId: 'owner-biz', ownerSessionId: 'session-owner', managerRole: 'repo-owner',
      initiatedBy: { kind: 'ordinary-main', sessionId: 'session-origin', workspaceId: 'ws-biz' },
      createdAt: '2026-12-26T00:00:00.000Z',
    },
  }
  const rows = new Map([
    ['ws-coord', { id: 'ws-coord', path: coordDir, sessionIds: ['session-main'] }],
    ['ws-biz', { id: 'ws-biz', path: bizDir, sessionIds: ['session-owner', 'session-origin'] }],
    ['ws-wt', { id: 'ws-wt', path: wtDir, sessionIds: ['session-exec'] }],
  ])
  const registry = {
    get: id => rows.get(id), list: () => [...rows.values()],
    create: async (dir, title) => {
      const id = 'ws-' + (rows.size + 1)
      const row = { id, path: dir, title, sessionIds: [] }
      rows.set(id, row)
      return row
    },
  }
  const execution = { spaceId: space.id, repoKey: BIZ_KEY, number: 42, sessionId: 'session-exec', worktreePath: wtDir, sessions: [{ sessionId: 'session-exec', workspaceId: 'ws-wt' }] }
  return { root, coordDir, bizDir, wtDir, space, coordinationRepo, bizRepo, intake, registry, execution }
}

test('standalone recovery refuses another branch in the same registered worktree', async t => {
  const f = makeFixture(t)
  const args = { space: f.space, intake: f.intake, execution: { ...f.execution, branch: 'issue/42' }, workspaceRegistry: f.registry }
  git(f.wtDir, ['switch', '-c', 'issue/other'])
  await assert.rejects(assertStandaloneScene(args), { code: 'STANDALONE_WORKTREE_MISMATCH' })
  assert.throws(() => assertStandaloneSceneSync(args), { code: 'STANDALONE_WORKTREE_MISMATCH' })
})

test('standalone scene verifies business workspace, bound remote and registered worktree', async (t) => {
  const f = makeFixture(t)
  const scene = await assertStandaloneScene({ space: f.space, intake: f.intake, execution: f.execution, workspaceRegistry: f.registry })
  assert.equal(scene.ok, true)
  assert.equal(scene.repoPath, fs.realpathSync(f.bizDir))
  assert.equal(scene.worktree.verified, true)
  assert.equal(assertStandaloneSceneSync({ space: f.space, intake: f.intake, execution: f.execution, workspaceRegistry: f.registry }).ok, true)

  const wrongUrl = `https://github.com/acme-org/coord.git`
  git(f.bizDir, ['remote', 'set-url', 'origin', wrongUrl])
  await assert.rejects(assertStandaloneScene({ space: f.space, intake: f.intake, execution: f.execution, workspaceRegistry: f.registry }), error => error.code === 'STANDALONE_REMOTE_MISMATCH')
  assert.throws(() => assertStandaloneSceneSync({ space: f.space, intake: f.intake, execution: f.execution, workspaceRegistry: f.registry }), error => error.code === 'STANDALONE_REMOTE_MISMATCH')
  git(f.bizDir, ['remote', 'set-url', 'origin', 'https://github.com/acme-org/alpha.git'])

  await assert.rejects(assertStandaloneScene({ space: f.space, intake: f.intake, execution: { ...f.execution, worktreePath: f.coordDir }, workspaceRegistry: f.registry }), error => error.code === 'STANDALONE_WORKTREE_MISMATCH')

  const moved = { ...f.space, businessRepos: [{ ...f.bizRepo, workspacePath: f.coordDir }] }
  await assert.rejects(assertStandaloneScene({ space: moved, intake: f.intake, execution: f.execution, workspaceRegistry: f.registry }), error => error.code === 'STANDALONE_WORKSPACE_MISMATCH')

  const paused = { ...f.space, lifecycle: { state: 'paused' } }
  await assert.rejects(assertStandaloneScene({ space: paused, intake: f.intake, execution: f.execution, workspaceRegistry: f.registry }), error => error.code === 'STANDALONE_SPACE_NOT_ACTIVE')
})

test('standalone recovery caller accepts only business owner/origin or current worktree execution, never coordinationRepo manager', async (t) => {
  const f = makeFixture(t)
  const call = agent => assertStandaloneRecoveryCaller({ listSpaces: () => [f.space], workspaceRegistry: f.registry, agent, existing: f.intake, execution: f.execution })
  assert.equal(call(makeAgent('session-owner', f.bizDir)).role, 'repo-owner')
  assert.equal(call(makeAgent('session-origin', f.bizDir)).role, 'origin-initiator')
  assert.equal(call(makeAgent('session-exec', f.wtDir)).role, 'execution-session')
  assert.throws(() => call(makeAgent('session-main', f.coordDir)), error => error.code === 'REPO_ACCESS_DENIED')
  assert.throws(() => call(makeAgent('session-owner', f.coordDir)), error => error.code === 'REPO_ACCESS_DENIED')
  assert.throws(() => call(makeAgent('session-exec', f.bizDir)), error => error.code === 'STANDALONE_WORKTREE_MISMATCH')
  assert.throws(() => assertStandaloneRecoveryCaller({ listSpaces: () => [{ ...f.space, lifecycle: { state: 'archived' } }], workspaceRegistry: f.registry, agent: makeAgent('session-owner', f.bizDir), existing: f.intake, execution: f.execution }), error => error.code === 'STANDALONE_SPACE_NOT_ACTIVE')
})

test('standalone progress query: coordinator denied, remote mismatch denied, offline needs current open turn, zero writes on refusal', async (t) => {
  const f = makeFixture(t)
  let writes = 0
  let reconnects = 0
  const intakeStore = { getTakeover: () => f.intake, recordProgressQuery: () => { writes += 1; return { record: f.intake } } }
  const offline = { reconnect: async () => { reconnects += 1; return { state: 'wait', outcome: { blocked: true, note: 'x' }, notes: [] } } }
  const readIssue = async () => ({ number: 42, title: 't', body: '- [ ] a', state: 'OPEN' })
  const common = { listSpaces: () => [f.space], workspaceRegistry: f.registry, intakeStore, executionStore: null, reference: 'acme-org/alpha#42', readIssue, offline }
  await assert.rejects(executeProgressQuery({ ...common, agent: makeAgent('session-main', f.coordDir, '核对 acme-org/alpha#42 的离线现场') }), error => error.code === 'REPO_ACCESS_DENIED')
  assert.equal(writes, 0)
  assert.equal(reconnects, 0)

  const closed = makeAgent('session-owner', f.bizDir, '核对 acme-org/alpha#42 的离线现场', { open: false })
  await assert.rejects(executeProgressQuery({ ...common, agent: closed }), error => error.code === 'CURRENT_USER_TURN_REQUIRED')
  assert.equal(writes, 0)
  assert.equal(reconnects, 0)

  const opened = makeAgent('session-owner', f.bizDir, '核对 acme-org/alpha#42 的离线现场')
  const reconciled = await executeProgressQuery({ ...common, agent: opened })
  assert.equal(reconciled.offlineReconcile.blocked, true)
  assert.equal(reconnects, 1)
  assert.equal(writes, 0)

  git(f.bizDir, ['remote', 'set-url', 'origin', 'https://github.com/acme-org/coord.git'])
  await assert.rejects(executeProgressQuery({ ...common, agent: makeAgent('session-owner', f.bizDir, '查看进度') }), error => error.code === 'STANDALONE_REMOTE_MISMATCH')
  assert.equal(writes, 0)
})

test('standalone dispatch with original session lock refuses to send while original execution is still running', async (t) => {
  const f = makeFixture(t)
  const executionStore = openExecutionStore(path.join(f.root, 'executions.json'))
  const slot = { slotId: 'slot-1', status: 'granted', spaceId: f.space.id, issueKey: BIZ_KEY + '#42' }
  const { record } = executionStore.acquireSeat({ space: f.space, intake: f.intake, slot })
  executionStore.update(record.id, next => {
    next.sessionId = 'session-exec'
    next.originalSessionId = 'session-exec'
    next.worktreePath = f.wtDir
    next.sessions = [{ sessionId: 'session-exec', openedAt: new Date().toISOString(), reason: 'initial', replaces: null, verifiedAt: null, workspaceId: 'ws-wt' }]
    next.deliveries = [{ id: 'hive-old-1', sessionId: 'session-exec', status: 'observed', userSeq: 1, endSeq: 2, endKind: 'completed' }]
  })
  executionStore.releaseSeat(record.id, { reason: 'test-settled' })
  let prompts = 0
  const sessionController = {
    state: async () => ({ running: true, pendingInput: [], queue: [] }),
    events: async () => { throw new Error('must not reach prompt while running') },
    list: async () => ({ items: [{ sessionId: 'session-exec', cwd: f.wtDir }] }),
    prompt: async () => { prompts += 1 },
    create: async () => { throw new Error('must not create a replacement') },
  }
  await assert.rejects(dispatchIssueExecution({
    space: f.space, intake: f.intake, slot, worktreeStore: null, executionStore, sessionController,
    workspaceRegistry: f.registry, agents: null, subagents: null, jobs: null,
    deliveryId: 'hive-resume-42-1', instruction: 'continue', originalSessionId: 'session-exec',
  }), error => error.code === 'ORIGINAL_EXECUTION_ACTIVE')
  assert.equal(prompts, 0)
})
function seedPriorExecution(f, { deliveries = null, manualGate = undefined, holdSeat = false } = {}) {
  const executionStore = openExecutionStore(path.join(f.root, 'executions-' + Math.random().toString(36).slice(2) + '.json'))
  const slot = { slotId: 'slot-seed-1', status: 'granted', spaceId: f.space.id, issueKey: BIZ_KEY + '#42' }
  const { record } = executionStore.acquireSeat({ space: f.space, intake: f.intake, slot })
  const baseCommit = git(f.wtDir, ['rev-parse', 'HEAD'])
  const priorDeliveries = deliveries ?? [{ id: 'hive-old-1', sessionId: 'session-exec', status: 'observed', userSeq: 1, endSeq: 2, endKind: 'completed' }]
  executionStore.update(record.id, next => {
    next.sessionId = 'session-exec'
    next.originalSessionId = 'session-exec'
    next.worktreePath = f.wtDir
    next.branch = 'issue/42'
    next.baseCommit = baseCommit
    next.status = 'dispatched'
    next.sessions = [{ sessionId: 'session-exec', openedAt: new Date().toISOString(), reason: 'initial', replaces: null, verifiedAt: null, workspaceId: 'ws-wt' }]
    next.deliveries = priorDeliveries
    if (manualGate !== undefined) next.manualGate = manualGate
  })
  if (!holdSeat) executionStore.releaseSeat(record.id, { reason: 'test-settled' })
  return { executionStore, slot }
}

test('standalone capacity backfill skips before readIssue or seat acquisition on manual gate, unsettled delivery, pendingInput or non-empty queue', async (t) => {
  const bodyText = '## 验收标准\n- [x] 已完成的一项\n- [ ] 尚未完成的一项'
  const cases = [
    { label: 'queue', state: { running: false, pendingInput: [], queue: [{ requestId: 'queued-99' }] }, pattern: /排队请求/ },
    { label: 'pendingInput', state: { running: false, pendingInput: ['ask-1'], queue: [] }, pattern: /等待回答|待用户答复/, allowScreenSkip: true },
    { label: 'manualGate', manualGate: { active: true, reason: 'user-stop' }, state: { running: false, pendingInput: [], queue: [] }, pattern: /manual-held|人工停止/, allowScreenSkip: true },
    { label: 'unsettled', deliveries: [{ id: 'hive-old-1', sessionId: 'session-exec', status: 'observed', userSeq: 1, endSeq: 2, endKind: 'completed' }, { id: 'hive-live-2', sessionId: 'session-exec', status: 'requested', userSeq: null, endSeq: null }], state: { running: false, pendingInput: [], queue: [] }, pattern: /未闭合投递/ },
  ]
  for (const item of cases) {
    await t.test(item.label, async st => {
      const f = makeFixture(st)
      const intake = { ...f.intake, bodyExcerpt: bodyText, bodyTruncated: false }
      const seeded = seedPriorExecution(f, { deliveries: item.deliveries, manualGate: item.manualGate })
      fs.writeFileSync(path.join(f.wtDir, 'progress.txt'), item.label + '\n')
      git(f.wtDir, ['add', '.'])
      git(f.wtDir, ['commit', '-m', 'progress ' + item.label])
      let readIssueHits = 0
      let prompts = 0
      const sessionController = {
        state: async () => item.state,
        list: async () => ({ items: [{ sessionId: 'session-exec', cwd: f.wtDir }] }),
        events: async () => ({ records: [], hasMore: false }),
        prompt: async () => { prompts += 1; return { accepted: true } },
        create: async () => { throw new Error('must not create a replacement session') },
      }
      const ctx = {
        get: name => ({ sessionController, workspaceRegistry: f.registry, agents: { get: () => ({ status: 'idle' }) }, subagents: { waitForTreeWork: async () => false }, jobs: null })[name] ?? null,
        on: () => {},
      }
      const { capacityBackfill } = createCapacityService(ctx, {
        multiRepo: { allSpaceRepos, repositoryKey },
        store: { getSpace: () => f.space },
        intakeStore: { listTakeovers: () => [structuredClone(intake)] },
        executionStore: seeded.executionStore,
        worktreeStore: null,
        nativeServices: () => ({ sessionController, agents: { get: () => ({ status: 'idle' }) }, subagents: { waitForTreeWork: async () => false }, jobs: null }),
      }, {
        capacity: 5,
        capacityExecutionStore: seeded.executionStore,
        capacityResolveSpace: () => f.space,
        capacityReadIssue: async () => { readIssueHits += 1; return { state: 'OPEN', body: bodyText, bodyTruncated: false } },
        capacityResumeScreenEvidence: () => ({ headCommit: git(f.wtDir, ['rev-parse', 'HEAD']), issueState: 'OPEN', body: bodyText }),
      })
      assert.ok(capacityBackfill)
      const result = await capacityBackfill.tick()
      const entryResult = result.results.find(entry => entry.issueKey === BIZ_KEY + '#42')
      if (entryResult) {
        assert.equal(entryResult.ok, false, 'active/held original execution must not start a resume: ' + JSON.stringify(entryResult))
        assert.match(entryResult.error, item.pattern)
      } else {
        assert.equal(item.allowScreenSkip, true, 'unexpected early screen skip for ' + item.label + ': ' + JSON.stringify(result))
      }
      assert.equal(readIssueHits, 0, 'must skip before GitHub/readIssue')
      assert.equal(prompts, 0, 'must not send any prompt')
      assert.equal(seeded.executionStore.getByIssue(f.intake.repoKey, 42).seats.at(-1).status, 'released', 'must not hold or grant a new seat')
    })
  }
})

test('standalone dispatch without explicit originalSessionId still refuses a running prior session and never prompts again', async (t) => {
  const f = makeFixture(t)
  const { executionStore } = seedPriorExecution(f)
  let prompts = 0
  let beforePromptHits = 0
  const sessionController = {
    state: async () => ({ running: true, pendingInput: [], queue: [] }),
    list: async () => ({ items: [{ sessionId: 'session-exec', cwd: f.wtDir }] }),
    events: async () => ({ records: [{ seq: 1, type: 'turn/start', data: { turn: 1 } }, { seq: 2, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'old' }] } }], hasMore: false }),
    prompt: async () => { prompts += 1; return { accepted: true } },
    create: async () => { throw new Error('must not create a new session') },
  }
  const workspace = f.registry.get('ws-wt')
  workspace.attachSession = async id => { if (!workspace.sessionIds.includes(id)) workspace.sessionIds.push(id) }
  await assert.rejects(dispatchIssueExecution({
    space: f.space, intake: f.intake,
    slot: { slotId: 'slot-redispatch-default', status: 'granted', spaceId: f.space.id, issueKey: BIZ_KEY + '#42' },
    worktreeStore: null, executionStore, sessionController, workspaceRegistry: f.registry, agents: null, subagents: null, jobs: null,
    deliveryId: 'hive-attempt-omitted-original', instruction: 'continue', originalSessionId: null,
    prepareWorktree: async () => ({ record: { id: 'wt-1', path: f.wtDir, branch: 'issue/42', baseCommit: git(f.wtDir, ['rev-parse', 'HEAD']) } }),
    beforePrompt: async () => { beforePromptHits += 1 },
  }), error => error.code === 'ORIGINAL_EXECUTION_ACTIVE')
  assert.equal(beforePromptHits, 0, 'must stop before prompt pipeline even when originalSessionId is omitted')
  assert.equal(prompts, 0)
})

test('standalone recovery redispatch refuses while native pendingInput is non-empty', async (t) => {
  const f = makeFixture(t)
  const { executionStore } = seedPriorExecution(f, { deliveries: [], holdSeat: true })
  const before = executionStore.getByIssue(f.intake.repoKey, 42)
  let prompts = 0
  const sessionController = {
    state: async () => ({ running: false, pendingInput: ['question-1'], queue: [] }),
    list: async () => ({ items: [{ sessionId: 'session-exec', cwd: f.wtDir }] }),
    events: async () => ({ records: [{ seq: 1, type: 'turn/start', data: { turn: 1 } }, { seq: 2, type: 'turn/end', data: { turn: 1, reason: 'completed' } }], hasMore: false }),
    prompt: async () => { prompts += 1; return { accepted: true } },
    cancel: async () => {},
  }
  await assert.rejects(recoverIssueExecution({
    repoKey: f.intake.repoKey, number: 42, action: 'redispatch',
    executionStore, sessionController, agents: null, subagents: null, jobs: null,
    intakeStore: { getTakeover: () => f.intake, listTakeovers: () => [f.intake] },
    resolveSpace: () => f.space, workspaceRegistry: f.registry,
  }), error => error.code === 'RECOVERY_STATE_MISMATCH' || error.code === 'RECOVERY_EXECUTION_PENDING')
  assert.equal(prompts, 0)
  const after = executionStore.getByIssue(f.intake.repoKey, 42)
  assert.equal(after.seats.length, before.seats.length)
  assert.equal(after.seats.at(-1).status, 'held')
  assert.deepEqual(after.deliveries, before.deliveries)
})
