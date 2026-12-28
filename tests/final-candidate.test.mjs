import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { openFinalCandidateStore } from '../plugin/dsh-ghost-hive/lib/final-candidate-store.js'
import { openJointSource } from '../plugin/dsh-ghost-hive/lib/joint-source.js'
import { assembleFinalCandidate, finalCandidateGate, FinalCandidateError, resolvePinnedCommit } from '../plugin/dsh-ghost-hive/lib/final-candidate.js'
import { runIsolatedReviewTest } from '../plugin/dsh-ghost-hive/lib/review/isolated-rerun.js'
import { openIntegrationSettleStore } from '../plugin/dsh-ghost-hive/lib/integration-settle-store.js'
import { openIterationStore } from '../plugin/dsh-ghost-hive/lib/iteration-store.js'
import { openWorktreeStore } from '../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore, REVIEW_AXES } from '../plugin/dsh-ghost-hive/lib/review-store.js'
import { testCommandDigest } from '../plugin/dsh-ghost-hive/lib/review.js'
import { openExecutionPrStore } from '../plugin/dsh-ghost-hive/lib/execution-pr-store.js'
import { openIntegrationMergeStore } from '../plugin/dsh-ghost-hive/lib/integration-merge-store.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { ensureIterationBranch, prepareIssueWorktree } from '../plugin/dsh-ghost-hive/lib/worktree.js'
import { mergeExecutionPr } from '../plugin/dsh-ghost-hive/lib/integration-merge.js'
import { createGhIntegrationMergeAdapter } from '../plugin/dsh-ghost-hive/lib/integration-merge-adapter.js'
import { openDownstreamReworkStore } from '../plugin/dsh-ghost-hive/lib/downstream-rework-store.js'
import { reworkDeliveryGate } from '../plugin/dsh-ghost-hive/lib/downstream-rework.js'

const execFileAsync = promisify(execFile)

const REPO_KEY = 'github.com/acme-org/service'

async function git(cwd, args, options = {}) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024, ...options })
  return stdout.trim()
}

/**
 * Route Git commands to the fixture's local bare remote. Fetch keeps the real
 * FETCH_HEAD and tracking refs (existing interception); every other command
 * has the fake GitHub URL rewritten to the local bare path so the delivery
 * module's real ls-remote/clone work without network and without touching
 * the raw origin URL (worktree.js asserts the raw identity).
 */
function localRemoteExec(localRemote, fakeUrl, env) {
  return async (file, args, options) => {
    const rewritten = file === 'git' ? args.map(arg => (arg === fakeUrl ? localRemote : arg)) : args
    if (file !== 'git' || !rewritten.includes('fetch')) return execFileAsync(file, rewritten, { ...options, env: options?.env ?? env })
    const fetchIndex = rewritten.indexOf('fetch')
    const remote = rewritten[fetchIndex + 2]
    const branch = rewritten[fetchIndex + 3]
    const cwd = rewritten[rewritten.indexOf('-C') + 1]
    const result = await execFileAsync(file, [...rewritten.slice(0, fetchIndex), 'fetch', '--no-tags', localRemote, branch], { ...options, env })
    const head = (await execFileAsync('git', ['-C', cwd, 'rev-parse', 'FETCH_HEAD'], { env })).stdout.trim()
    await execFileAsync('git', ['-C', cwd, 'update-ref', 'refs/remotes/' + remote + '/' + branch, head], { env })
    return result
  }
}

async function initFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-final-'))
  const remote = path.join(root, 'remote.git')
  const seed = path.join(root, 'seed')
  const checkout = path.join(root, 'checkout')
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
  fs.writeFileSync(path.join(seed, 'a.txt'), 'base a\n')
  fs.writeFileSync(path.join(seed, 'b.txt'), 'b line one\nb line two\nb line three\n')
  await git(seed, ['add', '.'])
  await git(seed, ['commit', '-m', 'dev base'])
  await git(seed, ['push', 'origin', 'dev'])
  await execFileAsync('git', ['clone', remote, checkout])
  await git(checkout, ['remote', 'set-url', 'origin', 'https://github.com/acme-org/service.git'])
  await git(checkout, ['config', 'user.email', 'hive@example.test'])
  await git(checkout, ['config', 'user.name', 'Hive Test'])
  return { root, remote, checkout: fs.realpathSync(checkout) }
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
      workspaceId: 'ws-1',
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

function makeChildIntake(number, title) {
  return {
    id: 'intake-' + REPO_KEY + '-' + number,
    spaceId: 'space-1',
    spaceName: 'Alpha 单仓空间',
    mainSessionId: 'session-main-1',
    repoKey: REPO_KEY,
    host: 'github.com',
    owner: 'acme-org',
    repo: 'service',
    number,
    url: 'https://github.com/acme-org/service/issues/' + number,
    title,
    issueState: 'OPEN',
    parentKey: REPO_KEY + '#14',
    takeover: { state: 'taken-over', takenOverAt: '2026-12-21T10:00:00.000Z', sessionId: 'session-main-1', model: null },
    startIntent: { requested: true, requestedAt: '2026-12-21T10:00:01.000Z', sessionId: 'session-main-1', model: null },
    activity: [],
    createdAt: '2026-12-21T10:00:00.000Z',
    updatedAt: '2026-12-21T10:00:01.000Z',
  }
}

const mainIntake = makeChildIntake(14, '主单：单仓多单迭代')

function refFor(number) {
  return { repoKey: REPO_KEY, host: 'github.com', owner: 'acme-org', repo: 'service', number, key: REPO_KEY + '#' + number, url: 'https://github.com/acme-org/service/issues/' + number }
}

function issueFacts(ref, title) {
  return { url: ref.url, title, state: 'OPEN', labels: [], bodyExcerpt: '', bodyTruncated: false, updatedAt: new Date().toISOString() }
}

function planItem(ref, role, title) {
  return {
    key: ref.key, repoKey: ref.repoKey, owner: ref.owner, repo: ref.repo, number: ref.number,
    relation: role, title, state: 'OPEN', url: ref.url, ownerIdentity: null, role, included: true,
    readiness: null, missing: [], reason: null, dependencies: [], dependenciesMissing: [], executableScope: null,
  }
}

function completedAxes() {
  return Object.fromEntries(REVIEW_AXES.map(key => [key, { checked: true, evidence: key + ': 对照原工单与候选提交逐项核对。' }]))
}

/**
 * Real-Git merge adapter: the merge actually lands in the throwaway bare remote,
 * so the delivery module later clones truthful remote state.
 */
function makeRealMergeAdapter({ remote, iteration, branch, candidateCommit, prNumber }) {
  let landed = null
  const snapshot = () => ({
    number: prNumber,
    url: 'https://github.com/acme-org/service/pull/' + prNumber,
    state: 'open',
    merged: false,
    mergeCommitSha: null,
    mergeable: true,
    base: { owner: 'acme-org', repo: 'service' },
    baseRefName: iteration.branch,
    head: { owner: 'acme-org', repo: 'service' },
    headRefName: branch,
    headSha: candidateCommit,
  })
  return {
    fetchIntegrationCommit: createGhIntegrationMergeAdapter({ pushUrl: remote }).fetchIntegrationCommit,
    async authenticate() { return { login: 'alice' } },
    async readPr() {
      const own = snapshot()
      if (!landed) return own
      return { ...own, state: 'closed', merged: true, mergeCommitSha: landed }
    },
    async readProtection() { return {} },
    async readCheckConclusions() { return [] },
    async inspectIntegrationTip() {
      const { stdout } = await execFileAsync('git', ['ls-remote', remote, 'refs/heads/' + iteration.branch])
      const line = stdout.trim()
      return { exists: line !== '', sha: line ? line.split(/\s+/)[0] : null }
    },
    async trialMerge({ dir }) {
      try {
        await execFileAsync('git', ['clone', '--quiet', remote, dir])
        await execFileAsync('git', ['-C', dir, 'checkout', '--quiet', iteration.branch])
        const tip = (await execFileAsync('git', ['-C', dir, 'rev-parse', 'HEAD'])).stdout.trim()
        await execFileAsync('git', ['-C', dir, '-c', 'user.name=Trial', '-c', 'user.email=trial@localhost', 'merge', '--no-ff', '--no-edit', candidateCommit])
        return { ok: true, conflict: false, tip, stdout: '', stderr: '' }
      } catch (error) {
        const text = String(error?.stdout ?? '') + ' ' + String(error?.stderr ?? error?.message ?? '')
        if (/CONFLICT|conflict/i.test(text)) return { ok: false, conflict: true, tip: null, stdout: '', stderr: text }
        const wrapped = new Error('real trial merge failed: ' + text.slice(0, 300))
        wrapped.code = 'REAL_TRIAL_MERGE_FAILED'
        throw wrapped
      }
    },
    async readMergeParents() {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-parents-'))
      try {
        await execFileAsync('git', ['clone', '--quiet', remote, dir])
        const { stdout } = await execFileAsync('git', ['-C', dir, 'rev-parse', 'refs/remotes/origin/' + iteration.branch + '^1', 'refs/remotes/origin/' + iteration.branch + '^2'])
        return { parents: stdout.trim().split('\n') }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    },
    async merge() {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-merge-'))
      try {
        await execFileAsync('git', ['clone', '--quiet', remote, dir])
        await execFileAsync('git', ['-C', dir, 'checkout', '--quiet', iteration.branch])
        await execFileAsync('git', ['-C', dir, '-c', 'user.name=Hive', '-c', 'user.email=hive@localhost', 'merge', '--no-ff', '--no-edit', candidateCommit])
        const sha = (await execFileAsync('git', ['-C', dir, 'rev-parse', 'HEAD'])).stdout.trim()
        await execFileAsync('git', ['-C', dir, 'push', 'origin', iteration.branch])
        landed = sha
        return { merged: true, sha }
      } catch (error) {
        const wrapped = new Error('real merge failed: ' + String(error?.stderr ?? error?.message ?? error).slice(0, 300))
        wrapped.code = 'REAL_MERGE_FAILED'
        throw wrapped
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    },
  }
}

/**
 * Stateful fake of the #40 execution-PR adapter for final deliveries against the local bare
 * remote. Reads report the branch state as the remote currently sees it (like the strict gh
 * loopback), so a prepared re-check notices a moved delivery branch instead of trusting a
 * stored receipt.
 */
function makeFinalPrAdapter({ remote }) {
  const prs = new Map()
  let nextNumber = 900
  const calls = { create: 0, read: 0, find: 0, inspectRemoteHead: 0 }
  const liveHead = async (worktreePath, branch) => {
    const { stdout } = await execFileAsync('git', ['-C', worktreePath, 'ls-remote', remote, 'refs/heads/' + branch])
    const line = stdout.trim()
    return line === '' ? null : line.split(/\s+/)[0]
  }
  return {
    calls,
    prs,
    async create(request) {
      calls.create += 1
      calls.repoPath = request.repoPath
      calls.scenePath = request.worktreePath
      await execFileAsync('git', ['-C', request.worktreePath, 'push', remote, request.candidateCommit + ':refs/heads/' + request.head])
      const number = nextNumber++
      const url = 'https://github.com/acme-org/service/pull/' + number
      prs.set(number, { number, url, baseRefName: request.base, headRefName: request.head })
      return { number, url }
    },
    async read({ number, head, worktreePath }) {
      calls.read += 1
      const pr = prs.get(number)
      if (!pr) { const error = new Error('pull not found'); error.code = 'PR_READ_FAILED'; throw error }
      const headRefName = head ?? pr.headRefName
      return {
        number, url: pr.url,
        base: { owner: 'acme-org', repo: 'service' },
        baseRefName: pr.baseRefName,
        head: { owner: 'acme-org', repo: 'service' },
        headRefName,
        headSha: await liveHead(worktreePath ?? remote, headRefName),
        body: typeof pr.body === 'string' ? pr.body : null,
      }
    },
    async update({ number, title, body }) {
      calls.update = (calls.update ?? 0) + 1
      const pr = prs.get(number)
      if (!pr) { const error = new Error('pull not found'); error.code = 'PR_UPDATE_UNKNOWN'; error.phase = 'update'; throw error }
      if (typeof title === 'string') pr.title = title
      if (typeof body === 'string') pr.body = body
      return { number, body: pr.body }
    },
    async find({ head, base }) {
      calls.find += 1
      return Promise.all([...prs.values()].filter(pr => pr.headRefName === head && pr.baseRefName === base).map(async pr => ({
        number: pr.number,
        url: pr.url,
        base: { owner: 'acme-org', repo: 'service' },
        baseRefName: pr.baseRefName,
        head: { owner: 'acme-org', repo: 'service' },
        headRefName: pr.headRefName,
        headSha: await liveHead(remote, pr.headRefName),
      })))
    },
    async inspectRemoteHead({ worktreePath, head }) {
      calls.inspectRemoteHead += 1
      const { stdout } = await execFileAsync('git', ['-C', worktreePath, 'ls-remote', remote, 'refs/heads/' + head])
      const line = stdout.trim()
      return { exists: line !== '', sha: line ? line.split(/\s+/)[0] : null }
    },
  }
}

function seedCreatedPrRecord({ prStore, intake, execution, review, iteration, worktreePath, branch, candidateCommit, number }) {
  const { record } = prStore.register({
    spaceId: 'space-1',
    issueKey: REPO_KEY + '#' + intake.number,
    repoKey: REPO_KEY,
    host: 'github.com',
    owner: 'acme-org',
    repo: 'service',
    number: intake.number,
    executionId: execution.id,
    reviewId: review.id,
    iterationId: iteration.id,
    worktreePath,
    branch,
    baseBranch: iteration.branch,
    candidateCommit,
    title: intake.title + ' (service#' + intake.number + ')',
    body: 'fixture body',
  })
  return prStore.update(record.id, next => {
    next.status = 'created'
    next.pr = { number, url: 'https://github.com/acme-org/service/pull/' + number }
    next.verification = {
      number,
      url: 'https://github.com/acme-org/service/pull/' + number,
      baseRepo: 'acme-org/service',
      baseRefName: iteration.branch,
      headRepo: 'acme-org/service',
      headRefName: branch,
      headSha: candidateCommit,
      readAt: new Date().toISOString(),
    }
  })
}

/**
 * Full chain per child issue: worktree -> commit -> execution -> review pass
 * -> seeded created execution PR -> real protected merge into the bare remote.
 */
async function prepareMergedIssue(scene, { number, file, content, testCommand }) {
  const intake = makeChildIntake(number, '执行单 ' + number)
  const slot = { slotId: 'slot-' + number, status: 'granted', spaceId: scene.space.id, issueKey: REPO_KEY + '#' + number }
  const prepared = await prepareIssueWorktree({ space: scene.space, intake, slot, store: scene.worktreeStore, iterationStore: scene.iterationStore, exec: scene.exec, env: scene.env })
  const worktreePath = prepared.record.path
  fs.writeFileSync(path.join(worktreePath, file), content)
  await git(worktreePath, ['add', '.'])
  await git(worktreePath, ['commit', '-m', 'feat: change ' + number])
  const candidateCommit = await git(worktreePath, ['rev-parse', 'HEAD'])
  // The execution PR delivery pushes the reviewed candidate branch to the remote; seeding the
  // created record skips that push, so mirror it here to keep the remote truthful.
  await scene.exec('git', ['-C', worktreePath, 'push', 'https://github.com/acme-org/service.git', candidateCommit + ':refs/heads/' + prepared.record.branch], {})
  const acquired = scene.executionStore.acquireSeat({ space: scene.space, intake, slot })
  scene.executionStore.update(acquired.record.id, next => {
    next.worktreePath = worktreePath
    next.branch = prepared.record.branch
    next.baseCommit = prepared.record.baseCommit
    next.status = 'settled'
  })
  const review = scene.reviewStore.start({
    space: scene.space,
    intake,
    executionId: acquired.record.id,
    executorSessionId: 'session-executor-' + number,
    worktreePath,
    branch: prepared.record.branch,
    baseCommit: prepared.record.baseCommit,
    requirements: { source: intake.url, title: intake.title, body: '工单正文。' },
    reviewer: { sessionId: 'session-reviewer-' + number, agentId: 'reviewer', model: null },
    candidateCommit,
  })
  scene.reviewStore.submitRound(review.id, {
    reviewerSessionId: 'session-reviewer-' + number,
    axes: completedAxes(),
    findings: [],
    skills: [],
    changedFiles: [file],
    tests: [{ command: testCommand, exitCode: 0, summary: 'fixture evidence', native: { sessionId: 'session-executor-' + number, seq: number, head: candidateCommit, cwd: worktreePath } }],
  })
  const execution = scene.executionStore.getByIssue(REPO_KEY, number)
  const reviewRecord = scene.reviewStore.getByExecution(execution.id)
  const prRecord = seedCreatedPrRecord({ prStore: scene.prStore, intake, execution, review: reviewRecord, iteration: scene.iteration, worktreePath, branch: prepared.record.branch, candidateCommit, number: 700 + number })
  return { intake, worktreePath, candidateCommit, execution, review: reviewRecord, prRecord, prepared }
}

/** Serially merge one prepared issue (all issues must be prepared before the first merge). */
async function mergePreparedIssue(scene, preparedIssue) {
  const { intake, worktreePath, candidateCommit, execution, review, prepared } = preparedIssue
  const mergeAdapter = makeRealMergeAdapter({ remote: scene.fixture.remote, iteration: scene.iteration, branch: prepared.record.branch, candidateCommit, prNumber: 700 + intake.number })
  const merged = await mergeExecutionPr({
    space: scene.space,
    intake,
    executionStore: scene.executionStore,
    reviewStore: scene.reviewStore,
    iterationStore: scene.iterationStore,
    prStore: scene.prStore,
    mergeStore: scene.mergeStore,
    mergeAdapter,
    exec: scene.exec,
    env: scene.env,
  })
  return { intake, worktreePath, candidateCommit, execution, review, merge: merged.record }
}

/** One merged single-repo multi-issue scene: main #14 with children registered in the trusted ledger. */
async function setupScene(t, { childNumbers = [21, 22], planExtra = [] } = {}) {
  const fixture = await initFixture()
  cleanup(t, fixture)
  const stateDir = path.join(fixture.root, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const env = { PATH: process.env.PATH, HOME: fixture.root, GIT_CONFIG_NOSYSTEM: '1' }
  const rerunCalls = []
  const isolatedRerun = async (command, options) => {
    const cwd = options?.cwd
    const realCwd = typeof cwd === 'string' && fs.existsSync(cwd) ? fs.realpathSync(cwd) : null
    rerunCalls.push({ command, options, realCwd, hasEnv: Object.hasOwn(options ?? {}, 'env') })
    return { code: 0 }
  }
  const exec = localRemoteExec(fixture.remote, 'https://github.com/acme-org/service.git', env)
  const space = makeSpace(fixture.checkout)
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const iterationStore = openIterationStore(path.join(stateDir, 'iterations.json'))
  const worktreeStore = openWorktreeStore(path.join(stateDir, 'worktrees.json'))
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const reviewStore = openReviewStore(path.join(stateDir, 'reviews.json'))
  const prStore = openExecutionPrStore(path.join(stateDir, 'execution-prs.json'))
  const mergeStore = openIntegrationMergeStore(path.join(stateDir, 'merges.json'))
  const settleStore = openIntegrationSettleStore(path.join(stateDir, 'settles.json'))
  const candidateStore = openFinalCandidateStore(path.join(stateDir, 'final-candidates.json'))

  const ensured = await ensureIterationBranch({ space, intake: mainIntake, store: iterationStore, exec, env })
  const iteration = ensured.record
  // The protected merge reads the remote integration tip: publish the freshly created branch
  // to the throwaway bare remote (by URL so the wrapper rewrites it to the local path).
  await exec('git', ['-C', fixture.checkout, 'push', 'https://github.com/acme-org/service.git', iteration.branch], {})

  const mainRef = refFor(14)
  const items = [planItem(mainRef, 'root', '主单：单仓多单迭代')]
  const included = []
  for (const number of [...new Set([...childNumbers, ...planExtra])]) {
    const ref = refFor(number)
    const item = planItem(ref, 'child', '执行单 ' + number)
    items.push(item)
    if (childNumbers.includes(number)) included.push({ item, ref, issue: issueFacts(ref, '执行单 ' + number) })
  }
  intakeStore.takeOverPlan({
    space,
    rootRef: mainRef,
    rootIssue: issueFacts(mainRef, '主单：单仓多单迭代'),
    plan: { version: 1, generatedAt: new Date().toISOString(), scope: { mode: 'all', selected: [], excluded: [] }, items, ignored: [], ignoredTotal: 0 },
    included,
    sessionId: 'session-main-1',
    startRequested: true,
    claimMainSession: false,
  })

  const scene = {
    fixture, stateDir, env, exec, space, intakeStore, iterationStore, worktreeStore, executionStore,
    reviewStore, prStore, mergeStore, settleStore, candidateStore, iteration,
    rerunCalls, isolatedRerun,
    finalPrAdapter: makeFinalPrAdapter({ remote: fixture.remote }),
    jointSource: openJointSource({
      agreementsFile: path.join(stateDir, 'joint-agreements.json'),
      evidenceFile: path.join(stateDir, 'joint-evidence.json'),
    }),
  }
  scene.liveIteration = () => scene.iterationStore.getById(scene.iteration.id)
  return scene
}

function assembleArgs(scene, overrides = {}) {
  return {
    space: scene.space,
    intake: mainIntake,
    repoKey: REPO_KEY,
    intakeStore: scene.intakeStore,
    iterationStore: scene.iterationStore,
    mergeStore: scene.mergeStore,
    reviewStore: scene.reviewStore,
    executionStore: scene.executionStore,
    prStore: scene.prStore,
    settleStore: scene.settleStore,
    candidateStore: scene.candidateStore,
    prAdapter: scene.finalPrAdapter,
    exec: scene.exec,
    env: scene.env,
    jointSource: scene.jointSource,
    runIsolatedTest: scene.isolatedRerun,
    ...overrides,
  }
}

/** Advance the formal target branch (dev) in the bare remote with explicit file contents. */
async function advanceRemoteDev(scene, mutations, message = 'target advance') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-advance-'))
  try {
    await execFileAsync('git', ['clone', '--quiet', scene.fixture.remote, dir])
    await execFileAsync('git', ['-C', dir, 'checkout', '--quiet', 'dev'])
    for (const { file, content } of mutations) fs.writeFileSync(path.join(dir, file), content)
    await execFileAsync('git', ['-C', dir, '-c', 'user.name=Target', '-c', 'user.email=target@localhost', 'commit', '-a', '-m', message])
    await execFileAsync('git', ['-C', dir, 'push', 'origin', 'dev'])
    return (await execFileAsync('git', ['-C', dir, 'rev-parse', 'HEAD'])).stdout.trim()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('verified integration fast-forwards only an untouched and unoccupied temporary branch', async t => {
  for (const mode of ['idle', 'checked-out', 'moved']) {
    await t.test(mode, async t => {
      const scene = await setupScene(t, { childNumbers: [21, 22] })
      const git = async (...args) => (await execFileAsync('git', ['-C', scene.fixture.checkout, ...args])).stdout.trim()
      const main = await git('rev-parse', 'HEAD')
      const branch = scene.iteration.branch
      const ref = 'refs/heads/' + branch
      const first = await prepareMergedIssue(scene, { number: 21, file: 'a.txt', content: 'one\n', testCommand: 'node --version' })
      if (mode === 'checked-out') await git('worktree', 'add', path.join(scene.fixture.root, 'extra'), branch)
      if (mode === 'moved') await git('update-ref', ref, first.candidateCommit)
      const before = await git('rev-parse', ref)
      const { merge } = await mergePreparedIssue(scene, first)
      assert.equal(merge.status, 'merged')
      assert.equal(await git('rev-parse', ref), mode === 'idle' ? merge.merge.commit : before)
      assert.equal(await git('rev-parse', 'HEAD'), main)
      if (mode === 'idle') {
        const second = await prepareMergedIssue(scene, { number: 22, file: 'b.txt', content: 'two\n', testCommand: 'node --version' })
        assert.ok(second.candidateCommit)
      }
    })
  }
})

test('two execution PRs in one repo integrate into exactly one final PR; valid evidence is reused, never re-run', async t => {
  const scene = await setupScene(t, { childNumbers: [21, 22] })
  const p21 = await prepareMergedIssue(scene, { number: 21, file: 'a.txt', content: 'base a\nissue 21 line\n', testCommand: 'printf 21' })
  const p22 = await prepareMergedIssue(scene, { number: 22, file: 'b.txt', content: 'issue 22 header\nb line two\nb line three\n', testCommand: 'printf 22' })
  await mergePreparedIssue(scene, p21)
  await mergePreparedIssue(scene, p22)
  const result = await assembleFinalCandidate(assembleArgs(scene))
  assert.equal(result.created, true)
  const record = result.record
  assert.equal(record.status, 'prepared')
  assert.equal(scene.finalPrAdapter.calls.repoPath, fs.realpathSync(scene.fixture.checkout))
  assert.notEqual(scene.finalPrAdapter.calls.scenePath, scene.finalPrAdapter.calls.repoPath)
  assert.equal(record.headCommit, scene.liveIteration().integrationCommit)
  assert.equal(record.headBranch, scene.iteration.branch + '-final')
  const deliveryRef = (await execFileAsync('git', ['ls-remote', scene.fixture.remote, 'refs/heads/' + record.headBranch])).stdout.trim()
  assert.equal(deliveryRef.split(/\s+/)[0], record.headCommit)
  assert.equal(record.sources.length, 2)
  assert.equal(record.drift.changed, false)
  assert.equal(record.drift.conflicted, false)
  assert.equal(record.verification.rerun.length, 0)
  assert.ok(record.verification.reused.length >= 4)
  assert.equal(scene.rerunCalls.length, 0)
  assert.equal(scene.finalPrAdapter.calls.create, 1)
  assert.equal(scene.candidateStore.list().length, 1)
  assert.ok(record.body.includes(REPO_KEY + '#21'))
  assert.ok(record.body.includes(REPO_KEY + '#22'))
  assert.equal(record.complete, true)

  // Idempotent re-entry: same single record, no second PR.
  const again = await assembleFinalCandidate(assembleArgs(scene))
  assert.equal(again.created, false)
  assert.equal(again.record.id, record.id)
  assert.equal(scene.finalPrAdapter.calls.create, 1)
  assert.equal(scene.candidateStore.list().length, 1)

  // The gate states the boundary: delivery never grants formal-merge authority.
  const gate = finalCandidateGate(record)
  assert.equal(gate.prepared, true)
  assert.equal(gate.usable, true)
  assert.equal(gate.allowed, false)
  assert.equal(finalCandidateGate(null).prepared, false)
})

test('target branch advance re-verifies only the affected combination and pins the actual candidate', async t => {
  const scene = await setupScene(t, { childNumbers: [21, 22] })
  const p21 = await prepareMergedIssue(scene, { number: 21, file: 'a.txt', content: 'base a\nissue 21 line\n', testCommand: 'printf 21' })
  const p22 = await prepareMergedIssue(scene, { number: 22, file: 'b.txt', content: 'issue 22 header\nb line two\nb line three\n', testCommand: 'printf 22' })
  await mergePreparedIssue(scene, p21)
  await mergePreparedIssue(scene, p22)
  const targetTip = await advanceRemoteDev(scene, [{ file: 'b.txt', content: 'b line one\nb line two\nb line three (target)\n' }])

  const result = await assembleFinalCandidate(assembleArgs(scene))
  const record = result.record
  assert.equal(record.drift.changed, true)
  assert.equal(record.drift.targetTip, targetTip)
  assert.deepEqual(record.drift.advancedFiles, ['b.txt'])
  assert.equal(record.drift.conflicted, false)
  assert.equal(record.headCommit, scene.liveIteration().integrationCommit)
  // Only the affected source (#22) re-ran its single recorded command; #21 was reused.
  assert.equal(record.verification.rerun.length, 1)
  assert.equal(record.verification.rerun[0].command, 'printf 22')
  assert.deepEqual(scene.rerunCalls.map(call => call.command), ['printf 22'])
  assert.equal(Object.hasOwn(scene.rerunCalls[0].options ?? {}, 'env'), false)
  assert.equal(record.verification.reused.some(entry => entry.source.startsWith(REPO_KEY + '#21')), true)
  assert.equal(record.complete, true)
  assert.ok(record.risks.some(risk => risk.includes('目标分支已前进')))
})

test('target advance conflict refuses without explicit resolutions, then resolves and re-verifies the affected parts', async t => {
  const scene = await setupScene(t, { childNumbers: [21, 22] })
  const p21 = await prepareMergedIssue(scene, { number: 21, file: 'a.txt', content: 'base a\nissue 21 line\n', testCommand: 'printf 21' })
  const p22 = await prepareMergedIssue(scene, { number: 22, file: 'b.txt', content: 'issue 22 header\nb line two\nb line three\n', testCommand: 'printf 22' })
  await mergePreparedIssue(scene, p21)
  await mergePreparedIssue(scene, p22)
  await advanceRemoteDev(scene, [{ file: 'a.txt', content: 'target rewrite of line one\n' }], 'target rewrites a')

  // No resolutions: an honest refusal, zero writes, no pending record.
  await assert.rejects(assembleFinalCandidate(assembleArgs(scene)), error => error.code === 'CONFLICT_RESOLUTION_REQUIRED')
  assert.equal(scene.candidateStore.list().length, 0)
  assert.equal(scene.finalPrAdapter.calls.create, 0)
  assert.equal(scene.rerunCalls.length, 0)

  // A bare 'ours' silently overwrites the candidate side: refused without recorded authorization.
  await assert.rejects(
    assembleFinalCandidate(assembleArgs(scene, { conflictResolutions: { 'a.txt': 'ours' } })),
    error => error.code === 'UNAUTHORIZED_OURS_RESOLUTION',
  )
  assert.equal(scene.candidateStore.list().length, 0)

  // Explicit resolutions: conflict handled in the isolated clone, affected source re-verified.
  const result = await assembleFinalCandidate(assembleArgs(scene, {
    conflictResolutions: { 'a.txt': 'theirs' },
  }))
  const record = result.record
  assert.equal(record.drift.conflicted, true)
  assert.deepEqual(record.drift.resolutions, [{ path: 'a.txt', mode: 'theirs' }])
  assert.equal(record.headCommit, record.drift.resolvedCommit)
  assert.notEqual(record.headCommit, scene.liveIteration().integrationCommit)
  assert.equal(record.headBranch, scene.iteration.branch + '-final')
  assert.equal(record.verification.rerun.length, 1)
  assert.equal(record.verification.rerun[0].command, 'printf 21')
  assert.deepEqual(scene.rerunCalls.map(call => call.command), ['printf 21'])
  // The resolution branch actually exists on the remote at the pinned candidate.
  const { stdout } = await execFileAsync('git', ['ls-remote', scene.fixture.remote, 'refs/heads/' + record.headBranch])
  assert.equal(stdout.trim().split(/\s+/)[0], record.headCommit)
  // The delivered PR pins the resolved candidate SHA on the dedicated delivery branch.
  const delivered = scene.finalPrAdapter.prs.get(record.pr.number)
  assert.equal(delivered.baseRefName, 'dev')
  assert.equal(delivered.headRefName, record.headBranch)
  assert.ok(record.risks.some(risk => risk.includes('冲突')))
})

test('registered agreements are the single scenario source: missing, stale-bound or补齐 evidence never fakes completion', async t => {
  const scene = await setupScene(t, { childNumbers: [21], planExtra: [23] })
  const p21 = await prepareMergedIssue(scene, { number: 21, file: 'a.txt', content: 'base a\nissue 21 line\n', testCommand: 'printf 21' })
  await mergePreparedIssue(scene, p21)
  const head = scene.liveIteration().integrationCommit
  scene.jointSource.registerAgreement({ spaceId: scene.space.id, mainKey: 'github.com/acme-org/service', mainNumber: 14, jointId: 'J1', summary: '登录链路联调', repos: [REPO_KEY] })

  // Registered agreement with no evidence: prepared, but completion never declared.
  const first = await assembleFinalCandidate(assembleArgs(scene))
  assert.equal(first.record.status, 'prepared')
  assert.equal(first.record.complete, false)
  assert.equal(first.record.joint.complete, false)
  assert.equal(first.record.joint.expectations.length, 1)
  assert.equal(first.record.gaps.length, 2)

  // A same-id entry bound to a moved SHA proves nothing: 待核实. Omitting parameters cannot
  // clear the registered agreement — the registry is the single source.
  scene.jointSource.recordEvidence({ spaceId: scene.space.id, mainKey: 'github.com/acme-org/service', mainNumber: 14, jointId: 'J1', repoKey: REPO_KEY, command: 'printf J', exitCode: 0, commit: 'e'.repeat(40) })
  const stale = await assembleFinalCandidate(assembleArgs(scene))
  assert.equal(stale.created, false)
  assert.equal(stale.rechecked, false)
  assert.equal(stale.record.joint.complete, false)
  assert.equal(stale.record.complete, false)
  assert.equal(scene.finalPrAdapter.calls.create, 1)

  // Correctly-bound evidence补齐 the scenario: re-check flips coverage; the #23 gap still blocks completion.
  scene.jointSource.recordEvidence({ spaceId: scene.space.id, mainKey: 'github.com/acme-org/service', mainNumber: 14, jointId: 'J1', repoKey: REPO_KEY, command: 'printf J', exitCode: 0, commit: head })
  const filled = await assembleFinalCandidate(assembleArgs(scene))
  assert.equal(filled.rechecked, true)
  assert.equal(filled.record.joint.complete, true)
  assert.equal(filled.record.complete, false)
  assert.equal(filled.record.gaps.some(gap => gap.includes('#23')), true)
  assert.equal(scene.finalPrAdapter.calls.create, 1)
  assert.equal(filled.record.pr.number, first.record.pr.number)
})

test('another repository is verified only against its CURRENT pinned commit; unknown or stale SHA stays 待核实', async t => {
  const scene = await setupScene(t, { childNumbers: [21] })
  const p21 = await prepareMergedIssue(scene, { number: 21, file: 'a.txt', content: 'base a\nissue 21 line\n', testCommand: 'printf 21' })
  await mergePreparedIssue(scene, p21)
  const head = scene.liveIteration().integrationCommit
  const OTHER = 'github.com/acme-org/other'
  // The trusted root plan must actually cover the other repository for the agreed scope.
  {
    const root = scene.intakeStore.getTakeover({ repoKey: REPO_KEY, number: 14 })
    const plan = structuredClone(root.plan)
    plan.items.push({
      key: OTHER + '#99', repoKey: OTHER, owner: 'acme-org', repo: 'other', number: 99,
      relation: 'child', title: '跨仓计划项', state: 'OPEN', url: 'https://github.com/acme-org/other/issues/99',
      ownerIdentity: null, role: 'child', included: true, readiness: null, missing: [], reason: null,
      dependencies: [], dependenciesMissing: [], executableScope: null,
    })
    scene.intakeStore.refreshPlan({ ref: { repoKey: REPO_KEY, number: 14 }, sessionId: 'session-main-1', plan })
  }
  scene.jointSource.registerAgreement({ spaceId: scene.space.id, mainKey: 'github.com/acme-org/service', mainNumber: 14, jointId: 'J1', summary: '跨仓联调', repos: [REPO_KEY, OTHER] })
  scene.jointSource.recordEvidence({ spaceId: scene.space.id, mainKey: 'github.com/acme-org/service', mainNumber: 14, jointId: 'J1', repoKey: REPO_KEY, command: 'true', exitCode: 0, commit: head })
  scene.jointSource.recordEvidence({ spaceId: scene.space.id, mainKey: 'github.com/acme-org/service', mainNumber: 14, jointId: 'J1', repoKey: OTHER, command: 'true', exitCode: 0, commit: 'c'.repeat(40) })

  // Other repo's pinned commit unobtainable: 待核实, never complete.
  scene.pinnedLookup = new Map()
  const sourceNoPin = { ...scene.jointSource, pinnedCommit: async ({ repoKey }) => (scene.pinnedLookup.get(repoKey) ?? null) }
  const unproved = await assembleFinalCandidate(assembleArgs(scene, { jointSource: sourceNoPin }))
  assert.equal(unproved.record.joint.complete, false)
  assert.ok(unproved.record.joint.expectations[0].reason.includes('尚未取得'))

  // Current pinned commit available and matching: verified, and the state change re-checks.
  scene.pinnedLookup.set(OTHER, 'c'.repeat(40))
  const verified = await assembleFinalCandidate(assembleArgs(scene, { jointSource: sourceNoPin }))
  assert.equal(verified.rechecked, true)
  assert.equal(verified.record.joint.complete, true)
  assert.equal(verified.record.complete, true)
  assert.equal(verified.record.headCommit, unproved.record.headCommit)
  assert.equal(verified.record.pr.number, unproved.record.pr.number)
  assert.equal(verified.record.bodySync, 'synced')
  assert.equal(scene.finalPrAdapter.prs.get(verified.record.pr.number).body, verified.record.body)
  assert.equal(scene.finalPrAdapter.calls.create, 1)
  const writes = scene.finalPrAdapter.calls.update
  const same = await assembleFinalCandidate(assembleArgs(scene, { jointSource: sourceNoPin }))
  assert.equal(same.rechecked, false)
  assert.equal(same.record.complete, true)
  assert.equal(scene.finalPrAdapter.calls.update, writes)
  assert.equal(scene.finalPrAdapter.calls.create, 1)

  // The other repository then re-pinned to a new SHA while its evidence still binds the old one:
  // honest 待核实 with the mismatch recorded, and completion is withdrawn.
  scene.pinnedLookup.set(OTHER, 'd'.repeat(40))
  const mismatched = await assembleFinalCandidate(assembleArgs(scene, { jointSource: sourceNoPin }))
  assert.equal(mismatched.rechecked, true)
  assert.equal(mismatched.record.joint.complete, false)
  assert.equal(mismatched.record.complete, false)
  assert.ok(mismatched.record.joint.expectations[0].reason.includes('不一致'))
})

test('a multi-repo plan with no registered agreement stays unproven until no-joint is declared explicitly', async t => {
  const scene = await setupScene(t, { childNumbers: [21] })
  const p21 = await prepareMergedIssue(scene, { number: 21, file: 'a.txt', content: 'base a\nissue 21 line\n', testCommand: 'printf 21' })
  await mergePreparedIssue(scene, p21)
  const OTHER = 'github.com/acme-org/other'
  {
    const root = scene.intakeStore.getTakeover({ repoKey: REPO_KEY, number: 14 })
    const plan = structuredClone(root.plan)
    plan.items.push({
      key: OTHER + '#99', repoKey: OTHER, owner: 'acme-org', repo: 'other', number: 99,
      relation: 'child', title: '跨仓计划项', state: 'OPEN', url: 'https://github.com/acme-org/other/issues/99',
      ownerIdentity: null, role: 'child', included: true, readiness: null, missing: [], reason: null,
      dependencies: [], dependenciesMissing: [], executableScope: null,
    })
    scene.intakeStore.refreshPlan({ ref: { repoKey: REPO_KEY, number: 14 }, sessionId: 'session-main-1', plan })
  }

  // Nothing registered: a multi-repo plan cannot prove "no joint needed".
  const unregistered = await assembleFinalCandidate(assembleArgs(scene))
  assert.equal(unregistered.record.joint.complete, false)
  assert.equal(unregistered.record.joint.unknown, true)
  assert.equal(unregistered.record.complete, false)

  // An explicit declaration is the only way to state "no joint scenario this round".
  scene.jointSource.declareNoJoint({ spaceId: scene.space.id, mainKey: 'github.com/acme-org/service', mainNumber: 14, reason: '本迭代无跨仓联调场景' })
  const declared = await assembleFinalCandidate(assembleArgs(scene))
  assert.equal(declared.record.joint.complete, true)
  assert.equal(declared.record.complete, true)
})

test('a moved integration head or a pending merge refuses with zero writes before the head is fixed', async t => {
  const scene = await setupScene(t, { childNumbers: [21, 22] })
  const p21 = await prepareMergedIssue(scene, { number: 21, file: 'a.txt', content: 'base a\nissue 21 line\n', testCommand: 'printf 21' })
  const p22 = await prepareMergedIssue(scene, { number: 22, file: 'b.txt', content: 'issue 22 header\nb line two\nb line three\n', testCommand: 'printf 22' })
  await mergePreparedIssue(scene, p21)
  await mergePreparedIssue(scene, p22)

  // Someone pushes an unregistered commit onto the integration branch.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-sneaky-'))
  try {
    await execFileAsync('git', ['clone', '--quiet', scene.fixture.remote, dir])
    await execFileAsync('git', ['-C', dir, 'checkout', '--quiet', scene.iteration.branch])
    fs.writeFileSync(path.join(dir, 'sneaky.txt'), 'unregistered\n')
    await execFileAsync('git', ['-C', dir, 'add', '.'])
    await execFileAsync('git', ['-C', dir, '-c', 'user.name=Sneaky', '-c', 'user.email=sneaky@localhost', 'commit', '-m', 'unregistered advance'])
    await execFileAsync('git', ['-C', dir, 'push', 'origin', scene.iteration.branch])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
  await assert.rejects(assembleFinalCandidate(assembleArgs(scene)), error => error.code === 'INTEGRATION_HEAD_NOT_FIXED')
  assert.equal(scene.finalPrAdapter.calls.create, 0)
  assert.equal(scene.candidateStore.list().length, 0)
})

test('a pending merge registration keeps the head unfixed and refuses before any write', async t => {
  const scene = await setupScene(t, { childNumbers: [21] })
  const p21 = await prepareMergedIssue(scene, { number: 21, file: 'a.txt', content: 'base a\nissue 21 line\n', testCommand: 'printf 21' })
  await mergePreparedIssue(scene, p21)
  scene.mergeStore.register({
    spaceId: scene.space.id,
    issueKey: REPO_KEY + '#22',
    repoKey: REPO_KEY,
    host: 'github.com',
    owner: 'acme-org',
    repo: 'service',
    number: 22,
    executionId: 'execution-pending-22',
    reviewId: 'review-pending-22',
    iterationId: scene.iteration.id,
    executionPrId: 'pr-pending-22',
    worktreePath: scene.fixture.checkout,
    branch: 'pending-branch',
    baseBranch: scene.iteration.branch,
    candidateCommit: '2'.repeat(40),
    pr: { number: 799, url: 'https://github.com/acme-org/service/pull/799' },
  })
  await assert.rejects(assembleFinalCandidate(assembleArgs(scene)), error => error.code === 'INTEGRATION_HEAD_NOT_FIXED')
  assert.equal(scene.finalPrAdapter.calls.create, 0)
  assert.equal(scene.candidateStore.list().length, 0)
})

test('an untrusted main ledger refuses with zero remote calls', async t => {
  const scene = await setupScene(t, { childNumbers: [21] })
  const p21 = await prepareMergedIssue(scene, { number: 21, file: 'a.txt', content: 'base a\nissue 21 line\n', testCommand: 'printf 21' })
  await mergePreparedIssue(scene, p21)
  const emptyLedger = openIntakeStore(path.join(scene.stateDir, 'empty-intakes.json'))
  await assert.rejects(
    assembleFinalCandidate(assembleArgs(scene, { intakeStore: emptyLedger })),
    error => error.code === 'SCOPE_NOT_TRUSTED',
  )
  assert.equal(scene.finalPrAdapter.calls.create, 0)
  assert.equal(scene.candidateStore.list().length, 0)
})

test('a lost create outcome stays pending-verification and recovers read-only without a second create', async t => {
  const scene = await setupScene(t, { childNumbers: [21] })
  const p21 = await prepareMergedIssue(scene, { number: 21, file: 'a.txt', content: 'base a\nissue 21 line\n', testCommand: 'printf 21' })
  await mergePreparedIssue(scene, p21)
  const failing = makeFinalPrAdapter({ remote: scene.fixture.remote })
  const boom = new Error('process lost after push')
  boom.phase = 'create'
  const originalCreate = failing.create.bind(failing)
  // The lost window: the push lands, the create reply and receipt are lost.
  failing.create = async (request) => {
    failing.calls.create += 1
    if (failing.calls.create === 1) {
      await execFileAsync('git', ['-C', request.worktreePath, 'push', scene.fixture.remote, request.candidateCommit + ':refs/heads/' + request.head])
      throw boom
    }
    return originalCreate(request)
  }
  scene.finalPrAdapter = failing

  await assert.rejects(assembleFinalCandidate(assembleArgs(scene)), error => error.code === 'FINAL_PR_UNVERIFIED_PENDING')
  const pending = scene.candidateStore.list()
  assert.equal(pending.length, 1)
  assert.equal(pending[0].status, 'pending-verification')

  // Read-only recovery: the lost create actually landed on the remote (pushed head + PR
  // visible), so the read-only find settles the version without a second create.
  const pendingRecord = scene.candidateStore.list()[0]
  failing.prs.set(950, {
    number: 950,
    url: 'https://github.com/acme-org/service/pull/950',
    baseRefName: 'dev',
    headRefName: pendingRecord.headBranch,
  })
  const old = scene.candidateStore
  const reopen = () => openFinalCandidateStore(path.join(scene.stateDir, 'final-candidates.json'))
  scene.candidateStore = reopen()
  const recovered = await assembleFinalCandidate(assembleArgs(scene))
  assert.equal(recovered.record.status, 'prepared')
  assert.equal(recovered.created, false)
  assert.throws(() => old.update(pendingRecord.id, next => { next.attempts++ }), { code: 'STALE_RECEIPT_STORE' })
  assert.equal(reopen().list()[0].status, 'prepared')
  assert.equal(failing.calls.create, 1)
})

test('after the candidate is prepared, an advanced integration head re-checks by impact and keeps the same PR identity', async t => {
  const scene = await setupScene(t, { childNumbers: [21, 22] })
  const p21 = await prepareMergedIssue(scene, { number: 21, file: 'a.txt', content: 'base a\nissue 21 line\n', testCommand: 'printf 21' })
  const p22 = await prepareMergedIssue(scene, { number: 22, file: 'b.txt', content: 'issue 22 header\nb line two\nb line three\n', testCommand: 'printf 22' })
  await mergePreparedIssue(scene, p21)
  const first = await assembleFinalCandidate(assembleArgs(scene))
  assert.equal(first.record.complete, false)
  assert.equal(first.record.gaps.some(gap => gap.includes('#22')), true)

  // The second execution lands after the candidate was prepared: the pinned version moved.
  await mergePreparedIssue(scene, p22)
  const rechecked = await assembleFinalCandidate(assembleArgs(scene))
  assert.equal(rechecked.created, false)
  assert.equal(rechecked.rechecked, true)
  assert.equal(rechecked.record.headCommit, scene.liveIteration().integrationCommit)
  assert.notEqual(rechecked.record.headCommit, first.record.headCommit)
  assert.equal(rechecked.record.sources.length, 2)
  assert.equal(rechecked.record.complete, true)
  assert.equal(rechecked.record.pr.number, first.record.pr.number)
  assert.equal(scene.finalPrAdapter.calls.create, 1)
  assert.ok(rechecked.record.history.some(entry => entry.event === 'superseded'))
  assert.ok(rechecked.record.history.some(entry => entry.event === 'rechecked'))
  assert.equal(finalCandidateGate(rechecked.record).usable, true)
  const deliveryRef = (await execFileAsync('git', ['ls-remote', scene.fixture.remote, 'refs/heads/' + rechecked.record.headBranch])).stdout.trim()
  assert.equal(deliveryRef.split(/\s+/)[0], rechecked.record.headCommit)
})

test('a second target advance after preparation re-verifies only the still-affected combination and updates metadata in place', async t => {
  const scene = await setupScene(t, { childNumbers: [21, 22] })
  const p21 = await prepareMergedIssue(scene, { number: 21, file: 'a.txt', content: 'base a\nissue 21 line\n', testCommand: 'printf 21' })
  const p22 = await prepareMergedIssue(scene, { number: 22, file: 'b.txt', content: 'issue 22 header\nb line two\nb line three\n', testCommand: 'printf 22' })
  await mergePreparedIssue(scene, p21)
  await mergePreparedIssue(scene, p22)
  const first = await assembleFinalCandidate(assembleArgs(scene))
  const rerunsAfterFirst = scene.rerunCalls.length
  const headAfterFirst = first.record.headCommit

  const secondTip = await advanceRemoteDev(scene, [{ file: 'b.txt', content: 'issue 22 header\nb line two\nb line three (target 2)\n' }], 'target advances again')
  const again = await assembleFinalCandidate(assembleArgs(scene))
  assert.equal(again.rechecked, true)
  assert.equal(again.record.targetTip, secondTip)
  assert.equal(again.record.headCommit, headAfterFirst)
  assert.equal(again.record.verification.rerun.length, 1)
  assert.equal(again.record.verification.rerun[0].command, 'printf 22')
  assert.deepEqual(scene.rerunCalls.slice(rerunsAfterFirst).map(call => call.command), ['printf 22'])
  assert.equal(again.record.pr.number, first.record.pr.number)
  assert.equal(scene.finalPrAdapter.calls.create, 1)
})

test('an explicitly authorized ours resolution is recorded; an unauthorized one never completes', async t => {
  const scene = await setupScene(t, { childNumbers: [21] })
  const p21 = await prepareMergedIssue(scene, { number: 21, file: 'a.txt', content: 'base a\nissue 21 line\n', testCommand: 'printf 21' })
  await mergePreparedIssue(scene, p21)
  await advanceRemoteDev(scene, [{ file: 'a.txt', content: 'target rewrite of line one\n' }], 'target rewrites a')
  await assert.rejects(
    assembleFinalCandidate(assembleArgs(scene, { conflictResolutions: { 'a.txt': 'ours' } })),
    error => error.code === 'UNAUTHORIZED_OURS_RESOLUTION',
  )
  await assert.rejects(
    assembleFinalCandidate(assembleArgs(scene, { conflictResolutions: { 'a.txt': { mode: 'ours' } } })),
    error => error.code === 'UNAUTHORIZED_OURS_RESOLUTION',
  )
  assert.equal(scene.candidateStore.list().length, 0)
  const result = await assembleFinalCandidate(assembleArgs(scene, {
    conflictResolutions: { 'a.txt': { mode: 'ours', authorized: true, reason: '人工裁决：目标侧表述为准（测试夹具授权记录）' } },
  }))
  assert.equal(result.record.drift.conflicted, true)
  assert.equal(result.record.drift.resolutions[0].mode, 'ours')
  assert.equal(typeof result.record.drift.resolutions[0].reason, 'string')
  assert.equal(result.record.status, 'prepared')
})

test('a caller cannot override the formal target branch', async t => {
  const scene = await setupScene(t, { childNumbers: [21] })
  const p21 = await prepareMergedIssue(scene, { number: 21, file: 'a.txt', content: 'base a\nissue 21 line\n', testCommand: 'printf 21' })
  await mergePreparedIssue(scene, p21)
  await assert.rejects(
    assembleFinalCandidate(assembleArgs(scene, { targetBranch: 'main' })),
    error => error.code === 'TARGET_BRANCH_REFUSED',
  )
  await assert.rejects(
    assembleFinalCandidate(assembleArgs(scene, { targetBranch: 'random-branch' })),
    error => error.code === 'TARGET_BRANCH_REFUSED',
  )
  const ok = await assembleFinalCandidate(assembleArgs(scene, { targetBranch: 'dev' }))
  assert.equal(ok.record.status, 'prepared')
})

test('a replaced effective push address refuses with zero writes', async t => {
  const scene = await setupScene(t, { childNumbers: [21] })
  const p21 = await prepareMergedIssue(scene, { number: 21, file: 'a.txt', content: 'base a\nissue 21 line\n', testCommand: 'printf 21' })
  await mergePreparedIssue(scene, p21)
  const evil = path.join(scene.fixture.root, 'evil.git')
  await execFileAsync('git', ['init', '--bare', evil])
  await git(scene.fixture.checkout, ['config', 'remote.origin.pushurl', evil])
  await assert.rejects(
    assembleFinalCandidate(assembleArgs(scene)),
    error => error.code === 'PUSH_URL_MISMATCH',
  )
  assert.equal(scene.candidateStore.list().length, 0)
  assert.equal(scene.finalPrAdapter.calls.create, 0)
  const { stdout } = await execFileAsync('git', ['-C', evil, 'for-each-ref'])
  assert.equal(stdout.trim(), '')
})

test('an integration result outside the trusted plan blocks explicitly instead of counting silently', async t => {
  const scene = await setupScene(t, { childNumbers: [21] })
  const p21 = await prepareMergedIssue(scene, { number: 21, file: 'a.txt', content: 'base a\nissue 21 line\n', testCommand: 'printf 21' })
  await mergePreparedIssue(scene, p21)
  const sha = '9'.repeat(40)
  scene.mergeStore.register({
    spaceId: scene.space.id,
    issueKey: REPO_KEY + '#77',
    repoKey: REPO_KEY,
    host: 'github.com',
    owner: 'acme-org',
    repo: 'service',
    number: 77,
    executionId: 'execution-77',
    reviewId: 'review-77',
    iterationId: scene.iteration.id,
    executionPrId: 'pr-77',
    worktreePath: scene.fixture.checkout,
    branch: 'branch-77',
    baseBranch: scene.iteration.branch,
    candidateCommit: sha,
    pr: { number: 799, url: 'https://github.com/acme-org/service/pull/799' },
  })
  scene.mergeStore.update(scene.mergeStore.list().at(-1).id, next => {
    next.status = 'merged'
    next.merge = { commit: '8'.repeat(40), baseTipBefore: scene.iteration.integrationCommit, baseTipAfter: '8'.repeat(40), mergedAt: new Date().toISOString(), readBackAt: new Date().toISOString() }
    next.checks = { rerun: [], reused: [] }
  })
  await assert.rejects(
    assembleFinalCandidate(assembleArgs(scene)),
    error => error.code === 'OUT_OF_PLAN_INTEGRATION',
  )
  assert.equal(scene.candidateStore.list().length, 0)
  assert.equal(scene.finalPrAdapter.calls.create, 0)
})

test('stale review evidence at the exact SHA (#76 gate) blocks delivery even after a pass', async t => {
  const scene = await setupScene(t, { childNumbers: [21] })
  const p21 = await prepareMergedIssue(scene, { number: 21, file: 'a.txt', content: 'base a\nissue 21 line\n', testCommand: 'printf 21' })
  await mergePreparedIssue(scene, p21)
  const review = scene.reviewStore.getByExecution(p21.execution.id)
  const file = path.join(scene.stateDir, 'reviews.json')
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
  const target = doc.reviews.find(item => item.id === review.id)
  target.reverification = { at: new Date().toISOString(), manualChangeId: 'manual-change-1', kind: 'committed', scope: null, note: '测试夹具：审查通过后现场变化。' }
  fs.writeFileSync(file, JSON.stringify(doc, null, 2))
  const staleReviewStore = openReviewStore(file)
  await assert.rejects(
    assembleFinalCandidate(assembleArgs(scene, { reviewStore: staleReviewStore })),
    error => error.code === 'REVIEW_EVIDENCE_STALE',
  )
  assert.equal(scene.candidateStore.list().length, 0)
  assert.equal(scene.finalPrAdapter.calls.create, 0)
})

test('a by-impact re-check refreshes the SAME PR body to the actual pinned SHA (same-number PATCH, no second create)', async t => {
  const scene = await setupScene(t, { childNumbers: [21, 22] })
  const p21 = await prepareMergedIssue(scene, { number: 21, file: 'a.txt', content: 'base a\nissue 21 line\n', testCommand: 'printf 21' })
  const p22 = await prepareMergedIssue(scene, { number: 22, file: 'b.txt', content: 'issue 22 header\nb line two\nb line three\n', testCommand: 'printf 22' })
  await mergePreparedIssue(scene, p21)
  const first = await assembleFinalCandidate(assembleArgs(scene))
  assert.equal(first.record.body.includes(first.record.headCommit), true)

  await mergePreparedIssue(scene, p22)
  const rechecked = await assembleFinalCandidate(assembleArgs(scene))
  assert.equal(rechecked.rechecked, true)
  assert.notEqual(rechecked.record.headCommit, first.record.headCommit)
  assert.equal(scene.finalPrAdapter.calls.create, 1)
  assert.equal(scene.finalPrAdapter.calls.update ?? 0, 1)
  assert.equal(rechecked.record.pr.number, first.record.pr.number)
  // Remote body, read-back and the reviewed record all name the ACTUAL pinned SHA.
  assert.equal(rechecked.record.body.includes(rechecked.record.headCommit), true)
  // (first.headCommit legitimately reappears as source #21's merge commit; the pinned line above is the check.)
  const remote = scene.finalPrAdapter.prs.get(rechecked.record.pr.number)
  assert.equal(remote.body, rechecked.record.body)
  assert.equal(rechecked.record.bodySync, 'synced')
  assert.equal(finalCandidateGate(rechecked.record).usable, true)
})

test('the persistent rework ledger blocks final assembly per space and keeps another space preparable', async t => {
  const scene = await setupScene(t, { childNumbers: [21] })
  const p21 = await prepareMergedIssue(scene, { number: 21, file: 'a.txt', content: 'base a\nissue 21 line\n', testCommand: 'printf 21' })
  await mergePreparedIssue(scene, p21)
  const merge = scene.mergeStore.list()[0]
  const reworkStore = openDownstreamReworkStore(path.join(scene.stateDir, 'rework.json'))
  const { record } = reworkStore.register({
    rootKey: REPO_KEY + '#14', originKey: REPO_KEY + '#14', originRevision: 2, downstreamKey: REPO_KEY + '#21',
    spaceId: scene.space.id, cause: 'missed-verification', decision: 'reopen-original', status: 'pending-reopen',
    invalidatedEvidence: [{ id: 'merge:' + merge.id }], preservedEvidence: [], replacementEvidence: [],
  })
  const directGate = reworkDeliveryGate({ store: reworkStore, spaceId: scene.space.id, iterationKey: REPO_KEY + '#14', issueKey: REPO_KEY + '#21', finalEvidenceIds: ['merge:' + merge.id] })
  assert.equal(directGate.allowed, false, JSON.stringify(directGate))
  await assert.rejects(
    assembleFinalCandidate(assembleArgs(scene, { reworkStore })),
    error => error instanceof FinalCandidateError && error.code === 'DOWNSTREAM_REWORK_STALE',
  )
  assert.equal(scene.finalPrAdapter.calls.create, 0)
  // A record of another space is not evidence of this space: preparation continues.
  reworkStore.update(record.id, next => { next.spaceId = 'space-other' })
  const prepared = await assembleFinalCandidate(assembleArgs(scene, { reworkStore }))
  assert.equal(prepared.created, true)
  // Reuse entry: a new pending record in this space invalidates the prepared candidate.
  reworkStore.register({
    rootKey: REPO_KEY + '#14', originKey: REPO_KEY + '#14', originRevision: 3, downstreamKey: REPO_KEY + '#21',
    spaceId: scene.space.id, cause: 'missed-verification', decision: 'reopen-original', status: 'pending-reopen',
    invalidatedEvidence: [{ id: 'merge:' + merge.id }], preservedEvidence: [], replacementEvidence: [],
  })
  await assert.rejects(
    assembleFinalCandidate(assembleArgs(scene, { reworkStore })),
    error => error instanceof FinalCandidateError && error.code === 'DOWNSTREAM_REWORK_STALE',
  )
})

test('a lost body-update receipt keeps the same PR number pending; observing re-entry confirms without a second write', async t => {
  const scene = await setupScene(t, { childNumbers: [21, 22] })
  const p21 = await prepareMergedIssue(scene, { number: 21, file: 'a.txt', content: 'base a\nissue 21 line\n', testCommand: 'printf 21' })
  const p22 = await prepareMergedIssue(scene, { number: 22, file: 'b.txt', content: 'issue 22 header\nb line two\nb line three\n', testCommand: 'printf 22' })
  await mergePreparedIssue(scene, p21)
  const first = await assembleFinalCandidate(assembleArgs(scene))

  await mergePreparedIssue(scene, p22)
  const flaky = scene.finalPrAdapter
  const originalUpdate = flaky.update.bind(flaky)
  let patchAttempts = 0
  flaky.update = async (request) => {
    patchAttempts += 1
    if (patchAttempts === 1) {
      // The update lands remotely, then the receipt is lost.
      try { await originalUpdate(request) } catch { /* apply manually */ }
      const pr = flaky.prs.get(request.number)
      pr.body = request.body
      const error = new Error('process lost after patch')
      error.code = 'PR_UPDATE_UNKNOWN'
      error.phase = 'update'
      throw error
    }
    return originalUpdate(request)
  }

  await assert.rejects(
    assembleFinalCandidate(assembleArgs(scene)),
    error => error.code === 'PR_BODY_UPDATE_UNKNOWN',
  )
  const pending = scene.candidateStore.list()[0]
  assert.equal(pending.bodySync, 'pending-verification')
  assert.equal(typeof pending.pendingBody, 'string')
  assert.equal(finalCandidateGate(pending).usable, false)
  assert.equal(flaky.calls.create, 1)

  // Observing re-entry: the remote body already matches what was planned — confirm read-only,
  // same number, no second PATCH, and the candidate becomes usable again.
  const confirmed = await assembleFinalCandidate(assembleArgs(scene))
  assert.equal(confirmed.created, false)
  assert.equal(confirmed.rechecked, false)
  assert.equal(confirmed.record.bodySync, 'synced')
  assert.equal(confirmed.record.pendingBody, null)
  assert.equal(confirmed.record.pr.number, first.record.pr.number)
  assert.equal(flaky.calls.update, 1)
  assert.equal(confirmed.record.history.some(entry => entry.event === 'body-sync-confirmed'), true)
  assert.equal(patchAttempts, 1)
  assert.equal(finalCandidateGate(confirmed.record).usable, true)
})

test('a real git push that landed with a lost response is reconciled read-only: exact planned SHA observed, no blind re-push', async t => {
  const scene = await setupScene(t, { childNumbers: [21, 22] })
  const p21 = await prepareMergedIssue(scene, { number: 21, file: 'a.txt', content: 'base a\nissue 21 line\n', testCommand: 'printf 21' })
  const p22 = await prepareMergedIssue(scene, { number: 22, file: 'b.txt', content: 'issue 22 header\nb line two\nb line three\n', testCommand: 'printf 22' })
  await mergePreparedIssue(scene, p21)
  const first = await assembleFinalCandidate(assembleArgs(scene))

  await mergePreparedIssue(scene, p22)
  // The push applies against the bare remote, then the transport response is lost.
  let pushAttempts = 0
  const execWithTimeout = async (file, args, options) => {
    const isLostPush = file === 'git' && args.includes('push') && args.includes('https://github.com/acme-org/service.git')
    if (!isLostPush) return scene.exec(file, args, options)
    pushAttempts += 1
    await scene.exec(file, args, options)
    throw new Error('transport deadline exceeded after pack transfer')
  }
  await assert.rejects(
    assembleFinalCandidate(assembleArgs(scene, { exec: execWithTimeout })),
    error => error.code === 'DELIVERY_PUSH_UNKNOWN',
  )
  const pending = scene.candidateStore.list()[0]
  assert.equal(pending.pendingPush !== null, true)
  assert.equal(pending.bodySync, 'pending-verification')
  assert.equal(finalCandidateGate(pending).usable, false)
  // The remote truth: delivery branch already at the planned new SHA.
  const { stdout } = await execFileAsync('git', ['ls-remote', scene.fixture.remote, 'refs/heads/' + pending.headBranch])
  assert.equal(stdout.trim().split(/\s+/)[0], pending.pendingPush.newHeadCommit)
  assert.equal(scene.finalPrAdapter.calls.create, 1)

  const execWithPriorObservation = async (file, args, options) => {
    if (file === 'git' && args.includes('push')) throw new Error('read-only recovery must not push')
    const ref = 'refs/heads/' + pending.headBranch
    if (file === 'git' && args.includes('ls-remote') && args.at(-1) === ref) {
      return { stdout: pending.pendingPush.oldHeadCommit + '\t' + ref + '\n', stderr: '' }
    }
    return scene.exec(file, args, options)
  }
  await assert.rejects(assembleFinalCandidate(assembleArgs(scene, { exec: execWithPriorObservation })),
    error => error.code === 'FINAL_PR_UNVERIFIED_PENDING')
  assert.equal(finalCandidateGate(scene.candidateStore.list()[0]).usable, false)

  // Re-entry observes the exact planned SHA: no blind re-push, same PR number, body synced.
  const recovered = await assembleFinalCandidate(assembleArgs(scene))
  assert.equal(recovered.created, false)
  assert.equal(recovered.record.pr.number, first.record.pr.number)
  assert.equal(recovered.record.headCommit, pending.pendingPush.newHeadCommit)
  assert.equal(recovered.record.integrationHead, scene.liveIteration().integrationCommit)
  assert.deepEqual(recovered.record.sources.map(source => source.issueKey), [REPO_KEY + '#21', REPO_KEY + '#22'])
  assert.equal(recovered.record.complete, pending.pendingPush.snapshot.complete)
  assert.deepEqual(recovered.record.verification, pending.pendingPush.snapshot.verification)
  assert.equal(recovered.record.bodySync, 'synced')
  assert.equal(pushAttempts, 1)
  assert.equal(recovered.record.history.some(entry => entry.event === 'push-confirmed'), true)
  assert.equal(finalCandidateGate(recovered.record).usable, true)
})

test('a same-id evidence record from another space never satisfies this round', async t => {
  const scene = await setupScene(t, { childNumbers: [21] })
  const p21 = await prepareMergedIssue(scene, { number: 21, file: 'a.txt', content: 'base a\nissue 21 line\n', testCommand: 'printf 21' })
  await mergePreparedIssue(scene, p21)
  const head = scene.liveIteration().integrationCommit
  const agreement = scene.jointSource.registerAgreement({ spaceId: scene.space.id, mainKey: 'github.com/acme-org/service', mainNumber: 14, jointId: 'J1', summary: '登录链路联调', repos: [REPO_KEY] })
  // Rogue record: same jointId and a matching SHA, but issued under ANOTHER space id.
  const evidenceFile = path.join(scene.stateDir, 'joint-evidence.json')
  const doc = JSON.parse(fs.readFileSync(evidenceFile, 'utf8'))
  doc.evidence.push({
    id: 'joint-evidence-rogue',
    agreementId: agreement.id,
    spaceId: 'space-evil',
    mainKey: 'github.com/acme-org/service',
    mainNumber: 14,
    jointId: 'J1',
    repoKey: REPO_KEY,
    command: 'true',
    exitCode: 0,
    at: new Date().toISOString(),
    commit: head,
    summary: null,
    path: null,
    exchangeRef: null,
  })
  fs.writeFileSync(evidenceFile, JSON.stringify(doc, null, 2))
  const rogue = await assembleFinalCandidate(assembleArgs(scene))
  assert.equal(rogue.record.joint.complete, false)
  assert.equal(rogue.record.complete, false)
  assert.ok(rogue.record.joint.expectations[0].reason.includes('缺少'))
  // A properly-bound record of THIS round verifies; the rogue one never contributed.
  scene.jointSource.recordEvidence({ spaceId: scene.space.id, mainKey: 'github.com/acme-org/service', mainNumber: 14, jointId: 'J1', repoKey: REPO_KEY, command: 'true', exitCode: 0, commit: head })
  const verified = await assembleFinalCandidate(assembleArgs(scene))
  assert.equal(verified.rechecked, true)
  assert.equal(verified.record.joint.complete, true)
  assert.equal(verified.record.complete, true)
})

test('a pending body sync is never confirmed usable when the target moved: re-check by impact instead', async t => {
  const scene = await setupScene(t, { childNumbers: [21, 22] })
  const p21 = await prepareMergedIssue(scene, { number: 21, file: 'a.txt', content: 'base a\nissue 21 line\n', testCommand: 'printf 21' })
  const p22 = await prepareMergedIssue(scene, { number: 22, file: 'b.txt', content: 'issue 22 header\nb line two\nb line three\n', testCommand: 'printf 22' })
  await mergePreparedIssue(scene, p21)
  const first = await assembleFinalCandidate(assembleArgs(scene))
  await mergePreparedIssue(scene, p22)

  const flaky = scene.finalPrAdapter
  const originalUpdate = flaky.update.bind(flaky)
  let patchAttempts = 0
  flaky.update = async (request) => {
    patchAttempts += 1
    if (patchAttempts === 1) {
      try { await originalUpdate(request) } catch { /* apply manually */ }
      flaky.prs.get(request.number).body = request.body
      const error = new Error('process lost after patch')
      error.code = 'PR_UPDATE_UNKNOWN'
      error.phase = 'update'
      throw error
    }
    return originalUpdate(request)
  }
  await assert.rejects(assembleFinalCandidate(assembleArgs(scene)), error => error.code === 'PR_BODY_UPDATE_UNKNOWN')
  assert.equal(scene.candidateStore.list()[0].bodySync, 'pending-verification')

  // Target moves while the body sync is pending: observing re-entry must NOT confirm the stale
  // body as usable — it re-checks by impact and updates everything in place.
  const newTip = await advanceRemoteDev(scene, [{ file: 'b.txt', content: 'issue 22 header\nb line two\nb line three (target 3)\n' }], 'target moves during pending body sync')
  const rechecked = await assembleFinalCandidate(assembleArgs(scene))
  assert.equal(rechecked.rechecked, true)
  assert.equal(rechecked.record.targetTip, newTip)
  assert.equal(rechecked.record.bodySync, 'synced')
  assert.equal(rechecked.record.body.includes(rechecked.record.headCommit), true)
  assert.equal(rechecked.record.pr.number, first.record.pr.number)
  assert.equal(finalCandidateGate(rechecked.record).usable, true)
})
test('生产固定提交查询：宿主未注入 pinnedCommit 时从候选台账按空间、主单和仓库现查', async () => {
  const ledger = {
    records: [
      { spaceId: 'space-1', mainNumber: 14, repoKey: 'github.com/acme-org/other', status: 'pending-verification', headCommit: 'b'.repeat(40) },
      { spaceId: 'space-1', mainNumber: 14, repoKey: 'github.com/acme-org/other', status: 'prepared', headCommit: 'c'.repeat(40) },
      { spaceId: 'space-1', mainNumber: 15, repoKey: 'github.com/acme-org/other', status: 'prepared', headCommit: 'd'.repeat(40) },
      { spaceId: 'space-2', mainNumber: 14, repoKey: 'github.com/acme-org/other', status: 'prepared', headCommit: 'e'.repeat(40) },
      { spaceId: 'space-1', mainNumber: 14, repoKey: 'github.com/acme-org/web', status: 'prepared', headCommit: 'f'.repeat(40) },
      { spaceId: 'space-1', mainNumber: 14, repoKey: 'github.com/acme-org/pending-only', status: 'pending-verification', headCommit: 'a'.repeat(40) },
    ],
    list() { return this.records },
  }
  const candidateStore = ledger
  const id = { spaceId: 'space-1', mainKey: 'github.com/acme-org/service#14', mainNumber: 14 }
  // 台账里同一主单有多个候选时取已准备好的那个，绝不跨主单、跨空间或串仓库。
  assert.equal(await resolvePinnedCommit({ jointSource: null, candidateStore, ...id, repoKey: 'github.com/acme-org/other' }), 'c'.repeat(40))
  assert.equal(await resolvePinnedCommit({ jointSource: null, candidateStore, ...id, repoKey: 'github.com/acme-org/web' }), 'f'.repeat(40))
  assert.equal(await resolvePinnedCommit({ jointSource: null, candidateStore, ...id, repoKey: 'github.com/acme-org/missing' }), null)
  // 只有未准备好的记录时默认不当作已固定的对端提交（待核实）；显式放宽时才返回它。
  assert.equal(await resolvePinnedCommit({ jointSource: null, candidateStore, ...id, repoKey: 'github.com/acme-org/pending-only' }), null)
  assert.equal(await resolvePinnedCommit({ jointSource: null, candidateStore, ...id, repoKey: 'github.com/acme-org/pending-only', preferPrepared: false }), 'a'.repeat(40))
  // 宿主显式注入的查询优先（隔离测试与特殊环境），台账不覆盖它。
  const explicit = { pinnedCommit: async ({ repoKey }) => repoKey === 'github.com/acme-org/other' ? '9'.repeat(40) : null }
  assert.equal(await resolvePinnedCommit({ jointSource: explicit, candidateStore, ...id, repoKey: 'github.com/acme-org/other' }), '9'.repeat(40))
})

function digestRefOf(command) {
  return 'sha256:' + testCommandDigest(command)
}

function spyShellExec(baseExec) {
  const shellCommands = []
  const exec = async (file, args, options) => {
    if (file === '/bin/sh' && args[0] === '-c') shellCommands.push(args[1])
    return baseExec(file, args, options)
  }
  return { exec, shellCommands }
}

test('digest test commands reuse without resolving on no drift, and resolve only affected source on target advance through isolated runner without leaking raw scripts', async t => {
  const scene = await setupScene(t, { childNumbers: [21, 22] })
  const raw21 = 'printf "SECRET_CMD_21"'
  const raw22 = 'printf "SECRET_CMD_22"'
  const ref21 = digestRefOf(raw21)
  const ref22 = digestRefOf(raw22)
  const p21 = await prepareMergedIssue(scene, { number: 21, file: 'a.txt', content: 'base a\nissue 21 line\n', testCommand: ref21 })
  const p22 = await prepareMergedIssue(scene, { number: 22, file: 'b.txt', content: 'issue 22 header\nb line two\nb line three\n', testCommand: ref22 })
  await mergePreparedIssue(scene, p21)
  await mergePreparedIssue(scene, p22)

  // 目标未前进：完全复用，不调用 resolveTestCommand，不执行任何复验或宿主 shell 命令。
  const noDriftSpy = spyShellExec(scene.exec)
  const noDrift = await assembleFinalCandidate(assembleArgs(scene, {
    exec: noDriftSpy.exec,
    resolveTestCommand: async () => { throw new Error('must not resolve when no drift') },
  }))
  assert.equal(noDrift.created, true)
  assert.equal(noDriftSpy.shellCommands.length, 0)
  assert.equal(scene.rerunCalls.length, 0)
  assert.equal(noDrift.record.verification.rerun.length, 0)
  assert.equal(noDrift.record.body.includes('SECRET_CMD_21'), false)
  assert.equal(noDrift.record.body.includes('SECRET_CMD_22'), false)

  // 目标仅前进 b.txt：仅 #22 受影响，只解析并经隔离执行器复验 #22，不传宿主 env，不调用 /bin/sh。
  await advanceRemoteDev(scene, [{ file: 'b.txt', content: 'b line one\nb line two\nb line three (target)\n' }])
  const seenCalls = []
  const driftSpy = spyShellExec(scene.exec)
  const rechecked = await assembleFinalCandidate(assembleArgs(scene, {
    exec: driftSpy.exec,
    resolveTestCommand: async ({ record, test }) => {
      seenCalls.push({ reviewId: record.id, test })
      assert.equal(record.id, p22.review.id)
      assert.equal(test.command, ref22)
      assert.deepEqual(test.native, {
        sessionId: 'session-executor-22',
        seq: 22,
        head: p22.candidateCommit,
        cwd: p22.worktreePath,
      })
      return raw22
    },
  }))
  assert.equal(seenCalls.length, 1)
  assert.equal(driftSpy.shellCommands.length, 0)
  assert.equal(scene.rerunCalls.length, 1)
  assert.equal(scene.rerunCalls[0].command, raw22)
  assert.equal(scene.rerunCalls[0].hasEnv, false)
  assert.equal(scene.rerunCalls[0].options.cwd, scene.rerunCalls[0].realCwd)
  assert.notEqual(scene.rerunCalls[0].options.cwd, fs.realpathSync(scene.fixture.checkout))
  assert.equal(rechecked.record.verification.rerun.length, 1)
  assert.equal(rechecked.record.verification.rerun[0].command, ref22)
  assert.equal(rechecked.record.body.includes(ref22), true)
  assert.equal(rechecked.record.body.includes('SECRET_CMD_21'), false)
  assert.equal(rechecked.record.body.includes('SECRET_CMD_22'), false)
  const persistedRaw = fs.readFileSync(path.join(scene.stateDir, 'final-candidates.json'), 'utf8')
  assert.equal(persistedRaw.includes('SECRET_CMD_21'), false)
  assert.equal(persistedRaw.includes('SECRET_CMD_22'), false)
  assert.equal(persistedRaw.includes(ref22), true)
})

test('failed rerun of resolved digest command reports only identifier and exit code without leaking script or stderr', async t => {
  const scene = await setupScene(t, { childNumbers: [22] })
  const secretScript = 'echo SECRET_STDERR_MARKER >&2; echo SECRET_SCRIPT_TOKEN >/dev/null; exit 7'
  const ref = digestRefOf(secretScript)
  const p22 = await prepareMergedIssue(scene, { number: 22, file: 'b.txt', content: 'issue 22 header\nb line two\nb line three\n', testCommand: ref })
  await mergePreparedIssue(scene, p22)
  await advanceRemoteDev(scene, [{ file: 'b.txt', content: 'b line one\nb line two\nb line three (target)\n' }])
  const spy = spyShellExec(scene.exec)
  const isolatedCalls = []

  await assert.rejects(
    assembleFinalCandidate(assembleArgs(scene, {
      exec: spy.exec,
      resolveTestCommand: async () => secretScript,
      runIsolatedTest: async (command, options) => {
        isolatedCalls.push({ command, options })
        const error = new Error('SECRET_SCRIPT_TOKEN ' + secretScript)
        error.code = 7
        error.stderr = 'SECRET_STDERR_MARKER'
        throw error
      },
    })),
    error => {
      assert.equal(error instanceof FinalCandidateError, true)
      assert.equal(error.code, 'CHECK_RERUN_FAILED')
      assert.ok(error.message.includes(ref))
      assert.ok(error.message.includes('7'))
      assert.equal(error.message.includes('SECRET_STDERR_MARKER'), false)
      assert.equal(error.message.includes('SECRET_SCRIPT_TOKEN'), false)
      assert.equal(error.message.includes(secretScript), false)
      return true
    },
  )
  assert.equal(spy.shellCommands.length, 0)
  assert.deepEqual(isolatedCalls.map(call => call.command), [secretScript])
  assert.equal(Object.hasOwn(isolatedCalls[0].options ?? {}, 'env'), false)
  assert.equal(scene.candidateStore.list().length, 0)
  assert.equal(scene.finalPrAdapter.calls.create, 0)
})

test('digest command rerun refuses missing resolver, bad digest, resolver failure, malformed/mixed-case refs, and untrusted round.tests without executing identifier', async t => {
  const raw = 'printf "SAFE_OK"'
  const ref = digestRefOf(raw)
  const hex = testCommandDigest(raw)
  const malformedRefs = {
    'malformed-ref': 'sha256:NOT_VALID_SECRET_REF',
    'uppercase-prefix-ref': 'SHA256:' + hex,
    'mixed-prefix-ref': 'Sha256:' + hex,
    'mixed-case-hex-ref': 'sha256:' + hex.slice(0, 32).toUpperCase() + hex.slice(32),
    'uppercase-hex-ref': 'sha256:' + hex.toUpperCase(),
    'short-hex-ref': 'sha256:' + 'a'.repeat(63),
  }

  for (const mode of [
    'missing-resolver',
    'digest-mismatch',
    'empty-resolved',
    'resolver-throws',
    ...Object.keys(malformedRefs),
    'missing-round-match',
    'bad-native-head',
    'missing-native-cwd',
    'command-digest-mismatch',
    'ambiguous-native',
  ]) {
    await t.test(mode, async t => {
      const scene = await setupScene(t, { childNumbers: [22] })
      const storedCmd = malformedRefs[mode] ?? ref
      const p22 = await prepareMergedIssue(scene, { number: 22, file: 'b.txt', content: 'issue 22 header\nb line two\nb line three\n', testCommand: storedCmd })
      const merged = await mergePreparedIssue(scene, p22)
      await advanceRemoteDev(scene, [{ file: 'b.txt', content: 'b line one\nb line two\nb line three (target)\n' }])

      let reviewStore = scene.reviewStore
      const wrapReview = mutate => {
        reviewStore = {
          ...scene.reviewStore,
          getByExecution(executionId) {
            const record = scene.reviewStore.getByExecution(executionId)
            if (!record || record.id !== p22.review.id) return record
            const clone = structuredClone(record)
            mutate(clone)
            return clone
          },
        }
      }
      if (mode === 'missing-round-match') {
        wrapReview(next => { next.rounds.at(-1).tests = [] })
        scene.mergeStore.update(merged.merge.id, next => { next.checks.reused = [{ command: ref, reason: 'stale merge entry' }] })
      } else if (mode === 'bad-native-head') {
        wrapReview(next => { next.rounds.at(-1).tests[0].native.head = 'f'.repeat(40) })
      } else if (mode === 'missing-native-cwd') {
        wrapReview(next => { delete next.rounds.at(-1).tests[0].native.cwd })
      } else if (mode === 'command-digest-mismatch') {
        wrapReview(next => { next.rounds.at(-1).tests[0].commandDigest = '0'.repeat(64) })
      } else if (mode === 'ambiguous-native') {
        wrapReview(next => {
          const first = next.rounds.at(-1).tests[0]
          next.rounds.at(-1).tests.push({ ...first, native: { ...first.native, seq: first.native.seq + 1 } })
        })
      }

      let resolverCalls = 0
      const resolver = mode === 'missing-resolver' ? undefined : async () => {
        resolverCalls += 1
        if (mode === 'digest-mismatch') return 'echo WRONG_SECRET_CMD'
        if (mode === 'empty-resolved') return '   '
        if (mode === 'resolver-throws') throw new Error('THROWN_SECRET_DETAIL')
        return raw
      }
      const spy = spyShellExec(scene.exec)
      await assert.rejects(
        assembleFinalCandidate(assembleArgs(scene, {
          reviewStore,
          exec: spy.exec,
          ...(resolver ? { resolveTestCommand: resolver } : {}),
        })),
        error => {
          assert.equal(error instanceof FinalCandidateError, true)
          assert.equal(error.code, 'TEST_COMMAND_UNRESOLVED')
          assert.equal(error.message.includes('WRONG_SECRET_CMD'), false)
          assert.equal(error.message.includes('THROWN_SECRET_DETAIL'), false)
          assert.equal(error.message.includes('NOT_VALID_SECRET_REF'), false)
          if (malformedRefs[mode]) {
            assert.equal(error.message.includes(malformedRefs[mode]), false)
          }
          return true
        },
      )
      assert.equal(spy.shellCommands.length, 0)
      assert.equal(scene.rerunCalls.length, 0)
      if (malformedRefs[mode] || ['missing-round-match', 'bad-native-head', 'missing-native-cwd', 'command-digest-mismatch', 'ambiguous-native'].includes(mode)) {
        assert.equal(resolverCalls, 0)
      }
      assert.equal(scene.candidateStore.list().length, 0)
      assert.equal(scene.finalPrAdapter.calls.create, 0)
    })
  }
})

test('legacy raw command reruns through isolated runner without host env or resolveTestCommand, and redacts script/stderr on failure', async t => {
  await t.test('success-via-isolated-runner', async t => {
    const scene = await setupScene(t, { childNumbers: [22] })
    const raw = 'printf "LEGACY_22"'
    const p22 = await prepareMergedIssue(scene, { number: 22, file: 'b.txt', content: 'issue 22 header\nb line two\nb line three\n', testCommand: raw })
    await mergePreparedIssue(scene, p22)
    await advanceRemoteDev(scene, [{ file: 'b.txt', content: 'b line one\nb line two\nb line three (target)\n' }])
    const spy = spyShellExec(scene.exec)

    const result = await assembleFinalCandidate(assembleArgs(scene, {
      exec: spy.exec,
      resolveTestCommand: async () => { throw new Error('must not resolve legacy command') },
    }))
    assert.equal(result.created, true)
    assert.equal(spy.shellCommands.length, 0)
    assert.deepEqual(scene.rerunCalls.map(call => call.command), [raw])
    assert.equal(scene.rerunCalls[0].hasEnv, false)
    assert.equal(scene.rerunCalls[0].options.cwd, scene.rerunCalls[0].realCwd)
    assert.equal(result.record.verification.rerun[0].command, raw)
  })

  await t.test('failure-redacts-script-and-stderr', async t => {
    const scene = await setupScene(t, { childNumbers: [22] })
    const raw = 'echo SECRET_LEGACY_SCRIPT >&2; exit 9'
    const expectedRef = digestRefOf(raw)
    const p22 = await prepareMergedIssue(scene, { number: 22, file: 'b.txt', content: 'issue 22 header\nb line two\nb line three\n', testCommand: raw })
    await mergePreparedIssue(scene, p22)
    await advanceRemoteDev(scene, [{ file: 'b.txt', content: 'b line one\nb line two\nb line three (target)\n' }])
    const spy = spyShellExec(scene.exec)

    await assert.rejects(
      assembleFinalCandidate(assembleArgs(scene, {
        exec: spy.exec,
        runIsolatedTest: async () => {
          const error = new Error('SECRET_LEGACY_MESSAGE ' + raw)
          error.code = 9
          error.stderr = 'SECRET_LEGACY_STDERR'
          throw error
        },
      })),
      error => {
        assert.equal(error instanceof FinalCandidateError, true)
        assert.equal(error.code, 'CHECK_RERUN_FAILED')
        assert.ok(error.message.includes(expectedRef))
        assert.ok(error.message.includes('9'))
        assert.equal(error.message.includes('SECRET_LEGACY_SCRIPT'), false)
        assert.equal(error.message.includes('SECRET_LEGACY_MESSAGE'), false)
        assert.equal(error.message.includes('SECRET_LEGACY_STDERR'), false)
        assert.equal(error.message.includes(raw), false)
        return true
      },
    )
    assert.equal(spy.shellCommands.length, 0)
    assert.equal(scene.candidateStore.list().length, 0)
    assert.equal(scene.finalPrAdapter.calls.create, 0)
  })
})

test('isolated rerun refuses sandbox-unavailable, missing runner, and non-zero resolved status without degrading to host shell', async t => {
  for (const mode of ['sandbox-required', 'missing-runner', 'nonzero-return']) {
    await t.test(mode, async t => {
      const scene = await setupScene(t, { childNumbers: [22] })
      const raw = 'echo SECRET_FALLBACK_TOKEN >&2'
      const ref = digestRefOf(raw)
      const p22 = await prepareMergedIssue(scene, { number: 22, file: 'b.txt', content: 'issue 22 header\nb line two\nb line three\n', testCommand: raw })
      await mergePreparedIssue(scene, p22)
      await advanceRemoteDev(scene, [{ file: 'b.txt', content: 'b line one\nb line two\nb line three (target)\n' }])
      const spy = spyShellExec(scene.exec)
      const runIsolatedTest = mode === 'missing-runner'
        ? null
        : mode === 'sandbox-required'
          ? async () => {
            const error = new Error('SECRET_SANDBOX_DETAIL')
            error.code = 'TEST_RERUN_SANDBOX_REQUIRED'
            error.stderr = 'SECRET_SANDBOX_STDERR'
            throw error
          }
          : async () => ({ code: 3 })

      await assert.rejects(
        assembleFinalCandidate(assembleArgs(scene, {
          exec: spy.exec,
          runIsolatedTest,
        })),
        error => {
          assert.equal(error instanceof FinalCandidateError, true)
          assert.equal(error.code, mode === 'nonzero-return' ? 'CHECK_RERUN_FAILED' : 'TEST_RERUN_SANDBOX_REQUIRED')
          assert.ok(error.message.includes(ref))
          if (mode === 'nonzero-return') assert.ok(error.message.includes('3'))
          assert.equal(error.message.includes('SECRET_FALLBACK_TOKEN'), false)
          assert.equal(error.message.includes('SECRET_SANDBOX_DETAIL'), false)
          assert.equal(error.message.includes('SECRET_SANDBOX_STDERR'), false)
          return true
        },
      )
      assert.equal(spy.shellCommands.length, 0)
      assert.equal(scene.candidateStore.list().length, 0)
      assert.equal(scene.finalPrAdapter.calls.create, 0)
    })
  }
})

test('default real runIsolatedReviewTest runs digest and legacy impact reruns inside a physical isolated trial dir without leaking host env or cross-dir writes', async t => {
  const prevSecret = process.env.HIVE_TEST_HOST_SECRET
  process.env.HIVE_TEST_HOST_SECRET = 'MUST_NOT_REACH_SANDBOX'
  t.after(() => {
    if (prevSecret === undefined) delete process.env.HIVE_TEST_HOST_SECRET
    else process.env.HIVE_TEST_HOST_SECRET = prevSecret
  })

  await t.test('real-digest-pass', async t => {
    const scene = await setupScene(t, { childNumbers: [22] })
    const raw22 = 'test -f b.txt && test -z "${HIVE_TEST_HOST_SECRET:-}"'
    const ref22 = digestRefOf(raw22)
    const p22 = await prepareMergedIssue(scene, { number: 22, file: 'b.txt', content: 'issue 22 header\nb line two\nb line three\n', testCommand: ref22 })
    await mergePreparedIssue(scene, p22)
    await advanceRemoteDev(scene, [{ file: 'b.txt', content: 'b line one\nb line two\nb line three (target)\n' }])
    const spy = spyShellExec(scene.exec)

    const result = await assembleFinalCandidate(assembleArgs(scene, {
      exec: spy.exec,
      runIsolatedTest: undefined,
      resolveTestCommand: async () => raw22,
    }))
    assert.equal(result.created, true)
    assert.equal(spy.shellCommands.length, 0)
    assert.equal(result.record.verification.rerun.length, 1)
    assert.equal(result.record.verification.rerun[0].command, ref22)
    assert.equal(result.record.verification.rerun[0].exitCode, 0)
  })

  await t.test('real-legacy-pass', async t => {
    const scene = await setupScene(t, { childNumbers: [22] })
    const raw22 = 'test -f b.txt && test -z "${HIVE_TEST_HOST_SECRET:-}"'
    const p22 = await prepareMergedIssue(scene, { number: 22, file: 'b.txt', content: 'issue 22 header\nb line two\nb line three\n', testCommand: raw22 })
    await mergePreparedIssue(scene, p22)
    await advanceRemoteDev(scene, [{ file: 'b.txt', content: 'b line one\nb line two\nb line three (target)\n' }])
    const spy = spyShellExec(scene.exec)

    const result = await assembleFinalCandidate(assembleArgs(scene, {
      exec: spy.exec,
      runIsolatedTest: undefined,
      resolveTestCommand: async () => { throw new Error('must not resolve legacy command') },
    }))
    assert.equal(result.created, true)
    assert.equal(spy.shellCommands.length, 0)
    assert.equal(result.record.verification.rerun.length, 1)
    assert.equal(result.record.verification.rerun[0].command, raw22)
    assert.equal(result.record.verification.rerun[0].exitCode, 0)
  })

  await t.test('real-failing-and-cross-dir-write-blocked', async t => {
    const scene = await setupScene(t, { childNumbers: [22] })
    const outsideTarget = path.join(fs.realpathSync(scene.fixture.root), 'escaped.txt')
    const raw = 'echo REAL_SECRET_STDERR >&2; printf ESCAPED > "' + outsideTarget + '"'
    const ref = digestRefOf(raw)
    const p22 = await prepareMergedIssue(scene, { number: 22, file: 'b.txt', content: 'issue 22 header\nb line two\nb line three\n', testCommand: raw })
    await mergePreparedIssue(scene, p22)
    await advanceRemoteDev(scene, [{ file: 'b.txt', content: 'b line one\nb line two\nb line three (target)\n' }])
    const spy = spyShellExec(scene.exec)

    await assert.rejects(
      assembleFinalCandidate(assembleArgs(scene, {
        exec: spy.exec,
        runIsolatedTest: undefined,
      })),
      error => {
        assert.equal(error instanceof FinalCandidateError, true)
        assert.equal(error.code, 'CHECK_RERUN_FAILED')
        assert.ok(error.message.includes(ref))
        assert.equal(error.message.includes('REAL_SECRET_STDERR'), false)
        assert.equal(error.message.includes(outsideTarget), false)
        assert.equal(error.message.includes(raw), false)
        return true
      },
    )
    assert.equal(fs.existsSync(outsideTarget), false)
    assert.equal(spy.shellCommands.length, 0)
    assert.equal(scene.candidateStore.list().length, 0)
    assert.equal(scene.finalPrAdapter.calls.create, 0)
  })

  await t.test('signal-forwarded-and-aborted-timeout-signaled-preserved', async t => {
    for (const code of ['TEST_RERUN_ABORTED', 'TEST_RERUN_TIMEOUT', 'TEST_RERUN_SIGNALED']) {
      await t.test(code, async t => {
        const scene = await setupScene(t, { childNumbers: [22] })
        const raw = 'echo SECRET_SIGNAL_SCRIPT >&2; sleep 10'
        const ref = digestRefOf(raw)
        const p22 = await prepareMergedIssue(scene, { number: 22, file: 'b.txt', content: 'issue 22 header\nb line two\nb line three\n', testCommand: raw })
        await mergePreparedIssue(scene, p22)
        await advanceRemoteDev(scene, [{ file: 'b.txt', content: 'b line one\nb line two\nb line three (target)\n' }])
        const controller = new AbortController()
        const seen = []
        const spy = spyShellExec(scene.exec)

        await assert.rejects(
          assembleFinalCandidate(assembleArgs(scene, {
            exec: spy.exec,
            signal: controller.signal,
            runIsolatedTest: async (command, options) => {
              seen.push({ command, signal: options?.signal, hasEnv: Object.hasOwn(options ?? {}, 'env') })
              const error = new Error('SECRET_SIGNAL_ERROR ' + raw)
              error.code = code
              error.stderr = 'SECRET_SIGNAL_STDERR'
              throw error
            },
          })),
          error => {
            assert.equal(error instanceof FinalCandidateError, true)
            assert.equal(error.code, code)
            assert.ok(error.message.includes(ref))
            assert.equal(error.message.includes('SECRET_SIGNAL_SCRIPT'), false)
            assert.equal(error.message.includes('SECRET_SIGNAL_ERROR'), false)
            assert.equal(error.message.includes('SECRET_SIGNAL_STDERR'), false)
            return true
          },
        )
        assert.equal(seen.length, 1)
        assert.equal(seen[0].command, raw)
        assert.equal(seen[0].signal, controller.signal)
        assert.equal(seen[0].hasEnv, false)
        assert.equal(spy.shellCommands.length, 0)
        assert.equal(scene.candidateStore.list().length, 0)
        assert.equal(scene.finalPrAdapter.calls.create, 0)
      })
    }
  })

  await t.test('real-pre-aborted', async t => {
    const scene = await setupScene(t, { childNumbers: [22] })
    const raw = 'echo SECRET_PREABORT >&2; printf SHOULD_NOT_RUN'
    const ref = digestRefOf(raw)
    const p22 = await prepareMergedIssue(scene, { number: 22, file: 'b.txt', content: 'issue 22 header\nb line two\nb line three\n', testCommand: raw })
    await mergePreparedIssue(scene, p22)
    await advanceRemoteDev(scene, [{ file: 'b.txt', content: 'b line one\nb line two\nb line three (target)\n' }])
    const controller = new AbortController()
    controller.abort()
    const spy = spyShellExec(scene.exec)

    await assert.rejects(
      assembleFinalCandidate(assembleArgs(scene, {
        exec: spy.exec,
        runIsolatedTest: undefined,
        signal: controller.signal,
      })),
      error => {
        assert.equal(error instanceof FinalCandidateError, true)
        assert.equal(error.code, 'TEST_RERUN_ABORTED')
        assert.ok(error.message.includes(ref))
        assert.equal(error.message.includes('SECRET_PREABORT'), false)
        assert.equal(error.message.includes('SHOULD_NOT_RUN'), false)
        return true
      },
    )
    assert.equal(spy.shellCommands.length, 0)
    assert.equal(scene.candidateStore.list().length, 0)
    assert.equal(scene.finalPrAdapter.calls.create, 0)
  })

  await t.test('real-mid-flight-abort', async t => {
    const scene = await setupScene(t, { childNumbers: [22] })
    const raw = 'echo SECRET_MIDABORT >&2; /bin/sleep 10'
    const ref = digestRefOf(raw)
    const p22 = await prepareMergedIssue(scene, { number: 22, file: 'b.txt', content: 'issue 22 header\nb line two\nb line three\n', testCommand: raw })
    await mergePreparedIssue(scene, p22)
    await advanceRemoteDev(scene, [{ file: 'b.txt', content: 'b line one\nb line two\nb line three (target)\n' }])
    const controller = new AbortController()
    const spy = spyShellExec(scene.exec)
    let sawActiveSignal = false
    let timer = null
    const startedAt = Date.now()

    try {
      await assert.rejects(
        assembleFinalCandidate(assembleArgs(scene, {
          exec: spy.exec,
          signal: controller.signal,
          runIsolatedTest: (command, options) => {
            sawActiveSignal = options?.signal === controller.signal && controller.signal.aborted === false
            timer = setTimeout(() => controller.abort(), 80)
            return runIsolatedReviewTest(command, options)
          },
        })),
        error => {
          assert.equal(error instanceof FinalCandidateError, true)
          assert.equal(error.code, 'TEST_RERUN_ABORTED')
          assert.ok(error.message.includes(ref))
          assert.equal(error.message.includes('SECRET_MIDABORT'), false)
          assert.equal(error.message.includes('/bin/sleep'), false)
          return true
        },
      )
    } finally {
      if (timer) clearTimeout(timer)
    }
    const elapsedMs = Date.now() - startedAt
    assert.equal(sawActiveSignal, true)
    assert.ok(elapsedMs < 8000, 'mid-flight abort should stop sleep promptly, took ' + elapsedMs + 'ms')
    assert.equal(spy.shellCommands.length, 0)
    assert.equal(scene.candidateStore.list().length, 0)
    assert.equal(scene.finalPrAdapter.calls.create, 0)
  })
})

test('impact reruns execute in fresh disposable physical copies per command without exposing .git, sharing hardlinks, following symlinks, or writing back to sceneDir', async t => {
  await t.test('per-command-copy-permissions-no-git-and-no-writeback', async t => {
    const scene = await setupScene(t, { childNumbers: [21, 22] })
    const p21 = await prepareMergedIssue(scene, { number: 21, file: 'a.txt', content: 'base a\nissue 21 line\n', testCommand: 'printf "check-21"' })
    const p22 = await prepareMergedIssue(scene, { number: 22, file: 'b.txt', content: 'issue 22 header\nb line two\nb line three\n', testCommand: 'printf "check-22"' })
    await mergePreparedIssue(scene, p21)
    await mergePreparedIssue(scene, p22)
    await advanceRemoteDev(scene, [
      { file: 'a.txt', content: 'base a\nissue 21 line (target)\n' },
      { file: 'b.txt', content: 'b line one\nb line two\nb line three (target)\n' },
    ])

    let trackedSceneDir = null
    let trackedRealSceneDir = null
    let sceneSnapshot = null
    const baseExec = scene.exec
    const execWithSceneProbe = async (file, args, options) => {
      const result = await baseExec(file, args, options)
      if (file === 'git' && args[0] === '-C' && args[2] === 'rev-parse' && args[3] === 'HEAD^1' && args[4] === 'HEAD^2') {
        trackedSceneDir = args[1]
        trackedRealSceneDir = fs.realpathSync(trackedSceneDir)
        fs.mkdirSync(path.join(trackedSceneDir, 'scripts'), { recursive: true })
        fs.writeFileSync(path.join(trackedSceneDir, 'scripts', 'check.sh'), '#!/bin/sh\nexit 0\n')
        fs.chmodSync(path.join(trackedSceneDir, 'scripts', 'check.sh'), 0o755)
        fs.mkdirSync(path.join(trackedSceneDir, 'nested'), { recursive: true })
        fs.writeFileSync(path.join(trackedSceneDir, 'nested', 'readonly.txt'), 'RO_CONTENT\n')
        fs.chmodSync(path.join(trackedSceneDir, 'nested', 'readonly.txt'), 0o444)
        fs.mkdirSync(path.join(trackedSceneDir, 'nested', '.git'), { recursive: true })
        fs.writeFileSync(path.join(trackedSceneDir, 'nested', '.git', 'marker'), 'NESTED_GIT_METADATA\n')
        fs.mkdirSync(path.join(trackedSceneDir, 'ro-dir'), { mode: 0o755 })
        fs.writeFileSync(path.join(trackedSceneDir, 'ro-dir', 'keep.txt'), 'RO_DIR_CONTENT\n')
        fs.chmodSync(path.join(trackedSceneDir, 'ro-dir', 'keep.txt'), 0o444)
        fs.chmodSync(path.join(trackedSceneDir, 'ro-dir'), 0o555)
        sceneSnapshot = {
          bContent: fs.readFileSync(path.join(trackedSceneDir, 'b.txt'), 'utf8'),
          bIno: fs.lstatSync(path.join(trackedSceneDir, 'b.txt')).ino,
          bDev: fs.lstatSync(path.join(trackedSceneDir, 'b.txt')).dev,
        }
      }
      return result
    }

    const baseCreate = scene.finalPrAdapter.create
    let adapterSceneState = null
    const adapter = {
      ...scene.finalPrAdapter,
      async create(request) {
        const dir = request.worktreePath
        adapterSceneState = {
          dir,
          realDir: fs.realpathSync(dir),
          hasMarker: fs.existsSync(path.join(dir, 'marker-from-cmd-1.txt')),
          hasExtra: fs.existsSync(path.join(dir, 'nested', 'extra.txt')),
          hasGit: fs.existsSync(path.join(dir, '.git')),
          bContent: fs.readFileSync(path.join(dir, 'b.txt'), 'utf8'),
        }
        return baseCreate(request)
      },
    }

    const seen = []
    const result = await assembleFinalCandidate(assembleArgs(scene, {
      exec: execWithSceneProbe,
      prAdapter: adapter,
      conflictResolutions: { 'a.txt': 'theirs' },
      runIsolatedTest: async (command, options) => {
        const cwd = options.cwd
        const realCwd = fs.realpathSync(cwd)
        const bStat = fs.lstatSync(path.join(cwd, 'b.txt'))
        const entry = {
          command,
          cwd,
          realCwd,
          hasGit: fs.existsSync(path.join(cwd, '.git')),
          hasNestedGit: fs.existsSync(path.join(cwd, 'nested', '.git')),
          bContentBefore: fs.readFileSync(path.join(cwd, 'b.txt'), 'utf8'),
          bSharesInode: bStat.dev === sceneSnapshot.bDev && bStat.ino === sceneSnapshot.bIno,
          bNlink: bStat.nlink,
          scriptMode: fs.lstatSync(path.join(cwd, 'scripts', 'check.sh')).mode & 0o777,
          readonlyMode: fs.lstatSync(path.join(cwd, 'nested', 'readonly.txt')).mode & 0o777,
          readonlyContent: fs.readFileSync(path.join(cwd, 'nested', 'readonly.txt'), 'utf8'),
          roDirMode: fs.lstatSync(path.join(cwd, 'ro-dir')).mode & 0o777,
          roDirFileMode: fs.lstatSync(path.join(cwd, 'ro-dir', 'keep.txt')).mode & 0o777,
          hasCmd1MarkerBefore: fs.existsSync(path.join(cwd, 'marker-from-cmd-1.txt')),
          prevCopyExists: seen.length > 0 ? fs.existsSync(seen[seen.length - 1].cwd) : false,
        }
        if (seen.length === 0) {
          // Mutate copy 1 in harmless synthetic ways; copy 2 and sceneDir must never see them.
          fs.writeFileSync(path.join(cwd, 'marker-from-cmd-1.txt'), 'HARMLESS_MARKER_1\n')
          fs.writeFileSync(path.join(cwd, 'nested', 'extra.txt'), 'EXTRA_1\n')
          fs.appendFileSync(path.join(cwd, 'b.txt'), 'MUTATED_BY_CMD_1\n')
        }
        seen.push(entry)
        return { code: 0 }
      },
    }))

    assert.equal(result.created, true)
    assert.ok(trackedSceneDir)
    assert.equal(seen.length, 2)
    assert.notEqual(seen[0].cwd, seen[1].cwd)
    assert.equal(seen[0].cwd, seen[0].realCwd)
    assert.equal(seen[1].cwd, seen[1].realCwd)
    assert.notEqual(seen[0].cwd, trackedRealSceneDir)
    assert.notEqual(seen[1].cwd, trackedRealSceneDir)
    assert.notEqual(seen[0].cwd, adapterSceneState.realDir)
    assert.notEqual(seen[1].cwd, adapterSceneState.realDir)
    for (const entry of seen) {
      assert.equal(entry.hasGit, false)
      assert.equal(entry.hasNestedGit, false)
      assert.equal(entry.bSharesInode, false)
      assert.equal(entry.bNlink, 1)
      assert.equal(entry.bContentBefore, sceneSnapshot.bContent)
      assert.equal(entry.scriptMode, 0o755)
      assert.equal(entry.readonlyMode, 0o444)
      assert.equal(entry.readonlyContent, 'RO_CONTENT\n')
      assert.equal(entry.roDirMode, 0o555)
      assert.equal(entry.roDirFileMode, 0o444)
      assert.equal(entry.prevCopyExists, false)
      assert.equal(fs.existsSync(entry.cwd), false)
    }
    assert.equal(seen[1].hasCmd1MarkerBefore, false)
    assert.equal(adapterSceneState.hasMarker, false)
    assert.equal(adapterSceneState.hasExtra, false)
    assert.equal(adapterSceneState.hasGit, true)
    assert.equal(adapterSceneState.bContent, sceneSnapshot.bContent)
  })

  await t.test('hardlink-is-copied-without-sharing-inode-and-symlink-is-refused-without-following', async t => {
    // Part 1: hardlink inside sceneDir is copied as an independent file (no shared inode).
    const hlScene = await setupScene(t, { childNumbers: [22] })
    const hlP22 = await prepareMergedIssue(hlScene, { number: 22, file: 'b.txt', content: 'issue 22 header\nb line two\nb line three\n', testCommand: 'printf "hl"' })
    await mergePreparedIssue(hlScene, hlP22)
    await advanceRemoteDev(hlScene, [{ file: 'b.txt', content: 'b line one\nb line two\nb line three (target)\n' }])
    const outsideSource = path.join(fs.realpathSync(hlScene.fixture.root), 'harmless-hl-source.txt')
    fs.writeFileSync(outsideSource, 'HARMLESS_HL_ORIGIN\n')
    const baseHlExec = hlScene.exec
    let hlCopyCheck = null
    await assembleFinalCandidate(assembleArgs(hlScene, {
      exec: async (file, args, options) => {
        const result = await baseHlExec(file, args, options)
        if (file === 'git' && args[0] === '-C' && args[2] === 'rev-parse' && args[3] === 'HEAD^1' && args[4] === 'HEAD^2') {
          fs.linkSync(outsideSource, path.join(args[1], 'hardlinked.txt'))
        }
        return result
      },
      runIsolatedTest: async (_command, options) => {
        const target = path.join(options.cwd, 'hardlinked.txt')
        const originStat = fs.lstatSync(outsideSource)
        const copyStat = fs.lstatSync(target)
        fs.writeFileSync(target, 'HARMLESS_HL_COPY_MODIFIED\n')
        hlCopyCheck = {
          sharesInode: copyStat.dev === originStat.dev && copyStat.ino === originStat.ino,
          copyNlink: copyStat.nlink,
          originContentAfter: fs.readFileSync(outsideSource, 'utf8'),
        }
        return { code: 0 }
      },
    }))
    assert.deepEqual(hlCopyCheck, {
      sharesInode: false,
      copyNlink: 1,
      originContentAfter: 'HARMLESS_HL_ORIGIN\n',
    })

    // Part 2: symlink inside sceneDir pointing outside is refused without following or leaking target.
    const slScene = await setupScene(t, { childNumbers: [22] })
    const slP22 = await prepareMergedIssue(slScene, { number: 22, file: 'b.txt', content: 'issue 22 header\nb line two\nb line three\n', testCommand: 'printf "sl"' })
    await mergePreparedIssue(slScene, slP22)
    await advanceRemoteDev(slScene, [{ file: 'b.txt', content: 'b line one\nb line two\nb line three (target)\n' }])
    const outsideSecret = path.join(fs.realpathSync(slScene.fixture.root), 'harmless-outside-target.txt')
    fs.writeFileSync(outsideSecret, 'HARMLESS_SYMLINK_TARGET_MARKER\n')
    const baseSlExec = slScene.exec
    let runnerCalled = false
    await assert.rejects(
      assembleFinalCandidate(assembleArgs(slScene, {
        exec: async (file, args, options) => {
          const result = await baseSlExec(file, args, options)
          if (file === 'git' && args[0] === '-C' && args[2] === 'rev-parse' && args[3] === 'HEAD^1' && args[4] === 'HEAD^2') {
            fs.symlinkSync(outsideSecret, path.join(args[1], 'harmless-link.txt'))
          }
          return result
        },
        runIsolatedTest: async () => {
          runnerCalled = true
          return { code: 0 }
        },
      })),
      error => {
        assert.equal(error instanceof FinalCandidateError, true)
        assert.equal(error.code, 'TEST_RERUN_SANDBOX_REQUIRED')
        assert.equal(error.message.includes('HARMLESS_SYMLINK_TARGET_MARKER'), false)
        assert.equal(error.message.includes('harmless-outside-target.txt'), false)
        return true
      },
    )
    assert.equal(runnerCalled, false)
    assert.equal(slScene.candidateStore.list().length, 0)
    assert.equal(slScene.finalPrAdapter.calls.create, 0)
  })

  await t.test('cleanup-on-failure-and-abort', async t => {
    for (const mode of ['exit-error', 'abort-error', 'pre-aborted']) {
      await t.test(mode, async t => {
        const scene = await setupScene(t, { childNumbers: [22] })
        const p22 = await prepareMergedIssue(scene, { number: 22, file: 'b.txt', content: 'issue 22 header\nb line two\nb line three\n', testCommand: 'printf "clean"' })
        await mergePreparedIssue(scene, p22)
        await advanceRemoteDev(scene, [{ file: 'b.txt', content: 'b line one\nb line two\nb line three (target)\n' }])
        const controller = new AbortController()
        if (mode === 'pre-aborted') controller.abort()
        let capturedCwd = null
        await assert.rejects(
          assembleFinalCandidate(assembleArgs(scene, {
            signal: controller.signal,
            runIsolatedTest: async (_command, options) => {
              capturedCwd = options.cwd
              fs.writeFileSync(path.join(capturedCwd, 'temp-marker.txt'), 'CLEAN_ME\n')
              const error = new Error('synthetic failure')
              error.code = mode === 'abort-error' ? 'TEST_RERUN_ABORTED' : 5
              throw error
            },
          })),
          error => {
            assert.equal(error instanceof FinalCandidateError, true)
            assert.equal(error.code, mode === 'exit-error' ? 'CHECK_RERUN_FAILED' : 'TEST_RERUN_ABORTED')
            return true
          },
        )
        if (mode === 'pre-aborted') {
          assert.equal(capturedCwd, null)
        } else {
          assert.ok(capturedCwd)
          assert.equal(fs.existsSync(capturedCwd), false)
        }
      })
    }
  })

  await t.test('conflict-resolution-content-reaches-copy-without-writeback', async t => {
    const scene = await setupScene(t, { childNumbers: [21] })
    const p21 = await prepareMergedIssue(scene, { number: 21, file: 'a.txt', content: 'base a\nissue 21 line\n', testCommand: 'printf "resolved"' })
    await mergePreparedIssue(scene, p21)
    await advanceRemoteDev(scene, [{ file: 'a.txt', content: 'target rewrite of line one\n' }], 'target rewrites a')
    let observedContent = null
    let copyCwd = null
    const result = await assembleFinalCandidate(assembleArgs(scene, {
      conflictResolutions: { 'a.txt': { content: 'RESOLVED_SYNTHETIC_CONTENT\n' } },
      runIsolatedTest: async (_command, options) => {
        copyCwd = options.cwd
        observedContent = fs.readFileSync(path.join(copyCwd, 'a.txt'), 'utf8')
        fs.writeFileSync(path.join(copyCwd, 'a.txt'), 'MUTATED_AFTER_RESOLUTION\n')
        return { code: 0 }
      },
    }))
    assert.equal(observedContent, 'RESOLVED_SYNTHETIC_CONTENT\n')
    assert.equal(fs.existsSync(copyCwd), false)
    const verifyDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dsh-hive-verify-resolved-'))
    try {
      await execFileAsync('git', ['clone', '--quiet', scene.fixture.remote, verifyDir])
      const deliveredContent = (await execFileAsync('git', ['-C', verifyDir, 'show', result.record.headCommit + ':a.txt'])).stdout
      assert.equal(deliveredContent, 'RESOLVED_SYNTHETIC_CONTENT\n')
    } finally {
      fs.rmSync(verifyDir, { recursive: true, force: true })
    }
  })

  await t.test('real-sandbox-consecutive-reruns-see-clean-copies-and-no-git', async t => {
    const scene = await setupScene(t, { childNumbers: [21, 22] })
    const cmd21 = 'test ! -e .git && printf MARKER_21 > cmd21-marker.txt && printf MUTATED_21 > b.txt'
    const cmd22 = 'test ! -e .git && test ! -e cmd21-marker.txt && grep -q "issue 22 header" b.txt && ! grep -q MUTATED_21 b.txt'
    const p21 = await prepareMergedIssue(scene, { number: 21, file: 'a.txt', content: 'base a\nissue 21 line\n', testCommand: cmd21 })
    const p22 = await prepareMergedIssue(scene, { number: 22, file: 'b.txt', content: 'issue 22 header\nb line two\nb line three\n', testCommand: cmd22 })
    await mergePreparedIssue(scene, p21)
    await mergePreparedIssue(scene, p22)
    await advanceRemoteDev(scene, [
      { file: 'a.txt', content: 'base a\nissue 21 line (target)\n' },
      { file: 'b.txt', content: 'b line one\nb line two\nb line three (target)\n' },
    ])

    const baseCreate = scene.finalPrAdapter.create
    let sceneCheck = null
    const adapter = {
      ...scene.finalPrAdapter,
      async create(request) {
        const dir = request.worktreePath
        sceneCheck = {
          hasMarker21: fs.existsSync(path.join(dir, 'cmd21-marker.txt')),
          hasGit: fs.existsSync(path.join(dir, '.git')),
          bContent: fs.readFileSync(path.join(dir, 'b.txt'), 'utf8'),
        }
        return baseCreate(request)
      },
    }
    const cwds = []
    const result = await assembleFinalCandidate(assembleArgs(scene, {
      prAdapter: adapter,
      conflictResolutions: { 'a.txt': 'theirs' },
      runIsolatedTest: (command, options) => {
        cwds.push(options.cwd)
        return runIsolatedReviewTest(command, options)
      },
    }))
    assert.equal(result.created, true)
    assert.equal(cwds.length, 2)
    assert.notEqual(cwds[0], cwds[1])
    assert.equal(fs.existsSync(cwds[0]), false)
    assert.equal(fs.existsSync(cwds[1]), false)
    assert.equal(sceneCheck.hasMarker21, false)
    assert.equal(sceneCheck.hasGit, true)
    assert.equal(sceneCheck.bContent.includes('MUTATED_21'), false)
    assert.equal(sceneCheck.bContent.includes('issue 22 header'), true)
  })
})
