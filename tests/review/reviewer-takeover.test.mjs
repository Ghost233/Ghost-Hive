import { resumeManagement } from '../resume-management.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { pathToFileURL } from 'node:url'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore, REVIEW_AXES, MAX_REVIEW_ROUNDS, reviewerLineupOf } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import { openAdjudicationStore } from '../../plugin/dsh-ghost-hive/lib/adjudicate-store.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { startIndependentReview, deliverReviewBriefing, submitReviewRound, requestExecutorFix, resubmitForReview, replaceReviewer, reviewBriefingDeliveryId, inspectReviewerAvailability } from '../../plugin/dsh-ghost-hive/lib/review.js'
import { createReviewAutoRereview } from '../../plugin/dsh-ghost-hive/lib/review/auto-rereview.js'
import { startAdjudication, arrangeIndependentAdjudication } from '../../plugin/dsh-ghost-hive/lib/adjudicate.js'

const execFileAsync = promisify(execFile)
const BRANCH = 'issue/225-takeover'

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 })
  return stdout.trim()
}

function completedAxes(note = '已对照原需求与当前候选核对。') {
  return Object.fromEntries(REVIEW_AXES.map(key => [key, { checked: true, evidence: note }]))
}

async function commitFile(worktree, name, content, message) {
  fs.writeFileSync(path.join(worktree, name), content)
  await git(worktree, ['add', name])
  await git(worktree, ['commit', '-m', message])
  return git(worktree, ['rev-parse', 'HEAD'])
}

async function makeScene(t, { ownerSessionId = 'session-owner-1', managerSessionId = 'session-main-1', includeSecondExecutor = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-r225-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo, { recursive: true })
  await git(repo, ['init', '-b', 'dev'])
  await git(repo, ['config', 'user.email', 'test@example.com'])
  await git(repo, ['config', 'user.name', 'Test'])
  await git(repo, ['remote', 'add', 'origin', 'https://github.com/acme-org/service.git'])
  const baseCommit = await commitFile(repo, 'base.txt', 'base\n', 'base')
  const worktree = path.join(root, 'wt')
  await git(repo, ['worktree', 'add', '-b', BRANCH, worktree, baseCommit])
  const commit1 = await commitFile(worktree, 'feature.js', 'export const v = 1\n', 'feat: v1')

  const stateDir = path.join(root, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const reviewStore = openReviewStore(path.join(stateDir, 'reviews.json'))
  const adjudicationStore = openAdjudicationStore(path.join(stateDir, 'adjudications.json'))

  const space = {
    id: 'space-1',
    name: 'Alpha 空间',
    multiRepoMode: false,
    repo: {
      workspaceId: 'ws-1',
      workspacePath: worktree,
      remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev', remote: null },
      owner: { id: 'owner-1', role: 'repo-owner', displayName: 'service 负责人', sessionId: ownerSessionId },
    },
  }
  const intake = {
    id: 'intake-1',
    spaceId: 'space-1',
    spaceName: 'Alpha 空间',
    mainSessionId: managerSessionId,
    repoKey: 'github.com/acme-org/service',
    host: 'github.com',
    owner: 'acme-org',
    repo: 'service',
    number: 225,
    url: 'https://github.com/acme-org/service/issues/225',
    title: '审查者失效接任与轮次恢复',
    body: '原始需求正文：保留轮次、排除不合格人选、接任后达到四轮仍转独立仲裁。',
    issueState: 'OPEN',
    takeover: { state: 'taken-over', takenOverAt: '2026-12-26T00:00:00.000Z', sessionId: managerSessionId, model: null },
    startIntent: { requested: true, requestedAt: '2026-12-26T00:00:01.000Z', sessionId: managerSessionId, model: null },
    activity: [],
    createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T00:00:01.000Z',
  }
  const slot = { slotId: 'slot-1', status: 'granted', spaceId: space.id, issueKey: `${intake.repoKey}#${intake.number}`, resources: [] }
  const acquired = executionStore.acquireSeat({ space, intake, slot })
  const executionId = acquired.record.id
  const currentExec = includeSecondExecutor ? 'session-exec-2' : 'session-exec-1'
  executionStore.update(executionId, next => {
    next.worktreeId = 'worktree-1'
    next.worktreePath = worktree
    next.branch = BRANCH
    next.baseCommit = baseCommit
    next.status = 'settled'
    next.sessionId = currentExec
    next.originalSessionId = 'session-exec-1'
    next.sessions = includeSecondExecutor
      ? [
          { sessionId: 'session-exec-1', openedAt: '2026-12-26T00:01:00.000Z', reason: 'initial', replaces: null, verifiedAt: '2026-12-26T00:01:01.000Z', workspaceId: 'ws-1' },
          { sessionId: 'session-exec-2', openedAt: '2026-12-26T00:02:00.000Z', reason: 'user-requested', replaces: 'session-exec-1', verifiedAt: '2026-12-26T00:02:01.000Z', workspaceId: 'ws-1' },
        ]
      : [{ sessionId: 'session-exec-1', openedAt: '2026-12-26T00:01:00.000Z', reason: 'initial', replaces: null, verifiedAt: '2026-12-26T00:01:01.000Z', workspaceId: 'ws-1' }]
  })
  executionStore.releaseSeat(executionId, { reason: 'settled:latest-root-turn-ended' })

  const rows = [
    { sessionId: managerSessionId, parentSessionId: null, cwd: worktree, status: 'active' },
    { sessionId: ownerSessionId, parentSessionId: null, cwd: worktree, status: 'active' },
    { sessionId: 'session-exec-1', parentSessionId: null, cwd: worktree, status: 'active' },
    ...(includeSecondExecutor ? [{ sessionId: 'session-exec-2', parentSessionId: null, cwd: worktree, status: 'active' }] : []),
    { sessionId: 'session-reviewer-1', parentSessionId: null, cwd: worktree, status: 'active' },
    { sessionId: 'session-reviewer-2', parentSessionId: null, cwd: worktree, status: 'active' },
    { sessionId: 'session-reviewer-3', parentSessionId: null, cwd: worktree, status: 'active' },
    { sessionId: 'session-adjudicator-1', parentSessionId: null, cwd: worktree, status: 'active' },
  ]
  const permissions = new Map()
  const modelSelections = new Map()
  const liveSessions = new Map(rows.map(r => [r.sessionId, { id: r.sessionId, cwd: r.cwd }]))
  const agents = new Map(rows.map(r => [r.sessionId, {
    id: r.sessionId,
    model: { select(sel) { modelSelections.set(r.sessionId, sel) } },
  }]))
  const sessionEvents = new Map()
  const sessionController = {
    rows,
    async list() { return { items: rows.map(r => ({ ...r })) } },
    async resolveAgent(id) { return { agent: agents.get(id) ?? null } },
    async readEvents({ sessionId }) { return { events: sessionEvents.get(sessionId) ?? [] } },
  }
  const setPermission = (live, preset) => { permissions.set(live.id, preset) }
  const getPermission = live => permissions.get(live.id) ?? null
  let activeReviewModel = { provider: 'mock', model: 'review-latest-v2' }
  const modelForRole = async ({ role }) => role === 'review' ? { selection: activeReviewModel, source: 'space-override' } : { selection: { provider: 'mock', model: 'arb-v1' }, source: 'global' }

  const requirements = { source: intake.url, title: intake.title, body: intake.body }
  const started = await startIndependentReview({
    space, intake, executionStore, reviewStore, adjudicationStore, sessionController,
    executionId, reviewer: { sessionId: 'session-reviewer-1', workspacePath: worktree }, requirements,
  })
  permissions.set('session-reviewer-1', 'read-only')

  const makeNativeTest = (head, seq, command = 'node --test', exitCode = 1) => ({
    command, exitCode, sessionId: currentExec, seq, head, headBefore: head, statusBefore: '', cwd: fs.realpathSync(worktree),
  })
  const failRound = async (reviewId, reviewerSessionId, head, seq, summary = '仍有缺陷') => submitReviewRound({
    reviewStore, reviewId, reviewerSessionId, axes: completedAxes(),
    findings: [{ category: 'spec-deviation', summary, evidence: `在候选 ${head} 复现`, location: 'feature.js:1' }],
    tests: [{ command: 'node --test' }],
    nativeTestRuns: [makeNativeTest(head, seq, 'node --test', 1)],
  })
  const passRound = async (reviewId, reviewerSessionId, head, seq) => submitReviewRound({
    reviewStore, reviewId, reviewerSessionId, axes: completedAxes(),
    findings: [],
    tests: [{ command: 'node --test' }],
    nativeTestRuns: [makeNativeTest(head, seq, 'node --test', 0)],
  })
  const requestAndCommitFix = async (reviewId, _reviewerSessionId, roundNumber, fileContent, message) => {
    await requestExecutorFix({
      reviewStore, reviewId, deliveryId: `fix-${reviewId}-${roundNumber}`,
      deliver: async args => ({ sessionId: args.sessionId, outcome: 'accepted' }),
    })
    const nextCommit = await commitFile(worktree, 'feature.js', fileContent, message)
    const resubmitted = await resubmitForReview({ reviewStore, reviewId, executionStore, actorSessionId: currentExec })
    return { nextCommit, resubmitted }
  }

  return {
    root, repo, worktree, stateDir, space, intake, executionId, executionStore, reviewStore, adjudicationStore,
    reviewId: started.record.id, baseCommit, commit1, rows, liveSessions, agents, permissions, modelSelections,
    sessionController, setPermission, getPermission, modelForRole, setReviewModel: m => { activeReviewModel = m },
    failRound, passRound, requestAndCommitFix, makeNativeTest, sessionEvents,
  }
}

test('replaceReviewer refuses healthy active reviewer and refuses ineligible candidates across full #219 lineage', async (t) => {
  const scene = await makeScene(t, { includeSecondExecutor: true })
  await scene.failRound(scene.reviewId, 'session-reviewer-1', scene.commit1, 1, '初审发现缺陷')
  const { nextCommit } = await scene.requestAndCommitFix(scene.reviewId, 'session-reviewer-1', 1, 'export const v = 2\n', 'fix: v2')
  assert.ok(nextCommit)

  await assert.rejects(() => replaceReviewer({
    space: scene.space, intake: scene.intake, executionStore: scene.executionStore, reviewStore: scene.reviewStore,
    sessionController: scene.sessionController, liveSessions: scene.liveSessions,
    setPermission: scene.setPermission, getPermission: scene.getPermission, modelForRole: scene.modelForRole,
    reviewId: scene.reviewId, reviewer: { sessionId: 'session-reviewer-2', workspacePath: scene.worktree },
  }), err => err.code === 'REVIEWER_STILL_ACTIVE')

  scene.liveSessions.delete('session-reviewer-1')
  scene.rows.find(r => r.sessionId === 'session-reviewer-1').status = 'closed'

  scene.rows.push(
    { sessionId: 'exec1-child', parentSessionId: 'session-exec-1', cwd: scene.worktree, status: 'active' },
    { sessionId: 'exec2-child', parentSessionId: 'session-exec-2', cwd: scene.worktree, status: 'active' },
    { sessionId: 'rev1-child', parentSessionId: 'session-reviewer-1', cwd: scene.worktree, status: 'active' },
    { sessionId: 'manager-child', parentSessionId: 'session-main-1', cwd: scene.worktree, status: 'active' },
    { sessionId: 'owner-child', parentSessionId: 'session-owner-1', cwd: scene.worktree, status: 'active' },
    { sessionId: 'rev-wrong-ws', parentSessionId: null, cwd: '/tmp/other-ws', status: 'active' },
  )
  for (const id of ['exec1-child', 'exec2-child', 'rev1-child', 'manager-child', 'owner-child', 'rev-wrong-ws']) {
    scene.liveSessions.set(id, { id, cwd: scene.rows.find(r => r.sessionId === id).cwd })
  }

  const forbidden = [
    'session-exec-1', 'session-exec-2', 'exec1-child', 'exec2-child',
    'session-reviewer-1', 'rev1-child',
    'session-main-1', 'manager-child',
    'session-owner-1', 'owner-child',
  ]
  for (const candidateId of forbidden) {
    await assert.rejects(() => replaceReviewer({
      space: scene.space, intake: scene.intake, executionStore: scene.executionStore, reviewStore: scene.reviewStore,
      sessionController: scene.sessionController, liveSessions: scene.liveSessions,
      setPermission: scene.setPermission, getPermission: scene.getPermission, modelForRole: scene.modelForRole,
      reviewId: scene.reviewId, reviewer: { sessionId: candidateId, workspacePath: scene.worktree },
    }), err => err.code === 'REVIEWER_NOT_INDEPENDENT', `expected ${candidateId} to be rejected as not independent`)
  }

  await assert.rejects(() => replaceReviewer({
    space: scene.space, intake: scene.intake, executionStore: scene.executionStore, reviewStore: scene.reviewStore,
    sessionController: scene.sessionController, liveSessions: scene.liveSessions,
    setPermission: scene.setPermission, getPermission: scene.getPermission, modelForRole: scene.modelForRole,
    reviewId: scene.reviewId, reviewer: { sessionId: 'rev-wrong-ws', workspacePath: scene.worktree },
  }), err => err.code === 'REVIEWER_WORKSPACE_MISMATCH')

  scene.rows.push({ sessionId: 'exec1-ancestor', parentSessionId: null, cwd: scene.worktree, status: 'active' })
  scene.liveSessions.set('exec1-ancestor', { id: 'exec1-ancestor', cwd: scene.worktree })
  scene.rows.find(r => r.sessionId === 'session-exec-1').parentSessionId = 'exec1-ancestor'
  await assert.rejects(() => replaceReviewer({
    space: scene.space, intake: scene.intake, executionStore: scene.executionStore, reviewStore: scene.reviewStore,
    sessionController: scene.sessionController, liveSessions: scene.liveSessions,
    setPermission: scene.setPermission, getPermission: scene.getPermission, modelForRole: scene.modelForRole,
    reviewId: scene.reviewId, reviewer: { sessionId: 'exec1-ancestor', workspacePath: scene.worktree },
  }), err => err.code === 'REVIEWER_NOT_INDEPENDENT')
  scene.rows.find(r => r.sessionId === 'session-exec-1').parentSessionId = null

  const removedIdx = scene.rows.findIndex(r => r.sessionId === 'session-exec-1')
  const [removedExec] = scene.rows.splice(removedIdx, 1)
  await assert.rejects(() => replaceReviewer({
    space: scene.space, intake: scene.intake, executionStore: scene.executionStore, reviewStore: scene.reviewStore,
    sessionController: scene.sessionController, liveSessions: scene.liveSessions,
    setPermission: scene.setPermission, getPermission: scene.getPermission, modelForRole: scene.modelForRole,
    reviewId: scene.reviewId, reviewer: { sessionId: 'session-reviewer-2', workspacePath: scene.worktree },
  }), err => err.code === 'REVIEWER_LINEAGE_UNVERIFIED')
  scene.rows.splice(removedIdx, 0, removedExec)

  const rev1Idx = scene.rows.findIndex(r => r.sessionId === 'session-reviewer-1')
  const [removedRev1] = scene.rows.splice(rev1Idx, 1)
  await assert.rejects(() => replaceReviewer({
    space: scene.space, intake: scene.intake, executionStore: scene.executionStore, reviewStore: scene.reviewStore,
    sessionController: scene.sessionController, liveSessions: scene.liveSessions,
    setPermission: scene.setPermission, getPermission: scene.getPermission, modelForRole: scene.modelForRole,
    reviewId: scene.reviewId, reviewer: { sessionId: 'session-reviewer-2', workspacePath: scene.worktree },
  }), err => err.code === 'REVIEWER_LINEAGE_UNVERIFIED')
  scene.rows.splice(rev1Idx, 0, removedRev1)

  assert.equal(scene.reviewStore.getById(scene.reviewId).reviewer.sessionId, 'session-reviewer-1')
  assert.equal(scene.reviewStore.getById(scene.reviewId).rounds.length, 1)
})

test('qualified replacement enforces read-only and latest review model, preserves history, sends full briefing with stable id and unknown-probe, and rejects late old-reviewer submissions', async (t) => {
  const scene = await makeScene(t)
  await scene.failRound(scene.reviewId, 'session-reviewer-1', scene.commit1, 1, '初审问题 A')
  const { nextCommit: commit2 } = await scene.requestAndCommitFix(scene.reviewId, 'session-reviewer-1', 1, 'export const v = 2\n', 'fix: v2')
  await deliverReviewBriefing({
    reviewStore: scene.reviewStore, reviewId: scene.reviewId,
    deliver: async args => ({ sessionId: args.sessionId, outcome: 'accepted' }),
  })

  scene.permissions.set('session-reviewer-1', 'default')
  scene.setReviewModel({ provider: 'mock', model: 'review-latest-v3' })

  const replaced = await replaceReviewer({
    space: scene.space, intake: scene.intake, executionStore: scene.executionStore, reviewStore: scene.reviewStore,
    sessionController: scene.sessionController, liveSessions: scene.liveSessions,
    setPermission: scene.setPermission, getPermission: scene.getPermission, modelForRole: scene.modelForRole,
    reviewId: scene.reviewId, reviewer: { sessionId: 'session-reviewer-2', workspacePath: scene.worktree },
  })
  assert.equal(replaced.changed, true)
  assert.equal(replaced.record.id, scene.reviewId)
  assert.equal(replaced.record.reviewer.sessionId, 'session-reviewer-2')
  assert.equal(replaced.record.rounds.length, 1)
  assert.equal(replaced.record.currentCandidate.round, 2)
  assert.equal(replaced.record.currentCandidate.commit, commit2)
  assert.equal(replaced.record.mergeAuthorized, false)
  assert.equal(scene.permissions.get('session-reviewer-2'), 'read-only')
  assert.deepEqual(scene.modelSelections.get('session-reviewer-2'), { provider: 'mock', model: 'review-latest-v3' })
  assert.deepEqual(reviewerLineupOf(replaced.record), ['session-reviewer-1', 'session-reviewer-2'])

  const repeated = await replaceReviewer({
    space: scene.space, intake: scene.intake, executionStore: scene.executionStore, reviewStore: scene.reviewStore,
    sessionController: scene.sessionController, liveSessions: scene.liveSessions,
    setPermission: scene.setPermission, getPermission: scene.getPermission, modelForRole: scene.modelForRole,
    reviewId: scene.reviewId, reviewer: { sessionId: 'session-reviewer-2', workspacePath: scene.worktree },
  })
  assert.equal(repeated.changed, false)
  assert.equal(repeated.record.reviewerTransfers.length, 1)

  const sent = []
  const probed = []
  const expectedKey = reviewBriefingDeliveryId(scene.reviewId, 2, commit2, 1)
  assert.notEqual(expectedKey, reviewBriefingDeliveryId(scene.reviewId, 2, commit2, 0))
  const rUnknown = await deliverReviewBriefing({
    reviewStore: scene.reviewStore, reviewId: scene.reviewId,
    deliver: async args => { sent.push(args); return { sessionId: args.sessionId, outcome: 'unknown', detail: 'timeout' } },
    confirmUnknown: async args => { probed.push(args); return { sessionId: args.sessionId, outcome: 'observed' } },
  })
  assert.equal(rUnknown.outcome, 'unknown')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].deliveryId, expectedKey)
  assert.equal(sent[0].sessionId, 'session-reviewer-2')
  assert.match(sent[0].instruction, /原始需求正文/)
  assert.match(sent[0].instruction, /初审问题 A/)
  assert.match(sent[0].instruction, /feature\.js/)
  assert.match(sent[0].instruction, new RegExp(commit2))
  assert.match(sent[0].instruction, /审查者失效接任/)
  assert.match(sent[0].instruction, /session-reviewer-1/)

  const rConfirmed = await deliverReviewBriefing({
    reviewStore: scene.reviewStore, reviewId: scene.reviewId,
    deliver: async args => { sent.push(args); return { sessionId: args.sessionId, outcome: 'accepted' } },
    confirmUnknown: async args => { probed.push(args); return { sessionId: args.sessionId, outcome: 'observed' } },
  })
  assert.equal(rConfirmed.outcome, 'observed')
  assert.equal(sent.length, 1, 'must not blindly resend after unknown')
  assert.equal(probed.length, 1)
  assert.equal(probed[0].deliveryId, expectedKey)

  const rDup = await deliverReviewBriefing({
    reviewStore: scene.reviewStore, reviewId: scene.reviewId,
    deliver: async args => { sent.push(args); return { sessionId: args.sessionId, outcome: 'accepted' } },
  })
  assert.equal(rDup.outcome, 'observed')
  assert.equal(sent.length, 1)

  await assert.rejects(() => scene.passRound(scene.reviewId, 'session-reviewer-1', commit2, 2), err => err.code === 'REVIEWER_MISMATCH')
  assert.equal(scene.reviewStore.getById(scene.reviewId).rounds.length, 1)
  assert.equal(scene.reviewStore.getById(scene.reviewId).status, 'in-review')

  const r2 = await scene.failRound(scene.reviewId, 'session-reviewer-2', commit2, 2, '二审仍有问题 B')
  assert.equal(r2.round.round, 2)
  assert.equal(r2.record.rounds.length, 2)
  assert.equal(r2.record.rounds[0].reviewerSessionId, 'session-reviewer-1')
  assert.equal(r2.record.rounds[1].reviewerSessionId, 'session-reviewer-2')
  assert.equal(r2.record.status, 'fix-requested')

  await assert.rejects(() => scene.passRound(scene.reviewId, 'session-reviewer-1', commit2, 3), err => err.code === 'REVIEW_NOT_IN_REVIEW')
  assert.equal(scene.reviewStore.getById(scene.reviewId).rounds.length, 2)
  assert.equal(scene.reviewStore.getById(scene.reviewId).rounds[1].verdict, 'fail')
})

test('after takeover, reaching four total failed rounds still triggers independent adjudication independent of ALL reviewers and executors', async (t) => {
  const scene = await makeScene(t)
  await scene.failRound(scene.reviewId, 'session-reviewer-1', scene.commit1, 1, '问题 1')
  const { nextCommit: commit2 } = await scene.requestAndCommitFix(scene.reviewId, 'session-reviewer-1', 1, 'export const v = 2\n', 'fix: v2')
  await scene.failRound(scene.reviewId, 'session-reviewer-1', commit2, 2, '问题 2')
  const { nextCommit: commit3 } = await scene.requestAndCommitFix(scene.reviewId, 'session-reviewer-1', 2, 'export const v = 3\n', 'fix: v3')

  scene.liveSessions.delete('session-reviewer-1')
  scene.rows.find(r => r.sessionId === 'session-reviewer-1').status = 'deleted'
  await replaceReviewer({
    space: scene.space, intake: scene.intake, executionStore: scene.executionStore, reviewStore: scene.reviewStore,
    sessionController: scene.sessionController, liveSessions: scene.liveSessions,
    setPermission: scene.setPermission, getPermission: scene.getPermission, modelForRole: scene.modelForRole,
    reviewId: scene.reviewId, reviewer: { sessionId: 'session-reviewer-2', workspacePath: scene.worktree },
  })

  const autoSent = []
  const auto = createReviewAutoRereview({
    reviewStore: scene.reviewStore, executionStore: scene.executionStore,
    nativeServices: () => ({ sessionController: scene.sessionController }),
    deliver: async args => { autoSent.push(args); return { sessionId: args.sessionId, outcome: 'accepted' } },
  })
  const drained = await auto.processPending({ reviewId: scene.reviewId })
  assert.equal(drained.delivered.length, 1)
  assert.equal(autoSent[0].sessionId, 'session-reviewer-2')
  assert.match(autoSent[0].instruction, /问题 1/)
  assert.match(autoSent[0].instruction, /问题 2/)

  let loopStoppedCalled = 0
  const r3 = await submitReviewRound({
    reviewStore: scene.reviewStore, reviewId: scene.reviewId, reviewerSessionId: 'session-reviewer-2',
    axes: completedAxes(),
    findings: [{ category: 'regression', summary: '问题 3', evidence: `候选 ${commit3} 仍失败`, location: 'feature.js:1' }],
    tests: [{ command: 'node --test' }],
    nativeTestRuns: [scene.makeNativeTest(commit3, 3, 'node --test', 1)],
    onLoopStopped: async () => { loopStoppedCalled += 1 },
  })
  assert.equal(r3.round.round, MAX_REVIEW_ROUNDS)
  assert.equal(r3.loopStopped, true)
  assert.equal(r3.record.status, 'adjudication-required')
  assert.equal(loopStoppedCalled, 1)

  for (const bad of ['session-reviewer-1', 'session-reviewer-2', 'session-exec-1']) {
    await assert.rejects(() => startAdjudication({
      space: scene.space, intake: scene.intake, executionStore: scene.executionStore,
      reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore,
      sessionController: scene.sessionController, reviewId: scene.reviewId, adjudicator: { sessionId: bad },
    }), err => err.code === 'ADJUDICATOR_NOT_INDEPENDENT', `expected adjudicator ${bad} to fail`)
  }

  const adjBriefings = []
  const arranged = await arrangeIndependentAdjudication({
    space: scene.space, reviewStore: scene.reviewStore, executionStore: scene.executionStore,
    adjudicationStore: scene.adjudicationStore, sessionController: scene.sessionController,
    reviewId: scene.reviewId,
    createAdjudicator: async () => ({ adjudicator: { sessionId: 'session-adjudicator-1' } }),
    deliver: async args => { adjBriefings.push(args); return { sessionId: args.sessionId, outcome: 'accepted' } },
  })
  assert.equal(arranged.status, 'handled')
  assert.equal(arranged.record.adjudicator.sessionId, 'session-adjudicator-1')
  assert.match(adjBriefings[0].instruction, /session-reviewer-1/)
  assert.match(adjBriefings[0].instruction, /session-reviewer-2/)

  await assert.rejects(() => replaceReviewer({
    space: scene.space, intake: scene.intake, executionStore: scene.executionStore, reviewStore: scene.reviewStore,
    sessionController: scene.sessionController, liveSessions: scene.liveSessions,
    setPermission: scene.setPermission, getPermission: scene.getPermission, modelForRole: scene.modelForRole,
    reviewId: scene.reviewId, reviewer: { sessionId: 'session-reviewer-3', workspacePath: scene.worktree },
  }), err => err.code === 'REVIEWER_REPLACE_NOT_ALLOWED')
})

test('real apply() entry exposes hive_replace_reviewer gated by lifecycle.canAct() and space active, using svc(workspaceRegistry)', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-r225-entry-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo, { recursive: true })
  await git(repo, ['init', '-b', 'dev'])
  await git(repo, ['config', 'user.email', 'test@example.com'])
  await git(repo, ['config', 'user.name', 'Test'])
  await git(repo, ['remote', 'add', 'origin', 'https://github.com/acme-org/service.git'])
  const baseCommit = await commitFile(repo, 'base.txt', 'base\n', 'base')
  const worktree = path.join(root, 'wt')
  await git(repo, ['worktree', 'add', '-b', BRANCH, worktree, baseCommit])
  const commit1 = await commitFile(worktree, 'feature.js', 'export const v = 1\n', 'feat: v1')
  const stateDir = path.join(root, 'state')
  fs.mkdirSync(stateDir, { recursive: true })

  const spaceStore = openHiveStore(path.join(stateDir, 'spaces.json'))
  const space = spaceStore.createSpace({ name: 'Alpha' })
  const boundSpace = spaceStore.bindWorkspace({
    spaceId: space.id,
    workspace: { id: 'ws-1', path: worktree, title: 'service' },
    repoFacts: {
      remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev', remote: null },
    },
  })
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const ref = { repoKey: 'github.com/acme-org/service', host: 'github.com', owner: 'acme-org', repo: 'service', number: 225 }
  const { record: intake } = intakeStore.takeOver({
    space: boundSpace, ref, sessionId: 'session-main-1', startRequested: true,
    issue: { url: 'https://github.com/acme-org/service/issues/225', title: 'Entry takeover', state: 'OPEN', labels: [], bodyExcerpt: '正文：验证真实 apply() 入口', bodyTruncated: false, updatedAt: '2026-12-26T00:00:00.000Z' },
  })
  // An unrelated historical issue in the same space has a cleaned-up takeover
  // session that is no longer in the host session list; it must not block this issue.
  // Create it BEFORE apply() so the real plugin entry loads it from disk.
  const { record: unrelatedIntake } = intakeStore.takeOver({
    space: boundSpace,
    ref: { ...ref, number: 999 },
    issue: { url: 'https://github.com/acme-org/service/issues/999', title: 'Unrelated historical issue', state: 'OPEN', labels: [], bodyExcerpt: '同空间无关历史工单', bodyTruncated: false, updatedAt: '2026-11-01T00:00:00.000Z' },
    sessionId: 'session-stale-old',
    startRequested: false,
    claimMainSession: false,
  })
  assert.equal(unrelatedIntake.mainSessionId, 'session-main-1')
  assert.equal(unrelatedIntake.takeover.sessionId, 'session-stale-old')
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const acquired = executionStore.acquireSeat({ space: boundSpace, intake, slot: { slotId: 'slot-1', status: 'granted', spaceId: space.id, issueKey: 'github.com/acme-org/service#225', resources: [] } })
  const executionId = acquired.record.id
  executionStore.update(executionId, next => {
    next.worktreeId = 'worktree-1'
    next.worktreePath = worktree
    next.branch = BRANCH
    next.baseCommit = baseCommit
    next.status = 'settled'
    next.sessionId = 'session-exec-1'
    next.originalSessionId = 'session-exec-1'
    next.sessions = [{ sessionId: 'session-exec-1', openedAt: '2026-12-26T00:01:00.000Z', reason: 'initial', replaces: null, verifiedAt: '2026-12-26T00:01:01.000Z', workspaceId: 'ws-1' }]
  })
  executionStore.releaseSeat(executionId, { reason: 'settled:latest-root-turn-ended' })
  const reviewStore = openReviewStore(path.join(stateDir, 'reviews.json'))
  const realWorktree = fs.realpathSync(worktree)
  const review = reviewStore.start({
    space: boundSpace, intake, executionId, executorSessionId: 'session-exec-1',
    worktreePath: realWorktree, branch: BRANCH, baseCommit,
    requirements: { source: 'https://github.com/acme-org/service/issues/225', title: intake.title, body: '正文：验证真实 apply() 入口' },
    reviewer: { sessionId: 'session-reviewer-1' }, candidateCommit: commit1,
  })

  const rows = [
    { sessionId: 'session-main-1', parentSessionId: null, cwd: worktree, status: 'active' },
    { sessionId: 'session-exec-1', parentSessionId: null, cwd: worktree, status: 'active' },
    { sessionId: 'session-reviewer-1', parentSessionId: null, cwd: worktree, status: 'closed' },
    { sessionId: 'session-reviewer-2', parentSessionId: null, cwd: worktree, status: 'active' },
  ]
  const liveSessions = new Map([
    ['session-main-1', { id: 'session-main-1', cwd: worktree }],
    ['session-exec-1', { id: 'session-exec-1', cwd: worktree }],
    ['session-reviewer-2', { id: 'session-reviewer-2', cwd: worktree }],
  ])
  const permissions = new Map()
  const selectedModels = new Map()
  const prompts = []
  const captured = []
  const cleanups = []
  const noop = () => {}
  const stubs = {
    tools: { register: def => captured.push(def) },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: {
      get: id => id === 'ws-1' ? { id: 'ws-1', path: worktree, directory: worktree, sessionIds: ['session-main-1'] } : undefined,
      getById: id => id === 'ws-1' ? { id: 'ws-1', path: worktree, directory: worktree, sessionIds: ['session-main-1'] } : null,
      list: () => [{ id: 'ws-1', path: worktree, directory: worktree, sessionIds: ['session-main-1'] }],
    },
    sessionController: {
      async list() { return { items: rows.map(r => ({ ...r })) } },
      async resolveAgent(id) { return { agent: { id, model: { select(sel) { selectedModels.set(id, sel) } } } } },
      async prompt(req) { prompts.push(req); return { accepted: true } },
      async readEvents() { return { events: [] } },
    },
    sessions: liveSessions,
    agents: {},
    permissionPresets: { set(live, preset) { permissions.set(live.id, preset) } },
    llm: {
      listProviders: () => [{ id: 'mock' }],
      listModels: async () => [{ provider: 'mock', id: 'sol-latest', name: 'Sol' }],
      resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'medium' }] } }),
    },
    jobs: {}, subagents: {}, commands: { register: noop }, userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name],
    on: noop, emit: noop, reflect: { provide: noop },
    effect: factory => { const cleanup = factory(); if (typeof cleanup === 'function') cleanups.push(cleanup) },
    tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    permissionPresets: stubs.permissionPresets,
    inject: (_deps, callback) => callback(ctx),
  }
  const staged = path.join(root, 'staged')
  fs.mkdirSync(staged, { recursive: true })
  fs.cpSync(path.resolve('plugin/dsh-ghost-hive'), path.join(staged, 'plugin'), { recursive: true })
  fs.symlinkSync('/Applications/Ghost DSH Station.app/Contents/Resources/node_modules', path.join(staged, 'node_modules'), 'dir')
  const { apply } = await import(pathToFileURL(path.join(staged, 'plugin', 'index.js')).href)
  apply(ctx, { stateDir, capacityDispatchOverride: async () => ({ dispatched: false }) })
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) { try { cleanup() } catch { /* already disposed */ } }
    await new Promise(resolve => setTimeout(resolve, 30))
    fs.rmSync(root, { recursive: true, force: true })
  })
  await resumeManagement(captured.find(def => def.name === 'hive_lifecycle'), 'session-main-1', worktree)
  const replaceTool = captured.find(d => d.name === 'hive_replace_reviewer')
  const pauseTool = captured.find(d => d.name === 'hive_pause_space')
  const resumeTool = captured.find(d => d.name === 'hive_resume_space')
  assert.ok(replaceTool, 'hive_replace_reviewer must be registered')
  let userText = `暂停空间 ${space.name}`
  const execCtx = {
    agent: {
      id: 'session-main-1',
      session: {
        id: 'session-main-1',
        header: { id: 'session-main-1', cwd: worktree, workspaceId: 'ws-1', parentSession: undefined },
        readEvents: async () => [{ type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } }],
      },
    },
    signal: new AbortController().signal,
  }
  // Paused space refuses takeover.
  await pauseTool.execute({ spaceId: space.id, reason: 'test pause' }, execCtx)
  await assert.rejects(() => replaceTool.execute({ reference: 'acme-org/service#225', reviewId: review.id, reviewer: 'session-reviewer-2' }, execCtx), /暂停|停用/)
  userText = `恢复空间 ${space.name}`
  await resumeTool.execute({ spaceId: space.id }, execCtx)
  const res = await replaceTool.execute({ reference: 'acme-org/service#225', reviewId: review.id, reviewer: 'session-reviewer-2' }, execCtx)
  assert.equal(res.changed, true)
  assert.equal(res.record.reviewer.sessionId, 'session-reviewer-2')
  assert.equal(permissions.get('session-reviewer-2'), 'read-only')
  assert.equal(selectedModels.get('session-reviewer-2')?.model, 'sol-latest')
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].sessionId, 'session-reviewer-2')
  assert.equal(res.briefing.outcome, 'accepted')
})

test('R1: replaceReviewer awaits async setPermission and agent.model.select rejections before committing any transfer with zero unhandledRejection', async (t) => {
  for (const mode of ['setPermission', 'modelSelect']) {
    const scene = await makeScene(t)
    // Make the original reviewer unavailable so replacement reaches permission/model setup.
    scene.liveSessions.delete('session-reviewer-1')
    scene.rows.find(r => r.sessionId === 'session-reviewer-1').status = 'closed'
    const before = scene.reviewStore.getById(scene.reviewId)
    const unhandled = []
    const onUnhandled = reason => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      const customSessionController = mode === 'modelSelect'
        ? {
            ...scene.sessionController,
            async resolveAgent(id) {
              return { agent: { id, model: { select: async () => { throw new Error('model select async failure') } } } }
            },
          }
        : scene.sessionController
      const customSetPermission = mode === 'setPermission'
        ? async () => { throw new Error('readonly permission async failure') }
        : scene.setPermission
      await assert.rejects(
        () => replaceReviewer({
          space: scene.space, intake: scene.intake, executionStore: scene.executionStore, reviewStore: scene.reviewStore,
          sessionController: customSessionController, liveSessions: scene.liveSessions,
          setPermission: customSetPermission, getPermission: scene.getPermission, modelForRole: scene.modelForRole,
          reviewId: scene.reviewId, reviewer: { sessionId: 'session-reviewer-2', workspacePath: scene.worktree },
        }),
        err => (mode === 'setPermission' ? /readonly permission async failure/ : /model select async failure/).test(String(err?.message ?? err)),
        `${mode} rejection must propagate`,
      )
      await new Promise(resolve => setTimeout(resolve, 30))
      assert.equal(unhandled.length, 0, `${mode} must not cause unhandledRejection`)
      const after = scene.reviewStore.getById(scene.reviewId)
      assert.equal(after.reviewer.sessionId, 'session-reviewer-1', `${mode}: reviewer must stay unchanged`)
      assert.equal(after.reviewerTransfers, undefined, `${mode}: no transfer may be recorded`)
      assert.deepEqual(after, before, `${mode}: review ledger must be completely unchanged`)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  }
})

test('R1: inspectReviewerAvailability reports deleted when old reviewer is absent from a readable Host list and replaceReviewer still fails closed on #219 lineage', async (t) => {
  const scene = await makeScene(t)
  const oldId = 'session-reviewer-1'
  const index = scene.rows.findIndex(r => r.sessionId === oldId)
  assert.ok(index >= 0)
  const [removed] = scene.rows.splice(index, 1)
  scene.liveSessions.delete(oldId)
  const record = scene.reviewStore.getById(scene.reviewId)

  // Readable list (array) without oldId and no liveSessions map => deleted.
  const availability = await inspectReviewerAvailability({ record, sessionController: scene.sessionController, liveSessions: null })
  assert.equal(availability.unavailable, true)
  assert.equal(availability.reason, 'deleted')
  assert.match(availability.detail, /列表/)

  // Unreadable list keeps later liveSessions/briefing checks.
  const unreadable = { async list() { throw new Error('list unavailable') } }
  const liveStillThere = new Map([[oldId, { id: oldId, cwd: scene.worktree }]])
  const activeByLive = await inspectReviewerAvailability({ record, sessionController: unreadable, liveSessions: liveStillThere, getPermission: () => 'read-only' })
  assert.equal(activeByLive.unavailable, false)
  assert.equal(activeByLive.reason, 'active')
  const missingLive = await inspectReviewerAvailability({ record, sessionController: unreadable, liveSessions: new Map() })
  assert.equal(missingLive.unavailable, true)

  // replaceReviewer must fail closed with #219 lineage error (old reviewer absent from host list), not REVIEWER_STILL_ACTIVE.
  await assert.rejects(
    () => replaceReviewer({
      space: scene.space, intake: scene.intake, executionStore: scene.executionStore, reviewStore: scene.reviewStore,
      sessionController: scene.sessionController, liveSessions: null,
      setPermission: scene.setPermission, getPermission: scene.getPermission, modelForRole: scene.modelForRole,
      reviewId: scene.reviewId, reviewer: { sessionId: 'session-reviewer-2', workspacePath: scene.worktree },
    }),
    err => err.code === 'REVIEWER_LINEAGE_UNVERIFIED',
  )
  assert.equal(scene.reviewStore.getById(scene.reviewId).reviewer.sessionId, 'session-reviewer-1')
  assert.equal(scene.reviewStore.getById(scene.reviewId).reviewerTransfers, undefined)
  // Restore row to keep cleanup coherent for t.after.
  scene.rows.splice(index, 0, removed)
})

test('task-212: replaceReviewer recognizes native workspaceRegistry.archivedSessionIds while keeping healthy/wrong-id/missing-evidence/archived-successor guards', async (t) => {
  const scene = await makeScene(t)
  await scene.failRound(scene.reviewId, 'session-reviewer-1', scene.commit1, 1, '首轮发现缺陷')
  const { nextCommit } = await scene.requestAndCommitFix(scene.reviewId, 'session-reviewer-1', 1, 'export const v = 2\n', 'fix: v2')
  assert.ok(nextCommit)

  const oldRow = scene.rows.find(r => r.sessionId === 'session-reviewer-1')
  oldRow.title = '审查者一号'
  oldRow.displayName = 'reviewer-alpha'
  const oldLive = scene.liveSessions.get('session-reviewer-1')
  oldLive.archived = false
  oldLive.closed = false
  oldLive.disposed = false
  scene.permissions.set('session-reviewer-1', 'read-only')

  const nextRow = scene.rows.find(r => r.sessionId === 'session-reviewer-2')
  nextRow.title = '审查者二号'
  const nextLive = scene.liveSessions.get('session-reviewer-2')
  nextLive.archived = false
  nextLive.closed = false

  const callReplace = (workspaceRegistry, reviewerId = 'session-reviewer-2') => replaceReviewer({
    space: scene.space,
    intake: scene.intake,
    executionStore: scene.executionStore,
    reviewStore: scene.reviewStore,
    sessionController: scene.sessionController,
    liveSessions: scene.liveSessions,
    workspaceRegistry,
    setPermission: scene.setPermission,
    getPermission: scene.getPermission,
    modelForRole: scene.modelForRole,
    reviewId: scene.reviewId,
    reviewer: { sessionId: reviewerId, workspacePath: scene.worktree },
  })

  // Missing / unreadable registry evidence never proves archival.
  for (const registry of [
    null,
    undefined,
    {},
    { archivedSessionIds: null },
    { archivedSessionIds: 'session-reviewer-1' },
    { get archivedSessionIds() { throw new Error('registry unavailable') } },
  ]) {
    await assert.rejects(() => callReplace(registry), err => err.code === 'REVIEWER_STILL_ACTIVE')
  }

  // Healthy reviewer with same-name / prefix wrong IDs in archivedSessionIds stays protected.
  const wrongIdsRegistry = { archivedSessionIds: ['session-reviewer-1-copy', 'session-reviewer-10', '审查者一号', 'reviewer-alpha'] }
  await assert.rejects(() => callReplace(wrongIdsRegistry), err => err.code === 'REVIEWER_STILL_ACTIVE')

  // Archived exact ID in Array (real #282 shape: listed, liveArchived=false, liveClosed=false, read-only).
  const archivedBothRegistry = { archivedSessionIds: ['session-reviewer-1', 'session-reviewer-2'] }
  const avail = await inspectReviewerAvailability({
    record: scene.reviewStore.getById(scene.reviewId),
    sessionController: scene.sessionController,
    liveSessions: scene.liveSessions,
    getPermission: scene.getPermission,
    workspaceRegistry: archivedBothRegistry,
  })
  assert.equal(avail.unavailable, true)
  assert.equal(avail.reason, 'unavailable')
  assert.match(avail.detail, /归档/)

  // Archived replacement candidate MUST be rejected without mutating permission/model/transfer.
  await assert.rejects(
    () => callReplace(archivedBothRegistry, 'session-reviewer-2'),
    err => err.code === 'REVIEWER_SESSION_UNAVAILABLE' && /归档/.test(err.message),
  )
  assert.equal(scene.permissions.get('session-reviewer-2') ?? null, null)
  assert.equal(scene.modelSelections.get('session-reviewer-2') ?? null, null)
  assert.equal(scene.reviewStore.getById(scene.reviewId).reviewer.sessionId, 'session-reviewer-1')
  assert.equal(scene.reviewStore.getById(scene.reviewId).reviewerTransfers, undefined)

  // Healthy successor takes over when original reviewer is archived via Set or Array.
  const originalRounds = scene.reviewStore.getById(scene.reviewId).rounds.length
  const replaced = await callReplace({ archivedSessionIds: new Set(['session-reviewer-1']) }, 'session-reviewer-2')
  assert.equal(replaced.changed, true)
  assert.equal(replaced.record.id, scene.reviewId)
  assert.equal(replaced.record.reviewer.sessionId, 'session-reviewer-2')
  assert.equal(replaced.record.rounds.length, originalRounds)
  assert.equal(replaced.record.reviewerTransfers.length, 1)
  assert.equal(replaced.record.reviewerTransfers[0].fromSessionId, 'session-reviewer-1')
  assert.equal(replaced.record.reviewerTransfers[0].toSessionId, 'session-reviewer-2')
  assert.equal(scene.permissions.get('session-reviewer-2'), 'read-only')
  assert.equal(scene.modelSelections.get('session-reviewer-2')?.model, 'review-latest-v2')
})

test('task-212: real apply() hive_replace_reviewer passes workspaceRegistry.archivedSessionIds for #282 shape and blocks archived successor', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-r282-entry-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo, { recursive: true })
  await git(repo, ['init', '-b', 'dev'])
  await git(repo, ['config', 'user.email', 'test@example.com'])
  await git(repo, ['config', 'user.name', 'Test'])
  await git(repo, ['remote', 'add', 'origin', 'https://github.com/acme-org/service.git'])
  const baseCommit = await commitFile(repo, 'base.txt', 'base\n', 'base')
  const worktree = path.join(root, 'wt')
  await git(repo, ['worktree', 'add', '-b', BRANCH, worktree, baseCommit])
  const commit1 = await commitFile(worktree, 'feature.js', 'export const v = 1\n', 'feat: v1')
  const stateDir = path.join(root, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const spaceStore = openHiveStore(path.join(stateDir, 'spaces.json'))
  const createdSpace = spaceStore.createSpace({ name: 'Alpha 空间' })
  const boundSpace = spaceStore.bindWorkspace({
    spaceId: createdSpace.id,
    workspace: { id: 'ws-1', path: worktree, title: 'service' },
    repoFacts: {
      remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev', remote: null },
    },
  })
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const ref = { repoKey: 'github.com/acme-org/service', host: 'github.com', owner: 'acme-org', repo: 'service', number: 282 }
  const { record: intake } = intakeStore.takeOver({
    space: boundSpace, ref, sessionId: 'session-main-1', startRequested: true,
    issue: { url: 'https://github.com/acme-org/service/issues/282', title: '原生归档交接', state: 'OPEN', labels: [], bodyExcerpt: '验证 archivedSessionIds 接任', bodyTruncated: false, updatedAt: '2026-12-26T00:00:00.000Z' },
  })
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const slot = { slotId: 'slot-1', status: 'granted', spaceId: boundSpace.id, issueKey: 'github.com/acme-org/service#282', resources: [] }
  const acquired = executionStore.acquireSeat({ space: boundSpace, intake, slot })
  const executionId = acquired.record.id
  executionStore.update(executionId, next => {
    next.worktreeId = 'wt-1'; next.worktreePath = worktree; next.branch = BRANCH; next.baseCommit = baseCommit
    next.status = 'settled'; next.sessionId = 'session-exec-1'; next.originalSessionId = 'session-exec-1'
    next.sessions = [{ sessionId: 'session-exec-1', openedAt: '2026-12-26T00:01:00.000Z', reason: 'initial', replaces: null, verifiedAt: '2026-12-26T00:01:01.000Z', workspaceId: 'ws-1' }]
  })
  executionStore.releaseSeat(executionId, { reason: 'settled:latest-root-turn-ended' })
  const reviewStore = openReviewStore(path.join(stateDir, 'reviews.json'))
  const realWorktree = fs.realpathSync(worktree)
  const review = reviewStore.start({
    space: boundSpace, intake, executionId, executorSessionId: 'session-exec-1',
    worktreePath: realWorktree, branch: BRANCH, baseCommit,
    requirements: { source: 'https://github.com/acme-org/service/issues/282', title: intake.title, body: '验证 archivedSessionIds 接任' },
    reviewer: { sessionId: 'session-reviewer-1' }, candidateCommit: commit1,
  })
  const rows = [
    { sessionId: 'session-main-1', parentSessionId: null, cwd: worktree, status: 'active' },
    { sessionId: 'session-owner-1', parentSessionId: null, cwd: worktree, status: 'active' },
    { sessionId: 'session-exec-1', parentSessionId: null, cwd: worktree, status: 'active' },
    { sessionId: 'session-reviewer-1', parentSessionId: null, cwd: worktree, status: 'active' },
    { sessionId: 'session-reviewer-2', parentSessionId: null, cwd: worktree, status: 'active' },
    { sessionId: 'session-reviewer-3', parentSessionId: null, cwd: worktree, status: 'active' },
  ]
  const liveSessions = new Map(rows.map(r => [r.sessionId, { id: r.sessionId, cwd: r.cwd, archived: false, closed: false }]))
  const permissions = new Map([['session-reviewer-1', 'read-only']])
  const selectedModels = new Map()
  const prompts = []
  const archivedSessionIds = []
  const captured = []
  const cleanups = []
  const noop = () => {}
  const stubs = {
    workingDirectory: worktree,
    tools: { register: def => { captured.push(def); return noop } },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry: {
      get archivedSessionIds() { return [...archivedSessionIds] },
      get: id => id === 'ws-1' ? { id: 'ws-1', path: worktree, directory: worktree, sessionIds: ['session-main-1'] } : undefined,
      getById: id => id === 'ws-1' ? { id: 'ws-1', path: worktree, directory: worktree, sessionIds: ['session-main-1'] } : null,
      list: () => [{ id: 'ws-1', path: worktree, directory: worktree, sessionIds: ['session-main-1'] }],
    },
    sessionController: {
      async list() { return { items: rows.map(r => ({ ...r })) } },
      async resolveAgent(id) { return { agent: { id, model: { select(sel) { selectedModels.set(id, sel) } } } } },
      async prompt(req) { prompts.push(req); return { accepted: true } },
      async readEvents() { return { events: [] } },
    },
    sessions: liveSessions,
    agents: {},
    permissionPresets: { set(live, preset) { permissions.set(live.id, preset) }, get(live) { return permissions.get(live.id) ?? null } },
    llm: {
      listProviders: () => [{ id: 'mock' }],
      listModels: async () => [{ provider: 'mock', id: 'sol-latest', name: 'Sol' }],
      resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'medium' }] } }),
    },
    jobs: {}, subagents: {}, commands: { register: noop }, userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name],
    on: noop, emit: noop, reflect: { provide: noop },
    effect: factory => { const cleanup = factory(); if (typeof cleanup === 'function') cleanups.push(cleanup) },
    tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    permissionPresets: stubs.permissionPresets,
    inject: (_deps, callback) => callback(ctx),
  }
  const staged = path.join(root, 'staged')
  fs.mkdirSync(staged, { recursive: true })
  fs.cpSync(path.resolve('plugin/dsh-ghost-hive'), path.join(staged, 'plugin'), { recursive: true })
  fs.symlinkSync('/Applications/Ghost DSH Station.app/Contents/Resources/node_modules', path.join(staged, 'node_modules'), 'dir')
  const { apply } = await import(pathToFileURL(path.join(staged, 'plugin', 'index.js')).href)
  apply(ctx, { stateDir, capacityDispatchOverride: async () => ({ dispatched: false }) })
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) { try { cleanup() } catch { /* already disposed */ } }
    await new Promise(resolve => setTimeout(resolve, 30))
    fs.rmSync(root, { recursive: true, force: true })
  })
  await resumeManagement(captured.find(def => def.name === 'hive_lifecycle'), 'session-main-1', worktree)
  const replaceTool = captured.find(d => d.name === 'hive_replace_reviewer')
  const execCtx = {
    agent: {
      id: 'session-main-1',
      session: {
        id: 'session-main-1',
        header: { id: 'session-main-1', cwd: worktree, workspaceId: 'ws-1', parentSession: undefined },
        readEvents: async () => [],
      },
    },
    signal: new AbortController().signal,
  }

  // Healthy original reviewer is refused.
  await assert.rejects(
    () => replaceTool.execute({ reference: 'acme-org/service#282', reviewId: review.id, reviewer: 'session-reviewer-2' }, execCtx),
    /健康在任/,
  )

  // Real #282 shape: original and reviewer-2 are archived in workspaceRegistry.archivedSessionIds, yet still listed/live/read-only.
  archivedSessionIds.push('session-reviewer-1', 'session-reviewer-2')
  await assert.rejects(
    () => replaceTool.execute({ reference: 'acme-org/service#282', reviewId: review.id, reviewer: 'session-reviewer-2' }, execCtx),
    err => err.code === 'REVIEWER_SESSION_UNAVAILABLE' && /已在宿主归档/.test(err.message),
  )
  assert.equal(prompts.length, 0)
  assert.equal(permissions.get('session-reviewer-2') ?? null, null)

  // Unarchived qualified reviewer-3 takes over cleanly on the same review record.
  const res = await replaceTool.execute({ reference: 'acme-org/service#282', reviewId: review.id, reviewer: 'session-reviewer-3' }, execCtx)
  assert.equal(res.changed, true)
  assert.equal(res.record.id, review.id)
  assert.equal(res.record.reviewer.sessionId, 'session-reviewer-3')
  assert.equal(permissions.get('session-reviewer-3'), 'read-only')
  assert.equal(selectedModels.get('session-reviewer-3')?.model, 'sol-latest')
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].sessionId, 'session-reviewer-3')
  assert.equal(res.briefing.outcome, 'accepted')
})
