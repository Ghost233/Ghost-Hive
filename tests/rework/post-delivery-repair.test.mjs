import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openMainSettleStore } from '../../plugin/dsh-ghost-hive/lib/main-settle-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore, REVIEW_AXES } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import { openJointSource } from '../../plugin/dsh-ghost-hive/lib/joint-source.js'
import { openPostDeliveryRepairStore } from '../../plugin/dsh-ghost-hive/lib/integration/post-delivery-repair-store.js'
import {
  openPostDeliveryRepair, scheduleRepairContinuation, reorderReleasedCapacity,
  transferPostDeliveryRepair, bindRepairReview, assessPostDeliveryRepair,
  verifyPostDeliveryRepair, listPendingPostDeliveryRepairs, snapshotUnaffectedDeliveries,
} from '../../plugin/dsh-ghost-hive/lib/integration/post-delivery-repair.js'

const SPACE = { id: 'space-1', name: '合成空间' }
const MAIN = { spaceId: 'space-1', mainKey: 'github.com/acme/service', mainNumber: 60 }
const ALPHA = 'github.com/acme/alpha'
const BETA = 'github.com/acme/beta'
const MANAGER = 'manager-session-1'
const OLD_EXEC = 'session-alpha-old'
const NEW_EXEC = 'session-alpha-new'
const REVIEWER = 'session-reviewer-alpha'
const OLD_CAND = 'a'.repeat(40)
const NEW_CAND = 'b'.repeat(40)
const NEW_DELIV = 'c'.repeat(40)
const TRANSFER_CAND = '4'.repeat(40)
const OLD_DELIV = '1'.repeat(40)
const BASE = '2'.repeat(40)
const TARGET = '3'.repeat(40)

function axes() {
  return Object.fromEntries(REVIEW_AXES.map(key => [key, { checked: true, evidence: key + '：合成验收证据' }]))
}
function intake(repoKey, number) {
  const [owner, repo] = repoKey.split('/').slice(1)
  return { repoKey, number, host: 'github.com', owner, repo, issueKey: repoKey + '#' + number, title: repo + ' 合成子单' }
}
function approveInput(repoKey, candidateId, commit, prNumber, supersedes = null) {
  return {
    ...MAIN, repoKey, candidateId, pr: { number: prNumber, url: 'https://github.com/acme/' + repoKey.split('/')[2] + '/pull/' + prNumber },
    approval: {
      candidateCommit: commit, targetBranch: 'dev', approvedBy: 'alice', approvedAt: '2026-12-26T01:00:00.000Z',
      instruction: '批准交付 main=github.com/acme/service#60 repo=' + repoKey + ' candidate=' + commit,
      source: { kind: 'native-user-turn', sessionId: MANAGER, seq: 10, at: '2026-12-26T01:00:00.000Z' },
    },
    target: { branch: 'dev', head: TARGET, verifiedAt: '2026-12-26T01:00:00.000Z' },
    supersedes,
  }
}
function deliveredDelivery(store, repoKey, candidateId, commit, prNumber, deliveredHead, supersedes = null) {
  const record = store.approve(approveInput(repoKey, candidateId, commit, prNumber, supersedes))
  return store.recordReceipt(record.id, { state: 'confirmed', phase: 'merge', prNumber, prUrl: record.pr.url, head: deliveredHead, base: TARGET, eventId: 'evt-merge-' + prNumber, detail: '合成合入读回' })
}
function makeScene(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-post-delivery-repair-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = name => path.join(dir, name)
  const mainSettleStore = openMainSettleStore(file('main-settles.json'))
  const executionStore = openExecutionStore(file('executions.json'))
  const reviewStore = openReviewStore(file('reviews.json'))
  const jointSource = openJointSource({ agreementsFile: file('joint-agreements.json'), evidenceFile: file('joint-evidence.json') })
  const repairStore = openPostDeliveryRepairStore(file('post-delivery-repairs.json'))
  const candidates = new Map()
  const candidateStore = {
    list: () => [...candidates.values()].map(item => structuredClone(item)),
    add(id, repoKey, executionId) { candidates.set(id, { id, spaceId: MAIN.spaceId, mainKey: MAIN.mainKey, mainNumber: MAIN.mainNumber, repoKey, sources: [{ issueKey: repoKey + '#11', executionId }] }) },
  }
  const alphaIntake = intake(ALPHA, 11)
  const betaIntake = intake(BETA, 12)
  const slotAlpha = { slotId: 'slot-alpha', status: 'granted', spaceId: SPACE.id, issueKey: ALPHA + '#11' }
  const acquired = executionStore.acquireSeat({ space: SPACE, intake: alphaIntake, slot: slotAlpha })
  const executionId = acquired.record.id
  executionStore.update(executionId, next => {
    next.sessionId = OLD_EXEC; next.originalSessionId = OLD_EXEC; next.status = 'settled'
    next.worktreePath = path.join(dir, 'wt-alpha'); next.branch = 'issue/11-alpha'; next.baseCommit = BASE
    next.sessions = [{ sessionId: OLD_EXEC, openedAt: '2026-12-26T00:00:00.000Z', reason: 'initial', replaces: null, verifiedAt: '2026-12-26T00:00:00.000Z', workspaceId: 'ws-alpha' }]
  })
  candidateStore.add('cand-alpha-v1', ALPHA, executionId)
  candidateStore.add('cand-alpha-v2', ALPHA, executionId)
  const oldAlpha = deliveredDelivery(mainSettleStore, ALPHA, 'cand-alpha-v1', OLD_CAND, 101, OLD_DELIV)
  const beta = deliveredDelivery(mainSettleStore, BETA, 'cand-beta-v1', 'e'.repeat(40), 102, 'f'.repeat(40))
  candidateStore.add('cand-beta-v1', BETA, 'execution-beta')
  const agreement = jointSource.registerAgreement({ ...MAIN, jointId: 'J-POST', summary: '交付后合成联调', repos: [ALPHA, BETA], phase: 'post-delivery' })
  const failEvidence = jointSource.recordEvidence({ ...MAIN, jointId: 'J-POST', repoKey: ALPHA, command: 'npm run joint', exitCode: 1, commit: OLD_CAND, summary: 'alpha 契约字段不符', at: '2026-12-26T02:00:00.000Z' })
  return { dir, mainSettleStore, executionStore, reviewStore, jointSource, repairStore, candidateStore, executionId, alphaIntake, betaIntake, oldAlpha, beta, agreement, failEvidence }
}
function openRepair(scene, options = {}) {
  return openPostDeliveryRepair({
    repairStore: scene.repairStore, mainSettleStore: scene.mainSettleStore, jointSource: scene.jointSource,
    executionStore: scene.executionStore, candidateStore: scene.candidateStore,
    evidence: scene.failEvidence, main: MAIN, openedBySessionId: MANAGER, at: '2026-12-26T02:01:00.000Z', ...options,
  })
}
function startReview(scene, candidateCommit, executorSessionId = OLD_EXEC, reviewerSessionId = REVIEWER) {
  const review = scene.reviewStore.start({
    space: SPACE, intake: scene.alphaIntake, executionId: scene.executionId, executorSessionId,
    worktreePath: path.join(scene.dir, 'wt-alpha'), branch: 'issue/11-alpha', baseCommit: BASE,
    requirements: { source: 'https://github.com/acme/alpha/issues/11', title: 'alpha 合成子单', body: '按契约交付 alpha。' },
    reviewer: { sessionId: reviewerSessionId, agentId: 'reviewer', model: null }, candidateCommit,
  })
  return review.id
}
function passReview(scene, reviewId, head, executorSessionId = OLD_EXEC) {
  scene.reviewStore.submitRound(reviewId, {
    reviewerSessionId: REVIEWER, axes: axes(), findings: [], changedFiles: ['feature.js'], skills: [],
    tests: [{ command: 'node --test joint.test.mjs', exitCode: 0, summary: '合成通过', native: { sessionId: executorSessionId, seq: 42, head, cwd: path.join(scene.dir, 'wt-alpha') } }],
  })
}

test('验收1：后置联验失败只回责任仓；原回执可查、未受影响仓不重做、重复失败不重复开修复', t => {
  const scene = makeScene(t)
  const beforeAlpha = scene.mainSettleStore.getById(scene.oldAlpha.id)
  const beforeBeta = scene.mainSettleStore.getById(scene.beta.id)
  const opened = openRepair(scene)
  assert.equal(opened.reused, false)
  assert.equal(opened.repair.repoKey, ALPHA)
  assert.equal(opened.repair.jointId, 'J-POST')
  assert.equal(opened.repair.agreementId, scene.agreement.id)
  assert.equal(opened.repair.responsibility.originalExecutorSessionId, OLD_EXEC)
  assert.equal(opened.repair.responsibility.deliveredCandidateCommit, OLD_CAND)
  assert.equal(opened.repair.continuity.mode, 'original-executor')
  assert.equal(opened.repair.continuity.assigneeSessionId, OLD_EXEC)
  assert.deepEqual(opened.repair.originalSnapshot.receipts, beforeAlpha.receipts)
  assert.equal(opened.repair.original.receiptEventId, 'evt-merge-101')
  assert.equal(opened.repair.unaffected.length, 1)
  assert.equal(opened.repair.unaffected[0].repoKey, BETA)
  assert.equal(opened.repair.unaffected[0].deliveredCommit, beforeBeta.delivery.headAfter)
  assert.equal(opened.repair.unaffected[0].snapshot.id, beforeBeta.id)
  assert.deepEqual(scene.mainSettleStore.getById(scene.oldAlpha.id), beforeAlpha, '打开修复不改原回执')
  assert.deepEqual(scene.mainSettleStore.getById(scene.beta.id), beforeBeta, '未受影响仓交付账不改')
  assert.equal(scene.mainSettleStore.listByMain(MAIN.spaceId, MAIN.mainKey, MAIN.mainNumber).length, 2, '没有给未受影响仓新建交付')
  assert.deepEqual(snapshotUnaffectedDeliveries(scene.repairStore, MAIN).map(item => item.id), [beforeBeta.id])
  const repeated = openRepair(scene)
  assert.equal(repeated.reused, true)
  assert.equal(repeated.changed, false)
  assert.equal(repeated.repair.id, opened.repair.id)
  assert.equal(scene.repairStore.list().length, 1)
  assert.equal(scene.repairStore.getById(opened.repair.id).originalSnapshot.approval.candidateCommit, OLD_CAND)
  // 原失败证据仍留在联验台账，不被覆盖或删除。
  assert.ok(scene.jointSource.listEvidence({ ...MAIN, agreementId: scene.agreement.id }).some(item => item.id === scene.failEvidence.id && item.exitCode === 1))
})

test('验收1/2：错误版本或非后置场景失败关闭，不产生修复记录也不改原始状态', t => {
  const scene = makeScene(t)
  assert.throws(() => openRepair(scene, { evidence: { ...scene.failEvidence, commit: NEW_CAND } }), error => error.code === 'FAILURE_COMMIT_MISMATCH')
  assert.throws(() => openRepair(scene, { evidence: { ...scene.failEvidence, exitCode: 0 } }), error => error.code === 'NOT_FAILED_EVIDENCE')
  const pre = scene.jointSource.registerAgreement({ ...MAIN, jointId: 'J-PRE', summary: '合入前', repos: [ALPHA, BETA], phase: 'pre-merge' })
  const preEvidence = scene.jointSource.recordEvidence({ ...MAIN, jointId: 'J-PRE', repoKey: ALPHA, command: 'pre', exitCode: 1, commit: OLD_CAND })
  assert.throws(() => openRepair(scene, { evidence: preEvidence }), error => error.code === 'NOT_POST_DELIVERY')
  assert.equal(scene.repairStore.list().length, 0)
  assert.equal(scene.mainSettleStore.getById(scene.oldAlpha.id).status, 'delivered')
})

test('验收3：原执行者忙时按紧急程度排队接续，已释放名额重排，成功交付项被跳过不重复执行', t => {
  const scene = makeScene(t)
  const opened = openRepair(scene, {
    availability: {
      originalBusy: true, urgency: 'urgent',
      otherQueueEntries: [
        { key: 'normal-other', repoKey: 'github.com/acme/gamma', ready: true, priorityClass: 'normal', manualPriority: 0, readyAt: '2026-12-26T01:00:00.000Z' },
        { key: 'done-alpha', repoKey: ALPHA, ready: true, status: 'delivered', delivered: true, manualPriority: 9 },
        { key: 'done-beta', repoKey: BETA, ready: true, delivery: { status: 'delivered', confirmed: true }, manualPriority: 9 },
        { key: 'normal-other', repoKey: 'github.com/acme/gamma', ready: true, priorityClass: 'normal', manualPriority: 0, readyAt: '2026-12-26T01:00:00.000Z' },
      ],
    },
  })
  assert.equal(opened.repair.status, 'queued-continuation')
  assert.equal(opened.repair.continuity.mode, 'queued-original')
  assert.equal(opened.repair.continuity.assigneeSessionId, OLD_EXEC)
  assert.equal(opened.repair.continuity.urgency, 'urgent')
  assert.equal(opened.queue.position, 1, '紧急修复排在普通项前')
  assert.equal(opened.queue.entries[0].repairId, opened.repair.id)
  assert.equal(opened.queue.entries[0].priorityClass, 'urgent')
  assert.deepEqual(opened.queue.entries.map(entry => entry.key), ['post-delivery-repair:' + opened.repair.id, 'normal-other'])
  assert.deepEqual(opened.queue.skippedDelivered.map(entry => entry.key).sort(), ['done-alpha', 'done-beta'])
  assert.equal(opened.queue.entries.some(entry => ['done-alpha', 'done-beta'].includes(entry.key)), false)
  // 非紧急时普通修复也在阻断返修车道，仍不重放成功项；再次排队不重复添加自己。
  const normal = openRepair(makeScene(t), { availability: { originalBusy: true, urgency: 'normal', otherQueueEntries: [{ key: 'normal-other', repoKey: 'github.com/acme/gamma', ready: true, manualPriority: 0 }] } })
  assert.equal(normal.queue.position, 1)
  assert.equal(normal.queue.entries[0].priorityClass, 'blocking-rework')
  const again = scheduleRepairContinuation({ repairStore: normal.repairStore ?? scene.repairStore, executionStore: scene.executionStore, mainSettleStore: scene.mainSettleStore, repairId: opened.repair.id, urgency: 'urgent', otherEntries: [{ key: 'normal-other', repoKey: 'github.com/acme/gamma', ready: true }], at: '2026-12-26T02:02:00.000Z' })
  // 上面 scene.repairStore 已有 opened；重排后仍只有修复项与普通项各一条，且成功项不会回来。
  assert.equal(again.queue.entries.filter(entry => entry.repairId === opened.repair.id).length, 1)
  assert.equal(again.queue.entries.some(entry => entry.key === 'done-beta' || entry.key === 'done-alpha'), false)
  const pure = reorderReleasedCapacity({ entries: [{ key: 'done', repoKey: ALPHA, delivered: true }, { key: 'ok', ready: true, repoKey: 'github.com/acme/gamma' }], repairId: 'pd-x', repoKey: ALPHA, urgency: 'normal' })
  assert.deepEqual(pure.ordered.map(entry => entry.key), ['post-delivery-repair:pd-x', 'ok'])
  assert.deepEqual(pure.skippedDelivered.map(entry => entry.key), ['done'])
})

test('验收3：原执行者忙时只有已核实并落定原生接受回执的正式转交才能改归属，审查与执行一起转交', t => {
  const scene = makeScene(t)
  const { repair } = openRepair(scene, { availability: { originalBusy: true, urgency: 'urgent' } })
  const baseHandover = { id: 'handover-11-1', deliveryId: 'hive-handover-11-1', kind: 'owner-transfer', fromSessionId: OLD_EXEC, toSessionId: NEW_EXEC }
  assert.throws(() => transferPostDeliveryRepair({ repairStore: scene.repairStore, executionStore: scene.executionStore, reviewStore: scene.reviewStore, repairId: repair.id, toSessionId: NEW_EXEC, handover: baseHandover }), error => error.code === 'TRANSFER_UNVERIFIED')
  assert.throws(() => transferPostDeliveryRepair({ repairStore: scene.repairStore, executionStore: scene.executionStore, reviewStore: scene.reviewStore, repairId: repair.id, toSessionId: NEW_EXEC, handover: { ...baseHandover, kind: 'helper' , delivery: { outcome: 'accepted', sessionId: NEW_EXEC } } }), error => error.code === 'TRANSFER_UNVERIFIED')
  assert.equal(scene.executionStore.list().find(item => item.id === scene.executionId).sessionId, OLD_EXEC)
  // 原修复尚未复审；另开一轮在办审查，模拟正式转交同时移动活跃审查。
  const reviewId = startReview(scene, NEW_CAND)
  scene.reviewStore.submitRound(reviewId, { reviewerSessionId: REVIEWER, axes: axes(), tests: [{ command: 'node --test old.test.mjs', exitCode: 1, summary: '旧候选失败', native: { sessionId: OLD_EXEC, seq: 7, head: NEW_CAND, cwd: path.join(scene.dir, 'wt-alpha') } }], findings: [{ category: 'requirement-omission', summary: '合成契约不符', evidence: '旧候选失败单' }], changedFiles: ['feature.js'] })
  assert.equal(scene.reviewStore.getById(reviewId).status, 'fix-requested')
  const handover = { ...baseHandover, reason: '原执行者忙，已核实停稳并转交急修', delivery: { sessionId: NEW_EXEC, outcome: 'accepted', probe: { inLog: true, inQueue: false, userSeq: 9 } } }
  const moved = transferPostDeliveryRepair({ repairStore: scene.repairStore, executionStore: scene.executionStore, reviewStore: scene.reviewStore, repairId: repair.id, toSessionId: NEW_EXEC, handover, reason: '原执行者忙，已核实停稳并转交急修', at: '2026-12-26T02:03:00.000Z' })
  assert.equal(moved.changed, true)
  assert.equal(moved.repair.continuity.mode, 'transferred')
  assert.equal(moved.repair.continuity.assigneeSessionId, NEW_EXEC)
  assert.equal(moved.repair.continuity.originalExecutorSessionId, OLD_EXEC)
  assert.equal(moved.repair.queue, null)
  assert.equal(moved.execution.sessionId, NEW_EXEC)
  assert.ok(moved.execution.sessions.some(item => item.sessionId === OLD_EXEC), '旧执行者留在谱系')
  assert.equal(moved.review.executorSessionId, NEW_EXEC)
  assert.equal(moved.review.activeExecutorSessionId, NEW_EXEC)
  assert.ok(moved.review.rounds.length === 1 && moved.review.rounds[0].candidateCommit === NEW_CAND, '旧轮次证据保留')
  assert.equal(moved.repair.continuity.transfers[0].reviewId, reviewId)
  // 正式转交后新执行者接受修复请求、提交新候选并独立复审通过。
  scene.reviewStore.recordFixAttempt(reviewId, { deliveryId: 'hive-review-fix-11-1', sessionId: NEW_EXEC, outcome: 'accepted', detail: '接任执行者接受原修复请求' })
  const next = scene.reviewStore.beginNextRound(reviewId, { candidateCommit: TRANSFER_CAND, ownerSessionId: NEW_EXEC })
  assert.equal(next.status, 'in-review')
  scene.reviewStore.submitRound(reviewId, { reviewerSessionId: REVIEWER, axes: axes(), findings: [], tests: [{ command: 'node --test new.test.mjs', exitCode: 0, summary: '新候选通过', native: { sessionId: NEW_EXEC, seq: 12, head: TRANSFER_CAND, cwd: path.join(scene.dir, 'wt-alpha') } }], changedFiles: ['feature.js'] })
  const bound = bindRepairReview({ repairStore: scene.repairStore, reviewStore: scene.reviewStore, repairId: repair.id, reviewId, candidateCommit: TRANSFER_CAND })
  assert.equal(bound.repair.candidate.ownerSessionId, NEW_EXEC)
  assert.equal(bound.repair.review.status, 'passed')
})

test('验收1/2：修复候选、复审通过轮次、新交付候选与后置联验通过证据必须同一版本；主管核对前主单保持开启', t => {
  const scene = makeScene(t)
  const reviewId = startReview(scene, NEW_CAND)
  passReview(scene, reviewId, NEW_CAND)
  const reviewBefore = scene.reviewStore.getById(reviewId)
  const betaBefore = scene.mainSettleStore.getById(scene.beta.id)
  const alphaBefore = scene.mainSettleStore.getById(scene.oldAlpha.id)
  const { repair: opened } = openRepair(scene)
  const repairId = opened.id
  assert.ok(listPendingPostDeliveryRepairs(scene.repairStore, MAIN).some(item => item.repairId === repairId))
  assert.throws(() => bindRepairReview({ repairStore: scene.repairStore, reviewStore: scene.reviewStore, repairId, reviewId, candidateCommit: OLD_CAND }), error => error.code === 'CANDIDATE_UNCHANGED')
  assert.throws(() => bindRepairReview({ repairStore: scene.repairStore, reviewStore: scene.reviewStore, repairId, reviewId, candidateCommit: 'c'.repeat(40) }), error => error.code === 'REVIEW_CANDIDATE_MISMATCH')
  const bound = bindRepairReview({ repairStore: scene.repairStore, reviewStore: scene.reviewStore, repairId, reviewId, candidateCommit: NEW_CAND })
  assert.equal(bound.repair.status, 'review-passed')
  assert.equal(bound.repair.review.round, reviewBefore.currentCandidate.round)
  assert.throws(() => verifyPostDeliveryRepair({ repairStore: scene.repairStore, reviewStore: scene.reviewStore, mainSettleStore: scene.mainSettleStore, jointSource: scene.jointSource, repairId, managerSessionId: MANAGER }), error => error.code === 'REPAIR_DELIVERY_NOT_NEW')
  const newDelivery = deliveredDelivery(scene.mainSettleStore, ALPHA, 'cand-alpha-v2', NEW_CAND, 103, NEW_DELIV, scene.oldAlpha.id)
  assert.equal(newDelivery.status, 'delivered')
  // 旧交付登记成为历史但仍可查，原回执数组未改；未受影响仓未动。
  const oldAfter = scene.mainSettleStore.getById(scene.oldAlpha.id)
  assert.equal(oldAfter.status, 'superseded')
  assert.equal(oldAfter.supersededBy, newDelivery.id)
  assert.deepEqual(oldAfter.receipts, alphaBefore.receipts)
  assert.deepEqual(oldAfter.delivery, alphaBefore.delivery)
  assert.deepEqual(scene.mainSettleStore.getById(scene.beta.id), betaBefore)
  // 新交付已有，但修复候选还没有任何后置联验通过证据（旧失败证据绑定旧提交，不算新版本）。
  assert.throws(() => verifyPostDeliveryRepair({ repairStore: scene.repairStore, reviewStore: scene.reviewStore, mainSettleStore: scene.mainSettleStore, jointSource: scene.jointSource, repairId, managerSessionId: MANAGER }), error => error.code === 'REPAIR_EVIDENCE_MISSING')
  scene.jointSource.recordEvidence({ ...MAIN, jointId: 'J-POST', repoKey: ALPHA, command: 'npm run joint', exitCode: 1, commit: NEW_CAND, summary: '新候选仍失败' })
  assert.throws(() => verifyPostDeliveryRepair({ repairStore: scene.repairStore, reviewStore: scene.reviewStore, mainSettleStore: scene.mainSettleStore, jointSource: scene.jointSource, repairId, managerSessionId: MANAGER }), error => error.code === 'REPAIR_EVIDENCE_FAILED')
  assert.equal(scene.repairStore.getById(repairId).status, 'review-passed', '失败核对不改修复状态')
  const passEvidence = scene.jointSource.recordEvidence({ ...MAIN, jointId: 'J-POST', repoKey: ALPHA, command: 'npm run joint', exitCode: 0, commit: NEW_CAND, summary: '新候选联验通过' })
  const assessed = assessPostDeliveryRepair({ repairStore: scene.repairStore, reviewStore: scene.reviewStore, mainSettleStore: scene.mainSettleStore, jointSource: scene.jointSource, repairId, managerSessionId: MANAGER })
  assert.equal(assessed.ok, true)
  assert.equal(assessed.delivery.id, newDelivery.id)
  assert.equal(assessed.evidence.id, passEvidence.id)
  // 新版联验后续又失败时，最新失败不能被旧通过抵消。
  scene.jointSource.recordEvidence({ ...MAIN, jointId: 'J-POST', repoKey: ALPHA, command: 'npm run joint', exitCode: 2, commit: NEW_CAND, summary: '回归又失败' })
  assert.throws(() => verifyPostDeliveryRepair({ repairStore: scene.repairStore, reviewStore: scene.reviewStore, mainSettleStore: scene.mainSettleStore, jointSource: scene.jointSource, repairId, managerSessionId: MANAGER }), error => error.code === 'REPAIR_EVIDENCE_FAILED')
  const finalEvidence = scene.jointSource.recordEvidence({ ...MAIN, jointId: 'J-POST', repoKey: ALPHA, command: 'npm run joint', exitCode: 0, commit: NEW_CAND, summary: '修复后最终联验通过' })
  assert.throws(() => verifyPostDeliveryRepair({ repairStore: scene.repairStore, reviewStore: scene.reviewStore, mainSettleStore: scene.mainSettleStore, jointSource: scene.jointSource, repairId, managerSessionId: 'intruder-session' }), error => error.code === 'MANAGER_MISMATCH')
  const successor = 'manager-after-handover'
  const authority = { repairStore: scene.repairStore, reviewStore: scene.reviewStore, mainSettleStore: scene.mainSettleStore, jointSource: scene.jointSource, repairId, resolveManager: id => id === MAIN.spaceId ? successor : null }
  assert.throws(() => verifyPostDeliveryRepair({ ...authority, managerSessionId: MANAGER }), { code: 'MANAGER_MISMATCH' })
  assert.equal(assessPostDeliveryRepair({ ...authority, managerSessionId: successor }).ok, true)
  assert.equal(assessPostDeliveryRepair({ ...authority, managerSessionId: MANAGER, resolveManager: () => null }).ok, false)
  const verified = verifyPostDeliveryRepair({ repairStore: scene.repairStore, reviewStore: scene.reviewStore, mainSettleStore: scene.mainSettleStore, jointSource: scene.jointSource, repairId, managerSessionId: MANAGER, note: '主管核对四版本一致', at: '2026-12-26T03:00:00.000Z' })
  assert.equal(verified.changed, true)
  const done = verified.repair
  assert.equal(done.status, 'verified')
  assert.equal(done.candidate.commit, NEW_CAND)
  assert.equal(done.review.candidateCommit, NEW_CAND)
  assert.equal(done.review.verifiedRound, reviewBefore.currentCandidate.round)
  assert.equal(done.delivery.candidateCommit, NEW_CAND)
  assert.equal(done.delivery.deliveredCommit, NEW_DELIV)
  assert.equal(done.delivery.previousDeliveryId, scene.oldAlpha.id)
  assert.equal(done.evidence.id, finalEvidence.id)
  assert.equal(done.evidence.commit, NEW_CAND)
  assert.equal(done.evidence.exitCode, 0)
  assert.equal(done.verification.verifiedBy, MANAGER)
  assert.deepEqual(done.verification.unaffectedRepos.map(item => item.repoKey), [BETA])
  assert.equal(listPendingPostDeliveryRepairs(scene.repairStore, MAIN).length, 0)
  // 幂等重复核对，不新增状态历史。
  const again = verifyPostDeliveryRepair({ repairStore: scene.repairStore, reviewStore: scene.reviewStore, mainSettleStore: scene.mainSettleStore, jointSource: scene.jointSource, repairId, managerSessionId: MANAGER })
  assert.equal(again.changed, false)
  assert.equal(again.repair.history.length, done.history.length)
  // 原回执仍完整可查，未受影响仓从未被重做。
  assert.deepEqual(scene.mainSettleStore.getById(scene.oldAlpha.id).receipts, alphaBefore.receipts)
  assert.deepEqual(scene.mainSettleStore.getById(scene.beta.id), betaBefore)
  assert.equal(scene.mainSettleStore.listByMain(MAIN.spaceId, MAIN.mainKey, MAIN.mainNumber).filter(item => item.repoKey === BETA).length, 1)
})

test('验收1/2：新交付候选换了版本、复审未通过或现场又变更时拒绝核对，零写入', t => {
  const scene = makeScene(t)
  const reviewId = startReview(scene, NEW_CAND)
  passReview(scene, reviewId, NEW_CAND)
  const { repair } = openRepair(scene)
  bindRepairReview({ repairStore: scene.repairStore, reviewStore: scene.reviewStore, repairId: repair.id, reviewId, candidateCommit: NEW_CAND })
  // 新交付批准的是另一个候选（C），即使联验证据也绑定 C，也不能冒充复审通过的 B。
  deliveredDelivery(scene.mainSettleStore, ALPHA, 'cand-alpha-v2', 'c'.repeat(40), 103, NEW_DELIV, scene.oldAlpha.id)
  scene.jointSource.recordEvidence({ ...MAIN, jointId: 'J-POST', repoKey: ALPHA, command: 'joint', exitCode: 0, commit: 'c'.repeat(40) })
  assert.throws(() => verifyPostDeliveryRepair({ repairStore: scene.repairStore, reviewStore: scene.reviewStore, mainSettleStore: scene.mainSettleStore, jointSource: scene.jointSource, repairId: repair.id, managerSessionId: MANAGER }), error => error.code === 'REPAIR_DELIVERY_CANDIDATE_MISMATCH')
  assert.equal(scene.repairStore.getById(repair.id).status, 'review-passed')
  // 只有新版本通过证据，但复审仍在进行中（未出现真实通过轮次）：不能核对。
  const scene2 = makeScene(t)
  const review2 = startReview(scene2, NEW_CAND)
  const { repair: r2 } = openRepair(scene2)
  bindRepairReview({ repairStore: scene2.repairStore, reviewStore: scene2.reviewStore, repairId: r2.id, reviewId: review2, candidateCommit: NEW_CAND })
  deliveredDelivery(scene2.mainSettleStore, ALPHA, 'cand-alpha-v2', NEW_CAND, 103, NEW_DELIV, scene2.oldAlpha.id)
  scene2.jointSource.recordEvidence({ ...MAIN, jointId: 'J-POST', repoKey: ALPHA, command: 'joint', exitCode: 0, commit: NEW_CAND })
  assert.throws(() => verifyPostDeliveryRepair({ repairStore: scene2.repairStore, reviewStore: scene2.reviewStore, mainSettleStore: scene2.mainSettleStore, jointSource: scene2.jointSource, repairId: r2.id, managerSessionId: MANAGER }), error => error.code === 'REVIEW_NOT_PASSED')
  assert.equal(scene2.repairStore.getById(r2.id).status, 'reviewing')
})
