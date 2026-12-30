import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import { registerExecutionWait } from '../../plugin/dsh-ghost-hive/lib/supervision/handoff.js'
import { dispatchIssueExecution, buildDispatchPrompt } from '../../plugin/dsh-ghost-hive/lib/execution.js'
import { prepareDispatchReuse, prepareSwitchBack } from '../../plugin/dsh-ghost-hive/lib/reuse/executor-reuse.js'

const execFileAsync = promisify(execFile)
const REPO = 'github.com/acme-org/service'
const SPACE = { id: 'space-257', repo: { owner: 'acme-org', repo: 'service', host: 'github.com' } }

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args])
  return stdout.trim()
}

async function initRepo(root, name) {
  const origin = path.join(root, name + '-origin.git')
  const main = path.join(root, name)
  fs.mkdirSync(main, { recursive: true })
  await git(root, ['init', '--bare', origin])
  await git(main, ['init', '-b', 'main'])
  await git(main, ['config', 'user.email', 'test@example.com'])
  await git(main, ['config', 'user.name', 'Test'])
  fs.writeFileSync(path.join(main, 'README.md'), name + '\n')
  await git(main, ['add', 'README.md'])
  await git(main, ['commit', '-m', 'init'])
  await git(main, ['remote', 'add', 'origin', origin])
  await git(main, ['push', '-u', 'origin', 'main'])
  const base = await git(main, ['rev-parse', 'HEAD'])
  const worktrees = []
  for (const [num, branch] of [[257, 'issue/257-a'], [258, 'issue/258-b']]) {
    const wt = path.join(root, `${name}-wt-${num}`)
    await git(main, ['worktree', 'add', '-b', branch, wt, 'main'])
    worktrees.push({ num, branch, wt, base })
  }
  return { main, origin, base, a: worktrees[0], b: worktrees[1] }
}

async function commitFile(cwd, file, text, message = 'work') {
  fs.writeFileSync(path.join(cwd, file), text)
  await git(cwd, ['add', file])
  await git(cwd, ['commit', '-m', message])
  return git(cwd, ['rev-parse', 'HEAD'])
}

function intake(number, repoKey = REPO, url = null) {
  return {
    id: `intake-${repoKey}-${number}`,
    spaceId: SPACE.id,
    owner: 'acme-org',
    repo: repoKey.split('/').at(-1),
    repoKey,
    number,
    url: url ?? `https://github.com/acme-org/service/issues/${number}`,
    issueState: 'OPEN',
    startIntent: { requested: true, source: 'user', at: '2026-12-29T10:00:00.000Z' },
  }
}

async function makeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-switch-257-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const repo = await initRepo(root, 'service')
  const executionStore = openExecutionStore(path.join(root, 'executions.json'))
  const reviewStore = openReviewStore(path.join(root, 'reviews.json'))
  const intakes = [intake(repo.a.num), intake(repo.b.num)]
  const intakeStore = {
    listTakeovers: () => intakes,
    getTakeover: ref => intakes.find(item => item.repoKey === ref.repoKey && item.number === ref.number),
    consumeConfirmationSkip() {},
  }

  const cwd = { value: repo.a.wt, sets: [] }
  const workspaces = new Map()
  let nextWs = 1
  const workspaceRegistry = {
    list: () => [...workspaces.values()].map(item => ({ ...item, sessionIds: [...item.sessionIds] })),
    get: id => {
      const item = workspaces.get(id)
      return item ? { ...item, sessionIds: [...item.sessionIds] } : null
    },
    directoryOf: item => item.path,
    async create(dir, label) {
      const id = 'ws-' + nextWs++
      const row = {
        id,
        path: fs.realpathSync(dir),
        label,
        sessionIds: [],
        async attachSession(sessionId) {
          if (!row.sessionIds.includes(sessionId)) row.sessionIds.push(sessionId)
        },
        async detachSession(sessionId) {
          row.sessionIds = row.sessionIds.filter(id2 => id2 !== sessionId)
        },
      }
      workspaces.set(id, row)
      return row
    },
  }
  const wsA = await workspaceRegistry.create(repo.a.wt, 'Hive · A')
  await wsA.attachSession('session-shared')

  const agent = { id: 'session-shared', session: { id: 'session-shared' }, status: 'idle' }
  const agentMap = new Map([['session-shared', agent]])
  const agents = { get: id => agentMap.get(id) ?? null }
  const workingDirectory = {
    get: () => cwd.value,
    async set(_agent, nextDir) {
      cwd.sets.push(nextDir)
      cwd.value = fs.realpathSync(nextDir)
    },
  }
  const prompts = []
  const createdSessions = []
  const controller = {
    prompts,
    async list() {
      return { items: [{ sessionId: 'session-shared', cwd: cwd.value, parentSessionId: null }] }
    },
    async state({ sessionId }) {
      const q = prompts.filter(p => p.sessionId === sessionId).map(p => ({ id: p.requestId, placement: 'queue' }))
      return { running: false, queue: [], pendingInput: [], lastPromptCount: q.length }
    },
    async events() {
      return { records: [], hasMore: false }
    },
    async resolveAgent(sessionId) {
      return { agent: agents.get(sessionId) ?? null }
    },
    async prompt(args) {
      prompts.push({ ...args, cwdAtPrompt: cwd.value })
      return { accepted: true }
    },
    async create({ workspaceId }) {
      const sessionId = 'session-new-' + (createdSessions.length + 1)
      createdSessions.push({ sessionId, workspaceId })
      const ws = workspaces.get(workspaceId)
      if (ws) await ws.attachSession(sessionId)
      return { sessionId }
    },
  }

  const aAcq = executionStore.acquireSeat({
    space: SPACE,
    intake: intake(repo.a.num),
    slot: { slotId: 'slot-a-1', status: 'granted', spaceId: SPACE.id, issueKey: REPO + '#' + repo.a.num },
  })
  const aId = aAcq.record.id
  const aHead = await commitFile(repo.a.wt, 'a.txt', 'A committed progress\n', 'feat: A initial')
  executionStore.update(aId, next => {
    next.worktreePath = repo.a.wt
    next.branch = repo.a.branch
    next.baseCommit = repo.a.base
    next.status = 'settled'
    next.sessionId = 'session-shared'
    next.originalSessionId = 'session-shared'
    next.sessions = [{
      sessionId: 'session-shared',
      openedAt: '2026-12-29T10:00:00.000Z',
      reason: 'initial',
      replaces: null,
      verifiedAt: '2026-12-29T10:00:01.000Z',
      workspaceId: wsA.id,
    }]
  })
  executionStore.releaseSeat(aId, { reason: 'waiting-external' })

  const workspaceOwnersOf = sessionId =>
    [...workspaces.values()].filter(w => w.sessionIds.includes(sessionId)).map(w => ({ id: w.id, path: w.path }))

  return {
    root, ...repo, aId, aHead, wsA, cwd, workspaces, workspaceRegistry,
    workspaceOwnersOf, agent, agents, workingDirectory, controller, prompts,
    createdSessions, executionStore, intakeStore, reviewStore,
  }
}

function prepareTicketB(f) {
  const bAcq = f.executionStore.acquireSeat({
    space: SPACE,
    intake: intake(f.b.num),
    slot: { slotId: 'slot-b-1', status: 'granted', spaceId: SPACE.id, issueKey: REPO + '#' + f.b.num },
  })
  const bId = bAcq.record.id
  f.executionStore.update(bId, next => {
    next.worktreePath = f.b.wt
    next.branch = f.b.branch
    next.baseCommit = f.b.base
    next.status = 'prepared'
  })
  return bId
}

test('leaves a waiting unfinished ticket A with saved progress, uncommitted ownership and next entry, completes B, then switches back cleanly via dispatchIssueExecution', async t => {
  const f = await makeFixture(t)
  // A is open and registered as waiting on an external dependency (no review yet).
  registerExecutionWait({
    executionStore: f.executionStore,
    sessionId: 'session-shared',
    cwd: f.a.wt,
    condition: '等待上游接口返回契约',
    at: '2026-12-29T10:05:00.000Z',
  })
  // A has uncommitted edits belonging to A.
  fs.writeFileSync(path.join(f.a.wt, 'a.txt'), 'A committed progress\nA draft wip\n')
  fs.writeFileSync(path.join(f.a.wt, 'a-untracked.txt'), 'A untracked note\n')

  const bId = prepareTicketB(f)
  const reuseB = await prepareDispatchReuse({
    space: SPACE,
    intake: intake(f.b.num),
    record: f.executionStore.getById(bId),
    executionStore: f.executionStore,
    reviewStore: f.reviewStore,
    sessionController: f.controller,
    workspaceRegistry: f.workspaceRegistry,
    agents: f.agents,
    workingDirectory: f.workingDirectory,
    openNewSession: null,
    signal: AbortSignal.timeout(5000),
  })
  assert.equal(reuseB.action, 'reuse', 'waiting A with owned uncommitted edits can be paused for B in a separate worktree')
  assert.equal(reuseB.sessionId, 'session-shared')
  assert.equal(fs.realpathSync(f.cwd.value), fs.realpathSync(f.b.wt))
  assert.deepEqual(f.workspaceOwnersOf('session-shared').map(w => w.path), [fs.realpathSync(f.b.wt)])

  // Checkpoint saved on A before moving away.
  const pausedA = f.executionStore.getById(f.aId)
  assert.equal(pausedA.switchCheckpoint?.active, true)
  assert.equal(pausedA.switchCheckpoint.sessionId, 'session-shared')
  assert.equal(pausedA.switchCheckpoint.toIssueKey, REPO + '#' + f.b.num)
  assert.equal(pausedA.switchCheckpoint.progress.head, f.aHead)
  assert.equal(pausedA.switchCheckpoint.progress.branch, f.a.branch)
  assert.equal(pausedA.switchCheckpoint.progress.registeredWait?.condition, '等待上游接口返回契约')
  assert.equal(pausedA.switchCheckpoint.uncommitted.clean, false)
  assert.equal(pausedA.switchCheckpoint.uncommitted.ownerIssueKey, REPO + '#' + f.a.num)
  assert.equal(pausedA.switchCheckpoint.uncommitted.ownerSessionId, 'session-shared')
  assert.equal(pausedA.switchCheckpoint.uncommitted.head, f.aHead)
  assert.ok(pausedA.switchCheckpoint.uncommitted.files.some(line => line.includes('a.txt')))
  assert.ok(pausedA.switchCheckpoint.uncommitted.files.some(line => line.includes('a-untracked.txt')))
  assert.ok(typeof pausedA.switchCheckpoint.uncommitted.digest === 'string' && pausedA.switchCheckpoint.uncommitted.digest.length === 64)
  assert.equal(pausedA.switchCheckpoint.nextEntry.issueKey, REPO + '#' + f.a.num)
  assert.equal(pausedA.switchCheckpoint.nextEntry.worktreePath, fs.realpathSync(f.a.wt))
  assert.equal(pausedA.switchCheckpoint.nextEntry.branch, f.a.branch)
  assert.equal(pausedA.switchCheckpoint.nextEntry.head, f.aHead)

  // Complete ticket B cleanly in B's own worktree.
  const bHead = await commitFile(f.b.wt, 'b.txt', 'B finished\n', 'feat: B done')
  f.executionStore.update(bId, next => { next.status = 'settled' })
  f.executionStore.releaseSeat(bId, { reason: 'settled' })

  // Switch back to unfinished A via dispatchIssueExecution (no review required).
  await dispatchIssueExecution({
    space: SPACE,
    intake: intake(f.a.num),
    slot: { slotId: 'slot-a-2', status: 'granted', spaceId: SPACE.id, issueKey: REPO + '#' + f.a.num },
    intakeStore: f.intakeStore,
    worktreeStore: null,
    executionStore: f.executionStore,
    reviewStore: f.reviewStore,
    sessionController: f.controller,
    workspaceRegistry: f.workspaceRegistry,
    agents: f.agents,
    subagents: null,
    jobs: null,
    workingDirectory: f.workingDirectory,
    deliveryId: 'resume-a-after-b',
    instruction: '上游接口已返回，继续完成 A。',
    originalSessionId: 'session-shared',
    signal: AbortSignal.timeout(5000),
    prepareWorktree: async () => ({ record: { id: 'wt-a', path: f.a.wt, branch: f.a.branch, baseCommit: f.a.base } }),
  })

  // Session, cwd, workspace ownership, uncommitted edits, and B candidate all match cleanly.
  assert.equal(fs.realpathSync(f.cwd.value), fs.realpathSync(f.a.wt))
  assert.deepEqual(f.workspaceOwnersOf('session-shared'), [{ id: f.wsA.id, path: fs.realpathSync(f.a.wt) }])
  assert.equal(await git(f.a.wt, ['rev-parse', 'HEAD']), f.aHead)
  assert.equal(await git(f.b.wt, ['rev-parse', 'HEAD']), bHead)
  assert.equal(fs.readFileSync(path.join(f.a.wt, 'a.txt'), 'utf8'), 'A committed progress\nA draft wip\n')
  assert.equal(fs.readFileSync(path.join(f.a.wt, 'a-untracked.txt'), 'utf8'), 'A untracked note\n')

  const resumedA = f.executionStore.getById(f.aId)
  assert.equal(resumedA.sessionId, 'session-shared')
  assert.equal(resumedA.switchCheckpoint?.active, false)
  assert.ok(resumedA.switchCheckpoint?.resumedAt)
  assert.equal(resumedA.lastReuse?.action, 'switch-back')
  assert.equal(resumedA.lastReuse?.fromIssueKey, REPO + '#' + f.b.num)
  assert.equal(resumedA.lastReuse?.fromHead, bHead)
  assert.equal(resumedA.lastReuse?.toHead, f.aHead)

  // Prompt delivered into A's worktree carries context boundary + saved checkpoint without B leakage.
  assert.equal(f.prompts.length, 1)
  assert.equal(fs.realpathSync(f.prompts[0].cwdAtPrompt), fs.realpathSync(f.a.wt))
  const text = f.prompts[0].content[0].text
  assert.match(text, /acme-org\/service#257/)
  assert.match(text, /复用会话上下文边界/)
  assert.match(text, /暂离前现场恢复/)
  assert.match(text, /a-untracked\.txt/)
  assert.match(text, /等待上游接口返回契约/)
  assert.doesNotMatch(text, /B finished/)
})

test('refuses to switch back when parked ticket B is still busy or dirty, preserving original scenes', async t => {
  for (const mode of ['b-busy', 'b-dirty']) {
    await t.test(mode, async t2 => {
      const f = await makeFixture(t2)
      registerExecutionWait({
        executionStore: f.executionStore,
        sessionId: 'session-shared',
        cwd: f.a.wt,
        condition: '等待外部结果',
        at: '2026-12-29T10:05:00.000Z',
      })
      const bId = prepareTicketB(f)
      const reuseB = await prepareDispatchReuse({
        space: SPACE,
        intake: intake(f.b.num),
        record: f.executionStore.getById(bId),
        executionStore: f.executionStore,
        reviewStore: f.reviewStore,
        sessionController: f.controller,
        workspaceRegistry: f.workspaceRegistry,
        agents: f.agents,
        workingDirectory: f.workingDirectory,
        signal: AbortSignal.timeout(5000),
      })
      assert.equal(reuseB.action, 'reuse')
      if (mode === 'b-dirty') {
        fs.writeFileSync(path.join(f.b.wt, 'b-wip.txt'), 'B unsaved work\n')
        f.executionStore.update(bId, next => { next.status = 'settled' })
        f.executionStore.releaseSeat(bId, { reason: 'settled' })
      }
      const outcome = await prepareSwitchBack({
        executionId: f.aId,
        executionStore: f.executionStore,
        reviewStore: f.reviewStore,
        sessionController: f.controller,
        workspaceRegistry: f.workspaceRegistry,
        agents: f.agents,
        workingDirectory: f.workingDirectory,
        signal: AbortSignal.timeout(5000),
      })
      assert.equal(outcome.action, 'wait')
      assert.equal(outcome.reason, mode === 'b-busy' ? 'session-busy' : 'parked-worktree-dirty')
      assert.equal(fs.realpathSync(f.cwd.value), fs.realpathSync(f.b.wt), 'session stays in B')
      assert.deepEqual(f.workspaceOwnersOf('session-shared').map(w => w.path), [fs.realpathSync(f.b.wt)])
      assert.equal(f.executionStore.getById(f.aId).switchCheckpoint?.active, true)
      if (mode === 'b-dirty') {
        assert.equal(fs.readFileSync(path.join(f.b.wt, 'b-wip.txt'), 'utf8'), 'B unsaved work\n')
      }
    })
  }
})

test('refuses to switch back when target A drifted (uncommitted content modified, branch changed, or candidate changed), keeping session in B', async t => {
  for (const [label, mutate, expectedReason] of [
    ['uncommitted-content-drift', async f => { fs.writeFileSync(path.join(f.a.wt, 'a.txt'), 'A committed progress\nTAMPERED\n') }, 'target-uncommitted-drift'],
    ['extra-dirty-file', async f => { fs.writeFileSync(path.join(f.a.wt, 'unexpected.txt'), 'unexpected\n') }, 'target-uncommitted-drift'],
    ['branch-drift', async f => { await git(f.a.wt, ['checkout', '-b', 'issue/wrong-257']) }, 'target-branch-mismatch'],
    ['head-drift', async f => { await commitFile(f.a.wt, 'a.txt', 'A committed progress\nMOVED\n', 'drift') }, 'target-head-mismatch'],
  ]) {
    await t.test(label, async t2 => {
      const f = await makeFixture(t2)
      registerExecutionWait({
        executionStore: f.executionStore,
        sessionId: 'session-shared',
        cwd: f.a.wt,
        condition: '等待外部审批',
        at: '2026-12-29T10:05:00.000Z',
      })
      fs.writeFileSync(path.join(f.a.wt, 'a.txt'), 'A committed progress\nA saved draft\n')
      const bId = prepareTicketB(f)
      const reuseB = await prepareDispatchReuse({
        space: SPACE,
        intake: intake(f.b.num),
        record: f.executionStore.getById(bId),
        executionStore: f.executionStore,
        reviewStore: f.reviewStore,
        sessionController: f.controller,
        workspaceRegistry: f.workspaceRegistry,
        agents: f.agents,
        workingDirectory: f.workingDirectory,
        signal: AbortSignal.timeout(5000),
      })
      assert.equal(reuseB.action, 'reuse')
      await commitFile(f.b.wt, 'b.txt', 'B done\n')
      f.executionStore.update(bId, next => { next.status = 'settled' })
      f.executionStore.releaseSeat(bId, { reason: 'settled' })

      await mutate(f)
      const outcome = await prepareSwitchBack({
        executionId: f.aId,
        executionStore: f.executionStore,
        reviewStore: f.reviewStore,
        sessionController: f.controller,
        workspaceRegistry: f.workspaceRegistry,
        agents: f.agents,
        workingDirectory: f.workingDirectory,
        signal: AbortSignal.timeout(5000),
      })
      assert.equal(outcome.action, 'wait')
      assert.equal(outcome.reason, expectedReason)
      assert.equal(fs.realpathSync(f.cwd.value), fs.realpathSync(f.b.wt), 'session remains safely parked in B')
      assert.deepEqual(f.workspaceOwnersOf('session-shared').map(w => w.path), [fs.realpathSync(f.b.wt)])
      assert.equal(f.executionStore.getById(f.aId).switchCheckpoint?.active, true)
      assert.equal(f.createdSessions.length, 0, 'never opens a new session on drifted target A')
    })
  }
})

test('rolls back A switch checkpoint when moving session from A to B fails', async t => {
  const f = await makeFixture(t)
  registerExecutionWait({
    executionStore: f.executionStore,
    sessionId: 'session-shared',
    cwd: f.a.wt,
    condition: '等待设备',
    at: '2026-12-29T10:05:00.000Z',
  })
  fs.writeFileSync(path.join(f.a.wt, 'a.txt'), 'A committed progress\nA wip\n')
  const origSet = f.workingDirectory.set
  f.workingDirectory.set = async () => { throw new Error('disk-full') }
  const bId = prepareTicketB(f)
  const reuseB = await prepareDispatchReuse({
    space: SPACE,
    intake: intake(f.b.num),
    record: f.executionStore.getById(bId),
    executionStore: f.executionStore,
    reviewStore: f.reviewStore,
    sessionController: f.controller,
    workspaceRegistry: f.workspaceRegistry,
    agents: f.agents,
    workingDirectory: f.workingDirectory,
    signal: AbortSignal.timeout(5000),
  })
  f.workingDirectory.set = origSet
  assert.equal(reuseB.action, 'fallback')
  assert.equal(reuseB.reason, 'cwd-switch-failed')
  assert.equal(reuseB.restored, true)
  assert.equal(fs.realpathSync(f.cwd.value), fs.realpathSync(f.a.wt))
  assert.deepEqual(f.workspaceOwnersOf('session-shared'), [{ id: f.wsA.id, path: fs.realpathSync(f.a.wt) }])
  assert.equal(f.executionStore.getById(f.aId).switchCheckpoint ?? null, null, 'rolled-back switch leaves no stale active checkpoint')
})

test('dispatchIssueExecution rejects switching back while B is busy, releases only A undelivered seat, and preserves B', async t => {
  const f = await makeFixture(t)
  registerExecutionWait({
    executionStore: f.executionStore,
    sessionId: 'session-shared',
    cwd: f.a.wt,
    condition: '等待外部条件',
    at: '2026-12-29T10:05:00.000Z',
  })
  const bId = prepareTicketB(f)
  const reuseB = await prepareDispatchReuse({
    space: SPACE,
    intake: intake(f.b.num),
    record: f.executionStore.getById(bId),
    executionStore: f.executionStore,
    reviewStore: f.reviewStore,
    sessionController: f.controller,
    workspaceRegistry: f.workspaceRegistry,
    agents: f.agents,
    workingDirectory: f.workingDirectory,
    signal: AbortSignal.timeout(5000),
  })
  assert.equal(reuseB.action, 'reuse')
  await assert.rejects(
    () => dispatchIssueExecution({
      space: SPACE,
      intake: intake(f.a.num),
      slot: { slotId: 'slot-a-busy', status: 'granted', spaceId: SPACE.id, issueKey: REPO + '#' + f.a.num },
      intakeStore: f.intakeStore,
      worktreeStore: null,
      executionStore: f.executionStore,
      reviewStore: f.reviewStore,
      sessionController: f.controller,
      workspaceRegistry: f.workspaceRegistry,
      agents: f.agents,
      subagents: null,
      jobs: null,
      workingDirectory: f.workingDirectory,
      deliveryId: 'resume-a-while-b-busy',
      instruction: '切回 A',
      originalSessionId: 'session-shared',
      signal: AbortSignal.timeout(5000),
      prepareWorktree: async () => ({ record: { id: 'wt-a', path: f.a.wt, branch: f.a.branch, baseCommit: f.a.base } }),
    }),
    err => err.code === 'SESSION_SWITCH_UNSAFE' && err.reason === 'session-busy',
  )
  assert.equal(f.prompts.length, 0)
  assert.equal(fs.realpathSync(f.cwd.value), fs.realpathSync(f.b.wt))
  assert.deepEqual(f.workspaceOwnersOf('session-shared').map(w => w.path), [fs.realpathSync(f.b.wt)])
  assert.equal(f.executionStore.getById(f.aId).seats.at(-1).status, 'released')
  assert.equal(f.executionStore.getById(f.aId).seats.at(-1).releaseReason, 'session-switch-unsafe')
  assert.equal(f.executionStore.getById(f.aId).switchCheckpoint?.active, true)
  assert.equal(f.executionStore.getById(bId).seats.at(-1).status, 'held')
})

test('buildDispatchPrompt renders saved switch-back checkpoint without inheriting prior ticket claims', () => {
  const prompt = buildDispatchPrompt({
    record: {
      issueKey: REPO + '#257',
      dispatchId: 'd-257',
      worktreePath: '/tmp/wt-a',
      branch: 'issue/257-a',
      spaceId: SPACE.id,
      lastReuse: {
        action: 'switch-back',
        fromIssueKey: REPO + '#258',
        restoredCheckpoint: {
          switchedAt: '2026-12-29T10:06:00.000Z',
          progress: { status: 'settled', branch: 'issue/257-a', head: 'aaaa1111bbbb2222', registeredWait: { condition: '等待上游接口' } },
          uncommitted: { clean: false, ownerIssueKey: REPO + '#257', files: [' M a.txt', '?? a-untracked.txt'] },
          nextEntry: { issueKey: REPO + '#257', worktreePath: '/tmp/wt-a', branch: 'issue/257-a', originalUrl: 'https://github.com/acme-org/service/issues/257' },
        },
      },
    },
    deliveryId: 'resume-a',
    instruction: '继续完成 A',
    intake: intake(257),
  })
  assert.match(prompt, /暂离前现场恢复/)
  assert.match(prompt, /等待上游接口/)
  assert.match(prompt, /a-untracked\.txt/)
  assert.match(prompt, /acme-org\/service\/issues\/257/)
})
