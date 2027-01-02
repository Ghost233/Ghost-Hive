import { resumeManagement } from './resume-management.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { openIntegrationMergeStore } from '../plugin/dsh-ghost-hive/lib/integration-merge-store.js'
import { mergeExecutionPr, IntegrationMergeError, protectedMergeTargetGate, integrationMergeGate } from '../plugin/dsh-ghost-hive/lib/integration-merge.js'
import { organizeOwnerIntegration } from '../plugin/dsh-ghost-hive/lib/integration/owner-organizer.js'
import { createGhIntegrationMergeAdapter } from '../plugin/dsh-ghost-hive/lib/integration-merge-adapter.js'
import { reviewEvidenceGate, testCommandDigest } from '../plugin/dsh-ghost-hive/lib/review.js'
import { openIterationStore } from '../plugin/dsh-ghost-hive/lib/iteration-store.js'
import { openWorktreeStore } from '../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore, REVIEW_AXES } from '../plugin/dsh-ghost-hive/lib/review-store.js'
import { openExecutionPrStore } from '../plugin/dsh-ghost-hive/lib/execution-pr-store.js'
import { openDownstreamReworkStore } from '../plugin/dsh-ghost-hive/lib/downstream-rework-store.js'
import { ensureIterationBranch, prepareIssueWorktree } from '../plugin/dsh-ghost-hive/lib/worktree.js'
import { apply } from '../plugin/dsh-ghost-hive/index.js'
import { getHostEntry } from '../plugin/dsh-ghost-hive/lib/host-registry.js'
import { parseIssueReference } from '../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openHiveStore } from '../plugin/dsh-ghost-hive/lib/store.js'
import { openOwnerArrangementStore } from '../plugin/dsh-ghost-hive/lib/owner/arrangement-store.js'
import { createOwnerArrangement } from '../plugin/dsh-ghost-hive/lib/owner/arrangement.js'

const execFileAsync = promisify(execFile)

test('an explicitly unprotected branch does not need plan-gated rule endpoints', async () => {
  const branch = 'iteration/test'
  const branchEndpoint = 'repos/acme-org/service/branches/iteration%2Ftest'
  const calls = []
  const adapter = createGhIntegrationMergeAdapter({
    exec: async (file, args) => {
      if (file === 'git') return { stdout: 'credential.helper\n!env GH_CONFIG_DIR=/tmp/hive-test-gh gh auth git-credential\0' }
      calls.push(args.at(-1))
      if (args.at(-1) === branchEndpoint) return { stdout: JSON.stringify({ name: branch, protected: false }) }
      throw new Error('Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)')
    },
  })
  const request = { worktreePath: '/tmp', host: 'github.com', owner: 'acme-org', repo: 'service', branch }
  assert.deepEqual(await adapter.readProtection(request), {})
  assert.deepEqual(calls, [branchEndpoint])
})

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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-merge-'))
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
  fs.writeFileSync(path.join(seed, 'dev.txt'), 'dev base\n')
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

function makeSpace(checkout, id = 'space-1') {
  return {
    id,
    name: 'Alpha 单仓空间',
    multiRepoMode: false,
    repo: {
      workspaceId: `ws-${id}`,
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

function makeIntake({ number = 21, title = '执行并合并' } = {}) {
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

function completedAxes() {
  return Object.fromEntries(REVIEW_AXES.map(key => [key, { checked: true, evidence: `${key}: 对照原工单与候选提交逐项核对。` }]))
}

/** Register one fully verified execution PR record directly (delivery itself is #40's covered path). */
function seedCreatedPrRecord({ prStore, space, intake, execution, review, iteration, worktreePath, branch, candidateCommit, number }) {
  const { record } = prStore.register({
    spaceId: space.id,
    issueKey: `${intake.repoKey}#${intake.number}`,
    repoKey: intake.repoKey,
    host: intake.host,
    owner: intake.owner,
    repo: intake.repo,
    number: intake.number,
    executionId: execution.id,
    reviewId: review.id,
    iterationId: iteration.id,
    worktreePath,
    branch,
    baseBranch: iteration.branch,
    candidateCommit,
    title: `${intake.title} (${intake.repo}#${intake.number})`,
    body: 'fixture body',
  })
  return prStore.update(record.id, next => {
    next.status = 'created'
    next.pr = { number, url: `https://github.com/acme-org/service/pull/${number}` }
    next.verification = {
      number,
      url: `https://github.com/acme-org/service/pull/${number}`,
      baseRepo: 'acme-org/service',
      baseRefName: iteration.branch,
      headRepo: 'acme-org/service',
      headRefName: branch,
      headSha: candidateCommit,
      readAt: new Date().toISOString(),
    }
  })
}

let mergeCounter = 0
const nextMergeSha = () => (++mergeCounter).toString(16).padStart(40, '0')

/**
 * Stateful fake merge adapter simulating one remote. Adapters of the same
 * repository share one `remote` ({ tip, prs }); the tip moves only when a
 * merge lands, and each PR number remembers its own merge commit.
 */
function makeMergeAdapter({ iteration, branch, candidateCommit, events, label = 'A', login = 'alice', overrides = {}, remote = null }) {
  const prNumber = overrides.prNumber ?? 77
  const prUrl = `https://github.com/acme-org/service/pull/${prNumber}`
  const shared = remote ?? { tip: iteration.integrationCommit, prs: new Map() }
  const calls = { authenticate: 0, readPr: 0, readProtection: 0, readCheckConclusions: 0, inspectIntegrationTip: 0, trialMerge: 0, readMergeParents: 0, merge: 0 }
  const defaultProtection = {
    required_status_checks: { contexts: [], strict: false },
    required_pull_request_reviews: null,
    required_signatures: null,
    required_linear_history: false,
    required_conversation_resolution: false,
    enforce_admins: false,
    restrictions: null,
  }
  const mark = name => { if (events) events.push(`${label}:${name}`) }
  const ownSnapshot = () => ({
    number: prNumber,
    url: prUrl,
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
  const adapter = {
    async authenticate() { calls.authenticate += 1; mark('auth'); if (overrides.authError) throw overrides.authError; return { login } },
    async readPr() {
      calls.readPr += 1; mark('readPr')
      const own = ownSnapshot()
      const landed = shared.prs.get(prNumber)
      if (overrides.readPr) return overrides.readPr(own)
      return landed ? { ...own, state: 'closed', merged: true, mergeCommitSha: landed } : own
    },
    async readProtection() {
      calls.readProtection += 1; mark('readProtection')
      if (overrides.protectionError) throw overrides.protectionError
      if (overrides.protection) return overrides.protection
      if (overrides.protectionAfterFirst && calls.readProtection > 1) return overrides.protectionAfterFirst
      return defaultProtection
    },
    async readCheckConclusions() { calls.readCheckConclusions += 1; mark('readChecks'); return overrides.conclusions ?? [] },
    async readMergeParents() {
      calls.readMergeParents += 1; mark('readMergeParents')
      if (overrides.readMergeParents) return overrides.readMergeParents()
      // The base is the tip as it was when the merge landed (this adapter's own merge() records it).
      return { parents: [shared.lastMergeBase ?? iteration.integrationCommit, candidateCommit] }
    },
    async inspectIntegrationTip() { calls.inspectIntegrationTip += 1; mark('inspectTip'); return { exists: true, sha: shared.tip } },
    async trialMerge() { calls.trialMerge += 1; mark('trialMerge'); if (overrides.trialConflict) return { ok: false, conflict: true, tip: null, stdout: '', stderr: 'CONFLICT (content)' }; return { ok: true, conflict: false, tip: shared.tip, stdout: '', stderr: '' } },
    async merge() {
      calls.merge += 1; mark('merge')
      if (overrides.beforeMerge) await overrides.beforeMerge()
      if (overrides.mergeError) throw overrides.mergeError
      const sha = nextMergeSha()
      shared.lastMergeBase = shared.tip
      shared.prs.set(prNumber, sha)
      shared.tip = sha
      return { merged: true, sha }
    },
  }
  return { adapter, calls, shared, ownSnapshot }
}

async function setupReviewedExecution(t, { number = 21, file = 'feature.js', content = 'export const feature = true\n', passReview = true } = {}) {
  const fixture = await initFixture()
  cleanup(t, fixture)
  const stateDir = path.join(fixture.root, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const env = { PATH: process.env.PATH, HOME: fixture.root, GIT_CONFIG_NOSYSTEM: '1' }
  const exec = localFetchExec(fixture.remote, env)
  const space = makeSpace(fixture.checkout)
  const intake = makeIntake({ number })
  const slot = { slotId: `slot-${number}`, status: 'granted', spaceId: space.id, issueKey: `${intake.repoKey}#${intake.number}` }
  const iterationStore = openIterationStore(path.join(stateDir, 'iterations.json'))
  const worktreeStore = openWorktreeStore(path.join(stateDir, 'worktrees.json'))
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const reviewStore = openReviewStore(path.join(stateDir, 'reviews.json'))
  const prStore = openExecutionPrStore(path.join(stateDir, 'execution-prs.json'))
  const mergeStore = openIntegrationMergeStore(path.join(stateDir, 'merges.json'))
  const ensured = await ensureIterationBranch({ space, intake, store: iterationStore, exec, env })
  const iteration = ensured.record
  const prepared = await prepareIssueWorktree({ space, intake, slot, store: worktreeStore, iterationStore, exec, env })
  const worktreePath = prepared.record.path
  fs.writeFileSync(path.join(worktreePath, file), content)
  await git(worktreePath, ['add', '.'])
  await git(worktreePath, ['commit', '-m', `feat: change for ${number}`])
  const candidateCommit = (await git(worktreePath, ['rev-parse', 'HEAD'])).stdout.trim()
  const acquired = executionStore.acquireSeat({ space, intake, slot })
  executionStore.update(acquired.record.id, next => {
    next.worktreePath = worktreePath
    next.branch = prepared.record.branch
    next.baseCommit = prepared.record.baseCommit
    next.status = 'settled'
  })
  const review = reviewStore.start({
    space, intake,
    executionId: acquired.record.id,
    executorSessionId: `session-executor-${number}`,
    worktreePath,
    branch: prepared.record.branch,
    baseCommit: prepared.record.baseCommit,
    requirements: { source: intake.url, title: intake.title, body: '工单正文：实现、审查、递交 PR 并合入集成分支。' },
    reviewer: { sessionId: `session-reviewer-${number}`, agentId: 'reviewer', model: null },
    candidateCommit,
  })
  if (passReview) {
    reviewStore.submitRound(review.id, {
      reviewerSessionId: `session-reviewer-${number}`,
      axes: completedAxes(),
      findings: [],
      skills: [],
      changedFiles: [file],
      tests: [{ command: 'node --version', exitCode: 0, summary: 'fixture evidence', native: { sessionId: `session-executor-${number}`, seq: 1, head: candidateCommit, cwd: worktreePath } }],
    })
  }
  const execution = executionStore.getByIssue(intake.repoKey, intake.number)
  const prRecord = seedCreatedPrRecord({ prStore, space, intake, execution, review: reviewStore.getByExecution(execution.id), iteration, worktreePath, branch: prepared.record.branch, candidateCommit, number: 700 + number })
  return {
    fixture, stateDir, space, intake, slot, iterationStore, worktreeStore, executionStore, reviewStore, prStore,
    mergeStore, iteration, prepared, worktreePath, candidateCommit, execution, prRecord, git, exec, env,
  }
}

/** Prepare a second issue of the same repository/iteration (must happen before any merge moved the pinned tip). */
async function prepareSecondIssue(scene, { number, file, content, title, testCommand = 'node --version' }) {
  const intake = makeIntake({ number, title })
  const slot = { slotId: `slot-${number}`, status: 'granted', spaceId: scene.space.id, issueKey: `${intake.repoKey}#${intake.number}` }
  const prepared = await prepareIssueWorktree({ space: scene.space, intake, slot, store: scene.worktreeStore, iterationStore: scene.iterationStore, exec: scene.exec, env: scene.env })
  const worktreePath = prepared.record.path
  fs.writeFileSync(path.join(worktreePath, file), content)
  await scene.git(worktreePath, ['add', '.'])
  await scene.git(worktreePath, ['commit', '-m', `feat: change for ${number}`])
  const candidateCommit = (await scene.git(worktreePath, ['rev-parse', 'HEAD'])).stdout.trim()
  const acquired = scene.executionStore.acquireSeat({ space: scene.space, intake, slot })
  scene.executionStore.update(acquired.record.id, next => {
    next.worktreePath = worktreePath
    next.branch = prepared.record.branch
    next.baseCommit = prepared.record.baseCommit
    next.status = 'settled'
  })
  const review = scene.reviewStore.start({
    space: scene.space, intake, executionId: acquired.record.id, executorSessionId: `session-executor-${number}`,
    worktreePath, branch: prepared.record.branch, baseCommit: prepared.record.baseCommit,
    requirements: { source: intake.url, title: intake.title, body: 'body' },
    reviewer: { sessionId: `session-reviewer-${number}`, agentId: 'reviewer', model: null },
    candidateCommit,
  })
  scene.reviewStore.submitRound(review.id, {
    reviewerSessionId: `session-reviewer-${number}`, axes: completedAxes(), findings: [], skills: [], changedFiles: [file],
    tests: [{ command: testCommand, exitCode: 0, summary: 'evidence', native: { sessionId: `session-executor-${number}`, seq: number, head: candidateCommit, cwd: worktreePath } }],
  })
  const execution = scene.executionStore.getByIssue(intake.repoKey, intake.number)
  const prRecord = seedCreatedPrRecord({ prStore: scene.prStore, space: scene.space, intake, execution, review: scene.reviewStore.getByExecution(execution.id), iteration: scene.iteration, worktreePath, branch: prepared.record.branch, candidateCommit, number: 700 + number })
  return { intake, slot, prepared, worktreePath, candidateCommit, execution, prRecord, review: scene.reviewStore.getByExecution(execution.id) }
}

function mergeArgs(scene, overrides = {}) {
  return {
    space: scene.space, intake: scene.intake, executionStore: scene.executionStore, reviewStore: scene.reviewStore,
    iterationStore: scene.iterationStore, prStore: scene.prStore, mergeStore: scene.mergeStore,
    mergeAdapter: overrides.mergeAdapter, exec: scene.exec, env: scene.env,
    ...overrides,
  }
}

async function rejectsWith(promise, code) {
  await assert.rejects(promise, error => error?.code === code)
}

/** One organizer-facing adapter routes each candidate/PR to its own fixture adapter while sharing one remote tip. */
function candidateDispatchAdapter(entries) {
  let last = null
  const byPr = number => entries.find(entry => entry.prNumber === number)?.adapter
  const byCandidate = candidateCommit => entries.find(entry => entry.candidateCommit === candidateCommit)?.adapter
  return {
    async authenticate(request) { return entries[0].adapter.authenticate(request) },
    async readPr(request) { return byPr(request.number).readPr(request) },
    async readProtection(request) { return entries[0].adapter.readProtection(request) },
    async readCheckConclusions(request) { return byCandidate(request.sha).readCheckConclusions(request) },
    async inspectIntegrationTip(request) { return entries[0].adapter.inspectIntegrationTip(request) },
    async trialMerge(request) { return byCandidate(request.candidateCommit).trialMerge(request) },
    async readMergeParents(request) { return (last ?? entries[0]).adapter.readMergeParents(request) },
    async merge(request) {
      const target = byCandidate(request.candidateCommit)
      const result = await target.merge(request)
      last = entries.find(entry => entry.adapter === target)
      return result
    },
  }
}

function ownerHierarchyRecords({ space, first, second }) {
  const repoKey = first.intake.repoKey
  const key = number => `${repoKey}#${number}`
  const items = [
    { key: key(14), repoKey, number: 14, role: 'root', summary: true, parentKey: null, included: true, title: '协调主单' },
    { key: key(20), repoKey, number: 20, role: 'summary', summary: true, parentKey: key(14), included: true, title: '业务汇总单' },
    { key: key(21), repoKey, number: 21, role: 'child', summary: false, parentKey: key(20), included: true, title: first.intake.title },
    { key: key(22), repoKey, number: 22, role: 'child', summary: false, parentKey: key(20), included: true, title: second.intake.title },
  ]
  const base = { spaceId: space.id, repoKey, mainSessionId: 'session-main-1', activity: [] }
  const root = { ...base, id: `intake-${repoKey}-14`, number: 14, role: 'root', parentKey: null, plan: { version: 1, items }, title: '协调主单' }
  const summary = { ...base, id: `intake-${repoKey}-20`, number: 20, role: 'summary', parentKey: key(14), directParentKey: key(14), title: '业务汇总单' }
  const leaf = intake => ({ ...intake, role: 'child', directParentKey: key(20), scope: { state: 'active' } })
  return { records: [root, summary, leaf(first.intake), leaf(second.intake)], summary, root }
}

function ownerAuthorityFor(space) {
  return {
    kind: 'repo-owner', ownerId: 'owner-1', ownerSessionId: 'session-owner-1', ownerRole: 'repo-owner',
    repoKey: 'github.com/acme-org/service',
    repo: { ...space.repo, owner: { ...space.repo.owner, sessionId: 'session-owner-1' } },
    managerSessionId: 'session-main-1', managerState: 'idle', verifiedAt: '2026-12-25T00:00:00.000Z',
  }
}

test('merge store round-trips pending and merged records and rejects invalid documents', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-merge-store-'))
  try {
    const file = path.join(root, 'merges.json')
    const store = openIntegrationMergeStore(file)
    const input = {
      spaceId: 'space-1', issueKey: 'github.com/acme-org/service#21', repoKey: 'github.com/acme-org/service',
      host: 'github.com', owner: 'acme-org', repo: 'service', number: 21,
      executionId: 'execution-1', reviewId: 'review-1', iterationId: 'iteration-1', executionPrId: 'execution-pr-1',
      worktreePath: path.join(root, 'wt'), branch: 'hive/work/21', baseBranch: 'dev-service-14',
      candidateCommit: 'a'.repeat(40), pr: { number: 77, url: 'https://github.com/acme-org/service/pull/77' },
    }
    const { record, created } = store.register(input)
    assert.equal(created, true)
    assert.equal(store.register(input).created, false)
    store.update(record.id, next => {
      next.expectedBaseTip = 'b'.repeat(40)
      next.expectedChecks = { rerun: [], reused: [{ command: 'node --version', source: 'review-round-1', reason: 'no overlap' }], affectedBy: [], affectedFiles: ['feature.js'] }
    })
    const merged = store.update(record.id, next => {
      next.status = 'merged'
      next.merge = { commit: 'c'.repeat(40), baseTipBefore: 'b'.repeat(40), baseTipAfter: 'c'.repeat(40), method: 'merge', mergedAt: new Date().toISOString(), readBackAt: new Date().toISOString() }
      next.checks = next.expectedChecks
      next.prMerge = null
    })
    assert.equal(merged.status, 'merged')
    const reloaded = openIntegrationMergeStore(file)
    assert.equal(reloaded.list().length, 1)
    assert.equal(reloaded.lastMergedByIteration('iteration-1').merge.commit, 'c'.repeat(40))
    assert.equal(reloaded.lastMergedByIteration('iteration-other'), null)
    assert.throws(() => reloaded.remove(record.id), error => error?.code === 'MERGE_NOT_PENDING')
    // A pending record carrying a merge snapshot is invalid on load.
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      merges: [{ ...merged, id: 'bad-1', executionPrId: 'execution-pr-2', status: 'pending-verification', merge: { commit: 'c'.repeat(40) }, checks: null }],
    }))
    assert.throws(() => openIntegrationMergeStore(file), /pending record must not carry a merge snapshot/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('target gate refuses formal branches and non-active iterations', () => {
  const repoBinding = { devBranch: { name: 'dev', ref: 'refs/remotes/origin/dev' } }
  assert.equal(protectedMergeTargetGate({ iteration: { branch: 'main', status: 'active' }, repoBinding }).allowed, false)
  assert.equal(protectedMergeTargetGate({ iteration: { branch: 'dev', status: 'active' }, repoBinding }).allowed, false)
  assert.equal(protectedMergeTargetGate({ iteration: { branch: 'dev-service-14', status: 'preparing' }, repoBinding }).allowed, false)
  const ok = protectedMergeTargetGate({ iteration: { branch: 'dev-service-14', status: 'active' }, repoBinding })
  assert.equal(ok.allowed, true)
  assert.match(ok.reason, /迭代集成分支/)
})

test('merges a verified candidate into the iteration branch and pins the new tip', async t => {
  const scene = await setupReviewedExecution(t)
  const { adapter, calls, shared } = makeMergeAdapter({ iteration: scene.iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, overrides: { prNumber: scene.prRecord.pr.number } })
  const result = await mergeExecutionPr(mergeArgs(scene, { mergeAdapter: adapter }))
  assert.equal(result.merged, true)
  assert.equal(result.record.status, 'merged')
  assert.equal(result.record.merge.baseTipBefore, scene.iteration.integrationCommit)
  assert.equal(result.record.merge.baseTipAfter, result.record.merge.commit)
  assert.equal(result.record.merge.baseTipAfter, shared.tip)
  assert.equal(calls.merge, 1)
  assert.equal(result.reverify.rerun.length, 0)
  assert.equal(result.reverify.reused.length, 1)
  assert.match(result.reverify.reused[0].reason, /无文件重叠/)
  const iteration = scene.iterationStore.getById(scene.iteration.id)
  assert.equal(iteration.integrationCommit, result.record.merge.commit)
  const gate = integrationMergeGate(result.record)
  assert.equal(gate.integrated, true)
  assert.equal(gate.formalMergeAuthorized, false)
  assert.equal(gate.allowed, false)
  const again = await mergeExecutionPr(mergeArgs(scene, { mergeAdapter: adapter }))
  assert.equal(again.merged, false)
  assert.equal(again.settled, true)
  assert.equal(calls.merge, 1)
})

test('re-runs recorded verification only on file overlap with an earlier merged candidate', async t => {
  const scene = await setupReviewedExecution(t, { number: 21, file: 'shared.js', content: 'export const a = 1\n' })
  const second = await prepareSecondIssue(scene, { number: 22, title: '第二工单', file: 'shared.js', content: 'export const a = 1\nexport const b = 2\n' })
  const events = []
  const { adapter: adapter1, shared } = makeMergeAdapter({ iteration: scene.iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, events, label: 'A', overrides: { prNumber: scene.prRecord.pr.number } })
  const first = await mergeExecutionPr(mergeArgs(scene, { mergeAdapter: adapter1 }))
  assert.equal(first.merged, true)

  const { adapter: adapter2, calls: calls2 } = makeMergeAdapter({
    iteration: scene.iteration, branch: second.prepared.record.branch, candidateCommit: second.candidateCommit, events, label: 'B', remote: shared, overrides: { prNumber: second.prRecord.pr.number },
  })
  const merged2 = await mergeExecutionPr(mergeArgs({ ...scene, intake: second.intake }, { mergeAdapter: adapter2 }))
  assert.equal(merged2.merged, true)
  // The second merge verified against the ACTUAL tip left by the first merge.
  assert.equal(merged2.reverify.baseTipBefore, first.record.merge.commit)
  assert.equal(merged2.reverify.rerun.length, 1)
  assert.equal(merged2.reverify.reused.length, 0)
  assert.equal(merged2.reverify.affectedBy.length, 1)
  // affectedBy names the EARLIER merged candidate whose files overlap this one.
  assert.equal(merged2.reverify.affectedBy[0].issueKey, `${scene.intake.repoKey}#21`)
  assert.deepEqual(merged2.reverify.affectedBy[0].overlap, ['shared.js'])
  assert.equal(calls2.trialMerge, 1)
  assert.equal(events.includes('B:trialMerge'), true)
  const iteration = scene.iterationStore.getById(scene.iteration.id)
  assert.equal(iteration.integrationCommit, merged2.record.merge.commit)
})

test('serializes two merges of one integration branch; an independent repository merges in parallel', async t => {
  const scene1 = await setupReviewedExecution(t, { number: 21, file: 'one.js', content: 'export const one = 1\n' })
  const second = await prepareSecondIssue(scene1, { number: 22, title: '串行第二单', file: 'two.js', content: 'export const two = 2\n' })

  // Independent second repository with its own integration branch.
  const fixture2 = await initFixture()
  cleanup(t, fixture2)
  const stateDir2 = path.join(fixture2.root, 'state')
  fs.mkdirSync(stateDir2, { recursive: true })
  const env2 = { PATH: process.env.PATH, HOME: fixture2.root, GIT_CONFIG_NOSYSTEM: '1' }
  const exec2 = localFetchExec(fixture2.remote, env2)
  const space2 = makeSpace(fixture2.checkout, 'space-2')
  const iterationStore2 = openIterationStore(path.join(stateDir2, 'iterations.json'))
  const worktreeStore2 = openWorktreeStore(path.join(stateDir2, 'worktrees.json'))
  const executionStore2 = openExecutionStore(path.join(stateDir2, 'executions.json'))
  const reviewStore2 = openReviewStore(path.join(stateDir2, 'reviews.json'))
  const prStore2 = openExecutionPrStore(path.join(stateDir2, 'execution-prs.json'))
  const mergeStore2 = openIntegrationMergeStore(path.join(stateDir2, 'merges.json'))
  const intake2 = { ...makeIntake({ number: 31, title: '第二仓并行单' }), spaceId: space2.id, spaceName: space2.name }
  const slot2 = { slotId: 'slot-31', status: 'granted', spaceId: space2.id, issueKey: `${intake2.repoKey}#${intake2.number}` }
  const ensured2 = await ensureIterationBranch({ space: space2, intake: intake2, store: iterationStore2, exec: exec2, env: env2 })
  const iteration2 = ensured2.record
  const prepared2 = await prepareIssueWorktree({ space: space2, intake: intake2, slot: slot2, store: worktreeStore2, iterationStore: iterationStore2, exec: exec2, env: env2 })
  fs.writeFileSync(path.join(prepared2.record.path, 'parallel.js'), 'export const p = 1\n')
  await git(prepared2.record.path, ['add', '.'])
  await git(prepared2.record.path, ['commit', '-m', 'feat: parallel'])
  const candidate2 = (await git(prepared2.record.path, ['rev-parse', 'HEAD'])).stdout.trim()
  const acquired2 = executionStore2.acquireSeat({ space: space2, intake: intake2, slot: slot2 })
  executionStore2.update(acquired2.record.id, next => {
    next.worktreePath = prepared2.record.path
    next.branch = prepared2.record.branch
    next.baseCommit = prepared2.record.baseCommit
    next.status = 'settled'
  })
  const review2 = reviewStore2.start({
    space: space2, intake: intake2, executionId: acquired2.record.id, executorSessionId: 'session-executor-2',
    worktreePath: prepared2.record.path, branch: prepared2.record.branch, baseCommit: prepared2.record.baseCommit,
    requirements: { source: intake2.url, title: intake2.title, body: 'body' },
    reviewer: { sessionId: 'session-reviewer-2', agentId: 'reviewer', model: null },
    candidateCommit: candidate2,
  })
  reviewStore2.submitRound(review2.id, {
    reviewerSessionId: 'session-reviewer-2', axes: completedAxes(), findings: [], skills: [], changedFiles: ['parallel.js'],
    tests: [{ command: 'node --version', exitCode: 0, summary: 'evidence', native: { sessionId: 'session-executor-2', seq: 4, head: candidate2, cwd: prepared2.record.path } }],
  })
  const execution2 = executionStore2.getByIssue(intake2.repoKey, intake2.number)
  const prRecord2 = seedCreatedPrRecord({ prStore: prStore2, space: space2, intake: intake2, execution: execution2, review: reviewStore2.getByExecution(execution2.id), iteration: iteration2, worktreePath: prepared2.record.path, branch: prepared2.record.branch, candidateCommit: candidate2, number: 731 })

  const events = []
  let releaseSecond
  const gateSecond = new Promise(resolve => { releaseSecond = resolve })
  const { adapter: adapter1, shared: shared1 } = makeMergeAdapter({
    iteration: scene1.iteration, branch: scene1.prepared.record.branch, candidateCommit: scene1.candidateCommit, events, label: 'A',
    overrides: { prNumber: scene1.prRecord.pr.number, beforeMerge: async () => { events.push('A:merge-entered'); releaseSecond() } },
  })
  const { adapter: adapterB } = makeMergeAdapter({
    iteration: scene1.iteration, branch: second.prepared.record.branch, candidateCommit: second.candidateCommit, events, label: 'B', remote: shared1,
    overrides: { prNumber: second.prRecord.pr.number },
  })
  const { adapter: adapter2 } = makeMergeAdapter({
    iteration: iteration2, branch: prepared2.record.branch, candidateCommit: candidate2, events, label: 'C',
    overrides: { prNumber: prRecord2.pr.number },
  })

  const firstPromise = mergeExecutionPr(mergeArgs(scene1, { mergeAdapter: adapter1 }))
  await gateSecond // the first merge is in flight; the second same-branch merge must queue
  const secondPromise = mergeExecutionPr(mergeArgs({ ...scene1, intake: second.intake }, { mergeAdapter: adapterB }))
  const parallelPromise = mergeExecutionPr({
    space: space2, intake: intake2, executionStore: executionStore2, reviewStore: reviewStore2, iterationStore: iterationStore2,
    prStore: prStore2, mergeStore: mergeStore2, mergeAdapter: adapter2, exec: exec2, env: env2,
  })

  const [first, mergedB, parallel] = await Promise.all([firstPromise, secondPromise, parallelPromise])
  assert.equal(first.merged, true)
  assert.equal(mergedB.merged, true)
  assert.equal(parallel.merged, true)
  assert.equal(mergedB.reverify.baseTipBefore, first.record.merge.commit)
  // Serialization proof on one branch: every event of the first merge precedes the second merge's first event.
  const firstMergeIndex = events.indexOf('A:merge-entered')
  const secondStart = events.indexOf('B:auth')
  assert.notEqual(firstMergeIndex, -1)
  assert.notEqual(secondStart, -1)
  assert.ok(secondStart > firstMergeIndex)
  assert.equal(scene1.mergeStore.list().length, 2)
  assert.equal(mergeStore2.list().length, 1)
})

test('refuses with zero merge attempts on every verification axis mismatch', async t => {
  const run = async (overrideFn, code) => {
    const scene = await setupReviewedExecution(t)
    const made = makeMergeAdapter({ iteration: scene.iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, overrides: { prNumber: scene.prRecord.pr.number } })
    const adapter = overrideFn(made)
    await rejectsWith(mergeExecutionPr(mergeArgs(scene, { mergeAdapter: adapter })), code)
    assert.equal(scene.mergeStore.list().length, 0)
    return scene
  }

  // Evidence gap: no created PR record for the candidate.
  {
    const scene = await setupReviewedExecution(t)
    scene.prStore = openExecutionPrStore(path.join(scene.stateDir, 'empty-prs.json'))
    const { adapter } = makeMergeAdapter({ iteration: scene.iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, overrides: { prNumber: scene.prRecord.pr.number } })
    await rejectsWith(mergeExecutionPr(mergeArgs(scene, { mergeAdapter: adapter })), 'EVIDENCE_GAP')
  }
  // Review not passed.
  {
    const scene = await setupReviewedExecution(t, { passReview: false })
    const { adapter } = makeMergeAdapter({ iteration: scene.iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, overrides: { prNumber: scene.prRecord.pr.number } })
    await rejectsWith(mergeExecutionPr(mergeArgs(scene, { mergeAdapter: adapter })), 'REVIEW_NOT_PASSED')
  }
  // Account mismatch and unverified account.
  await run(made => { made.adapter.authenticate = async () => ({ login: 'mallory' }); return made.adapter }, 'ACCOUNT_MISMATCH')
  {
    const scene = await setupReviewedExecution(t)
    scene.space.repo.account = { status: 'unverified', login: 'alice', host: 'github.com' }
    const { adapter } = makeMergeAdapter({ iteration: scene.iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, overrides: { prNumber: scene.prRecord.pr.number } })
    await rejectsWith(mergeExecutionPr(mergeArgs(scene, { mergeAdapter: adapter })), 'ACCOUNT_UNVERIFIED')
  }
  // Target mismatch: fresh PR base is the formal branch.
  await run(made => { made.adapter.readPr = async () => ({ ...made.ownSnapshot(), baseRefName: 'main' }); return made.adapter }, 'TARGET_MISMATCH')
  // Candidate mismatch: remote head moved off the reviewed commit.
  await run(made => { made.adapter.readPr = async () => ({ ...made.ownSnapshot(), headSha: 'd'.repeat(40) }); return made.adapter }, 'CANDIDATE_MISMATCH')
  // PR not open.
  await run(made => { made.adapter.readPr = async () => ({ ...made.ownSnapshot(), state: 'closed' }); return made.adapter }, 'PR_NOT_OPEN')
  // Integration tip diverged from the pinned baseline.
  await run(made => { made.shared.tip = 'e'.repeat(40); return made.adapter }, 'ITERATION_TIP_DIVERGED')
  // Remote reports a conflict.
  await run(made => { made.adapter.readPr = async () => ({ ...made.ownSnapshot(), mergeable: false }); return made.adapter }, 'CONFLICT_SUSPECTED')
  // Protection requires approval (Hive never self-approves).
  await run(made => { made.adapter.readProtection = async () => ({ required_status_checks: { contexts: [], strict: false }, required_pull_request_reviews: { dismissal_restrictions: {} } }); return made.adapter }, 'PROTECTION_REQUIRES_APPROVAL')
  // Protection required check not satisfied.
  await run(made => { made.adapter.readProtection = async () => ({ required_status_checks: { contexts: ['unit-tests'], strict: false }, required_pull_request_reviews: null }); return made.adapter }, 'PROTECTION_CHECK_UNSATISFIED')
  // Protection unreadable (5xx evidence gap).
  await run(made => { made.adapter.readProtection = async () => { const e = new Error('gh: HTTP 500'); e.code = 'PROTECTION_UNREADABLE'; throw e }; return made.adapter }, 'PROTECTION_UNREADABLE')
  // Protection 404 cannot prove "unprotected": read rights / rule completeness unknown.
  await run(made => { made.adapter.readProtection = async () => { const e = new Error('gh: Not Found (HTTP 404)'); e.code = 'PROTECTION_UNREADABLE'; throw e }; return made.adapter }, 'PROTECTION_UNREADABLE')
  // Unknown protection rule stays disposition-pending.
  await run(made => { made.adapter.readProtection = async () => ({ required_status_checks: { contexts: [], strict: false }, future_unknown_rule: { enabled: true } }); return made.adapter }, 'PROTECTION_RULE_UNSUPPORTED')
  // Known but unsatisfiable-by-Hive rules refuse.
  await run(made => { made.adapter.readProtection = async () => ({ required_status_checks: { contexts: [], strict: false }, required_signatures: { enabled: true } }); return made.adapter }, 'PROTECTION_RULE_UNSUPPORTED')
  await run(made => { made.adapter.readProtection = async () => ({ required_status_checks: { contexts: [], strict: true } }); return made.adapter }, 'PROTECTION_RULE_UNSUPPORTED')
  // mergeable=null is pending verification, never pass.
  await run(made => { made.adapter.readPr = async () => ({ ...made.ownSnapshot(), mergeable: null }); return made.adapter }, 'MERGEABLE_UNKNOWN')
  // Protection state changes between the first read and the pre-merge re-check.
  await run(made => { made.adapter.readProtection = async () => { const calls = ++made.adapter.__rc; return calls > 1 ? { required_status_checks: { contexts: ['unit-tests'], strict: false } } : { required_status_checks: { contexts: [], strict: false } } }; made.adapter.__rc = 0; return made.adapter }, 'PRECHECK_STATE_CHANGED')
  // Formal branch target refused outright.
  {
    const scene = await setupReviewedExecution(t)
    scene.iterationStore.update(scene.iteration.id, next => { next.branch = 'main' })
    scene.prStore.update(scene.prRecord.id, next => { next.baseBranch = 'main'; next.verification.baseRefName = 'main' })
    const iteration = scene.iterationStore.getById(scene.iteration.id)
    const { adapter } = makeMergeAdapter({ iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, overrides: { prNumber: scene.prRecord.pr.number } })
    await rejectsWith(mergeExecutionPr(mergeArgs(scene, { mergeAdapter: adapter })), 'FORMAL_BRANCH_REFUSED')
  }
  // Local scene drift: candidate moved and dirty worktree.
  {
    const scene = await setupReviewedExecution(t)
    fs.writeFileSync(path.join(scene.worktreePath, 'extra.js'), 'x\n')
    await git(scene.worktreePath, ['add', '.'])
    await git(scene.worktreePath, ['commit', '-m', 'chore: drift'])
    const { adapter } = makeMergeAdapter({ iteration: scene.iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, overrides: { prNumber: scene.prRecord.pr.number } })
    await rejectsWith(mergeExecutionPr(mergeArgs(scene, { mergeAdapter: adapter })), 'CANDIDATE_MISMATCH')
  }
  {
    const scene = await setupReviewedExecution(t)
    fs.writeFileSync(path.join(scene.worktreePath, 'dirty.js'), 'dirty\n')
    const { adapter } = makeMergeAdapter({ iteration: scene.iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, overrides: { prNumber: scene.prRecord.pr.number } })
    await rejectsWith(mergeExecutionPr(mergeArgs(scene, { mergeAdapter: adapter })), 'WORKTREE_DIRTY')
  }
})

test('conflict and failing rerun on impact refuse without merging', async t => {
  const scene1 = await setupReviewedExecution(t, { number: 21, file: 'shared.js', content: 'export const a = 1\n' })
  const second = await prepareSecondIssue(scene1, { number: 22, title: '冲突单', file: 'shared.js', content: 'export const a = 999\n', testCommand: 'exit 3' })
  const { adapter: adapter1, shared } = makeMergeAdapter({ iteration: scene1.iteration, branch: scene1.prepared.record.branch, candidateCommit: scene1.candidateCommit, overrides: { prNumber: scene1.prRecord.pr.number } })
  const first = await mergeExecutionPr(mergeArgs(scene1, { mergeAdapter: adapter1 }))
  assert.equal(first.merged, true)

  // Real conflict on the actual integration tip.
  {
    const { adapter, calls } = makeMergeAdapter({
      iteration: scene1.iteration, branch: second.prepared.record.branch, candidateCommit: second.candidateCommit, remote: shared,
      overrides: { prNumber: second.prRecord.pr.number, trialConflict: true },
    })
    await rejectsWith(mergeExecutionPr(mergeArgs({ ...scene1, intake: second.intake }, { mergeAdapter: adapter })), 'CONFLICT_REFUSED')
    assert.equal(calls.merge, 0)
  }
  // Impact rerun failing on the actual integration tip (the recorded command exits non-zero).
  {
    const { adapter, calls } = makeMergeAdapter({ iteration: scene1.iteration, branch: second.prepared.record.branch, candidateCommit: second.candidateCommit, remote: shared, overrides: { prNumber: second.prRecord.pr.number } })
    await rejectsWith(mergeExecutionPr(mergeArgs({ ...scene1, intake: second.intake }, { mergeAdapter: adapter })), 'CHECK_RERUN_FAILED')
    assert.equal(calls.merge, 0)
  }
  assert.equal(scene1.mergeStore.list().length, 1)
})

test('an uncertain merge stays pending; recovery is read-only only and proves parentage', async t => {
  const scene = await setupReviewedExecution(t)
  // First attempt: the merge reply is lost (the remote may or may not have moved).
  const error = new Error('gh api timeout'); error.code = 'MERGE_UNKNOWN'; error.phase = 'merge'
  const { adapter: adapter1, shared } = makeMergeAdapter({ iteration: scene.iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, overrides: { prNumber: scene.prRecord.pr.number, mergeError: error } })
  await rejectsWith(mergeExecutionPr(mergeArgs(scene, { mergeAdapter: adapter1 })), 'MERGE_UNVERIFIED')
  const pending = scene.mergeStore.list()
  assert.equal(pending.length, 1)
  assert.equal(pending[0].status, 'pending-verification')
  assert.equal(pending[0].lastWritePhase, 'merge')

  // Retry while the remote still sits at the baseline: a momentarily equal tip does NOT prove
  // the merge missed — no second write ever happens.
  const { adapter: adapter2, calls: calls2 } = makeMergeAdapter({ iteration: scene.iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, remote: shared, overrides: { prNumber: scene.prRecord.pr.number } })
  await rejectsWith(mergeExecutionPr(mergeArgs(scene, { mergeAdapter: adapter2 })), 'MERGE_UNVERIFIED')
  assert.equal(calls2.merge, 0)

  // The merge actually landed without a receipt: full read-only proof (PR merged + tip +
  // parentage = re-verified base + reviewed candidate) settles it without a second write.
  const mergeSha = nextMergeSha()
  shared.tip = mergeSha
  shared.prs.set(scene.prRecord.pr.number, mergeSha)
  const { adapter: adapter3, calls: calls3 } = makeMergeAdapter({ iteration: scene.iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, remote: shared, overrides: { prNumber: scene.prRecord.pr.number } })
  const recovered = await mergeExecutionPr(mergeArgs(scene, { mergeAdapter: adapter3 }))
  assert.equal(recovered.merged, true)
  assert.equal(recovered.record.status, 'merged')
  assert.equal(calls3.merge, 0)
  assert.equal(recovered.record.merge.commit, mergeSha)

  // Wrong parentage (someone else's merge commit on the tip) never settles.
  const scene2 = await setupReviewedExecution(t, { number: 23, file: 'other.js', content: 'export const o = 1\n' })
  const error2 = new Error('lost process'); error2.code = 'MERGE_UNKNOWN'; error2.phase = 'merge'
  const { adapter: adapter4, shared: shared2 } = makeMergeAdapter({ iteration: scene2.iteration, branch: scene2.prepared.record.branch, candidateCommit: scene2.candidateCommit, overrides: { prNumber: scene2.prRecord.pr.number, mergeError: error2 } })
  await rejectsWith(mergeExecutionPr(mergeArgs(scene2, { mergeAdapter: adapter4 })), 'MERGE_UNVERIFIED')
  const foreignSha = nextMergeSha()
  shared2.tip = foreignSha
  shared2.prs.set(scene2.prRecord.pr.number, foreignSha)
  const { adapter: adapter5, calls: calls5 } = makeMergeAdapter({ iteration: scene2.iteration, branch: scene2.prepared.record.branch, candidateCommit: scene2.candidateCommit, remote: shared2, overrides: { prNumber: scene2.prRecord.pr.number, readMergeParents: () => ({ parents: [nextMergeSha(), nextMergeSha()] }) } })
  await rejectsWith(mergeExecutionPr(mergeArgs(scene2, { mergeAdapter: adapter5 })), 'MERGE_UNVERIFIED')
  assert.equal(calls5.merge, 0)
  assert.equal(scene2.mergeStore.list()[0].status, 'pending-verification')
})

test('a stored merge receipt settles through read-only verification without a second merge', async t => {
  const scene = await setupReviewedExecution(t)
  const { adapter, calls, shared } = makeMergeAdapter({ iteration: scene.iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, overrides: { prNumber: scene.prRecord.pr.number } })
  // Simulate a process that died right after receiving the merge receipt.
  const mergeSha = nextMergeSha()
  shared.tip = mergeSha
  shared.prs.set(scene.prRecord.pr.number, mergeSha)
  const { record } = scene.mergeStore.register({
    spaceId: scene.space.id, issueKey: `${scene.intake.repoKey}#${scene.intake.number}`, repoKey: scene.intake.repoKey,
    host: scene.intake.host, owner: scene.intake.owner, repo: scene.intake.repo, number: scene.intake.number,
    executionId: scene.execution.id, reviewId: scene.reviewStore.getByExecution(scene.execution.id).id,
    iterationId: scene.iteration.id, executionPrId: scene.prRecord.id, worktreePath: scene.worktreePath,
    branch: scene.prepared.record.branch, baseBranch: scene.iteration.branch, candidateCommit: scene.candidateCommit,
    pr: { number: scene.prRecord.pr.number, url: scene.prRecord.pr.url },
  })
  scene.mergeStore.update(record.id, next => {
    next.expectedBaseTip = scene.iteration.integrationCommit
    next.expectedChecks = { rerun: [], reused: [{ command: 'node --version', source: 'review-round-1', reason: 'no overlap' }], affectedBy: [], affectedFiles: ['feature.js'] }
    next.prMerge = { merged: true, sha: mergeSha }
  })
  const settled = await mergeExecutionPr(mergeArgs(scene, { mergeAdapter: adapter }))
  assert.equal(settled.merged, true)
  assert.equal(settled.settled, true)
  assert.equal(calls.merge, 0)
  assert.equal(scene.mergeStore.list()[0].status, 'merged')
  assert.equal(scene.iterationStore.getById(scene.iteration.id).integrationCommit, mergeSha)
})

test('an injected read-only evidence gate (#76 shape) is consulted with the exact candidate SHA', async t => {
  // Exact SHA passes through to the merge.
  {
    const scene = await setupReviewedExecution(t)
    const { adapter } = makeMergeAdapter({ iteration: scene.iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, overrides: { prNumber: scene.prRecord.pr.number } })
    let seen = null
    const evidenceGate = (record, { candidate }) => { seen = candidate; return { usable: true } }
    const result = await mergeExecutionPr(mergeArgs(scene, { mergeAdapter: adapter, evidenceGate }))
    assert.equal(result.merged, true)
    assert.equal(seen, scene.candidateCommit)
  }
  // A different SHA is refused by the gate.
  {
    const scene = await setupReviewedExecution(t)
    const { adapter } = makeMergeAdapter({ iteration: scene.iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, overrides: { prNumber: scene.prRecord.pr.number } })
    const evidenceGate = () => ({ usable: false, reason: '候选与审查证据绑定候选不一致' })
    await rejectsWith(mergeExecutionPr(mergeArgs(scene, { mergeAdapter: adapter, evidenceGate })), 'REVIEW_EVIDENCE_GATE')
    assert.equal(scene.mergeStore.list().length, 0)
  }
  // localReadOnlyAllowed is a local read hint, never a remote merge authorization.
  {
    const scene = await setupReviewedExecution(t)
    const { adapter } = makeMergeAdapter({ iteration: scene.iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, overrides: { prNumber: scene.prRecord.pr.number } })
    const evidenceGate = () => ({ usable: false, localReadOnlyAllowed: true, reason: '远端-only 待复验' })
    await rejectsWith(mergeExecutionPr(mergeArgs(scene, { mergeAdapter: adapter, evidenceGate })), 'REVIEW_EVIDENCE_GATE')
    assert.equal(scene.mergeStore.list().length, 0)
  }
})

test('the persistent downstream-rework gate blocks a stale merged result before any merge write', async t => {
  {
    const scene = await setupReviewedExecution(t)
    const { adapter, calls } = makeMergeAdapter({ iteration: scene.iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, overrides: { prNumber: scene.prRecord.pr.number } })
    const reworkStore = openDownstreamReworkStore(path.join(scene.stateDir, 'rework.json'))
    reworkStore.register({
      originKey: scene.intake.parentKey ?? scene.intake.url, originRevision: 2, downstreamKey: scene.intake.repoKey + '#' + scene.intake.number,
      spaceId: scene.space.id, cause: 'missed-verification', decision: 'reopen-original', status: 'pending-reopen',
      invalidatedEvidence: [{ id: 'stale-merged-result' }], preservedEvidence: [], replacementEvidence: [],
    })
    await rejectsWith(mergeExecutionPr(mergeArgs(scene, { mergeAdapter: adapter, reworkStore })), 'DOWNSTREAM_REWORK_GATE')
    assert.equal(scene.mergeStore.list().length, 0)
    assert.equal(calls.merge, 0)
  }
  {
    const scene = await setupReviewedExecution(t)
    const { adapter, calls } = makeMergeAdapter({ iteration: scene.iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, overrides: { prNumber: scene.prRecord.pr.number } })
    const reworkStore = openDownstreamReworkStore(path.join(scene.stateDir, 'rework.json'))
    const { record } = reworkStore.register({
      originKey: scene.intake.parentKey ?? scene.intake.url, originRevision: 2, downstreamKey: scene.intake.repoKey + '#' + scene.intake.number,
      spaceId: scene.space.id, cause: 'missed-verification', decision: 'reopen-original', status: 'pending-reopen',
      invalidatedEvidence: [{ id: 'stale-merged-result' }], preservedEvidence: [], replacementEvidence: [],
    })
    reworkStore.update(record.id, next => {
      next.status = 'repaired'
      next.replacementEvidence = [{ id: 'fresh-result', supersedes: 'stale-merged-result', requirementRevision: 2 }]
    })
    const result = await mergeExecutionPr(mergeArgs(scene, { mergeAdapter: adapter, reworkStore }))
    assert.equal(result.merged, true)
    assert.equal(calls.merge, 1)
  }
})

test('the real #76 reviewEvidenceGate drives joint positive and negative merge cases', async t => {
  // Positive: passed review, no drift — the gate allows the merge through.
  {
    const scene = await setupReviewedExecution(t)
    const { adapter, calls } = makeMergeAdapter({ iteration: scene.iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, overrides: { prNumber: scene.prRecord.pr.number } })
    const result = await mergeExecutionPr(mergeArgs(scene, { mergeAdapter: adapter, evidenceGate: reviewEvidenceGate }))
    assert.equal(result.merged, true)
    assert.equal(calls.merge, 1)
  }
  // Negative: an official markReverification (built via recordManualChange) blocks the merge.
  {
    const scene = await setupReviewedExecution(t)
    const review = scene.reviewStore.getByExecution(scene.execution.id)
    scene.reviewStore.recordManualChange(review.id, { id: 'manual-uncommitted-1', kind: 'uncommitted', effect: 'reverification-pending', files: ['feature.js'] })
    scene.reviewStore.markReverification(review.id, { manualChangeId: 'manual-uncommitted-1', kind: 'uncommitted' })
    const { adapter } = makeMergeAdapter({ iteration: scene.iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, overrides: { prNumber: scene.prRecord.pr.number } })
    // The module's own defensive check fires first (no gate injection needed).
    await rejectsWith(mergeExecutionPr(mergeArgs(scene, { mergeAdapter: adapter, evidenceGate: reviewEvidenceGate })), 'REVIEW_REVERIFICATION_PENDING')
    const { adapter: adapter2 } = makeMergeAdapter({ iteration: scene.iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, overrides: { prNumber: scene.prRecord.pr.number } })
    await rejectsWith(mergeExecutionPr(mergeArgs(scene, { mergeAdapter: adapter2 })), 'REVIEW_REVERIFICATION_PENDING')
    assert.equal(scene.mergeStore.list().length, 0)
  }
  // Negative: a paused manual change (conflict) passes the module's own checks but the real
  // #76 gate refuses — proving the joint wiring point.
  {
    const scene = await setupReviewedExecution(t)
    const review = scene.reviewStore.getByExecution(scene.execution.id)
    scene.reviewStore.recordManualChange(review.id, { id: 'manual-pause-1', kind: 'conflict', effect: 'paused', note: '执行分支被 reset 回退' })
    assert.equal(scene.reviewStore.getByExecution(scene.execution.id).reverification, null)
    const { adapter } = makeMergeAdapter({ iteration: scene.iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, overrides: { prNumber: scene.prRecord.pr.number } })
    await rejectsWith(mergeExecutionPr(mergeArgs(scene, { mergeAdapter: adapter, evidenceGate: reviewEvidenceGate })), 'REVIEW_EVIDENCE_GATE')
    assert.equal(scene.mergeStore.list().length, 0)
  }
})

test('a reverification mark built with the official store API refuses the merge', async t => {
  const scene = await setupReviewedExecution(t)
  const review = scene.reviewStore.getByExecution(scene.execution.id)
  scene.reviewStore.recordManualChange(review.id, { id: 'manual-rc-1', kind: 'committed', effect: 'reverification-pending', files: ['feature.js'], fromCommit: scene.candidateCommit, toCommit: scene.candidateCommit })
  scene.reviewStore.markReverification(review.id, { manualChangeId: 'manual-rc-1', kind: 'committed', note: '通过后登记外提交' })
  const { adapter } = makeMergeAdapter({ iteration: scene.iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, overrides: { prNumber: scene.prRecord.pr.number } })
  await rejectsWith(mergeExecutionPr(mergeArgs(scene, { mergeAdapter: adapter })), 'REVIEW_REVERIFICATION_PENDING')
  assert.equal(scene.mergeStore.list().length, 0)
})

test('owner organization integrates reviewed lower candidates into the same temporary branch with target-advance impact rerun and a receipt-backed report', async t => {
  const scene = await setupReviewedExecution(t, { number: 21, file: 'shared.js', content: 'export const a = 1\n' })
  const second = await prepareSecondIssue(scene, { number: 22, title: '第二下级候选', file: 'shared.js', content: 'export const a = 1\nexport const b = 2\n' })
  const devBefore = (await git(scene.fixture.remote, ['rev-parse', 'refs/heads/dev'])).stdout.trim()
  const mainBefore = (await git(scene.fixture.remote, ['rev-parse', 'refs/heads/main'])).stdout.trim()
  const checkoutBefore = (await git(scene.fixture.checkout, ['rev-parse', 'HEAD'])).stdout.trim()
  const firstAdapter = makeMergeAdapter({ iteration: scene.iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, overrides: { prNumber: scene.prRecord.pr.number } })
  const secondAdapter = makeMergeAdapter({ iteration: scene.iteration, branch: second.prepared.record.branch, candidateCommit: second.candidateCommit, remote: firstAdapter.shared, overrides: { prNumber: second.prRecord.pr.number } })
  const dispatch = candidateDispatchAdapter([
    { adapter: firstAdapter.adapter, prNumber: scene.prRecord.pr.number, candidateCommit: scene.candidateCommit },
    { adapter: secondAdapter.adapter, prNumber: second.prRecord.pr.number, candidateCommit: second.candidateCommit },
  ])
  const hierarchy = ownerHierarchyRecords({ space: scene.space, first: { intake: scene.intake }, second: { intake: second.intake } })
  const report = await organizeOwnerIntegration({
    space: scene.space, summaryIntake: hierarchy.summary, authority: ownerAuthorityFor(scene.space),
    intakeStore: { listTakeovers: () => hierarchy.records },
    executionStore: scene.executionStore, reviewStore: scene.reviewStore, iterationStore: scene.iterationStore,
    prStore: scene.prStore, mergeStore: scene.mergeStore, mergeAdapter: dispatch,
    conflictStore: null, reworkStore: null, evidenceGate: reviewEvidenceGate, exec: scene.exec, env: scene.env,
  })
  assert.deepEqual(report.selected, ['github.com/acme-org/service#21', 'github.com/acme-org/service#22'])
  assert.equal(report.refused.length, 0)
  assert.equal(report.stopped, null)
  assert.deepEqual(report.integrated.map(item => item.status), ['merged', 'merged'])
  assert.equal(report.integrated[0].receipt.readBackVerified, true)
  assert.equal(report.integrated[0].receipt.mergeCommit, report.integrated[0].mergeCommit)
  assert.equal(report.integrated[0].checks.rerun.length, 0)
  assert.equal(report.integrated[0].checks.reused.length, 1)
  assert.equal(report.integrated[1].checks.rerun.length, 1)
  assert.equal(report.integrated[1].checks.rerun[0].command, 'node --version')
  assert.equal(report.integrated[1].checks.rerun[0].exitCode, 0)
  assert.equal(report.integrated[1].checks.affectedBy[0].issueKey, 'github.com/acme-org/service#21')
  assert.deepEqual(report.integrated[1].checks.affectedBy[0].overlap, ['shared.js'])
  // Both candidates reuse the one registered temporary iteration branch and advance its tip in order.
  assert.equal(report.branch.reused, true)
  assert.equal(report.branch.iterationId, scene.iteration.id)
  assert.equal(report.branch.name, scene.iteration.branch)
  assert.equal(report.branch.tipBefore, scene.iteration.integrationCommit)
  assert.equal(report.branch.tipAfter, report.integrated[1].mergeCommit)
  assert.equal(report.branch.tipAfter, firstAdapter.shared.tip)
  assert.equal(report.integrated[1].receipt.baseTipBefore, report.integrated[0].mergeCommit)
  assert.equal(scene.iterationStore.getById(scene.iteration.id).integrationCommit, report.branch.tipAfter)
  assert.equal(report.formalDelivery.authorized, false)
  assert.equal(report.formalDelivery.completed, false)
  assert.equal(firstAdapter.calls.merge, 1)
  assert.equal(secondAdapter.calls.merge, 1)
  assert.equal(scene.mergeStore.list().length, 2)
  // Formal branches and the local main checkout were not touched by the owner integration.
  assert.equal((await git(scene.fixture.remote, ['rev-parse', 'refs/heads/dev'])).stdout.trim(), devBefore)
  assert.equal((await git(scene.fixture.remote, ['rev-parse', 'refs/heads/main'])).stdout.trim(), mainBefore)
  assert.equal((await git(scene.fixture.checkout, ['rev-parse', 'HEAD'])).stdout.trim(), checkoutBefore)
  assert.equal((await git(scene.fixture.checkout, ['status', '--porcelain=v1'])).stdout.trim(), '')
})

test('owner organization refuses an unpassed candidate without merging and still integrates a later passed candidate', async t => {
  const scene = await setupReviewedExecution(t, { number: 21, file: 'first.js', content: 'export const first = true\n', passReview: false })
  const second = await prepareSecondIssue(scene, { number: 22, title: '后位通过候选', file: 'second.js', content: 'export const second = true\n' })
  const firstAdapter = makeMergeAdapter({ iteration: scene.iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, overrides: { prNumber: scene.prRecord.pr.number } })
  const secondAdapter = makeMergeAdapter({ iteration: scene.iteration, branch: second.prepared.record.branch, candidateCommit: second.candidateCommit, remote: firstAdapter.shared, overrides: { prNumber: second.prRecord.pr.number } })
  const dispatch = candidateDispatchAdapter([
    { adapter: firstAdapter.adapter, prNumber: scene.prRecord.pr.number, candidateCommit: scene.candidateCommit },
    { adapter: secondAdapter.adapter, prNumber: second.prRecord.pr.number, candidateCommit: second.candidateCommit },
  ])
  const hierarchy = ownerHierarchyRecords({ space: scene.space, first: { intake: scene.intake }, second: { intake: second.intake } })
  const report = await organizeOwnerIntegration({
    space: scene.space, summaryIntake: hierarchy.summary, authority: ownerAuthorityFor(scene.space),
    intakeStore: { listTakeovers: () => hierarchy.records },
    executionStore: scene.executionStore, reviewStore: scene.reviewStore, iterationStore: scene.iterationStore,
    prStore: scene.prStore, mergeStore: scene.mergeStore, mergeAdapter: dispatch,
    conflictStore: null, reworkStore: null, evidenceGate: reviewEvidenceGate, exec: scene.exec, env: scene.env,
  })
  assert.equal(report.integrated.length, 1)
  assert.equal(report.integrated[0].key, 'github.com/acme-org/service#22')
  assert.equal(report.integrated[0].status, 'merged')
  assert.equal(report.refused.length, 1)
  assert.equal(report.refused[0].key, 'github.com/acme-org/service#21')
  assert.equal(report.refused[0].code, 'REVIEW_NOT_PASSED')
  assert.equal(report.refused[0].merged, false)
  assert.equal(firstAdapter.calls.merge, 0)
  assert.equal(secondAdapter.calls.merge, 1)
  assert.equal(scene.mergeStore.list().length, 1)
  assert.equal(scene.mergeStore.list()[0].issueKey, 'github.com/acme-org/service#22')
  assert.equal(report.branch.tipAfter, report.integrated[0].mergeCommit)
  assert.equal(scene.reviewStore.getByExecution(scene.execution.id).status, 'in-review')
})

function trackShellExec(baseExec) {
  const shellCalls = []
  const exec = async (file, args, options) => {
    if (file === '/bin/sh') shellCalls.push({ file, args })
    return baseExec(file, args, options)
  }
  return { exec, shellCalls }
}

test('resolves sha256 test command only on overlap, verifies digest, and persists only the digest ref', async t => {
  const scene = await setupReviewedExecution(t, { number: 21, file: 'shared.js', content: 'export const a = 1\n' })
  const secretScript = '# [HIVE-TEST]\nnode -e "const fs = require(\'node:fs\'); if (!fs.readFileSync(\'shared.js\', \'utf8\').includes(\'export const b = 2\')) process.exit(8); if (process.env.HOST_SECRET_MERGE92) process.exit(9)" # SECRET_MERGE90_SCRIPT'
  const digestRef = `sha256:${testCommandDigest(secretScript)}`
  const second = await prepareSecondIssue(scene, { number: 22, title: '摘要命令重叠复验', file: 'shared.js', content: 'export const a = 1\nexport const b = 2\n', testCommand: digestRef })
  const { adapter: adapter1, shared } = makeMergeAdapter({ iteration: scene.iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, overrides: { prNumber: scene.prRecord.pr.number } })
  const first = await mergeExecutionPr(mergeArgs(scene, { mergeAdapter: adapter1 }))
  assert.equal(first.merged, true)

  const resolvedCalls = []
  const tracked = trackShellExec(scene.exec)
  const { adapter: adapter2, calls: calls2 } = makeMergeAdapter({
    iteration: scene.iteration, branch: second.prepared.record.branch, candidateCommit: second.candidateCommit, remote: shared, overrides: { prNumber: second.prRecord.pr.number },
  })
  const baseTrialMerge = adapter2.trialMerge
  adapter2.trialMerge = async request => {
    const result = await baseTrialMerge(request)
    if (result.ok && request.dir) {
      fs.copyFileSync(path.join(second.worktreePath, 'shared.js'), path.join(request.dir, 'shared.js'))
    }
    return result
  }
  const merged2 = await mergeExecutionPr(mergeArgs({ ...scene, intake: second.intake }, {
    intakeStore: {
      getTakeover: ({ repoKey, number }) => [scene.intake, second.intake]
        .find(item => item.repoKey === repoKey && item.number === number) ?? null,
    },
    mergeAdapter: adapter2,
    exec: tracked.exec,
    env: { ...scene.env, HOST_SECRET_MERGE92: 'LEAKED_ENV_VALUE' },
    resolveTestCommand: async ({ record, test: entry }) => {
      resolvedCalls.push({ reviewId: record.id, test: entry })
      return secretScript
    },
  }))
  assert.equal(merged2.merged, true)
  assert.equal(resolvedCalls.length, 1)
  assert.equal(resolvedCalls[0].reviewId, second.review.id)
  assert.equal(resolvedCalls[0].test.command, digestRef)
  assert.deepEqual(resolvedCalls[0].test.native, {
    sessionId: 'session-executor-22', seq: 22, head: second.candidateCommit, cwd: second.worktreePath,
  })
  assert.equal(tracked.shellCalls.length, 0)
  assert.equal(calls2.trialMerge, 1)
  assert.equal(merged2.reverify.rerun.length, 2)
  assert.deepEqual(
    merged2.reverify.rerun.map(item => ({
      command: item.command,
      exitCode: item.exitCode,
      kind: item.kind,
      sourceIssueKey: item.sourceIssueKey,
      sourceIssueKeys: item.sourceIssueKeys,
      sourceIssueUrl: item.sourceIssueUrl ?? null,
      relatedCandidateCommit: item.relatedCandidateCommit ?? null,
    })),
    [
      {
        command: digestRef,
        exitCode: 0,
        kind: 'impact-rerun',
        sourceIssueKey: 'github.com/acme-org/service#22',
        sourceIssueKeys: ['github.com/acme-org/service#22'],
        sourceIssueUrl: second.intake.url ?? null,
        relatedCandidateCommit: null,
      },
      {
        command: 'node --version',
        exitCode: 0,
        kind: 'cross-requirement',
        sourceIssueKey: 'github.com/acme-org/service#21',
        sourceIssueKeys: ['github.com/acme-org/service#21'],
        sourceIssueUrl: scene.intake.url ?? null,
        relatedCandidateCommit: scene.candidateCommit,
      },
    ],
  )
  assert.equal(merged2.reverify.reused.length, 0)
  const stored = scene.mergeStore.list().find(item => item.id === merged2.record.id)
  assert.ok(stored)
  const serialized = JSON.stringify(stored)
  assert.equal(serialized.includes(digestRef), true)
  assert.equal(serialized.includes('SECRET_MERGE90_SCRIPT'), false)
  assert.equal(serialized.includes('HIVE-TEST'), false)
})

test('preserves raw resolved command without trimming and forwards abort signal to isolated rerun', async t => {
  const scene = await setupReviewedExecution(t, { number: 21, file: 'shared.js', content: 'export const a = 1\n' })
  // Trailing space after backslash keeps exit 0 under sh -s; trimming turns it into syntax error (exit 2).
  const untrimmedScript = 'test " " = \\ '
  const digestRef = `sha256:${testCommandDigest(untrimmedScript)}`
  const second = await prepareSecondIssue(scene, { number: 22, title: '未 trim 摘要命令', file: 'shared.js', content: 'export const a = 1\nexport const b = 2\n', testCommand: digestRef })
  const third = await prepareSecondIssue(scene, { number: 23, title: '取消信号透传', file: 'shared.js', content: 'export const a = 1\nexport const c = 3\n', testCommand: digestRef })
  const { adapter: adapter1, shared } = makeMergeAdapter({ iteration: scene.iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, overrides: { prNumber: scene.prRecord.pr.number } })
  await mergeExecutionPr(mergeArgs(scene, { mergeAdapter: adapter1 }))

  // Untrimmed script passes via isolated runner without calling host exec(/bin/sh).
  const tracked = trackShellExec(scene.exec)
  const { adapter: adapter2 } = makeMergeAdapter({
    iteration: scene.iteration, branch: second.prepared.record.branch, candidateCommit: second.candidateCommit, remote: shared, overrides: { prNumber: second.prRecord.pr.number },
  })
  const merged2 = await mergeExecutionPr(mergeArgs({ ...scene, intake: second.intake }, {
    mergeAdapter: adapter2,
    exec: tracked.exec,
    resolveTestCommand: async () => untrimmedScript,
  }))
  assert.equal(merged2.merged, true)
  assert.equal(tracked.shellCalls.length, 0)
  assert.equal(merged2.reverify.rerun[0].exitCode, 0)

  // Aborted signal stops isolated rerun without merging or leaking script.
  const controller = new AbortController()
  controller.abort()
  const { adapter: adapter3, calls: calls3 } = makeMergeAdapter({
    iteration: scene.iteration, branch: third.prepared.record.branch, candidateCommit: third.candidateCommit, remote: shared, overrides: { prNumber: third.prRecord.pr.number },
  })
  await assert.rejects(
    () => mergeExecutionPr(mergeArgs({ ...scene, intake: third.intake }, {
      mergeAdapter: adapter3,
      exec: tracked.exec,
      signal: controller.signal,
      resolveTestCommand: async () => untrimmedScript,
    })),
    error => error?.code === 'CHECK_RERUN_FAILED'
      && String(error.message).includes(digestRef)
      && String(error.message).includes('TEST_RERUN_ABORTED'),
  )
  assert.equal(calls3.merge, 0)
  assert.equal(tracked.shellCalls.length, 0)
})

test('reuses sha256 test command on non-overlap without invoking resolveTestCommand or shell', async t => {
  const scene = await setupReviewedExecution(t, { number: 21, file: 'alpha.js', content: 'export const a = 1\n' })
  const digestRef = `sha256:${testCommandDigest('node --version')}`
  const second = await prepareSecondIssue(scene, { number: 22, title: '摘要命令无重叠复用', file: 'beta.js', content: 'export const b = 2\n', testCommand: digestRef })
  const { adapter: adapter1, shared } = makeMergeAdapter({ iteration: scene.iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, overrides: { prNumber: scene.prRecord.pr.number } })
  await mergeExecutionPr(mergeArgs(scene, { mergeAdapter: adapter1 }))

  let resolverCalled = 0
  const tracked = trackShellExec(scene.exec)
  const { adapter: adapter2, calls: calls2 } = makeMergeAdapter({
    iteration: scene.iteration, branch: second.prepared.record.branch, candidateCommit: second.candidateCommit, remote: shared, overrides: { prNumber: second.prRecord.pr.number },
  })
  const merged2 = await mergeExecutionPr(mergeArgs({ ...scene, intake: second.intake }, {
    mergeAdapter: adapter2,
    exec: tracked.exec,
    resolveTestCommand: async () => { resolverCalled += 1; throw new Error('should not resolve on reuse') },
  }))
  assert.equal(merged2.merged, true)
  assert.equal(resolverCalled, 0)
  assert.equal(tracked.shellCalls.length, 0)
  assert.equal(calls2.trialMerge, 0)
  assert.equal(merged2.reverify.rerun.length, 0)
  assert.equal(merged2.reverify.reused.length, 1)
  assert.equal(merged2.reverify.reused[0].command, digestRef)
})

test('refuses sha256 test command before trial/shell when resolver is missing, invalid, mismatched, throwing, or ref malformed', async t => {
  const scene = await setupReviewedExecution(t, { number: 21, file: 'shared.js', content: 'export const a = 1\n' })
  const validScript = 'node --version # VALID_REF_SCRIPT'
  const digestRef = `sha256:${testCommandDigest(validScript)}`
  const second = await prepareSecondIssue(scene, { number: 22, title: '摘要命令拒绝', file: 'shared.js', content: 'export const a = 1\nexport const b = 2\n', testCommand: digestRef })
  const malformedCases = [
    { number: 23, ref: 'sha256:not-a-digest-SECRET_MALFORMED', secret: 'SECRET_MALFORMED' },
    { number: 24, ref: `SHA256:${testCommandDigest(validScript)}`, secret: 'SHA256:' },
    { number: 25, ref: 'Sha256:bad-SECRET_MIXED', secret: 'SECRET_MIXED' },
    { number: 26, ref: `sha256:${'A'.repeat(64)}`, secret: 'A'.repeat(16) },
  ]
  const malformedIssues = []
  for (const item of malformedCases) {
    malformedIssues.push({
      ...item,
      issue: await prepareSecondIssue(scene, { number: item.number, title: `畸形摘要标识-${item.number}`, file: 'shared.js', content: `export const a = 1\nexport const c${item.number} = ${item.number}\n`, testCommand: item.ref }),
    })
  }
  const { adapter: adapter1, shared } = makeMergeAdapter({ iteration: scene.iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, overrides: { prNumber: scene.prRecord.pr.number } })
  await mergeExecutionPr(mergeArgs(scene, { mergeAdapter: adapter1 }))

  const cases = [
    { name: 'missing resolver', resolveTestCommand: null, forbidden: 'VALID_REF_SCRIPT' },
    { name: 'empty return', resolveTestCommand: async () => '   ', forbidden: 'VALID_REF_SCRIPT' },
    { name: 'non-string return', resolveTestCommand: async () => ({ command: validScript }), forbidden: 'VALID_REF_SCRIPT' },
    { name: 'digest mismatch', resolveTestCommand: async () => 'echo MISMATCH_SECRET_90', forbidden: 'MISMATCH_SECRET_90' },
    { name: 'resolver throws', resolveTestCommand: async () => { throw new Error('THROW_SECRET_90') }, forbidden: 'THROW_SECRET_90' },
  ]
  for (const item of cases) {
    const tracked = trackShellExec(scene.exec)
    const { adapter, calls } = makeMergeAdapter({
      iteration: scene.iteration, branch: second.prepared.record.branch, candidateCommit: second.candidateCommit, remote: shared, overrides: { prNumber: second.prRecord.pr.number },
    })
    await assert.rejects(
      () => mergeExecutionPr(mergeArgs({ ...scene, intake: second.intake }, { mergeAdapter: adapter, exec: tracked.exec, resolveTestCommand: item.resolveTestCommand })),
      error => error?.code === 'EVIDENCE_GAP' && !String(error.message).includes(item.forbidden),
      item.name,
    )
    assert.equal(tracked.shellCalls.length, 0, `${item.name}: shell must not run`)
    assert.equal(calls.trialMerge, 0, `${item.name}: trialMerge must not run`)
    assert.equal(calls.merge, 0, `${item.name}: merge must not run`)
  }

  // Malformed and mixed-case sha256: prefixes are rejected without calling resolver, trialMerge, shell, or leaking raw refs.
  for (const { issue, ref, secret } of malformedIssues) {
    let malformedResolverCalls = 0
    const trackedMalformed = trackShellExec(scene.exec)
    const { adapter: adapterMalformed, calls: callsMalformed } = makeMergeAdapter({
      iteration: scene.iteration, branch: issue.prepared.record.branch, candidateCommit: issue.candidateCommit, remote: shared, overrides: { prNumber: issue.prRecord.pr.number },
    })
    await assert.rejects(
      () => mergeExecutionPr(mergeArgs({ ...scene, intake: issue.intake }, {
        mergeAdapter: adapterMalformed,
        exec: trackedMalformed.exec,
        resolveTestCommand: async () => { malformedResolverCalls += 1; return validScript },
      })),
      error => error?.code === 'EVIDENCE_GAP' && !String(error.message).includes(secret),
      ref,
    )
    assert.equal(malformedResolverCalls, 0, ref)
    assert.equal(trackedMalformed.shellCalls.length, 0, ref)
    assert.equal(callsMalformed.trialMerge, 0, ref)
    assert.equal(callsMalformed.merge, 0, ref)
  }
})

test('failing rerun of sha256 test command does not leak script or stderr', async t => {
  const scene = await setupReviewedExecution(t, { number: 21, file: 'shared.js', content: 'export const a = 1\n' })
  const failingScript = 'echo SECRET_STDERR_90 >&2; exit 7 # SECRET_SCRIPT_90'
  const digestRef = `sha256:${testCommandDigest(failingScript)}`
  const second = await prepareSecondIssue(scene, { number: 22, title: '摘要命令复验失败脱敏', file: 'shared.js', content: 'export const a = 1\nexport const b = 2\n', testCommand: digestRef })
  const { adapter: adapter1, shared } = makeMergeAdapter({ iteration: scene.iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, overrides: { prNumber: scene.prRecord.pr.number } })
  await mergeExecutionPr(mergeArgs(scene, { mergeAdapter: adapter1 }))

  let resolvedCalls = 0
  const tracked = trackShellExec(scene.exec)
  const { adapter: adapter2, calls: calls2 } = makeMergeAdapter({
    iteration: scene.iteration, branch: second.prepared.record.branch, candidateCommit: second.candidateCommit, remote: shared, overrides: { prNumber: second.prRecord.pr.number },
  })
  await assert.rejects(
    () => mergeExecutionPr(mergeArgs({ ...scene, intake: second.intake }, {
      mergeAdapter: adapter2,
      exec: tracked.exec,
      resolveTestCommand: async () => { resolvedCalls += 1; return failingScript },
    })),
    error => error?.code === 'CHECK_RERUN_FAILED'
      && String(error.message).includes(digestRef)
      && String(error.message).includes('退出码 7')
      && !String(error.message).includes('SECRET_STDERR_90')
      && !String(error.message).includes('SECRET_SCRIPT_90'),
  )
  assert.equal(resolvedCalls, 1)
  assert.equal(tracked.shellCalls.length, 0)
  assert.equal(calls2.merge, 0)
})

test('failing rerun of plaintext test command runs isolated and does not leak command or stderr', async t => {
  const scene = await setupReviewedExecution(t, { number: 21, file: 'shared.js', content: 'export const a = 1\n' })
  const failingPlaintext = 'echo SECRET_PLAIN_STDERR_92 >&2; exit 7 # SECRET_PLAIN_CMD_92'
  const second = await prepareSecondIssue(scene, { number: 22, title: '明文命令复验失败脱敏', file: 'shared.js', content: 'export const a = 1\nexport const b = 2\n', testCommand: failingPlaintext })
  const { adapter: adapter1, shared } = makeMergeAdapter({ iteration: scene.iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, overrides: { prNumber: scene.prRecord.pr.number } })
  await mergeExecutionPr(mergeArgs(scene, { mergeAdapter: adapter1 }))

  const tracked = trackShellExec(scene.exec)
  const { adapter: adapter2, calls: calls2 } = makeMergeAdapter({
    iteration: scene.iteration, branch: second.prepared.record.branch, candidateCommit: second.candidateCommit, remote: shared, overrides: { prNumber: second.prRecord.pr.number },
  })
  await assert.rejects(
    () => mergeExecutionPr(mergeArgs({ ...scene, intake: second.intake }, {
      mergeAdapter: adapter2,
      exec: tracked.exec,
    })),
    error => error?.code === 'CHECK_RERUN_FAILED'
      && String(error.message).includes('退出码 7')
      && !String(error.message).includes('SECRET_PLAIN_STDERR_92')
      && !String(error.message).includes('SECRET_PLAIN_CMD_92'),
  )
  assert.equal(tracked.shellCalls.length, 0)
  assert.equal(calls2.merge, 0)
})

test('legacy plaintext test command keeps executing on overlap without invoking resolveTestCommand', async t => {
  const scene = await setupReviewedExecution(t, { number: 21, file: 'shared.js', content: 'export const a = 1\n' })
  const second = await prepareSecondIssue(scene, { number: 22, title: '旧明文命令路径', file: 'shared.js', content: 'export const a = 1\nexport const b = 2\n', testCommand: 'node --version' })
  const { adapter: adapter1, shared } = makeMergeAdapter({ iteration: scene.iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, overrides: { prNumber: scene.prRecord.pr.number } })
  await mergeExecutionPr(mergeArgs(scene, { mergeAdapter: adapter1 }))

  let resolverCalled = 0
  const { adapter: adapter2 } = makeMergeAdapter({
    iteration: scene.iteration, branch: second.prepared.record.branch, candidateCommit: second.candidateCommit, remote: shared, overrides: { prNumber: second.prRecord.pr.number },
  })
  const merged2 = await mergeExecutionPr(mergeArgs({ ...scene, intake: second.intake }, {
    mergeAdapter: adapter2,
    resolveTestCommand: async () => { resolverCalled += 1; throw new Error('must not be called for legacy command') },
  }))
  assert.equal(merged2.merged, true)
  assert.equal(resolverCalled, 0)
  assert.equal(merged2.reverify.rerun[0].command, 'node --version')
})

test('owner organization forwards resolveTestCommand for sha256 impact rerun and refuses without resolver', async t => {
  const secretScript = '# [HIVE-TEST]\nnode -e "if (process.env.NOPE) process.exit(1)" # SECRET_OWNER91_ORG'
  const digestRef = `sha256:${testCommandDigest(secretScript)}`

  // Positive: injected resolveTestCommand resolves digest on overlap, reruns in trial worktree, and persists only digest ref.
  {
    const scene = await setupReviewedExecution(t, { number: 21, file: 'shared.js', content: 'export const a = 1\n' })
    const second = await prepareSecondIssue(scene, { number: 22, title: '负责人摘要复验', file: 'shared.js', content: 'export const a = 1\nexport const b = 2\n', testCommand: digestRef })
    const firstAdapter = makeMergeAdapter({ iteration: scene.iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, overrides: { prNumber: scene.prRecord.pr.number } })
    const secondAdapter = makeMergeAdapter({ iteration: scene.iteration, branch: second.prepared.record.branch, candidateCommit: second.candidateCommit, remote: firstAdapter.shared, overrides: { prNumber: second.prRecord.pr.number } })
    const dispatch = candidateDispatchAdapter([
      { adapter: firstAdapter.adapter, prNumber: scene.prRecord.pr.number, candidateCommit: scene.candidateCommit },
      { adapter: secondAdapter.adapter, prNumber: second.prRecord.pr.number, candidateCommit: second.candidateCommit },
    ])
    const hierarchy = ownerHierarchyRecords({ space: scene.space, first: { intake: scene.intake }, second: { intake: second.intake } })
    const tracked = trackShellExec(scene.exec)
    const resolverCalls = []
    const report = await organizeOwnerIntegration({
      space: scene.space, summaryIntake: hierarchy.summary, authority: ownerAuthorityFor(scene.space),
      intakeStore: { listTakeovers: () => hierarchy.records },
      executionStore: scene.executionStore, reviewStore: scene.reviewStore, iterationStore: scene.iterationStore,
      prStore: scene.prStore, mergeStore: scene.mergeStore, mergeAdapter: dispatch,
      conflictStore: null, reworkStore: null, evidenceGate: reviewEvidenceGate,
      exec: tracked.exec, env: scene.env,
      resolveTestCommand: async ({ record, test: entry }) => {
        resolverCalls.push({ reviewId: record.id, command: entry.command })
        return secretScript
      },
    })
    assert.deepEqual(report.integrated.map(item => item.key), ['github.com/acme-org/service#21', 'github.com/acme-org/service#22'])
    assert.equal(report.refused.length, 0)
    assert.equal(resolverCalls.length, 1)
    assert.equal(resolverCalls[0].reviewId, second.review.id)
    assert.equal(resolverCalls[0].command, digestRef)
    assert.equal(tracked.shellCalls.length, 0)
    assert.equal(report.integrated[1].checks.rerun[0].command, digestRef)
    const serialized = JSON.stringify({ report, merges: scene.mergeStore.list() })
    assert.equal(serialized.includes(digestRef), true)
    assert.equal(serialized.includes('SECRET_OWNER91_ORG'), false)
    assert.equal(serialized.includes('HIVE-TEST'), false)
  }

  // Negative: omitting resolveTestCommand refuses overlapping digest candidate before trial/shell/merge.
  {
    const scene = await setupReviewedExecution(t, { number: 21, file: 'shared.js', content: 'export const a = 1\n' })
    const second = await prepareSecondIssue(scene, { number: 22, title: '缺解析器拒绝', file: 'shared.js', content: 'export const a = 1\nexport const b = 2\n', testCommand: digestRef })
    const firstAdapter = makeMergeAdapter({ iteration: scene.iteration, branch: scene.prepared.record.branch, candidateCommit: scene.candidateCommit, overrides: { prNumber: scene.prRecord.pr.number } })
    const secondAdapter = makeMergeAdapter({ iteration: scene.iteration, branch: second.prepared.record.branch, candidateCommit: second.candidateCommit, remote: firstAdapter.shared, overrides: { prNumber: second.prRecord.pr.number } })
    const dispatch = candidateDispatchAdapter([
      { adapter: firstAdapter.adapter, prNumber: scene.prRecord.pr.number, candidateCommit: scene.candidateCommit },
      { adapter: secondAdapter.adapter, prNumber: second.prRecord.pr.number, candidateCommit: second.candidateCommit },
    ])
    const hierarchy = ownerHierarchyRecords({ space: scene.space, first: { intake: scene.intake }, second: { intake: second.intake } })
    const tracked = trackShellExec(scene.exec)
    const report = await organizeOwnerIntegration({
      space: scene.space, summaryIntake: hierarchy.summary, authority: ownerAuthorityFor(scene.space),
      intakeStore: { listTakeovers: () => hierarchy.records },
      executionStore: scene.executionStore, reviewStore: scene.reviewStore, iterationStore: scene.iterationStore,
      prStore: scene.prStore, mergeStore: scene.mergeStore, mergeAdapter: dispatch,
      conflictStore: null, reworkStore: null, evidenceGate: reviewEvidenceGate,
      exec: tracked.exec, env: scene.env,
    })
    assert.deepEqual(report.integrated.map(item => item.key), ['github.com/acme-org/service#21'])
    assert.equal(report.refused.length, 1)
    assert.equal(report.refused[0].key, 'github.com/acme-org/service#22')
    assert.equal(report.refused[0].code, 'EVIDENCE_GAP')
    assert.equal(report.refused[0].merged, false)
    assert.equal(secondAdapter.calls.trialMerge, 0)
    assert.equal(secondAdapter.calls.merge, 0)
    assert.equal(tracked.shellCalls.length, 0)
  }
})

async function setupRealOwnerIntegrationEntry(t, { withNativeTestEvent = true, secretScript, coordinated = true }) {
  const fixture = await initFixture()
  const stateDir = path.join(fixture.root, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const digestRef = `sha256:${testCommandDigest(secretScript)}`
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_AUTHOR_NAME: 'Hive Test',
    GIT_AUTHOR_EMAIL: 'hive@example.test',
    GIT_COMMITTER_NAME: 'Hive Test',
    GIT_COMMITTER_EMAIL: 'hive@example.test',
  }
  const exec = localFetchExec(fixture.remote, env)
  const localGit = (cwd, args) => exec('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 })
  const repoKey = 'github.com/acme-org/service'
  const managerSessionId = 'session-main-1'
  const ownerSessionId = 'session-owner-1'
  const exec21 = 'session-executor-21'
  const exec22 = 'session-executor-22'
  const registeredTools = new Map()
  const disposers = []
  const eventsSeenSignals = []
  const sessionEvents = new Map()
  const workspaces = []
  let activeMergeAdapter = null
  const mergeAdapterProxy = {
    authenticate: req => activeMergeAdapter.authenticate(req),
    readPr: req => activeMergeAdapter.readPr(req),
    readProtection: req => activeMergeAdapter.readProtection(req),
    readCheckConclusions: req => activeMergeAdapter.readCheckConclusions(req),
    inspectIntegrationTip: req => activeMergeAdapter.inspectIntegrationTip(req),
    trialMerge: req => activeMergeAdapter.trialMerge(req),
    readMergeParents: req => activeMergeAdapter.readMergeParents(req),
    merge: req => activeMergeAdapter.merge(req),
  }
  const sessionController = {
    async list() { return { items: [{ sessionId: managerSessionId }, { sessionId: ownerSessionId }] } },
    async state({ sessionId }) {
      return { sessionId, running: false, active: true, queue: [], pendingInput: [] }
    },
    async events({ address, sessionId }, signal) {
      const id = address?.sessionId ?? sessionId
      eventsSeenSignals.push({ sessionId: id, signal })
      return { records: [...(sessionEvents.get(id) ?? [])], hasMore: false }
    },
    async prompt() { return { accepted: true } },
  }
  const workspaceRegistry = {
    list: () => [...workspaces],
    get: id => workspaces.find(w => w.id === id) ?? null,
  }
  const noop = () => {}
  const stubs = {
    tools: { register(def) { registeredTools.set(def.name, def); return def } },
    commands: { register: noop },
    userQuestions: {},
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry,
    sessionController,
    sessions: { get: () => null },
    agents: { get: () => null, list: () => [] },
    permissionPresets: { set: noop },
    jobs: {}, subagents: {},
    llm: { listProviders: () => [], listModels: async () => [] },
  }
  const ctx = {
    get: name => stubs[name],
    on: () => noop,
    emit: noop,
    effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    reflect: { provide: noop },
    inject: (_deps, cb) => cb(ctx),
    tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    workspaceRegistry, sessionController, permissionPresets: stubs.permissionPresets, logger: stubs.logger,
  }
  t.after(() => {
    for (const d of disposers.reverse()) { try { d() } catch {} }
    fs.rmSync(fixture.root, { recursive: true, force: true })
  })
  const preSpaceStore = openHiveStore(path.join(stateDir, 'spaces.json'))
  const preSpace = preSpaceStore.createSpace({ name: 'Owner91 Real Entry' })
  if (coordinated) {
    const preArrangementStore = openOwnerArrangementStore(path.join(stateDir, 'owner-arrangements.json'))
    preArrangementStore.put(createOwnerArrangement({
      spaceId: preSpace.id,
      repoKey,
      rootKey: `${repoKey}#20`,
      rootTitle: '业务汇总单',
      ownerSessionId,
      managerSessionId,
      tickets: [
        {
          reference: 'acme-org/service#21',
          coordination: [{ part: 'shared.js', mode: 'parallel', verified: true, reason: '双方已协调并行改动 shared.js' }],
        },
        {
          reference: 'acme-org/service#22',
          coordination: [{ part: 'shared.js', mode: 'parallel', verified: true, reason: '双方已协调并行改动 shared.js' }],
        },
      ],
    }), { expectedRevision: null })
  }
  apply(ctx, { stateDir, settleAdapters: { merge: mergeAdapterProxy }, capacityDispatchOverride: async () => ({}) })
  const host = getHostEntry('dsh-ghost-hive')
  let space = host.store.getSpace(preSpace.id)
  host.store.bindWorkspace({
    spaceId: space.id,
    workspace: { id: 'ws-main', title: 'checkout', path: fixture.checkout },
    repoFacts: {
      repoName: 'service',
      remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'dev', source: 'remote', ref: 'refs/remotes/origin/dev', remote: 'origin' },
    },
  })
  host.store.setManagerSession({ spaceId: space.id, sessionId: managerSessionId })
  host.store.setOwnerSession({ spaceId: space.id, workspaceId: 'ws-main', sessionId: ownerSessionId })
  space = host.store.getSpace(space.id)
  workspaces.push({ id: 'ws-main', title: 'checkout', path: fixture.checkout, sessionIds: [managerSessionId, ownerSessionId] })

  await resumeManagement(registeredTools.get('hive_lifecycle'), managerSessionId, fixture.checkout)
  const key = n => `${repoKey}#${n}`
  const makeIssue = (number, title) => ({
    number, title, body: 'body', state: 'OPEN', labels: [],
    url: `https://github.com/acme-org/service/issues/${number}`,
    author: { login: 'alice' }, updatedAt: '2026-12-27T00:00:00Z', closedAt: null, subIssues: [], parent: null, blockedBy: [],
  })
  const planItems = [
    { key: key(14), repoKey, number: 14, role: 'root', summary: true, parentKey: null, included: true, title: '协调主单' },
    { key: key(20), repoKey, number: 20, role: 'summary', summary: true, parentKey: key(14), included: true, title: '业务汇总单' },
    { key: key(21), repoKey, number: 21, role: 'child', summary: false, parentKey: key(20), included: true, title: '第一下级候选' },
    { key: key(22), repoKey, number: 22, role: 'child', summary: false, parentKey: key(20), included: true, title: '第二下级候选' },
  ]
  host.intakeStore.takeOverPlan({
    space,
    rootRef: parseIssueReference('acme-org/service#14'),
    rootIssue: makeIssue(14, '协调主单'),
    plan: { version: 1, items: planItems, ignored: [], ignoredTotal: 0 },
    included: planItems.slice(1).map(item => ({ item, ref: parseIssueReference(`acme-org/service#${item.number}`), issue: makeIssue(item.number, item.title) })),
    sessionId: managerSessionId,
    startRequested: true,
  })
  const intake21 = host.intakeStore.getTakeover(parseIssueReference('acme-org/service#21'))
  const intake22 = host.intakeStore.getTakeover(parseIssueReference('acme-org/service#22'))
  const { record: iteration } = await ensureIterationBranch({ space, intake: intake21, store: host.iterationStore, exec, env })

  const prepareCandidate = async ({ intake, number, executorId, content, testCommand, nativeSeq }) => {
    const slot = { slotId: `slot-${number}`, status: 'granted', spaceId: space.id, issueKey: `${intake.repoKey}#${number}` }
    const prepared = await prepareIssueWorktree({ space, intake, slot, store: host.worktreeStore, iterationStore: host.iterationStore, exec, env })
    const worktreePath = fs.realpathSync(prepared.record.path)
    fs.writeFileSync(path.join(worktreePath, 'shared.js'), content)
    await localGit(worktreePath, ['add', '.'])
    await localGit(worktreePath, ['commit', '-m', `feat: change ${number}`])
    const candidateCommit = (await localGit(worktreePath, ['rev-parse', 'HEAD'])).stdout.trim()
    const acquired = host.executionStore.acquireSeat({ space, intake, slot })
    host.executionStore.update(acquired.record.id, next => {
      next.worktreeId = prepared.record.id
      next.worktreePath = worktreePath
      next.branch = prepared.record.branch
      next.baseCommit = prepared.record.baseCommit
      next.status = 'settled'
      next.originalSessionId = executorId
      next.sessionId = executorId
      next.sessions.push({ sessionId: executorId, openedAt: new Date().toISOString(), reason: 'initial', replaces: null, verifiedAt: new Date().toISOString(), workspaceId: 'ws-main' })
    })
    if (number === 22 && withNativeTestEvent) {
      host.executionStore.recordTestRun({
        executionId: acquired.record.id,
        spaceId: space.id,
        sessionId: executorId,
        rootCallId: 'call-owner91-22',
        callSeq: 1,
        commandDigest: testCommandDigest(secretScript),
        cwd: worktreePath,
        head: candidateCommit,
        branch: prepared.record.branch,
        exitCode: 0,
      })
    }
    const review = host.reviewStore.start({
      space, intake, executionId: acquired.record.id, executorSessionId: executorId,
      worktreePath, branch: prepared.record.branch, baseCommit: prepared.record.baseCommit,
      requirements: { source: intake.url, title: intake.title, body: 'body' },
      reviewer: { sessionId: `session-reviewer-${number}`, agentId: 'reviewer', model: null },
      candidateCommit,
    })
    host.reviewStore.submitRound(review.id, {
      reviewerSessionId: `session-reviewer-${number}`, axes: completedAxes(), findings: [], skills: [], changedFiles: ['shared.js'],
      tests: [{ command: testCommand, exitCode: 0, summary: 'evidence', native: { sessionId: executorId, seq: nativeSeq, head: candidateCommit, cwd: worktreePath } }],
    })
    const execution = host.executionStore.getByIssue(intake.repoKey, intake.number)
    const prRecord = seedCreatedPrRecord({
      prStore: host.executionPrStore, space, intake, execution, review: host.reviewStore.getByExecution(execution.id),
      iteration, worktreePath, branch: prepared.record.branch, candidateCommit, number: 700 + number,
    })
    return { intake, prepared, worktreePath, candidateCommit, prRecord }
  }

  const first = await prepareCandidate({ intake: intake21, number: 21, executorId: exec21, content: 'export const a = 1\n', testCommand: 'node --version', nativeSeq: 21 })
  const second = await prepareCandidate({ intake: intake22, number: 22, executorId: exec22, content: 'export const a = 1\nexport const b = 2\n', testCommand: digestRef, nativeSeq: 2 })
  if (withNativeTestEvent) {
    sessionEvents.set(exec22, [
      {
        seq: 1,
        type: 'tool/call',
        sessionId: exec22,
        data: {
          callId: 'call-owner91-22',
          turn: 'turn-1',
          step: 1,
          name: 'bash',
          arguments: { command: secretScript, workdir: second.worktreePath, description: '[HIVE-TEST] owner91 verify' },
        },
      },
      {
        seq: 2,
        type: 'tool/result',
        sessionId: exec22,
        data: {
          turn: 'turn-1',
          step: 1,
          message: { toolCallId: 'call-owner91-22', isError: false, source: { kind: 'tool', callId: 'call-owner91-22' } },
        },
      },
    ])
  }
  const firstAdapter = makeMergeAdapter({ iteration, branch: first.prepared.record.branch, candidateCommit: first.candidateCommit, overrides: { prNumber: first.prRecord.pr.number } })
  const secondAdapter = makeMergeAdapter({ iteration, branch: second.prepared.record.branch, candidateCommit: second.candidateCommit, remote: firstAdapter.shared, overrides: { prNumber: second.prRecord.pr.number } })
  activeMergeAdapter = candidateDispatchAdapter([
    { adapter: firstAdapter.adapter, prNumber: first.prRecord.pr.number, candidateCommit: first.candidateCommit },
    { adapter: secondAdapter.adapter, prNumber: second.prRecord.pr.number, candidateCommit: second.candidateCommit },
  ])
  return { fixture, host, registeredTools, eventsSeenSignals, ownerSessionId, iteration, first, firstAdapter, secondAdapter, digestRef, localGit }
}

test('real hive_organize_owner_integration resolves sha256 test command via shared resolver, forwards exec.signal, and ignores tool-arg resolvers', async t => {
  const secretScript = '# [HIVE-TEST]\nnode --version # SECRET_OWNER91_ENTRY'
  // Positive: verified native test event resolves through index.js shared resolver with exec.signal forwarded.
  {
    const h = await setupRealOwnerIntegrationEntry(t, { withNativeTestEvent: true, secretScript })
    const tool = h.registeredTools.get('hive_organize_owner_integration')
    assert.ok(tool)
    assert.equal('resolveTestCommand' in (tool.parameters ?? {}), false)
    const devBefore = (await h.localGit(h.fixture.remote, ['rev-parse', 'refs/heads/dev'])).stdout.trim()
    const mainBefore = (await h.localGit(h.fixture.remote, ['rev-parse', 'refs/heads/main'])).stdout.trim()
    const checkoutBefore = (await h.localGit(h.fixture.checkout, ['rev-parse', 'HEAD'])).stdout.trim()
    const controller = new AbortController()
    await assert.rejects(
      () => tool.execute(
        { summary: 'acme-org/service#20', resolveTestCommand: () => 'echo EVIL_TOOL_ARG' },
        { agent: { id: h.ownerSessionId, session: { id: h.ownerSessionId, header: {} } }, signal: controller.signal },
      ),
      error => error?.code === 'INVALID_ARGS',
    )
    const { report } = await tool.execute(
      { summary: 'acme-org/service#20', resolveTestCommand: 'echo EVIL_TOOL_ARG' },
      { agent: { id: h.ownerSessionId, session: { id: h.ownerSessionId, header: {} } }, signal: controller.signal },
    )
    assert.deepEqual(report.integrated.map(item => item.key), ['github.com/acme-org/service#21', 'github.com/acme-org/service#22'], JSON.stringify(report.refused, null, 2))
    assert.equal(report.refused.length, 0)
    assert.equal(report.integrated[1].checks.rerun.length, 2)
    assert.deepEqual(
      report.integrated[1].checks.rerun.map(item => ({
        command: item.command,
        exitCode: item.exitCode,
        kind: item.kind,
        sourceIssueKey: item.sourceIssueKey,
        sourceIssueKeys: item.sourceIssueKeys,
        relatedCandidateCommit: item.relatedCandidateCommit ?? null,
      })),
      [
        {
          command: h.digestRef,
          exitCode: 0,
          kind: 'impact-rerun',
          sourceIssueKey: 'github.com/acme-org/service#22',
          sourceIssueKeys: ['github.com/acme-org/service#22'],
          relatedCandidateCommit: null,
        },
        {
          command: 'node --version',
          exitCode: 0,
          kind: 'cross-requirement',
          sourceIssueKey: 'github.com/acme-org/service#21',
          sourceIssueKeys: ['github.com/acme-org/service#21'],
          relatedCandidateCommit: h.first.candidateCommit,
        },
      ],
    )
    assert.equal(h.eventsSeenSignals.some(entry => entry.sessionId === 'session-executor-22' && entry.signal === controller.signal), true)
    const serialized = JSON.stringify({ report, merges: h.host.mergeStore.list() })
    assert.equal(serialized.includes(h.digestRef), true)
    assert.equal(serialized.includes('SECRET_OWNER91_ENTRY'), false)
    assert.equal(serialized.includes('EVIL_TOOL_ARG'), false)
    assert.equal((await h.localGit(h.fixture.remote, ['rev-parse', 'refs/heads/dev'])).stdout.trim(), devBefore)
    assert.equal((await h.localGit(h.fixture.remote, ['rev-parse', 'refs/heads/main'])).stdout.trim(), mainBefore)
    assert.equal((await h.localGit(h.fixture.checkout, ['rev-parse', 'HEAD'])).stdout.trim(), checkoutBefore)
  }

  // Negative: missing native test event refuses #22 even if tool args try to supply a resolveTestCommand callback.
  {
    const h = await setupRealOwnerIntegrationEntry(t, { withNativeTestEvent: false, secretScript })
    const tool = h.registeredTools.get('hive_organize_owner_integration')
    const controller = new AbortController()
    const { report } = await tool.execute(
      { summary: 'acme-org/service#20', resolveTestCommand: secretScript },
      { agent: { id: h.ownerSessionId, session: { id: h.ownerSessionId, header: {} } }, signal: controller.signal },
    )
    assert.deepEqual(report.integrated.map(item => item.key), ['github.com/acme-org/service#21'])
    assert.equal(report.refused.length, 1)
    assert.equal(report.refused[0].key, 'github.com/acme-org/service#22')
    assert.equal(report.refused[0].code, 'EVIDENCE_GAP')
    assert.equal(report.refused[0].merged, false)
    assert.equal(h.secondAdapter.calls.trialMerge, 0)
    assert.equal(h.secondAdapter.calls.merge, 0)
    assert.equal(JSON.stringify(report).includes('SECRET_OWNER91_ENTRY'), false)
  }

  // Negative: uncoordinated overlap on shared.js MUST refuse both candidates before trial/merge.
  {
    const h = await setupRealOwnerIntegrationEntry(t, { withNativeTestEvent: true, secretScript, coordinated: false })
    const tool = h.registeredTools.get('hive_organize_owner_integration')
    const controller = new AbortController()
    const { report } = await tool.execute(
      { summary: 'acme-org/service#20' },
      { agent: { id: h.ownerSessionId, session: { id: h.ownerSessionId, header: {} } }, signal: controller.signal },
    )
    assert.deepEqual(report.integrated, [])
    assert.deepEqual(
      report.refused.map(item => ({ key: item.key, code: item.code, merged: item.merged })),
      [
        { key: 'github.com/acme-org/service#21', code: 'SHARED_PART_OVERLAP_PAUSED', merged: false },
        { key: 'github.com/acme-org/service#22', code: 'SHARED_PART_OVERLAP_PAUSED', merged: false },
      ],
    )
    assert.equal(h.firstAdapter.calls.trialMerge, 0)
    assert.equal(h.firstAdapter.calls.merge, 0)
    assert.equal(h.secondAdapter.calls.trialMerge, 0)
    assert.equal(h.secondAdapter.calls.merge, 0)
  }
})
