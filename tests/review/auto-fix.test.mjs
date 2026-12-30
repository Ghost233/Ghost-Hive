import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore, REVIEW_AXES, MAX_REVIEW_ROUNDS } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import { startIndependentReview, submitReviewRound, requestExecutorFix, resubmitForReview, readReviewTestRuns } from '../../plugin/dsh-ghost-hive/lib/review.js'
import { createReviewAutoFix } from '../../plugin/dsh-ghost-hive/lib/review/auto-fix.js'
import { createCapacityService } from '../../plugin/dsh-ghost-hive/lib/capacity-service.js'
import { planHandoffRecall } from '../../plugin/dsh-ghost-hive/lib/supervision/handoff.js'

const execFileAsync = promisify(execFile)
const BRANCH = 'issue/135-auto-fix'

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 })
  return stdout.trim()
}

function makeSpace(worktreePath) {
  return {
    id: 'space-1', name: 'Alpha 单仓空间', multiRepoMode: false,
    repo: {
      workspaceId: 'ws-1', workspacePath: worktreePath,
      remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev', remote: null },
      owner: { id: 'owner-1', role: 'repo-owner', displayName: 'service 仓库负责人', sessionId: null },
    },
  }
}

function makeIntake() {
  return {
    id: 'intake-1', spaceId: 'space-1', spaceName: 'Alpha 单仓空间', mainSessionId: 'session-main-1',
    repoKey: 'github.com/acme-org/service', host: 'github.com', owner: 'acme-org', repo: 'service', number: 135,
    url: 'https://github.com/acme-org/service/issues/135', title: 'M4 automatic review fix return', issueState: 'OPEN',
    takeover: { state: 'taken-over', takenOverAt: '2026-12-25T10:00:00.000Z', sessionId: 'session-main-1', model: null },
    startIntent: { requested: true, requestedAt: '2026-12-25T10:00:01.000Z', sessionId: 'session-main-1', model: null },
    activity: [], createdAt: '2026-12-25T10:00:00.000Z', updatedAt: '2026-12-25T10:00:01.000Z',
  }
}

function completedAxes() {
  return Object.fromEntries(REVIEW_AXES.map(key => [key, { checked: true, evidence: key + ' 已对照原需求与候选提交核对。' }]))
}

async function commitFile(worktree, name, content, message) {
  fs.writeFileSync(path.join(worktree, name), content)
  await git(worktree, ['add', name])
  await git(worktree, ['commit', '-m', message])
  return git(worktree, ['rev-parse', 'HEAD'])
}

function makeNativeController() {
  const rows = [
    { sessionId: 'session-executor', parentSessionId: undefined },
    { sessionId: 'session-executor-new', parentSessionId: undefined },
    { sessionId: 'session-reviewer', parentSessionId: undefined },
    { sessionId: 'session-stranger', parentSessionId: undefined },
  ]
  const eventsBySession = new Map()
  const controller = {
    rows,
    prompts: [],
    promptImpl: async () => ({ accepted: true }),
    async list() { return { items: rows.map(row => ({ ...row })) } },
    async prompt(request) {
      controller.prompts.push({ sessionId: request.sessionId, deliveryId: request.requestId, text: request.content?.[0]?.text ?? '' })
      return controller.promptImpl(request)
    },
    async events(request) {
      const list = eventsBySession.get(request.address.sessionId) ?? []
      return { records: list.map(event => ({ type: 'event', event: structuredClone(event) })), hasMore: false }
    },
    async state() { return { running: false, queue: [], pendingInput: [], active: true } },
    eventsOf(sessionId) { return eventsBySession.get(sessionId) ?? [] },
    push(sessionId, event) {
      const list = eventsBySession.get(sessionId) ?? []
      const next = { seq: (list.at(-1)?.seq ?? 0) + 1, time: new Date(2026, 11, 25, 10, 0, nextSeq()).toISOString(), ...event }
      list.push(next)
      eventsBySession.set(sessionId, list)
      return next
    },
  }
  let counter = 0
  function nextSeq() { counter += 1; return counter }
  return controller
}

async function makeScene(t, { releaseSeat = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-review-autofix-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const repo = path.join(root, 'checkout')
  fs.mkdirSync(repo)
  await git(repo, ['init', '-b', 'main'])
  await git(repo, ['config', 'user.email', 'hive@example.test'])
  await git(repo, ['config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), '# review autofix fixture\n')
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
  const intake = makeIntake()
  const executionStore = openExecutionStore(path.join(root, 'state', 'executions.json'))
  const acquired = executionStore.acquireSeat({ space, intake, slot: { slotId: 'slot-1', status: 'granted', spaceId: intake.spaceId, issueKey: intake.repoKey + '#' + intake.number } })
  const executionId = acquired.record.id
  executionStore.update(executionId, next => {
    next.worktreeId = 'worktree-1'
    next.worktreePath = worktree
    next.branch = BRANCH
    next.baseCommit = base
    next.status = 'settled'
    next.sessionId = 'session-executor'
    next.originalSessionId = 'session-executor'
    next.sessions = [{ sessionId: 'session-executor', openedAt: '2026-12-25T10:01:00.000Z', reason: 'initial', replaces: null, verifiedAt: '2026-12-25T10:01:01.000Z', workspaceId: 'ws-1' }]
  })
  if (releaseSeat) executionStore.releaseSeat(executionId, { reason: 'settled:latest-root-turn-ended' })
  const reviewStore = openReviewStore(path.join(root, 'state', 'reviews.json'))
  const reviewer = { sessionId: 'session-reviewer' }
  const sessionController = makeNativeController()
  const intakeStore = {
    list: [intake],
    getTakeover(ref) { return ref.repoKey === intake.repoKey && ref.number === intake.number ? structuredClone(this.list[0]) : undefined },
  }
  const requirements = {
    source: 'https://github.com/acme-org/service/issues/135',
    title: 'M4 automatic review fix return',
    body: '审查者提交失败结论即可结束回合；Hive 按轮自动送回当前有效执行者核验修复；同轮只送一次。',
  }
  let seq = 100
  const scene = {
    root, repo, worktree, base, space, intake, executionId, executionStore, reviewStore, reviewer, requirements, sessionController, intakeStore,
    async head() { return git(worktree, ['rev-parse', 'HEAD']) },
    async nativeRun(sessionId = 'session-executor', extra = {}) {
      seq += 1
      const head = await this.head()
      return { sessionId, seq, command: 'node --test', exitCode: 0, cwd: fs.realpathSync(worktree), head, headBefore: head, statusBefore: '', ...extra }
    },
    async start(extra = {}) {
      return startIndependentReview({ space, intake, reviewStore, executionStore, sessionController, executionId, reviewer, requirements, ...extra })
    },
    async submit(reviewId, extra = {}) {
      const tests = extra.tests ?? [{ command: 'node --test' }]
      const nativeTestRuns = 'nativeTestRuns' in extra ? extra.nativeTestRuns : (tests.length > 0 ? [await this.nativeRun('session-executor', { command: tests[0].command })] : [])
      const { tests: _tests, nativeTestRuns: _runs, ...rest } = extra
      return submitReviewRound({ reviewStore, reviewId, reviewerSessionId: reviewer.sessionId, axes: completedAxes(), findings: [], tests, nativeTestRuns, ...rest })
    },
    async failRound(reviewId, summary, extra = {}) {
      const tests = extra.tests ?? [{ command: 'node --test' }]
      const nativeTestRuns = extra.nativeTestRuns ?? (tests.length > 0 ? [await this.nativeRun('session-executor', { command: tests[0].command, exitCode: 1 })] : [])
      const { tests: _tests, nativeTestRuns: _runs, ...rest } = extra
      return submitReviewRound({ reviewStore, reviewId, reviewerSessionId: reviewer.sessionId, axes: completedAxes(), findings: [{ category: 'requirement-omission', summary, evidence: '对照工单验收项，候选未覆盖。', location: 'feature.js:1' }], tests, nativeTestRuns, ...rest })
    },
    autoFix(extra = {}) {
      return createReviewAutoFix({
        reviewStore, executionStore, intakeStore,
        nativeServices: () => ({ sessionController }),
        canAct: extra.canAct ?? (() => ({ allowed: true })),
        capacity: extra.capacity ?? (() => ({ allowed: true })),
        acquireSeat: extra.acquireSeat ?? (({ review, round }) => {
          const acquiredSeat = executionStore.acquireSeat({ space: { id: review.spaceId }, intake: { repoKey: review.repoKey, number: review.number }, slot: { slotId: 'review-fix-' + review.id + '-' + round.round, status: 'granted', spaceId: review.spaceId, issueKey: review.issueKey, resources: [] } })
          return { granted: true, seatId: acquiredSeat.seat.id }
        }),
        ...extra,
      })
    },
    record(reviewId) { return reviewStore.getById(reviewId) },
  }
  return scene
}

for (const phase of ['before reservation', 'before prompt']) {
  test(`authorization stop ${phase} prevents automatic repair`, async t => {
    const scene = await makeScene(t)
    await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
    const { record } = await scene.start()
    await scene.failRound(record.id, '缺少失败路径')
    const stop = () => scene.executionStore.update(scene.executionId, next => { next.autoResendBlocked = true })
    if (phase === 'before reservation') stop()
    const count = scene.executionStore.getById(scene.executionId).seats.length
    const fix = scene.autoFix({ capacity() { if (phase === 'before prompt') stop(); return { allowed: true } } })
    await fix.trigger({ reviewId: record.id, roundNumber: 1 })
    assert.equal(scene.sessionController.prompts.length, 0)
    const seats = scene.executionStore.getById(scene.executionId).seats
    if (phase === 'before reservation') assert.equal(seats.length, count)
    assert.equal(seats.at(-1).status, 'released')
  })
}

test('a failing verdict auto-sends once to the executor, tracks receipt and start evidence per round, and duplicate requests never restart', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  const reviewId = started.record.id
  const failed = await scene.failRound(reviewId, '缺少失败路径')
  assert.equal(failed.round.verdict, 'fail')
  const autoFix = scene.autoFix()
  const first = await autoFix.trigger({ reviewId, roundNumber: 1 })
  assert.equal(first.triggered, true)
  assert.equal(first.sent, true)
  assert.equal(first.autoFix.status, 'sent')
  assert.equal(first.autoFix.targetSessionId, 'session-executor')
  assert.equal(scene.sessionController.prompts.length, 1)
  assert.equal(scene.sessionController.prompts[0].sessionId, 'session-executor')
  assert.equal(scene.sessionController.prompts[0].deliveryId, first.autoFix.deliveryId)
  assert.match(scene.sessionController.prompts[0].text, /HIVE-REVIEW-FIX/)
  assert.match(scene.sessionController.prompts[0].text, /round=1\/3 repair=1\/2 executor=session-executor/)
  assert.equal(scene.sessionController.prompts[0].sessionId !== scene.reviewer.sessionId, true)
  const record1 = scene.record(reviewId)
  assert.equal(record1.status, 'fix-requested')
  assert.equal(record1.rounds[0].fixRequest.deliveryId, first.autoFix.deliveryId)
  assert.equal(record1.rounds[0].fixRequest.sessionId, 'session-executor')
  const execution1 = scene.executionStore.getById(scene.executionId)
  assert.equal(execution1.deliveries.length, 1)
  assert.equal(execution1.deliveries[0].id, first.autoFix.deliveryId)
  assert.equal(execution1.deliveries[0].status, 'accepted')
  assert.equal(execution1.seats.at(-1).status, 'held')
  assert.equal(execution1.seats.at(-1).deliveryId, first.autoFix.deliveryId)

  const duplicate = await autoFix.trigger({ reviewId, roundNumber: 1 })
  assert.equal(duplicate.duplicate, true)
  assert.equal(duplicate.sent, false)
  const manual = await requestExecutorFix({ reviewStore: scene.reviewStore, reviewId, deliveryId: 'manual-fix-1', deliver: async () => { throw new Error('must not deliver twice') } })
  assert.equal(manual.resent, false)
  assert.equal(scene.sessionController.prompts.length, 1)

  const deliveryId = first.autoFix.deliveryId
  scene.sessionController.push('session-executor', { type: 'user/message', data: { source: { rpcId: deliveryId } }, time: '2026-12-25T10:10:00.000Z' })
  const received = await autoFix.sync({ reviewId })
  assert.equal(received.autoFixes[0].autoFix.status, 'received')
  assert.equal(received.autoFixes[0].autoFix.userSeq, 1)
  assert.equal(received.autoFixes[0].autoFix.receivedAt, '2026-12-25T10:10:00.000Z')
  assert.equal(received.autoFixes[0].autoFix.startedAt, null)
  scene.sessionController.push('session-executor', { type: 'tool/call', data: { name: 'bash' }, time: '2026-12-25T10:10:05.000Z' })
  const startedHandling = await autoFix.sync({ reviewId })
  const finalAutoFix = startedHandling.autoFixes[0].autoFix
  assert.equal(finalAutoFix.status, 'started')
  assert.equal(finalAutoFix.startedAt, '2026-12-25T10:10:05.000Z')
  assert.deepEqual(finalAutoFix.startEvidence, { seq: 2, type: 'tool/call', name: 'bash' })
  assert.equal(scene.sessionController.prompts.length, 1)

  const reopened = openReviewStore(path.join(scene.root, 'state', 'reviews.json'))
  assert.equal(reopened.getById(reviewId).rounds[0].autoFix.status, 'started')
})

test('pause, permission loss, unauthorized intake and exhausted rounds never push; resume delivers one queued round once', async (t) => {
  const pausedScene = await makeScene(t)
  await commitFile(pausedScene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const pausedStart = await pausedScene.start()
  await pausedScene.failRound(pausedStart.record.id, '缺少失败路径')
  let paused = true
  const pausedFix = pausedScene.autoFix({ canAct: () => paused ? { allowed: false, paused: true, reason: 'capacity-paused' } : { allowed: true } })
  const queued = await pausedFix.trigger({ reviewId: pausedStart.record.id, roundNumber: 1 })
  assert.equal(queued.queued, true)
  assert.equal(queued.autoFix.status, 'queued')
  assert.equal(queued.autoFix.reason, 'capacity-paused')
  assert.equal(pausedScene.sessionController.prompts.length, 0)
  assert.equal(pausedScene.executionStore.getById(pausedScene.executionId).seats.at(-1).status, 'released')
  await assert.rejects(requestExecutorFix({ reviewStore: pausedScene.reviewStore, reviewId: pausedStart.record.id, deliveryId: 'manual-while-auto-queued', deliver: async () => { throw new Error('must not bypass an automatic queued fix') } }), (error) => error.code === 'FIX_ALREADY_AUTOMATED')
  const queuedAgain = await pausedFix.trigger({ reviewId: pausedStart.record.id, roundNumber: 1 })
  assert.equal(queuedAgain.duplicate, true)
  const drainedWhilePaused = await pausedFix.processQueue()
  assert.equal(drainedWhilePaused.results[0].queued, true)
  assert.equal(pausedScene.sessionController.prompts.length, 0)
  paused = false
  const drained = await pausedFix.processQueue()
  assert.equal(drained.results[0].sent, true)
  assert.equal(drained.results[0].autoFix.status, 'sent')
  assert.equal(pausedScene.sessionController.prompts.length, 1)
  const drainedAgain = await pausedFix.processQueue()
  assert.equal(drainedAgain.processed, 0)
  assert.equal(pausedScene.sessionController.prompts.length, 1)

  const deniedScene = await makeScene(t)
  await commitFile(deniedScene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const deniedStart = await deniedScene.start()
  await deniedScene.failRound(deniedStart.record.id, '缺少失败路径')
  const denied = await deniedScene.autoFix({ canAct: () => ({ allowed: false, paused: false, reason: 'space-archived' }) }).trigger({ reviewId: deniedStart.record.id, roundNumber: 1 })
  assert.equal(denied.stopped, true)
  assert.equal(denied.autoFix.status, 'stopped')
  assert.equal(denied.autoFix.reason, 'space-archived')
  assert.equal(deniedScene.sessionController.prompts.length, 0)

  const unauthorizedScene = await makeScene(t)
  await commitFile(unauthorizedScene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const unauthorizedStart = await unauthorizedScene.start()
  await unauthorizedScene.failRound(unauthorizedStart.record.id, '缺少失败路径')
  unauthorizedScene.intakeStore.list[0].startIntent.requested = false
  const unauthorized = await unauthorizedScene.autoFix().trigger({ reviewId: unauthorizedStart.record.id, roundNumber: 1 })
  assert.equal(unauthorized.stopped, true)
  assert.equal(unauthorized.autoFix.reason, 'unauthorized')
  assert.equal(unauthorizedScene.sessionController.prompts.length, 0)

  const exhaustedScene = await makeScene(t)
  await commitFile(exhaustedScene.worktree, 'feature.js', 'export const value = 0\n', 'feat: candidate')
  const exhaustedStart = await exhaustedScene.start()
  const exhaustedFix = exhaustedScene.autoFix()
  let result
  for (let round = 1; round <= MAX_REVIEW_ROUNDS; round += 1) {
    result = await exhaustedScene.failRound(exhaustedStart.record.id, '第 ' + round + ' 次审查仍有需求遗漏')
    const auto = await exhaustedFix.trigger({ reviewId: exhaustedStart.record.id, roundNumber: round })
    if (round < MAX_REVIEW_ROUNDS) {
      assert.equal(auto.sent, true)
      await commitFile(exhaustedScene.worktree, 'feature.js', 'export const value = ' + round + '\n', 'fix: round ' + round)
      exhaustedScene.executionStore.releaseSeat(exhaustedScene.executionId, { reason: 'settled:fix-round-ended' })
      await resubmitForReview({ reviewStore: exhaustedScene.reviewStore, reviewId: exhaustedStart.record.id })
    } else {
      assert.equal(auto.stopped, true)
      assert.equal(auto.autoFix.status, 'stopped')
      assert.equal(auto.autoFix.reason, 'rounds-exhausted')
    }
  }
  assert.equal(result.loopStopped, true)
  assert.equal(result.record.status, 'adjudication-required')
  assert.equal(exhaustedScene.sessionController.prompts.length, MAX_REVIEW_ROUNDS - 1)
  const finalRecord = exhaustedScene.record(exhaustedStart.record.id)
  assert.equal(finalRecord.rounds[MAX_REVIEW_ROUNDS - 1].autoFix.status, 'stopped')
  assert.equal(exhaustedScene.executionStore.getById(exhaustedScene.executionId).deliveries.length, MAX_REVIEW_ROUNDS - 1)
})

test('unknown receipts stay unconfirmed without resend and later native evidence reconciles; rejected receipts release the seat and never retry', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  const reviewId = started.record.id
  await scene.failRound(reviewId, '缺少失败路径')
  scene.sessionController.promptImpl = async () => { throw new Error('transport reset') }
  const trackedUnknown = []
  const autoFix = scene.autoFix({ onDelivered: info => { trackedUnknown.push(info) } })
  const unknown = await autoFix.trigger({ reviewId, roundNumber: 1 })
  assert.equal(unknown.unknown, true)
  assert.equal(unknown.sent, false)
  assert.equal(unknown.autoFix.status, 'unknown')
  assert.equal(unknown.autoFix.receipt, 'unknown')
  assert.equal(scene.sessionController.prompts.length, 1)
  assert.equal(scene.record(reviewId).rounds[0].fixRequest, null)
  assert.equal(scene.executionStore.getById(scene.executionId).seats.at(-1).status, 'held')
  assert.equal(trackedUnknown.length, 1)
  assert.equal(trackedUnknown[0].sessionId, 'session-executor')
  assert.equal(trackedUnknown[0].receipt, 'unknown')
  await assert.rejects(requestExecutorFix({ reviewStore: scene.reviewStore, reviewId, deliveryId: 'manual-while-auto-unknown', deliver: async () => { throw new Error('must not blindly resend an unknown automatic receipt') } }), (error) => error.code === 'FIX_RECEIPT_UNKNOWN')
  const duplicate = await autoFix.trigger({ reviewId, roundNumber: 1 })
  assert.equal(duplicate.duplicate, true)
  const queue = await autoFix.processQueue()
  assert.equal(queue.processed, 0)
  assert.equal(scene.sessionController.prompts.length, 1)
  scene.sessionController.push('session-executor', { type: 'user/message', data: { source: { rpcId: unknown.autoFix.deliveryId } }, time: '2026-12-25T10:20:00.000Z' })
  scene.sessionController.push('session-executor', { type: 'assistant/message', data: {}, time: '2026-12-25T10:20:03.000Z' })
  const reconciled = await autoFix.sync({ reviewId })
  assert.equal(reconciled.autoFixes[0].autoFix.status, 'started')
  assert.equal(reconciled.autoFixes[0].autoFix.receivedAt, '2026-12-25T10:20:00.000Z')
  assert.equal(reconciled.autoFixes[0].autoFix.startedAt, '2026-12-25T10:20:03.000Z')
  assert.equal(scene.record(reviewId).rounds[0].fixRequest.status, 'observed')
  assert.equal(scene.sessionController.prompts.length, 1)
  assert.equal(trackedUnknown.length, 1, 'reconcile never invokes the tracking callback again or resends')

  const rejectedScene = await makeScene(t)
  await commitFile(rejectedScene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const rejectedStart = await rejectedScene.start()
  await rejectedScene.failRound(rejectedStart.record.id, '缺少失败路径')
  rejectedScene.sessionController.promptImpl = async () => ({ accepted: false, reason: 'session busy' })
  const trackedRejected = []
  const rejectedFix = rejectedScene.autoFix({ onDelivered: info => { trackedRejected.push(info) } })
  const rejected = await rejectedFix.trigger({ reviewId: rejectedStart.record.id, roundNumber: 1 })
  assert.equal(rejected.rejected, true)
  assert.equal(rejected.autoFix.status, 'rejected')
  assert.equal(trackedRejected.length, 0, 'an explicitly rejected receipt is not registered as a managed delivery')
  assert.equal(rejectedScene.sessionController.prompts.length, 1)
  assert.equal(rejectedScene.executionStore.getById(rejectedScene.executionId).seats.at(-1).status, 'released')
  await assert.rejects(requestExecutorFix({ reviewStore: rejectedScene.reviewStore, reviewId: rejectedStart.record.id, deliveryId: 'manual-retry-after-auto-rejected', deliver: async () => { throw new Error('must not retry a round already sent automatically') } }), (error) => error.code === 'FIX_ALREADY_AUTOMATED')
  const again = await rejectedFix.trigger({ reviewId: rejectedStart.record.id, roundNumber: 1 })
  assert.equal(again.duplicate, true)
  const noQueue = await rejectedFix.processQueue()
  assert.equal(noQueue.processed, 0)
  assert.equal(rejectedScene.sessionController.prompts.length, 1)
})

test('capacity service registers an unknown review-fix session for native settlement and reconciles it without resending', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  const reviewId = started.record.id
  await scene.failRound(reviewId, '缺少失败路径')
  scene.sessionController.promptImpl = async () => { throw new Error('transport reset') }
  scene.sessionController.rows[0].running = false
  scene.sessionController.rows[0].agentAvailable = true
  const fakeAgents = { get: id => id === 'session-executor' ? { id, status: 'idle', whenIdle: async () => {} } : null }
  const fakeSubagents = { waitForTreeWork: async () => false }
  const native = () => ({ sessionController: scene.sessionController, agents: fakeAgents, subagents: fakeSubagents, jobs: {} })
  const handlers = {}
  const fakeCtx = {
    get(name) { return native()[name] },
    on(event, handler) { handlers[event] = handler },
    effect() {}, inject() {},
  }
  const service = createCapacityService(fakeCtx, {
    store: { getSpace: () => ({ id: scene.space.id, name: scene.space.name, status: 'active' }), isRemovedSpace: () => false },
    intakeStore: { listTakeovers: () => [], getTakeover: ref => ref.repoKey === scene.intake.repoKey && ref.number === scene.intake.number ? structuredClone(scene.intake) : undefined },
    executionStore: scene.executionStore,
    reviewStore: scene.reviewStore,
    worktreeStore: null,
    nativeServices: native,
  }, {
    capacity: 1,
    capacitySettingsPath: path.join(scene.root, 'state', 'capacity.json'),
    capacityDispatchOverride: async () => ({ seat: 'released' }),
    capacityResolveSpace: () => scene.space,
    lifecycleGate: { canAct: () => true },
    capacityExecutionStore: scene.executionStore,
    capacityReviewStore: scene.reviewStore,
  })
  assert.equal(typeof handlers['session/event'], 'function', 'native settlement listener is installed')
  const unknown = await service.capacityService.reviewAutoFix.trigger({ reviewId, roundNumber: 1 })
  assert.equal(unknown.unknown, true)
  assert.equal(unknown.autoFix.status, 'unknown')
  assert.equal(scene.sessionController.prompts.length, 1)
  assert.equal(service.capacityService.managedSessions.has('session-executor'), true, 'unknown delivery still registers the target for native reconciliation')
  assert.equal(scene.executionStore.getById(scene.executionId).seats.at(-1).status, 'held')
  // The original session later actually receives and handles the queued fix; its
  // native events arrive after the delivery call already returned unknown.
  const deliveryId = unknown.autoFix.deliveryId
  scene.sessionController.push('session-executor', { type: 'turn/start', data: { turn: 1 }, time: '2026-12-25T10:19:59.000Z' })
  scene.sessionController.push('session-executor', { type: 'user/message', data: { source: { rpcId: deliveryId } }, time: '2026-12-25T10:20:00.000Z' })
  scene.sessionController.push('session-executor', { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '核实并修复' }] } }, time: '2026-12-25T10:20:03.000Z' })
  scene.sessionController.push('session-executor', { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, time: '2026-12-25T10:20:05.000Z' })
  handlers['session/event']({ id: 'session-executor' })
  let reconciled = null
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const autoFix = scene.record(reviewId).rounds[0].autoFix
    const execution = scene.executionStore.getById(scene.executionId)
    if (autoFix.status === 'started' && execution.seats.at(-1).status === 'released') { reconciled = { autoFix, execution }; break }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.ok(reconciled, 'native settlement reconciles the unknown receipt and releases the fix seat')
  assert.equal(reconciled.autoFix.receivedAt, '2026-12-25T10:20:00.000Z')
  assert.equal(reconciled.autoFix.startedAt, '2026-12-25T10:20:03.000Z')
  assert.equal(reconciled.execution.deliveries.length, 1)
  assert.equal(scene.sessionController.prompts.length, 1, 'reconciliation never resends the prompt')
  const recall = planHandoffRecall({
    record: reconciled.execution, intake: scene.intake, review: scene.record(reviewId),
    evidence: { events: scene.sessionController.eventsOf('session-executor'), eventsReadable: true,
      body: '## 验收标准\n- [ ] 补充失败路径测试', headCommit: await git(scene.worktree, ['rev-parse', 'HEAD']) },
  })
  assert.equal(recall.action, 'request-requeue', recall.reason)
  assert.equal(recall.reviewFixGap.deliveryId, deliveryId)
  assert.equal(scene.sessionController.prompts.length, 1)
})

test('capacity service start drains a queued review fix before new-issue backfill can claim the free seat', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  const reviewId = started.record.id
  await scene.failRound(reviewId, '缺少失败路径')
  const otherIntake = { ...makeIntake(), id: 'intake-other', number: 136, queue: { ready: true } }
  const newIntake = { ...makeIntake(), id: 'intake-new', number: 137, queue: { ready: true }, createdAt: '2026-12-25T10:05:00.000Z' }
  const other = scene.executionStore.acquireSeat({ space: scene.space, intake: otherIntake, slot: { slotId: 'slot-other', status: 'granted', spaceId: scene.space.id, issueKey: otherIntake.repoKey + '#' + otherIntake.number } })
  const backfillCalls = []
  const fakeCtx = { get(name) { return { sessionController: scene.sessionController, agents: {}, subagents: {}, jobs: {} }[name] }, on() {}, effect() {}, inject() {} }
  const service = createCapacityService(fakeCtx, {
    store: { getSpace: () => ({ id: scene.space.id, name: scene.space.name, status: 'active' }), isRemovedSpace: () => false },
    intakeStore: {
      listTakeovers: () => [otherIntake, scene.intake, newIntake],
      getTakeover: ref => ref.repoKey === scene.intake.repoKey && ref.number === scene.intake.number ? structuredClone(scene.intake) : undefined,
    },
    executionStore: scene.executionStore,
    reviewStore: scene.reviewStore,
    worktreeStore: null,
    nativeServices: () => ({ sessionController: scene.sessionController, agents: {}, subagents: {}, jobs: {} }),
  }, {
    capacity: 1,
    capacitySettingsPath: path.join(scene.root, 'state', 'capacity.json'),
    capacityDispatchOverride: async args => { backfillCalls.push(args.intake.number); return { seat: 'released' } },
    capacityResolveSpace: () => scene.space,
    lifecycleGate: { canAct: () => true },
    capacityExecutionStore: scene.executionStore,
    capacityReviewStore: scene.reviewStore,
  })
  const queued = await service.capacityService.reviewAutoFix.trigger({ reviewId, roundNumber: 1 })
  assert.equal(queued.autoFix.status, 'queued')
  assert.equal(scene.sessionController.prompts.length, 0)
  // Restart equivalent: the blocking seat is gone before start(); the queued fix and
  // the ready new issue both want the single free seat.
  scene.executionStore.releaseSeat(other.record.id, { reason: 'settled:other-turn-ended' })
  const startedSummary = await service.capacityService.start()
  assert.equal(scene.sessionController.prompts.length, 1)
  assert.equal(scene.sessionController.prompts[0].sessionId, 'session-executor')
  assert.equal(scene.record(reviewId).rounds[0].autoFix.status, 'sent')
  assert.deepEqual(backfillCalls, [], 'the single free seat went to the queued review fix, not a new issue')
  assert.equal(startedSummary.free, 0)
})

test('full capacity queues the fix and a freed seat delivers once; formal handoff targets only the new executor', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  const reviewId = started.record.id
  await scene.failRound(reviewId, '缺少失败路径')
  // Occupy the only development seat with another issue.
  const otherIntake = { ...makeIntake(), id: 'intake-other', number: 136 }
  const other = scene.executionStore.acquireSeat({ space: scene.space, intake: otherIntake, slot: { slotId: 'slot-other', status: 'granted', spaceId: scene.space.id, issueKey: otherIntake.repoKey + '#' + otherIntake.number } })
  let freeSlots = 1
  const sessionController = scene.sessionController
  const capacity = () => freeSlots > 0 ? { allowed: true } : { allowed: false, reason: 'capacity' }
  const acquireSeat = ({ review, round }) => {
    if (freeSlots <= 0) return { granted: false, reason: 'capacity', retryable: true }
    freeSlots -= 1
    const acquiredSeat = scene.executionStore.acquireSeat({ space: { id: review.spaceId }, intake: { repoKey: review.repoKey, number: review.number }, slot: { slotId: 'review-fix-' + review.id + '-' + round.round, status: 'granted', spaceId: review.spaceId, issueKey: review.issueKey, resources: [] } })
    return { granted: true, seatId: acquiredSeat.seat.id }
  }
  freeSlots = 0
  const autoFix = scene.autoFix({ capacity, acquireSeat })
  const queued = await autoFix.trigger({ reviewId, roundNumber: 1 })
  assert.equal(queued.queued, true)
  assert.equal(queued.autoFix.reason, 'capacity')
  assert.equal(sessionController.prompts.length, 0)
  assert.equal(scene.executionStore.getById(scene.executionId).seats.at(-1).status, 'released')
  // Formal handoff while the round waits: only the new executor may receive it.
  scene.executionStore.update(scene.executionId, next => {
    next.sessions.push({ sessionId: 'session-executor-new', openedAt: '2026-12-25T10:30:00.000Z', reason: 'user-requested', replaces: 'session-executor', verifiedAt: '2026-12-25T10:30:01.000Z', workspaceId: 'ws-1' })
    next.sessionId = 'session-executor-new'
    next.status = 'settled'
  })
  freeSlots = 1
  const drained = await autoFix.processQueue()
  assert.equal(drained.results[0].sent, true)
  assert.equal(sessionController.prompts.length, 1)
  assert.equal(sessionController.prompts[0].sessionId, 'session-executor-new')
  assert.equal(sessionController.prompts.some(prompt => prompt.sessionId === 'session-executor'), false)
  const handed = scene.record(reviewId)
  assert.equal(handed.activeExecutorSessionId, 'session-executor-new')
  assert.equal(handed.executorTransfers.length, 1)
  assert.equal(handed.executorTransfers[0].fromSessionId, 'session-executor')
  assert.equal(handed.executorTransfers[0].toSessionId, 'session-executor-new')
  assert.equal(handed.rounds[0].autoFix.targetSessionId, 'session-executor-new')
  assert.equal(handed.rounds[0].fixRequest.sessionId, 'session-executor-new')
  assert.match(sessionController.prompts[0].text, /executor=session-executor-new/)
  const again = await autoFix.processQueue()
  assert.equal(again.processed, 0)
  assert.equal(sessionController.prompts.length, 1)
  assert.equal(other.seat.status, 'held')

  // The new executor commits and submits native tests; the old executor's evidence is not current.
  await commitFile(scene.worktree, 'feature.js', 'export const value = 2\n', 'fix: by successor')
  const resubmitted = await resubmitForReview({ reviewStore: scene.reviewStore, reviewId })
  assert.equal(resubmitted.round, 2)
  const successorRun = await scene.nativeRun('session-executor-new', { command: 'node --test' })
  const staleOldRun = await scene.nativeRun('session-executor', { command: 'node --test' })
  assert.equal(successorRun.sessionId, 'session-executor-new')
  const passed = await scene.submit(reviewId, { nativeTestRuns: [successorRun] })
  assert.equal(passed.round.verdict, 'pass')
  assert.equal(passed.record.status, 'passed')
  await assert.rejects(scene.failRound(reviewId, 'no more rounds'), (error) => error.code === 'REVIEW_NOT_IN_REVIEW')
  // Unverified replacement (not on registered lineage) stops instead of sending to old.
  const strangerScene = await makeScene(t)
  await commitFile(strangerScene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const strangerStart = await strangerScene.start()
  await strangerScene.failRound(strangerStart.record.id, '缺少失败路径')
  const realExecutionStore = strangerScene.executionStore
  const forgedStore = {
    ...realExecutionStore,
    getById(id) {
      const record = realExecutionStore.getById(id)
      if (record) record.sessionId = 'session-stranger'
      return record
    },
    getByIssue(repoKey, number) { return this.getById(realExecutionStore.getByIssue(repoKey, number)?.id) },
    list: () => realExecutionStore.list().map(record => ({ ...record, sessionId: record.id === strangerScene.executionId ? 'session-stranger' : record.sessionId })),
    releaseSeat: (...args) => realExecutionStore.releaseSeat(...args),
    update: (...args) => realExecutionStore.update(...args),
    acquireSeat: (...args) => realExecutionStore.acquireSeat(...args),
  }
  const stopped = await createReviewAutoFix({
    reviewStore: strangerScene.reviewStore, executionStore: forgedStore, intakeStore: strangerScene.intakeStore,
    nativeServices: () => ({ sessionController: strangerScene.sessionController }),
    canAct: () => ({ allowed: true }), capacity: () => ({ allowed: true }),
    acquireSeat: () => { throw new Error('must not acquire a seat for an unverified executor') },
  }).trigger({ reviewId: strangerStart.record.id, roundNumber: 1 })
  assert.equal(stopped.stopped, true)
  assert.equal(stopped.autoFix.reason, 'EXECUTOR_TRANSFER_UNVERIFIED')
  assert.equal(strangerScene.sessionController.prompts.length, 0)
})

test('the real capacity service queues a review fix at full capacity, delivers once when a seat frees and resumes from a pause once', t => exerciseQueuedFix(t, 'capacity'))

test('a spare seat cannot bypass a declared resource held by another ticket; retry preserves the resource', t => exerciseQueuedFix(t, 'held'))

test('a resource claimed during repair preflight is rechecked before acquiring the seat', t => exerciseQueuedFix(t, 'race'))
test('a pending reservation blocks a conflicting repair even before the competing dispatch starts', t => exerciseQueuedFix(t, 'reservation'))

async function exerciseQueuedFix(t, blocker) {
  const exclusive = blocker !== 'capacity'
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  const reviewId = started.record.id
  await scene.failRound(reviewId, '缺少失败路径')
  const otherIntake = { ...makeIntake(), id: 'intake-other', number: 136, queue: { ready: true } }
  const resource = JSON.stringify([scene.space.id, 'text-maintainer'])
  const getPlanHandoff = ({ issueKey }) => exclusive ? { issueKeys: [issueKey], plan: {
    dispatch: { started: true }, authorization: { mode: 'allowlist' },
    items: [{ key: issueKey, authorization: { authorized: true }, declarations: { resources: ['text-maintainer'] } }],
  } } : null
  const holdOther = () => scene.executionStore.acquireSeat({ space: scene.space, intake: otherIntake, slot: { slotId: 'slot-other', resources: exclusive ? [resource] : [], status: 'granted', spaceId: scene.space.id, issueKey: otherIntake.repoKey + '#' + otherIntake.number } })
  let other = blocker === 'race' || blocker === 'reservation' ? null : holdOther()
  let pending = []
  const fakeCtx = {
    get(name) { return { sessionController: scene.sessionController, agents: {}, subagents: {}, jobs: {} }[name] },
    on() {}, effect() {}, inject() {},
  }
  const settingsPath = path.join(scene.root, 'state', 'capacity.json')
  const service = createCapacityService(fakeCtx, {
    store: { getSpace: () => ({ id: scene.space.id, name: scene.space.name, status: 'active' }), isRemovedSpace: () => false },
    intakeStore: { getPlanHandoff, listTakeovers: () => blocker === 'reservation' ? [otherIntake] : [], getTakeover: ref => ref.repoKey === scene.intake.repoKey && ref.number === scene.intake.number ? structuredClone(scene.intake) : undefined },
    executionStore: scene.executionStore,
    reviewStore: scene.reviewStore,
    worktreeStore: null,
    nativeServices: () => ({ sessionController: scene.sessionController, agents: {}, subagents: {}, jobs: {} }),
  }, {
    capacity: exclusive ? 2 : 1,
    capacitySettingsPath: settingsPath,
    capacityDispatchOverride: async () => ({ seat: 'released' }),
    capacityResolveSpace: () => scene.space,
    lifecycleGate: { canAct: () => true },
    capacityExecutionStore: scene.executionStore,
    capacityReviewStore: scene.reviewStore,
  })
  assert.ok(service.capacityService?.reviewAutoFix)
  if (blocker === 'reservation') {
    pending = service.capacityBackfill.start().pending
    assert.equal(pending.length, 1)
  }
  const attempt = service.capacityService.reviewAutoFix.trigger({ reviewId, roundNumber: 1 })
  if (blocker === 'race') other = holdOther()
  const queued = await attempt
  await Promise.all(pending)
  assert.equal(queued.queued, true)
  assert.equal(queued.autoFix.reason, exclusive ? 'resource-conflict' : 'capacity')
  assert.equal(scene.sessionController.prompts.length, 0)
  assert.equal(scene.executionStore.getById(scene.executionId).seats.at(-1).status, 'released')
  // Pause while queued: a freed seat still must not send until an explicit resume.
  service.capacityService.pause()
  if (other) scene.executionStore.releaseSeat(other.record.id, { reason: 'settled:other-turn-ended' })
  await service.capacityService.tick()
  assert.equal(scene.sessionController.prompts.length, 0)
  assert.equal(scene.record(reviewId).rounds[0].autoFix.status, 'queued')
  assert.equal(scene.executionStore.getById(scene.executionId).seats.at(-1).status, 'released')
  // Resume drains the queued fix exactly once, then takes a held seat for the executor.
  await service.capacityService.resume()
  assert.equal(scene.sessionController.prompts.length, 1)
  assert.equal(scene.sessionController.prompts[0].sessionId, 'session-executor')
  const delivered = scene.record(reviewId).rounds[0].autoFix
  assert.equal(delivered.status, 'sent')
  assert.deepEqual(scene.executionStore.getById(scene.executionId).seats.at(-1).resources, exclusive ? [resource] : [])
  assert.equal(scene.executionStore.getById(scene.executionId).seats.at(-1).status, 'held')
  assert.equal(scene.executionStore.getById(scene.executionId).seats.at(-1).deliveryId, delivered.deliveryId)
  await service.capacityService.tick()
  assert.equal(scene.sessionController.prompts.length, 1)
  // A later empty slot and another tick never resend the same round.
  scene.executionStore.releaseSeat(scene.executionId, { reason: 'settled:fix-ended' })
  await service.capacityService.tick()
  assert.equal(scene.sessionController.prompts.length, 1)
  assert.equal(scene.executionStore.getById(scene.executionId).deliveries.length, 1)
}

test('native test evidence is read from the transferred current executor session, not the original one', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  const reviewId = started.record.id
  await scene.failRound(reviewId, '缺少失败路径')
  const autoFix = scene.autoFix()
  const sent = await autoFix.trigger({ reviewId, roundNumber: 1 })
  assert.equal(sent.sent, true)
  scene.executionStore.update(scene.executionId, next => {
    next.sessions.push({ sessionId: 'session-executor-new', openedAt: '2026-12-25T10:30:00.000Z', reason: 'user-requested', replaces: 'session-executor', verifiedAt: '2026-12-25T10:30:01.000Z', workspaceId: 'ws-1' })
    next.sessionId = 'session-executor-new'
    next.status = 'settled'
  })
  const transferred = scene.reviewStore.recordExecutorTransfer(reviewId, { toSessionId: 'session-executor-new', executionId: scene.executionId, lineage: ['session-executor', 'session-executor-new'] })
  assert.equal(transferred.changed, true)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 2\n', 'fix: by successor')
  await resubmitForReview({ reviewStore: scene.reviewStore, reviewId })
  const call = scene.sessionController.push('session-executor-new', { type: 'tool/call', data: { callId: 'native-call-1', turn: 'turn-1', step: 1 } })
  scene.sessionController.push('session-executor-new', { type: 'tool/result', data: { turn: 'turn-1', step: 1, message: { toolCallId: 'native-call-1', isError: false } } })
  const current = scene.record(reviewId)
  assert.equal(current.activeExecutorSessionId, 'session-executor-new')
  scene.executionStore.recordTestRun({
    executionId: scene.executionId, spaceId: scene.space.id, sessionId: 'session-executor-new', rootCallId: 'native-call-1',
    callSeq: call.seq, commandDigest: createHash('sha256').update('node --test').digest('hex'), cwd: fs.realpathSync(scene.worktree),
    head: current.currentCandidate.commit, branch: current.branch, exitCode: 0,
  })
  const native = await readReviewTestRuns({ record: current, tests: [{ command: 'node --test' }], executionStore: scene.executionStore, sessionController: scene.sessionController })
  assert.equal(native.length, 1)
  assert.equal(native[0].sessionId, 'session-executor-new')
  assert.equal(native[0].exitCode, 0)
  // Evidence claimed from the old executor is not accepted after the formal handoff.
  assert.deepEqual(await readReviewTestRuns({ record: { ...current, activeExecutorSessionId: 'session-executor', currentCandidate: { ...current.currentCandidate, ownerSessionId: 'session-executor' } }, tests: [{ command: 'node --test' }], executionStore: scene.executionStore, sessionController: scene.sessionController }), [])
})

function handoffToSuccessor(scene) {
  scene.executionStore.update(scene.executionId, next => {
    next.sessions.push({ sessionId: 'session-executor-new', openedAt: '2026-12-25T10:40:00.000Z', reason: 'user-requested', replaces: 'session-executor', verifiedAt: '2026-12-25T10:40:01.000Z', workspaceId: 'ws-1' })
    next.sessionId = 'session-executor-new'
    next.status = 'settled'
  })
}

test('late executor handoff before the delivery write requeues, releases the old seat and delivers only to the successor', async t => {
  for (const timing of ['before beforeWrite check', 'before delivery entry', 'during session reuse verification']) {
    await t.test(timing, async t2 => {
      const scene = await makeScene(t2)
      await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
      const started = await scene.start()
      const reviewId = started.record.id
      await scene.failRound(reviewId, '缺少失败路径')
      let canActCalls = 0
      let raceInjected = false
      const autoFix = scene.autoFix(timing === 'before beforeWrite check' ? {
        canAct() {
          canActCalls += 1
          // The late handoff lands after deliverReviewFix checked the old executor,
          // during the permission re-check immediately before the write.
          if (canActCalls === 2) handoffToSuccessor(scene)
          return { allowed: true }
        },
      } : timing === 'before delivery entry' ? {
        acquireSeat({ review, round }) {
          const acquiredSeat = scene.executionStore.acquireSeat({ space: { id: review.spaceId }, intake: { repoKey: review.repoKey, number: review.number }, slot: { slotId: 'review-fix-' + review.id + '-' + round.round, status: 'granted', spaceId: review.spaceId, issueKey: review.issueKey, resources: [] } })
          // The formal handoff lands while the repair seat is already held, before
          // deliverReviewFix makes its first pre-write executor check.
          if (!raceInjected) {
            raceInjected = true
            handoffToSuccessor(scene)
          }
          return { granted: true, seatId: acquiredSeat.seat.id }
        },
      } : {
        sessionReuse({ targetSessionId }) {
          return {
            action: 'continue',
            sessionId: targetSessionId,
            async verify() {
              if (!raceInjected) {
                raceInjected = true
                // The handoff lands inside the async reuse verification; returning
                // true reaches deliverReviewFix's final pre-write state re-check.
                handoffToSuccessor(scene)
              }
              return true
            },
          }
        },
      })
      const first = await autoFix.trigger({ reviewId, roundNumber: 1 })
      assert.equal(first.sent, false, timing)
      assert.equal(first.queued, true, timing)
      assert.equal(first.stopped, false, timing)
      assert.match(first.reason, /^executor-changed$|^EXECUTOR_CHANGED$|^REVIEW_FIX_STATE_CHANGED$/, timing)
      assert.equal(first.autoFix.status, 'queued', timing)
      assert.equal(scene.sessionController.prompts.length, 0, 'the old executor receives zero delivery')
      let execution = scene.executionStore.getById(scene.executionId)
      assert.equal(execution.deliveries.length, 0, 'no delivery was recorded before the write')
      assert.equal(execution.seats.at(-1).status, 'released', 'the unbound repair seat is released for the next attempt')
      assert.equal((scene.record(reviewId).executorTransfers ?? []).length, 0, 'the late handoff is verified on the next attempt')

      const drained = await autoFix.processQueue()
      assert.equal(drained.results[0].sent, true, timing)
      assert.equal(scene.sessionController.prompts.length, 1, timing)
      assert.equal(scene.sessionController.prompts[0].sessionId, 'session-executor-new', timing)
      assert.equal(scene.sessionController.prompts.some(prompt => prompt.sessionId === 'session-executor'), false, timing)
      execution = scene.executionStore.getById(scene.executionId)
      assert.deepEqual(execution.deliveries.map(delivery => delivery.sessionId), ['session-executor-new'])
      assert.equal(execution.seats.at(-1).status, 'held')
      assert.equal(execution.seats.at(-1).deliveryId, first.autoFix.deliveryId)
      const handed = scene.record(reviewId)
      assert.equal(handed.activeExecutorSessionId, 'session-executor-new')
      assert.equal(handed.executorTransfers.length, 1)
      assert.equal(handed.rounds[0].autoFix.targetSessionId, 'session-executor-new')
      assert.equal(handed.rounds[0].fixRequest.sessionId, 'session-executor-new')
      const repeated = await autoFix.processQueue()
      assert.equal(repeated.processed, 0)
      assert.equal(scene.sessionController.prompts.length, 1, 'the successor receives the stable delivery exactly once')
    })
  }
})

test('session-reuse-unsafe before write requeues and rechecks permission, capacity and seat before the current executor receives it once', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  const reviewId = started.record.id
  await scene.failRound(reviewId, '缺少失败路径')
  let allowed = true
  let room = true
  let verifySafe = false
  let reusePlans = 0
  let verifyCalls = 0
  const autoFix = scene.autoFix({
    canAct: () => allowed ? { allowed: true } : { allowed: false, paused: true, reason: 'capacity-paused' },
    capacity: () => room ? { allowed: true } : { allowed: false, reason: 'capacity' },
    sessionReuse({ targetSessionId }) {
      reusePlans += 1
      return {
        action: 'continue',
        sessionId: targetSessionId,
        async verify() {
          verifyCalls += 1
          return verifySafe
        },
      }
    },
  })
  const first = await autoFix.trigger({ reviewId, roundNumber: 1 })
  assert.equal(first.sent, false)
  assert.equal(first.queued, true)
  assert.equal(first.stopped, false)
  assert.equal(first.reason, 'session-reuse-unsafe')
  assert.equal(first.autoFix.status, 'queued')
  assert.equal(first.autoFix.reason, 'session-reuse-unsafe')
  assert.equal(reusePlans, 1)
  assert.equal(verifyCalls, 1)
  assert.equal(scene.sessionController.prompts.length, 0)
  assert.equal(scene.executionStore.getById(scene.executionId).deliveries.length, 0)
  assert.equal(scene.executionStore.getById(scene.executionId).seats.at(-1).status, 'released')

  verifySafe = true
  allowed = false
  const paused = await autoFix.processQueue()
  assert.equal(paused.results[0].queued, true)
  assert.equal(paused.results[0].autoFix.status, 'queued')
  assert.equal(paused.results[0].reason, 'capacity-paused')
  assert.equal(scene.sessionController.prompts.length, 0, 'a queued race retry obeys a pause')
  assert.equal(reusePlans, 1, 'paused retry does not plan or touch the native session')
  assert.equal(scene.executionStore.getById(scene.executionId).seats.at(-1).status, 'released')

  allowed = true
  room = false
  const full = await autoFix.processQueue()
  assert.equal(full.results[0].queued, true)
  assert.equal(full.results[0].autoFix.status, 'queued')
  assert.equal(full.results[0].reason, 'capacity')
  assert.equal(scene.sessionController.prompts.length, 0, 'a queued race retry obeys capacity')
  assert.equal(reusePlans, 1, 'full capacity retry does not plan or touch the native session')
  assert.equal(scene.executionStore.getById(scene.executionId).seats.at(-1).status, 'released')

  room = true
  scene.executionStore.acquireSeat({ space: { id: scene.space.id }, intake: { repoKey: scene.intake.repoKey, number: scene.intake.number }, slot: { slotId: 'other-work', status: 'granted', spaceId: scene.space.id, issueKey: scene.intake.repoKey + '#' + scene.intake.number, resources: [] } })
  const heldByOther = await autoFix.processQueue()
  assert.equal(heldByOther.results[0].queued, true)
  assert.equal(heldByOther.results[0].autoFix.status, 'queued')
  assert.equal(heldByOther.results[0].reason, 'seat-held')
  assert.equal(scene.sessionController.prompts.length, 0, 'a queued race retry never steals a held seat')
  assert.equal(reusePlans, 1, 'seat-held retry does not plan or touch the native session')
  assert.equal(scene.executionStore.getById(scene.executionId).seats.at(-1).deliveryId, null)
  scene.executionStore.releaseSeat(scene.executionId, { reason: 'other-work-finished' })

  const delivered = await autoFix.processQueue()
  assert.equal(delivered.results[0].sent, true)
  assert.equal(reusePlans, 2, 'the retry plans reuse again')
  assert.equal(verifyCalls, 2, 'the retry re-verifies session reuse before writing')
  assert.equal(scene.sessionController.prompts.length, 1)
  assert.equal(scene.sessionController.prompts[0].sessionId, 'session-executor')
  const execution = scene.executionStore.getById(scene.executionId)
  const autoFixRecord = scene.record(reviewId).rounds[0].autoFix
  assert.equal(autoFixRecord.status, 'sent')
  assert.equal(execution.deliveries.length, 1)
  assert.equal(execution.seats.at(-1).status, 'held')
  assert.equal(execution.seats.at(-1).deliveryId, autoFixRecord.deliveryId)
  const repeated = await autoFix.processQueue()
  assert.equal(repeated.processed, 0)
  assert.equal(scene.sessionController.prompts.length, 1)
})

test('revoking start during the last asynchronous reuse check prevents delivery', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  const reviewId = started.record.id
  await scene.failRound(reviewId, '缺少失败路径')
  const autoFix = scene.autoFix({
    sessionReuse({ targetSessionId }) {
      return { action: 'continue', sessionId: targetSessionId, async verify() { scene.intake.startIntent.requested = false; return true } }
    },
  })
  const result = await autoFix.trigger({ reviewId, roundNumber: 1 })
  assert.equal(scene.sessionController.prompts.length, 0)
  assert.equal(result.reason, 'unauthorized')
  assert.equal(result.stopped, true)
  const current = scene.executionStore.getById(scene.executionId)
  assert.equal(current.deliveries.length, 0)
  assert.equal(current.seats.at(-1).status, 'released')
})

test('a queued pre-write race rechecks intake authorization before any delivery', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  const reviewId = started.record.id
  await scene.failRound(reviewId, '缺少失败路径')
  let reusePlans = 0
  const autoFix = scene.autoFix({
    sessionReuse({ targetSessionId }) {
      reusePlans += 1
      return { action: 'continue', sessionId: targetSessionId, async verify() { return false } }
    },
  })
  const first = await autoFix.trigger({ reviewId, roundNumber: 1 })
  assert.equal(first.queued, true)
  assert.equal(first.autoFix.status, 'queued')
  assert.equal(first.reason, 'session-reuse-unsafe')
  assert.equal(scene.sessionController.prompts.length, 0)
  assert.equal(scene.executionStore.getById(scene.executionId).seats.at(-1).status, 'released')

  scene.intake.startIntent.requested = false
  const denied = await autoFix.processQueue()
  assert.equal(denied.results[0].stopped, true)
  assert.equal(denied.results[0].queued, undefined)
  assert.equal(denied.results[0].reason, 'unauthorized')
  assert.equal(denied.results[0].autoFix.status, 'stopped')
  assert.equal(scene.sessionController.prompts.length, 0, 'revoked intake authorization blocks the retry')
  assert.equal(reusePlans, 1, 'unauthorized retry never plans reuse or touches the native session')
  assert.equal(scene.executionStore.getById(scene.executionId).deliveries.length, 0)
  const repeated = await autoFix.processQueue()
  assert.equal(repeated.processed, 0)
  assert.equal(scene.sessionController.prompts.length, 0)
})
