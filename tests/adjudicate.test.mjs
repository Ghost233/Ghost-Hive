import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore, REVIEW_AXES, MAX_REVIEW_ROUNDS } from '../plugin/dsh-ghost-hive/lib/review-store.js'
import { openAdjudicationStore, ADJUDICATION_CONCLUSIONS } from '../plugin/dsh-ghost-hive/lib/adjudicate-store.js'
import { openIterationStore } from '../plugin/dsh-ghost-hive/lib/iteration-store.js'
import { startIndependentReview, submitReviewRound, requestExecutorFix, resubmitForReview } from '../plugin/dsh-ghost-hive/lib/review.js'
import { startAdjudication, submitAdjudication, buildAdjudicationReturn, arrangeIndependentAdjudication, createReadOnlyAdjudicatorSession, createAdjudicationCoordinator } from '../plugin/dsh-ghost-hive/lib/adjudicate.js'

const execFileAsync = promisify(execFile)
const BRANCH = 'issue/36-review'

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 })
  return stdout.trim()
}

function makeSpace(worktreePath) {
  return {
    id: 'space-1',
    name: 'Alpha 单仓空间',
    multiRepoMode: false,
    repo: {
      workspaceId: 'ws-1',
      workspacePath: worktreePath,
      remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev', remote: null },
      owner: { id: 'owner-1', role: 'repo-owner', displayName: 'service 仓库负责人', sessionId: null },
    },
  }
}

function makeIntake(number = 36) {
  return {
    id: `intake-${number}`,
    spaceId: 'space-1',
    spaceName: 'Alpha 单仓空间',
    mainSessionId: 'session-main-1',
    repoKey: 'github.com/acme-org/service',
    host: 'github.com',
    owner: 'acme-org',
    repo: 'service',
    number,
    url: `https://github.com/acme-org/service/issues/${number}`,
    title: 'T31 independent adjudication',
    issueState: 'OPEN',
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
  return Object.fromEntries(REVIEW_AXES.map(key => [key, { checked: true, evidence: `${key} 已对照原需求与候选提交核对。` }]))
}

async function commitFile(worktree, name, content, message) {
  fs.writeFileSync(path.join(worktree, name), content)
  await git(worktree, ['add', name])
  await git(worktree, ['commit', '-m', message])
  return git(worktree, ['rev-parse', 'HEAD'])
}

function makeSessionController(rows) {
  return {
    rows,
    async list() { return { items: rows.map(row => ({ ...row })) } },
  }
}

async function makeScene(t, { number = 36 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-adjudicate-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const repo = path.join(root, 'checkout')
  fs.mkdirSync(repo)
  await git(repo, ['init', '-b', 'main'])
  await git(repo, ['config', 'user.email', 'hive@example.test'])
  await git(repo, ['config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), '# adjudicate fixture\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-m', 'initial'])
  await git(repo, ['checkout', '-b', 'dev'])
  fs.writeFileSync(path.join(repo, 'dev.txt'), 'dev base\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-m', 'dev base'])
  const worktree = path.join(root, 'worktree')
  await git(repo, ['worktree', 'add', '-b', BRANCH, worktree, 'dev'])
  const base = await git(worktree, ['rev-parse', 'HEAD'])

  const space = makeSpace(worktree)
  const intake = makeIntake(number)
  const executionStore = openExecutionStore(path.join(root, 'state', 'executions.json'))
  const acquired = executionStore.acquireSeat({ space, intake, slot: makeSlot(intake) })
  const executionId = acquired.record.id
  executionStore.update(executionId, next => {
    next.worktreeId = 'worktree-1'
    next.worktreePath = worktree
    next.branch = BRANCH
    next.baseCommit = base
    next.status = 'settled'
    next.sessionId = 'session-executor'
    next.originalSessionId = 'session-executor'
    next.sessions = [{ sessionId: 'session-executor', openedAt: '2026-12-21T10:01:00.000Z', reason: 'initial', replaces: null, verifiedAt: '2026-12-21T10:01:01.000Z', workspaceId: 'ws-1' }]
  })
  executionStore.releaseSeat(executionId, { reason: 'settled:latest-root-turn-ended' })

  const reviewStore = openReviewStore(path.join(root, 'state', 'reviews.json'))
  const adjudicationStore = openAdjudicationStore(path.join(root, 'state', 'adjudications.json'))
  const reviewer = { sessionId: 'session-reviewer' }
  const adjudicator = { sessionId: 'session-adjudicator' }
  const sessionController = makeSessionController([
    { sessionId: 'session-executor', parentSessionId: undefined },
    { sessionId: 'session-reviewer', parentSessionId: undefined },
    { sessionId: 'session-adjudicator', parentSessionId: undefined },
  ])
  const requirements = {
    source: `https://github.com/acme-org/service/issues/${number}`,
    title: 'T31 independent adjudication',
    body: '初审与三轮修复复审均未通过时停止循环，由独立裁定者区分误审、漏修、方案不可行与需求歧义；裁定提供证据，不重置轮次、不改需求、不放行、不授权合入。',
  }
  let seq = 100
  const scene = {
    root, repo, worktree, base, space, intake, executionId, executionStore, reviewStore, adjudicationStore, reviewer, adjudicator, sessionController, requirements,
    async head() { return git(worktree, ['rev-parse', 'HEAD']) },
    async nativeRun(extra = {}) {
      seq += 1
      const head = await this.head()
      return { sessionId: 'session-executor', seq, command: 'node --test', exitCode: 1, cwd: fs.realpathSync(worktree), head, headBefore: head, statusBefore: '', ...extra }
    },
    async startReview(extra = {}) {
      return startIndependentReview({ space, intake, executionStore, reviewStore, adjudicationStore, sessionController, executionId, reviewer, requirements, ...extra })
    },
    async runToAdjudication(reviewId, { onLoopStopped = null, reviewerSessionId = reviewer.sessionId, executorSessionId = 'session-executor' } = {}) {
      let result = null
      for (let round = 1; round <= MAX_REVIEW_ROUNDS; round += 1) {
        result = await submitReviewRound({
          reviewStore, reviewId, reviewerSessionId, axes: completedAxes(),
          findings: [{ id: `finding-r${round}-f1`, category: 'requirement-omission', summary: `第 ${round} 轮仍有需求遗漏`, evidence: '对照工单验收项，候选未覆盖。', location: 'feature.js:1' }],
          tests: [{ command: 'node --test' }],
          nativeTestRuns: [await this.nativeRun({ sessionId: executorSessionId })],
          ...(onLoopStopped ? { onLoopStopped } : {}),
        })
        if (round < MAX_REVIEW_ROUNDS) {
          await requestExecutorFix({ reviewStore, reviewId, deliveryId: `fix-${round}`, deliver: async ({ sessionId }) => ({ sessionId, outcome: 'accepted' }) })
          await commitFile(worktree, 'feature.js', `export const value = ${round}\n`, `fix: round ${round}`)
          await resubmitForReview({ reviewStore, reviewId })
        }
      }
      return result
    },
    reviewRecord(reviewId) { return reviewStore.getById(reviewId) },
    async startAdjudication(extra = {}) {
      const { reviewId, adjudicator: who, ...rest } = extra
      const controller = 'sessionController' in extra ? extra.sessionController : sessionController
      const whoValue = 'adjudicator' in extra ? who : adjudicator
      return startAdjudication({ space, intake, executionStore, reviewStore, adjudicationStore, sessionController: controller, reviewId: reviewId ?? this.reviewId, adjudicator: whoValue, ...rest })
    },
    reviewId: null,
  }
  await commitFile(worktree, 'feature.js', 'export const value = 0\n', 'feat: candidate')
  const started = await scene.startReview()
  scene.reviewId = started.record.id
  return scene
}

test('adjudication opens only after the third failed formal review stops the loop', async (t) => {
  const scene = await makeScene(t)
  await assert.rejects(scene.startAdjudication(), (error) => error.code === 'ADJUDICATION_NOT_REQUIRED')
  const stopped = await scene.runToAdjudication(scene.reviewId)
  assert.equal(stopped.record.status, 'adjudication-required')
  const opened = await scene.startAdjudication()
  assert.equal(opened.record.status, 'in-progress')
  assert.equal(opened.independence.lineageCheckedFromHost, true)
  assert.equal(opened.independence.executorSessionId, 'session-executor')
  assert.equal(opened.independence.reviewerSessionId, 'session-reviewer')
  assert.equal(opened.record.releaseAuthorized, false)
  assert.equal(opened.record.mergeAuthorized, false)
  await assert.rejects(scene.startAdjudication(), (error) => error.code === 'ADJUDICATION_ALREADY_ACTIVE')
})

test('the adjudicator is independent from BOTH original parties per the Host lineage', async (t) => {
  const scene = await makeScene(t)
  await scene.runToAdjudication(scene.reviewId)
  await assert.rejects(scene.startAdjudication({ adjudicator: { sessionId: 'session-executor' } }), (error) => error.code === 'ADJUDICATOR_NOT_INDEPENDENT')
  await assert.rejects(scene.startAdjudication({ adjudicator: { sessionId: 'session-reviewer' } }), (error) => error.code === 'ADJUDICATOR_NOT_INDEPENDENT')
  scene.sessionController.rows.push({ sessionId: 'session-exec-fork', parentSessionId: 'session-executor' })
  scene.sessionController.rows.push({ sessionId: 'session-reviewer-fork', parentSessionId: 'session-reviewer' })
  scene.sessionController.rows.push({ sessionId: 'session-parent', parentSessionId: undefined })
  scene.sessionController.rows.push({ sessionId: 'session-adjudicator-desc', parentSessionId: 'session-parent' })
  scene.sessionController.rows.find(row => row.sessionId === 'session-executor').parentSessionId = 'session-parent'
  await assert.rejects(scene.startAdjudication({ adjudicator: { sessionId: 'session-exec-fork' } }), (error) => error.code === 'ADJUDICATOR_NOT_INDEPENDENT')
  await assert.rejects(scene.startAdjudication({ adjudicator: { sessionId: 'session-reviewer-fork' } }), (error) => error.code === 'ADJUDICATOR_NOT_INDEPENDENT')
  // The executor is an ancestor of this adjudicator candidate: not independent either.
  await assert.rejects(scene.startAdjudication({ adjudicator: { sessionId: 'session-parent' } }), (error) => error.code === 'ADJUDICATOR_NOT_INDEPENDENT')
  await assert.rejects(scene.startAdjudication({ adjudicator: { sessionId: 'session-unknown' } }), (error) => error.code === 'ADJUDICATOR_SESSION_UNKNOWN')
  await assert.rejects(scene.startAdjudication({ sessionController: null }), (error) => error.code === 'SESSION_CONTROLLER_REQUIRED')
  const gap = makeSessionController([
    { sessionId: 'session-executor', parentSessionId: 'session-missing' },
    { sessionId: 'session-reviewer', parentSessionId: undefined },
    { sessionId: 'session-adjudicator', parentSessionId: undefined },
  ])
  await assert.rejects(scene.startAdjudication({ sessionController: gap }), (error) => error.code === 'ADJUDICATOR_LINEAGE_UNVERIFIED' && /session-missing/.test(error.message))
  const ok = await scene.startAdjudication()
  assert.equal(ok.independence.lineageCheckedFromHost, true)
})

test('adjudication excludes earlier formal reviewers and their chain on the same issue, while a qualified adjudicator can still start and conclude', async (t) => {
  const scene = await makeScene(t)
  await scene.runToAdjudication(scene.reviewId)
  scene.sessionController.rows.push({ sessionId: 'session-adjudicator-first', parentSessionId: undefined })
  const first = await scene.startAdjudication({ adjudicator: { sessionId: 'session-adjudicator-first' } })
  const firstConclusion = await submitAdjudication({
    space: scene.space, adjudicationStore: scene.adjudicationStore, reviewStore: scene.reviewStore,
    adjudicationId: first.record.id, adjudicatorSessionId: 'session-adjudicator-first',
    conclusion: 'misjudged', items: misjudgedItems(), evidence: '对照工单正文与四轮审查台账，原审查意见不成立。',
  })
  assert.equal(firstConclusion.record.status, 'concluded')

  await commitFile(scene.worktree, 'feature.js', 'export const value = 5\n', 'feat: new scene reviewed by another session')
  scene.sessionController.rows.push(
    { sessionId: 'session-reviewer-2', parentSessionId: undefined },
    { sessionId: 'session-prior-review-root', parentSessionId: undefined },
    { sessionId: 'session-prior-review-helper', parentSessionId: 'session-reviewer' },
    { sessionId: 'session-current-review-helper', parentSessionId: 'session-reviewer-2' },
  )
  scene.sessionController.rows.find(row => row.sessionId === 'session-reviewer').parentSessionId = 'session-prior-review-root'
  const secondReview = await scene.startReview({ reviewer: { sessionId: 'session-reviewer-2' } })
  assert.notEqual(secondReview.record.id, scene.reviewId)
  await scene.runToAdjudication(secondReview.record.id, { reviewerSessionId: 'session-reviewer-2' })

  const refused = [
    ['session-reviewer', 'session-reviewer'],
    ['session-reviewer-2', 'session-reviewer-2'],
    ['session-prior-review-root', 'session-reviewer'],
    ['session-prior-review-helper', 'session-reviewer'],
    ['session-current-review-helper', 'session-reviewer-2'],
  ]
  for (const [sessionId, participant] of refused) {
    await assert.rejects(
      scene.startAdjudication({ reviewId: secondReview.record.id, adjudicator: { sessionId } }),
      error => error.code === 'ADJUDICATOR_NOT_INDEPENDENT' && error.message.includes(sessionId) && error.message.includes(participant) && error.message.includes('正式审查参与者'),
    )
  }
  assert.equal(scene.adjudicationStore.list().length, 1)
  assert.equal(scene.adjudicationStore.list()[0].status, 'concluded')

  const opened = await scene.startAdjudication({ reviewId: secondReview.record.id })
  assert.equal(opened.record.reviewId, secondReview.record.id)
  assert.equal(opened.record.adjudicator.sessionId, 'session-adjudicator')
  const concluded = await submitAdjudication({
    space: scene.space, adjudicationStore: scene.adjudicationStore, reviewStore: scene.reviewStore,
    adjudicationId: opened.record.id, adjudicatorSessionId: 'session-adjudicator',
    conclusion: 'misjudged', items: misjudgedItems(), evidence: '第二份审查台账的四轮拦截项同样不成立。',
  })
  assert.equal(concluded.record.status, 'concluded')
  assert.equal(concluded.record.conclusion, 'misjudged')
})

test('adjudication excludes the current and former developers and helper subagents from every replacement in the execution history', async (t) => {
  const scene = await makeScene(t)
  await scene.runToAdjudication(scene.reviewId)
  scene.executionStore.update(scene.executionId, next => {
    next.sessionId = 'session-executor-3'
    next.sessions.push({ sessionId: 'session-executor-2', openedAt: '2026-12-21T11:00:00.000Z', reason: 'user-requested', replaces: 'session-executor', verifiedAt: '2026-12-21T11:00:01.000Z', workspaceId: 'ws-1' })
    next.sessions.push({ sessionId: 'session-executor-3', openedAt: '2026-12-21T12:00:00.000Z', reason: 'user-requested', replaces: 'session-executor-2', verifiedAt: '2026-12-21T12:00:01.000Z', workspaceId: 'ws-1' })
  })
  scene.sessionController.rows.push(
    { sessionId: 'session-executor-2', parentSessionId: undefined },
    { sessionId: 'session-executor-3', parentSessionId: undefined },
    { sessionId: 'session-old-dev-root', parentSessionId: undefined },
    { sessionId: 'session-mid-dev-root', parentSessionId: undefined },
    { sessionId: 'session-old-helper', parentSessionId: 'session-executor' },
    { sessionId: 'session-mid-helper', parentSessionId: 'session-executor-2' },
    { sessionId: 'session-current-helper', parentSessionId: 'session-executor-3' },
  )
  scene.sessionController.rows.find(row => row.sessionId === 'session-executor').parentSessionId = 'session-old-dev-root'
  scene.sessionController.rows.find(row => row.sessionId === 'session-executor-2').parentSessionId = 'session-mid-dev-root'
  const refused = [
    ['session-executor-3', '现任开发者'],
    ['session-executor-2', '历任开发者'],
    ['session-executor', '历任开发者'],
    ['session-old-helper', '历任开发者'],
    ['session-mid-helper', '历任开发者'],
    ['session-current-helper', '现任开发者'],
    ['session-old-dev-root', '历任开发者'],
    ['session-mid-dev-root', '历任开发者'],
  ]
  for (const [sessionId, reason] of refused) {
    await assert.rejects(
      scene.startAdjudication({ adjudicator: { sessionId } }),
      error => error.code === 'ADJUDICATOR_NOT_INDEPENDENT' && error.message.includes(sessionId) && error.message.includes(reason),
    )
  }
  assert.equal(scene.adjudicationStore.list().length, 0)
  const opened = await scene.startAdjudication()
  assert.equal(opened.record.adjudicator.sessionId, 'session-adjudicator')
  assert.equal(scene.adjudicationStore.list().length, 1)
})

test('adjudication fails closed when an intermediate historical developer record is missing and accepts again after restoration', async (t) => {
  const scene = await makeScene(t)
  await scene.runToAdjudication(scene.reviewId)
  scene.executionStore.update(scene.executionId, next => {
    next.sessionId = 'session-executor-3'
    next.sessions.push({ sessionId: 'session-executor-2', openedAt: '2026-12-21T11:00:00.000Z', reason: 'user-requested', replaces: 'session-executor', verifiedAt: '2026-12-21T11:00:01.000Z', workspaceId: 'ws-1' })
    next.sessions.push({ sessionId: 'session-executor-3', openedAt: '2026-12-21T12:00:00.000Z', reason: 'user-requested', replaces: 'session-executor-2', verifiedAt: '2026-12-21T12:00:01.000Z', workspaceId: 'ws-1' })
  })
  scene.sessionController.rows.push({ sessionId: 'session-executor-2', parentSessionId: undefined }, { sessionId: 'session-executor-3', parentSessionId: undefined })
  const middleIndex = scene.sessionController.rows.findIndex(row => row.sessionId === 'session-executor-2')
  const [removed] = scene.sessionController.rows.splice(middleIndex, 1)
  await assert.rejects(
    scene.startAdjudication(),
    error => error.code === 'ADJUDICATOR_LINEAGE_UNVERIFIED' && error.message.includes('session-executor-2') && error.message.includes('历任开发者'),
  )
  assert.equal(scene.adjudicationStore.list().length, 0)
  scene.sessionController.rows.splice(middleIndex, 0, removed)
  const opened = await scene.startAdjudication()
  assert.equal(opened.record.adjudicator.sessionId, 'session-adjudicator')
})

function misjudgedItems() {
  return [
    { round: 1, findingId: 'finding-r1-f1', summary: '第 1 轮「需求遗漏」不成立', basis: '工单正文未要求该验收项；审查者把非需求内容当成遗漏（对照 requirements.body 原文）。' },
    { round: 3, findingId: 'finding-r3-f1', summary: '第 3 轮「需求遗漏」同样不成立', basis: '三轮问题描述相同，均与工单正文矛盾；原生测试退出码非 0 是候选本身未实现，不构成本项裁定依据。' },
  ]
}

test('a misjudgment records only the correction basis and never releases or merges', async (t) => {
  const scene = await makeScene(t)
  await scene.runToAdjudication(scene.reviewId)
  const roundsBefore = scene.reviewRecord(scene.reviewId).rounds.length
  const opened = await scene.startAdjudication()
  const concluded = await submitAdjudication({
    space: scene.space, adjudicationStore: scene.adjudicationStore, reviewStore: scene.reviewStore,
    adjudicationId: opened.record.id, adjudicatorSessionId: scene.adjudicator.sessionId,
    conclusion: 'misjudged', items: misjudgedItems(),
    evidence: '对照工单正文与四轮审查台账：被拦截的 finding-r1-f1…finding-r4-f1 均要求工单未写的验收项，属误审；候选未实现需求另行处理，不在本次裁定放行范围。',
  })
  assert.equal(concluded.record.status, 'concluded')
  assert.equal(concluded.record.conclusion, 'misjudged')
  assert.equal(concluded.record.items.length, 2)
  assert.match(concluded.record.items[0].basis, /工单正文/)
  assert.equal(concluded.releaseAuthorized, false)
  assert.equal(concluded.mergeAuthorized, false)
  const review = concluded.review
  assert.equal(review.status, 'adjudication-required')
  assert.equal(review.rounds.length, roundsBefore)
  assert.equal(review.mergeAuthorized, false)
  // A decided review can never be adjudicated again: no round reset, no re-litigation.
  await assert.rejects(scene.startAdjudication(), (error) => error.code === 'ADJUDICATION_ALREADY_CONCLUDED')
  await assert.rejects(
    submitAdjudication({
      space: scene.space, adjudicationStore: scene.adjudicationStore, reviewStore: scene.reviewStore,
      adjudicationId: opened.record.id, adjudicatorSessionId: scene.adjudicator.sessionId,
      conclusion: 'misjudged', items: misjudgedItems(), evidence: '重复提交。',
    }),
    (error) => error.code === 'ADJUDICATION_NOT_IN_PROGRESS',
  )
})

test('adjudication evidence must point at the review ledger and carry the deciding adjudicator', async (t) => {
  const scene = await makeScene(t)
  await scene.runToAdjudication(scene.reviewId)
  const opened = await scene.startAdjudication()
  const base = {
    space: scene.space, adjudicationStore: scene.adjudicationStore, reviewStore: scene.reviewStore,
    adjudicationId: opened.record.id,
  }
  await assert.rejects(submitAdjudication({ ...base, adjudicatorSessionId: 'session-reviewer', conclusion: 'misjudged', items: misjudgedItems(), evidence: 'x' }), (error) => error.code === 'ADJUDICATOR_MISMATCH')
  await assert.rejects(submitAdjudication({ ...base, adjudicatorSessionId: scene.adjudicator.sessionId, conclusion: 'misjudged', items: [{ round: 9, findingId: 'finding-r1-f1', summary: 's', basis: 'b' }], evidence: 'x' }), (error) => error.code === 'ADJUDICATION_ITEM_UNKNOWN')
  await assert.rejects(submitAdjudication({ ...base, adjudicatorSessionId: scene.adjudicator.sessionId, conclusion: 'misjudged', items: [{ round: 1, findingId: 'finding-nope', summary: 's', basis: 'b' }], evidence: 'x' }), (error) => error.code === 'ADJUDICATION_ITEM_UNKNOWN')
  await assert.rejects(submitAdjudication({ ...base, adjudicatorSessionId: scene.adjudicator.sessionId, conclusion: 'misjudged', items: [{ round: 1, summary: 's', basis: 'b' }], evidence: 'x' }), (error) => error.code === 'ADJUDICATION_ITEM_UNKNOWN')
  await assert.rejects(submitAdjudication({ ...base, adjudicatorSessionId: scene.adjudicator.sessionId, conclusion: 'misjudged', items: [], evidence: 'x' }), (error) => error.code === 'INVALID_ITEMS')
  await assert.rejects(submitAdjudication({ ...base, adjudicatorSessionId: scene.adjudicator.sessionId, conclusion: 'nonsense', items: misjudgedItems(), evidence: 'x' }), (error) => error.code === 'INVALID_CONCLUSION')
  await assert.rejects(submitAdjudication({ ...base, adjudicatorSessionId: scene.adjudicator.sessionId, conclusion: 'misjudged', items: misjudgedItems(), evidence: '  ' }), (error) => error.code === 'EVIDENCE_REQUIRED')
  const ok = await submitAdjudication({ ...base, adjudicatorSessionId: scene.adjudicator.sessionId, conclusion: 'misjudged', items: misjudgedItems(), evidence: '对照工单正文与四轮审查台账，拦截项均不成立。' })
  assert.equal(ok.record.status, 'concluded')
})

test('a missed fix returns to the original executor and settles only on a native receipt', async (t) => {
  const scene = await makeScene(t)
  await scene.runToAdjudication(scene.reviewId)
  const opened = await scene.startAdjudication()
  const items = [
    { round: 3, findingId: 'finding-r3-f1', summary: '需求遗漏属实且仍未修复', basis: '对照工单正文验收项与候选提交，三轮均未覆盖；原生测试退出码非 0 与此一致。', established: true, requiredInIssue: true, blocking: true },
  ]
  const base = {
    space: scene.space, adjudicationStore: scene.adjudicationStore, reviewStore: scene.reviewStore,
    adjudicationId: opened.record.id, adjudicatorSessionId: scene.adjudicator.sessionId,
    conclusion: 'missed-fix', items, evidence: '四轮台账与原生测试证据一致，属漏修。',
  }
  const deliveries = []
  let calls = 0
  const held = await submitAdjudication({ ...base, deliveryId: 'return-1', deliver: () => assert.fail('暂停不可投递'), deferResult: () => ({ accepted: true, deferred: true }) })
  assert.equal(held.deferred, true)
  assert.deepEqual(scene.adjudicationStore.getById(opened.record.id).returnAttempts, [])
  // The first call lands but its receipt is unknown; later calls are accepted.
  const deliver = async payload => { calls += 1; deliveries.push(payload); return { sessionId: payload.sessionId, outcome: calls === 1 ? 'unknown' : 'accepted' } }
  await assert.rejects(submitAdjudication({ ...base, deliveryId: 'return-1', deliver }), (error) => error.code === 'RETURN_NOT_ACCEPTED')
  assert.equal(calls, 1)
  let record = scene.adjudicationStore.getById(opened.record.id)
  // 稳定键与待核实先于外部效果持久化：首条尝试即 pending，其后是 unknown。
  assert.deepEqual(record.returnAttempts.map(item => item.outcome), ['pending', 'unknown'])
  assert.equal(record.returnAttempts.every(item => item.deliveryId === 'return-1'), true)
  assert.equal(record.status, 'in-progress')
  // 异键在任何外部效果之前拒绝：sender 调用计数不变。
  await assert.rejects(submitAdjudication({ ...base, deliveryId: 'other-key', deliver }), (error) => error.code === 'RETURN_DELIVERY_KEY_MISMATCH')
  assert.equal(calls, 1)
  // 同键未知只从既有原生回执路径重入（发送入口可再次被调用）。
  await assert.rejects(submitAdjudication({ ...base, deliveryId: 'return-1', deliver: async () => ({ sessionId: 'session-reviewer', outcome: 'accepted' }) }), (error) => error.code === 'RETURN_NOT_TO_EXECUTOR')
  await assert.rejects(submitAdjudication({ ...base, deliveryId: 'return-1', deliver: async () => { throw new Error('transport reset') } }), (error) => error.code === 'RETURN_DELIVERY_FAILED')
  const concluded = await submitAdjudication({ ...base, deliveryId: 'return-1', deliver })
  assert.equal(calls, 2)
  assert.equal(concluded.record.status, 'returned')
  assert.equal(concluded.record.delivery.sessionId, 'session-executor')
  assert.equal(concluded.record.delivery.outcome, 'accepted')
  assert.deepEqual(concluded.record.returnAttempts.map(item => item.outcome), ['pending', 'unknown', 'pending', 'rejected', 'pending', 'error', 'pending', 'accepted'])
  assert.equal(deliveries.length, 2)
  for (const payload of deliveries) {
    assert.equal(payload.sessionId, 'session-executor')
    assert.match(payload.instruction, /HIVE-ADJUDICATION-RETURN/)
    assert.match(payload.instruction, /不得重置审查轮次/)
  }
  assert.equal(concluded.review.status, 'adjudication-required')
  assert.equal(concluded.review.rounds.length, MAX_REVIEW_ROUNDS)
  assert.equal(concluded.releaseAuthorized, false)
  assert.equal(concluded.mergeAuthorized, false)
})

test('the return instruction names the executor, the confirmed findings and the requirements guard', async (t) => {
  const scene = await makeScene(t)
  await scene.runToAdjudication(scene.reviewId)
  const opened = await scene.startAdjudication()
  const items = [{ round: 2, findingId: 'finding-r2-f1', summary: '漏修确认', basis: '第 2 轮问题在第 4 轮仍未修复。' }]
  const instruction = buildAdjudicationReturn({ adjudication: opened.record, review: scene.reviewRecord(scene.reviewId), items })
  assert.match(instruction, /executor=session-executor/)
  assert.match(instruction, /finding-r2-f1/)
  assert.match(instruction, /漏修确认/)
  assert.match(instruction, /不授予合入权限/)
})

test('an infeasible plan hands off to the repository owner and an ambiguous requirement to the coordinator', async (t) => {
  const scene = await makeScene(t)
  await scene.runToAdjudication(scene.reviewId)
  const ownerCase = await makeScene(t, { number: 37 })
  await ownerCase.runToAdjudication(ownerCase.reviewId)
  ownerCase.space.repo.owner = { ...ownerCase.space.repo.owner, sessionId: 'session-owner' }
  const openedOwner = await ownerCase.startAdjudication()
  const handoffs = []
  const handoffDeliver = async payload => { handoffs.push(payload); return { sessionId: payload.sessionId, outcome: 'accepted' } }
  const infeasible = await submitAdjudication({
    space: ownerCase.space, adjudicationStore: ownerCase.adjudicationStore, reviewStore: ownerCase.reviewStore,
    adjudicationId: openedOwner.record.id, adjudicatorSessionId: ownerCase.adjudicator.sessionId,
    conclusion: 'infeasible',
    items: [{ round: 3, findingId: null, summary: '按现方案无法满足验收项', basis: '三轮实现均依赖仓库未提供的运行时能力；工单正文要求与该能力冲突。' }],
    evidence: '对照工单正文、三轮候选与原生测试输出：方案在现有仓库约束下不可行，需仓库负责人调整方案或需求。',
    handoffDeliver,
  })
  assert.equal(infeasible.record.status, 'escalated')
  assert.deepEqual(infeasible.record.routedTo, { role: 'repo-owner', id: 'owner-1', displayName: 'service 仓库负责人' })
  assert.equal(infeasible.record.handoff.status, 'delivered')
  assert.equal(infeasible.record.handoff.sessionId, 'session-owner')
  assert.equal(infeasible.record.delivery, null)
  assert.equal(infeasible.mergeAuthorized, false)
  assert.equal(handoffs.length, 1)
  assert.match(handoffs[0].instruction, /HIVE-ADJUDICATION-HANDOFF/)
  assert.match(handoffs[0].instruction, /role=repo-owner/)
  assert.match(handoffs[0].instruction, /不放行结果、不授权合入、不修改需求/)

  const openedHere = await scene.startAdjudication()
  const ambiguous = await submitAdjudication({
    space: scene.space, intake: scene.intake, adjudicationStore: scene.adjudicationStore, reviewStore: scene.reviewStore,
    adjudicationId: openedHere.record.id, adjudicatorSessionId: scene.adjudicator.sessionId,
    conclusion: 'ambiguous',
    items: [{ round: 1, findingId: null, summary: '工单正文两种读法互相冲突', basis: '「不得添加需求未要求的上限」与「数量上限为 10」并存，按哪种读法验收都会改变需求。' }],
    evidence: '工单正文内部矛盾，执行者与审查者按不同读法实现与拦截，需用户澄清需求原文。',
    handoffDeliver,
  })
  assert.equal(ambiguous.record.status, 'escalated')
  assert.equal(ambiguous.record.routedTo.role, 'coordinator')
  assert.equal(ambiguous.record.handoff.status, 'delivered')
  assert.equal(ambiguous.record.handoff.sessionId, 'session-main-1')
  assert.match(handoffs[1].instruction, /role=coordinator/)

  // 无法定位目标：保留待交，不虚报已通知，也不调用交接入口。
  const noTarget = await makeScene(t, { number: 38 })
  noTarget.intake.mainSessionId = null
  await noTarget.runToAdjudication(noTarget.reviewId)
  const openedNoTarget = await noTarget.startAdjudication()
  const before = handoffs.length
  const pendingNoTarget = await submitAdjudication({
    space: noTarget.space, intake: noTarget.intake, adjudicationStore: noTarget.adjudicationStore, reviewStore: noTarget.reviewStore,
    adjudicationId: openedNoTarget.record.id, adjudicatorSessionId: noTarget.adjudicator.sessionId,
    conclusion: 'ambiguous', items: [{ round: 1, findingId: null, summary: 's', basis: 'b' }], evidence: 'e',
    handoffDeliver,
  })
  assert.equal(pendingNoTarget.record.handoff.status, 'pending')
  assert.equal(pendingNoTarget.record.handoff.sessionId, null)
  assert.match(pendingNoTarget.record.handoff.reason, /未登记目标会话/)
  assert.equal(handoffs.length, before)

  // 有目标但回执未确认：保留待交并记录原因。
  const noReceipt = await makeScene(t, { number: 39 })
  await noReceipt.runToAdjudication(noReceipt.reviewId)
  noReceipt.space.repo.owner = { ...noReceipt.space.repo.owner, sessionId: 'session-owner' }
  const openedNoReceipt = await noReceipt.startAdjudication()
  const pendingNoReceipt = await submitAdjudication({
    space: noReceipt.space, adjudicationStore: noReceipt.adjudicationStore, reviewStore: noReceipt.reviewStore,
    adjudicationId: openedNoReceipt.record.id, adjudicatorSessionId: noReceipt.adjudicator.sessionId,
    conclusion: 'infeasible', items: [{ round: 1, findingId: null, summary: 's', basis: 'b' }], evidence: 'e',
    handoffDeliver: async () => ({ sessionId: 'session-owner', outcome: 'unknown' }),
  })
  assert.equal(pendingNoReceipt.record.handoff.status, 'pending')
  assert.equal(pendingNoReceipt.record.handoff.sessionId, 'session-owner')
  assert.match(pendingNoReceipt.record.handoff.reason, /回执未确认/)
  await commitFile(noReceipt.worktree, 'feature.js', 'export const value = 99\n', 'chore: move the candidate before handoff')
  await assert.rejects(noReceipt.startReview(), (error) => error.code === 'REVIEW_ADJUDICATION_PENDING')

  await assert.rejects(submitAdjudication({
    space: null, adjudicationStore: ownerCase.adjudicationStore, reviewStore: ownerCase.reviewStore,
    adjudicationId: 'adjudication-nope', adjudicatorSessionId: 'x', conclusion: 'infeasible', items: [], evidence: 'x',
  }), (error) => error.code === 'ADJUDICATION_NOT_FOUND')
  const noOwner = await makeScene(t, { number: 40 })
  noOwner.space.repo.owner = null
  await noOwner.runToAdjudication(noOwner.reviewId)
  const openedNoOwner = await noOwner.startAdjudication()
  await assert.rejects(submitAdjudication({
    space: noOwner.space, adjudicationStore: noOwner.adjudicationStore, reviewStore: noOwner.reviewStore,
    adjudicationId: openedNoOwner.record.id, adjudicatorSessionId: noOwner.adjudicator.sessionId,
    conclusion: 'infeasible', items: [{ round: 1, findingId: null, summary: 's', basis: 'b' }], evidence: 'e',
  }), (error) => error.code === 'OWNER_REQUIRED')
})

test('a stopped review blocks reopening the same scene or bypassing an undecided adjudication', async (t) => {
  const scene = await makeScene(t)
  await scene.runToAdjudication(scene.reviewId)
  const blockedSame = await scene.startReview().then(() => 'accepted').catch(error => error.code)
  assert.equal(blockedSame, 'REVIEW_SCENE_REOPEN_BLOCKED')
  // 换候选但裁定未决（in-progress）同样堵住；既有轮次与失败测试历史保留。
  const opened = await scene.startAdjudication()
  assert.equal(opened.record.status, 'in-progress')
  await commitFile(scene.worktree, 'feature.js', 'export const value = 99\n', 'chore: move the candidate on')
  const blockedPending = await scene.startReview().then(() => 'accepted').catch(error => error.code)
  assert.equal(blockedPending, 'REVIEW_ADJUDICATION_PENDING')
  assert.equal(scene.reviewRecord(scene.reviewId).rounds.length, MAX_REVIEW_ROUNDS)
  // 终局裁定 + 新候选：允许重新开审（新登记、零轮次）；原停止审查的台账不动。
  await submitAdjudication({
    space: scene.space, adjudicationStore: scene.adjudicationStore, reviewStore: scene.reviewStore,
    adjudicationId: opened.record.id, adjudicatorSessionId: scene.adjudicator.sessionId,
    conclusion: 'misjudged', items: misjudgedItems(), evidence: '对照工单正文与四轮审查台账，拦截项均不成立。',
  })
  const fresh = await scene.startReview()
  assert.equal(fresh.record.rounds.length, 0)
  assert.equal(fresh.record.currentCandidate.commit, await scene.head())
  assert.notEqual(fresh.record.id, scene.reviewId)
  assert.equal(scene.reviewRecord(scene.reviewId).status, 'adjudication-required')
  assert.equal(scene.reviewRecord(scene.reviewId).rounds.length, MAX_REVIEW_ROUNDS)

  // 终局裁定后回到同一候选重开：仍以同一现场拒绝。
  const second = await makeScene(t, { number: 41 })
  await second.runToAdjudication(second.reviewId)
  const opened2 = await second.startAdjudication()
  await submitAdjudication({
    space: second.space, adjudicationStore: second.adjudicationStore, reviewStore: second.reviewStore,
    adjudicationId: opened2.record.id, adjudicatorSessionId: second.adjudicator.sessionId,
    conclusion: 'misjudged', items: misjudgedItems(), evidence: '拦截项均不成立，只记录纠正依据。',
  })
  const blockedAgain = await second.startReview().then(() => 'accepted').catch(error => error.code)
  assert.equal(blockedAgain, 'REVIEW_SCENE_REOPEN_BLOCKED')
})

test('an undecidable adjudication hands the stopped review to the user and can be retried once', async (t) => {
  const scene = await makeScene(t)
  await scene.runToAdjudication(scene.reviewId)
  const opened = await scene.startAdjudication()
  const undecidable = await submitAdjudication({
    space: scene.space, adjudicationStore: scene.adjudicationStore, reviewStore: scene.reviewStore,
    adjudicationId: opened.record.id, adjudicatorSessionId: scene.adjudicator.sessionId,
    conclusion: 'undecidable',
    items: [{ round: 3, findingId: null, summary: '证据不足以在各类结论间取舍', basis: '原生测试输出与工单正文均无法判定是漏修还是需求歧义；两边证据冲突且不可核实。' }],
    evidence: '已核对四轮台账与全部原生测试事件；证据不足以裁定，交用户决定，审查保持停止。',
  })
  assert.equal(undecidable.record.status, 'undecidable')
  assert.equal(undecidable.record.conclusion, 'undecidable')
  assert.equal(undecidable.review.status, 'adjudication-required')
  assert.equal(undecidable.review.rounds.length, MAX_REVIEW_ROUNDS)
  // Undecidable is the only conclusion that may be adjudicated again.
  const retry = await scene.startAdjudication()
  assert.equal(retry.record.status, 'in-progress')
  const second = await submitAdjudication({
    space: scene.space, adjudicationStore: scene.adjudicationStore, reviewStore: scene.reviewStore,
    adjudicationId: retry.record.id, adjudicatorSessionId: scene.adjudicator.sessionId,
    conclusion: 'misjudged', items: misjudgedItems(), evidence: '用户澄清后确认拦截项均不成立，属误审，只记录纠正依据。',
  })
  assert.equal(second.record.status, 'concluded')
  assert.equal(scene.adjudicationStore.list().length, 2)
})

test('adjudication records persist and fail closed on tampering', async (t) => {
  const scene = await makeScene(t)
  await scene.runToAdjudication(scene.reviewId)
  const opened = await scene.startAdjudication()
  await submitAdjudication({
    space: scene.space, adjudicationStore: scene.adjudicationStore, reviewStore: scene.reviewStore,
    adjudicationId: opened.record.id, adjudicatorSessionId: scene.adjudicator.sessionId,
    conclusion: 'misjudged', items: misjudgedItems(), evidence: '对照工单正文与四轮审查台账，拦截项均不成立。',
  })
  const file = path.join(scene.root, 'state', 'adjudications.json')
  const original = fs.readFileSync(file, 'utf8')
  const reloaded = openAdjudicationStore(file).list()
  assert.equal(reloaded.length, 1)
  assert.equal(reloaded[0].status, 'concluded')
  assert.equal(reloaded[0].mergeAuthorized, false)
  assert.equal(reloaded[0].releaseAuthorized, false)
  const tampered = JSON.parse(original)
  tampered.adjudications.push(structuredClone(tampered.adjudications[0]))
  fs.writeFileSync(file, JSON.stringify(tampered))
  assert.throws(() => openAdjudicationStore(file), /invalid adjudication store/)
  const merged = JSON.parse(original)
  merged.adjudications[0].mergeAuthorized = true
  fs.writeFileSync(file, JSON.stringify(merged))
  assert.throws(() => openAdjudicationStore(file), /invalid adjudication store/)
  const released = JSON.parse(original)
  released.adjudications[0].releaseAuthorized = true
  fs.writeFileSync(file, JSON.stringify(released))
  assert.throws(() => openAdjudicationStore(file), /invalid adjudication store/)
  const emptyItems = JSON.parse(original)
  emptyItems.adjudications[0].items = []
  fs.writeFileSync(file, JSON.stringify(emptyItems))
  assert.throws(() => openAdjudicationStore(file), /invalid adjudication store/)
  assert.ok(ADJUDICATION_CONCLUSIONS.includes('misjudged') && ADJUDICATION_CONCLUSIONS.includes('undecidable'))
})

test('per-item rulings record established/requiredInIssue/blocking and reject contradictory non-established blocking', async (t) => {
  const scene = await makeScene(t)
  await scene.runToAdjudication(scene.reviewId)
  const lastRound = scene.reviewRecord(scene.reviewId).rounds.at(-1)
  const opened = await scene.startAdjudication()
  await assert.rejects(
    submitAdjudication({
      space: scene.space, adjudicationStore: scene.adjudicationStore, reviewStore: scene.reviewStore,
      adjudicationId: opened.record.id, adjudicatorSessionId: scene.adjudicator.sessionId,
      conclusion: 'misjudged',
      items: [{ round: lastRound.round, findingId: lastRound.findings[0].id, summary: '矛盾裁定', basis: '不成立但仍标阻塞', established: false, requiredInIssue: false, blocking: true }],
      evidence: '不应接受自相矛盾的裁定项。',
    }),
    error => error.code === 'INVALID_ITEM',
  )
  const concluded = await submitAdjudication({
    space: scene.space, adjudicationStore: scene.adjudicationStore, reviewStore: scene.reviewStore,
    adjudicationId: opened.record.id, adjudicatorSessionId: scene.adjudicator.sessionId,
    conclusion: 'misjudged',
    items: [
      { round: 1, findingId: 'finding-r1-f1', summary: '第 1 轮误判', basis: '工单未要求', established: false, requiredInIssue: false, blocking: false },
      { round: lastRound.round, findingId: lastRound.findings[0].id, summary: '真实但非本单必修', basis: '属后续工单范围', established: true, requiredInIssue: false, blocking: false },
    ],
    evidence: '逐项裁定完成，均不阻塞本单。',
  })
  assert.equal(concluded.record.items[0].established, false)
  assert.equal(concluded.record.items[0].requiredInIssue, false)
  assert.equal(concluded.record.items[0].blocking, false)
  assert.equal(concluded.record.items[1].established, true)
  assert.equal(concluded.record.items[1].requiredInIssue, false)
  assert.equal(concluded.record.items[1].blocking, false)
  const reloaded = openAdjudicationStore(path.join(scene.root, 'state', 'adjudications.json')).getById(opened.record.id)
  assert.equal(reloaded.items[0].established, false)
  assert.equal(reloaded.items[1].requiredInIssue, false)
})

test('resource-wait conclusion enters waiting status without handoff, delivery, release or merge', async (t) => {
  const scene = await makeScene(t)
  await scene.runToAdjudication(scene.reviewId)
  const lastRound = scene.reviewRecord(scene.reviewId).rounds.at(-1)
  const opened = await scene.startAdjudication()
  assert.ok(ADJUDICATION_CONCLUSIONS.includes('resource-wait'))
  const waited = await submitAdjudication({
    space: scene.space, adjudicationStore: scene.adjudicationStore, reviewStore: scene.reviewStore,
    adjudicationId: opened.record.id, adjudicatorSessionId: scene.adjudicator.sessionId,
    conclusion: 'resource-wait',
    items: [{ round: lastRound.round, findingId: lastRound.findings[0].id, summary: '真机资源不足需等待', basis: '测试设备正被其他工单独占', established: true, requiredInIssue: true, blocking: false }],
    evidence: '外部资源暂不可用，等待资源就绪后再恢复核对。',
  })
  assert.equal(waited.record.status, 'waiting')
  assert.equal(waited.record.conclusion, 'resource-wait')
  assert.equal(waited.record.delivery, null)
  assert.equal(waited.record.handoff, null)
  assert.equal(waited.record.routedTo, null)
  assert.equal(waited.releaseAuthorized, false)
  assert.equal(waited.mergeAuthorized, false)
  assert.equal(waited.review.status, 'adjudication-required')
})

test('withdrawn or misjudged opinions cannot re-block a reopened review without genuinely new evidence', async (t) => {
  const scene = await makeScene(t)
  await scene.runToAdjudication(scene.reviewId)
  const r1Finding = scene.reviewRecord(scene.reviewId).rounds[0].findings[0]
  const opened = await scene.startAdjudication()
  await submitAdjudication({
    space: scene.space, adjudicationStore: scene.adjudicationStore, reviewStore: scene.reviewStore,
    adjudicationId: opened.record.id, adjudicatorSessionId: scene.adjudicator.sessionId,
    conclusion: 'misjudged',
    items: [{ round: 1, findingId: r1Finding.id, summary: '第 1 轮「需求遗漏」不成立', basis: '工单正文未要求该验收项', established: false, requiredInIssue: false, blocking: false }],
    evidence: '原意见不成立，撤销阻塞。',
  })
  await commitFile(scene.worktree, 'feature.js', 'export const value = 999\n', 'feat: new candidate after adjudication')
  const fresh = await scene.startReview()
  const run = await scene.nativeRun({ exitCode: 1 })
  // Re-blocking with the exact same withdrawn opinion and NO newEvidence must be refused without consuming a round.
  await assert.rejects(
    submitReviewRound({
      reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore,
      reviewId: fresh.record.id, reviewerSessionId: scene.reviewer.sessionId,
      axes: completedAxes(),
      findings: [{ category: r1Finding.category, summary: r1Finding.summary, evidence: r1Finding.evidence, location: r1Finding.location }],
      tests: [{ command: 'node --test' }], nativeTestRuns: [run],
    }),
    error => error.code === 'WITHDRAWN_FINDING_REBLOCK_DENIED',
  )
  assert.equal(scene.reviewRecord(fresh.record.id).rounds.length, 0)
  // Repeating the old evidence string inside newEvidence must still be refused.
  await assert.rejects(
    submitReviewRound({
      reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore,
      reviewId: fresh.record.id, reviewerSessionId: scene.reviewer.sessionId,
      axes: completedAxes(),
      findings: [{ category: r1Finding.category, summary: r1Finding.summary, evidence: r1Finding.evidence, location: r1Finding.location, newEvidence: r1Finding.evidence }],
      tests: [{ command: 'node --test' }], nativeTestRuns: [run],
    }),
    error => error.code === 'WITHDRAWN_FINDING_REBLOCK_DENIED',
  )
  assert.equal(scene.reviewRecord(fresh.record.id).rounds.length, 0)
  // Providing genuinely new evidence allows submitting the round.
  const allowed = await submitReviewRound({
    reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore,
    reviewId: fresh.record.id, reviewerSessionId: scene.reviewer.sessionId,
    axes: completedAxes(),
    findings: [{ category: r1Finding.category, summary: r1Finding.summary, evidence: r1Finding.evidence, location: r1Finding.location, newEvidence: '用户补充了新的验收评论 #issuecomment-901 明确要求该校验' }],
    tests: [{ command: 'node --test' }], nativeTestRuns: [run],
  })
  assert.equal(allowed.round.round, 1)
  assert.match(allowed.round.findings[0].newEvidence, /issuecomment-901/)
})

/** Isolated native-session stand-in for automatic adjudication: creation is recorded, never touches a real Host. */
function installAutomaticAdjudicatorHost(scene, { parentSessionId = undefined, selection = { provider: 'mock', model: 'mock-sol' } } = {}) {
  let serial = 0
  const created = []
  const renames = []
  const permissions = []
  const modelCalls = []
  const modelSelections = []
  const seenRepos = []
  const liveSessions = new Map()
  const agents = new Map()
  const controller = scene.sessionController
  controller.create = async ({ workspaceId }) => {
    serial += 1
    const sessionId = `session-adjudicator-auto-${serial}`
    controller.rows.push({ sessionId, parentSessionId })
    liveSessions.set(sessionId, { sessionId })
    agents.set(sessionId, { sessionId, agent: { model: { select: value => modelSelections.push({ sessionId, value }) } } })
    created.push({ sessionId, workspaceId })
    return { sessionId }
  }
  controller.rename = async args => { renames.push(args) }
  controller.resolveAgent = async sessionId => agents.get(sessionId) ?? null
  const modelForRole = async args => {
    modelCalls.push(args)
    return { role: args.role, source: 'role-default', selection }
  }
  const createAdjudicator = async ({ space, review, repo }) => {
    seenRepos.push({ reviewId: review.id, repo })
    return createReadOnlyAdjudicatorSession({
      space, review, repo, modelForRole, sessionController: controller,
      liveSessions: { get: id => liveSessions.get(id) }, setPermission: (live, preset) => permissions.push({ sessionId: live.sessionId, preset }),
    })
  }
  const arrange = ({ deliver, confirmUnknown = null, canSchedule = null } = {}) => arrangeIndependentAdjudication({
    space: scene.space, reviewStore: scene.reviewStore, executionStore: scene.executionStore,
    adjudicationStore: scene.adjudicationStore, sessionController: controller, reviewId: scene.reviewId,
    createAdjudicator, deliver, confirmUnknown, canSchedule,
  })
  return { arrange, created, renames, permissions, modelCalls, modelSelections, seenRepos }
}

test('automatic adjudication follows the third failed round: one read-only independent adjudicator receives pinned evidence and only it may conclude', async (t) => {
  const scene = await makeScene(t)
  const host = installAutomaticAdjudicatorHost(scene)
  let deliverCount = 0
  const deliveries = []
  const deliver = async args => {
    deliverCount += 1
    deliveries.push(args)
    return { sessionId: args.sessionId, outcome: 'accepted', detail: null }
  }
  const invokedRounds = []
  const stopped = await scene.runToAdjudication(scene.reviewId, {
    onLoopStopped: async judged => {
      invokedRounds.push(judged.round.round)
      return host.arrange({ deliver })
    },
  })
  assert.deepEqual(invokedRounds, [3])
  assert.equal(host.created.length, 1)
  const autoSessionId = host.created[0].sessionId
  assert.equal(host.created[0].workspaceId, 'ws-1')
  assert.equal(host.permissions[0].sessionId, autoSessionId)
  assert.equal(host.permissions[0].preset, 'read-only')
  assert.match(host.renames[0].title, /独立仲裁.*github\.com\/acme-org\/service#36/)
  assert.deepEqual(host.modelCalls, [{ role: 'arbitration', spaceId: 'space-1', repoKey: 'github.com/acme-org/service' }])
  assert.deepEqual(host.modelSelections, [{ sessionId: autoSessionId, value: { provider: 'mock', model: 'mock-sol' } }])
  assert.equal(deliverCount, 1)
  assert.equal(deliveries[0].sessionId, autoSessionId)
  assert.equal(deliveries[0].previousOutcome, null)
  assert.match(deliveries[0].instruction, /\[HIVE-ADJUDICATION\]/)
  assert.ok(deliveries[0].instruction.includes('HIVE-RESULT {"tool":"hive_submit_adjudication","args":'))
  assert.match(deliveries[0].instruction, /adjudicationId.*conclusion.*items.*findingId.*basis.*evidence/)
  assert.match(deliveries[0].instruction, new RegExp(`只依据受验版本与三轮审查台账：最后一轮候选 ${stopped.record.currentCandidate.commit}`))
  assert.match(deliveries[0].instruction, new RegExp(`git show <候选提交>:<路径>`))
  for (const round of [1, 2, 3]) assert.ok(deliveries[0].instruction.includes(`[finding-r${round}-f1]`))
  assert.ok(deliveries[0].instruction.includes(scene.requirements.body))
  assert.match(deliveries[0].instruction, /不放行结果、不授权合入、不重置轮次、不改需求/)
  assert.equal(stopped.record.status, 'adjudication-required')
  assert.equal(stopped.record.rounds.length, 3)
  assert.equal(stopped.record.mergeAuthorized, false)
  assert.equal(stopped.adjudication.required, true)
  assert.equal(stopped.adjudication.status, 'handled')
  assert.equal(stopped.adjudication.createdSession, true)
  assert.equal(stopped.adjudication.record.adjudicator.sessionId, autoSessionId)
  const record = scene.adjudicationStore.getByReview(scene.reviewId)
  assert.equal(record.status, 'in-progress')
  assert.equal(record.trigger.kind, 'review-rounds-exhausted')
  assert.equal(record.trigger.failedRounds, 3)
  assert.equal(record.trigger.candidateCommit, stopped.record.currentCandidate.commit)
  assert.deepEqual(record.briefings.map(item => [item.deliveryId, item.sessionId, item.outcome]), [[`hive-adjudication-${record.id}`, autoSessionId, 'unknown'], [`hive-adjudication-${record.id}`, autoSessionId, 'accepted']])
  assert.equal(record.releaseAuthorized, false)
  assert.equal(record.mergeAuthorized, false)
  const reloaded = openAdjudicationStore(path.join(scene.root, 'state', 'adjudications.json')).getById(record.id)
  assert.equal(reloaded.trigger.failedRounds, 3)
  assert.equal(reloaded.adjudicator.sessionId, autoSessionId)
  const again = await host.arrange({ deliver })
  assert.equal(again.status, 'handled')
  assert.equal(again.reused, true)
  assert.equal(again.createdSession, false)
  assert.equal(again.record.id, record.id)
  assert.equal(again.independence.lineageCheckedFromHost, true)
  assert.equal(host.created.length, 1)
  assert.equal(deliverCount, 1)
  await assert.rejects(submitAdjudication({
    space: scene.space, adjudicationStore: scene.adjudicationStore, reviewStore: scene.reviewStore,
    adjudicationId: record.id, adjudicatorSessionId: scene.reviewer.sessionId,
    conclusion: 'misjudged', items: misjudgedItems(), evidence: '试图由原审查者认领仲裁结论。',
  }), error => error.code === 'ADJUDICATOR_MISMATCH')
  const concluded = await submitAdjudication({
    space: scene.space, adjudicationStore: scene.adjudicationStore, reviewStore: scene.reviewStore,
    adjudicationId: record.id, adjudicatorSessionId: autoSessionId,
    conclusion: 'misjudged', items: misjudgedItems(), evidence: '对照工单正文与四轮审查台账，拦截项不成立，只记录纠正依据。',
  })
  assert.equal(concluded.record.status, 'concluded')
  assert.equal(concluded.record.conclusion, 'misjudged')
  assert.equal(concluded.record.adjudicator.sessionId, autoSessionId)
  assert.equal(concluded.releaseAuthorized, false)
  assert.equal(concluded.mergeAuthorized, false)
  assert.equal(concluded.review.status, 'adjudication-required')
  assert.equal(concluded.review.rounds.length, 3)
  const afterConclusion = await host.arrange({ deliver })
  assert.equal(afterConclusion.status, 'already-concluded')
  assert.equal(afterConclusion.createdSession, false)
  assert.equal(host.created.length, 1)
  assert.equal(deliverCount, 1)
})

test('automatic handoff never resends an unknown briefing: only a read-only native probe can confirm it, keeping the same adjudicator and stable key', async (t) => {
  const scene = await makeScene(t)
  const host = installAutomaticAdjudicatorHost(scene)
  await scene.runToAdjudication(scene.reviewId)
  const calls = []
  const deliver = async args => {
    calls.push(args)
    return { sessionId: args.sessionId, outcome: 'unknown', detail: '宿主回执尚未确认。' }
  }
  const pending = await host.arrange({ deliver })
  assert.equal(pending.status, 'pending')
  assert.match(pending.reason, /保持待处理/)
  assert.equal(pending.record.status, 'in-progress')
  assert.equal(pending.record.adjudicator.sessionId, host.created[0].sessionId)
  assert.ok(pending.record.briefings.length >= 1 && pending.record.briefings.every(item => item.outcome === 'unknown'))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].previousOutcome, null)
  const probes = []
  const stillUnknown = await host.arrange({
    deliver: async () => { throw new Error('must not resend an unknown delivery') },
    confirmUnknown: async args => { probes.push(args); return { sessionId: args.sessionId, outcome: 'unknown', detail: '只读核对仍无回执。' } },
  })
  assert.equal(stillUnknown.status, 'pending')
  assert.equal(calls.length, 1)
  assert.equal(probes.length, 1)
  assert.equal(probes[0].deliveryId, calls[0].deliveryId)
  assert.equal(probes[0].sessionId, host.created[0].sessionId)
  const handled = await host.arrange({
    deliver: async () => { throw new Error('must not resend an unknown delivery') },
    confirmUnknown: async args => { probes.push(args); return { sessionId: args.sessionId, outcome: 'observed', detail: '原生事件中已看到该稳定投递键。' } },
  })
  assert.equal(handled.status, 'handled')
  assert.equal(handled.reused, true)
  assert.equal(handled.record.id, pending.record.id)
  assert.equal(handled.record.adjudicator.sessionId, host.created[0].sessionId)
  assert.equal(calls.length, 1)
  assert.equal(probes.length, 2)
  assert.equal(probes[1].deliveryId, calls[0].deliveryId)
  assert.equal(probes[1].sessionId, host.created[0].sessionId)
  assert.equal(handled.record.briefings.at(-1).outcome, 'observed')
  assert.ok(handled.record.briefings.every(item => item.deliveryId === calls[0].deliveryId && item.sessionId === calls[0].sessionId))
  assert.equal(host.created.length, 1)
  assert.equal((await host.arrange({ deliver })).status, 'handled')
  assert.equal(calls.length, 1)
})

test('automatic and manual adjudication both refuse a forged trigger that is not three formal failed rounds', async (t) => {
  const scene = await makeScene(t)
  await scene.runToAdjudication(scene.reviewId)
  const base = scene.reviewStore.getById(scene.reviewId)
  const forgedPass = { getById: () => ({ ...base, rounds: base.rounds.map((round, index) => index === 1 ? { ...round, verdict: 'pass' } : round) }) }
  const forgedReviewer = { getById: () => ({ ...base, rounds: base.rounds.map((round, index) => index === 2 ? { ...round, reviewerSessionId: 'other-reviewer' } : round) }) }
  const forgedShort = { getById: () => ({ ...base, rounds: base.rounds.slice(0, 2) }) }
  const host = installAutomaticAdjudicatorHost(scene)
  let created = 0
  const createAdjudicator = async () => { created += 1; throw new Error('must not create an adjudicator for an invalid trigger') }
  const attempt = reviewStore => arrangeIndependentAdjudication({
    space: scene.space, reviewStore, executionStore: scene.executionStore, adjudicationStore: scene.adjudicationStore,
    sessionController: scene.sessionController, reviewId: scene.reviewId, createAdjudicator, deliver: async () => ({ outcome: 'accepted' }),
  })
  await assert.rejects(attempt(forgedPass), error => error.code === 'REVIEW_TRIGGER_INVALID')
  await assert.rejects(attempt(forgedReviewer), error => error.code === 'REVIEW_TRIGGER_INVALID')
  await assert.rejects(attempt(forgedShort), error => error.code === 'ADJUDICATION_NOT_REQUIRED')
  await assert.rejects(scene.startAdjudication({ reviewStore: forgedPass }), error => error.code === 'REVIEW_TRIGGER_INVALID')
  assert.equal(created, 0)
  assert.equal(scene.adjudicationStore.list().length, 0)
  assert.equal(host.created.length, 0)
})

test('automatic handoff refuses a new adjudicator inside the executor lineage and leaves no adjudication registered', async (t) => {
  const scene = await makeScene(t)
  await scene.runToAdjudication(scene.reviewId)
  const host = installAutomaticAdjudicatorHost(scene, { parentSessionId: 'session-executor' })
  await assert.rejects(host.arrange({ deliver: async args => ({ sessionId: args.sessionId, outcome: 'accepted' }) }), error => error.code === 'ADJUDICATOR_NOT_INDEPENDENT')
  assert.equal(scene.adjudicationStore.list().length, 0)
  assert.equal(scene.reviewStore.getById(scene.reviewId).status, 'adjudication-required')
})

test('automatic handoff creates no adjudicator while Hive or its space is paused', async (t) => {
  const scene = await makeScene(t)
  await scene.runToAdjudication(scene.reviewId)
  const host = installAutomaticAdjudicatorHost(scene)
  let delivered = 0
  const result = await host.arrange({ canSchedule: async () => false, deliver: async args => { delivered += 1; return { sessionId: args.sessionId, outcome: 'accepted' } } })
  assert.equal(result.status, 'pending')
  assert.match(result.reason, /暂停或停用/)
  assert.equal(result.record, null)
  assert.equal(host.created.length, 0)
  assert.equal(delivered, 0)
})

test('automatic adjudication locates the reviewed issue repository for a single-repo independent issue, a multi-repo business issue and an iteration child without creating a main issue', async (t) => {
  const repoKey = 'github.com/acme-org/service'
  for (const topology of ['single-repo-independent', 'multi-repo-business-independent', 'iteration-child']) {
    await t.test(topology, async (sub) => {
      const scene = await makeScene(sub)
      await scene.runToAdjudication(scene.reviewId)
      const target = scene.space.repo
      let iterationStore = null
      let planBefore = null
      if (topology === 'multi-repo-business-independent') {
        scene.space.multiRepoMode = true
        scene.space.coordinationRepo = { ...target, workspaceId: 'ws-home', displayName: 'coordination', remote: { ...target.remote, repo: 'coordination' } }
        scene.space.businessRepos = [target, { ...target, workspaceId: 'ws-other', displayName: 'sibling', remote: { ...target.remote, repo: 'sibling' } }]
      } else if (topology === 'iteration-child') {
        scene.space.multiRepoMode = true
        scene.space.coordinationRepo = { ...target, workspaceId: 'ws-home', displayName: 'coordination', remote: { ...target.remote, repo: 'coordination' } }
        scene.space.businessRepos = [target]
        iterationStore = openIterationStore(path.join(scene.root, 'state', 'iterations.json'))
        const identity = fs.realpathSync(scene.repo)
        iterationStore.register({
          spaceId: scene.space.id, mainKey: `${repoKey}#7`, mainNumber: 7, repoKey,
          repoIdentity: identity, path: identity, branch: 'iteration/7', baseRef: 'refs/heads/dev',
          baseCommit: scene.base, integrationCommit: scene.base,
        })
        planBefore = JSON.stringify(iterationStore.list())
      }
      const spaceBefore = JSON.stringify(scene.space)
      const host = installAutomaticAdjudicatorHost(scene)
      const deliveries = []
      const result = await host.arrange({ deliver: async args => { deliveries.push(args); return { sessionId: args.sessionId, outcome: 'accepted' } } })
      assert.equal(result.status, 'handled')
      assert.equal(result.repository.workspaceId, target.workspaceId)
      assert.equal(result.repository.repoKey, repoKey)
      assert.deepEqual(host.created.map(item => item.workspaceId), [target.workspaceId])
      assert.equal(host.seenRepos.length, 1)
      assert.equal(host.seenRepos[0].repo.workspaceId, target.workspaceId)
      assert.equal(host.seenRepos[0].repo.remote.repo, 'service')
      assert.equal(deliveries.length, 1)
      assert.equal(deliveries[0].sessionId, host.created[0].sessionId)
      assert.equal(result.record.issueKey, `${repoKey}#36`)
      assert.equal(result.record.status, 'in-progress')
      assert.equal(result.record.mergeAuthorized, false)
      assert.equal(scene.reviewStore.getById(scene.reviewId).status, 'adjudication-required')
      assert.equal(scene.reviewStore.getById(scene.reviewId).rounds.length, 3)
      assert.equal(scene.reviewStore.list().length, 1)
      assert.equal(scene.adjudicationStore.list().length, 1)
      assert.equal(JSON.stringify(scene.space), spaceBefore)
      if (iterationStore) assert.equal(JSON.stringify(iterationStore.list()), planBefore)
      const persisted = openAdjudicationStore(path.join(scene.root, 'state', 'adjudications.json')).getByReview(scene.reviewId)
      assert.equal(persisted.adjudicator.sessionId, host.created[0].sessionId)
      assert.equal(persisted.trigger.failedRounds, 3)
      assert.equal(persisted.briefings.at(-1).outcome, 'accepted')
    })
  }
})
/** Isolated fixture coordinator with the same production binding, native registry stand-in only. */
function lifecycleCoordinator(scene, { canActInSpace, deliver, confirmUnknown = null, failFirst = false }) {
  const live = new Map()
  const permissions = []
  let serial = 0
  let fail = failFirst
  const controller = scene.sessionController
  controller.rename = async () => {}
  controller.resolveAgent = async sessionId => ({ sessionId, agent: { model: { select() {}, }, }, })
  controller.create = async () => {
    if (fail) { fail = false; throw new Error('native session create temporarily unavailable') }
    serial += 1
    const sessionId = `session-lifecycle-adjudicator-${serial}`
    controller.rows.push({ sessionId, parentSessionId: undefined })
    live.set(sessionId, { sessionId })
    return { sessionId }
  }
  const coordinator = createAdjudicationCoordinator({
    store: { getSpace: id => id === scene.space.id ? scene.space : null },
    reviewStore: scene.reviewStore, executionStore: scene.executionStore, adjudicationStore: scene.adjudicationStore,
    sessionController: controller, liveSessions: { get: id => live.get(id) },
    workspaceRegistry: { list: () => [{ id: 'ws-1', path: scene.worktree }] },
    setPermission: (session, preset) => permissions.push({ sessionId: session.sessionId, preset }),
    modelForRole: null, canActInSpace, deliver, confirmUnknown,
  })
  return { coordinator, permissions, createdCount: () => serial }
}

test('lifecycle reconciliation defers paused spaces, schedules once on resume/restart, and never replaces an existing adjudicator', async (t) => {
  const scene = await makeScene(t)
  await scene.runToAdjudication(scene.reviewId)
  let open = false
  const deliveries = []
  const wiring = lifecycleCoordinator(scene, {
    canActInSpace: () => open,
    deliver: async args => { deliveries.push(args); return { sessionId: args.sessionId, outcome: 'accepted' } },
  })
  const paused = await wiring.coordinator.resumePending()
  assert.equal(paused.checked, 1)
  assert.equal(paused.items[0].status, 'deferred')
  assert.equal(wiring.createdCount(), 0)
  assert.equal(deliveries.length, 0)
  assert.equal(scene.adjudicationStore.list().length, 0)
  open = true
  const resumed = await wiring.coordinator.resumePending(scene.space.id)
  assert.equal(resumed.items[0].status, 'handled')
  assert.equal(resumed.items[0].createdSession, true)
  assert.equal(wiring.createdCount(), 1)
  assert.equal(deliveries.length, 1)
  const first = scene.adjudicationStore.list()[0]
  assert.equal(first.status, 'in-progress')
  assert.equal(first.adjudicator.sessionId, 'session-lifecycle-adjudicator-1')
  assert.equal(first.briefings.at(-1).outcome, 'accepted')
  assert.deepEqual(wiring.permissions, [{ sessionId: 'session-lifecycle-adjudicator-1', preset: 'read-only' }])
  assert.equal(scene.reviewStore.getById(scene.reviewId).rounds.length, 3)
  assert.equal(scene.reviewStore.getById(scene.reviewId).mergeAuthorized, false)
  const restarted = await wiring.coordinator.resumePending()
  assert.equal(restarted.items[0].status, 'handled')
  assert.equal(restarted.items[0].reused, true)
  assert.equal(wiring.createdCount(), 1)
  assert.equal(deliveries.length, 1)
  assert.equal(scene.adjudicationStore.list().length, 1)
})

test('lifecycle reconciliation retries failed native creation on the next cycle and keeps an unknown delivery pending without resending it', async (t) => {
  const scene = await makeScene(t)
  await scene.runToAdjudication(scene.reviewId)
  const deliveries = []
  const probes = []
  const wiring = lifecycleCoordinator(scene, {
    canActInSpace: () => true, failFirst: true,
    deliver: async args => { deliveries.push(args); return { sessionId: args.sessionId, outcome: 'unknown', detail: '尚未确认' } },
    confirmUnknown: async args => { probes.push(args); return { sessionId: args.sessionId, outcome: 'unknown' } },
  })
  const failed = await wiring.coordinator.resumePending()
  assert.equal(failed.items[0].status, 'pending')
  assert.match(failed.items[0].reason, /temporarily unavailable/)
  assert.equal(scene.adjudicationStore.list().length, 0)
  assert.equal(deliveries.length, 0)
  assert.equal(scene.reviewStore.getById(scene.reviewId).status, 'adjudication-required')
  assert.equal(scene.reviewStore.getById(scene.reviewId).rounds.length, 3)
  const recovered = await wiring.coordinator.resumePending()
  assert.equal(recovered.items[0].status, 'pending')
  assert.equal(recovered.items[0].createdSession, true)
  assert.equal(scene.adjudicationStore.list().length, 1)
  assert.equal(deliveries.length, 1)
  const stillPending = await wiring.coordinator.resumePending()
  assert.equal(stillPending.items[0].status, 'pending')
  assert.equal(stillPending.items[0].reused, true)
  assert.equal(deliveries.length, 1, 'unknown delivery must not be sent again')
  assert.equal(probes.length, 1)
  assert.equal(wiring.createdCount(), 1)
  assert.equal(scene.adjudicationStore.list()[0].briefings.at(-1).outcome, 'unknown')
})
