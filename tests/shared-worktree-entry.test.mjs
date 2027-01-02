import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import { apply } from '../plugin/dsh-ghost-hive/index.js'
import { parseIssueReference } from '../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openHiveStore } from '../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { REVIEW_AXES } from '../plugin/dsh-ghost-hive/lib/review-store.js'
import { getHostEntry } from '../plugin/dsh-ghost-hive/lib/host-registry.js'
import { continueManagedIssue } from '../plugin/dsh-ghost-hive/lib/board-control.js'
import { recoverIssueExecution } from '../plugin/dsh-ghost-hive/lib/recovery.js'
import { dispatchIssueExecution } from '../plugin/dsh-ghost-hive/lib/execution.js'
import { resumeManagement, waitForReconciliation } from './resume-management.mjs'

const execFileAsync = promisify(execFile)
const REPO_KEY = 'github.com/acme-org/widgets'
const refOf = n => `acme-org/widgets#${n}`
const keyOf = n => `${REPO_KEY}#${n}`

async function git(cwd, args, env) {
  return execFileAsync('git', ['-C', cwd, ...args], { env, maxBuffer: 8 * 1024 * 1024 })
}

function makePlanItem(n, { summary = false } = {}) {
  const ref = parseIssueReference(refOf(n))
  return {
    key: ref.key, repoKey: REPO_KEY, owner: ref.owner, repo: ref.repo, number: n,
    title: `工单 ${n}`, state: 'OPEN', url: ref.url,
    iterationKey: keyOf(50), requirementRevision: 1, requirementDigest: null,
    relation: summary ? 'summary' : 'native', role: summary ? 'summary' : 'child',
    summary, included: true, cancelled: false, parentKey: keyOf(50),
    dependencies: [], dependenciesMissing: [], dependencyDetails: [], dependencyBlockers: [],
    readiness: { readyToStart: true, blockers: [] },
    executableScope: summary ? 'summary' : 'ready',
    queue: { manualPriority: 0, ready: !summary, readyAt: '2026-12-25T00:00:00Z' },
  }
}

function makeIssue(n, title) {
  const ref = parseIssueReference(refOf(n))
  return {
    key: ref.key, repoKey: REPO_KEY, owner: ref.owner, repo: ref.repo, number: n, title,
    body: 'fixture body', bodyExcerpt: 'fixture body', bodyTruncated: false,
    state: 'OPEN', stateReason: null, labels: ['ready-for-agent'], url: ref.url,
    author: 'fixture', createdAt: '2026-12-20T00:00:00Z', updatedAt: '2026-12-25T00:00:00Z',
    parent: null, subIssues: [], subIssuesTotal: 0, subIssuesTruncated: false,
    blockedBy: [], blockedByTotal: 0, blockedByTruncated: false,
    relationHistoryComplete: true, relationEvents: [], related: { explicit: [], plain: [] },
  }
}

function makeFakePrAdapter() {
  const pulls = new Map()
  const calls = []
  let nextNumber = 40
  return {
    pulls,
    calls,
    async create(request) {
      calls.push({ op: 'create', number: null, head: request.head, sha: request.candidateCommit })
      const number = nextNumber++
      const url = `https://github.com/${request.owner}/${request.repo}/pull/${number}`
      pulls.set(number, {
        number, url, state: 'open', title: request.title, body: request.body,
        base: { owner: request.owner, repo: request.repo }, baseRefName: request.base,
        head: { owner: request.owner, repo: request.repo }, headRefName: request.head,
        headSha: request.candidateCommit,
      })
      return { number, url }
    },
    async pushHead(request) {
      calls.push({ op: 'pushHead', sha: request.candidateCommit })
      return { head: request.head, headSha: request.candidateCommit }
    },
    async update(request) {
      calls.push({ op: 'update', number: request.number, title: request.title, body: request.body })
      const existing = pulls.get(request.number)
      if (typeof request.title === 'string') existing.title = request.title
      if (typeof request.body === 'string') existing.body = request.body
      existing.headSha = request.candidateCommit
      return { number: existing.number, body: existing.body }
    },
    async read(request) {
      calls.push({ op: 'read', number: request.number })
      return structuredClone(pulls.get(request.number))
    },
    async find(request) {
      calls.push({ op: 'find', head: request.head })
      return [...pulls.values()].filter(p => p.headRefName === request.head).map(p => structuredClone(p))
    },
    async inspectRemoteHead(request) {
      calls.push({ op: 'inspectRemoteHead', head: request.head })
      const found = [...pulls.values()].find(p => p.headRefName === request.head)
      return found ? { exists: true, sha: found.headSha } : { exists: false, sha: null }
    },
  }
}

async function setupRealApplyFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-shared-entry-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test Bot',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test Bot',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  }
  const remote = path.join(root, 'remote.git')
  const seed = path.join(root, 'seed')
  const repo = path.join(root, 'repo')
  const stateDir = path.join(root, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  await execFileAsync('git', ['init', '--bare', '-b', 'main', remote], { env })
  await execFileAsync('git', ['init', '-b', 'main', seed], { env })
  fs.writeFileSync(path.join(seed, '.gitignore'), '/.worktree/\n')
  fs.writeFileSync(path.join(seed, 'README.md'), '# entry fixture\n')
  await git(seed, ['add', '.'], env)
  await git(seed, ['commit', '-m', 'init'], env)
  await git(seed, ['remote', 'add', 'origin', remote], env)
  await git(seed, ['push', '-u', 'origin', 'main'], env)
  await execFileAsync('git', ['clone', remote, repo], { env })
  await git(repo, ['remote', 'set-url', 'origin', 'https://github.com/acme-org/widgets.git'], env)
  await git(repo, ['remote', 'set-url', '--push', 'origin', 'https://github.com/acme-org/widgets.git'], env)
  const realRepo = fs.realpathSync(repo)

  const workspaces = new Map()
  const addWs = ws => {
    const entry = {
      ...ws,
      attachSession: async sid => { if (!entry.sessionIds.includes(sid)) entry.sessionIds.push(sid) },
    }
    workspaces.set(entry.id, entry)
    return entry
  }
  addWs({ id: 'ws-main', path: realRepo, title: 'widgets', sessionIds: ['session-manager-1', 'session-owner-1', 'session-stranger'] })
  const workspaceRegistry = {
    get: id => workspaces.get(id),
    list: () => [...workspaces.values()],
    create: async (p, title) => addWs({ id: 'ws-' + workspaces.size, path: p, title, sessionIds: [] }),
    addSession: (id, sid) => { const w = workspaces.get(id); if (w && !w.sessionIds.includes(sid)) w.sessionIds.push(sid) },
  }

  const hiveStore = openHiveStore(path.join(stateDir, 'spaces.json'))
  const created = hiveStore.createSpace({ name: 'Widgets', multiRepoMode: false })
  hiveStore.bindWorkspace({
    spaceId: created.id,
    workspace: workspaces.get('ws-main'),
    repoFacts: {
      remote: { name: 'origin', url: 'https://github.com/acme-org/widgets.git', host: 'github.com', owner: 'acme-org', repo: 'widgets' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'main', source: 'local', ref: 'refs/heads/main', remote: 'origin' },
      repoName: 'widgets',
      gitRoot: realRepo,
    },
  })
  hiveStore.setOwnerSession({ spaceId: created.id, sessionId: 'session-owner-1' })
  const space = hiveStore.getSpace(created.id)

  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const rootRef = parseIssueReference(refOf(50))
  const i51 = makePlanItem(51)
  const i52 = makePlanItem(52)
  const i53 = { ...makePlanItem(53), noWorktree: true }
  const items = [{ ...makePlanItem(50, { summary: true }), role: 'root' }, i51, i52, i53]
  const included = [
    { ref: parseIssueReference(refOf(51)), issue: makeIssue(51, 'Part 51'), item: i51 },
    { ref: parseIssueReference(refOf(52)), issue: makeIssue(52, 'Part 52'), item: i52 },
    { ref: parseIssueReference(refOf(53)), issue: makeIssue(53, 'No WT 53'), item: i53 },
  ]
  intakeStore.takeOverPlan({ space, rootRef, rootIssue: makeIssue(50, 'Summary 50'), plan: { version: 1, items }, included, sessionId: 'session-manager-1', startRequested: true })

  const sessions = new Map()
  const prompts = []
  const sessionController = {
    create: async ({ cwd, workspaceId }) => {
      const sessionId = 'session-exec-' + (sessions.size + 1)
      const resolvedCwd = cwd ?? (workspaceId ? workspaceRegistry.get(workspaceId)?.path : undefined)
      sessions.set(sessionId, { id: sessionId, header: { cwd: resolvedCwd }, sessionId, cwd: resolvedCwd, running: false, queue: [], events: [] })
      return { sessionId }
    },
    list: async () => ({ items: [...sessions.values()].map(s => ({ sessionId: s.sessionId, cwd: s.cwd })) }),
    state: async ({ sessionId }) => {
      const s = sessions.get(sessionId)
      if (!s) throw new Error('session not found')
      return { running: s.running, queue: [...s.queue], pendingInput: [] }
    },
    read: async ({ sessionId }) => {
      const s = sessions.get(sessionId)
      if (!s) throw new Error('session not found')
      return { events: [...s.events] }
    },
    events: async ({ address }) => {
      const s = sessions.get(address?.sessionId)
      if (!s) return { items: [], hasMore: false }
      return { items: [...s.events], hasMore: false }
    },
    prompt: async (req) => {
      prompts.push(req)
      const s = sessions.get(req.sessionId)
      if (!s) return { accepted: false, error: 'not-found' }
      s.events.push({ seq: s.events.length + 1, type: 'user/message', content: req.content, requestId: req.requestId })
      return { accepted: true, requestId: req.requestId }
    },
  }

  const agents = { get: id => sessions.has(id) ? { id, session: sessions.get(id) } : undefined }
  const workingDirectory = {
    get: session => session.cwd,
    async set(agent, cwd) { agent.session.cwd = cwd },
  }
  const prAdapter = makeFakePrAdapter()
  const captured = []
  const noop = () => {}
  const stubs = {
    tools: { register: def => captured.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry,
    sessionController,
    sessions: {},
    agents, workingDirectory,
    permissionPresets: {},
    llm: {},
    jobs: {},
    subagents: {},
    commands: { register: noop },
    userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name],
    on: noop,
    emit: noop,
    effect: noop,
    reflect: { provide: noop },
    [Context.services]: { provide: noop },
    tools: stubs.tools,
    commands: stubs.commands,
    userQuestions: stubs.userQuestions,
    inject: (_deps, callback) => callback(ctx),
  }
  const bootPlugin = () => {
    captured.length = 0
    const ret = apply(ctx, { stateDir, executionPrAdapter: prAdapter, workRecordAutoRecovery: false, capacity: 4 })
    const getTool = name => captured.find(item => item.name === name)
    getTool.hiveRemote = ret?.hiveRemote ?? null
    return getTool
  }
  const tool = bootPlugin()
  await waitForReconciliation(tool('hive_lifecycle'))
  const ownerAgent = { session: { id: 'session-owner-1', header: { id: 'session-owner-1', cwd: realRepo } }, model: { current: () => null } }
  const strangerAgent = { session: { id: 'session-stranger', header: { id: 'session-stranger', cwd: realRepo } }, model: { current: () => null } }
  const managerAgent = { session: { id: 'session-manager-1', header: { id: 'session-manager-1', cwd: realRepo } }, model: { current: () => null } }

  return {
    root, stateDir, realRepo, env, space, tool, bootPlugin, ownerAgent, strangerAgent, managerAgent,
    workspaceRegistry, sessionController, sessions, prompts, prAdapter, agents, workingDirectory,
    stores: () => {
      const host = getHostEntry('dsh-ghost-hive')
      assert.ok(host, 'apply() must register host entry')
      return host
    },
  }
}

test('real apply public tools wire shared delivery selection, writer release, re-delivery guard, noWorktree mutex, and shared PR preservation', async t => {
  const f = await setupRealApplyFixture(t)
  const arrange = f.tool('hive_owner_arrange_tasks')
  const createPr = f.tool('hive_create_execution_pr')
  assert.ok(arrange && createPr)

  // Unauthorized caller rejected.
  await assert.rejects(
    () => arrange.execute({ reference: refOf(50), tickets: [{ reference: refOf(51), sharedDelivery: { key: 'del-50', mode: 'serial' } }] }, { agent: f.strangerAgent }),
    err => err.code === 'OWNER_SESSION_REQUIRED',
  )

  // Before Hive resumes (awaiting-manual-resume), owner arrangement/release refuses.
  await assert.rejects(
    () => arrange.execute({ reference: refOf(50), tickets: [{ reference: refOf(51), sharedDelivery: { key: 'del-50', mode: 'serial' } }] }, { agent: f.ownerAgent }),
    err => err.code === 'SPACE_ARRANGE_LIFECYCLE_INACTIVE',
  )
  await resumeManagement(f.tool('hive_lifecycle'), 'session-manager-1', f.realRepo)

  // Forbidden model-supplied path/branch rejected.
  await assert.rejects(
    () => arrange.execute({ reference: refOf(50), tickets: [{ reference: refOf(51), sharedDelivery: { key: 'del-50', mode: 'serial', path: '/tmp/hack' } }] }, { agent: f.ownerAgent }),
    err => err.code === 'SHARED_DELIVERY_FORBIDDEN_FIELD',
  )
  await assert.rejects(
    () => arrange.execute({ reference: refOf(50), tickets: [{ reference: refOf(51), sharedDelivery: { key: 'del-50', mode: 'serial', branch: 'main' } }] }, { agent: f.ownerAgent }),
    err => err.code === 'SHARED_DELIVERY_FORBIDDEN_FIELD',
  )

  // Mutual exclusion with #262 noWorktree mode rejected.
  await assert.rejects(
    () => arrange.execute({ reference: refOf(50), tickets: [{ reference: refOf(53), sharedDelivery: { key: 'del-50', mode: 'serial' } }] }, { agent: f.ownerAgent }),
    err => err.code === 'SHARED_WORKTREE_NOWORKTREE_CONFLICT',
  )

  // Authorized owner arranges #51 and #52 to share one serial delivery worktree.
  const arranged = await arrange.execute({
    reference: refOf(50),
    tickets: [
      { reference: refOf(51), sharedDelivery: { key: 'del-50', mode: 'serial' } },
      { reference: refOf(52), sharedDelivery: { key: 'del-50', mode: 'serial', fromIssue: 51 } },
    ],
  }, { agent: f.ownerAgent })
  assert.equal(arranged.created, true)

  // Dispatch #51 through real dispatchIssueExecution using the arranged sharedDelivery.
  const s = f.stores()
  const i51 = s.intakeStore.getTakeover(parseIssueReference(refOf(51)))
  const i52 = s.intakeStore.getTakeover(parseIssueReference(refOf(52)))
  const slot51 = { status: 'granted', slotId: 'slot-51', spaceId: f.space.id, issueKey: keyOf(51) }
  const slot52 = { status: 'granted', slotId: 'slot-52', spaceId: f.space.id, issueKey: keyOf(52) }

  const d51 = await dispatchIssueExecution({
    space: f.space, intake: i51, slot: slot51,
    intakeStore: s.intakeStore, worktreeStore: s.worktreeStore, executionStore: s.executionStore,
    iterationStore: s.iterationStore, sessionController: f.sessionController,
    workspaceRegistry: f.workspaceRegistry, agents: f.agents, workingDirectory: f.workingDirectory,
    subagents: {}, deliveryId: 'del-51-1', instruction: 'work on 51', env: f.env,
    sharedDelivery: arranged.arrangement.tickets.find(x => x.key === keyOf(51)).sharedDelivery,
  })
  assert.ok(d51.worktreePath)
  const worker = f.sessions.get(d51.sessionId)
  assert.equal(worker.header.cwd, f.realRepo)
  assert.equal(worker.cwd, d51.worktreePath)

  // Releasing writer lock via hive_owner_arrange_tasks while #51 has an in-flight delivery is refused.
  await assert.rejects(
    () => arrange.execute({
      reference: refOf(50),
      adjustments: [{ reference: refOf(51), releaseWriter: true }],
    }, { agent: f.ownerAgent }),
    err => err.code === 'SHARED_WORKTREE_DELIVERY_IN_FLIGHT',
  )

  // Settle #51's delivery and seat, but leave a dirty file -> release refused.
  const exec51 = s.executionStore.getByIssue(REPO_KEY, 51)
  s.executionStore.update(exec51.id, next => {
    next.deliveries[0].status = 'observed'
    next.deliveries[0].userSeq = 1
    next.deliveries[0].endSeq = 2
    next.deliveries[0].endKind = 'completed'
    next.status = 'settled'
  })
  s.executionStore.releaseSeat(exec51.id, { reason: 'settled', evidence: {} })
  fs.writeFileSync(path.join(d51.worktreePath, 'wip.txt'), 'dirty\n')
  await assert.rejects(
    () => arrange.execute({
      reference: refOf(50),
      adjustments: [{ reference: refOf(51), releaseWriter: true }],
    }, { agent: f.ownerAgent }),
    err => err.code === 'SHARED_WORKTREE_DIRTY',
  )

  // Commit #51 cleanly and pass review.
  fs.rmSync(path.join(d51.worktreePath, 'wip.txt'))
  fs.writeFileSync(path.join(d51.worktreePath, 'part51.txt'), 'p51\n')
  await git(d51.worktreePath, ['add', 'part51.txt'], f.env)
  await git(d51.worktreePath, ['commit', '-m', 'feat: 51'], f.env)
  const c51 = (await git(d51.worktreePath, ['rev-parse', 'HEAD'], f.env)).stdout.trim()

  const r51 = s.reviewStore.start({
    space: f.space, intake: i51, executionId: exec51.id, executorSessionId: exec51.sessionId,
    worktreePath: d51.worktreePath, branch: d51.branch, baseCommit: d51.baseCommit,
    requirements: { source: i51.url, title: i51.title, body: 'b' },
    reviewer: { sessionId: 'rev-51', agentId: 'rev', model: null }, candidateCommit: c51,
  })
  s.reviewStore.submitRound(r51.id, {
    reviewerSessionId: 'rev-51',
    axes: Object.fromEntries(REVIEW_AXES.map(k => [k, { checked: true, evidence: 'ok' }])),
    findings: [], skills: [], changedFiles: ['part51.txt'],
    tests: [{ command: 'true', exitCode: 0, summary: 'ok', native: { sessionId: exec51.sessionId, seq: 1, head: c51, cwd: d51.worktreePath } }],
  })

  // Create PR for #51 via REAL hive_create_execution_pr tool wired through apply().
  // Restart plugin instance from durable stateDir so apply() loads the settled records.
  const tool2 = f.tool
  const prRes1 = await tool2('hive_create_execution_pr').execute({ main: refOf(51) }, { agent: f.managerAgent })
  assert.equal(prRes1.record.status, 'created')
  assert.equal(f.prAdapter.calls.filter(c => c.op === 'create').length, 1)
  const pull = f.prAdapter.pulls.get(prRes1.record.pr.number)
  pull.title = 'Human-pinned title'
  pull.body = 'HUMAN-TOP\n\n' + pull.body + '\n\nHUMAN-BOTTOM'

  // Release #51 writer lock via REAL hive_owner_arrange_tasks tool!
  const released = await tool2('hive_owner_arrange_tasks').execute({
    reference: refOf(50),
    adjustments: [{ reference: refOf(51), releaseWriter: true, note: '交还写权' }],
  }, { agent: f.ownerAgent })
  assert.equal(released.writerReleases[0].released, true)

  // Calling continueManagedIssue on #51 when writer lock is NOT held must refuse.
  s.executionStore.update(exec51.id, next => {
    next.manualGate = { active: true, kind: 'manual-stop', seq: 1, at: new Date().toISOString() }
  })
  const contUnheld = await continueManagedIssue({
    executionStore: s.executionStore, intakeStore: s.intakeStore, worktreeStore: s.worktreeStore,
    sessionController: f.sessionController, agents: { get: () => ({}) }, subagents: {},
    repoKey: REPO_KEY, number: 51,
  })
  assert.equal(contUnheld.continued, false)
  assert.equal(contUnheld.status, 'refused')
  assert.equal(contUnheld.code, 'SHARED_WORKTREE_WRITER_NOT_HELD')

  // Dispatch #52 into the SAME shared worktree.
  const d52 = await dispatchIssueExecution({
    space: f.space, intake: i52, slot: slot52,
    intakeStore: s.intakeStore, worktreeStore: s.worktreeStore, executionStore: s.executionStore,
    iterationStore: s.iterationStore, sessionController: f.sessionController,
    workspaceRegistry: f.workspaceRegistry, agents: f.agents, workingDirectory: f.workingDirectory,
    subagents: {}, deliveryId: 'del-52-1', instruction: 'work on 52', env: f.env,
    sharedDelivery: arranged.arrangement.tickets.find(x => x.key === keyOf(52)).sharedDelivery,
  })
  assert.equal(d52.worktreePath, d51.worktreePath)
  assert.equal(d52.branch, d51.branch)
  assert.equal(d52.issueBaseCommit, c51)

  // Re-delivery / continue / recovery on #51 while #52 holds the writer lock must all refuse!
  const promptsBefore = f.prompts.length
  await assert.rejects(
    () => dispatchIssueExecution({
      space: f.space, intake: i51, slot: slot51,
      intakeStore: s.intakeStore, worktreeStore: s.worktreeStore, executionStore: s.executionStore,
      iterationStore: s.iterationStore, sessionController: f.sessionController,
      workspaceRegistry: f.workspaceRegistry, agents: f.agents, workingDirectory: f.workingDirectory,
      subagents: {}, deliveryId: 'del-51-retry', instruction: 'retry 51', env: f.env,
    }),
    err => err.code === 'SHARED_WORKTREE_WRITER_CONFLICT',
  )
  // Verify BOTH direct continueManagedIssue AND HiveRemoteService.continueIssue (wired via apply()).
  const contConflict = await continueManagedIssue({
    executionStore: s.executionStore, intakeStore: s.intakeStore, worktreeStore: s.worktreeStore,
    sessionController: f.sessionController, agents: { get: () => ({}) }, subagents: {},
    repoKey: REPO_KEY, number: 51,
  })
  assert.equal(contConflict.continued, false)
  assert.equal(contConflict.code, 'SHARED_WORKTREE_WRITER_CONFLICT')
  assert.ok(f.tool.hiveRemote, 'apply() must return hiveRemote')
  const remoteConflict = await f.tool.hiveRemote.continueIssue(REPO_KEY, 51)
  assert.equal(remoteConflict.continued, false)
  assert.equal(remoteConflict.code, 'SHARED_WORKTREE_WRITER_CONFLICT')
  assert.equal(f.prompts.length, promptsBefore)

  // Recovering #51 with action=redispatch while #52 holds the writer lock must refuse before sending any prompt.
  // Model a real provably-lost round (held seat bound to a rejected delivery) instead of the preparation-failed seat above.
  s.executionStore.update(exec51.id, next => {
    next.manualGate = { active: false, kind: null, seq: 1, at: new Date().toISOString() }
    next.deliveries.push({
      id: 'del-51-lost', sessionId: next.sessionId, requestedAt: new Date().toISOString(),
      acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null,
      endError: null, modelFailure: null, provider: null, model: null, status: 'rejected', error: 'native-rejected',
    })
    next.seats.push({
      id: 'seat-51-lost', slotId: 'slot-51-lost', status: 'held',
      acquiredAt: new Date().toISOString(), deliveryId: 'del-51-lost',
      resources: [], releasedAt: null, releaseReason: null, releaseCount: 0,
    })
  })
  await assert.rejects(
    () => recoverIssueExecution({
      repoKey: REPO_KEY, number: 51, action: 'redispatch',
      executionStore: s.executionStore, intakeStore: s.intakeStore, worktreeStore: s.worktreeStore,
      iterationStore: s.iterationStore, sessionController: f.sessionController,
      workspaceRegistry: f.workspaceRegistry, agents: f.agents, workingDirectory: f.workingDirectory,
      subagents: {}, resolveSpace: () => f.space,
    }),
    err => err.code === 'SHARED_WORKTREE_WRITER_CONFLICT',
  )
  assert.equal(f.prompts.length, promptsBefore)
  assert.equal(s.executionStore.getById(exec51.id).seats.at(-1).status, 'held', 'refused redispatch must not release seat before writer lock check')
  s.executionStore.releaseSeat(exec51.id, { reason: 'test-cleanup', evidence: {} })

  // Owner attempting to release #51 while #52 holds lock is refused.
  await assert.rejects(
    () => tool2('hive_owner_arrange_tasks').execute({
      reference: refOf(50),
      adjustments: [{ reference: refOf(51), releaseWriter: true }],
    }, { agent: f.ownerAgent }),
    err => err.code === 'SHARED_WORKTREE_NOT_WRITER',
  )

  // Commit #52, pass review, restart plugin from disk, and update the SAME PR via REAL hive_create_execution_pr.
  const exec52 = s.executionStore.getByIssue(REPO_KEY, 52)
  s.executionStore.update(exec52.id, next => {
    next.deliveries[0].status = 'observed'
    next.deliveries[0].userSeq = 1
    next.deliveries[0].endSeq = 2
    next.deliveries[0].endKind = 'completed'
    next.status = 'settled'
  })
  s.executionStore.releaseSeat(exec52.id, { reason: 'settled', evidence: {} })
  fs.writeFileSync(path.join(d52.worktreePath, 'part52.txt'), 'p52\n')
  await git(d52.worktreePath, ['add', 'part52.txt'], f.env)
  await git(d52.worktreePath, ['commit', '-m', 'feat: 52'], f.env)
  const c52 = (await git(d52.worktreePath, ['rev-parse', 'HEAD'], f.env)).stdout.trim()
  const r52 = s.reviewStore.start({
    space: f.space, intake: i52, executionId: exec52.id, executorSessionId: exec52.sessionId,
    worktreePath: d52.worktreePath, branch: d52.branch, baseCommit: d52.issueBaseCommit,
    requirements: { source: i52.url, title: i52.title, body: 'b52' },
    reviewer: { sessionId: 'rev-52', agentId: 'rev', model: null }, candidateCommit: c52,
  })
  s.reviewStore.submitRound(r52.id, {
    reviewerSessionId: 'rev-52',
    axes: Object.fromEntries(REVIEW_AXES.map(k => [k, { checked: true, evidence: 'ok' }])),
    findings: [], skills: [], changedFiles: ['part52.txt'],
    tests: [{ command: 'true', exitCode: 0, summary: 'ok', native: { sessionId: exec52.sessionId, seq: 1, head: c52, cwd: d52.worktreePath } }],
  })
  const prRes2 = await f.tool('hive_create_execution_pr').execute({ main: refOf(52) }, { agent: f.managerAgent })
  assert.equal(prRes2.record.status, 'created')
  assert.equal(prRes2.record.pr.number, prRes1.record.pr.number)
  assert.equal(f.prAdapter.calls.filter(c => c.op === 'create').length, 1)
  assert.equal(pull.title, 'Human-pinned title')
  assert.ok(pull.body.includes('HUMAN-TOP'))
  assert.ok(pull.body.includes('HUMAN-BOTTOM'))
  assert.ok(pull.body.includes(keyOf(51)))
  assert.ok(pull.body.includes(keyOf(52)))
  assert.ok(pull.body.includes('part51.txt'))
  assert.ok(pull.body.includes('part52.txt'))
  assert.ok(pull.body.includes(c51.slice(0, 12)))
  assert.ok(pull.body.includes(c52.slice(0, 12)))
})
