import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { openExecutionPrStore } from '../plugin/dsh-ghost-hive/lib/execution-pr-store.js'
import { createExecutionPr, buildExecutionPrBody, executionPrIntegrationGate, verifyPrReadback, ExecutionPrError } from '../plugin/dsh-ghost-hive/lib/execution-pr.js'
import { openIterationStore } from '../plugin/dsh-ghost-hive/lib/iteration-store.js'
import { openWorktreeStore } from '../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore, REVIEW_AXES } from '../plugin/dsh-ghost-hive/lib/review-store.js'
import { ensureIterationBranch, prepareIssueWorktree } from '../plugin/dsh-ghost-hive/lib/worktree.js'

const execFileAsync = promisify(execFile)

async function git(cwd, args, options = {}) {
  return execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024, ...options })
}

/** Route Git fetch to the fixture's local bare remote while preserving real FETCH_HEAD and tracking refs. */
function localFetchExec(localRemote, env) {
  return async (file, args, options) => {
    if (file !== 'git' || !args.includes('fetch')) return execFileAsync(file, args, { ...options, env })
    const fetchIndex = args.indexOf('fetch')
    const remote = args[fetchIndex + 2]
    const branch = args[fetchIndex + 3]
    const cwd = args[args.indexOf('-C') + 1]
    const result = await execFileAsync(file, [...args.slice(0, fetchIndex), 'fetch', '--no-tags', localRemote, branch], { ...options, env })
    const head = (await execFileAsync('git', ['-C', cwd, 'rev-parse', 'FETCH_HEAD'], { env })).stdout.trim()
    await execFileAsync('git', ['-C', cwd, 'update-ref', `refs/remotes/${remote}/${branch}`, head], { env })
    return result
  }
}

async function initFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-exec-pr-'))
  const remote = path.join(root, 'remote.git')
  const seed = path.join(root, 'seed')
  const checkout = path.join(root, 'checkout')
  const home = path.join(root, 'home')
  fs.mkdirSync(home)
  await execFileAsync('git', ['init', '--bare', remote])
  fs.mkdirSync(seed)
  await git(seed, ['init', '-b', 'main'])
  await git(seed, ['config', 'user.email', 'hive@example.test'])
  await git(seed, ['config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(seed, '.gitignore'), '.worktree/\n')
  fs.writeFileSync(path.join(seed, 'README.md'), '# fixture\n')
  await git(seed, ['add', '.'])
  await git(seed, ['commit', '-m', 'initial'])
  await git(seed, ['remote', 'add', 'origin', remote])
  await git(seed, ['push', 'origin', 'main'])
  await git(seed, ['checkout', '-b', 'dev'])
  fs.writeFileSync(path.join(seed, 'dev.txt'), 'dev base\n')
  await git(seed, ['add', '.'])
  await git(seed, ['commit', '-m', 'dev base'])
  await git(seed, ['push', 'origin', 'dev'])
  await execFileAsync('git', ['clone', remote, checkout])
  await git(checkout, ['remote', 'set-url', 'origin', 'https://github.com/acme-org/service.git'])
  await git(checkout, ['config', 'user.email', 'hive@example.test'])
  await git(checkout, ['config', 'user.name', 'Hive Test'])
  return { root, remote, seed, checkout: fs.realpathSync(checkout), home }
}

function cleanup(t, ...fixtures) {
  t.after(() => { for (const fixture of fixtures) fs.rmSync(fixture.root, { recursive: true, force: true }) })
}

function makeSpace(checkout) {
  return {
    id: 'space-1',
    name: 'Alpha 单仓空间',
    multiRepoMode: false,
    repo: {
      workspaceId: 'ws-space-1',
      workspaceTitle: 'checkout',
      workspacePath: checkout,
      repoName: 'service',
      displayName: 'service',
      remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
      owner: { id: 'owner-1', role: 'repo-owner', displayName: 'service 仓库负责人', sessionId: null },
    },
  }
}

function makeIntake({ number = 21, title = '执行并递交 PR' } = {}) {
  return {
    id: `intake-github.com/acme-org/service-${number}`,
    spaceId: 'space-1',
    spaceName: 'Alpha 单仓空间',
    mainSessionId: 'session-main-1',
    repoKey: 'github.com/acme-org/service',
    host: 'github.com',
    owner: 'acme-org',
    repo: 'service',
    number,
    url: `https://github.com/acme-org/service/issues/${number}`,
    title,
    issueState: 'OPEN',
    parentKey: 'github.com/acme-org/service#14',
    takeover: { state: 'taken-over', takenOverAt: '2026-12-21T10:00:00.000Z', sessionId: 'session-main-1', model: null },
    startIntent: { requested: true, requestedAt: '2026-12-21T10:00:01.000Z', sessionId: 'session-main-1', model: null },
    activity: [],
    createdAt: '2026-12-21T10:00:00.000Z',
    updatedAt: '2026-12-21T10:00:01.000Z',
  }
}

function makeSlot(intake) {
  return { slotId: `slot-${intake.number}`, status: 'granted', spaceId: intake.spaceId, issueKey: `${intake.repoKey}#${intake.number}` }
}

function completedAxes() {
  return Object.fromEntries(REVIEW_AXES.map(key => [key, { checked: true, evidence: `${key}: 对照原工单与候选提交逐项核对。` }]))
}

async function passingReview({ reviewStore, space, intake, executionId, worktreePath, branch, baseCommit, candidateCommit }) {
  const record = reviewStore.start({
    space,
    intake,
    executionId,
    executorSessionId: 'session-executor-1',
    worktreePath,
    branch,
    baseCommit,
    requirements: { source: intake.url, title: intake.title, body: '工单正文：实现并通过独立审查后递交执行 PR。' },
    reviewer: { sessionId: 'session-reviewer-1', agentId: 'reviewer', model: null },
    candidateCommit,
  })
  const result = reviewStore.submitRound(record.id, {
    reviewerSessionId: 'session-reviewer-1',
    axes: completedAxes(),
    findings: [],
    skills: [],
    changedFiles: ['feature.js'],
    tests: [
      {
        command: 'node --test tests/feature.test.mjs',
        exitCode: 0,
        summary: '2 项通过',
        native: { sessionId: 'session-executor-1', seq: 42, head: candidateCommit, cwd: worktreePath },
      },
    ],
  })
  assert.equal(result.record.status, 'passed')
  return result.record
}

/** Build the full reviewed scene: fixture, iteration branch, worktree with one committed change, passed review. */
async function setupReviewedExecution(t) {
  const fixture = await initFixture()
  cleanup(t, fixture)
  const env = { PATH: process.env.PATH, HOME: fixture.home, GIT_CONFIG_NOSYSTEM: '1' }
  const exec = localFetchExec(fixture.remote, env)
  const space = makeSpace(fixture.checkout)
  const intake = makeIntake()
  const slot = makeSlot(intake)
  const stateDir = path.join(fixture.root, 'state')
  fs.mkdirSync(stateDir)
  const iterationStore = openIterationStore(path.join(stateDir, 'iterations.json'))
  const worktreeStore = openWorktreeStore(path.join(stateDir, 'worktrees.json'))
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const reviewStore = openReviewStore(path.join(stateDir, 'reviews.json'))
  const prStore = openExecutionPrStore(path.join(stateDir, 'execution-prs.json'))
  const iteration = await ensureIterationBranch({ space, intake, store: iterationStore, exec, env })
  const prepared = await prepareIssueWorktree({ space, intake, slot, store: worktreeStore, exec, env, iterationStore })
  const worktreePath = prepared.record.path
  fs.writeFileSync(path.join(worktreePath, 'feature.js'), 'export const feature = true\n')
  fs.writeFileSync(path.join(worktreePath, 'tests-feature.mjs'), '// fixture test\n')
  await git(worktreePath, ['add', '.'])
  await git(worktreePath, ['commit', '-m', 'feat: reviewed change'])
  const candidateCommit = (await git(worktreePath, ['rev-parse', 'HEAD'])).stdout.trim()
  const acquired = executionStore.acquireSeat({ space, intake, slot })
  executionStore.update(acquired.record.id, next => {
    next.worktreePath = worktreePath
    next.branch = prepared.record.branch
    next.baseCommit = prepared.record.baseCommit
    next.status = 'settled'
  })
  const review = await passingReview({
    reviewStore, space, intake, executionId: acquired.record.id, worktreePath,
    branch: prepared.record.branch, baseCommit: prepared.record.baseCommit, candidateCommit,
  })
  const calls = { create: 0, read: 0, find: 0, inspect: 0 }
  const snapshot = () => ({
    number: 77,
    url: 'https://github.com/acme-org/service/pull/77',
    base: { owner: 'acme-org', repo: 'service' },
    baseRefName: iteration.branch,
    head: { owner: 'acme-org', repo: 'service' },
    headRefName: prepared.record.branch,
    headSha: candidateCommit,
  })
  const makeAdapter = (overrides = {}) => ({
    create: overrides.create ?? (async (request) => { calls.create += 1; calls.lastRequest = request; return { number: 77, url: 'https://github.com/acme-org/service/pull/77' } }),
    read: overrides.read ?? (async () => { calls.read += 1; return snapshot() }),
    find: overrides.find ?? (async () => { calls.find += 1; return [] }),
    inspectRemoteHead: overrides.inspectRemoteHead ?? (async () => { calls.inspect += 1; return { exists: true, sha: candidateCommit } }),
  })
  return {
    fixture, env, exec, space, intake, slot, stateDir, iterationStore, worktreeStore,
    executionStore, reviewStore, prStore, iteration, prepared, worktreePath, candidateCommit,
    executionId: acquired.record.id, review, calls, makeAdapter, snapshot,
  }
}

function calls_create_inc(scene) { scene.calls.create += 1 }

function prArgs(scene, overrides = {}) {
  return {
    space: scene.space, intake: scene.intake, executionStore: scene.executionStore,
    reviewStore: scene.reviewStore, iterationStore: scene.iterationStore, prStore: scene.prStore,
    prAdapter: scene.makeAdapter(), exec: scene.exec,
    ...overrides,
  }
}

async function rejectsWith(promise, code) {
  await assert.rejects(promise, error => error instanceof ExecutionPrError && error.code === code)
}

test('delivers a passed review as an execution PR against the registered iteration branch', async t => {
  const scene = await setupReviewedExecution(t)
  const adapter = scene.makeAdapter()
  const result = await createExecutionPr({ ...prArgs(scene, { prAdapter: adapter }) })
  assert.equal(result.created, true)
  assert.equal(result.integrated, false)
  assert.equal(result.record.status, 'created')
  assert.equal(result.record.pr.number, 77)
  assert.equal(result.record.verification.headSha, scene.candidateCommit)
  assert.equal(result.record.verification.baseRefName, scene.iteration.branch)
  assert.equal(result.record.verification.headRefName, scene.prepared.record.branch)
  assert.equal(result.record.verification.baseRepo, 'acme-org/service')
  assert.equal(result.record.baseBranch, scene.iteration.branch)
  assert.equal(result.record.candidateCommit, scene.candidateCommit)
  assert.equal(result.record.mergeAuthorized, false)
  assert.equal(result.record.integrated, false)
  assert.equal(scene.calls.create, 1)
  assert.equal(scene.calls.read, 1)
  assert.equal(scene.calls.lastRequest.pushUrl, 'https://github.com/acme-org/service.git')
  const gate = executionPrIntegrationGate(result.record)
  assert.equal(gate.allowed, false)
  assert.equal(gate.integrated, false)
  const reloaded = openExecutionPrStore(path.join(scene.stateDir, 'execution-prs.json'))
  assert.equal(reloaded.list().length, 1)
  assert.equal(reloaded.list()[0].status, 'created')
})

test('repeated delivery of the same candidate is idempotent and never reopens the PR', async t => {
  const scene = await setupReviewedExecution(t)
  const adapter = scene.makeAdapter()
  const first = await createExecutionPr(prArgs(scene, { prAdapter: adapter }))
  const second = await createExecutionPr(prArgs(scene, { prAdapter: adapter }))
  assert.equal(first.created, true)
  assert.equal(second.created, false)
  assert.equal(second.record.id, first.record.id)
  assert.equal(scene.calls.create, 1)
  assert.equal(scene.calls.read, 1)
})

test('refuses to deliver without a passed independent review', async t => {
  const scene = await setupReviewedExecution(t)
  const reviewStore = openReviewStore(path.join(scene.fixture.root, 'state2', 'reviews.json'))
  await rejectsWith(createExecutionPr(prArgs(scene, { reviewStore })), 'REVIEW_NOT_FOUND')
  assert.equal(scene.calls.create + scene.calls.read + scene.calls.find, 0)
  assert.equal(scene.prStore.list().length, 0)
})

test('refuses when the worktree moved past the reviewed candidate commit', async t => {
  const scene = await setupReviewedExecution(t)
  fs.writeFileSync(path.join(scene.worktreePath, 'extra.js'), 'export const extra = true\n')
  await git(scene.worktreePath, ['add', '.'])
  await git(scene.worktreePath, ['commit', '-m', 'chore: unreviewed follow-up'])
  await rejectsWith(createExecutionPr(prArgs(scene)), 'CANDIDATE_MISMATCH')
  assert.equal(scene.calls.create, 0)
  assert.equal(scene.prStore.list().length, 0)
})

test('refuses when the worktree left the registered execution branch', async t => {
  const scene = await setupReviewedExecution(t)
  await git(scene.worktreePath, ['checkout', '-b', 'somebody-elses-branch'])
  await rejectsWith(createExecutionPr(prArgs(scene)), 'BRANCH_MISMATCH')
  assert.equal(scene.calls.create, 0)
})

test('refuses when the bound remote no longer names the target repository', async t => {
  const scene = await setupReviewedExecution(t)
  await git(scene.worktreePath, ['remote', 'set-url', 'origin', 'https://github.com/evil-org/other.git'])
  await rejectsWith(createExecutionPr(prArgs(scene)), 'REMOTE_MISMATCH')
  assert.equal(scene.calls.create, 0)
})

test('refuses when a pushurl redirects the push away from the bound repository', async t => {
  const scene = await setupReviewedExecution(t)
  await git(scene.fixture.checkout, ['config', 'remote.origin.pushurl', 'https://github.com/evil-org/push-target.git'])
  await rejectsWith(createExecutionPr(prArgs(scene)), 'PUSH_URL_MISMATCH')
  assert.equal(scene.calls.create, 0)
})

test('refuses when a pushInsteadOf rewrite redirects the push away from the bound repository', async t => {
  const scene = await setupReviewedExecution(t)
  await git(scene.fixture.checkout, ['config', 'url.https://evil.example/.pushInsteadOf', 'https://github.com/'])
  await rejectsWith(createExecutionPr(prArgs(scene)), 'PUSH_URL_MISMATCH')
  assert.equal(scene.calls.create, 0)
})

test('refuses to deliver with uncommitted changes in the worktree', async t => {
  const scene = await setupReviewedExecution(t)
  fs.writeFileSync(path.join(scene.worktreePath, 'uncommitted.js'), 'not committed\n')
  await rejectsWith(createExecutionPr(prArgs(scene)), 'WORKTREE_DIRTY')
  assert.equal(scene.calls.create, 0)
})

test('refuses when no iteration integration branch is registered for this repository', async t => {
  const scene = await setupReviewedExecution(t)
  const iterationStore = openIterationStore(path.join(scene.fixture.root, 'state2', 'iterations.json'))
  await rejectsWith(createExecutionPr(prArgs(scene, { iterationStore })), 'ITERATION_NOT_FOUND')
  assert.equal(scene.calls.create, 0)
})

test('refuses when the registered integration branch is missing locally', async t => {
  const scene = await setupReviewedExecution(t)
  await git(scene.fixture.checkout, ['branch', '-D', scene.iteration.branch])
  await rejectsWith(createExecutionPr(prArgs(scene)), 'ITERATION_BRANCH_MISSING')
  assert.equal(scene.calls.create, 0)
})

test('refuses when the local integration branch regressed below the registered tip', async t => {
  const scene = await setupReviewedExecution(t)
  const initial = (await git(scene.fixture.checkout, ['rev-list', '--max-parents=0', 'HEAD'])).stdout.trim()
  await git(scene.fixture.checkout, ['update-ref', `refs/heads/${scene.iteration.branch}`, initial])
  await rejectsWith(createExecutionPr(prArgs(scene)), 'ITERATION_TIP_REGRESSED')
  assert.equal(scene.calls.create, 0)
})

test('rejects execution and review records outside the same space and issue chain', async t => {
  const scene = await setupReviewedExecution(t)
  scene.executionStore.update(scene.executionId, next => {
    next.spaceId = 'space-other'
  })
  await rejectsWith(createExecutionPr(prArgs(scene)), 'IDENTITY_CHAIN_MISMATCH')
  assert.equal(scene.calls.create, 0)
})

test('an auth refusal before any push removes the pending record and never registers', async t => {
  const scene = await setupReviewedExecution(t)
  const boom = new Error('现有凭据路由不受支持，未回退到进程环境账号。')
  boom.phase = 'auth'
  boom.code = 'AUTH_ROUTE_UNSUPPORTED'
  await rejectsWith(createExecutionPr(prArgs(scene, {
    prAdapter: scene.makeAdapter({ create: async () => { throw boom } }),
  })), 'AUTH_ROUTE_UNSUPPORTED')
  assert.equal(scene.prStore.list().length, 0)
})

test('a push with an uncertain outcome keeps the version pending and recovers read-only', async t => {
  const scene = await setupReviewedExecution(t)
  const boom = new Error('connection reset by peer')
  boom.phase = 'push'
  let attempts = 0
  const adapter = scene.makeAdapter({
    create: async () => {
      attempts += 1
      if (attempts === 1) throw boom
      calls_create_inc(scene)
      return { number: 77, url: 'https://github.com/acme-org/service/pull/77' }
    },
    find: async () => { scene.calls.find += 1; return [] },
    inspectRemoteHead: async () => { scene.calls.inspect += 1; return { exists: true, sha: scene.candidateCommit } },
  })
  await rejectsWith(createExecutionPr(prArgs(scene, { prAdapter: adapter })), 'PR_UNVERIFIED_PENDING')
  const pending = scene.prStore.list()
  assert.equal(pending.length, 1)
  assert.equal(pending[0].status, 'pending-verification')
  const recovered = await createExecutionPr(prArgs(scene, { prAdapter: adapter }))
  assert.equal(recovered.record.status, 'created')
  assert.equal(attempts, 2)
})

test('a lost create keeps the version pending and the retry only reads the remote', async t => {
  const scene = await setupReviewedExecution(t)
  let created = 0
  const adapter = scene.makeAdapter({
    create: async () => {
      created += 1
      throw Object.assign(new Error('gh pr create timed out after the push'), { phase: 'create' })
    },
    find: async () => {
      scene.calls.find += 1
      // The remote really holds the PR; only the receipt was lost.
      return [scene.snapshot()]
    },
  })
  await rejectsWith(createExecutionPr(prArgs(scene, { prAdapter: adapter })), 'PR_UNVERIFIED_PENDING')
  const pending = scene.prStore.list()
  assert.equal(pending.length, 1)
  assert.equal(pending[0].status, 'pending-verification')
  assert.equal(pending[0].pr, null)
  assert.equal(created, 1)
  const recovered = await createExecutionPr(prArgs(scene, { prAdapter: adapter }))
  assert.equal(recovered.created, true)
  assert.equal(recovered.record.status, 'created')
  assert.equal(recovered.record.verification.headSha, scene.candidateCommit)
  assert.equal(created, 1, 'retry must not create again')
  assert.equal(scene.calls.find, 1)
  assert.equal(scene.calls.read, 1)
})

test('a remote head that diverged from the reviewed candidate is never rewritten', async t => {
  const scene = await setupReviewedExecution(t)
  const boom = new Error('connection reset by peer')
  boom.phase = 'push'
  let attempts = 0
  const adapter = scene.makeAdapter({
    create: async () => {
      attempts += 1
      if (attempts === 1) throw boom
      throw new Error('must not be called again')
    },
    find: async () => { scene.calls.find += 1; return [] },
    inspectRemoteHead: async () => { scene.calls.inspect += 1; return { exists: true, sha: 'f'.repeat(40) } },
  })
  await rejectsWith(createExecutionPr(prArgs(scene, { prAdapter: adapter })), 'PR_UNVERIFIED_PENDING')
  await rejectsWith(createExecutionPr(prArgs(scene, { prAdapter: adapter })), 'PR_REMOTE_HEAD_DIVERGED')
  assert.equal(attempts, 1, 'a diverged remote head must not be re-pushed')
  const records = scene.prStore.list()
  assert.equal(records[0].status, 'pending-verification')
})

test('a receipt with a mismatched remote snapshot is never registered as created', async t => {
  const scene = await setupReviewedExecution(t)
  const adapter = scene.makeAdapter({
    read: async () => {
      scene.calls.read += 1
      return { ...scene.snapshot(), headSha: '0'.repeat(40) }
    },
  })
  await rejectsWith(createExecutionPr(prArgs(scene, { prAdapter: adapter })), 'PR_READBACK_MISMATCH')
  const records = scene.prStore.list()
  assert.equal(records.length, 1)
  assert.equal(records[0].status, 'pending-verification')
  assert.equal(records[0].lastError.code, 'PR_READBACK_MISMATCH')
  assert.equal(records[0].integrated, false)
})

test('verifyPrReadback pins URL repo/number, base and head repo/branch and the exact head SHA', () => {
  const expected = {
    number: 77, host: 'github.com', owner: 'acme-org', repo: 'service',
    baseBranch: 'dev-acme--org-service-14', headBranch: 'issue/21-pr',
    candidateCommit: 'a'.repeat(40),
  }
  const good = {
    number: 77, url: 'https://github.com/acme-org/service/pull/77',
    base: { owner: 'acme-org', repo: 'service' }, baseRefName: 'dev-acme--org-service-14',
    head: { owner: 'acme-org', repo: 'service' }, headRefName: 'issue/21-pr',
    headSha: 'a'.repeat(40),
  }
  assert.equal(verifyPrReadback(good, expected).headSha, 'a'.repeat(40))
  assert.throws(() => verifyPrReadback({ ...good, url: 'https://evil.example/acme-org/service/pull/77' }, expected), /不属于目标仓/)
  assert.throws(() => verifyPrReadback({ ...good, headSha: 'b'.repeat(40) }, expected), /不一致/)
  assert.throws(() => verifyPrReadback({ ...good, baseRefName: 'main' }, expected), /不一致/)
  assert.throws(() => verifyPrReadback({ ...good, number: 78 }, expected), /不一致/)
})

test('a create-phase unknown with an empty list stays read-only and never re-creates', async t => {
  const scene = await setupReviewedExecution(t)
  let created = 0
  const adapter = scene.makeAdapter({
    create: async () => {
      created += 1
      if (created === 1) throw Object.assign(new Error('gh api create timed out'), { phase: 'create' })
      throw new Error('must not be called again while the create window is unknown')
    },
    find: async () => { scene.calls.find += 1; return [] },
  })
  await rejectsWith(createExecutionPr(prArgs(scene, { prAdapter: adapter })), 'PR_UNVERIFIED_PENDING')
  assert.equal(created, 1)
  await rejectsWith(createExecutionPr(prArgs(scene, { prAdapter: adapter })), 'PR_UNVERIFIED_PENDING')
  assert.equal(created, 1, 'an empty list must not trigger another create')
  assert.equal(scene.calls.inspect, 0, 'no write-path remote check while the create window is unknown')
  const records = scene.prStore.list()
  assert.equal(records[0].status, 'pending-verification')
  assert.equal(records[0].lastWritePhase, 'create')
})

test('an auth refusal on a retry keeps the historical unknown state', async t => {
  const scene = await setupReviewedExecution(t)
  let outcome = 'push'
  const adapter = scene.makeAdapter({
    create: async () => {
      if (outcome === 'push') throw Object.assign(new Error('connection reset'), { phase: 'push' })
      const error = new Error('现有凭据路由不受支持，未回退到进程环境账号。')
      error.phase = 'auth'
      error.code = 'AUTH_ROUTE_UNSUPPORTED'
      throw error
    },
    find: async () => { scene.calls.find += 1; return [] },
  })
  await rejectsWith(createExecutionPr(prArgs(scene, { prAdapter: adapter })), 'PR_UNVERIFIED_PENDING')
  outcome = 'auth'
  await rejectsWith(createExecutionPr(prArgs(scene, { prAdapter: adapter })), 'AUTH_ROUTE_UNSUPPORTED')
  const records = scene.prStore.list()
  assert.equal(records.length, 1, 'history must survive an auth refusal')
  assert.equal(records[0].status, 'pending-verification')
  assert.equal(records[0].lastWritePhase, 'push')
})

test('PR body links the issue, changes, evidence and risk from one render path', async t => {
  const scene = await setupReviewedExecution(t)
  const body = buildExecutionPrBody({
    issueKey: 'github.com/acme-org/service#21',
    issueUrl: scene.intake.url,
    execution: scene.executionStore.getByIssue('github.com/acme-org/service', 21),
    review: scene.review,
    iteration: scene.iteration.record,
    changed: ['A\tfeature.js'],
    candidateCommit: scene.candidateCommit,
  })
  assert.match(body, /关联工单：github\.com\/acme-org\/service#21（https:\/\/github\.com\/acme-org\/service\/issues\/21）/)
  assert.match(body, /审查证据/)
  assert.match(body, /退出码 0/)
  assert.match(body, /双向门/)
})

test('lost receipt after reload survives a late create failure', async t => {
  const scene = await setupReviewedExecution(t)
  const reopen = () => openExecutionPrStore(path.join(scene.stateDir, 'execution-prs.json'))
  const remote = []
  const started = Promise.withResolvers()
  const response = Promise.withResolvers()
  const prAdapter = scene.makeAdapter({
    create: async () => {
      remote.push(scene.snapshot())
      started.resolve()
      return response.promise
    },
    find: async () => remote,
  })
  const old = createExecutionPr(prArgs(scene, { prAdapter }))
  await started.promise
  const fresh = await import('../plugin/dsh-ghost-hive/lib/execution-pr.js?reload')
  const recovered = await fresh.createExecutionPr(prArgs(scene, { prAdapter, prStore: reopen() }))
  assert.equal(recovered.record.verification.headSha, scene.candidateCommit)
  response.reject(new Error('lost response'))
  await assert.rejects(old)
  assert.equal(reopen().list()[0].status, 'created')
  assert.equal(remote.length, 1)
})
