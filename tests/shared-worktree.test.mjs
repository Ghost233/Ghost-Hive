import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { openWorktreeStore } from '../plugin/dsh-ghost-hive/lib/worktree-store.js'
import {
  prepareIssueWorktree,
  releaseIssueWorktreeWriter,
  ensureIterationBranch,
  WorktreePreparationError,
} from '../plugin/dsh-ghost-hive/lib/worktree.js'
import { openIterationStore } from '../plugin/dsh-ghost-hive/lib/iteration-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore, REVIEW_AXES } from '../plugin/dsh-ghost-hive/lib/review-store.js'
import { openExecutionPrStore } from '../plugin/dsh-ghost-hive/lib/execution-pr-store.js'
import { createExecutionPr, ExecutionPrError } from '../plugin/dsh-ghost-hive/lib/execution-pr.js'
import { planDeliveredCleanup, reclaimDeliveredResources } from '../plugin/dsh-ghost-hive/lib/cleanup.js'

const execFileAsync = promisify(execFile)

async function git(cwd, args, options = {}) {
  return execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024, ...options })
}

async function initRepoFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-shared-wt-'))
  const remote = path.join(root, 'remote.git')
  const seed = path.join(root, 'seed')
  const repo = path.join(root, 'repo')
  const state = path.join(root, 'state')
  fs.mkdirSync(state, { recursive: true })
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test Bot',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test Bot',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  }
  await execFileAsync('git', ['init', '--bare', '-b', 'main', remote], { env })
  await execFileAsync('git', ['init', '-b', 'main', seed], { env })
  fs.writeFileSync(path.join(seed, 'README.md'), '# fixture\n')
  fs.writeFileSync(path.join(seed, '.gitignore'), '/.worktree/\n')
  await git(seed, ['add', '.'], { env })
  await git(seed, ['commit', '-m', 'init'], { env })
  await git(seed, ['remote', 'add', 'origin', remote], { env })
  await git(seed, ['push', '-u', 'origin', 'main'], { env })
  const baseCommit = (await git(seed, ['rev-parse', 'HEAD'], { env })).stdout.trim()

  // Second distinct commit on a separate branch for baseline-mismatch checks.
  await git(seed, ['checkout', '-b', 'alt-base'], { env })
  fs.writeFileSync(path.join(seed, 'alt.txt'), 'alt\n')
  await git(seed, ['add', 'alt.txt'], { env })
  await git(seed, ['commit', '-m', 'alt base'], { env })
  const altCommit = (await git(seed, ['rev-parse', 'HEAD'], { env })).stdout.trim()
  await git(seed, ['checkout', 'main'], { env })
  await git(seed, ['push', 'origin', 'alt-base'], { env })

  await execFileAsync('git', ['clone', remote, repo], { env })
  await git(repo, ['remote', 'set-url', 'origin', 'https://github.com/acme/widgets.git'], { env })
  await git(repo, ['remote', 'set-url', '--push', 'origin', remote], { env })
  // Override push URL identity check via expected remote URL for local fixture by keeping standard https url
  // and using exec wrapper only for fetch/push redirects.
  await git(repo, ['remote', 'set-url', 'origin', 'https://github.com/acme/widgets.git'], { env })
  await git(repo, ['remote', 'set-url', '--push', 'origin', 'https://github.com/acme/widgets.git'], { env })

  const space = {
    id: 'space-1',
    name: 'Acme Space',
    multiRepoMode: false,
    repo: {
      workspaceId: 'ws-1',
      workspaceTitle: 'repo',
      workspacePath: repo,
      repoName: 'widgets',
      displayName: 'widgets',
      remote: { host: 'github.com', owner: 'acme', repo: 'widgets', name: 'origin', url: 'https://github.com/acme/widgets.git' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { source: 'local', name: 'main', ref: 'refs/heads/main', remote: 'origin' },
      owner: { id: 'owner-1', role: 'repo-owner', displayName: 'widgets owner', sessionId: null },
    },
  }

  const makeIntake = (number, title, { parentKey = 'github.com/acme/widgets#100', main = false } = {}) => ({
    id: `intake-${number}`,
    spaceId: space.id,
    spaceName: space.name,
    mainSessionId: 'session-main-1',
    repoKey: 'github.com/acme/widgets',
    host: 'github.com',
    owner: 'acme',
    repo: 'widgets',
    number,
    title,
    url: `https://github.com/acme/widgets/issues/${number}`,
    issueState: 'OPEN',
    ...(main ? {} : { parentKey }),
    takeover: { state: 'taken-over', takenOverAt: new Date().toISOString(), sessionId: 'session-main-1', model: null },
    startIntent: { requested: true, requestedAt: new Date().toISOString(), sessionId: 'session-main-1', model: null },
    activity: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  })

  const makeSlot = intake => ({
    status: 'granted',
    slotId: `slot-${intake.number}`,
    spaceId: space.id,
    issueKey: `${intake.repoKey}#${intake.number}`,
  })

  const stores = {
    worktreeStore: openWorktreeStore(path.join(state, 'worktrees.json')),
    iterationStore: openIterationStore(path.join(state, 'iterations.json')),
    executionStore: openExecutionStore(path.join(state, 'executions.json')),
    reviewStore: openReviewStore(path.join(state, 'reviews.json')),
    executionPrStore: openExecutionPrStore(path.join(state, 'execution-prs.json')),
  }

  const exec = (file, args, options = {}) => execFileAsync(file, args, { ...options, env: { ...env, ...(options.env ?? {}) } })

  return {
    root, remote, repo, state, env, exec, baseCommit, altCommit, space, stores, makeIntake, makeSlot,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  }
}

async function commitInWorktree(wtPath, file, content, message, env) {
  fs.writeFileSync(path.join(wtPath, file), content)
  await git(wtPath, ['add', file], { env })
  await git(wtPath, ['commit', '-m', message], { env })
  return (await git(wtPath, ['rev-parse', 'HEAD'], { env })).stdout.trim()
}

function recordSettledAndReviewed({ fixture, intake, wtRecord, headCommit, sessionId }) {
  const slot = fixture.makeSlot(intake)
  const { record: execution } = fixture.stores.executionStore.acquireSeat({ space: fixture.space, intake, slot })
  const settled = fixture.stores.executionStore.update(execution.id, next => {
    next.worktreeId = wtRecord.id
    next.worktreePath = wtRecord.path
    next.branch = wtRecord.branch
    next.baseCommit = wtRecord.baseCommit
    next.issueBaseCommit = wtRecord.issueBaseCommit ?? wtRecord.baseCommit
    next.sharedDelivery = wtRecord.sharedDelivery ?? null
    next.originalSessionId = sessionId
    next.sessionId = sessionId
    next.sessions = [{ sessionId, openedAt: new Date().toISOString(), reason: 'initial', replaces: null, verifiedAt: new Date().toISOString(), workspaceId: 'ws-exec' }]
    next.status = 'settled'
  })
  fixture.stores.executionStore.releaseSeat(execution.id, { reason: 'settled', evidence: { head: headCommit } })

  const review = fixture.stores.reviewStore.start({
    space: fixture.space,
    intake,
    executionId: settled.id,
    executorSessionId: sessionId,
    worktreePath: wtRecord.path,
    branch: wtRecord.branch,
    baseCommit: wtRecord.issueBaseCommit ?? wtRecord.baseCommit,
    requirements: { source: intake.url, title: intake.title, body: 'fixture issue body' },
    reviewer: { sessionId: `reviewer-${intake.number}`, agentId: 'reviewer', model: null },
    candidateCommit: headCommit,
  })
  const axes = Object.fromEntries(REVIEW_AXES.map(axis => [axis, { checked: true, evidence: 'ok' }]))
  const submitted = fixture.stores.reviewStore.submitRound(review.id, {
    reviewerSessionId: `reviewer-${intake.number}`,
    axes,
    findings: [],
    skills: [],
    changedFiles: [],
    tests: [{ command: 'node --test', exitCode: 0, summary: 'pass', native: { sessionId, seq: 1, head: headCommit, cwd: wtRecord.path } }],
  })
  assert.equal(submitted.record.status, 'passed')
  return { execution: fixture.stores.executionStore.getById(execution.id), review: submitted.record }
}

function makeFakePrAdapter({ failUpdateOnce = false } = {}) {
  const state = { nextNumber: 10, pulls: new Map(), calls: [], failUpdateOnce }
  return {
    state,
    async create(request) {
      state.calls.push({ op: 'create', head: request.head, base: request.base, sha: request.candidateCommit, body: request.body })
      const number = state.nextNumber++
      const url = `https://github.com/${request.owner}/${request.repo}/pull/${number}`
      state.pulls.set(number, {
        number,
        url,
        state: 'open',
        base: { owner: request.owner, repo: request.repo },
        baseRefName: request.base,
        head: { owner: request.owner, repo: request.repo },
        headRefName: request.head,
        headSha: request.candidateCommit,
        body: request.body,
      })
      return { number, url }
    },
    async pushHead(request) {
      state.calls.push({ op: 'pushHead', head: request.head, sha: request.candidateCommit })
      return { head: request.head, headSha: request.candidateCommit }
    },
    async update(request) {
      state.calls.push({ op: 'update', number: request.number, sha: request.candidateCommit, body: request.body })
      if (state.failUpdateOnce) {
        state.failUpdateOnce = false
        throw Object.assign(new Error('transient PATCH failure'), { phase: 'update', code: 'PR_UPDATE_UNKNOWN' })
      }
      const existing = state.pulls.get(request.number)
      assert.ok(existing, 'PR must exist before update')
      existing.body = request.body
      existing.headSha = request.candidateCommit
      return { number: existing.number, body: existing.body }
    },
    async read(request) {
      state.calls.push({ op: 'read', number: request.number })
      const existing = state.pulls.get(request.number)
      if (!existing) throw new Error('PR not found')
      return structuredClone(existing)
    },
    async find(request) {
      state.calls.push({ op: 'find', head: request.head })
      return [...state.pulls.values()].filter(item => item.headRefName === request.head).map(item => structuredClone(item))
    },
    async inspectRemoteHead(request) {
      state.calls.push({ op: 'inspectRemoteHead', head: request.head })
      const match = [...state.pulls.values()].find(item => item.headRefName === request.head)
      return match ? { exists: true, sha: match.headSha } : { exists: false, sha: null }
    },
  }
}

test('serial shared delivery reuses one worktree/branch and tracks per-issue commit baseline', async () => {
  const f = await initRepoFixture()
  try {
    const i1 = f.makeIntake(1, 'First ticket')
    const i2 = f.makeIntake(2, 'Second ticket')
    const p1 = await prepareIssueWorktree({
      space: f.space, intake: i1, slot: f.makeSlot(i1),
      store: f.stores.worktreeStore, iterationStore: f.stores.iterationStore, exec: f.exec, env: f.env,
      sharedDelivery: { key: 'delivery-serial-1', mode: 'serial' },
    })
    assert.equal(p1.record.sharedDelivery.key, 'delivery-serial-1')
    assert.equal(p1.record.sharedDelivery.primaryIssueKey, 'github.com/acme/widgets#1')
    assert.equal(p1.record.sharedDelivery.mode, 'serial')
    assert.equal(p1.record.issueBaseCommit, p1.record.baseCommit)
    assert.equal(f.stores.worktreeStore.getWriter(p1.record.id).issueKey, 'github.com/acme/widgets#1')

    const c1 = await commitInWorktree(p1.record.path, 'a.txt', 'one\n', 'feat: issue 1', f.env)
    const rel = await releaseIssueWorktreeWriter({
      space: f.space, intake: i1, store: f.stores.worktreeStore, exec: f.exec, reason: 'hand-off',
    })
    assert.equal(rel.released, true)
    assert.equal(f.stores.worktreeStore.getWriter(p1.record.id), null)

    const p2 = await prepareIssueWorktree({
      space: f.space, intake: i2, slot: f.makeSlot(i2),
      store: f.stores.worktreeStore, iterationStore: f.stores.iterationStore, exec: f.exec, env: f.env,
      sharedDelivery: { key: 'delivery-serial-1', mode: 'serial' },
    })
    assert.equal(p2.record.path, p1.record.path)
    assert.equal(p2.record.branch, p1.record.branch)
    assert.equal(p2.record.baseCommit, p1.record.baseCommit)
    assert.equal(p2.record.issueBaseCommit, c1)
    assert.equal(p2.record.sharedDelivery.primaryIssueKey, 'github.com/acme/widgets#1')
    assert.equal(f.stores.worktreeStore.getWriter(p2.record.id).issueKey, 'github.com/acme/widgets#2')

    // Reopening from disk preserves shared delivery records and writer lock.
    const reloaded = openWorktreeStore(path.join(f.state, 'worktrees.json'))
    assert.equal(reloaded.list().length, 2)
    assert.equal(reloaded.getWriter(p2.record.id).issueKey, 'github.com/acme/widgets#2')
  } finally {
    f.cleanup()
  }
})

test('concurrent writer conflict rejects second issue without registering or mutating shared scene', async () => {
  const f = await initRepoFixture()
  try {
    const i1 = f.makeIntake(1, 'First')
    const i2 = f.makeIntake(2, 'Second')
    const p1 = await prepareIssueWorktree({
      space: f.space, intake: i1, slot: f.makeSlot(i1),
      store: f.stores.worktreeStore, iterationStore: f.stores.iterationStore, exec: f.exec, env: f.env,
      sharedDelivery: { key: 'delivery-lock', mode: 'serial' },
    })
    await assert.rejects(
      () => prepareIssueWorktree({
        space: f.space, intake: i2, slot: f.makeSlot(i2),
        store: f.stores.worktreeStore, iterationStore: f.stores.iterationStore, exec: f.exec, env: f.env,
        sharedDelivery: { key: 'delivery-lock', mode: 'serial' },
      }),
      err => err instanceof WorktreePreparationError && err.code === 'SHARED_WORKTREE_WRITER_CONFLICT',
    )
    assert.equal(f.stores.worktreeStore.getByIssue(i2.repoKey, i2.number), undefined)
    assert.equal(f.stores.worktreeStore.getWriter(p1.record.id).issueKey, 'github.com/acme/widgets#1')

    // Simultaneous race for the same delivery key allows exactly one writer.
    const i3 = f.makeIntake(3, 'Race A')
    const i4 = f.makeIntake(4, 'Race B')
    const results = await Promise.allSettled([
      prepareIssueWorktree({
        space: f.space, intake: i3, slot: f.makeSlot(i3),
        store: f.stores.worktreeStore, iterationStore: f.stores.iterationStore, exec: f.exec, env: f.env,
        sharedDelivery: { key: 'delivery-race', mode: 'serial' },
      }),
      prepareIssueWorktree({
        space: f.space, intake: i4, slot: f.makeSlot(i4),
        store: f.stores.worktreeStore, iterationStore: f.stores.iterationStore, exec: f.exec, env: f.env,
        sharedDelivery: { key: 'delivery-race', mode: 'serial' },
      }),
    ])
    const fulfilled = results.filter(r => r.status === 'fulfilled')
    const rejected = results.filter(r => r.status === 'rejected')
    assert.equal(fulfilled.length, 1)
    assert.equal(rejected.length, 1)
    assert.equal(rejected[0].reason.code, 'SHARED_WORKTREE_WRITER_CONFLICT')
  } finally {
    f.cleanup()
  }
})

test('dirty uncommitted changes block writer release and cannot leak into another issue', async () => {
  const f = await initRepoFixture()
  try {
    const i1 = f.makeIntake(1, 'Dirty writer')
    const i2 = f.makeIntake(2, 'Next writer')
    const p1 = await prepareIssueWorktree({
      space: f.space, intake: i1, slot: f.makeSlot(i1),
      store: f.stores.worktreeStore, iterationStore: f.stores.iterationStore, exec: f.exec, env: f.env,
      sharedDelivery: { key: 'delivery-dirty', mode: 'serial' },
    })
    fs.writeFileSync(path.join(p1.record.path, 'wip.txt'), 'uncommitted work\n')

    await assert.rejects(
      () => releaseIssueWorktreeWriter({
        space: f.space, intake: i1, store: f.stores.worktreeStore, exec: f.exec, reason: 'try release',
      }),
      err => err instanceof WorktreePreparationError && err.code === 'SHARED_WORKTREE_DIRTY',
    )
    assert.equal(f.stores.worktreeStore.getWriter(p1.record.id).issueKey, 'github.com/acme/widgets#1')

    // Even if the writer lock were somehow cleared externally, dirty files block #2 from entering.
    f.stores.worktreeStore.update(p1.record.id, next => { next.writer = null })
    await assert.rejects(
      () => prepareIssueWorktree({
        space: f.space, intake: i2, slot: f.makeSlot(i2),
        store: f.stores.worktreeStore, iterationStore: f.stores.iterationStore, exec: f.exec, env: f.env,
        sharedDelivery: { key: 'delivery-dirty', mode: 'serial' },
      }),
      err => err instanceof WorktreePreparationError && err.code === 'SHARED_WORKTREE_DIRTY',
    )
    assert.equal(f.stores.worktreeStore.getByIssue(i2.repoKey, i2.number), undefined)
    assert.equal(fs.readFileSync(path.join(p1.record.path, 'wip.txt'), 'utf8'), 'uncommitted work\n')
  } finally {
    f.cleanup()
  }
})

test('parallel, independent delivery, and different baseline are isolated or refused', async () => {
  const f = await initRepoFixture()
  try {
    const i1 = f.makeIntake(1, 'Base shared')
    const i2 = f.makeIntake(2, 'Parallel isolated')
    const i3 = f.makeIntake(3, 'Independent isolated')
    const i4 = f.makeIntake(4, 'Wrong delivery')
    const i5 = f.makeIntake(5, 'Wrong baseline')
    const i6 = f.makeIntake(6, 'Try join independent')

    const p1 = await prepareIssueWorktree({
      space: f.space, intake: i1, slot: f.makeSlot(i1),
      store: f.stores.worktreeStore, iterationStore: f.stores.iterationStore, exec: f.exec, env: f.env,
      sharedDelivery: { key: 'delivery-iso', mode: 'serial' },
    })
    // Parallel write isolates into its own worktree and branch.
    const p2 = await prepareIssueWorktree({
      space: f.space, intake: i2, slot: f.makeSlot(i2),
      store: f.stores.worktreeStore, iterationStore: f.stores.iterationStore, exec: f.exec, env: f.env,
      sharedDelivery: { key: 'delivery-iso', mode: 'parallel' },
    })
    assert.notEqual(p2.record.path, p1.record.path)
    assert.notEqual(p2.record.branch, p1.record.branch)
    assert.equal(p2.record.sharedDelivery, undefined)
    assert.equal(p2.isolated, true)

    // Independent delivery isolates into its own worktree and blocks later sharing onto it.
    const p3 = await prepareIssueWorktree({
      space: f.space, intake: i3, slot: f.makeSlot(i3),
      store: f.stores.worktreeStore, iterationStore: f.stores.iterationStore, exec: f.exec, env: f.env,
      sharedDelivery: { key: 'delivery-indep', mode: 'independent' },
    })
    assert.notEqual(p3.record.path, p1.record.path)
    assert.equal(p3.isolated, true)

    await assert.rejects(
      () => prepareIssueWorktree({
        space: f.space, intake: i6, slot: f.makeSlot(i6),
        store: f.stores.worktreeStore, iterationStore: f.stores.iterationStore, exec: f.exec, env: f.env,
        sharedDelivery: { key: 'delivery-indep', fromIssue: 3, mode: 'serial' },
      }),
      err => err instanceof WorktreePreparationError && err.code === 'SHARED_WORKTREE_INDEPENDENT_DELIVERY',
    )

    await releaseIssueWorktreeWriter({
      space: f.space, intake: i1, store: f.stores.worktreeStore, exec: f.exec, reason: 'done',
    })

    // Different delivery key targeting #1 is refused.
    await assert.rejects(
      () => prepareIssueWorktree({
        space: f.space, intake: i4, slot: f.makeSlot(i4),
        store: f.stores.worktreeStore, iterationStore: f.stores.iterationStore, exec: f.exec, env: f.env,
        sharedDelivery: { key: 'delivery-other', fromIssue: 1, mode: 'serial' },
      }),
      err => err instanceof WorktreePreparationError && err.code === 'SHARED_WORKTREE_DELIVERY_MISMATCH',
    )

    // Different startPoint baseline is refused.
    await assert.rejects(
      () => prepareIssueWorktree({
        space: f.space, intake: i5, slot: f.makeSlot(i5),
        store: f.stores.worktreeStore, iterationStore: f.stores.iterationStore, exec: f.exec, env: f.env,
        startPoint: f.altCommit,
        sharedDelivery: { key: 'delivery-iso', mode: 'serial' },
      }),
      err => err instanceof WorktreePreparationError && err.code === 'SHARED_WORKTREE_BASE_MISMATCH',
    )

    // Resuming an already-shared issue in parallel/independent mode is refused.
    await assert.rejects(
      () => prepareIssueWorktree({
        space: f.space, intake: i1, slot: f.makeSlot(i1),
        store: f.stores.worktreeStore, iterationStore: f.stores.iterationStore, exec: f.exec, env: f.env,
        sharedDelivery: { key: 'delivery-iso', mode: 'parallel' },
      }),
      err => err instanceof WorktreePreparationError && err.code === 'SHARED_WORKTREE_MODE_MISMATCH',
    )
  } finally {
    f.cleanup()
  }
})

test('shared delivery reuses ONE PR with per-issue traceability and recovers cleanly from PATCH failure', async () => {
  const f = await initRepoFixture()
  try {
    const i1 = f.makeIntake(1, 'Part one')
    const i2 = f.makeIntake(2, 'Part two')
    const p1 = await prepareIssueWorktree({
      space: f.space, intake: i1, slot: f.makeSlot(i1),
      store: f.stores.worktreeStore, iterationStore: f.stores.iterationStore, exec: f.exec, env: f.env,
      sharedDelivery: { key: 'delivery-pr', mode: 'serial' },
    })
    const c1 = await commitInWorktree(p1.record.path, 'part1.txt', '1\n', 'feat: part 1', f.env)
    recordSettledAndReviewed({ fixture: f, intake: i1, wtRecord: p1.record, headCommit: c1, sessionId: 'sess-1' })

    const adapter = makeFakePrAdapter({ failUpdateOnce: true })
    const pr1 = await createExecutionPr({
      space: f.space, intake: i1,
      executionStore: f.stores.executionStore, reviewStore: f.stores.reviewStore,
      iterationStore: f.stores.iterationStore, prStore: f.stores.executionPrStore,
      worktreeStore: f.stores.worktreeStore, prAdapter: adapter, exec: f.exec,
    })
    assert.equal(pr1.record.status, 'created')
    assert.equal(pr1.record.pr.number, 10)
    assert.equal(adapter.state.calls.filter(c => c.op === 'create').length, 1)

    await releaseIssueWorktreeWriter({
      space: f.space, intake: i1, store: f.stores.worktreeStore, exec: f.exec, reason: 'part-1-pr-created',
    })
    const p2 = await prepareIssueWorktree({
      space: f.space, intake: i2, slot: f.makeSlot(i2),
      store: f.stores.worktreeStore, iterationStore: f.stores.iterationStore, exec: f.exec, env: f.env,
      sharedDelivery: { key: 'delivery-pr', mode: 'serial' },
    })
    const c2 = await commitInWorktree(p2.record.path, 'part2.txt', '2\n', 'feat: part 2', f.env)
    recordSettledAndReviewed({ fixture: f, intake: i2, wtRecord: p2.record, headCommit: c2, sessionId: 'sess-2' })

    // First attempt pushes HEAD, fails PATCH once -> stays pending-verification without calling create.
    await assert.rejects(
      () => createExecutionPr({
        space: f.space, intake: i2,
        executionStore: f.stores.executionStore, reviewStore: f.stores.reviewStore,
        iterationStore: f.stores.iterationStore, prStore: f.stores.executionPrStore,
        worktreeStore: f.stores.worktreeStore, prAdapter: adapter, exec: f.exec,
      }),
      err => err instanceof ExecutionPrError && err.code === 'PR_UNVERIFIED_PENDING',
    )
    assert.equal(adapter.state.calls.filter(c => c.op === 'create').length, 1)
    assert.equal(adapter.state.calls.filter(c => c.op === 'pushHead').length, 1)

    // Retry completes update on PR #10 and traces BOTH issues with exact commit ranges and files.
    const pr2 = await createExecutionPr({
      space: f.space, intake: i2,
      executionStore: f.stores.executionStore, reviewStore: f.stores.reviewStore,
      iterationStore: f.stores.iterationStore, prStore: f.stores.executionPrStore,
      worktreeStore: f.stores.worktreeStore, prAdapter: adapter, exec: f.exec,
    })
    assert.equal(pr2.record.status, 'created')
    assert.equal(pr2.record.pr.number, 10)
    assert.equal(pr2.record.sharedPrFrom, pr1.record.id)
    assert.equal(pr2.record.contributions.length, 2)
    assert.equal(adapter.state.calls.filter(c => c.op === 'create').length, 1)
    const body = adapter.state.pulls.get(10).body
    assert.match(body, /## 逐单追溯/)
    assert.match(body, /github\.com\/acme\/widgets#1/)
    assert.match(body, /github\.com\/acme\/widgets#2/)
    assert.match(body, /part1\.txt/)
    assert.match(body, /part2\.txt/)
    assert.match(body, new RegExp(c1.slice(0, 12)))
    assert.match(body, new RegExp(c2.slice(0, 12)))

    // Repeating after created is a no-op.
    const callsBefore = adapter.state.calls.length
    const pr2Again = await createExecutionPr({
      space: f.space, intake: i2,
      executionStore: f.stores.executionStore, reviewStore: f.stores.reviewStore,
      iterationStore: f.stores.iterationStore, prStore: f.stores.executionPrStore,
      worktreeStore: f.stores.worktreeStore, prAdapter: adapter, exec: f.exec,
    })
    assert.equal(pr2Again.created, false)
    assert.equal(pr2Again.record.pr.number, 10)
    assert.equal(adapter.state.calls.length, callsBefore)
  } finally {
    f.cleanup()
  }
})

test('cleanup conservatively preserves shared worktrees in plan and reverify phases', async () => {
  const f = await initRepoFixture()
  try {
    const main = f.makeIntake(100, 'Main delivery', { main: true })
    main.plan = {
      revision: 1,
      items: [
        { key: `${main.repoKey}#100`, repoKey: main.repoKey, number: 100, role: 'root', included: true, state: 'included' },
        { key: `${main.repoKey}#1`, repoKey: main.repoKey, number: 1, role: 'child', included: true, state: 'included' },
        { key: `${main.repoKey}#2`, repoKey: main.repoKey, number: 2, role: 'child', included: true, state: 'included' },
      ],
    }
    const i1 = f.makeIntake(1, 'Child 1')
    const i2 = f.makeIntake(2, 'Child 2')
    const p1 = await prepareIssueWorktree({
      space: f.space, intake: i1, slot: f.makeSlot(i1),
      store: f.stores.worktreeStore, iterationStore: f.stores.iterationStore, exec: f.exec, env: f.env,
      sharedDelivery: { key: 'delivery-clean', mode: 'serial' },
    })
    const c1 = await commitInWorktree(p1.record.path, 'c1.txt', '1\n', 'feat: c1', f.env)
    recordSettledAndReviewed({ fixture: f, intake: i1, wtRecord: p1.record, headCommit: c1, sessionId: 's1' })
    await releaseIssueWorktreeWriter({
      space: f.space, intake: i1, store: f.stores.worktreeStore, exec: f.exec, reason: 'done',
    })
    const p2 = await prepareIssueWorktree({
      space: f.space, intake: i2, slot: f.makeSlot(i2),
      store: f.stores.worktreeStore, iterationStore: f.stores.iterationStore, exec: f.exec, env: f.env,
      sharedDelivery: { key: 'delivery-clean', mode: 'serial' },
    })
    const c2 = await commitInWorktree(p2.record.path, 'c2.txt', '2\n', 'feat: c2', f.env)
    recordSettledAndReviewed({ fixture: f, intake: i2, wtRecord: p2.record, headCommit: c2, sessionId: 's2' })
    await releaseIssueWorktreeWriter({
      space: f.space, intake: i2, store: f.stores.worktreeStore, exec: f.exec, reason: 'done',
    })

    const plan = await planDeliveredCleanup({
      space: f.space,
      intake: main,
      worktreeStore: f.stores.worktreeStore,
      iterationStore: f.stores.iterationStore,
      executionStore: f.stores.executionStore,
      reviewStore: f.stores.reviewStore,
      exec: f.exec,
      sessionRecovery: async () => ({ recoverable: true, evidence: 'ok' }),
    })
    const wtResources = plan.resources.filter(r => r.kind === 'worktree')
    assert.equal(wtResources.length, 2)
    for (const r of wtResources) {
      assert.equal(r.action, 'preserve')
      assert.ok(r.reasons.some(reason => ['DELIVERY_SUMMARY_REQUIRED', 'BRANCH_NOT_DELIVERED'].includes(reason.code)), JSON.stringify(r.reasons))
    }
    const iterResource = plan.resources.find(r => r.kind === 'iteration-branch')
    assert.equal(iterResource.action, 'preserve')

    // Even if a forged plan asks to reclaim, reclaimDeliveredResources re-verifies and preserves it.
    const forgedPlan = structuredClone(plan)
    forgedPlan.resources = forgedPlan.resources.map(r => r.kind === 'worktree' ? { ...r, action: 'reclaim', reasons: [] } : r)
    const reclaimed = await reclaimDeliveredResources(forgedPlan, {
      exec: f.exec,
      stores: f.stores,
      space: f.space,
      sessionRecovery: async () => ({ recoverable: true, evidence: 'ok' }),
    })
    assert.equal(reclaimed.reclaimed.length, 0)
    assert.equal(fs.existsSync(p1.record.path), true)
  } finally {
    f.cleanup()
  }
})

test('worktree store still rejects duplicate path or branch for non-shared records', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-wt-store-'))
  try {
    const store = openWorktreeStore(path.join(dir, 'worktrees.json'))
    const base = 'a'.repeat(40)
    store.register({
      spaceId: 'space-1', repoKey: 'github.com/acme/widgets', number: 1,
      path: path.join(dir, 'wt-1'), repoIdentity: path.join(dir, '.git'),
      branch: 'issue/1-a', baseRef: 'refs/heads/main', baseCommit: base,
    })
    assert.throws(
      () => store.register({
        spaceId: 'space-1', repoKey: 'github.com/acme/widgets', number: 2,
        path: path.join(dir, 'wt-1'), repoIdentity: path.join(dir, '.git'),
        branch: 'issue/2-b', baseRef: 'refs/heads/main', baseCommit: base,
      }),
      err => err.code === 'WORKTREE_PATH_REGISTERED',
    )
    assert.throws(
      () => store.register({
        spaceId: 'space-1', repoKey: 'github.com/acme/widgets', number: 2,
        path: path.join(dir, 'wt-2'), repoIdentity: path.join(dir, '.git'),
        branch: 'issue/1-a', baseRef: 'refs/heads/main', baseCommit: base,
      }),
      err => err.code === 'WORKTREE_BRANCH_REGISTERED',
    )
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('sharedDelivery rejects forbidden path/branch fields and conflicts with noWorktree mode', async () => {
  const f = await initRepoFixture()
  try {
    const i1 = f.makeIntake(1, 'Forbidden field')
    for (const extra of [{ path: '/tmp/evil' }, { worktreePath: '/tmp/evil' }, { branch: 'main' }, { baseRef: 'refs/heads/main' }]) {
      await assert.rejects(
        () => prepareIssueWorktree({
          space: f.space, intake: i1, slot: f.makeSlot(i1),
          store: f.stores.worktreeStore, iterationStore: f.stores.iterationStore, exec: f.exec, env: f.env,
          sharedDelivery: { key: 'delivery-forbid', mode: 'serial', ...extra },
        }),
        err => err instanceof WorktreePreparationError && err.code === 'SHARED_DELIVERY_FORBIDDEN_FIELD',
      )
    }
    const iNoWt = { ...f.makeIntake(2, 'No worktree'), noWorktree: true }
    await assert.rejects(
      () => prepareIssueWorktree({
        space: f.space, intake: iNoWt, slot: f.makeSlot(iNoWt),
        store: f.stores.worktreeStore, iterationStore: f.stores.iterationStore, exec: f.exec, env: f.env,
        sharedDelivery: { key: 'delivery-nowt', mode: 'serial' },
      }),
      err => err instanceof WorktreePreparationError && err.code === 'SHARED_WORKTREE_NOWORKTREE_CONFLICT',
    )
    assert.equal(f.stores.worktreeStore.list().length, 0)
  } finally {
    f.cleanup()
  }
})

test('shared PR preserves first issue and human body/title, requires real body on readback, and avoids duplicate PATCH on unknown outcome', async () => {
  const f = await initRepoFixture()
  try {
    const i1 = f.makeIntake(1, 'Part one')
    const i2 = f.makeIntake(2, 'Part two')
    const p1 = await prepareIssueWorktree({
      space: f.space, intake: i1, slot: f.makeSlot(i1),
      store: f.stores.worktreeStore, iterationStore: f.stores.iterationStore, exec: f.exec, env: f.env,
      sharedDelivery: { key: 'delivery-preserve', mode: 'serial' },
    })
    const c1 = await commitInWorktree(p1.record.path, 'one.txt', '1\n', 'feat: one', f.env)
    recordSettledAndReviewed({ fixture: f, intake: i1, wtRecord: p1.record, headCommit: c1, sessionId: 's1' })

    const adapter = makeFakePrAdapter()
    const pr1 = await createExecutionPr({
      space: f.space, intake: i1,
      executionStore: f.stores.executionStore, reviewStore: f.stores.reviewStore,
      iterationStore: f.stores.iterationStore, prStore: f.stores.executionPrStore,
      worktreeStore: f.stores.worktreeStore, prAdapter: adapter, exec: f.exec,
    })
    const pull = adapter.state.pulls.get(pr1.record.pr.number)
    pull.title = 'Human-edited title'
    const firstIssueBody = pull.body
    pull.body = 'MANUAL-HEADER-NOTE\n\n' + firstIssueBody + '\n\nMANUAL-FOOTER-NOTE'

    await releaseIssueWorktreeWriter({ space: f.space, intake: i1, store: f.stores.worktreeStore, executionStore: f.stores.executionStore, exec: f.exec, reason: 'done-1' })
    const p2 = await prepareIssueWorktree({
      space: f.space, intake: i2, slot: f.makeSlot(i2),
      store: f.stores.worktreeStore, iterationStore: f.stores.iterationStore, exec: f.exec, env: f.env,
      sharedDelivery: { key: 'delivery-preserve', mode: 'serial' },
    })
    const c2 = await commitInWorktree(p2.record.path, 'two.txt', '2\n', 'feat: two', f.env)
    recordSettledAndReviewed({ fixture: f, intake: i2, wtRecord: p2.record, headCommit: c2, sessionId: 's2' })

    // 1) Read failure before PATCH must stay pending with ZERO update calls.
    let readMode = 'fail'
    let updateMode = 'ok'
    const guardedAdapter = {
      ...adapter,
      async read(req) {
        adapter.state.calls.push({ op: 'read-guarded', mode: readMode })
        if (readMode === 'fail') throw new Error('temporary read failure')
        const snap = await adapter.read(req)
        if (readMode === 'null-body') return { ...snap, body: null }
        if (readMode === 'drop-manual') return { ...snap, body: snap.body.replace('MANUAL-HEADER-NOTE', '') }
        return snap
      },
      async update(req) {
        assert.equal(req.title, undefined, 'shared PR update must not overwrite existing title')
        if (updateMode === 'land-then-throw') {
          await adapter.update(req)
          updateMode = 'ok'
          throw Object.assign(new Error('lost response after PATCH landed'), { phase: 'update', code: 'PR_UPDATE_UNKNOWN' })
        }
        return adapter.update(req)
      },
    }

    await assert.rejects(
      () => createExecutionPr({
        space: f.space, intake: i2,
        executionStore: f.stores.executionStore, reviewStore: f.stores.reviewStore,
        iterationStore: f.stores.iterationStore, prStore: f.stores.executionPrStore,
        worktreeStore: f.stores.worktreeStore, prAdapter: guardedAdapter, exec: f.exec,
      }),
      err => err instanceof ExecutionPrError && err.code === 'PR_UNVERIFIED_PENDING',
    )
    assert.equal(adapter.state.calls.filter(c => c.op === 'update').length, 0)

    // 1b) Empty/whitespace remote body before PATCH must refuse without overwriting existing PR body.
    readMode = 'blank-body'
    const origGuardedRead = guardedAdapter.read
    guardedAdapter.read = async req => {
      const snap = await adapter.read(req)
      if (readMode === 'blank-body') return { ...snap, body: '   ' }
      return snap
    }
    await assert.rejects(
      () => createExecutionPr({
        space: f.space, intake: i2,
        executionStore: f.stores.executionStore, reviewStore: f.stores.reviewStore,
        iterationStore: f.stores.iterationStore, prStore: f.stores.executionPrStore,
        worktreeStore: f.stores.worktreeStore, prAdapter: guardedAdapter, exec: f.exec,
      }),
      err => err instanceof ExecutionPrError && err.code === 'PR_UNVERIFIED_PENDING',
    )
    assert.equal(adapter.state.calls.filter(c => c.op === 'update').length, 0)
    guardedAdapter.read = origGuardedRead

    // 2) Readback with null body after PATCH must NOT settle as created.
    readMode = 'ok'
    const origRead = guardedAdapter.read
    let reads = 0
    guardedAdapter.read = async req => {
      reads += 1
      if (reads === 2) return { ...(await adapter.read(req)), body: null }
      return origRead(req)
    }
    await assert.rejects(
      () => createExecutionPr({
        space: f.space, intake: i2,
        executionStore: f.stores.executionStore, reviewStore: f.stores.reviewStore,
        iterationStore: f.stores.iterationStore, prStore: f.stores.executionPrStore,
        worktreeStore: f.stores.worktreeStore, prAdapter: guardedAdapter, exec: f.exec,
      }),
      err => err instanceof ExecutionPrError && err.code === 'PR_READBACK_INVALID',
    )
    assert.equal(adapter.state.calls.filter(c => c.op === 'update').length, 1)
    assert.equal(f.stores.executionPrStore.findBySharedDelivery(f.space.id, i2.repoKey, 'delivery-preserve').pr.number, pr1.record.pr.number)

    // 3) Retry reads the already-landed remote body and settles with ZERO duplicate PATCH calls.
    guardedAdapter.read = origRead
    const settled = await createExecutionPr({
      space: f.space, intake: i2,
      executionStore: f.stores.executionStore, reviewStore: f.stores.reviewStore,
      iterationStore: f.stores.iterationStore, prStore: f.stores.executionPrStore,
      worktreeStore: f.stores.worktreeStore, prAdapter: guardedAdapter, exec: f.exec,
    })
    assert.equal(settled.record.status, 'created')
    assert.equal(settled.updated, false)
    assert.equal(adapter.state.calls.filter(c => c.op === 'update').length, 1)
    assert.equal(pull.title, 'Human-edited title')
    assert.ok(pull.body.includes('MANUAL-HEADER-NOTE'))
    assert.ok(pull.body.includes('MANUAL-FOOTER-NOTE'))
    assert.ok(pull.body.includes('github.com/acme/widgets#1'))
    assert.ok(pull.body.includes('github.com/acme/widgets#2'))
    assert.ok(pull.body.includes('one.txt'))
    assert.ok(pull.body.includes('two.txt'))
    assert.ok(pull.body.includes('## 摘要'))
  } finally {
    f.cleanup()
  }
})

test('releaseIssueWorktreeWriter refuses when execution still holds seat or has in-flight delivery', async () => {
  const f = await initRepoFixture()
  try {
    const i1 = f.makeIntake(1, 'In flight')
    const p1 = await prepareIssueWorktree({
      space: f.space, intake: i1, slot: f.makeSlot(i1),
      store: f.stores.worktreeStore, iterationStore: f.stores.iterationStore, exec: f.exec, env: f.env,
      sharedDelivery: { key: 'delivery-flight', mode: 'serial' },
    })
    const { record: execRec } = f.stores.executionStore.acquireSeat({ space: f.space, intake: i1, slot: f.makeSlot(i1) })
    f.stores.executionStore.update(execRec.id, next => {
      next.worktreeId = p1.record.id
      next.worktreePath = p1.record.path
      next.branch = p1.record.branch
      next.deliveries.push({ id: 'd-1', sessionId: 's1', requestedAt: new Date().toISOString(), acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, endError: null, modelFailure: null, provider: null, model: null, status: 'requested', error: null })
      next.seats.at(-1).deliveryId = 'd-1'
    })
    await assert.rejects(
      () => releaseIssueWorktreeWriter({
        space: f.space, intake: i1, store: f.stores.worktreeStore, executionStore: f.stores.executionStore, exec: f.exec,
      }),
      err => err instanceof WorktreePreparationError && err.code === 'SHARED_WORKTREE_DELIVERY_IN_FLIGHT',
    )
    assert.equal(f.stores.worktreeStore.getWriter(p1.record.id).issueKey, 'github.com/acme/widgets#1')
  } finally {
    f.cleanup()
  }
})
