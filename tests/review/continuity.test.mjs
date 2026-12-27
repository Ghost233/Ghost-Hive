import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore, REVIEW_AXES } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import { startIndependentReview, deliverReviewBriefing, submitReviewRound, requestExecutorFix, resubmitForReview } from '../../plugin/dsh-ghost-hive/lib/review.js'
import { assertNativeReviewContextBound, assertReviewContextBound, reviewerContinuity, readReviewOutcome, reviewContextBoundary } from '../../plugin/dsh-ghost-hive/lib/review/continuity.js'

const execFileAsync = promisify(execFile)
const REPO_KEY = 'github.com/acme-org/service'

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 })
  return stdout.trim()
}

async function commitFile(worktree, name, content, message) {
  fs.writeFileSync(path.join(worktree, name), content)
  await git(worktree, ['add', name])
  await git(worktree, ['commit', '-m', message])
  return git(worktree, ['rev-parse', 'HEAD'])
}

function axes() {
  return Object.fromEntries(REVIEW_AXES.map(key => [key, { checked: true, evidence: '逐项对照本工单原始需求与当前候选。' }]))
}

function makeIntake(number, title) {
  return {
    id: `intake-${number}`, spaceId: 'space-1', spaceName: 'Alpha 单仓空间', mainSessionId: 'session-main-1',
    repoKey: REPO_KEY, host: 'github.com', owner: 'acme-org', repo: 'service', number, issueState: 'OPEN',
    url: `https://github.com/acme-org/service/issues/${number}`, title,
  }
}

async function makeTwoIssueScene(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-review-continuity-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const repo = path.join(root, 'checkout')
  fs.mkdirSync(repo)
  await git(repo, ['init', '-b', 'main'])
  await git(repo, ['config', 'user.email', 'hive@example.test'])
  await git(repo, ['config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), '# review fixture\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-m', 'initial'])
  await git(repo, ['checkout', '-b', 'dev'])
  fs.writeFileSync(path.join(repo, 'dev.txt'), 'dev base\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-m', 'dev base'])
  const base = await git(repo, ['rev-parse', 'HEAD'])

  const cases = [
    { number: 36, title: 'A issue', branch: 'issue/36-a', worker: 'session-exec-a', body: 'A 必须导出 alpha；测试须断言 alpha。', value: 'alpha' },
    { number: 37, title: 'B issue', branch: 'issue/37-b', worker: 'session-exec-b', body: 'B 必须导出 beta；不得沿用 A 的批准；测试须断言 beta。', value: 'beta' },
  ]
  const space = {
    id: 'space-1', name: 'Alpha 单仓空间', multiRepoMode: false,
    repo: {
      workspaceId: 'ws-1', workspacePath: repo,
      remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev', remote: null },
      owner: { id: 'owner-1', role: 'repo-owner', displayName: 'service 仓库负责人', sessionId: null },
    },
  }
  const executionStore = openExecutionStore(path.join(root, 'state', 'executions.json'))
  const reviewStore = openReviewStore(path.join(root, 'state', 'reviews.json'))
  const casesById = {}
  let seq = 100
  for (const item of cases) {
    const worktree = path.join(root, item.branch)
    await git(repo, ['worktree', 'add', '-b', item.branch, worktree, 'dev'])
    const head = await commitFile(worktree, 'feature.js', `export const value = '${item.value}'\n`, `feat: ${item.number} ${item.value}`)
    const intake = makeIntake(item.number, item.title)
    const acquired = executionStore.acquireSeat({ space, intake, slot: { slotId: `slot-${item.number}`, status: 'granted', spaceId: space.id, issueKey: `${REPO_KEY}#${item.number}` } })
    const executionId = acquired.record.id
    executionStore.update(executionId, next => {
      next.worktreeId = `worktree-${item.number}`
      next.worktreePath = worktree
      next.branch = item.branch
      next.baseCommit = base
      next.status = 'settled'
      next.sessionId = item.worker
      next.originalSessionId = item.worker
      next.sessions = [{ sessionId: item.worker, openedAt: '2026-12-21T10:01:00.000Z', reason: 'initial', replaces: null, verifiedAt: '2026-12-21T10:01:01.000Z', workspaceId: 'ws-1' }]
    })
    executionStore.releaseSeat(executionId, { reason: 'settled:latest-root-turn-ended' })
    casesById[item.number] = {
      ...item, intake, worktree, realPath: fs.realpathSync(worktree), head, executionId, base,
      requirements: { source: `https://github.com/acme-org/service/issues/${item.number}`, title: item.title, body: item.body },
      async nativeRun({ exitCode = 0, command = 'node --test' } = {}) {
        seq += 1
        const current = await git(worktree, ['rev-parse', 'HEAD'])
        return { sessionId: item.worker, seq, command, exitCode, cwd: fs.realpathSync(worktree), head: current, headBefore: current, statusBefore: '' }
      },
    }
  }
  const sessionController = {
    async list() {
      return { items: [
        { sessionId: 'session-exec-a', parentSessionId: undefined },
        { sessionId: 'session-exec-b', parentSessionId: undefined },
        { sessionId: 'session-reviewer', parentSessionId: undefined },
        { sessionId: 'session-reviewer-2', parentSessionId: undefined },
      ] }
    },
  }
  const reviewer = { sessionId: 'session-reviewer' }
  const scene = {
    root, reviewStore, sessionController, reviewer, A: casesById[36], B: casesById[37],
    async start(item, reviewerOverride = reviewer) {
      return startIndependentReview({ space, intake: item.intake, executionStore, reviewStore, sessionController, executionId: item.executionId, reviewer: reviewerOverride, requirements: item.requirements, resumeBriefing: true })
    },
    async deliver(item, reviewId, outcome = 'accepted') {
      let calls = 0
      const deliveries = []
      const result = await deliverReviewBriefing({ reviewStore, reviewId, deliver: async request => { calls += 1; deliveries.push(request); return { sessionId: request.sessionId, outcome } } })
      return { result, calls, deliveries }
    },
    async submit(item, reviewId, extra = {}) {
      const tests = extra.tests ?? [{ command: 'node --test' }]
      const nativeTestRuns = 'nativeTestRuns' in extra ? extra.nativeTestRuns : [await item.nativeRun({ exitCode: extra.exitCode ?? 0 })]
      const { tests: _tests, nativeTestRuns: _runs, exitCode: _exit, ...rest } = extra
      return submitReviewRound({ reviewStore, reviewId, reviewerSessionId: reviewer.sessionId, axes: axes(), findings: [], tests, nativeTestRuns, ...rest })
    },
  }
  return scene
}

test('the same qualified reviewer completes A then B with separate requirements, candidates, evidence and verdicts', async (t) => {
  const scene = await makeTwoIssueScene(t)
  const startedA = await scene.start(scene.A)
  assert.equal(startedA.record.reviewer.sessionId, scene.reviewer.sessionId)
  assert.notEqual(startedA.record.reviewer.sessionId, startedA.record.executorSessionId)
  assert.equal(startedA.continuity.reused, false)

  const aBrief = await scene.deliver(scene.A, startedA.record.id)
  assert.equal(aBrief.result.outcome, 'accepted')
  assert.equal(aBrief.calls, 1)
  assert.match(aBrief.deliveries[0].instruction, /A 必须导出 alpha/)
  assert.doesNotMatch(aBrief.deliveries[0].instruction, /B 必须导出 beta/)
  assert.match(aBrief.deliveries[0].instruction, /HIVE-REVIEW-CONTEXT/)

  const aPass = await scene.submit(scene.A, startedA.record.id)
  assert.equal(aPass.round.verdict, 'pass')
  assert.equal(aPass.record.status, 'passed')

  const startedB = await scene.start(scene.B)
  assert.equal(startedB.record.reviewer.sessionId, startedA.record.reviewer.sessionId)
  assert.notEqual(startedB.record.reviewer.sessionId, startedB.record.executorSessionId)
  assert.notEqual(startedB.record.executorSessionId, startedA.record.executorSessionId)
  assert.notEqual(startedB.record.currentCandidate.commit, startedA.record.currentCandidate.commit)
  assert.deepEqual(startedB.continuity.priorReviewIds, [startedA.record.id])
  assert.deepEqual(startedB.continuity.priorIssueKeys, [startedA.record.issueKey])
  assert.equal(startedB.continuity.reused, true)
  assert.notEqual(startedB.record.requirements.title, startedA.record.requirements.title)
  assert.equal(startedB.record.requirements.body, scene.B.requirements.body)

  // A's accepted briefing and approval cannot bind B. B must receive its own
  // current-review briefing before any verdict, even from the same real session.
  await assert.rejects(scene.submit(scene.B, startedB.record.id), error => error.code === 'REVIEW_CONTEXT_UNBOUND')
  assert.equal(scene.reviewStore.getById(startedB.record.id).rounds.length, 0)
  assert.equal(scene.reviewStore.getById(startedA.record.id).status, 'passed')

  const bBrief = await scene.deliver(scene.B, startedB.record.id)
  assert.equal(bBrief.result.outcome, 'accepted')
  assert.equal(bBrief.calls, 1)
  assert.match(bBrief.deliveries[0].instruction, /B 必须导出 beta/)
  assert.match(bBrief.deliveries[0].instruction, /不得带入、继承或合并/)
  assert.doesNotMatch(bBrief.deliveries[0].instruction, /A 必须导出 alpha/)

  // Repeating the same delivery uses the stable receipt and adds neither a
  // native message nor a round.
  const bBriefAgain = await scene.deliver(scene.B, startedB.record.id)
  assert.equal(bBriefAgain.calls, 0)
  assert.equal(bBriefAgain.result.deliveryId, bBrief.result.deliveryId)
  assert.equal(scene.reviewStore.getById(startedB.record.id).briefings.length, 1)
  assert.equal(scene.reviewStore.getById(startedB.record.id).rounds.length, 0)

  // An accepted queue receipt is not yet consumed context: A's native message
  // cannot satisfy B, and B's own message must have arrived in the native log.
  const beforeB = scene.reviewStore.getById(startedB.record.id)
  assert.throws(() => assertNativeReviewContextBound({
    reviewStore: scene.reviewStore, record: beforeB, events: [{ type: 'user/message', seq: 1, data: { source: { rpcId: aBrief.result.deliveryId } } }],
  }), error => error.code === 'REVIEW_CONTEXT_UNCONSUMED')
  const nativeB = assertNativeReviewContextBound({
    reviewStore: scene.reviewStore, record: beforeB,
    events: [
      { type: 'user/message', seq: 1, data: { source: { rpcId: aBrief.result.deliveryId } } },
      { type: 'user/message', seq: 22, data: { source: { rpcId: bBrief.result.deliveryId } } },
    ],
  })
  assert.equal(nativeB.nativeEventConfirmed, true)
  assert.equal(nativeB.nativeSeq, 22)
  assert.equal(nativeB.bound.reviewId, startedB.record.id)

  // A's native test evidence belongs to A's executor and candidate, never B.
  const staleRun = await scene.A.nativeRun({ command: 'node --test' })
  await assert.rejects(scene.submit(scene.B, startedB.record.id, { nativeTestRuns: [staleRun] }), error => ['TEST_EVIDENCE_FOREIGN_SESSION', 'TEST_EVIDENCE_STALE'].includes(error.code))
  assert.equal(scene.reviewStore.getById(startedB.record.id).rounds.length, 0)

  const ownRun = await scene.B.nativeRun({ command: 'node --test', exitCode: 1 })
  const bFail = await submitReviewRound({
    reviewStore: scene.reviewStore, reviewId: startedB.record.id, reviewerSessionId: scene.reviewer.sessionId,
    axes: axes(), findings: [{ category: 'requirement-omission', summary: 'B 的验收未被候选覆盖', evidence: '按 B 原始需求核对当前候选。', location: 'feature.js:1' }],
    tests: [{ command: 'node --test' }], nativeTestRuns: [ownRun],
  })
  assert.equal(bFail.round.verdict, 'fail')
  assert.equal(bFail.record.status, 'fix-requested')
  assert.equal(bFail.continuity.reused, true)
  assert.deepEqual(bFail.continuity.bound.reviewId, startedB.record.id)
  assert.equal(bFail.record.rounds.length, 1)

  // A's approval and B's finding stay in their own immutable registrations.
  const aRead = readReviewOutcome(scene.reviewStore, { reviewId: startedA.record.id })
  const bRead = readReviewOutcome(scene.reviewStore, { reviewId: startedB.record.id })
  assert.equal(aRead.status, 'passed')
  assert.equal(aRead.verdict, 'pass')
  assert.equal(aRead.rounds.length, 1)
  assert.deepEqual(aRead.rounds[0].findings, [])
  assert.equal(bRead.status, 'fix-requested')
  assert.equal(bRead.verdict, 'fail')
  assert.equal(bRead.rounds[0].findings[0].summary, 'B 的验收未被候选覆盖')
  assert.equal(aRead.reviewerSessionId, bRead.reviewerSessionId)
  assert.notEqual(aRead.executorSessionId, bRead.executorSessionId)
  assert.notEqual(aRead.requirements.digest, bRead.requirements.digest)
  assert.notEqual(aRead.currentCandidate.commit, bRead.currentCandidate.commit)
  assert.equal(aRead.mergeAuthorized, false)
  assert.equal(bRead.mergeAuthorized, false)

  const byA = readReviewOutcome(scene.reviewStore, { repoKey: REPO_KEY, number: 36 })
  const byB = readReviewOutcome(scene.reviewStore, { repoKey: REPO_KEY, number: 37 })
  assert.equal(byA.reviewId, startedA.record.id)
  assert.equal(byB.reviewId, startedB.record.id)
  assert.throws(() => readReviewOutcome(scene.reviewStore, { reviewId: startedA.record.id, repoKey: REPO_KEY, number: 37 }), error => error.code === 'REVIEW_ISSUE_MISMATCH')
  const continuityB = reviewerContinuity(scene.reviewStore, scene.reviewStore.getById(startedB.record.id))
  assert.equal(continuityB.sessionId, scene.reviewer.sessionId)
  assert.deepEqual(continuityB.priorReviewIds, [startedA.record.id])
  const boundaryB = reviewContextBoundary(scene.reviewStore.getById(startedB.record.id)).join('\n')
  assert.match(boundaryB, new RegExp(`review=${startedB.record.id}`))
  assert.match(boundaryB, new RegExp(startedB.record.currentCandidate.commit))
  assert.doesNotMatch(boundaryB, new RegExp(startedA.record.id))
})

test('a reused reviewer needs a fresh briefing for each new candidate round and cannot inherit an earlier round', async (t) => {
  const scene = await makeTwoIssueScene(t)
  const startedA = await scene.start(scene.A)
  await scene.deliver(scene.A, startedA.record.id)
  await scene.submit(scene.A, startedA.record.id)

  const startedB = await scene.start(scene.B)
  await scene.deliver(scene.B, startedB.record.id)
  const first = await scene.submit(scene.B, startedB.record.id, { exitCode: 1, findings: [{ category: 'requirement-omission', summary: 'B 第一轮未满足', evidence: '候选断言不足。' }] })
  assert.equal(first.round.verdict, 'fail')
  const firstCommit = first.round.candidateCommit

  await requestExecutorFix({ reviewStore: scene.reviewStore, reviewId: startedB.record.id, deliveryId: 'fix-b-1', deliver: async ({ sessionId }) => ({ sessionId, outcome: 'accepted' }) })
  const nextCommit = await commitFile(scene.B.worktree, 'feature.js', "export const value = 'beta fixed'\n", 'fix: B round 2')
  assert.notEqual(nextCommit, firstCommit)
  const resubmitted = await resubmitForReview({ reviewStore: scene.reviewStore, reviewId: startedB.record.id })
  assert.equal(resubmitted.round, 2)
  await assert.rejects(scene.submit(scene.B, startedB.record.id), error => error.code === 'REVIEW_CONTEXT_UNBOUND')

  const briefRound2 = await scene.deliver(scene.B, startedB.record.id)
  assert.equal(briefRound2.calls, 1)
  assert.match(briefRound2.deliveries[0].deliveryId, /-2-/)
  assert.match(briefRound2.deliveries[0].instruction, new RegExp(nextCommit))
  const pass = await scene.submit(scene.B, startedB.record.id)
  assert.equal(pass.round.round, 2)
  assert.equal(pass.round.verdict, 'pass')
  assert.equal(pass.continuity.reused, true)
  assert.equal(pass.continuity.bound.round, 2)
  assert.equal(pass.continuity.bound.candidateCommit, nextCommit)
  assert.equal(scene.reviewStore.getById(startedA.record.id).status, 'passed')
  assert.equal(readReviewOutcome(scene.reviewStore, { reviewId: startedA.record.id }).verdict, 'pass')
  assert.equal(readReviewOutcome(scene.reviewStore, { reviewId: startedB.record.id }).rounds.length, 2)
})

test('continuity uses trusted store order and only returns prior reviews visible in the caller scope', async (t) => {
  const scene = await makeTwoIssueScene(t)
  const startedA = await scene.start(scene.A)
  await scene.deliver(scene.A, startedA.record.id)
  await scene.submit(scene.A, startedA.record.id)
  const startedB = await scene.start(scene.B)
  await scene.deliver(scene.B, startedB.record.id)

  // A later review can never become A's prior history, even after A has been
  // read back once B exists. Wall-clock timestamps are not used for ordering.
  const file = path.join(scene.root, 'state', 'reviews.json')
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  const rawA = raw.reviews.find(item => item.id === startedA.record.id)
  const rawB = raw.reviews.find(item => item.id === startedB.record.id)
  ;[rawA.createdAt, rawB.createdAt] = [rawB.createdAt, rawA.createdAt]
  fs.writeFileSync(file, JSON.stringify(raw, null, 2))
  const reopened = openReviewStore(file)

  const aAfterB = reviewerContinuity(reopened, reopened.getById(startedA.record.id))
  assert.equal(aAfterB.reused, false)
  assert.deepEqual(aAfterB.priorReviewIds, [])
  assert.deepEqual(aAfterB.priorStatuses, [])
  const bAfterA = reviewerContinuity(reopened, reopened.getById(startedB.record.id))
  assert.equal(bAfterA.reused, true)
  assert.deepEqual(bAfterA.priorReviewIds, [startedA.record.id])

  // An executor authorized for B alone cannot see A's id or status through
  // B's continuity summary; the reviewer and manager can see both A and B.
  const executorBView = reviewerContinuity(reopened, reopened.getById(startedB.record.id), { visibleReviewIds: [startedB.record.id] })
  assert.equal(executorBView.reused, false)
  assert.deepEqual(executorBView.priorReviewIds, [])
  assert.deepEqual(executorBView.priorStatuses, [])

  // A later review in another space is never part of A's scope. Security
  // checks still retain every real prior participation in the same reviewer
  // session, across spaces, so the current briefing gate remains mandatory.
  const crossSpace = reopened.start({
    space: { id: 'space-2', name: 'Beta 空间' },
    intake: { repoKey: REPO_KEY, number: 38 },
    executionId: 'execution-cross-space', executorSessionId: 'session-exec-cross',
    worktreePath: startedB.record.worktreePath, branch: startedB.record.branch, baseCommit: startedB.record.baseCommit,
    requirements: { source: 'https://github.com/acme-org/service/issues/38', title: 'C issue', body: 'C 属于另一空间。' },
    reviewer: scene.reviewer, candidateCommit: startedB.record.currentCandidate.commit,
  })
  const aStillOwn = reviewerContinuity(reopened, reopened.getById(startedA.record.id))
  assert.equal(aStillOwn.reused, false)
  assert.deepEqual(aStillOwn.priorReviewIds, [])
  const crossOwn = reviewerContinuity(reopened, crossSpace)
  assert.equal(crossOwn.reused, false)
  assert.deepEqual(crossOwn.priorReviewIds, [])
  assert.throws(() => assertReviewContextBound({ reviewStore: reopened, record: crossSpace }), error => error.code === 'REVIEW_CONTEXT_UNBOUND')
})
