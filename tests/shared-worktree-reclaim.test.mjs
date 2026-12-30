import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { apply } from '../plugin/dsh-ghost-hive/index.js'
import { resumeManagement } from './resume-management.mjs'
import { openHiveStore } from '../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openWorktreeStore } from '../plugin/dsh-ghost-hive/lib/worktree-store.js'
import { openIterationStore } from '../plugin/dsh-ghost-hive/lib/iteration-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore, REVIEW_AXES } from '../plugin/dsh-ghost-hive/lib/review-store.js'
import { openAdjudicationStore } from '../plugin/dsh-ghost-hive/lib/adjudicate-store.js'
import { openFinalMergeStore } from '../plugin/dsh-ghost-hive/lib/final-merge-store.js'
import { openMainSettleStore } from '../plugin/dsh-ghost-hive/lib/main-settle-store.js'
import { openCleanupStore } from '../plugin/dsh-ghost-hive/lib/cleanup-store.js'
import { openCleanupAuthStore } from '../plugin/dsh-ghost-hive/lib/permission/cleanup-auth-store.js'
import { openStartAuthorizationStore } from '../plugin/dsh-ghost-hive/lib/permission/start-policy-store.js'
import { openParticipationStore } from '../plugin/dsh-ghost-hive/lib/participation.js'
import { openExclusiveResourceStore } from '../plugin/dsh-ghost-hive/lib/exclusive-resources.js'
import { createCleanupService } from '../plugin/dsh-ghost-hive/lib/cleanup-service.js'
import { planFingerprintOf } from '../plugin/dsh-ghost-hive/lib/main-settle.js'
import {
  prepareIssueWorktree,
  releaseIssueWorktreeWriter,
  iterationBranchName,
} from '../plugin/dsh-ghost-hive/lib/worktree.js'
import {
  cleanupScopeOf,
  planDeliveredCleanup,
  planIdleWorktreeCleanup,
  reclaimDeliveredResources,
} from '../plugin/dsh-ghost-hive/lib/cleanup.js'

const execFileAsync = promisify(execFile)
const NOW = '2026-12-29T05:00:00.000Z'
const REPO = 'github.com/acme/widgets'

async function git(cwd, args, options = {}) {
  return execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024, ...options })
}

async function initFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-261-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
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
  const exec = (file, args, options = {}) => execFileAsync(file, args, { ...options, env: { ...env, ...(options.env ?? {}) } })
  await exec('git', ['init', '--bare', '-b', 'main', remote])
  await exec('git', ['init', '-b', 'main', seed])
  fs.writeFileSync(path.join(seed, 'README.md'), '# fixture\n')
  fs.writeFileSync(path.join(seed, '.gitignore'), '/.worktree/\n')
  await git(seed, ['add', '.'], { env })
  await git(seed, ['commit', '-m', 'init'], { env })
  await git(seed, ['remote', 'add', 'origin', remote], { env })
  await git(seed, ['push', '-u', 'origin', 'main'], { env })
  const baseCommit = (await git(seed, ['rev-parse', 'HEAD'], { env })).stdout.trim()
  await exec('git', ['clone', remote, repo])
  await git(repo, ['remote', 'set-url', 'origin', 'https://github.com/acme/widgets.git'], { env })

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

  const makeIntake = (number, title, { parentKey = REPO + '#100', main = false, plan = null, issueState = 'OPEN' } = {}) => ({
    id: 'intake-' + number,
    spaceId: space.id,
    spaceName: space.name,
    mainSessionId: 'session-main-1',
    repoKey: REPO,
    host: 'github.com',
    owner: 'acme',
    repo: 'widgets',
    number,
    title,
    url: 'https://github.com/acme/widgets/issues/' + number,
    issueState,
    ...(main ? {} : { parentKey }),
    ...(plan ? { plan } : {}),
    takeover: { state: 'taken-over', takenOverAt: NOW, sessionId: 'session-main-1', model: null },
    startIntent: { requested: true, requestedAt: NOW, sessionId: 'session-main-1', model: null },
    activity: [],
    createdAt: NOW,
    updatedAt: NOW,
  })

  const makeSlot = (intake, extra = {}) => ({
    status: 'granted',
    slotId: 'slot-' + intake.number,
    spaceId: space.id,
    issueKey: intake.repoKey + '#' + intake.number,
    ...extra,
  })

  const intakes = new Map()
  const intakeStore = {
    save(record) { intakes.set(record.repoKey + '#' + record.number, structuredClone(record)) },
    getTakeover({ repoKey, number }) {
      const found = intakes.get(repoKey + '#' + number)
      return found ? structuredClone(found) : null
    },
  }

  const stores = {
    worktreeStore: openWorktreeStore(path.join(state, 'worktrees.json')),
    iterationStore: openIterationStore(path.join(state, 'iterations.json')),
    executionStore: openExecutionStore(path.join(state, 'executions.json')),
    reviewStore: openReviewStore(path.join(state, 'reviews.json')),
    adjudicationStore: openAdjudicationStore(path.join(state, 'adjudications.json')),
    finalMergeStore: openFinalMergeStore(path.join(state, 'final-merges.json')),
    mainSettleStore: openMainSettleStore(path.join(state, 'main-settles.json')),
  }
  const cleanupStore = openCleanupStore(path.join(state, 'cleanups.json'))
  const cleanupAuthStore = openCleanupAuthStore({ filePath: path.join(state, 'cleanup-auth.json') })
  const policyStore = openStartAuthorizationStore({ filePath: path.join(state, 'start-policy.json') })

  const archiveDir = path.join(root, 'session-archive')
  fs.mkdirSync(archiveDir, { recursive: true })
  const archiveSession = (sessionId) => {
    fs.writeFileSync(path.join(archiveDir, sessionId + '.json'), JSON.stringify({ sessionId }) + '\n')
  }
  const sessionRecovery = async ({ sessionIds, worktreePath }) => {
    const outside = !archiveDir.startsWith(worktreePath + path.sep) && !worktreePath.startsWith(archiveDir + path.sep)
    const missing = sessionIds.filter(id => !fs.existsSync(path.join(archiveDir, id + '.json')))
    return outside && missing.length === 0
      ? { recoverable: true, evidence: 'archived sessions verified: ' + sessionIds.join(',') }
      : { recoverable: false, reason: 'missing archive for ' + missing.join(',') }
  }

  const commitIn = async (wtPath, file, content, message) => {
    fs.writeFileSync(path.join(wtPath, file), content)
    await git(wtPath, ['add', file], { env })
    await git(wtPath, ['commit', '-m', message], { env })
    return (await git(wtPath, ['rev-parse', 'HEAD'], { env })).stdout.trim()
  }

  const mergeIntoMain = async (commit) => {
    await git(repo, ['merge', '--no-ff', commit, '-m', 'merge ' + commit.slice(0, 7)], { env })
    return (await git(repo, ['rev-parse', 'HEAD'], { env })).stdout.trim()
  }

  const startExecution = (intake, wtRecord, sessionId, { status = 'settled', releaseSeat = true, deliveryStatus = 'observed' } = {}) => {
    const slot = makeSlot(intake)
    const execRec = stores.executionStore.acquireSeat({ space, intake, slot }).record
    stores.executionStore.update(execRec.id, next => {
      next.status = status
      next.originalSessionId = sessionId
      next.sessionId = sessionId
      next.sessions = [{ sessionId, openedAt: NOW, reason: 'initial', replaces: null, verifiedAt: NOW, workspaceId: 'ws-1' }]
      next.worktreeId = wtRecord.id
      next.worktreePath = wtRecord.path
      next.branch = wtRecord.branch
      next.baseCommit = wtRecord.baseCommit
      next.issueBaseCommit = wtRecord.issueBaseCommit ?? wtRecord.baseCommit
      next.sharedDelivery = wtRecord.sharedDelivery ?? null
      next.deliveries = [{
        id: 'delivery-' + intake.number,
        idempotencyKey: 'idem-' + intake.number,
        sessionId,
        status: deliveryStatus,
        requestedAt: NOW,
        ...(deliveryStatus === 'observed' ? { acceptedAt: NOW, observedAt: NOW, endKind: 'idle', endSeq: 1 } : {}),
        ...(deliveryStatus === 'accepted' ? { acceptedAt: NOW } : {}),
      }]
    })
    if (releaseSeat) {
      stores.executionStore.releaseSeat(execRec.id, { reason: 'done', evidence: {} })
    }
    return stores.executionStore.getById(execRec.id)
  }

  const recordDirectMerge = (intake, source, delivered, { close = true } = {}) => {
    const rec = stores.finalMergeStore.approve({
      spaceId: space.id,
      intake,
      releaseId: 'release-' + intake.number,
      candidate: { commit: source },
      target: { branch: 'main', head: baseCommit, verifiedAt: NOW },
      approvedBy: 'alice',
      instruction: '批准合入 repo=' + intake.repoKey + ' target=main candidate=' + source,
      source: { kind: 'native-user-turn', sessionId: 'session-main-1', seq: 1, at: NOW },
    })
    stores.finalMergeStore.recordReceipt(rec.id, {
      state: 'confirmed',
      phase: 'merge',
      prNumber: 2000 + intake.number,
      prUrl: 'https://github.com/acme/widgets/pull/' + (2000 + intake.number),
      head: delivered,
      base: baseCommit,
      detail: 'merged',
    })
    if (close) {
      stores.finalMergeStore.recordReceipt(rec.id, {
        state: 'confirmed',
        phase: 'close',
        eventId: 'evt-close-' + intake.number,
        prNumber: null,
        prUrl: null,
        head: null,
        base: null,
        detail: 'closed',
      })
    }
    return stores.finalMergeStore.getById(rec.id)
  }

  const startReview = (intake, execRec, wtRecord, headCommit) => stores.reviewStore.start({
    space,
    intake,
    executionId: execRec.id,
    executorSessionId: execRec.sessionId,
    worktreePath: wtRecord.path,
    branch: wtRecord.branch,
    baseCommit: wtRecord.issueBaseCommit ?? wtRecord.baseCommit,
    requirements: { source: intake.url, title: intake.title, body: 'fixture issue body' },
    reviewer: { sessionId: 's-rev-' + intake.number, agentId: 'reviewer', model: null },
    candidateCommit: headCommit,
  })

  const passReview = (intake, execRec, wtRecord, headCommit) => {
    const rev = startReview(intake, execRec, wtRecord, headCommit)
    stores.reviewStore.submitRound(rev.id, {
      reviewerSessionId: 's-rev-' + intake.number,
      axes: Object.fromEntries(REVIEW_AXES.map(axis => [axis, { checked: true, evidence: 'ok' }])),
      findings: [],
      skills: [],
      changedFiles: [],
      tests: [{ command: 'node --test', exitCode: 0, summary: 'pass', native: { sessionId: execRec.sessionId, seq: 1, head: headCommit, cwd: wtRecord.path } }],
    })
    return stores.reviewStore.getById(rev.id)
  }

  const mainSnapshot = async () => ({
    head: (await git(repo, ['rev-parse', 'HEAD'], { env })).stdout.trim(),
    branch: (await git(repo, ['symbolic-ref', '--quiet', 'HEAD'], { env })).stdout.trim(),
    status: (await git(repo, ['status', '--porcelain=v1', '--untracked-files=all'], { env })).stdout,
  })

  return {
    root, remote, repo, state, env, exec, baseCommit, space, stores,
    intakeStore, cleanupStore, cleanupAuthStore, policyStore,
    makeIntake, makeSlot, archiveSession, sessionRecovery,
    commitIn, mergeIntoMain, startExecution, recordDirectMerge, startReview, passReview, mainSnapshot,
  }
}

const codesOf = (resource) => (resource?.reasons ?? []).map(r => r.code)

test('closing one ticket on a shared worktree preserves it so the peer keeps working, then reclaims once both exit with authorization', async (t) => {
  const f = await initFixture(t)
  const i1 = f.makeIntake(1, 'Child 1', { parentKey: null, main: true })
  const i2 = f.makeIntake(2, 'Child 2', { parentKey: null, main: true })
  f.intakeStore.save(i1)
  f.intakeStore.save(i2)

  // Issue 1 creates shared worktree, commits c1, settles, releases writer, merges and closes.
  const p1 = await prepareIssueWorktree({
    space: f.space, intake: i1, slot: f.makeSlot(i1),
    store: f.stores.worktreeStore, exec: f.exec, env: f.env,
    sharedDelivery: { key: 'delivery-pair', mode: 'serial' },
  })
  const c1 = await f.commitIn(p1.record.path, 'c1.txt', 'one\n', 'feat: c1')
  const d1 = await f.mergeIntoMain(c1)
  f.startExecution(i1, p1.record, 's1', { status: 'settled', releaseSeat: true })
  f.archiveSession('s1')
  f.recordDirectMerge(i1, c1, d1, { close: true })
  await releaseIssueWorktreeWriter({ space: f.space, intake: i1, store: f.stores.worktreeStore, executionStore: f.stores.executionStore, exec: f.exec, reason: 'done-1' })

  // Issue 2 joins the shared worktree and is still actively working (holds writer + held seat).
  const p2 = await prepareIssueWorktree({
    space: f.space, intake: i2, slot: f.makeSlot(i2),
    store: f.stores.worktreeStore, exec: f.exec, env: f.env,
    sharedDelivery: { key: 'delivery-pair', mode: 'serial' },
  })
  assert.equal(p2.record.path, p1.record.path)
  f.startExecution(i2, p2.record, 's2', { status: 'active', releaseSeat: false, deliveryStatus: 'accepted' })

  // Attempting to clean closed issue #1 MUST preserve the shared worktree.
  const plan1 = await planDeliveredCleanup({
    space: f.space, intake: i1, ...f.stores, exec: f.exec, sessionRecovery: f.sessionRecovery,
  })
  const wt1 = plan1.resources.find(r => r.issueKey === REPO + '#1')
  assert.equal(wt1.action, 'preserve')
  assert.ok(codesOf(wt1).includes('SHARED_WRITER_HELD'), JSON.stringify(wt1.reasons))
  assert.ok(codesOf(wt1).includes('SHARED_USER_OUTSIDE_SCOPE'), JSON.stringify(wt1.reasons))
  assert.ok(codesOf(wt1).includes('SEAT_HELD'), JSON.stringify(wt1.reasons))
  assert.ok(codesOf(wt1).includes('DELIVERY_IN_FLIGHT'), JSON.stringify(wt1.reasons))

  const rec1 = await reclaimDeliveredResources(plan1, {
    exec: f.exec, stores: f.stores, space: f.space, intakeStore: f.intakeStore, sessionRecovery: f.sessionRecovery,
  })
  assert.equal(rec1.reclaimed.length, 0)
  assert.equal(fs.existsSync(p1.record.path), true)

  // Peer #2 can still work in the shared worktree, commit c2, save to main, wait/exit while still OPEN.
  const c2 = await f.commitIn(p2.record.path, 'c2.txt', 'two\n', 'feat: c2')
  await f.mergeIntoMain(c2)
  const e2 = f.stores.executionStore.getByIssue(REPO, 2)
  f.stores.executionStore.update(e2.id, next => {
    next.status = 'waiting-verification'
    next.deliveries[0].status = 'observed'
    next.deliveries[0].observedAt = NOW
    next.deliveries[0].endKind = 'idle'
    next.deliveries[0].endSeq = 2
  })
  f.stores.executionStore.releaseSeat(e2.id, { reason: 'waiting-verify', evidence: {} })
  await releaseIssueWorktreeWriter({ space: f.space, intake: i2, store: f.stores.worktreeStore, executionStore: f.stores.executionStore, exec: f.exec, reason: 'waiting-verify' })

  // Session s2 is NOT archived yet -> preserve due to unproven recovery!
  const beforeProof = await planIdleWorktreeCleanup({
    space: f.space, intake: i2, ...f.stores, exec: f.exec, sessionRecovery: f.sessionRecovery,
  })
  assert.equal(beforeProof.reclaimable.length, 0)
  assert.ok(beforeProof.resources.some(r => codesOf(r).includes('SESSION_RECOVERY_UNVERIFIED')))

  // Once s2 is recoverable, idle cleanup service STILL refuses without independent authorization.
  f.archiveSession('s2')
  const archivedSessions = []
  const service = createCleanupService({
    stores: f.stores,
    cleanupStore: f.cleanupStore,
    intakeStore: f.intakeStore,
    authorizationStore: f.policyStore,
    grantStore: f.cleanupAuthStore,
    workspaceRegistry: { pinnedSessionIds: [], archivedSessionIds: [], archiveSession: async id => { archivedSessions.push(id) } },
    sessionRecovery: f.sessionRecovery,
    exec: f.exec,
    readEvents: async () => [{ type: 'turn/start', time: '2020-01-01T00:00:00.000Z' }, { type: 'turn/end', time: '2020-01-01T00:01:00.000Z' }],
    now: () => Date.parse(NOW),
  })
  const preview = await service.previewIdle({ space: f.space, intake: i2 })
  assert.equal(preview.plan.reclaimable.length, 2, JSON.stringify(preview.plan.resources))
  const unauth = await service.executeIdle({ space: f.space, intake: i2 })
  assert.equal(unauth.status, 'not-authorized')
  assert.equal(fs.existsSync(p1.record.path), true)

  // With explicit single-use grant bound to preview digest, reclaim succeeds even though #2 is still OPEN.
  const mainBefore = await f.mainSnapshot()
  f.cleanupAuthStore.recordGrant({
    issueKey: REPO + '#2',
    repoKey: REPO,
    spaceId: f.space.id,
    planDigest: preview.planDigest,
    policyRevision: f.policyStore.revision(),
    source: { kind: 'native-slash-command', command: 'hive-cleanup-auth approve', sessionId: 'session-main-1' },
  })
  const executed = await service.executeIdle({ space: f.space, intake: i2 })
  assert.equal(executed.status, 'completed', JSON.stringify(executed))
  assert.equal(fs.existsSync(p1.record.path), false)
  assert.equal((await git(f.repo, ['branch', '--list', p1.record.branch])).stdout.trim(), '')
  assert.deepEqual(await f.mainSnapshot(), mainBefore)
  assert.deepEqual(archivedSessions, [], 'open-issue idle reclaim must not archive sessions')

  // Both registrations are safely released (status=reclaimed), audit preserved, and writer lock denied.
  const r1 = f.stores.worktreeStore.getById(p1.record.id)
  const r2 = f.stores.worktreeStore.getById(p2.record.id)
  assert.equal(r1.status, 'reclaimed')
  assert.equal(r2.status, 'reclaimed')
  assert.ok(r1.reclaimed?.at && r2.reclaimed?.at)
  assert.throws(() => f.stores.worktreeStore.acquireWriter(p1.record.id, { issueKey: REPO + '#1' }), err => err.code === 'WORKTREE_RECLAIMED')

  // Re-running preview reports both as absent cleanly.
  const second = await planIdleWorktreeCleanup({
    space: f.space, intake: i2, ...f.stores, exec: f.exec, sessionRecovery: f.sessionRecovery,
  })
  assert.ok(second.resources.every(r => r.action === 'absent'))
})

test('delivered iteration round with two shared children reclaims the worktree once, releases both registrations, and removes iteration branch', async (t) => {
  const f = await initFixture(t)
  const planDef = {
    revision: 1,
    items: [
      { key: REPO + '#100', repoKey: REPO, number: 100, role: 'root', included: true, cancelled: false },
      { key: REPO + '#1', repoKey: REPO, number: 1, role: 'child', included: true, cancelled: false },
      { key: REPO + '#2', repoKey: REPO, number: 2, role: 'child', included: true, cancelled: false },
    ],
  }
  const main = f.makeIntake(100, 'Main', { main: true, plan: planDef })
  const i1 = f.makeIntake(1, 'Child 1', { plan: planDef })
  const i2 = f.makeIntake(2, 'Child 2', { plan: planDef })
  f.intakeStore.save(main)
  f.intakeStore.save(i1)
  f.intakeStore.save(i2)

  const p1 = await prepareIssueWorktree({
    space: f.space, intake: i1, slot: f.makeSlot(i1),
    store: f.stores.worktreeStore, iterationStore: f.stores.iterationStore, exec: f.exec, env: f.env,
    sharedDelivery: { key: 'delivery-iter', mode: 'serial' },
  })
  const iteration = f.stores.iterationStore.list()[0]
  assert.equal(iteration.branch, iterationBranchName(REPO, 100))
  const c1 = await f.commitIn(p1.record.path, 'c1.txt', '1\n', 'feat: c1')
  const e1 = f.startExecution(i1, p1.record, 's1')
  f.passReview(i1, e1, p1.record, c1)
  f.archiveSession('s1')
  f.archiveSession('s-rev-1')
  await releaseIssueWorktreeWriter({ space: f.space, intake: i1, store: f.stores.worktreeStore, executionStore: f.stores.executionStore, exec: f.exec, reason: 'done-1' })

  const p2 = await prepareIssueWorktree({
    space: f.space, intake: i2, slot: f.makeSlot(i2),
    store: f.stores.worktreeStore, iterationStore: f.stores.iterationStore, exec: f.exec, env: f.env,
    sharedDelivery: { key: 'delivery-iter', mode: 'serial' },
  })
  const c2 = await f.commitIn(p2.record.path, 'c2.txt', '2\n', 'feat: c2')
  const e2 = f.startExecution(i2, p2.record, 's2')
  f.passReview(i2, e2, p2.record, c2)
  f.archiveSession('s2')
  f.archiveSession('s-rev-2')
  await releaseIssueWorktreeWriter({ space: f.space, intake: i2, store: f.stores.worktreeStore, executionStore: f.stores.executionStore, exec: f.exec, reason: 'done-2' })

  await git(f.repo, ['update-ref', 'refs/heads/' + iteration.branch, c2], { env: f.env })
  const delivered = await f.mergeIntoMain(c2)
  const delivery = f.stores.mainSettleStore.approve({
    spaceId: f.space.id, mainKey: REPO, mainNumber: 100, repoKey: REPO, candidateId: 'final-1',
    pr: { number: 3001, url: 'https://github.com/acme/widgets/pull/3001' },
    approval: { candidateCommit: c2, targetBranch: 'main', approvedBy: 'alice', approvedAt: NOW, instruction: 'approve', source: { kind: 'native-user-turn', sessionId: 'session-main-1', seq: 5, at: NOW } },
    target: { branch: 'main', head: f.baseCommit, verifiedAt: NOW },
  })
  f.stores.mainSettleStore.recordReceipt(delivery.id, { state: 'confirmed', phase: 'merge', prNumber: 3001, prUrl: 'https://github.com/acme/widgets/pull/3001', head: delivered, base: f.baseCommit, detail: 'merged' })
  f.stores.mainSettleStore.saveSummary({
    id: 'sum-1', spaceId: f.space.id, mainKey: REPO, mainNumber: 100, status: 'settled', generatedAt: NOW,
    repos: [{ repoKey: REPO, candidateId: 'final-1', status: 'delivered', pr: { number: 3001, url: 'https://github.com/acme/widgets/pull/3001' }, approvedVersion: c2, deliveredVersion: delivered, changes: [], risks: [], gaps: [], sources: [], detail: null, approvedBy: 'alice' }],
    remaining: [], mainClose: { at: NOW, eventId: 'evt-main-close' },
    mainCloseAttempt: { number: 100, state: 'closed', closedAt: NOW, responseAt: NOW },
    planFingerprint: planFingerprintOf(main),
    receipts: [{ state: 'confirmed', eventId: 'evt-main-close', phase: 'close', prNumber: null, prUrl: null, head: null, base: null, detail: 'closed', receivedAt: NOW }],
  })

  const plan = await planDeliveredCleanup({
    space: f.space, main: { key: REPO, number: 100 }, intake: main, scope: cleanupScopeOf(main),
    ...f.stores, exec: f.exec, sessionRecovery: f.sessionRecovery,
  })
  assert.equal(plan.delivery.settled, true)
  const wts = plan.resources.filter(r => r.kind === 'worktree')
  assert.equal(wts.length, 2)
  assert.ok(wts.every(r => r.action === 'reclaim'), JSON.stringify(wts.map(r => r.reasons)))
  assert.equal(wts[0].sharedGroup.primaryResourceId, wts[1].sharedGroup.primaryResourceId)
  assert.equal(plan.resources.find(r => r.kind === 'iteration-branch').action, 'reclaim')

  const result = await reclaimDeliveredResources(plan, {
    exec: f.exec, cleanupStore: f.cleanupStore, stores: f.stores, space: f.space,
    main: { key: REPO, number: 100 }, intakeStore: f.intakeStore, sessionRecovery: f.sessionRecovery,
  })
  assert.equal(result.status, 'completed', JSON.stringify(result.preserved))
  assert.equal(fs.existsSync(p1.record.path), false)
  assert.equal((await git(f.repo, ['branch', '--list', p1.record.branch])).stdout.trim(), '')
  assert.equal((await git(f.repo, ['branch', '--list', iteration.branch])).stdout.trim(), '')
  assert.equal(f.stores.worktreeStore.getById(p1.record.id).status, 'reclaimed')
  assert.equal(f.stores.worktreeStore.getById(p2.record.id).status, 'reclaimed')
})

test('preserves shared worktree when peer joins, acquires writer, dirties tree, has active review/adjudication, or commits are unsaved', async (t) => {
  const f = await initFixture(t)
  const i1 = f.makeIntake(1, 'Child 1', { parentKey: null, main: true })
  const i2 = f.makeIntake(2, 'Child 2', { parentKey: null, main: true })
  f.intakeStore.save(i1)
  f.intakeStore.save(i2)

  const p1 = await prepareIssueWorktree({
    space: f.space, intake: i1, slot: f.makeSlot(i1),
    store: f.stores.worktreeStore, exec: f.exec, env: f.env,
    sharedDelivery: { key: 'delivery-guards', mode: 'serial' },
  })
  const c1 = await f.commitIn(p1.record.path, 'c1.txt', '1\n', 'feat: c1')
  f.startExecution(i1, p1.record, 's1', { status: 'settled', releaseSeat: true })
  f.archiveSession('s1')
  await releaseIssueWorktreeWriter({ space: f.space, intake: i1, store: f.stores.worktreeStore, executionStore: f.stores.executionStore, exec: f.exec, reason: 'done-1' })

  // 1) Unsaved local-only commit (not in any durable ref) -> preserved!
  const unsaved = await planIdleWorktreeCleanup({
    space: f.space, intake: i1, ...f.stores, exec: f.exec, sessionRecovery: f.sessionRecovery,
  })
  assert.equal(unsaved.reclaimable.length, 0)
  assert.ok(codesOf(unsaved.resources[0]).includes('BRANCH_NOT_DELIVERED'))

  // Merge c1 into main so it is durably saved.
  await f.mergeIntoMain(c1)

  // 2) Active review / dirty file / writer held after planning all stop reclamation.
  const dirtyFile = path.join(p1.record.path, 'dirty.txt')
  fs.writeFileSync(dirtyFile, 'wip\n')
  const dirtyPlan = await planIdleWorktreeCleanup({
    space: f.space, intake: i1, ...f.stores, exec: f.exec, sessionRecovery: f.sessionRecovery,
  })
  assert.ok(codesOf(dirtyPlan.resources[0]).includes('UNCOMMITTED_CHANGES'))
  fs.rmSync(dirtyFile)

  const cleanPlan = await planIdleWorktreeCleanup({
    space: f.space, intake: i1, ...f.stores, exec: f.exec, sessionRecovery: f.sessionRecovery,
  })
  assert.equal(cleanPlan.reclaimable.length, 1)

  // Peer #2 joins AFTER planning -> reverify catches SHARED_USERS_CHANGED and preserves!
  const p2 = await prepareIssueWorktree({
    space: f.space, intake: i2, slot: f.makeSlot(i2),
    store: f.stores.worktreeStore, exec: f.exec, env: f.env,
    sharedDelivery: { key: 'delivery-guards', mode: 'serial' },
  })
  f.startExecution(i2, p2.record, 's2', { status: 'settled', releaseSeat: true })
  f.archiveSession('s2')

  const afterJoin = await reclaimDeliveredResources(cleanPlan, {
    exec: f.exec, stores: f.stores, space: f.space, intakeStore: f.intakeStore, sessionRecovery: f.sessionRecovery,
  })
  assert.equal(afterJoin.reclaimed.length, 0)
  assert.ok(String(afterJoin.preserved[0].outcome.detail).includes('SHARED_USERS_CHANGED'))
  assert.equal(fs.existsSync(p1.record.path), true)

  // Even releaseReclaimed directly refuses while writer is held or peer omitted.
  assert.throws(() => f.stores.worktreeStore.releaseReclaimed([p1.record.id], { reason: 'partial' }), err => err.code === 'SHARED_WORKTREE_USERS_REMAIN')
  assert.throws(() => f.stores.worktreeStore.releaseReclaimed([p1.record.id, p2.record.id], { reason: 'writer-held' }), err => err.code === 'SHARED_WORKTREE_WRITER_HELD')

  // Release writer lock, then re-plan with active review -> preserved!
  await releaseIssueWorktreeWriter({ space: f.space, intake: i2, store: f.stores.worktreeStore, executionStore: f.stores.executionStore, exec: f.exec, reason: 'done-2' })
  const e2 = f.stores.executionStore.getByIssue(REPO, 2)
  const activeRev = f.startReview(i2, e2, p2.record, c1)
  const revPlan = await planIdleWorktreeCleanup({
    space: f.space, intake: i2, ...f.stores, exec: f.exec, sessionRecovery: f.sessionRecovery,
  })
  assert.equal(revPlan.reclaimable.length, 0)
  assert.ok(revPlan.resources.some(r => codesOf(r).includes('REVIEW_ACTIVE')))

  // Pass review, test forbidden policy always wins in cleanup service.
  f.stores.reviewStore.submitRound(activeRev.id, {
    reviewerSessionId: 's-rev-2',
    axes: Object.fromEntries(REVIEW_AXES.map(axis => [axis, { checked: true, evidence: 'ok' }])),
    findings: [],
    skills: [],
    changedFiles: [],
    tests: [{ command: 'node --test', exitCode: 0, summary: 'pass', native: { sessionId: e2.sessionId, seq: 1, head: c1, cwd: p2.record.path } }],
  })
  f.archiveSession('s-rev-2')
  f.policyStore.setForbidden({ scope: 'space', id: f.space.id }, true, { action: 'cleanup' })
  const service = createCleanupService({
    stores: f.stores, cleanupStore: f.cleanupStore, intakeStore: f.intakeStore,
    authorizationStore: f.policyStore, grantStore: f.cleanupAuthStore,
    workspaceRegistry: null, sessionRecovery: f.sessionRecovery, exec: f.exec,
  })
  const denied = await service.executeIdle({ space: f.space, intake: i2 })
  assert.equal(denied.status, 'not-authorized')
  assert.equal(denied.decision.reason, 'forbidden')
  assert.equal(fs.existsSync(p1.record.path), true)
})

test('cross-space collision on shared worktree path or branch prevents reclamation', async (t) => {
  const f = await initFixture(t)
  const i1 = f.makeIntake(1, 'Child 1', { parentKey: null, main: true })
  f.intakeStore.save(i1)
  const p1 = await prepareIssueWorktree({
    space: f.space, intake: i1, slot: f.makeSlot(i1),
    store: f.stores.worktreeStore, exec: f.exec, env: f.env,
    sharedDelivery: { key: 'delivery-xspace', mode: 'serial' },
  })
  const c1 = await f.commitIn(p1.record.path, 'c1.txt', '1\n', 'feat: c1')
  await f.mergeIntoMain(c1)
  f.startExecution(i1, p1.record, 's1', { status: 'settled', releaseSeat: true })
  f.archiveSession('s1')
  await releaseIssueWorktreeWriter({ space: f.space, intake: i1, store: f.stores.worktreeStore, executionStore: f.stores.executionStore, exec: f.exec, reason: 'done-1' })

  // Simulate a forged/corrupted peer record in another space referencing the same sharedDelivery key and path.
  const collidingList = [
    ...f.stores.worktreeStore.list(),
    {
      ...structuredClone(p1.record),
      id: 'worktree-other-space',
      spaceId: 'space-2',
      number: 99,
      repoKey: 'github.com/other/widgets',
      writer: null,
    },
  ]
  const collidingStore = {
    ...f.stores.worktreeStore,
    list: () => collidingList,
  }
  const plan = await planIdleWorktreeCleanup({
    space: f.space, intake: i1, ...f.stores, worktreeStore: collidingStore, exec: f.exec, sessionRecovery: f.sessionRecovery,
  })
  assert.equal(plan.reclaimable.length, 0)
  assert.ok(codesOf(plan.resources[0]).includes('SHARED_CROSS_SPACE_USER'), JSON.stringify(plan.resources[0].reasons))
})

test('open-issue worktree pushed to a remote ref can be reclaimed after all checks pass, and active adjudication or moved remote ref preserves it', async (t) => {
  const f = await initFixture(t)
  const i1 = f.makeIntake(1, 'Remote saved 1', { parentKey: null, main: true })
  f.intakeStore.save(i1)
  const p1 = await prepareIssueWorktree({
    space: f.space, intake: i1, slot: f.makeSlot(i1),
    store: f.stores.worktreeStore, exec: f.exec, env: f.env,
    sharedDelivery: { key: 'delivery-remote', mode: 'serial' },
  })
  const c1 = await f.commitIn(p1.record.path, 'saved.txt', 'saved\n', 'feat: saved')
  const e1 = f.startExecution(i1, p1.record, 's1', { status: 'waiting-input', releaseSeat: true })
  const rev1 = f.startReview(i1, e1, p1.record, c1)
  f.archiveSession('s1')
  f.archiveSession('s-rev-1')
  await releaseIssueWorktreeWriter({ space: f.space, intake: i1, store: f.stores.worktreeStore, executionStore: f.stores.executionStore, exec: f.exec, reason: 'waiting' })

  // Push branch to remote ref so commit is durably saved outside the local branch (NOT merged to main).
  const remoteRef = 'refs/remotes/origin/' + p1.record.branch
  await git(f.repo, ['update-ref', remoteRef, c1], { env: f.env })

  // Active review -> preserve with REVIEW_ACTIVE.
  const withReview = await planIdleWorktreeCleanup({
    space: f.space, intake: i1, ...f.stores, exec: f.exec, sessionRecovery: f.sessionRecovery,
  })
  assert.equal(withReview.reclaimable.length, 0)
  assert.ok(codesOf(withReview.resources[0]).includes('REVIEW_ACTIVE'))

  // Pass review, then verify an unconcluded adjudication alone blocks reclamation with ADJUDICATION_ACTIVE.
  f.stores.reviewStore.submitRound(rev1.id, {
    reviewerSessionId: 's-rev-1',
    axes: Object.fromEntries(REVIEW_AXES.map(axis => [axis, { checked: true, evidence: 'ok' }])),
    findings: [], skills: [], changedFiles: [],
    tests: [{ command: 'node --test', exitCode: 0, summary: 'pass', native: { sessionId: 's1', seq: 1, head: c1, cwd: p1.record.path } }],
  })
  const adjStore = {
    list: () => [{
      id: 'adj-1', spaceId: f.space.id, issueKey: REPO + '#1', status: 'in-progress',
      adjudicator: { sessionId: 's-adj-1' }, executorSessionId: 's1', reviewerSessionId: 's-rev-1',
    }],
  }
  const withAdj = await planIdleWorktreeCleanup({
    space: f.space, intake: i1, ...f.stores, adjudicationStore: adjStore, exec: f.exec, sessionRecovery: f.sessionRecovery,
  })
  assert.equal(withAdj.reclaimable.length, 0)
  assert.deepEqual(codesOf(withAdj.resources[0]).filter(c => c !== 'SESSION_RECOVERY_UNVERIFIED'), ['ADJUDICATION_ACTIVE'])
  const plan = await planIdleWorktreeCleanup({
    space: f.space, intake: i1, ...f.stores, exec: f.exec, sessionRecovery: f.sessionRecovery,
  })
  assert.equal(plan.reclaimable.length, 1, JSON.stringify(plan.resources))
  assert.equal(plan.resources[0].targetRef, remoteRef)

  // If the remote ref disappears AFTER planning, reverify stops deletion so commits cannot be lost!
  await git(f.repo, ['update-ref', '-d', remoteRef], { env: f.env })
  const lostRef = await reclaimDeliveredResources(plan, {
    exec: f.exec, stores: f.stores, space: f.space, intakeStore: f.intakeStore, sessionRecovery: f.sessionRecovery,
  })
  assert.equal(lostRef.reclaimed.length, 0)
  assert.equal(fs.existsSync(p1.record.path), true)

  // Restore remote ref and reclaim cleanly -> local branch removed while commit remains safe on remote ref.
  await git(f.repo, ['update-ref', remoteRef, c1], { env: f.env })
  const reclaimed = await reclaimDeliveredResources(plan, {
    exec: f.exec, stores: f.stores, space: f.space, intakeStore: f.intakeStore, sessionRecovery: f.sessionRecovery,
  })
  assert.equal(reclaimed.status, 'completed', JSON.stringify(reclaimed.preserved))
  assert.equal(fs.existsSync(p1.record.path), false)
  assert.equal((await git(f.repo, ['branch', '--list', p1.record.branch])).stdout.trim(), '')
  assert.equal((await git(f.repo, ['rev-parse', remoteRef])).stdout.trim(), c1)
})

test('unresolved accepted, incomplete observed, and unknown delivery receipts all preserve the worktree', async (t) => {
  const f = await initFixture(t)
  const i1 = f.makeIntake(1, 'Receipt guard', { parentKey: null, main: true })
  f.intakeStore.save(i1)
  const p1 = await prepareIssueWorktree({
    space: f.space, intake: i1, slot: f.makeSlot(i1),
    store: f.stores.worktreeStore, exec: f.exec, env: f.env,
    sharedDelivery: { key: 'delivery-receipts', mode: 'serial' },
  })
  const c1 = await f.commitIn(p1.record.path, 'r1.txt', '1\n', 'feat: r1')
  await f.mergeIntoMain(c1)
  const e1 = f.startExecution(i1, p1.record, 's1', { status: 'waiting-verification', releaseSeat: true })
  f.archiveSession('s1')
  await releaseIssueWorktreeWriter({ space: f.space, intake: i1, store: f.stores.worktreeStore, executionStore: f.stores.executionStore, exec: f.exec, reason: 'waiting' })

  const cases = [
    { name: 'accepted without end', delivery: { id: 'd-1', sessionId: 's1', status: 'accepted', requestedAt: NOW, acceptedAt: NOW } },
    { name: 'accepted even with end metadata', delivery: { id: 'd-1', sessionId: 's1', status: 'accepted', requestedAt: NOW, acceptedAt: NOW, endKind: 'completed', endSeq: 2 } },
    { name: 'observed missing endKind', delivery: { id: 'd-1', sessionId: 's1', status: 'observed', requestedAt: NOW, acceptedAt: NOW, endSeq: 2 } },
    { name: 'observed missing endSeq', delivery: { id: 'd-1', sessionId: 's1', status: 'observed', requestedAt: NOW, acceptedAt: NOW, endKind: 'completed', endSeq: null } },
    { name: 'unknown receipt status', delivery: { id: 'd-1', sessionId: 's1', status: 'unknown', requestedAt: NOW } },
  ]
  for (const item of cases) {
    f.stores.executionStore.update(e1.id, next => { next.deliveries = [item.delivery] })
    const plan = await planIdleWorktreeCleanup({
      space: f.space, intake: i1, ...f.stores, exec: f.exec, sessionRecovery: f.sessionRecovery,
    })
    assert.equal(plan.reclaimable.length, 0, item.name)
    assert.ok(codesOf(plan.resources[0]).includes('DELIVERY_IN_FLIGHT'), item.name + ': ' + JSON.stringify(plan.resources[0].reasons))
  }

  // Rejected and fully ended observed receipts are both safe to proceed.
  for (const terminal of [
    { id: 'd-1', sessionId: 's1', status: 'rejected', requestedAt: NOW },
    { id: 'd-1', sessionId: 's1', status: 'observed', requestedAt: NOW, acceptedAt: NOW, endKind: 'completed', endSeq: 2 },
  ]) {
    f.stores.executionStore.update(e1.id, next => { next.deliveries = [terminal] })
    const plan = await planIdleWorktreeCleanup({
      space: f.space, intake: i1, ...f.stores, exec: f.exec, sessionRecovery: f.sessionRecovery,
    })
    assert.equal(plan.reclaimable.length, 1, JSON.stringify(plan.resources[0].reasons))
  }

  // If an incomplete observed receipt arrives AFTER planning, reverify stops deletion.
  const goodPlan = await planIdleWorktreeCleanup({
    space: f.space, intake: i1, ...f.stores, exec: f.exec, sessionRecovery: f.sessionRecovery,
  })
  assert.equal(goodPlan.reclaimable.length, 1)
  f.stores.executionStore.update(e1.id, next => {
    next.deliveries = [{ id: 'd-2', sessionId: 's1', status: 'observed', requestedAt: NOW, endKind: null, endSeq: null }]
  })
  const blocked = await reclaimDeliveredResources(goodPlan, {
    exec: f.exec, stores: f.stores, space: f.space, intakeStore: f.intakeStore, sessionRecovery: f.sessionRecovery,
  })
  assert.equal(blocked.reclaimed.length, 0)
  assert.ok(String(blocked.preserved[0].outcome.detail).includes('DELIVERY_IN_FLIGHT'))
  assert.equal(fs.existsSync(p1.record.path), true)
})

function makeAssignment(hex, overrides = {}) {
  return {
    assignmentId: 'pa-' + hex.padStart(16, '0').slice(0, 16),
    sessionId: 's-part-1',
    workspaceId: 'ws-1',
    summaryOwnerSessionId: null,
    label: 'reviewer-helper',
    kind: 'participant',
    stepIds: ['step-1'],
    apps: ['web'],
    contextMode: 'isolated',
    continuityReason: null,
    assignedBySessionId: 's-main',
    assignedByRole: 'owner',
    assignedAt: NOW,
    status: 'assigned',
    delivery: { requestId: 'req-' + hex, status: 'delivered', deliveredAt: NOW, confirmedBy: 'events', userSeq: 1, error: null },
    receipts: {},
    lastReport: null,
    ...overrides,
  }
}

function makeIssueEntry(issueKey, repoKey, number, spaceId, assignments) {
  return { issueKey, repoKey, number, spaceId, primaryExecutorSessionId: 's1', assignments, updatedAt: NOW }
}

test('production participationStore.listIssues() blocks active, cross-space path, unknown delivery, waiting, late-joining, and unreadable participants', async (t) => {
  const f = await initFixture(t)
  const i1 = f.makeIntake(1, 'Part guard', { parentKey: null, main: true })
  f.intakeStore.save(i1)
  const p1 = await prepareIssueWorktree({
    space: f.space, intake: i1, slot: f.makeSlot(i1),
    store: f.stores.worktreeStore, exec: f.exec, env: f.env,
    sharedDelivery: { key: 'delivery-part', mode: 'serial' },
  })
  const c1 = await f.commitIn(p1.record.path, 'p1.txt', '1\n', 'feat: p1')
  await f.mergeIntoMain(c1)
  f.startExecution(i1, p1.record, 's1', { status: 'waiting-input', releaseSeat: true })
  f.archiveSession('s1')
  await releaseIssueWorktreeWriter({ space: f.space, intake: i1, store: f.stores.worktreeStore, executionStore: f.stores.executionStore, exec: f.exec, reason: 'waiting' })

  const participationStore = openParticipationStore(path.join(f.state, 'participations.json'))
  const otherRepoKey = 'github.com/other/repo'
  const otherIssueKey = otherRepoKey + '#99'
  const otherSpace = { id: 'space-other' }

  // Active participant on the issue blocks reclamation.
  participationStore.saveIssue(makeIssueEntry(REPO + '#1', REPO, 1, f.space.id, [makeAssignment('1', { sessionId: 's-part-1', status: 'assigned' })]))
  const activePlan = await planIdleWorktreeCleanup({
    space: f.space, intake: i1, ...f.stores, participationStore, exec: f.exec, sessionRecovery: f.sessionRecovery,
  })
  assert.equal(activePlan.reclaimable.length, 0)
  assert.ok(codesOf(activePlan.resources[0]).includes('PARTICIPANT_ACTIVE'))

  // Cross-space participant on a DIFFERENT physical path does not falsely block.
  const otherRepoIdentity = path.join(f.root, 'other-repo', '.git')
  const distinctWorktreeStore = {
    ...f.stores.worktreeStore,
    list: () => [
      ...f.stores.worktreeStore.list(),
      { ...p1.record, id: 'wt-other-diff', spaceId: otherSpace.id, repoKey: otherRepoKey, repoIdentity: otherRepoIdentity, branch: 'hive/other-99', number: 99, path: path.join(f.root, 'other-wt-diff'), sharedDelivery: null, writer: null },
    ],
  }
  participationStore.saveIssue(makeIssueEntry(REPO + '#1', REPO, 1, f.space.id, []))
  participationStore.saveIssue(makeIssueEntry(otherIssueKey, otherRepoKey, 99, otherSpace.id, [makeAssignment('2', { sessionId: 's-part-x', status: 'assigned' })]))
  const otherPathPlan = await planIdleWorktreeCleanup({
    space: f.space, intake: i1, ...f.stores, worktreeStore: distinctWorktreeStore, participationStore, exec: f.exec, sessionRecovery: f.sessionRecovery,
  })
  assert.equal(otherPathPlan.reclaimable.length, 1, JSON.stringify(otherPathPlan.resources[0].reasons))

  // Cross-space active participant sharing the SAME physical path (resolved via worktreeStore, no worktreePath on participation entry) blocks.
  const sharedPathWorktreeStore = {
    ...f.stores.worktreeStore,
    list: () => [
      ...f.stores.worktreeStore.list(),
      { ...p1.record, id: 'wt-other-same', spaceId: otherSpace.id, repoKey: otherRepoKey, repoIdentity: otherRepoIdentity, branch: 'hive/other-99', number: 99, path: p1.record.path, sharedDelivery: null, writer: null },
    ],
  }
  const crossPlan = await planIdleWorktreeCleanup({
    space: f.space, intake: i1, ...f.stores, worktreeStore: sharedPathWorktreeStore, participationStore, exec: f.exec, sessionRecovery: f.sessionRecovery,
  })
  assert.equal(crossPlan.reclaimable.length, 0)
  assert.ok(codesOf(crossPlan.resources[0]).includes('PARTICIPANT_ACTIVE'))
  assert.ok(crossPlan.resources[0].reasons.some(r => String(r.detail).includes('跨空间共用路径')))
  // Cross-space active participant sharing the SAME physical path via executionStore (no worktreeStore peer) also blocks.
  const crossExecStore = {
    ...f.stores.executionStore,
    list: () => [
      ...f.stores.executionStore.list(),
      { id: 'exec-other-99', spaceId: otherSpace.id, repoKey: otherRepoKey, number: 99, worktreePath: p1.record.path, status: 'settled', seats: [], deliveries: [] },
    ],
  }
  const crossExecPlan = await planIdleWorktreeCleanup({
    space: f.space, intake: i1, ...f.stores, executionStore: crossExecStore, participationStore, exec: f.exec, sessionRecovery: f.sessionRecovery,
  })
  assert.equal(crossExecPlan.reclaimable.length, 0)
  assert.ok(codesOf(crossExecPlan.resources[0]).includes('PARTICIPANT_ACTIVE'))
  assert.ok(crossExecPlan.resources[0].reasons.some(r => String(r.detail).includes('跨空间共用路径')))
  participationStore.saveIssue(makeIssueEntry(otherIssueKey, otherRepoKey, 99, otherSpace.id, []))

  // Unknown delivery always blocks (both dispatch-unknown and cancelled with delivery-unknown).
  for (const [hex, status, deliveryStatus] of [
    ['3', 'dispatch-unknown', 'delivery-unknown'],
    ['4', 'cancelled', 'delivery-unknown'],
    ['5', 'dispatching', 'pending'],
  ]) {
    participationStore.saveIssue(makeIssueEntry(REPO + '#1', REPO, 1, f.space.id, [
      makeAssignment(hex, { sessionId: 's-part-1', status, delivery: { requestId: 'req-' + hex, status: deliveryStatus, deliveredAt: null, confirmedBy: null, userSeq: null, error: 'timeout' } }),
    ]))
    const unkPlan = await planIdleWorktreeCleanup({
      space: f.space, intake: i1, ...f.stores, participationStore, exec: f.exec, sessionRecovery: f.sessionRecovery,
    })
    assert.equal(unkPlan.reclaimable.length, 0, status + '/' + deliveryStatus)
    assert.ok(codesOf(unkPlan.resources[0]).includes('PARTICIPANT_ACTIVE'), status + '/' + deliveryStatus)
  }

  // Waiting, waiting-capacity, paused, and reported participants are not exited and still block.
  for (const [hex, status, extra] of [
    ['6', 'waiting', { wait: { active: true, condition: 'upstream', version: null, planDigest: 'd', commentUrl: null, registeredAt: NOW, registeredBySessionId: 's-part-1', previousStatus: 'assigned', resolvedAt: null, resolvedBySessionId: null, resolution: null } }],
    ['7', 'waiting-capacity', { delivery: { requestId: 'req-7', status: 'gated', deliveredAt: null, confirmedBy: null, userSeq: null, error: 'full' } }],
    ['8', 'paused', { delivery: { requestId: 'req-8', status: 'gated', deliveredAt: null, confirmedBy: null, userSeq: null, error: 'paused' } }],
    ['9', 'reported', {}],
  ]) {
    participationStore.saveIssue(makeIssueEntry(REPO + '#1', REPO, 1, f.space.id, [
      makeAssignment(hex, { sessionId: 's-part-1', status, ...extra }),
    ]))
    const waitPlan = await planIdleWorktreeCleanup({
      space: f.space, intake: i1, ...f.stores, participationStore, exec: f.exec, sessionRecovery: f.sessionRecovery,
    })
    assert.equal(waitPlan.reclaimable.length, 0, status)
    assert.ok(codesOf(waitPlan.resources[0]).includes('PARTICIPANT_ACTIVE'), status)
  }

  // Unreadable participationStore (missing listIssues, throwing, invalid shape, malformed entry) fails closed.
  for (const badStore of [
    { list: () => [] },
    { listIssues: () => { throw new Error('disk offline') } },
    { listIssues: () => 'invalid' },
    { listIssues: () => [{ issueKey: REPO + '#1' }] },
  ]) {
    const brokenPlan = await planIdleWorktreeCleanup({
      space: f.space, intake: i1, ...f.stores,
      participationStore: badStore,
      exec: f.exec, sessionRecovery: f.sessionRecovery,
    })
    assert.equal(brokenPlan.reclaimable.length, 0)
    assert.ok(codesOf(brokenPlan.resources[0]).includes('PARTICIPATION_UNREADABLE'))
  }

  // Released/exited participant (status: 'cancelled') without archived session fails recovery; once archived, plan succeeds.
  participationStore.saveIssue(makeIssueEntry(REPO + '#1', REPO, 1, f.space.id, [
    makeAssignment('a', { sessionId: 's-part-1', status: 'cancelled', releasedAt: NOW, releasedBySessionId: 's-main', releaseReason: 'done' }),
  ]))
  const unprovenPlan = await planIdleWorktreeCleanup({
    space: f.space, intake: i1, ...f.stores, participationStore, exec: f.exec, sessionRecovery: f.sessionRecovery,
  })
  assert.equal(unprovenPlan.reclaimable.length, 0)
  assert.ok(codesOf(unprovenPlan.resources[0]).includes('SESSION_RECOVERY_UNVERIFIED'))

  f.archiveSession('s-part-1')
  const readyPlan = await planIdleWorktreeCleanup({
    space: f.space, intake: i1, ...f.stores, participationStore, exec: f.exec, sessionRecovery: f.sessionRecovery,
  })
  assert.equal(readyPlan.reclaimable.length, 1, JSON.stringify(readyPlan.resources[0].reasons))

  // Late active participant joining after planning stops reclamation.
  participationStore.saveIssue(makeIssueEntry(REPO + '#1', REPO, 1, f.space.id, [
    makeAssignment('a', { sessionId: 's-part-1', status: 'cancelled', releasedAt: NOW, releasedBySessionId: 's-main', releaseReason: 'done' }),
    makeAssignment('b', { sessionId: 's-part-late', status: 'assigned' }),
  ]))
  const lateBlocked = await reclaimDeliveredResources(readyPlan, {
    exec: f.exec,
    stores: { ...f.stores, participationStore },
    space: f.space, intakeStore: f.intakeStore, sessionRecovery: f.sessionRecovery,
  })
  assert.equal(lateBlocked.reclaimed.length, 0)
  assert.ok(String(lateBlocked.preserved[0].outcome.detail).includes('PARTICIPANT_ACTIVE'))
  assert.equal(fs.existsSync(p1.record.path), true)
})

test('production apply entry wires idle preview tool and /hive-cleanup-auth *-idle commands with strict default authorization', async (t) => {
  const f = await initFixture(t)
  const hiveStore = openHiveStore(path.join(f.state, 'spaces.json'))
  const created = hiveStore.createSpace({ name: 'Acme' })
  hiveStore.bindWorkspace({
    spaceId: created.id,
    workspace: { id: 'ws-1', title: 'repo', path: f.repo },
    repoFacts: {
      remote: { name: 'origin', url: 'https://github.com/acme/widgets.git', host: 'github.com', owner: 'acme', repo: 'widgets' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'main', source: 'local', ref: 'refs/heads/main', remote: 'origin' },
    },
  })
  const space = hiveStore.getSpace(created.id)
  const intakeStore = openIntakeStore(path.join(f.state, 'intakes.json'))
  const mkRef = number => ({ key: REPO + '#' + number, repoKey: REPO, host: 'github.com', owner: 'acme', repo: 'widgets', number })
  const mkIssue = (number, state = 'OPEN') => ({
    url: 'https://github.com/acme/widgets/issues/' + number,
    title: 'Issue ' + number,
    state,
    labels: [],
    bodyExcerpt: '',
    bodyTruncated: false,
    updatedAt: NOW,
    closedAt: state === 'CLOSED' ? NOW : null,
  })
  const rootItem = { role: 'root', included: true, cancelled: false, key: REPO + '#100', repoKey: REPO, number: 100 }
  const child1 = { role: 'child', included: true, cancelled: false, key: REPO + '#1', repoKey: REPO, number: 1, parentKey: REPO + '#100' }
  const child2 = { role: 'child', included: true, cancelled: false, key: REPO + '#2', repoKey: REPO, number: 2, parentKey: REPO + '#100' }
  intakeStore.takeOverPlan({
    space,
    rootRef: mkRef(100),
    rootIssue: mkIssue(100, 'OPEN'),
    plan: { version: 1, items: [rootItem, child1, child2] },
    included: [
      { ref: mkRef(1), issue: mkIssue(1, 'CLOSED'), item: child1 },
      { ref: mkRef(2), issue: mkIssue(2, 'OPEN'), item: child2 },
    ],
    sessionId: 's-main',
    startRequested: true,
  })
  const i1 = intakeStore.getTakeover(mkRef(1))
  const i2 = intakeStore.getTakeover(mkRef(2))

  // Prepare shared worktree for #1 and #2, commit both, save to main, leave #2 OPEN and waiting.
  const p1 = await prepareIssueWorktree({
    space, intake: i1, slot: { ...f.makeSlot(i1), spaceId: space.id },
    store: f.stores.worktreeStore, iterationStore: f.stores.iterationStore, exec: f.exec, env: f.env,
    sharedDelivery: { key: 'delivery-prod', mode: 'serial' },
  })
  const c1 = await f.commitIn(p1.record.path, 'prod-1.txt', '1\n', 'feat: prod-1')
  const e1 = f.stores.executionStore.acquireSeat({ space, intake: i1, slot: { ...f.makeSlot(i1), spaceId: space.id } }).record
  f.stores.executionStore.update(e1.id, next => {
    next.status = 'settled'; next.originalSessionId = 's1'; next.sessionId = 's1'
    next.sessions = [{ sessionId: 's1', openedAt: NOW, reason: 'initial', replaces: null, verifiedAt: NOW, workspaceId: 'ws-1' }]
    next.worktreeId = p1.record.id; next.worktreePath = p1.record.path; next.branch = p1.record.branch
    next.baseCommit = p1.record.baseCommit; next.issueBaseCommit = p1.record.baseCommit; next.sharedDelivery = p1.record.sharedDelivery
    next.deliveries = [{ id: 'd-prod-1', idempotencyKey: 'idem-prod-1', sessionId: 's1', status: 'observed', requestedAt: NOW, acceptedAt: NOW, observedAt: NOW, endKind: 'completed', endSeq: 1 }]
  })
  f.stores.executionStore.releaseSeat(e1.id, { reason: 'done', evidence: {} })
  await releaseIssueWorktreeWriter({ space, intake: i1, store: f.stores.worktreeStore, executionStore: f.stores.executionStore, exec: f.exec, reason: 'done-1' })

  const p2 = await prepareIssueWorktree({
    space, intake: i2, slot: { ...f.makeSlot(i2), spaceId: space.id },
    store: f.stores.worktreeStore, iterationStore: f.stores.iterationStore, exec: f.exec, env: f.env,
    sharedDelivery: { key: 'delivery-prod', mode: 'serial' },
  })
  const c2 = await f.commitIn(p2.record.path, 'prod-2.txt', '2\n', 'feat: prod-2')
  await f.mergeIntoMain(c2)
  const e2 = f.stores.executionStore.acquireSeat({ space, intake: i2, slot: { ...f.makeSlot(i2), spaceId: space.id } }).record
  f.stores.executionStore.update(e2.id, next => {
    next.status = 'waiting-verification'; next.originalSessionId = 's2'; next.sessionId = 's2'
    next.sessions = [{ sessionId: 's2', openedAt: NOW, reason: 'initial', replaces: null, verifiedAt: NOW, workspaceId: 'ws-1' }]
    next.worktreeId = p2.record.id; next.worktreePath = p2.record.path; next.branch = p2.record.branch
    next.baseCommit = p2.record.baseCommit; next.issueBaseCommit = p2.record.issueBaseCommit; next.sharedDelivery = p2.record.sharedDelivery
    next.deliveries = [{ id: 'd-prod-2', idempotencyKey: 'idem-prod-2', sessionId: 's2', status: 'observed', requestedAt: NOW, acceptedAt: NOW, observedAt: NOW, endKind: 'idle', endSeq: 2 }]
  })
  f.stores.executionStore.releaseSeat(e2.id, { reason: 'waiting', evidence: {} })
  await releaseIssueWorktreeWriter({ space, intake: i2, store: f.stores.worktreeStore, executionStore: f.stores.executionStore, exec: f.exec, reason: 'waiting' })
  f.archiveSession('s1')
  f.archiveSession('s2')

  const participationsFile = path.join(f.state, 'participations.json')
  const seedParticipationStore = openParticipationStore(participationsFile)
  seedParticipationStore.saveIssue(makeIssueEntry(REPO + '#2', REPO, 2, space.id, [
    makeAssignment('c', { sessionId: 's-part-prod', status: 'assigned' }),
  ]))

  const policyStore = openStartAuthorizationStore({ filePath: path.join(f.state, 'start-authorization.json') })
  const archivedSessions = []
  const registry = {
    pinnedSessionIds: [],
    archivedSessionIds: [],
    workspaces: new Map([['ws-1', { id: 'ws-1', path: f.repo, sessionIds: ['s-main', 's1', 's2', 's-part-prod'] }]]),
    list() { return [...this.workspaces.values()] },
    get(id) { return this.workspaces.get(id) },
    dirOf(id) { return this.workspaces.get(id)?.path ?? null },
    archiveSession: async id => { archivedSessions.push(id) },
  }
  const noop = () => {}
  const mainAgent = { id: 's-main', session: { id: 's-main', header: { origin: 'user', cwd: f.repo } } }
  const outsider = { id: 's-other', session: { id: 's-other', header: { origin: 'user', cwd: f.repo } } }
  const bootPlugin = async () => {
    const capturedTools = []
    const capturedCommands = []
    const services = {
      tools: { register: def => capturedTools.push(def) },
      logger: { info: noop, warn: noop, error: noop, debug: noop },
      workspaceRegistry: registry,
      sessionController: { events: async () => ({ records: [], hasMore: false }) },
      sessions: {}, agents: {}, permissionPresets: {}, jobs: {}, subagents: {}, userQuestions: {},
      commands: { register: def => { capturedCommands.push(def); return noop } },
    }
    const ctx = {
      get: name => services[name],
      on: noop, emit: noop, effect: noop, reflect: { provide: noop },
      workspaceRegistry: registry,
      tools: services.tools, commands: services.commands, userQuestions: services.userQuestions,
      inject: (_deps, cb) => cb(ctx),
    }
    // Boot with DEFAULT autoCleanup (false) and NO injected participationStore mock!
    apply(ctx, {
      stateDir: f.state,
      startAuthorizationStore: policyStore,
      sessionRecovery: f.sessionRecovery,
    })
    const lifecycleTool = capturedTools.find(item => item.name === 'hive_lifecycle')
    await resumeManagement(lifecycleTool, mainAgent.id, f.repo)
    return {
      idleTool: capturedTools.find(item => item.name === 'hive_preview_idle_worktree_cleanup'),
      cmd: capturedCommands.find(item => item.name === 'hive-cleanup-auth'),
    }
  }
  let { idleTool, cmd } = await bootPlugin()

  assert.ok(idleTool, 'hive_preview_idle_worktree_cleanup tool registered')
  assert.ok(cmd, 'hive-cleanup-auth command registered')

  // 1) Active participant blocks reclamation via real read-only tool (uses owner/repo#N like hive_preview_main_cleanup).
  const childRef = REPO + '#2'
  const shortChildRef = 'acme/widgets#2'
  const blockedPreview = await idleTool.execute({ reference: shortChildRef }, { agent: mainAgent })
  assert.equal(blockedPreview.preview.mode, 'idle')
  assert.equal(blockedPreview.preview.reclaimable.length, 0)
  assert.ok(blockedPreview.preview.preserved.some(item => item.reasons.some(r => r.code === 'PARTICIPANT_ACTIVE')))
  const blockedExec = await cmd.handler({ rawInput: '/hive-cleanup-auth execute-idle ' + childRef, agent: mainAgent })
  assert.equal(blockedExec.kind, 'success', blockedExec.text)
  assert.ok(blockedExec.text.includes('未授权'), blockedExec.text)
  assert.equal(fs.existsSync(p1.record.path), true)

  // 2) Participant exits (cancelled in participations.json) & session archived -> reload apply -> read-only preview shows reclaimable, zero deletion.
  const departed = makeAssignment('c', { sessionId: 's-part-prod', status: 'cancelled', releasedAt: NOW, releasedBySessionId: 's-main', releaseReason: 'done' })
  const storeDeparted = assignment => seedParticipationStore.saveIssue(makeIssueEntry(childRef, REPO, 2, space.id, [assignment]))
  storeDeparted(departed)
  f.archiveSession('s-part-prod')
  const resourceStore = openExclusiveResourceStore(path.join(f.state, 'exclusive-resources.json'))
  const deviceOwner = { spaceId: space.id, issueKey: childRef, sessionId: departed.sessionId }
  const heldDevice = resourceStore.request({ ...deviceOwner, resourceId: 'android:fixture-private', ownerKind: 'participant', assignmentId: departed.assignmentId })
  assert.equal(heldDevice.status, 'held')
  ;({ idleTool } = await bootPlugin())
  const heldPreview = await idleTool.execute({ reference: shortChildRef }, { agent: mainAgent })
  assert.equal(heldPreview.preview.reclaimable.length, 0)
  assert.ok(heldPreview.preview.preserved.some(item => item.reasons.some(r => r.code === 'RESOURCE_HELD')))
  assert.doesNotMatch(JSON.stringify(heldPreview), /fixture-private/)
  const freshResourceStore = openExclusiveResourceStore(path.join(f.state, 'exclusive-resources.json'))
  assert.equal(freshResourceStore.release({ ...deviceOwner, requestId: heldDevice.requestId }).released, true)
  storeDeparted({ ...departed, resourceWakeReceipts: { ['hive-resource-' + heldDevice.requestId]: { status: 'unknown' } } })
  ;({ idleTool } = await bootPlugin())
  const unknownPreview = await idleTool.execute({ reference: shortChildRef }, { agent: mainAgent })
  assert.equal(unknownPreview.preview.reclaimable.length, 0)
  assert.ok(unknownPreview.preview.preserved.some(item => item.reasons.some(r => r.code === 'PARTICIPANT_ACTIVE')))
  assert.equal(fs.existsSync(p1.record.path), true)
  storeDeparted(departed)
  ;({ idleTool, cmd } = await bootPlugin())
  const readyPreview = await idleTool.execute({ reference: shortChildRef }, { agent: mainAgent })
  assert.equal(readyPreview.preview.reclaimable.length, 2, JSON.stringify(readyPreview.preview.preserved))
  assert.match(readyPreview.preview.planDigest, /^[0-9a-f]{64}$/)
  assert.equal(fs.existsSync(p1.record.path), true)

  // 3) Default manual policy refuses execute-idle with zero deletion.
  const unauth = await cmd.handler({ rawInput: '/hive-cleanup-auth execute-idle ' + childRef, agent: mainAgent })
  assert.equal(unauth.kind, 'success', unauth.text)
  assert.ok(unauth.text.includes('未授权'), unauth.text)
  assert.equal(fs.existsSync(p1.record.path), true)

  // 4) Non-main session cannot approve-idle.
  const deniedApprove = await cmd.handler({ rawInput: '/hive-cleanup-auth approve-idle ' + childRef, agent: outsider })
  assert.equal(deniedApprove.kind, 'error')

  // 5) Main session previews & approves idle reclaim; forbidden overrides grant!
  const cmdPreview = await cmd.handler({ rawInput: '/hive-cleanup-auth preview-idle ' + childRef, agent: mainAgent })
  assert.equal(cmdPreview.kind, 'success', cmdPreview.text)
  assert.ok(cmdPreview.text.includes('approve-idle'), cmdPreview.text)
  const approved = await cmd.handler({ rawInput: '/hive-cleanup-auth approve-idle ' + childRef, agent: mainAgent })
  assert.equal(approved.kind, 'success', approved.text)
  policyStore.setForbidden({ scope: 'space', id: space.id }, true, { action: 'cleanup' })
  const forbiddenExec = await cmd.handler({ rawInput: '/hive-cleanup-auth execute-idle ' + childRef, agent: mainAgent })
  assert.equal(forbiddenExec.kind, 'success', forbiddenExec.text)
  assert.ok(forbiddenExec.text.includes('未授权'), forbiddenExec.text)
  assert.equal(fs.existsSync(p1.record.path), true)

  // 6) Clear forbidden, re-approve on fresh policy revision, then execute-idle succeeds!
  policyStore.setForbidden({ scope: 'space', id: space.id }, false, { action: 'cleanup' })
  const approved2 = await cmd.handler({ rawInput: '/hive-cleanup-auth approve-idle ' + childRef, agent: mainAgent })
  assert.equal(approved2.kind, 'success', approved2.text)

  // Verify a grant approved for idle mode cannot be reused for delivered mode.
  const deliveredExec = await cmd.handler({ rawInput: '/hive-cleanup-auth execute ' + REPO + '#100', agent: mainAgent })
  assert.equal(deliveredExec.kind, 'success', deliveredExec.text)
  assert.ok(deliveredExec.text.includes('未授权'), deliveredExec.text)

  const executed = await cmd.handler({ rawInput: '/hive-cleanup-auth execute-idle ' + childRef, agent: mainAgent })
  assert.equal(executed.kind, 'success', executed.text)
  assert.ok(executed.text.includes('completed'), executed.text)
  assert.equal(fs.existsSync(p1.record.path), false)
  assert.equal((await git(f.repo, ['branch', '--list', p1.record.branch])).stdout.trim(), '')
  assert.deepEqual(archivedSessions, [])
  const persistedWt = openWorktreeStore(path.join(f.state, 'worktrees.json'))
  assert.equal(persistedWt.getById(p1.record.id).status, 'reclaimed')
  assert.equal(persistedWt.getById(p2.record.id).status, 'reclaimed')

  // 7) Single-use grant cannot be replayed.
  const replay = await cmd.handler({ rawInput: '/hive-cleanup-auth execute-idle ' + childRef, agent: mainAgent })
  assert.equal(replay.kind, 'success', replay.text)
  assert.ok(replay.text.includes('未授权'), replay.text)
  assert.ok(c1 && c2)
})

function makeHelperAssignment(hex, overrides = {}) {
  return {
    ...makeAssignment(hex, {
      sessionId: null,
      workspaceId: null,
      summaryOwnerSessionId: 's1',
      assignedBySessionId: 's1',
      label: 'temp-helper',
      kind: 'temporary_helper',
      stepIds: ['S1.3'],
      status: 'reported',
      delivery: { requestId: null, status: 'lead-managed', deliveredAt: NOW, confirmedBy: 'lead-summary', userSeq: null, error: null },
      lastReport: {
        reportedBySessionId: 's1',
        reportedByKind: 'lead_summary',
        reportedAt: NOW,
        receiptId: 'rcpt-h-' + hex,
        steps: [{ id: 'S1.3', status: 'completed' }],
        summary: '已汇总临时核对',
        evidence: ['log-ok'],
        commentDigest: 'a'.repeat(64),
        commentUrl: 'https://github.com/acme/widgets/issues/1#issuecomment-1',
      },
      ...overrides,
    }),
  }
}

test('temporary_helper exits safely only with verified lead_summary completion, no in-flight work, and settled sessions; formal participant reported stays blocked', async (t) => {
  const f = await initFixture(t)
  const i1 = f.makeIntake(1, 'Helper exit', { parentKey: null, main: true })
  f.intakeStore.save(i1)
  const p1 = await prepareIssueWorktree({
    space: f.space, intake: i1, slot: f.makeSlot(i1),
    store: f.stores.worktreeStore, exec: f.exec, env: f.env,
    sharedDelivery: { key: 'delivery-helper', mode: 'serial' },
  })
  const c1 = await f.commitIn(p1.record.path, 'h1.txt', '1\n', 'feat: h1')
  await f.mergeIntoMain(c1)
  const e1 = f.startExecution(i1, p1.record, 's1', { status: 'waiting-input', releaseSeat: true })
  await releaseIssueWorktreeWriter({ space: f.space, intake: i1, store: f.stores.worktreeStore, executionStore: f.stores.executionStore, exec: f.exec, reason: 'waiting' })
  const participationStore = openParticipationStore(path.join(f.state, 'participations.json'))

  // 1) Formal participant with status=reported must NEVER be cleared, even if carrying forged lead_summary metadata.
  participationStore.saveIssue(makeIssueEntry(REPO + '#1', REPO, 1, f.space.id, [
    makeAssignment('f1', {
      sessionId: 's-part-1',
      status: 'reported',
      stepIds: ['S1.3'],
      lastReport: makeHelperAssignment('f1').lastReport,
    }),
  ]))
  f.archiveSession('s1')
  f.archiveSession('s-part-1')
  const formalReportedPlan = await planIdleWorktreeCleanup({
    space: f.space, intake: i1, ...f.stores, participationStore, exec: f.exec, sessionRecovery: f.sessionRecovery,
  })
  assert.equal(formalReportedPlan.reclaimable.length, 0)
  assert.ok(codesOf(formalReportedPlan.resources[0]).includes('PARTICIPANT_ACTIVE'))

  // 2) Legacy/unknown record without kind and status=reported must stay blocked.
  participationStore.saveIssue(makeIssueEntry(REPO + '#1', REPO, 1, f.space.id, [
    { ...makeHelperAssignment('f2'), kind: 'participant' },
  ]))
  const kindParticipantPlan = await planIdleWorktreeCleanup({
    space: f.space, intake: i1, ...f.stores, participationStore, exec: f.exec, sessionRecovery: f.sessionRecovery,
  })
  assert.equal(kindParticipantPlan.reclaimable.length, 0)
  assert.ok(codesOf(kindParticipantPlan.resources[0]).includes('PARTICIPANT_ACTIVE'))

  // 3) Negative temporary_helper cases: missing summary, incomplete steps, non-terminal step, bad delivery, wait, seat, sessionId, missing digest/owner.
  const helperNegatives = [
    ['assigned-no-report', makeHelperAssignment('01', { status: 'assigned', lastReport: null })],
    ['non-lead-summary', makeHelperAssignment('02', { lastReport: { ...makeHelperAssignment('02').lastReport, reportedByKind: 'participant' } })],
    ['missing-comment-digest', makeHelperAssignment('03', { lastReport: { ...makeHelperAssignment('03').lastReport, commentDigest: null } })],
    ['missing-owner-session', makeHelperAssignment('04', { summaryOwnerSessionId: null })],
    ['missing-reported-at', makeHelperAssignment('05', { lastReport: { ...makeHelperAssignment('05').lastReport, reportedAt: null } })],
    ['partial-steps', makeHelperAssignment('06', { stepIds: ['S1.3', 'S1.4'], lastReport: { ...makeHelperAssignment('06').lastReport, steps: [{ id: 'S1.3', status: 'completed' }] } })],
    ['step-pending', makeHelperAssignment('07', { lastReport: { ...makeHelperAssignment('07').lastReport, steps: [{ id: 'S1.3', status: 'pending' }] } })],
    ['step-in-progress', makeHelperAssignment('08', { lastReport: { ...makeHelperAssignment('08').lastReport, steps: [{ id: 'S1.3', status: 'in_progress' }] } })],
    ['step-blocked', makeHelperAssignment('09', { lastReport: { ...makeHelperAssignment('09').lastReport, steps: [{ id: 'S1.3', status: 'blocked' }] } })],
    ['step-failed', makeHelperAssignment('0a', { lastReport: { ...makeHelperAssignment('0a').lastReport, steps: [{ id: 'S1.3', status: 'failed' }] } })],
    ['dup-step-with-nonterminal', makeHelperAssignment('0b', { lastReport: { ...makeHelperAssignment('0b').lastReport, steps: [{ id: 'S1.3', status: 'completed' }, { id: 'S1.3', status: 'in_progress' }] } })],
    ['delivery-unknown', makeHelperAssignment('0c', { delivery: { requestId: null, status: 'delivery-unknown', deliveredAt: null, confirmedBy: null, userSeq: null, error: 'lost' } })],
    ['delivery-pending', makeHelperAssignment('0d', { delivery: { requestId: null, status: 'pending', deliveredAt: null, confirmedBy: null, userSeq: null, error: null } })],
    ['active-wait', makeHelperAssignment('0e', { wait: { active: true, condition: 'ci', version: null, planDigest: 'd', commentUrl: null, registeredAt: NOW, registeredBySessionId: 's1', previousStatus: 'assigned', resolvedAt: null, resolvedBySessionId: null, resolution: null } })],
    ['active-flag', makeHelperAssignment('0f', { active: true })],
    ['held-seat', makeHelperAssignment('10', { seat: { status: 'held' } })],
    ['unexpected-session-id', makeHelperAssignment('11', { sessionId: 's-part-1' })],
  ]
  for (const [label, entry] of helperNegatives) {
    participationStore.saveIssue(makeIssueEntry(REPO + '#1', REPO, 1, f.space.id, [entry]))
    const negPlan = await planIdleWorktreeCleanup({
      space: f.space, intake: i1, ...f.stores, participationStore, exec: f.exec, sessionRecovery: f.sessionRecovery,
    })
    assert.equal(negPlan.reclaimable.length, 0, label)
    assert.ok(codesOf(negPlan.resources[0]).includes('PARTICIPANT_ACTIVE'), label)
  }

  // 4) Unsettled execution (pureWaitingInput: false) blocks temporary_helper exit.
  participationStore.saveIssue(makeIssueEntry(REPO + '#1', REPO, 1, f.space.id, [makeHelperAssignment('12')]))
  f.stores.executionStore.update(e1.id, next => { next.pureWaitingInput = false })
  const impureWaitPlan = await planIdleWorktreeCleanup({
    space: f.space, intake: i1, ...f.stores, participationStore, exec: f.exec, sessionRecovery: f.sessionRecovery,
  })
  assert.equal(impureWaitPlan.reclaimable.length, 0)
  assert.ok(codesOf(impureWaitPlan.resources[0]).includes('PARTICIPANT_ACTIVE'))
  f.stores.executionStore.update(e1.id, next => { next.pureWaitingInput = true })

  // 5) Different lead summarizer (owner-1) must also be verified by sessionRecovery.
  participationStore.saveIssue(makeIssueEntry(REPO + '#1', REPO, 1, f.space.id, [
    makeHelperAssignment('13', {
      lastReport: { ...makeHelperAssignment('13').lastReport, reportedBySessionId: 'owner-1' },
    }),
  ]))
  const unarchivedOwnerPlan = await planIdleWorktreeCleanup({
    space: f.space, intake: i1, ...f.stores, participationStore, exec: f.exec, sessionRecovery: f.sessionRecovery,
  })
  assert.equal(unarchivedOwnerPlan.reclaimable.length, 0)
  assert.ok(codesOf(unarchivedOwnerPlan.resources[0]).includes('SESSION_RECOVERY_UNVERIFIED'))
  f.archiveSession('owner-1')

  // 6) Positive cases: completed, cancelled, split all allow safe exit once execution and owner sessions are settled & archived.
  for (const [hex, stepStatus] of [['14', 'completed'], ['15', 'cancelled'], ['16', 'split']]) {
    participationStore.saveIssue(makeIssueEntry(REPO + '#1', REPO, 1, f.space.id, [
      makeHelperAssignment(hex, {
        lastReport: { ...makeHelperAssignment(hex).lastReport, reportedBySessionId: 'owner-1', steps: [{ id: 'S1.3', status: stepStatus }] },
      }),
    ]))
    const okPlan = await planIdleWorktreeCleanup({
      space: f.space, intake: i1, ...f.stores, participationStore, exec: f.exec, sessionRecovery: f.sessionRecovery,
    })
    assert.equal(okPlan.reclaimable.length, 1, stepStatus + ': ' + JSON.stringify(okPlan.resources[0].reasons))
  }

  // 7) Cross-space same-path temporary_helper whose owning execution is missing or active blocks safe exit.
  const otherRepoKey = 'github.com/other/repo'
  const otherIssueKey = otherRepoKey + '#88'
  const otherSpaceId = 'space-other'
  participationStore.saveIssue(makeIssueEntry(REPO + '#1', REPO, 1, f.space.id, []))
  participationStore.saveIssue(makeIssueEntry(otherIssueKey, otherRepoKey, 88, otherSpaceId, [
    makeHelperAssignment('17', { summaryOwnerSessionId: 's-other-lead', assignedBySessionId: 's-other-lead', lastReport: { ...makeHelperAssignment('17').lastReport, reportedBySessionId: 's-other-lead' } }),
  ]))
  f.archiveSession('s-other-lead')
  const crossWtStore = {
    ...f.stores.worktreeStore,
    list: () => [
      ...f.stores.worktreeStore.list(),
      { ...p1.record, id: 'wt-other-h', spaceId: otherSpaceId, repoKey: otherRepoKey, repoIdentity: path.join(f.root, 'other-h', '.git'), branch: 'hive/other-88', number: 88, path: p1.record.path, sharedDelivery: null, writer: null },
    ],
  }
  const crossNoExecPlan = await planIdleWorktreeCleanup({
    space: f.space, intake: i1, ...f.stores, worktreeStore: crossWtStore, participationStore, exec: f.exec, sessionRecovery: f.sessionRecovery,
  })
  assert.equal(crossNoExecPlan.reclaimable.length, 0)
  assert.ok(codesOf(crossNoExecPlan.resources[0]).includes('PARTICIPANT_ACTIVE'))
  const crossActiveExecStore = {
    ...f.stores.executionStore,
    list: () => [
      ...f.stores.executionStore.list(),
      { id: 'exec-other-88', spaceId: otherSpaceId, repoKey: otherRepoKey, number: 88, worktreePath: p1.record.path, status: 'active', seats: [], deliveries: [] },
    ],
  }
  const crossActiveExecPlan = await planIdleWorktreeCleanup({
    space: f.space, intake: i1, ...f.stores, executionStore: crossActiveExecStore, participationStore, exec: f.exec, sessionRecovery: f.sessionRecovery,
  })
  assert.equal(crossActiveExecPlan.reclaimable.length, 0)
  assert.ok(codesOf(crossActiveExecPlan.resources[0]).includes('PARTICIPANT_ACTIVE'))

  // 8) End-to-end reclaim succeeds when temporary_helper is cleanly settled, and reverify blocks if it becomes unsettled before apply.
  participationStore.saveIssue(makeIssueEntry(otherIssueKey, otherRepoKey, 88, otherSpaceId, []))
  participationStore.saveIssue(makeIssueEntry(REPO + '#1', REPO, 1, f.space.id, [makeHelperAssignment('18')]))
  const readyPlan = await planIdleWorktreeCleanup({
    space: f.space, intake: i1, ...f.stores, participationStore, exec: f.exec, sessionRecovery: f.sessionRecovery,
  })
  assert.equal(readyPlan.reclaimable.length, 1, JSON.stringify(readyPlan.resources[0].reasons))

  participationStore.saveIssue(makeIssueEntry(REPO + '#1', REPO, 1, f.space.id, [
    makeHelperAssignment('18', { lastReport: { ...makeHelperAssignment('18').lastReport, steps: [{ id: 'S1.3', status: 'in_progress' }] } }),
  ]))
  const blockedApply = await reclaimDeliveredResources(readyPlan, {
    exec: f.exec, stores: { ...f.stores, participationStore }, space: f.space, intakeStore: f.intakeStore, sessionRecovery: f.sessionRecovery,
  })
  assert.equal(blockedApply.reclaimed.length, 0)
  assert.ok(String(blockedApply.preserved[0].outcome.detail).includes('PARTICIPANT_ACTIVE'))
  assert.equal(fs.existsSync(p1.record.path), true)

  participationStore.saveIssue(makeIssueEntry(REPO + '#1', REPO, 1, f.space.id, [makeHelperAssignment('18')]))
  const okApply = await reclaimDeliveredResources(readyPlan, {
    exec: f.exec, stores: { ...f.stores, participationStore }, space: f.space, intakeStore: f.intakeStore, sessionRecovery: f.sessionRecovery,
  })
  assert.equal(okApply.reclaimed.length, 1, JSON.stringify(okApply.preserved))
  assert.equal(fs.existsSync(p1.record.path), false)
})
