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
import { startIndependentReview, submitReviewRound, requestExecutorFix, resubmitForReview } from '../plugin/dsh-ghost-hive/lib/review.js'
import { startAdjudication, submitAdjudication, buildAdjudicationReturn } from '../plugin/dsh-ghost-hive/lib/adjudicate.js'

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
    homeRepoMode: false,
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
    async runToAdjudication(reviewId) {
      let result = null
      for (let round = 1; round <= MAX_REVIEW_ROUNDS; round += 1) {
        result = await submitReviewRound({
          reviewStore, reviewId, reviewerSessionId: reviewer.sessionId, axes: completedAxes(),
          findings: [{ id: `finding-r${round}-f1`, category: 'requirement-omission', summary: `第 ${round} 轮仍有需求遗漏`, evidence: '对照工单验收项，候选未覆盖。', location: 'feature.js:1' }],
          tests: [{ command: 'node --test' }],
          nativeTestRuns: [await this.nativeRun()],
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

test('adjudication opens only after the third failed repair re-review stops the loop', async (t) => {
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

function misjudgedItems() {
  return [
    { round: 1, findingId: 'finding-r1-f1', summary: '第 1 轮「需求遗漏」不成立', basis: '工单正文未要求该验收项；审查者把非需求内容当成遗漏（对照 requirements.body 原文）。' },
    { round: 4, findingId: 'finding-r4-f1', summary: '第 4 轮「需求遗漏」同样不成立', basis: '四轮问题描述相同，均与工单正文矛盾；原生测试退出码非 0 是候选本身未实现，不构成本项裁定依据。' },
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
    { round: 4, findingId: 'finding-r4-f1', summary: '需求遗漏属实且仍未修复', basis: '对照工单正文验收项与候选提交，四轮均未覆盖；原生测试退出码非 0 与此一致。' },
  ]
  const base = {
    space: scene.space, adjudicationStore: scene.adjudicationStore, reviewStore: scene.reviewStore,
    adjudicationId: opened.record.id, adjudicatorSessionId: scene.adjudicator.sessionId,
    conclusion: 'missed-fix', items, evidence: '四轮台账与原生测试证据一致，属漏修。',
  }
  const deliveries = []
  let calls = 0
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
    items: [{ round: 4, findingId: null, summary: '按现方案无法满足验收项', basis: '四轮实现均依赖仓库未提供的运行时能力；工单正文要求与该能力冲突。' }],
    evidence: '对照工单正文、四轮候选与原生测试输出：方案在现有仓库约束下不可行，需仓库负责人调整方案或需求。',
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
    items: [{ round: 4, findingId: null, summary: '证据不足以在四类结论间取舍', basis: '原生测试输出与工单正文均无法判定是漏修还是需求歧义；两边证据冲突且不可核实。' }],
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
