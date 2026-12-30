import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { resumeManagement } from '../resume-management.mjs'
import { apply } from '../../plugin/dsh-ghost-hive/index.js'
import { getHostEntry } from '../../plugin/dsh-ghost-hive/lib/host-registry.js'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openReviewPool } from '../../plugin/dsh-ghost-hive/lib/scheduler.js'

const OWNER = 'acme'
const REPO = 'admission-fixture'

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Hive Test',
      GIT_AUTHOR_EMAIL: 'hive@example.invalid',
      GIT_COMMITTER_NAME: 'Hive Test',
      GIT_COMMITTER_EMAIL: 'hive@example.invalid',
    },
  }).trim()
}

function makeHarness(t, { reviewCapacity = 2 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-review-admission-'))
  const stateDir = path.join(root, 'state')
  const repoDir = path.join(root, 'repo')
  const worktreeDir = path.join(root, 'worktree-issue-1')
  const worktree2Dir = path.join(root, 'worktree-issue-2')
  const otherDir = path.join(root, 'unrelated')
  const bin = path.join(root, 'bin')
  fs.mkdirSync(repoDir, { recursive: true })
  fs.mkdirSync(otherDir, { recursive: true })
  fs.mkdirSync(bin, { recursive: true })

  const ghLogFile = path.join(root, 'gh-calls.log')
  const ghScript = [
    '#!/usr/bin/env node',
    'const fs = require("node:fs")',
    'fs.appendFileSync(' + JSON.stringify(ghLogFile) + ', process.argv.slice(2).join(" ") + String.fromCharCode(10))',
    'if (process.argv[2] !== "issue" || process.argv[3] !== "view") process.exit(1)',
    'const n = Number(process.argv[4])',
    'process.stdout.write(JSON.stringify({ number: n, title: "Admission fixture #" + n, body: "Original requirements verbatim for #" + n + ".", state: "OPEN", labels: [], url: "https://github.com/' + OWNER + '/' + REPO + '/issues/" + n, author: { login: "owner" }, updatedAt: "2026-12-29T00:00:00Z", closedAt: null, subIssues: [], parent: null, blockedBy: [] }))',
    '',
  ].join('\n')
  fs.writeFileSync(path.join(bin, 'gh'), ghScript)
  fs.chmodSync(path.join(bin, 'gh'), 0o755)

  const old = {
    PATH: process.env.PATH,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
  }
  process.env.PATH = bin + path.delimiter + old.PATH
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'

  git(repoDir, ['init', '-b', 'dev'])
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'base\n')
  git(repoDir, ['add', '.'])
  git(repoDir, ['commit', '-m', 'base'])
  const baseCommit = git(repoDir, ['rev-parse', 'HEAD'])

  git(repoDir, ['worktree', 'add', '-b', 'issue/1', worktreeDir, baseCommit])
  git(repoDir, ['worktree', 'add', '-b', 'issue/2', worktree2Dir, baseCommit])

  const tools = new Map()
  const prompts = []
  const permissions = []
  const disposers = []
  let listCalls = 0
  const rows = new Map([
    ['session-main', { sessionId: 'session-main', cwd: repoDir, parentSessionId: null, running: false, agentAvailable: true, blank: false }],
    ['session-owner', { sessionId: 'session-owner', cwd: repoDir, parentSessionId: null, running: false, agentAvailable: true, blank: false }],
    // Developer runs inside the isolated worktree path (NOT repoDir).
    ['session-dev-1', { sessionId: 'session-dev-1', cwd: worktreeDir, parentSessionId: null, running: false, agentAvailable: true, blank: false }],
    // Native fork child of developer.
    ['session-dev-1-fork', { sessionId: 'session-dev-1-fork', cwd: worktreeDir, parentSessionId: 'session-dev-1', running: false, agentAvailable: true, blank: false }],
    // Second developer for issue #2.
    ['session-dev-2', { sessionId: 'session-dev-2', cwd: worktree2Dir, parentSessionId: null, running: false, agentAvailable: true, blank: false }],
    // Independent reviewers.
    ['session-reviewer-1', { sessionId: 'session-reviewer-1', cwd: repoDir, parentSessionId: null, running: false, agentAvailable: true, blank: false }],
    ['session-reviewer-wt', { sessionId: 'session-reviewer-wt', cwd: worktreeDir, parentSessionId: null, running: false, agentAvailable: true, blank: false }],
    ['session-reviewer-2', { sessionId: 'session-reviewer-2', cwd: repoDir, parentSessionId: null, running: false, agentAvailable: true, blank: false }],
    ['session-reviewer-other', { sessionId: 'session-reviewer-other', cwd: otherDir, parentSessionId: null, running: false, agentAvailable: true, blank: false }],
  ])
  const liveSessions = new Map([...rows.keys()].map(id => [id, { id, cwd: rows.get(id).cwd }]))
  const workspaces = [{ id: 'workspace-fixture', path: repoDir, title: 'Fixture repo', sessionIds: ['session-main'] }]
  const workspaceRegistry = {
    get(id) { return workspaces.find(item => item.id === id) },
    list() { return [...workspaces] },
    environments: { mainDirectory() { return repoDir } },
  }
  const sessionController = {
    async list() {
      listCalls += 1
      return { items: [...rows.values()].map(row => ({ ...row })) }
    },
    async state({ sessionId }) {
      return { running: rows.get(sessionId)?.running === true, active: true, queue: [], pendingInput: [] }
    },
    async create() {
      throw new Error('unexpected auto reviewer create in manual admission test')
    },
    async rename() {},
    async prompt(request) {
      prompts.push(request)
      const row = rows.get(request.sessionId)
      if (!row) throw new Error('unknown session ' + request.sessionId)
      return { accepted: true }
    },
    async events() { return { records: [], hasMore: false } },
  }
  const noop = () => {}
  const stubs = {
    tools: { register: tool => { tools.set(tool.name, tool) } },
    commands: { register: noop },
    userQuestions: {},
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry,
    sessionController,
    sessions: liveSessions,
    agents: {},
    jobs: {},
    subagents: {},
    llm: { listProviders: () => [], listModels: async () => [] },
  }
  const ctx = {
    get: name => stubs[name],
    on: noop,
    emit: noop,
    effect: fn => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
    reflect: { provide: noop },
    inject: (_deps, callback) => callback(ctx),
    tools: stubs.tools,
    commands: stubs.commands,
    userQuestions: stubs.userQuestions,
    permissionPresets: { set(live, preset) { permissions.push({ sessionId: live.id, preset }) } },
  }
  t.after(() => {
    for (const dispose of disposers.reverse()) { try { dispose() } catch {} }
    process.env.PATH = old.PATH
    for (const key of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) {
      if (old[key] === undefined) delete process.env[key]
      else process.env[key] = old[key]
    }
    fs.rmSync(root, { recursive: true, force: true })
  })

  // Keep apply()'s unawaited background timers off during synchronous setup so
  // startupScan/periodicTimer cannot clear CANDIDATE_UNCHANGED or flip a queued
  // entry to running mid-assertion; restore real timers immediately afterward.
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  try {
    apply(ctx, { stateDir, workspaceRegistry, reviewCapacity, capacityDispatchOverride: async () => ({}) })
  } finally {
    t.mock.timers.reset()
  }
  const host = getHostEntry('dsh-ghost-hive')
  let space = host.store.createSpace({ name: 'Review admission fixture' })
  host.store.bindWorkspace({
    spaceId: space.id,
    workspace: { id: 'workspace-fixture', path: repoDir, title: 'Fixture repo' },
    repoFacts: {
      repoName: REPO,
      remote: { host: 'github.com', owner: OWNER, repo: REPO, url: `https://github.com/${OWNER}/${REPO}` },
      account: { status: 'verified', login: 'owner' },
      devBranch: { name: 'dev' },
    },
  })
  space = host.store.getSpace(space.id)
  host.store.setOwnerSession({ spaceId: space.id, sessionId: 'session-owner', workspaceId: 'workspace-fixture' })

  const readGhCalls = () => {
    if (!fs.existsSync(ghLogFile)) return 0
    return fs.readFileSync(ghLogFile, 'utf8').trim().split('\n').filter(Boolean).length
  }

  function registerIssue({ number, wtDir, branch, devSessionId }) {
    const ref = parseIssueReference(`${OWNER}/${REPO}#${number}`)
    const issue = {
      number,
      title: 'Admission fixture #' + number,
      body: 'Original requirements verbatim for #' + number + '.',
      state: 'OPEN',
      labels: [],
      url: `https://github.com/${OWNER}/${REPO}/issues/${number}`,
      author: { login: 'owner' },
      updatedAt: '2026-12-29T00:00:00Z',
      closedAt: null,
      subIssues: [],
      parent: null,
      blockedBy: [],
    }
    const item = { key: ref.key, role: 'root', title: issue.title, included: true, executableScope: 'ready', queue: { ready: true, blockers: [], manualPriority: 0 } }
    host.intakeStore.takeOverPlan({
      space,
      rootRef: ref,
      rootIssue: issue,
      plan: { version: 1, items: [item], ignored: [], ignoredTotal: 0 },
      included: [{ item, ref, issue }],
      sessionId: 'session-main',
      startRequested: true,
    })
    const { record } = host.executionStore.acquireSeat({
      space,
      intake: host.intakeStore.getTakeover(ref),
      slot: { status: 'granted', slotId: 'slot-' + number, issueKey: ref.key, spaceId: space.id, resources: [] },
    })
    host.executionStore.update(record.id, next => {
      next.worktreeId = 'wt-' + number
      next.worktreePath = wtDir
      next.branch = branch
      next.baseCommit = baseCommit
      next.originalSessionId = devSessionId
      next.sessionId = devSessionId
      next.status = 'dispatched'
      next.sessions.push({
        sessionId: devSessionId,
        openedAt: new Date().toISOString(),
        reason: 'initial',
        replaces: null,
        verifiedAt: new Date().toISOString(),
        workspaceId: 'workspace-fixture',
      })
      next.deliveries.push({
        id: 'delivery-' + number,
        sessionId: devSessionId,
        requestedAt: new Date().toISOString(),
        acceptedAt: new Date().toISOString(),
        userSeq: 1,
        turn: 1,
        endSeq: 2,
        endKind: 'completed',
        status: 'observed',
        error: null,
      })
      next.seats.at(-1).deliveryId = 'delivery-' + number
    })
    return { ref, record }
  }

  return {
    root,
    stateDir,
    repoDir,
    worktreeDir,
    worktree2Dir,
    baseCommit,
    host,
    space,
    rows,
    tools,
    prompts,
    permissions,
    manager: { id: 'session-main', session: { id: 'session-main', header: { cwd: repoDir } } },
    registerIssue,
    resume: () => resumeManagement(tools.get('hive_lifecycle'), 'session-main', repoDir),
    readGhCalls,
    getListCalls: () => listCalls,
    resetListCalls: () => { listCalls = 0 },
    entries: () => { const p = path.join(stateDir, 'review-pool.json'); return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')).entries : [] },
    poolFile: () => JSON.parse(fs.readFileSync(path.join(stateDir, 'review-pool.json'), 'utf8')),
  }
}

test('self-review and native fork child are rejected before queue dedupe on stale CANDIDATE_UNCHANGED, then valid independent reviewer starts once', async t => {
  const fx = makeHarness(t, { reviewCapacity: 2 })
  const { ref, record } = fx.registerIssue({
    number: 1,
    wtDir: fx.worktreeDir,
    branch: 'issue/1',
    devSessionId: 'session-dev-1',
  })
  await fx.resume()

  // Step 1: Settle before committing any change -> auto-review defers with CANDIDATE_UNCHANGED.
  fx.host.executionStore.releaseSeat(record.id, { reason: 'settled:initial-no-commit' })
  const deferred = await fx.host.autoReviewCoordinator.noteSettled(record.id)
  assert.equal(deferred.status, 'queued')
  assert.equal(deferred.deferred, true)
  assert.equal(deferred.reasonCode, 'CANDIDATE_UNCHANGED')

  const workKey = 'review:' + ref.repoKey + '#1'
  const beforeEntries = fx.entries()
  assert.equal(beforeEntries.length, 1)
  assert.equal(beforeEntries[0].workKey, workKey)
  assert.equal(beforeEntries[0].auto, true)
  assert.equal(beforeEntries[0].deferred, true)
  assert.equal(beforeEntries[0].deferReasonCode, 'CANDIDATE_UNCHANGED')

  // Step 2: Real native developer commits c1 in the isolated worktree.
  fs.writeFileSync(path.join(fx.worktreeDir, 'feature.txt'), 'real c1\n')
  git(fx.worktreeDir, ['add', '.'])
  git(fx.worktreeDir, ['commit', '-m', 'c1'])
  const c1 = git(fx.worktreeDir, ['rev-parse', 'HEAD'])
  assert.notEqual(c1, fx.baseCommit)

  const startTool = fx.tools.get('hive_start_issue_review')
  const ghBefore = fx.readGhCalls()

  // Step 3: Manager explicitly designates developer itself (cwd is worktreeDir, NOT repoDir).
  // Must reject with REVIEWER_NOT_INDEPENDENT (NOT queued, NOT REVIEWER_WORKSPACE_MISMATCH).
  await assert.rejects(
    () => startTool.execute({ reference: `${OWNER}/${REPO}#1`, reviewer: 'session-dev-1' }, { agent: fx.manager }),
    error => error.code === 'REVIEWER_NOT_INDEPENDENT',
  )

  // Step 4: Manager explicitly designates native lineage fork child of developer.
  await assert.rejects(
    () => startTool.execute({ reference: `${OWNER}/${REPO}#1`, reviewer: 'session-dev-1-fork' }, { agent: fx.manager }),
    error => error.code === 'REVIEWER_NOT_INDEPENDENT',
  )

  // No side effects: no gh call, queue entry untouched, 0 reviews, 0 prompts.
  assert.equal(fx.readGhCalls(), ghBefore, 'rejected self/fork review must not call gh or have side effects')
  assert.equal(fx.host.reviewStore.list().length, 0)
  assert.equal(fx.prompts.length, 0)
  const afterRejectEntries = fx.entries()
  assert.equal(afterRejectEntries.length, 1)
  assert.equal(afterRejectEntries[0].auto, true)
  assert.equal(afterRejectEntries[0].deferred, true)
  assert.equal(afterRejectEntries[0].deferReasonCode, 'CANDIDATE_UNCHANGED')

  // Step 5: Valid independent reviewer (even with cwd === unrelated path checks error order below) starts c1 once.
  fx.resetListCalls()
  const started = await startTool.execute({ reference: `${OWNER}/${REPO}#1`, reviewer: 'session-reviewer-1' }, { agent: fx.manager })
  assert.equal(started.queued, undefined)
  assert.equal(started.record.status, 'in-review')
  assert.equal(started.record.currentCandidate.commit, c1)
  assert.equal(started.record.reviewer.sessionId, 'session-reviewer-1')
  assert.equal(started.briefing.outcome, 'accepted')
  assert.ok(fx.getListCalls() >= 2, 'must check independence at enqueue AND again at startIndependentReview')
  assert.equal(fx.host.reviewStore.list().length, 1)
  assert.equal(fx.prompts.length, 1)
  assert.equal(fx.prompts[0].sessionId, 'session-reviewer-1')
  assert.equal(fx.entries().filter(item => item.workKey === workKey).length, 1)
  assert.equal(fx.entries()[0].auto, undefined, 'replaced entry must become manual, not stay auto')
  assert.equal(fx.entries()[0].deferred, undefined, 'stale CANDIDATE_UNCHANGED deferral must be cleared')
  assert.equal(fx.entries()[0].status, 'running')

  // Step 6: Calling again with developer itself while running must still reject with REVIEWER_NOT_INDEPENDENT.
  await assert.rejects(
    () => startTool.execute({ reference: `${OWNER}/${REPO}#1`, reviewer: 'session-dev-1' }, { agent: fx.manager }),
    error => error.code === 'REVIEWER_NOT_INDEPENDENT',
  )
  assert.equal(fx.host.reviewStore.list().length, 1)
  assert.equal(fx.prompts.length, 1)
})

test('error order: non-independent reviewer in unrelated cwd still fails REVIEWER_NOT_INDEPENDENT, independent in unrelated cwd fails REVIEWER_WORKSPACE_MISMATCH', async t => {
  const fx = makeHarness(t, { reviewCapacity: 2 })
  const { record } = fx.registerIssue({ number: 1, wtDir: fx.worktreeDir, branch: 'issue/1', devSessionId: 'session-dev-1' })
  await fx.resume()
  fx.rows.get('session-dev-1').cwd = path.join(fx.root, 'unrelated')
  fx.host.executionStore.releaseSeat(record.id, { reason: 'settled:ok' })
  const startTool = fx.tools.get('hive_start_issue_review')

  await assert.rejects(
    () => startTool.execute({ reference: `${OWNER}/${REPO}#1`, reviewer: 'session-dev-1' }, { agent: fx.manager }),
    error => error.code === 'REVIEWER_NOT_INDEPENDENT',
  )
  await assert.rejects(
    () => startTool.execute({ reference: `${OWNER}/${REPO}#1`, reviewer: 'session-reviewer-other' }, { agent: fx.manager }),
    error => error.code === 'REVIEWER_WORKSPACE_MISMATCH',
  )
  assert.equal(fx.entries().length, 0)
  assert.equal(fx.prompts.length, 0)
})

test('rejected self/fork does not trigger REQUIRED_ACCEPTANCE_PENDING retry/tick and respects capacity/manual queue guards', async t => {
  const fx = makeHarness(t, { reviewCapacity: 1 })
  const issue1 = fx.registerIssue({ number: 1, wtDir: fx.worktreeDir, branch: 'issue/1', devSessionId: 'session-dev-1' })
  const issue2 = fx.registerIssue({ number: 2, wtDir: fx.worktree2Dir, branch: 'issue/2', devSessionId: 'session-dev-2' })
  await fx.resume()
  await fx.host.hiveRemote.setReviewCapacityOverride(1)

  fs.writeFileSync(path.join(fx.worktreeDir, 'a.txt'), 'a\n'); git(fx.worktreeDir, ['add', '.']); git(fx.worktreeDir, ['commit', '-m', 'c1'])
  fs.writeFileSync(path.join(fx.worktree2Dir, 'b.txt'), 'b\n'); git(fx.worktree2Dir, ['add', '.']); git(fx.worktree2Dir, ['commit', '-m', 'c2'])
  fx.host.executionStore.releaseSeat(issue1.record.id, { reason: 'fixture-settled' })
  fx.host.executionStore.releaseSeat(issue2.record.id, { reason: 'fixture-settled' })

  const startTool = fx.tools.get('hive_start_issue_review')
  // Occupy the single review slot with issue #2.
  const started2 = await startTool.execute({ reference: `${OWNER}/${REPO}#2`, reviewer: 'session-reviewer-2' }, { agent: fx.manager })
  assert.equal(started2.record.status, 'in-review')

  // Reject self/fork on #1 even while pool is full (must NOT enqueue).
  await assert.rejects(
    () => startTool.execute({ reference: `${OWNER}/${REPO}#1`, reviewer: 'session-dev-1' }, { agent: fx.manager }),
    error => error.code === 'REVIEWER_NOT_INDEPENDENT',
  )
  assert.equal(fx.entries().filter(item => item.workKey === 'review:' + issue1.ref.repoKey + '#1').length, 0)

  // Now enqueue a valid independent reviewer on #1 while capacity is full -> stays queued.
  const queued1 = await startTool.execute({ reference: `${OWNER}/${REPO}#1`, reviewer: 'session-reviewer-1' }, { agent: fx.manager })
  assert.equal(queued1.queued, true)
  assert.equal(queued1.entry.status, 'queued')

  // Lineage turns sour BEFORE slot frees up -> startup secondary check MUST still fail closed!
  fx.rows.get('session-reviewer-1').parentSessionId = 'session-dev-1'
  await fx.host.hiveRemote.setReviewCapacityOverride(2)
  const entry1 = fx.entries().find(item => item.workKey === 'review:' + issue1.ref.repoKey + '#1')
  assert.equal(entry1.status, 'start-failed')
  assert.match(entry1.error, /不能独立审查|血缘/)
  assert.equal(fx.host.reviewStore.list().filter(r => r.issueKey === issue1.ref.key).length, 0)
})

test('CANDIDATE_UNCHANGED auto entry is NOT cleared when candidate has NOT moved, and replaceQueued never replaces active or manual entries', async t => {
  const fx = makeHarness(t, { reviewCapacity: 2 })
  const { ref, record } = fx.registerIssue({ number: 1, wtDir: fx.worktreeDir, branch: 'issue/1', devSessionId: 'session-dev-1' })
  await fx.resume()
  fx.host.executionStore.releaseSeat(record.id, { reason: 'settled:no-commit' })
  const deferred = await fx.host.autoReviewCoordinator.noteSettled(record.id)
  assert.equal(deferred.reasonCode, 'CANDIDATE_UNCHANGED')

  const startTool = fx.tools.get('hive_start_issue_review')
  const stillQueued = await startTool.execute({ reference: `${OWNER}/${REPO}#1`, reviewer: 'session-reviewer-1' }, { agent: fx.manager })
  assert.equal(stillQueued.queued, true)
  assert.equal(stillQueued.entry.deferred, true)
  assert.equal(stillQueued.entry.deferReasonCode, 'CANDIDATE_UNCHANGED')
  assert.equal(stillQueued.entry.auto, true)

  // Unit check: replaceQueued refuses when replaceIf returns false, and never replaces running or manual entries.
  const pool = openReviewPool({ capacity: 1 })
  await pool.submit({ workKey: 'review:r#1', kind: 'initial-review', spaceId: 's1', auto: true, executionId: 'e1' })
  const activeRes = await pool.replaceQueued({ workKey: 'review:r#1', kind: 'initial-review', spaceId: 's1', auto: false })
  assert.equal(activeRes.replaced, false)
  assert.equal(activeRes.duplicate, true)

  await pool.submit({ workKey: 'review:r#2', kind: 'initial-review', spaceId: 's1', auto: false, payload: { tag: 'manual' } })
  const manualRes = await pool.replaceQueued({ workKey: 'review:r#2', kind: 'initial-review', spaceId: 's1', auto: false, payload: { tag: 'overwrite' } })
  assert.equal(manualRes.replaced, false)
  assert.equal(manualRes.duplicate, true)
})

test('stale CANDIDATE_UNCHANGED on issue #1 leaves unrelated deferred auto entry #2 untouched', async t => {
  const fx = makeHarness(t, { reviewCapacity: 2 })
  const issue1 = fx.registerIssue({ number: 1, wtDir: fx.worktreeDir, branch: 'issue/1', devSessionId: 'session-dev-1' })
  const issue2 = fx.registerIssue({ number: 2, wtDir: fx.worktree2Dir, branch: 'issue/2', devSessionId: 'session-dev-2' })
  await fx.resume()

  fx.host.executionStore.releaseSeat(issue1.record.id, { reason: 'settled:no-commit' })
  fx.host.executionStore.releaseSeat(issue2.record.id, { reason: 'settled:no-commit' })
  await fx.host.autoReviewCoordinator.noteSettled(issue1.record.id)
  await fx.host.autoReviewCoordinator.noteSettled(issue2.record.id)

  // Only #1 gets a real commit.
  fs.writeFileSync(path.join(fx.worktreeDir, 'c1.txt'), 'c1\n'); git(fx.worktreeDir, ['add', '.']); git(fx.worktreeDir, ['commit', '-m', 'c1'])
  const startTool = fx.tools.get('hive_start_issue_review')
  const started1 = await startTool.execute({ reference: `${OWNER}/${REPO}#1`, reviewer: 'session-reviewer-1' }, { agent: fx.manager })
  assert.equal(started1.record.status, 'in-review')

  const entry2 = fx.entries().find(item => item.workKey === 'review:' + issue2.ref.repoKey + '#2')
  assert.equal(entry2.status, 'queued')
  assert.equal(entry2.auto, true)
  assert.equal(entry2.deferred, true)
  assert.equal(entry2.deferReasonCode, 'CANDIDATE_UNCHANGED')
})