// #333 P0-4 · In-flight scope expansion, commit-verified handoff, overlap pause, and joint integration verification.
// Reuses #330-#332 real stores, tests/fixtures/user-module-coordination.mjs, real temp Git repos + bare remote,
// and fake gh adapters; never touches daily instances, Home Repo state, or real GitHub remotes.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createUserModuleFixture, makeIssue, savePlanBaseline } from '../fixtures/user-module-coordination.mjs'
import { makeGitHub } from '../work-record/helpers.mjs'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { openIterationStore } from '../../plugin/dsh-ghost-hive/lib/iteration-store.js'
import { openReviewStore, REVIEW_AXES } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import { openExecutionPrStore } from '../../plugin/dsh-ghost-hive/lib/execution-pr-store.js'
import { openIntegrationMergeStore } from '../../plugin/dsh-ghost-hive/lib/integration-merge-store.js'
import { openManagerHandoverStore } from '../../plugin/dsh-ghost-hive/lib/manager/handover-store.js'
import { inspectWorktreeEvidence } from '../../plugin/dsh-ghost-hive/lib/owner/convert.js'
import { findSameRepoActiveIssues } from '../../plugin/dsh-ghost-hive/lib/owner/repo-issues.js'
import {
  assessSharedPartCoordination,
  checkTicketDiffOverlap,
  requiredHandoffCommitsForTicket,
} from '../../plugin/dsh-ghost-hive/lib/owner/arrangement.js'
import {
  executeOwnerArrange,
  verifyHandoffBaseline,
} from '../../plugin/dsh-ghost-hive/lib/owner/arrangement-service.js'
import { executeSyncIssuePlan } from '../../plugin/dsh-ghost-hive/lib/work-record/index.js'
import { prepareIssuePlan } from '../../plugin/dsh-ghost-hive/lib/work-record/plan.js'
import { sanitizeRecordText, sanitizeReadbackBody } from '../../plugin/dsh-ghost-hive/lib/work-record/sanitize.js'
import { dispatchIssueExecution } from '../../plugin/dsh-ghost-hive/lib/execution.js'
import { mergeExecutionPr, IntegrationMergeError } from '../../plugin/dsh-ghost-hive/lib/integration-merge.js'
import { organizeOwnerIntegration } from '../../plugin/dsh-ghost-hive/lib/integration/owner-organizer.js'
import { createIssueCoordinationService } from '../../plugin/dsh-ghost-hive/lib/coordination/issue-discussion.js'
import { resolveRoleTarget } from '../../plugin/dsh-ghost-hive/lib/routing/address.js'

const execFileAsync = promisify(execFile)

async function gitAsync(cwd, args) {
  return execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 })
}

async function runNodeCommand(command, { cwd, signal } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile('/bin/sh', ['-c', command], { cwd, signal, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const failure = new Error(`command failed: ${err.code ?? 'ERR'}`)
        failure.code = typeof err.code === 'number' ? err.code : 1
        failure.stdout = String(stdout ?? '')
        failure.stderr = String(stderr ?? '')
        reject(failure)
        return
      }
      resolve({ code: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
    return child
  })
}

function passingAxes() {
  return Object.fromEntries(REVIEW_AXES.map(axis => [axis, { checked: true, evidence: 'verified by fixture test' }]))
}

function createFakePlanSync(fx, { denyTicket = null } = {}) {
  const calls = []
  const remoteComments = new Map()
  async function syncIssuePlan(args) {
    const ref = parseIssueReference(args.reference)
    calls.push({ reference: ref.key, action: args.action, plan: structuredClone(args.plan), record: args.record ?? null })
    if (denyTicket && ref.number === denyTicket) {
      return {
        status: 'blocked',
        wrote: false,
        verified: false,
        ref,
        gap: { code: 'permission-denied', message: '无评论权限（403）' },
      }
    }
    const prepared = prepareIssuePlan(ref, args.plan)
    savePlanBaseline({
      workRecordStore: fx.workRecordStore,
      spaceId: fx.space.id,
      repo: fx.repo,
      number: ref.number,
      planInput: args.plan,
      status: 'verified',
      sessionId: args.agent?.session?.id ?? 'session-owner-1',
    })
    const comment = { rawId: `comment-${ref.number}`, url: `${ref.url}#issuecomment-${ref.number}`, digest: prepared.digest }
    remoteComments.set(ref.key, comment)
    return { status: 'verified', wrote: true, verified: true, ref, comment, plan: prepared }
  }
  return { syncIssuePlan, calls, remoteComments }
}

/** Set up a real bare local remote + iteration branch + stores wired for real git merge/trialMerge tests. */
async function setupIntegrationScene(t, { mainNumber = 100, integrationBranch = 'iteration/100-user-module' } = {}) {
  const fx = createUserModuleFixture(t)
  const bareDir = path.join(fx.rootDir, 'remote.git')
  fs.mkdirSync(bareDir, { recursive: true })
  await gitAsync(bareDir, ['init', '--bare', '-b', fx.repo.devBranch])
  // Keep remote URL matching repoKey in space config while redirecting git fetch/push via localExec.
  await gitAsync(fx.repoPath, ['push', bareDir, `${fx.repo.devBranch}:${fx.repo.devBranch}`])
  await gitAsync(fx.repoPath, ['branch', integrationBranch, fx.baseCommit])
  await gitAsync(fx.repoPath, ['push', bareDir, `${integrationBranch}:${integrationBranch}`])

  const localExec = async (file, args, options = {}) => {
    if (file === 'git') {
      const rewritten = args.map(arg => (arg === fx.repo.remoteUrl ? bareDir : arg))
      if (rewritten.includes('fetch')) {
        const fetchIdx = rewritten.indexOf('fetch')
        const remote = rewritten[fetchIdx + 2]
        const branch = rewritten[fetchIdx + 3]
        const cwd = rewritten[rewritten.indexOf('-C') + 1]
        const res = await execFileAsync('git', [...rewritten.slice(0, fetchIdx), 'fetch', '--no-tags', bareDir, branch], options)
        const head = (await execFileAsync('git', ['-C', cwd, 'rev-parse', 'FETCH_HEAD'])).stdout.trim()
        await execFileAsync('git', ['-C', cwd, 'update-ref', `refs/remotes/${remote}/${branch}`, head])
        return res
      }
      if (rewritten.includes('push') && rewritten.includes('origin')) {
        const mapped = rewritten.map(a => (a === 'origin' ? bareDir : a))
        return execFileAsync('git', mapped, options)
      }
      return execFileAsync('git', rewritten, options)
    }
    return execFileAsync(file, args, options)
  }

  const iterationStore = openIterationStore(path.join(fx.stateDir, 'iterations.json'))
  const reviewStore = openReviewStore(path.join(fx.stateDir, 'reviews.json'))
  const prStore = openExecutionPrStore(path.join(fx.stateDir, 'execution-prs.json'))
  const mergeStore = openIntegrationMergeStore(path.join(fx.stateDir, 'integration-merges.json'))
  const mainRef = parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#${mainNumber}`)
  const iteration = iterationStore.register({
    spaceId: fx.space.id,
    mainKey: mainRef.repoKey,
    mainNumber: mainRef.number,
    repoKey: fx.repo.repoKey,
    repoIdentity: fx.repoIdentity,
    path: fx.repoPath,
    branch: integrationBranch,
    baseRef: fx.repo.devBranch,
    baseCommit: fx.baseCommit,
    integrationCommit: fx.baseCommit,
    status: 'active',
  }).record

  const prs = new Map()
  let nextPr = 1
  const mergeAdapter = {
    async authenticate() { return { login: 'fixture-bot' } },
    async readProtection() { return {} },
    async readCheckConclusions() { return [] },
    async inspectIntegrationTip({ branch }) {
      const { stdout } = await gitAsync(bareDir, ['rev-parse', '--verify', `refs/heads/${branch}`])
      return { exists: true, sha: stdout.trim() }
    },
    async readPr({ number }) {
      const pr = prs.get(number)
      if (!pr) throw new Error('PR not found: ' + number)
      return structuredClone(pr)
    },
    async trialMerge({ branch, candidateCommit, dir }) {
      const { stdout: tipOut } = await gitAsync(bareDir, ['rev-parse', `refs/heads/${branch}`])
      const tip = tipOut.trim()
      await gitAsync(dir, ['init', '-b', 'trial'])
      await gitAsync(dir, ['config', 'user.email', 'trial@example.com'])
      await gitAsync(dir, ['config', 'user.name', 'Trial'])
      await gitAsync(dir, ['fetch', '--no-tags', bareDir, branch])
      await gitAsync(dir, ['checkout', '--quiet', 'FETCH_HEAD'])
      await gitAsync(dir, ['fetch', '--no-tags', bareDir, candidateCommit])
      try {
        await gitAsync(dir, ['merge', '--no-ff', '--no-edit', candidateCommit])
        return { ok: true, conflict: false, tip, stderr: '' }
      } catch (err) {
        return { ok: false, conflict: true, tip, stderr: String(err.stdout ?? '') + String(err.stderr ?? '') }
      }
    },
    async merge({ number, candidateCommit }) {
      const pr = prs.get(number)
      if (!pr || pr.headSha !== candidateCommit) throw new Error('PR mismatch')
      const tmp = fs.mkdtempSync(path.join(fx.rootDir, 'merge-op-'))
      try {
        await gitAsync(tmp, ['init', '-b', pr.baseRefName])
        await gitAsync(tmp, ['config', 'user.email', 'merger@example.com'])
        await gitAsync(tmp, ['config', 'user.name', 'Merger'])
        await gitAsync(tmp, ['fetch', '--no-tags', bareDir, pr.baseRefName])
        await gitAsync(tmp, ['checkout', '--quiet', '-B', pr.baseRefName, 'FETCH_HEAD'])
        await gitAsync(tmp, ['fetch', '--no-tags', bareDir, candidateCommit])
        await gitAsync(tmp, ['merge', '--no-ff', '--no-edit', candidateCommit])
        const sha = (await gitAsync(tmp, ['rev-parse', 'HEAD'])).stdout.trim()
        await gitAsync(tmp, ['push', bareDir, `${pr.baseRefName}:${pr.baseRefName}`])
        pr.state = 'closed'
        pr.merged = true
        pr.mergeCommitSha = sha
        return { merged: true, sha }
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true })
      }
    },
    async readMergeParents({ branch }) {
      const commit = (await gitAsync(bareDir, ['rev-parse', `refs/heads/${branch}`])).stdout.trim()
      const line = (await gitAsync(bareDir, ['rev-list', '--parents', '-n', '1', commit])).stdout.trim()
      return { commit, parents: line.split(' ').slice(1) }
    },
  }

  async function registerReviewedPr({ number, branch, wtPath, headCommit, baseCommit = fx.baseCommit, tests = [{ command: 'node -e "process.exit(0)"', exitCode: 0 }], changedFiles = [] }) {
    await gitAsync(wtPath, ['push', bareDir, `HEAD:refs/heads/${branch}`])
    const execRec = fx.executionStore.getByIssue(fx.repo.repoKey, number)
      ?? fx.registerRunningExecution({ number, sessionId: `session-exec-${number}`, worktreePath: wtPath, branch })
    fx.executionStore.update(execRec.id, next => {
      next.baseCommit = baseCommit
      next.branch = branch
      next.worktreePath = wtPath
      next.status = 'settled'
      next.deliveries = [{ id: `d-${number}`, sessionId: next.sessionId, requestedAt: '2026-12-25T01:00:00.000Z', acceptedAt: '2026-12-25T01:00:01.000Z', userSeq: 1, turn: 1, endSeq: 2, endKind: 'completed', endError: null, status: 'observed', error: null }]
    })
    if (fx.executionStore.getById(execRec.id)?.seats?.at(-1)?.status === 'held') {
      fx.executionStore.releaseSeat(execRec.id, { reason: 'settled' })
    }
    const latestExec = fx.executionStore.getById(execRec.id)
    const intake = fx.intakeStore.getTakeover(parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#${number}`))
    const rev = reviewStore.start({
      space: fx.space,
      intake,
      executionId: latestExec.id,
      executorSessionId: latestExec.sessionId,
      worktreePath: wtPath,
      branch,
      baseCommit,
      candidateCommit: headCommit,
      requirements: { source: 'issue', title: intake.title ?? `#${number}`, body: 'ok' },
      reviewer: { sessionId: `session-reviewer-${number}` },
    })
    const roundRes = reviewStore.submitRound(rev.id, {
      reviewerSessionId: `session-reviewer-${number}`,
      axes: passingAxes(),
      findings: [],
      tests: tests.map((item, idx) => ({
        command: item.command,
        exitCode: item.exitCode ?? 0,
        native: {
          sessionId: latestExec.sessionId,
          seq: idx + 1,
          head: headCommit,
          cwd: wtPath,
        },
      })),
      skills: [],
      changedFiles,
    })
    assert.equal(roundRes.record.status, 'passed')
    const prNumber = nextPr++
    const prUrl = `https://github.com/${fx.repo.owner}/${fx.repo.repo}/pull/${prNumber}`
    prs.set(prNumber, {
      number: prNumber,
      url: prUrl,
      state: 'open',
      merged: false,
      mergeable: true,
      base: { host: fx.repo.host, owner: fx.repo.owner, repo: fx.repo.repo },
      head: { host: fx.repo.host, owner: fx.repo.owner, repo: fx.repo.repo },
      baseRefName: integrationBranch,
      headRefName: branch,
      headSha: headCommit,
      mergeCommitSha: null,
    })
    const prRec = prStore.register({
      spaceId: fx.space.id,
      issueKey: `${fx.repo.repoKey}#${number}`,
      repoKey: fx.repo.repoKey,
      number,
      executionId: latestExec.id,
      reviewId: rev.id,
      iterationId: iteration.id,
      worktreePath: wtPath,
      branch,
      baseBranch: integrationBranch,
      candidateCommit: headCommit,
      title: `issue #${number}`,
      body: `body #${number}`,
    }).record
    const updatedPr = prStore.update(prRec.id, next => {
      next.status = 'created'
      next.pr = { number: prNumber, url: prUrl }
      next.verification = {
        number: prNumber,
        url: prUrl,
        headSha: headCommit,
        headRefName: branch,
        baseRefName: integrationBranch,
        baseRepo: `${fx.repo.host}/${fx.repo.owner}/${fx.repo.repo}`,
        headRepo: `${fx.repo.host}/${fx.repo.owner}/${fx.repo.repo}`,
        readAt: '2026-12-25T02:00:00.000Z',
      }
    })
    return { execution: latestExec, review: roundRes.record, prRecord: updatedPr, prNumber }
  }

  return { fx, bareDir, iterationStore, reviewStore, prStore, mergeStore, iteration, mergeAdapter, localExec, registerReviewedPr }
}

test('committed worktree changes and candidate files are detected by inspectWorktreeEvidence, findSameRepoActiveIssues, and assessSharedPartCoordination', async t => {
  const fx = createUserModuleFixture(t)
  fx.takeoverMainPlan({
    mainNumber: 100,
    mainTitle: '用户模块主单',
    children: [
      { number: 101, title: '登录' },
      { number: 102, title: '重置密码' },
      { number: 103, title: '独立个人资料' },
    ],
  })
  // #101 COMMITTED change to shared session.js — worktree is clean!
  const wt101 = fx.createTicketWorktree({
    number: 101,
    branch: 'issue/101-login',
    commitFiles: {
      'src/auth/session.js': 'export function createSession(userId, opts = {}) { return { userId, token: "t-" + userId, ...opts } }\n',
      'src/auth/login.js': 'export function login(u) { return Boolean(u) }\n',
    },
  })
  // #102 also COMMITTED change to shared session.js — worktree is clean!
  const wt102 = fx.createTicketWorktree({
    number: 102,
    branch: 'issue/102-reset',
    commitFiles: {
      'src/auth/session.js': 'export function createSession(userId) { return { userId, resetAt: 1 } }\n',
    },
  })
  // #103 only touches independent file
  const wt103 = fx.createTicketWorktree({
    number: 103,
    branch: 'issue/103-profile',
    commitFiles: {
      'src/profile/bio.js': 'export function getBio() { return "ok" }\n',
    },
  })
  const ev101 = await inspectWorktreeEvidence({ worktreePath: wt101.wtPath, baseCommit: fx.baseCommit, exec: execFileAsync })
  assert.deepEqual(ev101.committedFiles, ['src/auth/login.js', 'src/auth/session.js'])
  assert.equal(ev101.dirty, false)

  fx.registerRunningExecution({ number: 101, sessionId: 'session-exec-login', worktreePath: wt101.wtPath, branch: 'issue/101-login', worktreeId: wt101.wtRecord.record.id })
  fx.registerRunningExecution({ number: 102, sessionId: 'session-exec-reset', worktreePath: wt102.wtPath, branch: 'issue/102-reset', worktreeId: wt102.wtRecord.record.id })
  fx.registerRunningExecution({ number: 103, sessionId: 'session-exec-standalone', worktreePath: wt103.wtPath, branch: 'issue/103-profile', worktreeId: wt103.wtRecord.record.id })

  const active = await findSameRepoActiveIssues({
    repoKey: fx.repo.repoKey,
    workspacePath: fx.repoPath,
    spaces: [fx.space],
    intakeStore: fx.intakeStore,
    arrangementStore: fx.arrangementStore,
    executionStore: fx.executionStore,
    worktreeStore: fx.worktreeStore,
    workRecordStore: fx.workRecordStore,
    exec: execFileAsync,
  })
  const item101 = active.items.find(i => i.number === 101)
  const item102 = active.items.find(i => i.number === 102)
  assert.deepEqual(item101.changes.committedFiles, ['src/auth/login.js', 'src/auth/session.js'])
  assert.deepEqual(item102.changes.committedFiles, ['src/auth/session.js'])

  // Undeclared committed overlap between #101 and #102 must be flagged needs-verification!
  const assessment = assessSharedPartCoordination({
    targetTickets: [
      { key: `${fx.repo.repoKey}#101`, repoKey: fx.repo.repoKey, role: 'child', executable: true, included: true, cancelled: false, coordination: [] },
      { key: `${fx.repo.repoKey}#103`, repoKey: fx.repo.repoKey, role: 'child', executable: true, included: true, cancelled: false, coordination: [] },
    ],
    activeIssues: active.items,
    allArrangements: [],
    repoKey: fx.repo.repoKey,
  })
  const overlap101 = assessment.items.find(i => i.ticketKey.endsWith('#101') && i.peerIssueKey.endsWith('#102'))
  assert.ok(overlap101, 'expected committed overlap between #101 and #102')
  assert.equal(overlap101.status, 'needs-verification')
  assert.deepEqual(overlap101.overlappingParts, ['src/auth/session.js'])
  const overlap103 = assessment.items.find(i => i.ticketKey.endsWith('#103') && i.overlappingParts.length > 0)
  assert.equal(overlap103, undefined, 'independent #103 must have zero overlappingParts')
})

test('out-of-scope / undeclared actual diff pauses overlapping merge while preserving both sides and letting independent ticket integrate', async t => {
  const scene = await setupIntegrationScene(t)
  const { fx, mergeAdapter, iterationStore, reviewStore, prStore, mergeStore, localExec, registerReviewedPr } = scene
  fx.takeoverMainPlan({
    mainNumber: 100,
    mainTitle: '用户模块主单',
    children: [
      { number: 101, title: '登录' },
      { number: 102, title: '重置密码' },
      { number: 103, title: '绑定邮箱' },
      { number: 104, title: '个人简介' },
    ],
  })
  // #101 owns src/auth/session.js (single-writer); #102 & #103 must not modify it.
  const planSync = createFakePlanSync(fx)
  await executeOwnerArrange({
    listSpaces: () => [fx.space],
    workspaceRegistry: fx.workspaceRegistry,
    intakeStore: fx.intakeStore,
    executionStore: fx.executionStore,
    arrangementStore: fx.arrangementStore,
    worktreeStore: fx.worktreeStore,
    workRecordStore: fx.workRecordStore,
    reviewStore,
    syncIssuePlan: planSync.syncIssuePlan,
    exec: localExec,
    agent: fx.ownerAgent(),
    reference: `${fx.repo.owner}/${fx.repo.repo}#100`,
    tickets: [
      {
        reference: `${fx.repo.owner}/${fx.repo.repo}#101`,
        coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: `${fx.repo.owner}/${fx.repo.repo}#101` }],
      },
      {
        reference: `${fx.repo.owner}/${fx.repo.repo}#102`,
        coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: `${fx.repo.owner}/${fx.repo.repo}#101`, doNotModify: ['src/auth/session.js'], independentWork: '先写 reset-password.js' }],
      },
      {
        reference: `${fx.repo.owner}/${fx.repo.repo}#103`,
        coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: `${fx.repo.owner}/${fx.repo.repo}#101`, doNotModify: ['src/auth/session.js'], independentWork: '先写 bind-email.js' }],
      },
      {
        reference: `${fx.repo.owner}/${fx.repo.repo}#104`,
      },
    ],
  })
  // #101 edits session.js + login.js (allowed writer)
  const wt101 = fx.createTicketWorktree({
    number: 101,
    branch: 'issue/101-login',
    commitFiles: {
      'src/auth/session.js': 'export function createSession(userId) { return { userId, v: 2 } }\n',
      'src/auth/login.js': 'export function login(u) { return Boolean(u) }\n',
    },
  })
  // #102 sneaks an edit to src/auth/session.js (violates single-writer & doNotModify!)
  const wt102 = fx.createTicketWorktree({
    number: 102,
    branch: 'issue/102-reset',
    commitFiles: {
      'src/auth/session.js': 'export function createSession(userId) { return { userId, leaked: true } }\n',
      'src/auth/reset-password.js': 'export function resetPassword(u) { return Boolean(u) }\n',
    },
  })
  // #104 edits unrelated file src/profile/bio.js (independent!)
  const wt104 = fx.createTicketWorktree({
    number: 104,
    branch: 'issue/104-profile',
    commitFiles: {
      'src/profile/bio.js': 'export function bio() { return "independent" }\n',
    },
  })
  const head101 = (await gitAsync(wt101.wtPath, ['rev-parse', 'HEAD'])).stdout.trim()
  const head102 = (await gitAsync(wt102.wtPath, ['rev-parse', 'HEAD'])).stdout.trim()
  const head104 = (await gitAsync(wt104.wtPath, ['rev-parse', 'HEAD'])).stdout.trim()

  await registerReviewedPr({ number: 101, branch: 'issue/101-login', wtPath: wt101.wtPath, headCommit: head101, changedFiles: ['src/auth/session.js', 'src/auth/login.js'] })
  await registerReviewedPr({ number: 102, branch: 'issue/102-reset', wtPath: wt102.wtPath, headCommit: head102, changedFiles: ['src/auth/session.js', 'src/auth/reset-password.js'] })
  await registerReviewedPr({ number: 104, branch: 'issue/104-profile', wtPath: wt104.wtPath, headCommit: head104, changedFiles: ['src/profile/bio.js'] })

  // #102 MUST be paused by mergeExecutionPr without touching either worktree!
  await assert.rejects(
    () => mergeExecutionPr({
      space: fx.space,
      intake: fx.intakeStore.getTakeover(parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#102`)),
      executionStore: fx.executionStore,
      reviewStore,
      iterationStore,
      prStore,
      mergeStore,
      mergeAdapter,
      arrangementStore: fx.arrangementStore,
      intakeStore: fx.intakeStore,
      worktreeStore: fx.worktreeStore,
      workRecordStore: fx.workRecordStore,
      listSpaces: () => [fx.space],
      exec: localExec,
      runIsolatedTest: runNodeCommand,
    }),
    err => {
      assert.ok(err instanceof IntegrationMergeError)
      assert.equal(err.code, 'SHARED_PART_OVERLAP_PAUSED')
      assert.ok(err.details?.overlappingFiles?.includes('src/auth/session.js'))
      assert.equal(err.details?.preserved, true)
      return true
    },
  )
  // Both sides' commits are preserved untouched!
  assert.equal((await gitAsync(wt101.wtPath, ['rev-parse', 'HEAD'])).stdout.trim(), head101)
  assert.equal((await gitAsync(wt102.wtPath, ['rev-parse', 'HEAD'])).stdout.trim(), head102)

  // Independent #104 still integrates cleanly even while #102 is paused!
  const res104 = await mergeExecutionPr({
    space: fx.space,
    intake: fx.intakeStore.getTakeover(parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#104`)),
    executionStore: fx.executionStore,
    reviewStore,
    iterationStore,
    prStore,
    mergeStore,
    mergeAdapter,
    arrangementStore: fx.arrangementStore,
    intakeStore: fx.intakeStore,
    worktreeStore: fx.worktreeStore,
    workRecordStore: fx.workRecordStore,
    listSpaces: () => [fx.space],
    exec: localExec,
    runIsolatedTest: runNodeCommand,
  })
  assert.equal(res104.merged, true)
  assert.equal(res104.settled, true)
})

test('handoff requires verified handoffCommit in receiver actual baseline; verbal done never substitutes', async t => {
  const scene = await setupIntegrationScene(t)
  const { fx, reviewStore, localExec, mergeAdapter, iterationStore, prStore, mergeStore, registerReviewedPr } = scene
  fx.takeoverMainPlan({
    mainNumber: 100,
    mainTitle: '用户模块主单',
    children: [
      { number: 101, title: '登录' },
      { number: 102, title: '重置密码' },
    ],
  })
  const wt101 = fx.createTicketWorktree({
    number: 101,
    branch: 'issue/101-login',
    commitFiles: {
      'src/auth/session.js': 'export function createSession(userId, meta = {}) { return { userId, meta } }\n',
    },
  })
  const commit101 = (await gitAsync(wt101.wtPath, ['rev-parse', 'HEAD'])).stdout.trim()
  const exec101 = fx.registerRunningExecution({ number: 101, sessionId: 'session-exec-login', worktreePath: wt101.wtPath, branch: 'issue/101-login', worktreeId: wt101.wtRecord.record.id })
  // #101 finished and settled
  fx.executionStore.update(exec101.id, next => {
    next.status = 'settled'
    next.deliveries = [{ id: 'd-101', sessionId: 'session-exec-login', requestedAt: '2026-12-25T01:00:00.000Z', acceptedAt: '2026-12-25T01:00:01.000Z', userSeq: 1, turn: 1, endSeq: 2, endKind: 'completed', endError: null, status: 'observed', error: null }]
  })
  if (fx.executionStore.getById(exec101.id)?.seats?.at(-1)?.status === 'held') {
    fx.executionStore.releaseSeat(exec101.id, { reason: 'settled' })
  }

  // #102 worktree starts from old baseCommit (does NOT contain commit101!)
  const wt102 = fx.createTicketWorktree({
    number: 102,
    branch: 'issue/102-reset',
    commitFiles: {
      'src/auth/reset-password.js': 'export function resetPassword(userId) { return { ok: true, userId } }\n',
    },
  })
  const planSync = createFakePlanSync(fx)
  // Initial assignment: #101 writes session.js
  await executeOwnerArrange({
    listSpaces: () => [fx.space],
    workspaceRegistry: fx.workspaceRegistry,
    intakeStore: fx.intakeStore,
    executionStore: fx.executionStore,
    arrangementStore: fx.arrangementStore,
    worktreeStore: fx.worktreeStore,
    workRecordStore: fx.workRecordStore,
    reviewStore,
    syncIssuePlan: planSync.syncIssuePlan,
    exec: localExec,
    agent: fx.ownerAgent(),
    reference: `${fx.repo.owner}/${fx.repo.repo}#100`,
    tickets: [{
      reference: `${fx.repo.owner}/${fx.repo.repo}#101`,
      coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: `${fx.repo.owner}/${fx.repo.repo}#101`, contract: 'createSession(userId, meta)' }],
    }],
  })
  // Even if #101's plan comment says "done", owner hands off explicitly with handoffCommit = commit101
  const arr = await executeOwnerArrange({
    listSpaces: () => [fx.space],
    workspaceRegistry: fx.workspaceRegistry,
    intakeStore: fx.intakeStore,
    executionStore: fx.executionStore,
    arrangementStore: fx.arrangementStore,
    worktreeStore: fx.worktreeStore,
    workRecordStore: fx.workRecordStore,
    reviewStore,
    syncIssuePlan: planSync.syncIssuePlan,
    exec: localExec,
    agent: fx.ownerAgent(),
    reference: `${fx.repo.owner}/${fx.repo.repo}#100`,
    tickets: [
      {
        reference: `${fx.repo.owner}/${fx.repo.repo}#101`,
        coordination: [{
          part: 'src/auth/session.js',
          mode: 'single-writer',
          writer: `${fx.repo.owner}/${fx.repo.repo}#102`,
          doNotModify: ['src/auth/session.js'],
          contract: 'createSession(userId, meta)',
        }],
      },
      {
        reference: `${fx.repo.owner}/${fx.repo.repo}#102`,
        coordination: [{
          part: 'src/auth/session.js',
          mode: 'single-writer',
          writer: `${fx.repo.owner}/${fx.repo.repo}#102`,
          handoffFrom: `${fx.repo.owner}/${fx.repo.repo}#101`,
          handoffCommit: commit101,
          contract: 'createSession(userId, meta)',
        }],
      },
    ],
  })
  assert.equal(arr.handoffs[0].handoffCommit, commit101)
  const reqs = requiredHandoffCommitsForTicket({
    ticketKey: `${fx.repo.repoKey}#102`,
    allArrangements: fx.arrangementStore.list(),
    repoKey: fx.repo.repoKey,
  })
  assert.equal(reqs.length, 1)
  assert.equal(reqs[0].commit, commit101)

  // Receiver #102 baseline does NOT contain commit101 -> verifyHandoffBaseline MUST fail!
  const missingCheck = await verifyHandoffBaseline({
    ticketKey: `${fx.repo.repoKey}#102`,
    allArrangements: fx.arrangementStore.list(),
    worktreePath: wt102.wtPath,
    repoKey: fx.repo.repoKey,
    exec: localExec,
  })
  assert.equal(missingCheck.ok, false)
  assert.equal(missingCheck.code, 'HANDOFF_BASELINE_MISSING_COMMIT')
  assert.equal(missingCheck.missing[0].commit, commit101)

  // Real dispatchIssueExecution MUST block receiver #102 before prompting when HEAD lacks commit101,
  // and release the held seat cleanly.
  const intake102 = fx.intakeStore.getTakeover(parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#102`))
  const ws102 = { id: 'ws-wt-102', path: wt102.wtPath, title: 'wt-102', sessionIds: ['session-exec-reset'] }
  const dispatchRegistry = {
    get: id => (id === ws102.id ? ws102 : fx.workspaceRegistry.get(id)),
    list: () => [fx.workspace, ws102],
    create: async opts => { ws102.path = opts.path; return ws102 },
    addSession: async () => ws102,
  }
  let promptCalled = false
  await assert.rejects(
    () => dispatchIssueExecution({
      space: fx.space,
      intake: intake102,
      slot: { status: 'granted', slotId: 'slot-102-dispatch', spaceId: fx.space.id, issueKey: `${fx.repo.repoKey}#102` },
      intakeStore: fx.intakeStore,
      worktreeStore: fx.worktreeStore,
      executionStore: fx.executionStore,
      arrangementStore: fx.arrangementStore,
      workRecordStore: fx.workRecordStore,
      workspaceRegistry: dispatchRegistry,
      sessionController: {
        create: async () => ({ sessionId: 'session-exec-reset', header: { id: 'session-exec-reset', cwd: wt102.wtPath } }),
        createSession: async () => ({ sessionId: 'session-exec-reset' }),
        prompt: async () => { promptCalled = true; return { ok: true } },
        readEvents: async () => [],
      },
      agents: { get: () => ({ status: 'idle', session: { id: 'session-exec-reset', header: { id: 'session-exec-reset', cwd: wt102.wtPath } } }) },
      originalSessionId: null,
      deliveryId: 'd-102-baseline-check',
      instruction: 'continue reset password',
      prepareWorktree: async () => ({ record: wt102.wtRecord.record, reused: true }),
    }),
    err => err.code === 'HANDOFF_BASELINE_MISSING_COMMIT',
  )
  assert.equal(promptCalled, false, 'prompt must never fire when handoff baseline commit is missing')
  const exec102After = fx.executionStore.getByIssue(fx.repo.repoKey, 102)
  assert.equal(exec102After.seats.at(-1)?.status, 'released')

  // Merging #102 before pulling commit101 MUST also fail with HANDOFF_BASELINE_MISSING_COMMIT!
  const staleHead102 = (await gitAsync(wt102.wtPath, ['rev-parse', 'HEAD'])).stdout.trim()
  await registerReviewedPr({ number: 102, branch: 'issue/102-reset', wtPath: wt102.wtPath, headCommit: staleHead102, changedFiles: ['src/auth/reset-password.js'] })
  await assert.rejects(
    () => mergeExecutionPr({
      space: fx.space,
      intake: fx.intakeStore.getTakeover(parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#102`)),
      executionStore: fx.executionStore,
      reviewStore,
      iterationStore,
      prStore,
      mergeStore,
      mergeAdapter,
      arrangementStore: fx.arrangementStore,
      intakeStore: fx.intakeStore,
      worktreeStore: fx.worktreeStore,
      workRecordStore: fx.workRecordStore,
      listSpaces: () => [fx.space],
      exec: localExec,
      runIsolatedTest: runNodeCommand,
    }),
    err => err instanceof IntegrationMergeError && err.code === 'HANDOFF_BASELINE_MISSING_COMMIT',
  )

  // Now #102 actually merges commit101 into its branch -> verifyHandoffBaseline PASSES!
  await gitAsync(wt102.wtPath, ['merge', '--no-ff', '--no-edit', commit101])
  const okCheck = await verifyHandoffBaseline({
    ticketKey: `${fx.repo.repoKey}#102`,
    allArrangements: fx.arrangementStore.list(),
    worktreePath: wt102.wtPath,
    repoKey: fx.repo.repoKey,
    exec: localExec,
  })
  assert.equal(okCheck.ok, true)
  assert.equal(okCheck.missing.length, 0)
})

test('conflict-free Git trial merge auto-reruns coordinated tickets verified review tests without crossRequirementTests bypass, fails closed on missing evidence, and keeps independent ticket reused', async t => {
  const scene = await setupIntegrationScene(t)
  const { fx, bareDir, mergeAdapter, iterationStore, reviewStore, prStore, mergeStore, localExec, registerReviewedPr } = scene
  fx.takeoverMainPlan({
    mainNumber: 100,
    mainTitle: '用户模块主单',
    children: [
      { number: 101, title: '用户模块汇总', extra: { role: 'summary', summary: true } },
      { number: 102, title: '登录' },
      { number: 103, title: '绑定邮箱' },
      { number: 104, title: '个人简介（独立）' },
    ],
  })
  // Wire #102/#103/#104 as children of summary #101 so organizeOwnerIntegration can integrate them directly.
  const rootRec = fx.intakeStore.getTakeover(parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#100`))
  const updatedPlan = structuredClone(rootRec.plan)
  for (const item of updatedPlan.items) {
    if ([102, 103, 104].includes(item.number)) item.parentKey = `${fx.repo.repoKey}#101`
  }
  fx.intakeStore.takeOverPlan({
    space: fx.space,
    rootRef: parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#100`),
    rootIssue: makeIssue(fx.repo, 100, '用户模块主单').issue,
    plan: updatedPlan,
    included: updatedPlan.items.filter(i => i.number !== 100).map(item => ({
      ref: parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#${item.number}`),
      issue: makeIssue(fx.repo, item.number, item.title).issue,
      item,
    })),
    sessionId: 'session-manager-a',
    startRequested: true,
  })
  const summaryRec = fx.intakeStore.getTakeover(parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#101`))
  const planSync = createFakePlanSync(fx)
  // Coordinate #102 (login, writer of src/auth/session.js) and #103 (bind-email, disjoint file consumer referencing src/auth/session.js).
  // #104 (profile bio) has NO coordination relation and NO file overlap.
  await executeOwnerArrange({
    listSpaces: () => [fx.space],
    workspaceRegistry: fx.workspaceRegistry,
    intakeStore: fx.intakeStore,
    executionStore: fx.executionStore,
    arrangementStore: fx.arrangementStore,
    worktreeStore: fx.worktreeStore,
    workRecordStore: fx.workRecordStore,
    reviewStore,
    syncIssuePlan: planSync.syncIssuePlan,
    exec: localExec,
    agent: fx.ownerAgent(),
    reference: `${fx.repo.owner}/${fx.repo.repo}#100`,
    tickets: [
      {
        reference: `${fx.repo.owner}/${fx.repo.repo}#102`,
        coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: `${fx.repo.owner}/${fx.repo.repo}#102`, contract: 'createSession(userId) -> { userId, sessionId }' }],
      },
      {
        reference: `${fx.repo.owner}/${fx.repo.repo}#103`,
        coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: `${fx.repo.owner}/${fx.repo.repo}#102`, doNotModify: ['src/auth/session.js'], independentWork: '先写 bind-email.js', contract: 'createSession(userId) -> { userId, sessionId }' }],
      },
      {
        reference: `${fx.repo.owner}/${fx.repo.repo}#104`,
      },
    ],
  })

  // #102 edits session.js + login.js: changes createSession return shape from { userId } to { userId, active: true } (no sessionId).
  const wt102 = fx.createTicketWorktree({
    number: 102,
    branch: 'issue/102-login',
    commitFiles: {
      'src/auth/session.js': 'export function createSession(userId) { return { userId, active: true } }\n',
      'src/auth/login.js': 'import { createSession } from "./session.js"\nexport function login(u) { return createSession(u) }\n',
    },
  })
  const head102 = (await gitAsync(wt102.wtPath, ['rev-parse', 'HEAD'])).stdout.trim()
  const loginTestCmd = 'node --input-type=module -e "import { login } from \'./src/auth/login.js\'; const l = login(\'u1\'); if (!l.active) process.exit(1)"'
  await registerReviewedPr({ number: 102, branch: 'issue/102-login', wtPath: wt102.wtPath, headCommit: head102, tests: [{ command: loginTestCmd, exitCode: 0 }], changedFiles: ['src/auth/session.js', 'src/auth/login.js'] })

  // #103 modifies a DIFFERENT file (src/auth/bind-email.js) -> ZERO git merge conflict!
  // On #103's own base branch, createSession returns { userId } (no active flag), so #103's own review test PASSES in isolation.
  // After trial merge with #102, createSession returns { userId, active: true } and #103's own verified test FAILS!
  const wt103Bad = fx.createTicketWorktree({
    number: 103,
    branch: 'issue/103-email-bad',
    commitFiles: {
      'src/auth/bind-email.js': 'import { createSession } from "./session.js"\nexport function bindEmail(u, email) { const s = createSession(u); return { ...s, email, ok: s.active === undefined || s.emailVerified === true } }\n',
    },
  })
  const head103Bad = (await gitAsync(wt103Bad.wtPath, ['rev-parse', 'HEAD'])).stdout.trim()
  const emailTestCmd = 'node --input-type=module -e "import { bindEmail } from \'./src/auth/bind-email.js\'; const b = bindEmail(\'u1\', \'a@b.c\'); if (!b.ok) process.exit(1)"'
  // Confirm #103's review test genuinely passes on its own isolated base before merging with #102.
  await runNodeCommand(emailTestCmd, { cwd: wt103Bad.wtPath })
  await registerReviewedPr({ number: 103, branch: 'issue/103-email-bad', wtPath: wt103Bad.wtPath, headCommit: head103Bad, tests: [{ command: emailTestCmd, exitCode: 0 }], changedFiles: ['src/auth/bind-email.js'] })

  // #104 touches a completely unrelated file with no coordination relation.
  const wt104 = fx.createTicketWorktree({
    number: 104,
    branch: 'issue/104-bio',
    commitFiles: { 'src/profile/bio.js': 'export function bio() { return "independent" }\n' },
  })
  const head104 = (await gitAsync(wt104.wtPath, ['rev-parse', 'HEAD'])).stdout.trim()
  const bioTestCmd = 'node --input-type=module -e "import { bio } from \'./src/profile/bio.js\'; if (bio() !== \'independent\') process.exit(1)"'
  await registerReviewedPr({ number: 104, branch: 'issue/104-bio', wtPath: wt104.wtPath, headCommit: head104, tests: [{ command: bioTestCmd, exitCode: 0 }], changedFiles: ['src/profile/bio.js'] })

  const authority = {
    kind: 'repo-owner',
    ownerId: fx.space.repo.owner.id,
    ownerSessionId: 'session-owner-1',
    repoKey: fx.repo.repoKey,
    repo: fx.space.repo,
    managerSessionId: 'session-manager-a',
    managerState: 'idle',
    verifiedAt: '2026-12-26T00:00:00.000Z',
  }

  // First organizeOwnerIntegration call WITHOUT any crossRequirementTests param:
  // - #102 merges first
  // - #103 has ZERO git conflict, yet auto-triggers cross-requirement trial merge via coordination relation -> FAILS CHECK_RERUN_FAILED!
  // - #104 is completely independent -> merges cleanly by reusing its review test evidence (zero trial merge)!
  const badReport = await organizeOwnerIntegration({
    space: fx.space,
    summaryIntake: summaryRec,
    candidates: [`${fx.repo.owner}/${fx.repo.repo}#102`, `${fx.repo.owner}/${fx.repo.repo}#103`, `${fx.repo.owner}/${fx.repo.repo}#104`],
    authority,
    intakeStore: fx.intakeStore,
    executionStore: fx.executionStore,
    reviewStore,
    iterationStore,
    prStore,
    mergeStore,
    mergeAdapter,
    arrangementStore: fx.arrangementStore,
    worktreeStore: fx.worktreeStore,
    workRecordStore: fx.workRecordStore,
    listSpaces: () => [fx.space],
    exec: localExec,
    runIsolatedTest: runNodeCommand,
  })
  assert.equal(badReport.stopped, null)
  assert.deepEqual(badReport.integrated.map(item => item.number), [102, 104])
  const bioEntry = badReport.integrated.find(item => item.number === 104)
  assert.equal(bioEntry.checks.rerun.length, 0, 'independent ticket must not trigger cross-requirement rerun')
  assert.equal(bioEntry.checks.reused.length, 1, 'independent ticket must reuse its own review evidence')
  assert.equal(badReport.refused.length, 1)
  assert.equal(badReport.refused[0].number, 103)
  assert.equal(badReport.refused[0].code, 'CHECK_RERUN_FAILED')
  assert.equal(badReport.refused[0].details?.kind, 'cross-requirement')
  const tipAfterBad = (await gitAsync(bareDir, ['rev-parse', `refs/heads/${scene.iteration.branch}`])).stdout.trim()

  // Fix #103 and re-run mergeExecutionPr WITHOUT crossRequirementTests ->
  // auto-reruns BOTH #103's verified review test AND #102's verified review test on trial merge!
  fs.writeFileSync(path.join(wt103Bad.wtPath, 'src/auth/bind-email.js'), 'import { createSession } from "./session.js"\nexport function bindEmail(u, email) { const s = createSession(u); return { ...s, email, ok: s.active === true } }\n')
  await gitAsync(wt103Bad.wtPath, ['add', '.'])
  await gitAsync(wt103Bad.wtPath, ['commit', '-m', 'fix bindEmail for active session contract'])
  const head103Good = (await gitAsync(wt103Bad.wtPath, ['rev-parse', 'HEAD'])).stdout.trim()
  await registerReviewedPr({ number: 103, branch: 'issue/103-email-bad', wtPath: wt103Bad.wtPath, headCommit: head103Good, tests: [{ command: emailTestCmd, exitCode: 0 }], changedFiles: ['src/auth/bind-email.js'] })

  // If the related prior merged ticket's review record is corrupted/missing matching candidate, merge MUST fail closed with EVIDENCE_GAP!
  const merge102 = mergeStore.listByIteration(scene.iteration.id).find(m => m.number === 102)
  const missingReviewStore = {
    getByExecution: id => reviewStore.getByExecution(id),
    getById: id => (id === merge102.reviewId ? null : reviewStore.getById(id)),
    list: () => reviewStore.list(),
  }
  await assert.rejects(
    () => mergeExecutionPr({
      space: fx.space,
      intake: fx.intakeStore.getTakeover(parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#103`)),
      executionStore: fx.executionStore,
      reviewStore: missingReviewStore,
      iterationStore,
      prStore,
      mergeStore,
      mergeAdapter,
      arrangementStore: fx.arrangementStore,
      intakeStore: fx.intakeStore,
      worktreeStore: fx.worktreeStore,
      workRecordStore: fx.workRecordStore,
      listSpaces: () => [fx.space],
      exec: localExec,
      runIsolatedTest: runNodeCommand,
    }),
    err => err instanceof IntegrationMergeError && err.code === 'EVIDENCE_GAP',
  )
  assert.equal((await gitAsync(bareDir, ['rev-parse', `refs/heads/${scene.iteration.branch}`])).stdout.trim(), tipAfterBad)

  // Now with intact reviewStore, both #103's test and #102's test run on trial merge and pass with linked provenance!
  const merged103 = await mergeExecutionPr({
    space: fx.space,
    intake: fx.intakeStore.getTakeover(parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#103`)),
    executionStore: fx.executionStore,
    reviewStore,
    iterationStore,
    prStore,
    mergeStore,
    mergeAdapter,
    arrangementStore: fx.arrangementStore,
    intakeStore: fx.intakeStore,
    worktreeStore: fx.worktreeStore,
    workRecordStore: fx.workRecordStore,
    listSpaces: () => [fx.space],
    exec: localExec,
    runIsolatedTest: runNodeCommand,
  })
  assert.equal(merged103.merged, true)
  assert.equal(merged103.reverify.affectedBy.length, 0, 'files are disjoint')
  assert.equal(merged103.reverify.relatedBy.length, 1, 'coordination relation links #103 to #102')
  assert.equal(merged103.reverify.relatedBy[0].issueKey, `${fx.repo.repoKey}#102`)
  assert.equal(merged103.reverify.relatedBy[0].candidateCommit, head102)
  assert.equal(merged103.reverify.rerun.length, 2, 'must rerun both current (#103) and related (#102) verified review tests')
  const ownRun = merged103.reverify.rerun.find(item => item.sourceIssueKey === `${fx.repo.repoKey}#103`)
  const peerRun = merged103.reverify.rerun.find(item => item.sourceIssueKey === `${fx.repo.repoKey}#102`)
  assert.ok(ownRun && peerRun)
  assert.equal(ownRun.exitCode, 0)
  assert.equal(ownRun.candidateCommit, head103Good)
  assert.equal(peerRun.exitCode, 0)
  assert.equal(peerRun.candidateCommit, head103Good)
  assert.equal(peerRun.relatedCandidateCommit, head102)
  assert.equal(peerRun.sourceIssueUrl, `https://github.com/${fx.repo.owner}/${fx.repo.repo}/issues/102`)
})

test('interleaved login + reset + email scenario recovers after missed reminders, executor switch, and manager handover; permission denial blocks verbal conclusion', async t => {
  const fx = createUserModuleFixture(t)
  fx.takeoverMainPlan({
    mainNumber: 100,
    mainTitle: '用户模块主单：登录 + 扩围',
    children: [
      { number: 101, title: '登录' },
      { number: 102, title: '重置密码' },
      { number: 103, title: '绑定邮箱' },
    ],
  })
  const wt101 = fx.createTicketWorktree({ number: 101, branch: 'issue/101-login', files: { 'src/auth/login.js': 'export const login = () => true\n' } })
  const exec101 = fx.registerRunningExecution({ number: 101, sessionId: 'session-exec-login', worktreePath: wt101.wtPath, branch: 'issue/101-login', worktreeId: wt101.wtRecord.record.id })
  const planSync = createFakePlanSync(fx, { denyTicket: 103 })

  // Denied plan write on #103 must fail closed and leave arrangement unchanged.
  await assert.rejects(
    () => executeOwnerArrange({
      listSpaces: () => [fx.space],
      workspaceRegistry: fx.workspaceRegistry,
      intakeStore: fx.intakeStore,
      executionStore: fx.executionStore,
      arrangementStore: fx.arrangementStore,
      worktreeStore: fx.worktreeStore,
      workRecordStore: fx.workRecordStore,
      syncIssuePlan: planSync.syncIssuePlan,
      exec: execFileAsync,
      agent: fx.ownerAgent(),
      reference: `${fx.repo.owner}/${fx.repo.repo}#100`,
      tickets: [{
        reference: `${fx.repo.owner}/${fx.repo.repo}#103`,
        coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: `${fx.repo.owner}/${fx.repo.repo}#103` }],
      }],
    }),
    err => err.code === 'PLAN_COMMENT_FORBIDDEN',
  )
  assert.equal(fx.arrangementStore.getByRoot(`${fx.repo.repoKey}#100`), null)

  // Now arrange #101 as single writer and #102 referencing #101.
  await executeOwnerArrange({
    listSpaces: () => [fx.space],
    workspaceRegistry: fx.workspaceRegistry,
    intakeStore: fx.intakeStore,
    executionStore: fx.executionStore,
    arrangementStore: fx.arrangementStore,
    worktreeStore: fx.worktreeStore,
    workRecordStore: fx.workRecordStore,
    syncIssuePlan: planSync.syncIssuePlan,
    exec: execFileAsync,
    agent: fx.ownerAgent(),
    reference: `${fx.repo.owner}/${fx.repo.repo}#100`,
    tickets: [
      { reference: `${fx.repo.owner}/${fx.repo.repo}#101`, coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: `${fx.repo.owner}/${fx.repo.repo}#101` }] },
      { reference: `${fx.repo.owner}/${fx.repo.repo}#102`, coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: `${fx.repo.owner}/${fx.repo.repo}#101`, doNotModify: ['src/auth/session.js'], independentWork: '先写 reset-password.js' }] },
    ],
  })

  // Manager handover: session-manager-a -> session-manager-b.
  const managerHandoverStore = openManagerHandoverStore(path.join(fx.stateDir, 'manager-handovers.json'))
  const wsWithV2 = {
    ...fx.workspace,
    sessionIds: [...fx.workspace.sessionIds, 'session-exec-login-v2'],
  }
  const registryWithV2 = {
    get: id => id === wsWithV2.id ? { ...wsWithV2, sessionIds: [...wsWithV2.sessionIds] } : undefined,
    list: () => [{ ...wsWithV2, sessionIds: [...wsWithV2.sessionIds] }],
  }
  const injected = []
  const liveSessions = new Set(['session-exec-login-v2', 'session-manager-b'])
  const ctx = {
    get(name) {
      if (name === 'workspaceRegistry') return registryWithV2
      if (name === 'agents') return { get: id => (liveSessions.has(id) ? { status: 'idle', session: { id, header: { id, cwd: id === 'session-exec-login-v2' ? wt101.wtPath : fx.repoPath } }, inject: payload => { injected.push({ to: id, payload }) } } : undefined) }
      return null
    },
  }
  const coordSvc = createIssueCoordinationService({
    ctx,
    stateDir: fx.stateDir,
    store: fx.hiveStore,
    intakeStore: fx.intakeStore,
    executionStore: fx.executionStore,
    workRecordStore: fx.workRecordStore,
    managerHandoverStore,
    canDeliver: () => true,
  })
  // Missed reminder queued while executor was switching from session-exec-login -> session-exec-login-v2.
  await coordSvc.notifyLocalPlanChange({
    spaceId: fx.space.id,
    issueKey: `${fx.repo.repoKey}#101`,
    commentId: '991',
    commentUrl: `https://github.com/${fx.repo.owner}/${fx.repo.repo}/issues/101#issuecomment-991`,
    planDigest: 'digest-v2',
    divisionFingerprint: 'div-v2',
    divisionChanged: true,
  })
  assert.equal(injected.length, 0, 'old offline session must not receive delivery')
  const staleCheck = coordSvc.recheckBeforeAction({ spaceId: fx.space.id, issueKey: `${fx.repo.repoKey}#101`, expectedPlanDigest: 'digest-v1' })
  assert.equal(staleCheck.stale, true)
  assert.equal(staleCheck.missedCount, 1)

  // Switch executor session to session-exec-login-v2 and retry -> delivered to new active session!
  fx.executionStore.update(exec101.id, next => {
    next.sessionId = 'session-exec-login-v2'
    next.sessions.push({ sessionId: 'session-exec-login-v2', replaces: 'session-exec-login', reason: 'handover', at: '2026-12-26T00:00:00.000Z' })
  })
  await coordSvc.retry()
  assert.equal(injected.length, 1)
  assert.equal(injected[0].to, 'session-exec-login-v2')
  // Pointer-only payload never embeds raw business instructions.
  assert.equal(JSON.stringify(injected[0].payload).includes('digest-v2'), true)

  // Verify manager handover ledger: retired session-manager-a must never receive new escalations;
  // session-manager-b receives them instead.
  managerHandoverStore.ensureBaseline({ spaceId: fx.space.id, sessionId: 'session-manager-a' })
  const pendingHo = managerHandoverStore.begin({
    spaceId: fx.space.id,
    fromSessionId: 'session-manager-a',
    targetSessionId: 'session-manager-b',
    reason: 'rotation',
  })
  managerHandoverStore.commit({ spaceId: fx.space.id, id: pendingHo.id, sync: 'synced' })
  fx.hiveStore.setManagerSession?.({ spaceId: fx.space.id, sessionId: 'session-manager-b' })
  // Update registry to include session-manager-b so role target verification succeeds.
  const regWithManagerB = {
    get: id => id === wsWithV2.id ? { ...wsWithV2, sessionIds: [...wsWithV2.sessionIds, 'session-manager-b'] } : undefined,
    list: () => [{ ...wsWithV2, sessionIds: [...wsWithV2.sessionIds, 'session-manager-b'] }],
  }
  const managerTarget = resolveRoleTarget({
    store: fx.hiveStore,
    intakeStore: fx.intakeStore,
    executionStore: fx.executionStore,
    managerHandoverStore,
    workspaceRegistry: regWithManagerB,
    spaceId: fx.space.id,
    role: 'manager',
  })
  assert.equal(managerTarget.ok, true)
  assert.equal(managerTarget.sessionId, 'session-manager-b', 'retired session-manager-a must not receive escalations after handover')
  const savedArr = fx.arrangementStore.getByRoot(`${fx.repo.repoKey}#100`)
  assert.equal(savedArr.tickets.find(item => item.key.endsWith('#101')).coordination[0].writer, `${fx.repo.repoKey}#101`)
  assert.equal(savedArr.tickets.find(item => item.key.endsWith('#102')).coordination[0].doNotModify[0], 'src/auth/session.js')
})

test('organizeOwnerIntegration pauses overlapping ticket without stopping independent ticket in the same batch', async t => {
  const scene = await setupIntegrationScene(t)
  const { fx, mergeAdapter, iterationStore, reviewStore, prStore, mergeStore, localExec, registerReviewedPr } = scene
  fx.takeoverMainPlan({
    mainNumber: 100,
    mainTitle: '用户模块主单',
    children: [
      { number: 101, title: '用户模块汇总', extra: { role: 'summary', summary: true } },
      { number: 102, title: '重置密码（越界改共享）', extra: { parentKey: `${fx.repo.repoKey}#101` } },
      { number: 103, title: '独立文档/简介', extra: { parentKey: `${fx.repo.repoKey}#101` } },
      { number: 104, title: '登录（持共享写权）', extra: { parentKey: `${fx.repo.repoKey}#101` } },
    ],
  })
  // Fix direct parent links in plan items so resolveSummaryIntegrationScope sees #102/#103/#104 under #101.
  const rootRec = fx.intakeStore.getTakeover(parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#100`))
  const updatedPlan = structuredClone(rootRec.plan)
  for (const item of updatedPlan.items) {
    if ([102, 103, 104].includes(item.number)) item.parentKey = `${fx.repo.repoKey}#101`
  }
  fx.intakeStore.takeOverPlan({
    space: fx.space,
    rootRef: parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#100`),
    rootIssue: makeIssue(fx.repo, 100, '用户模块主单').issue,
    plan: updatedPlan,
    included: updatedPlan.items.filter(i => i.number !== 100).map(item => ({
      ref: parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#${item.number}`),
      issue: makeIssue(fx.repo, item.number, item.title).issue,
      item,
    })),
    sessionId: 'session-manager-a',
    startRequested: true,
  })
  // Also mark #101 takeover record as summary with parentKey = #100
  const summaryRec = fx.intakeStore.getTakeover(parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#101`))
  const planSync = createFakePlanSync(fx)
  await executeOwnerArrange({
    listSpaces: () => [fx.space],
    workspaceRegistry: fx.workspaceRegistry,
    intakeStore: fx.intakeStore,
    executionStore: fx.executionStore,
    arrangementStore: fx.arrangementStore,
    worktreeStore: fx.worktreeStore,
    workRecordStore: fx.workRecordStore,
    reviewStore,
    syncIssuePlan: planSync.syncIssuePlan,
    exec: localExec,
    agent: fx.ownerAgent(),
    reference: `${fx.repo.owner}/${fx.repo.repo}#100`,
    tickets: [
      { reference: `${fx.repo.owner}/${fx.repo.repo}#104`, coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: `${fx.repo.owner}/${fx.repo.repo}#104` }] },
      { reference: `${fx.repo.owner}/${fx.repo.repo}#102`, coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: `${fx.repo.owner}/${fx.repo.repo}#104`, doNotModify: ['src/auth/session.js'], independentWork: '先写独立逻辑' }] },
      { reference: `${fx.repo.owner}/${fx.repo.repo}#103` },
    ],
  })
  const wt102 = fx.createTicketWorktree({
    number: 102,
    branch: 'issue/102-reset',
    commitFiles: { 'src/auth/session.js': 'export const bad = true\n' },
  })
  const wt103 = fx.createTicketWorktree({
    number: 103,
    branch: 'issue/103-bio',
    commitFiles: { 'src/profile/bio.js': 'export const bio = "clean"\n' },
  })
  const head102 = (await gitAsync(wt102.wtPath, ['rev-parse', 'HEAD'])).stdout.trim()
  const head103 = (await gitAsync(wt103.wtPath, ['rev-parse', 'HEAD'])).stdout.trim()
  await registerReviewedPr({ number: 102, branch: 'issue/102-reset', wtPath: wt102.wtPath, headCommit: head102, changedFiles: ['src/auth/session.js'] })
  await registerReviewedPr({ number: 103, branch: 'issue/103-bio', wtPath: wt103.wtPath, headCommit: head103, changedFiles: ['src/profile/bio.js'] })

  const report = await organizeOwnerIntegration({
    space: fx.space,
    summaryIntake: summaryRec,
    candidates: [`${fx.repo.owner}/${fx.repo.repo}#102`, `${fx.repo.owner}/${fx.repo.repo}#103`],
    authority: {
      kind: 'repo-owner',
      ownerId: fx.space.repo.owner.id,
      ownerSessionId: 'session-owner-1',
      repoKey: fx.repo.repoKey,
      repo: fx.space.repo,
      managerSessionId: 'session-manager-a',
      managerState: 'idle',
      verifiedAt: '2026-12-26T00:00:00.000Z',
    },
    intakeStore: fx.intakeStore,
    executionStore: fx.executionStore,
    reviewStore,
    iterationStore,
    prStore,
    mergeStore,
    mergeAdapter,
    arrangementStore: fx.arrangementStore,
    worktreeStore: fx.worktreeStore,
    workRecordStore: fx.workRecordStore,
    listSpaces: () => [fx.space],
    runIsolatedTest: runNodeCommand,
    exec: localExec,
  })
  assert.equal(report.stopped, null, 'ticket-scoped overlap refusal must not stop unrelated tickets')
  assert.equal(report.refused.length, 1)
  assert.equal(report.refused[0].number, 102)
  assert.equal(report.refused[0].code, 'SHARED_PART_OVERLAP_PAUSED')
  assert.equal(report.refused[0].details?.preserved, true)
  assert.equal(report.integrated.length, 1)
  assert.equal(report.integrated[0].number, 103)
  assert.equal(report.integrated[0].status, 'merged')
})

test('real executeSyncIssuePlan persists handoffCommit and contract on single issue plan comment via fake gh', async t => {
  const fx = createUserModuleFixture(t)
  fx.takeoverMainPlan({
    mainNumber: 100,
    mainTitle: '用户模块主单',
    children: [
      { number: 101, title: '登录' },
      { number: 102, title: '重置密码' },
    ],
  })
  const wt101 = fx.createTicketWorktree({
    number: 101,
    branch: 'issue/101-login',
    commitFiles: { 'src/auth/session.js': 'export function createSession(id) { return { id } }\n' },
  })
  const commit101 = (await gitAsync(wt101.wtPath, ['rev-parse', 'HEAD'])).stdout.trim()
  const exec101 = fx.registerRunningExecution({ number: 101, sessionId: 'session-exec-login', worktreePath: wt101.wtPath, branch: 'issue/101-login', worktreeId: wt101.wtRecord.record.id })
  fx.executionStore.update(exec101.id, next => {
    next.status = 'settled'
    next.deliveries = [{ id: 'd-101', sessionId: 'session-exec-login', requestedAt: '2026-12-25T01:00:00.000Z', acceptedAt: '2026-12-25T01:00:01.000Z', userSeq: 1, turn: 1, endSeq: 2, endKind: 'completed', endError: null, status: 'observed', error: null }]
  })
  if (fx.executionStore.getById(exec101.id)?.seats?.at(-1)?.status === 'held') {
    fx.executionStore.releaseSeat(exec101.id, { reason: 'settled' })
  }

  const gh = makeGitHub({ viewer: 'fixture-bot' })
  gh.addRepo(`${fx.repo.owner}/${fx.repo.repo}`)
  gh.addIssue(parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#101`), { title: '登录', body: '完成登录。' })
  gh.addIssue(parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#102`), { title: '重置密码', body: '完成重置密码。' })
  const ghExecWithPatch = async (cmd, args = [], opts) => {
    if (cmd === 'gh' && args[0] === 'api' && args.includes('PATCH')) {
      const endpoint = String(args.find(v => v.startsWith('repos/')) ?? '')
      const m = /^repos\/([^/]+\/[^/]+)\/issues\/comments\/(\d+)$/.exec(endpoint)
      if (!m) throw Object.assign(new Error('unexpected PATCH endpoint: ' + endpoint), { code: 9 })
      const commentId = Number(m[2])
      const payload = JSON.parse(fs.readFileSync(args[args.indexOf('--input') + 1], 'utf8'))
      for (const issue of gh.issues.values()) {
        const target = issue.comments.find(c => c.id === commentId)
        if (target) {
          target.body = payload.body
          return { stdout: JSON.stringify(gh.restComment(target)) }
        }
      }
      throw Object.assign(new Error('comment not found: ' + commentId), { code: 4 })
    }
    return gh.exec(cmd, args, opts)
  }
  const syncIssuePlan = args => executeSyncIssuePlan({
    reference: args.reference,
    action: args.action,
    expectedCommentDigest: args.expectedCommentDigest,
    basePlan: args.basePlan,
    plan: args.plan,
    record: args.record,
    listSpaces: () => [fx.space],
    workspaceRegistry: fx.workspaceRegistry,
    intakeStore: fx.intakeStore,
    executionStore: fx.executionStore,
    workStore: fx.workRecordStore,
    exec: ghExecWithPatch,
    agent: args.agent ?? fx.ownerAgent(),
  })
  await executeOwnerArrange({
    listSpaces: () => [fx.space],
    workspaceRegistry: fx.workspaceRegistry,
    intakeStore: fx.intakeStore,
    executionStore: fx.executionStore,
    arrangementStore: fx.arrangementStore,
    worktreeStore: fx.worktreeStore,
    workRecordStore: fx.workRecordStore,
    syncIssuePlan,
    exec: execFileAsync,
    agent: fx.ownerAgent(),
    reference: `${fx.repo.owner}/${fx.repo.repo}#100`,
    tickets: [{
      reference: `${fx.repo.owner}/${fx.repo.repo}#101`,
      coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: `${fx.repo.owner}/${fx.repo.repo}#101`, contract: 'createSession(id)' }],
    }],
  })
  // Omit handoffCommit manually: verifyWriterHandoffs MUST retain the actual verified full HEAD SHA
  // in both the saved arrangement coordination entry and the synced single Issue plan comment!
  const handoffArr = await executeOwnerArrange({
    listSpaces: () => [fx.space],
    workspaceRegistry: fx.workspaceRegistry,
    intakeStore: fx.intakeStore,
    executionStore: fx.executionStore,
    arrangementStore: fx.arrangementStore,
    worktreeStore: fx.worktreeStore,
    workRecordStore: fx.workRecordStore,
    syncIssuePlan,
    exec: execFileAsync,
    agent: fx.ownerAgent(),
    reference: `${fx.repo.owner}/${fx.repo.repo}#100`,
    tickets: [
      {
        reference: `${fx.repo.owner}/${fx.repo.repo}#101`,
        coordination: [{
          part: 'src/auth/session.js',
          mode: 'single-writer',
          writer: `${fx.repo.owner}/${fx.repo.repo}#102`,
          doNotModify: ['src/auth/session.js'],
          contract: 'createSession(id)',
        }],
      },
      {
        reference: `${fx.repo.owner}/${fx.repo.repo}#102`,
        coordination: [{
          part: 'src/auth/session.js',
          mode: 'single-writer',
          writer: `${fx.repo.owner}/${fx.repo.repo}#102`,
          handoffFrom: `${fx.repo.owner}/${fx.repo.repo}#101`,
          contract: 'createSession(id)',
        }],
      },
    ],
  })
  assert.equal(handoffArr.planSync.length >= 2, true)
  assert.equal(handoffArr.handoffs[0].handoffCommit, commit101)
  const savedArr = fx.arrangementStore.getByRoot(`${fx.repo.repoKey}#100`)
  const saved101Coord = savedArr.tickets.find(t => t.key.endsWith('#101')).coordination[0]
  const saved102Coord = savedArr.tickets.find(t => t.key.endsWith('#102')).coordination[0]
  assert.equal(saved101Coord.handoffCommit, commit101, 'former writer coordination must retain full verified handoff SHA')
  assert.equal(saved102Coord.handoffCommit, commit101, 'receiver coordination must retain full verified handoff SHA even when omitted manually')
  const comments101 = gh.issues.get(`${fx.repo.repoKey}#101`)?.comments ?? []
  const planComments101 = comments101.filter(c => c.body.includes('ghost-hive-issue-plan v1'))
  const shortSha = commit101.slice(0, 12)
  assert.equal(planComments101.length, 1, 'should maintain single plan comment on #101')
  assert.ok(planComments101[0].body.includes(shortSha), 'plan comment on #101 must show verified short SHA')
  assert.ok(!planComments101[0].body.includes(commit101), 'plan comment on #101 must not bypass redaction with full SHA')
  const comments102 = gh.issues.get(`${fx.repo.repoKey}#102`)?.comments ?? []
  const planComments102 = comments102.filter(c => c.body.includes('ghost-hive-issue-plan v1'))
  assert.equal(planComments102.length, 1, 'should maintain single plan comment on #102')
  assert.ok(planComments102[0].body.includes(shortSha), 'plan comment on #102 must show verified short SHA')
  assert.ok(!planComments102[0].body.includes(commit101), 'plan comment on #102 must not bypass redaction with full SHA')
  assert.ok(!planComments101[0].body.includes('[redacted-hex]'), 'short SHA must not be redacted on #101')
  assert.ok(!planComments102[0].body.includes('[redacted-hex]'), 'short SHA must not be redacted on #102')
  assert.match(planComments102[0].body, /createSession\(id\)/)
  // Both unlabeled and labeled 40-char hex blobs in free text must be redacted (no label exemption).
  const unlabeledHex = 'a'.repeat(40)
  const labeledSecretHex = 'b'.repeat(40)
  const scrubbedPlan = prepareIssuePlan(parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#102`), {
    goal: 'test',
    steps: [
      { id: 's1', title: `check ${unlabeledHex}`, status: 'pending' },
      { id: 's2', title: `基线提交：${labeledSecretHex}`, status: 'pending' },
    ],
  })
  assert.ok(!scrubbedPlan.markdown.includes(unlabeledHex), 'unlabeled 40-hex secret must stay redacted')
  assert.ok(!scrubbedPlan.markdown.includes(labeledSecretHex), 'labeled 40-hex text must also be redacted')
  assert.ok(scrubbedPlan.markdown.includes('[redacted-hex]'))
  assert.equal(sanitizeRecordText(`基线提交：${labeledSecretHex}`).text, '基线提交：[redacted-hex]')
  assert.equal(sanitizeReadbackBody(`基线提交：${labeledSecretHex}`).text, '基线提交：[redacted-hex]')
})

test('H1: unverified self-filled handoffCommit cannot masquerade as handoff evidence', async t => {
  const fx = createUserModuleFixture(t)
  const fakeSha = 'deadbeef'.repeat(5)
  const gh = makeGitHub({ viewer: 'fixture-bot' })
  gh.addRepo(`${fx.repo.owner}/${fx.repo.repo}`)
  gh.addIssue(parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#101`), { title: 'login', body: 'login' })
  gh.addIssue(parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#102`), { title: 'reset password', body: 'reset' })
  const syncIssuePlan = async input => executeSyncIssuePlan({
    reference: input.reference,
    action: input.action,
    expectedCommentDigest: input.expectedCommentDigest,
    basePlan: input.basePlan,
    plan: input.plan,
    record: input.record,
    agent: input.agent,
    listSpaces: () => [fx.space],
    workspaceRegistry: fx.workspaceRegistry,
    workRecordStore: fx.workRecordStore,
    intakeStore: fx.intakeStore,
    exec: gh.exec,
  })
  fx.takeoverMainPlan({
    mainNumber: 100,
    mainTitle: 'login root',
    children: [
      { number: 101, title: 'login' },
      { number: 102, title: 'reset password' },
    ],
  })
  const wt101 = fx.createTicketWorktree({
    number: 101,
    branch: 'hive/101-h1',
    commitFiles: { 'src/auth/session.js': 'export const ok = true\n' },
  })
  const exec101 = fx.registerRunningExecution({
    number: 101,
    sessionId: 'session-h1-101',
    worktreePath: wt101.wtPath,
    branch: 'hive/101-h1',
    worktreeId: wt101.wtRecord.record.id,
    status: 'settled',
  })
  fx.executionStore.update(exec101.id, next => {
    next.status = 'settled'
    next.deliveries = [{ id: 'd-h1-101', sessionId: 'session-h1-101', requestedAt: '2027-01-02T01:00:00.000Z', acceptedAt: '2027-01-02T01:00:01.000Z', userSeq: 1, turn: 1, endSeq: 2, endKind: 'completed', endError: null, status: 'observed', error: null }]
  })
  if (fx.executionStore.getById(exec101.id)?.seats?.at(-1)?.status === 'held') {
    fx.executionStore.releaseSeat(exec101.id, { reason: 'settled' })
  }

  // 1) Self-filled handoffCommit without handoffFrom transition -> rejected
  await assert.rejects(
    () => executeOwnerArrange({
      listSpaces: () => [fx.space],
      workspaceRegistry: fx.workspaceRegistry,
      intakeStore: fx.intakeStore,
      executionStore: fx.executionStore,
      arrangementStore: fx.arrangementStore,
      worktreeStore: fx.worktreeStore,
      workRecordStore: fx.workRecordStore,
      syncIssuePlan,
      exec: execFileAsync,
      agent: fx.ownerAgent(),
      reference: `${fx.repo.owner}/${fx.repo.repo}#100`,
      tickets: [{
        reference: `${fx.repo.owner}/${fx.repo.repo}#101`,
        coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: `${fx.repo.owner}/${fx.repo.repo}#101`, handoffCommit: fakeSha }],
      }],
    }),
    err => err?.code === 'SHARED_PART_HANDOFF_COMMIT_UNVERIFIED',
  )

  // 2) Self-filled handoffCommit on non-single-writer mode -> rejected
  await assert.rejects(
    () => executeOwnerArrange({
      listSpaces: () => [fx.space],
      workspaceRegistry: fx.workspaceRegistry,
      intakeStore: fx.intakeStore,
      executionStore: fx.executionStore,
      arrangementStore: fx.arrangementStore,
      worktreeStore: fx.worktreeStore,
      workRecordStore: fx.workRecordStore,
      syncIssuePlan,
      exec: execFileAsync,
      agent: fx.ownerAgent(),
      reference: `${fx.repo.owner}/${fx.repo.repo}#100`,
      tickets: [{
        reference: `${fx.repo.owner}/${fx.repo.repo}#101`,
        coordination: [{ part: 'src/auth/session.js', mode: 'contract-parallel', contract: 'fn()', handoffCommit: fakeSha }],
      }],
    }),
    err => err?.code === 'SHARED_PART_HANDOFF_COMMIT_UNVERIFIED',
  )

  // Seed legitimate #101 ownership
  await executeOwnerArrange({
    listSpaces: () => [fx.space],
    workspaceRegistry: fx.workspaceRegistry,
    intakeStore: fx.intakeStore,
    executionStore: fx.executionStore,
    arrangementStore: fx.arrangementStore,
    worktreeStore: fx.worktreeStore,
    workRecordStore: fx.workRecordStore,
    syncIssuePlan,
    exec: execFileAsync,
    agent: fx.ownerAgent(),
    reference: `${fx.repo.owner}/${fx.repo.repo}#100`,
    tickets: [{
      reference: `${fx.repo.owner}/${fx.repo.repo}#101`,
      coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: `${fx.repo.owner}/${fx.repo.repo}#101` }],
    }],
  })

  // 3) Spoofed handoffCommit placed on former writer while receiver only supplies handoffFrom -> rejected
  await assert.rejects(
    () => executeOwnerArrange({
      listSpaces: () => [fx.space],
      workspaceRegistry: fx.workspaceRegistry,
      intakeStore: fx.intakeStore,
      executionStore: fx.executionStore,
      arrangementStore: fx.arrangementStore,
      worktreeStore: fx.worktreeStore,
      workRecordStore: fx.workRecordStore,
      syncIssuePlan,
      exec: execFileAsync,
      agent: fx.ownerAgent(),
      reference: `${fx.repo.owner}/${fx.repo.repo}#100`,
      tickets: [
        {
          reference: `${fx.repo.owner}/${fx.repo.repo}#101`,
          coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: `${fx.repo.owner}/${fx.repo.repo}#102`, handoffCommit: fakeSha }],
        },
        {
          reference: `${fx.repo.owner}/${fx.repo.repo}#102`,
          coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: `${fx.repo.owner}/${fx.repo.repo}#102`, handoffFrom: `${fx.repo.owner}/${fx.repo.repo}#101` }],
        },
      ],
    }),
    err => err?.code === 'SHARED_PART_HANDOFF_COMMIT_UNVERIFIED',
  )

  // 4) Unverified entry.handoffCommit stored directly without settled decision cannot become a requirement
  const tamperedArr = {
    repoKey: fx.repo.repoKey,
    rootKey: `${fx.repo.repoKey}#100`,
    tickets: [{
      key: `${fx.repo.repoKey}#102`,
      coordination: [{ part: 'src/auth/session.js', mode: 'single-writer', writer: `${fx.repo.repoKey}#102`, handoffCommit: fakeSha }],
    }],
    decisions: [],
  }
  assert.deepEqual(
    requiredHandoffCommitsForTicket({
      ticketKey: `${fx.repo.repoKey}#102`,
      allArrangements: [tamperedArr],
      repoKey: fx.repo.repoKey,
    }),
    [],
  )
  const check = await verifyHandoffBaseline({
    ticketKey: `${fx.repo.repoKey}#102`,
    allArrangements: [tamperedArr],
    worktreePath: wt101.wtPath,
    repoKey: fx.repo.repoKey,
    exec: execFileAsync,
  })
  assert.equal(check.ok, true)
  assert.equal(check.checked.length, 0)
})

test('H4: dispatchIssueExecution resolves repo aliases via resolveMatchSets during handoff baseline verification', async t => {
  const fx = createUserModuleFixture(t)
  const wt101 = fx.createTicketWorktree({
    number: 101,
    branch: 'hive/101-alias-login',
    commitFiles: { 'src/auth/session.js': 'export const aliasHandoff = 1\n' },
  })
  const commit101 = (await gitAsync(wt101.wtPath, ['rev-parse', 'HEAD'])).stdout.trim()
  const wt102 = fx.createTicketWorktree({
    number: 102,
    branch: 'hive/102-alias-reset',
    commitFiles: { 'src/auth/reset.js': 'export const reset = 1\n' },
  })
  fx.takeoverMainPlan({
    mainNumber: 100,
    mainTitle: 'alias root',
    children: [
      { number: 101, title: 'login' },
      { number: 102, title: 'reset' },
    ],
  })
  // Record verified handoff decision under an ALIAS repoKey that shares the same workspacePath!
  const aliasRepoKey = `github.com/alias-org/${fx.repo.repo}`
  const aliasSpace = {
    id: 'space-alias-h4',
    name: 'Alias Space',
    status: 'active',
    multiRepoMode: false,
    repo: {
      workspaceId: 'ws-alias-h4',
      workspacePath: fx.repoPath,
      remote: { host: 'github.com', owner: 'alias-org', repo: fx.repo.repo },
    },
  }
  fx.arrangementStore.put({
    schemaVersion: 1,
    id: 'arr-alias-100',
    spaceId: aliasSpace.id,
    repoKey: aliasRepoKey,
    rootKey: `${aliasRepoKey}#100`,
    revision: 1,
    updatedAt: '2027-01-02T08:00:00.000Z',
    tickets: [{
      key: `${aliasRepoKey}#102`,
      coordination: [{
        part: 'src/auth/session.js',
        mode: 'single-writer',
        writer: `${aliasRepoKey}#102`,
        handoffFrom: `${aliasRepoKey}#101`,
        handoffCommit: commit101,
      }],
    }],
    decisions: [{
      id: 'dec-alias-1',
      type: 'shared-part-handoff',
      at: '2027-01-02T08:00:00.000Z',
      handoffs: [{
        part: 'src/auth/session.js',
        fromWriter: `${aliasRepoKey}#101`,
        toWriter: `${aliasRepoKey}#102`,
        handoffCommit: commit101,
        head: commit101,
        settled: true,
        verifiedAt: '2027-01-02T08:00:00.000Z',
      }],
    }],
  }, { expectedRevision: null })

  const intake102 = fx.intakeStore.getTakeover(parseIssueReference(`${fx.repo.owner}/${fx.repo.repo}#102`))
  const ws102 = { id: 'ws-wt-h4-102', path: wt102.wtPath, title: 'wt-h4-102', sessionIds: ['session-h4-102'] }
  const dispatchRegistry = {
    get: id => (id === ws102.id ? ws102 : fx.workspaceRegistry.get(id)),
    list: () => [fx.workspace, ws102],
    create: async opts => { ws102.path = opts.path; return ws102 },
    addSession: async () => ws102,
  }
  let promptCalled = false
  await assert.rejects(
    () => dispatchIssueExecution({
      space: fx.space,
      intake: intake102,
      slot: { status: 'granted', slotId: 'slot-h4-102', spaceId: fx.space.id, issueKey: `${fx.repo.repoKey}#102` },
      intakeStore: fx.intakeStore,
      worktreeStore: fx.worktreeStore,
      executionStore: fx.executionStore,
      arrangementStore: fx.arrangementStore,
      workRecordStore: fx.workRecordStore,
      listSpaces: () => [fx.space, aliasSpace],
      workspaceRegistry: dispatchRegistry,
      sessionController: {
        create: async () => ({ sessionId: 'session-h4-102', header: { id: 'session-h4-102', cwd: wt102.wtPath } }),
        createSession: async () => ({ sessionId: 'session-h4-102' }),
        prompt: async () => { promptCalled = true; return { ok: true } },
        readEvents: async () => [],
      },
      agents: { get: () => ({ status: 'idle', session: { id: 'session-h4-102', header: { id: 'session-h4-102', cwd: wt102.wtPath } } }) },
      originalSessionId: null,
      deliveryId: 'd-h4-102-check',
      instruction: 'continue reset password',
      prepareWorktree: async () => ({ record: wt102.wtRecord.record, reused: true }),
    }),
    err => err?.code === 'HANDOFF_BASELINE_MISSING_COMMIT' && err.message.includes(commit101),
  )
  assert.equal(promptCalled, false, 'dispatch under primary repoKey must block when alias handoff commit is missing')
})

test('M3: assessSharedPartCoordination handles bidirectional directory/file containment without matching similar directories', () => {
  const repoKey = 'github.com/acme/user-app'
  const peerFile = {
    issueKey: `${repoKey}#101`,
    scope: { declared: ['src/auth/session.js'] },
    changes: { uncommitted: [], committedFiles: [], candidateFiles: [] },
    ownership: { kind: 'child', parentKey: `${repoKey}#100` },
    verification: { needsVerification: false },
  }
  const peerDir = {
    issueKey: `${repoKey}#101`,
    scope: { declared: ['src/auth'] },
    changes: { uncommitted: [], committedFiles: [], candidateFiles: [] },
    ownership: { kind: 'child', parentKey: `${repoKey}#100` },
    verification: { needsVerification: false },
  }
  const peerDirSlash = {
    ...peerDir,
    scope: { declared: ['src/auth/'] },
  }
  const peerSimilar = {
    issueKey: `${repoKey}#101`,
    scope: { declared: ['src/auth2/session.js', 'src/auth-helper.js'] },
    changes: { uncommitted: [], committedFiles: [], candidateFiles: [] },
    ownership: { kind: 'child', parentKey: `${repoKey}#100` },
    verification: { needsVerification: false },
  }

  // target file inside peer dir (with and without trailing slash)
  const r1 = assessSharedPartCoordination({
    targetTickets: [{ key: `${repoKey}#201`, coordination: [{ part: 'src/auth/session.js', mode: 'parallel', verified: true }] }],
    activeIssues: [peerDir],
    repoKey,
  })
  assert.equal(r1.items.length, 1)
  assert.equal(r1.items[0].status, 'coordinated')
  assert.deepEqual(r1.items[0].overlappingParts, ['src/auth/session.js'])

  const r1Slash = assessSharedPartCoordination({
    targetTickets: [{ key: `${repoKey}#201`, coordination: [{ part: 'src/auth/session.js', mode: 'parallel', verified: true }] }],
    activeIssues: [peerDirSlash],
    repoKey,
  })
  assert.equal(r1Slash.items.length, 1)
  assert.equal(r1Slash.items[0].status, 'coordinated')

  // target dir containing peer file (uncovered vs covered by dir coordination vs covered by sibling file only)
  const r2Uncovered = assessSharedPartCoordination({
    targetTickets: [{ key: `${repoKey}#201`, coordination: [{ part: 'src/auth', mode: 'parallel', verified: false }] }],
    activeIssues: [peerFile],
    repoKey,
  })
  assert.equal(r2Uncovered.items.length, 1)
  assert.equal(r2Uncovered.items[0].status, 'needs-verification')
  assert.deepEqual(r2Uncovered.items[0].overlappingParts, ['src/auth/session.js'])

  const r2CoveredByDir = assessSharedPartCoordination({
    targetTickets: [{ key: `${repoKey}#201`, coordination: [{ part: 'src/auth', mode: 'single-writer', writer: `${repoKey}#201`, verified: true }] }],
    activeIssues: [peerFile],
    repoKey,
  })
  assert.equal(r2CoveredByDir.items.length, 1)
  assert.equal(r2CoveredByDir.items[0].status, 'coordinated')
  assert.deepEqual(r2CoveredByDir.items[0].uncoveredParts, [])

  const target201Dir = {
    issueKey: `${repoKey}#201`,
    scope: { declared: ['src/auth'] },
    changes: { uncommitted: [], committedFiles: [], candidateFiles: [] },
    ownership: { kind: 'child', parentKey: `${repoKey}#200` },
    verification: { needsVerification: false },
  }
  const r2SiblingOnly = assessSharedPartCoordination({
    targetTickets: [{ key: `${repoKey}#201`, coordination: [{ part: 'src/auth/other.js', mode: 'parallel', verified: true }] }],
    activeIssues: [peerFile, target201Dir],
    repoKey,
  })
  assert.equal(r2SiblingOnly.items.length, 1)
  assert.equal(r2SiblingOnly.items[0].status, 'needs-verification')

  // Similar directories must NOT trigger overlap
  const r3Similar = assessSharedPartCoordination({
    targetTickets: [{ key: `${repoKey}#201`, coordination: [{ part: 'src/auth', mode: 'parallel', verified: true }] }],
    activeIssues: [peerSimilar],
    repoKey,
  })
  assert.equal(r3Similar.items.length, 0, 'src/auth must not match src/auth2/session.js or src/auth-helper.js')
})

test('M4: releasing a handoff clears old commit requirement without affecting other parts or tickets (including cross-root)', async () => {
  const repoKey = 'github.com/acme/user-app'
  const commitA = '1'.repeat(40)
  const commitB = '2'.repeat(40)
  const commitC = '3'.repeat(40)
  const t1 = '2027-01-02T08:00:00.000Z'
  const t2 = '2027-01-02T08:00:00.000Z' // frozen clock edge case!
  const t3 = '2027-01-02T08:05:00.000Z'

  const root100 = {
    repoKey,
    rootKey: `${repoKey}#100`,
    revision: 2,
    tickets: [
      { key: `${repoKey}#101`, coordination: [] },
      { key: `${repoKey}#103`, coordination: [{ part: 'src/billing/ledger.js', mode: 'single-writer', writer: `${repoKey}#103`, handoffCommit: commitC }] },
    ],
    decisions: [
      {
        id: 'd-cross-handoff-a',
        type: 'shared-part-handoff',
        at: t1,
        handoffs: [{
          part: 'src/auth/session.js',
          fromWriter: `${repoKey}#101`,
          toWriter: `${repoKey}#102`,
          handoffCommit: commitA,
          head: commitA,
          settled: true,
          verifiedAt: t1,
        }],
      },
      {
        id: 'd-other-ticket-c',
        type: 'shared-part-handoff',
        at: t1,
        handoffs: [{
          part: 'src/billing/ledger.js',
          fromWriter: `${repoKey}#104`,
          toWriter: `${repoKey}#103`,
          handoffCommit: commitC,
          head: commitC,
          settled: true,
          verifiedAt: t1,
        }],
      },
    ],
  }
  const root200 = {
    repoKey,
    rootKey: `${repoKey}#200`,
    revision: 3,
    tickets: [
      { key: `${repoKey}#102`, coordination: [{ part: 'src/auth/token.js', mode: 'single-writer', writer: `${repoKey}#102`, handoffCommit: commitB }] },
    ],
    decisions: [
      {
        id: 'd-handoff-a',
        type: 'shared-part-handoff',
        at: t1,
        handoffs: [{
          part: 'src/auth/session.js',
          fromWriter: `${repoKey}#101`,
          toWriter: `${repoKey}#102`,
          handoffCommit: commitA,
          head: commitA,
          settled: true,
          verifiedAt: t1,
        }],
      },
      {
        id: 'd-handoff-b',
        type: 'shared-part-handoff',
        at: t1,
        handoffs: [{
          part: 'src/auth/token.js',
          fromWriter: `${repoKey}#101`,
          toWriter: `${repoKey}#102`,
          handoffCommit: commitB,
          head: commitB,
          settled: true,
          verifiedAt: t1,
        }],
      },
      {
        id: 'd-release-a',
        type: 'shared-part-release',
        at: t2,
        releases: [{
          part: 'src/auth/session.js',
          fromWriter: `${repoKey}#102`,
          settled: true,
          verifiedAt: t2,
        }],
      },
    ],
  }

  // #102 released session.js (even with frozen clock and cross-root copy in root100) -> only token.js@commitB remains
  const req102 = requiredHandoffCommitsForTicket({ ticketKey: `${repoKey}#102`, allArrangements: [root100, root200], repoKey })
  assert.deepEqual(req102.map(r => r.commit), [commitB])

  // #103 is completely unaffected -> still requires commitC
  const req103 = requiredHandoffCommitsForTicket({ ticketKey: `${repoKey}#103`, allArrangements: [root100, root200], repoKey })
  assert.deepEqual(req103.map(r => r.commit), [commitC])

  // Re-handoff AFTER release requires only the new commit
  const commitD = '4'.repeat(40)
  const root200Rehandoff = {
    ...root200,
    decisions: [
      ...root200.decisions,
      {
        id: 'd-rehandoff-a',
        type: 'shared-part-handoff',
        at: t3,
        handoffs: [{
          part: 'src/auth/session.js',
          fromWriter: `${repoKey}#104`,
          toWriter: `${repoKey}#102`,
          handoffCommit: commitD,
          head: commitD,
          settled: true,
          verifiedAt: t3,
        }],
      },
    ],
  }
  const req102After = requiredHandoffCommitsForTicket({ ticketKey: `${repoKey}#102`, allArrangements: [root100, root200Rehandoff], repoKey })
  assert.deepEqual(req102After.map(r => r.commit).sort(), [commitB, commitD])
})

test('production library contains no hardcoded login/reset/email business logic', async () => {
  const targets = [
    'plugin/dsh-ghost-hive/lib/owner/convert.js',
    'plugin/dsh-ghost-hive/lib/owner/repo-issues.js',
    'plugin/dsh-ghost-hive/lib/owner/arrangement.js',
    'plugin/dsh-ghost-hive/lib/owner/arrangement-service.js',
    'plugin/dsh-ghost-hive/lib/execution.js',
    'plugin/dsh-ghost-hive/lib/integration-merge.js',
    'plugin/dsh-ghost-hive/lib/integration/owner-organizer.js',
  ]
  for (const rel of targets) {
    const src = fs.readFileSync(path.join(process.cwd(), rel), 'utf8')
    assert.doesNotMatch(src, /reset-password|bind-email|createSession|src\/auth\/login/, `hardcoded auth logic found in ${rel}`)
    assert.doesNotMatch(src, /crossRequirementTests/, `command-injection bypass crossRequirementTests found in ${rel}`)
  }
})
