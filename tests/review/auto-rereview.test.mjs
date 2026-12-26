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
import { startIndependentReview, submitReviewRound, resubmitForReview, readReviewTestRuns, deliverReviewBriefing } from '../../plugin/dsh-ghost-hive/lib/review.js'
import { createReviewAutoFix } from '../../plugin/dsh-ghost-hive/lib/review/auto-fix.js'
import { createReviewAutoRereview } from '../../plugin/dsh-ghost-hive/lib/review/auto-rereview.js'

const execFileAsync = promisify(execFile)
const BRANCH = 'issue/207-auto-rereview'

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
    repoKey: 'github.com/acme-org/service', host: 'github.com', owner: 'acme-org', repo: 'service', number: 207,
    url: 'https://github.com/acme-org/service/issues/207', title: 'M4 automatic re-review after committed fix', issueState: 'OPEN',
    takeover: { state: 'taken-over', takenOverAt: '2026-12-26T00:00:00.000Z', sessionId: 'session-main-1', model: null },
    startIntent: { requested: true, requestedAt: '2026-12-26T00:00:01.000Z', sessionId: 'session-main-1', model: null },
    activity: [], createdAt: '2026-12-26T00:00:00.000Z', updatedAt: '2026-12-26T00:00:01.000Z',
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
  let counter = 0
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
      counter += 1
      const next = { seq: (list.at(-1)?.seq ?? 0) + 1, time: `2026-12-26T00:00:${String(counter).padStart(2, '0')}.000Z`, ...event }
      list.push(next)
      eventsBySession.set(sessionId, list)
      return next
    },
  }
  return controller
}

async function makeScene(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-review-rereview-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const repo = path.join(root, 'checkout')
  fs.mkdirSync(repo)
  await git(repo, ['init', '-b', 'main'])
  await git(repo, ['config', 'user.email', 'hive@example.test'])
  await git(repo, ['config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), '# review rereview fixture\n')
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
    next.sessions = [{ sessionId: 'session-executor', openedAt: '2026-12-26T00:01:00.000Z', reason: 'initial', replaces: null, verifiedAt: '2026-12-26T00:01:01.000Z', workspaceId: 'ws-1' }]
  })
  executionStore.releaseSeat(executionId, { reason: 'settled:latest-root-turn-ended' })
  const reviewStore = openReviewStore(path.join(root, 'state', 'reviews.json'))
  const reviewer = { sessionId: 'session-reviewer' }
  const sessionController = makeNativeController()
  const intakeStore = {
    list: [intake],
    getTakeover(ref) { return ref.repoKey === intake.repoKey && ref.number === intake.number ? structuredClone(this.list[0]) : undefined },
  }
  const requirements = {
    source: 'https://github.com/acme-org/service/issues/207',
    title: 'M4 automatic re-review after committed fix',
    body: '执行者提交修复新候选后自动推进真实复审回合，向审查者送达变更与受影响证据。',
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
    autoRereview(extra = {}) {
      return createReviewAutoRereview({
        reviewStore, executionStore, intakeStore,
        nativeServices: () => ({ sessionController }),
        canAct: extra.canAct ?? (() => ({ allowed: true })),
        ...extra,
      })
    },
    record(reviewId) { return reviewStore.getById(reviewId) },
  }
  return scene
}

test('a committed fix from the current executor advances one real re-review round with change and affected evidence, and duplicates never add a round', async (t) => {
  const scene = await makeScene(t)
  const firstCommit = await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  const reviewId = started.record.id
  await scene.failRound(reviewId, '缺少失败路径')
  const fixed = await scene.autoFix().trigger({ reviewId, roundNumber: 1 })
  assert.equal(fixed.sent, true)
  assert.equal(scene.sessionController.prompts.length, 1)
  const rereview = scene.autoRereview()

  const unchanged = await rereview.processPending()
  assert.equal(unchanged.results[0].outcome, 'skipped')
  assert.equal(unchanged.results[0].reason, 'no-new-commit')
  assert.equal(scene.record(reviewId).status, 'fix-requested')
  assert.equal(scene.record(reviewId).rounds.length, 1)
  assert.equal(scene.sessionController.prompts.length, 1)

  const fixCommit = await commitFile(scene.worktree, 'feature.js', 'export const value = 2\n', 'fix: cover failure path')
  scene.executionStore.releaseSeat(scene.executionId, { reason: 'settled:fix-turn-ended' })
  const advanced = await rereview.processPending()
  const result = advanced.results[0]
  assert.equal(result.outcome, 'advanced')
  assert.equal(result.round, 2)
  assert.equal(result.candidateCommit, fixCommit)
  const record = scene.record(reviewId)
  assert.equal(record.status, 'in-review')
  assert.equal(record.rounds.length, 1)
  assert.equal(record.currentCandidate.round, 2)
  assert.equal(record.currentCandidate.commit, fixCommit)
  assert.equal(record.currentCandidate.ownerSessionId, 'session-executor')
  assert.equal(record.manualChanges.at(-1).effect, 'round-advance')
  assert.equal(record.manualChanges.at(-1).fromCommit, firstCommit)
  assert.equal(record.manualChanges.at(-1).toCommit, fixCommit)
  assert.ok(record.manualChanges.at(-1).files.includes('feature.js'))
  assert.equal(record.briefings.at(-1).round, 2)
  assert.equal(record.briefings.at(-1).commit, fixCommit)
  assert.ok(['accepted', 'observed'].includes(record.briefings.at(-1).outcome))

  assert.equal(scene.sessionController.prompts.length, 2)
  const briefing = scene.sessionController.prompts[1]
  assert.equal(briefing.sessionId, 'session-reviewer')
  assert.equal(briefing.deliveryId, 'hive-review-' + reviewId + '-2-' + fixCommit)
  assert.match(briefing.text, /第 2 轮/)
  assert.match(briefing.text, /复审/)
  assert.ok(briefing.text.includes(fixCommit))
  assert.ok(briefing.text.includes(firstCommit))
  assert.match(briefing.text, /feature\.js/)
  assert.match(briefing.text, /缺少失败路径/)
  assert.match(briefing.text, /失效测试/)
  assert.match(briefing.text, /node --test/)
  assert.match(briefing.text, /session-executor/)
  assert.match(briefing.text, /原始需求|审查验收要求/)

  // Repeated trigger/tick sees the settled briefing and changes nothing.
  const duplicate = await rereview.processPending()
  assert.equal(duplicate.results[0].outcome, 'duplicate')
  assert.equal(duplicate.results[0].reason, 'briefing-settled')
  assert.equal(scene.record(reviewId).rounds.length, 1)
  assert.equal(scene.record(reviewId).currentCandidate.round, 2)
  assert.equal(scene.sessionController.prompts.length, 2)

  // A duplicate briefing receipt is returned from the ledger without another native send.
  const repeated = await deliverReviewBriefing({
    reviewStore: scene.reviewStore, reviewId,
    deliver: async () => { throw new Error('an already-settled briefing must not be sent again') },
  })
  assert.equal(repeated.outcome, record.briefings.at(-1).outcome)
  assert.equal(scene.sessionController.prompts.length, 2)
})

test('dirty, wrong-branch, rewritten, unchanged and reused candidates never advance; only a clean forward commit does', async (t) => {
  const scene = await makeScene(t)
  const firstCommit = await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  const reviewId = started.record.id
  await scene.failRound(reviewId, '缺少失败路径')
  assert.equal((await scene.autoFix().trigger({ reviewId, roundNumber: 1 })).sent, true)
  const rereview = scene.autoRereview()

  fs.writeFileSync(path.join(scene.worktree, 'feature.js'), 'export const value = 2\n')
  let result = (await rereview.processPending()).results[0]
  assert.equal(result.outcome, 'skipped')
  assert.equal(result.reason, 'worktree-dirty')
  assert.equal(scene.record(reviewId).status, 'fix-requested')
  assert.equal(scene.record(reviewId).currentCandidate.round, 1)
  fs.writeFileSync(path.join(scene.worktree, 'feature.js'), 'export const value = 1\n')

  await git(scene.worktree, ['checkout', '-b', 'other-branch'])
  result = (await rereview.processPending()).results[0]
  assert.equal(result.outcome, 'refused')
  assert.equal(result.reason, 'branch-mismatch')
  assert.equal(scene.record(reviewId).status, 'fix-requested')
  await git(scene.worktree, ['checkout', BRANCH])

  await git(scene.worktree, ['reset', '--hard', scene.base])
  const rewritten = await commitFile(scene.worktree, 'feature.js', 'export const value = 9\n', 'fix: rewritten history')
  assert.notEqual(rewritten, firstCommit)
  result = (await rereview.processPending()).results[0]
  assert.equal(result.outcome, 'refused')
  assert.equal(result.reason, 'candidate-not-descendant')
  let record = scene.record(reviewId)
  assert.equal(record.status, 'fix-requested')
  assert.equal(record.rounds.length, 1)
  assert.equal(record.currentCandidate.round, 1)
  assert.equal(scene.sessionController.prompts.length, 1)

  await git(scene.worktree, ['reset', '--hard', firstCommit])
  const fixCommit = await commitFile(scene.worktree, 'feature.js', 'export const value = 2\n', 'fix: cover failure path')
  scene.executionStore.releaseSeat(scene.executionId, { reason: 'settled:fix-turn-ended' })
  result = (await rereview.processPending()).results[0]
  assert.equal(result.outcome, 'advanced')
  assert.equal(result.round, 2)
  record = scene.record(reviewId)
  assert.equal(record.status, 'in-review')
  assert.equal(record.currentCandidate.commit, fixCommit)
  assert.equal(scene.sessionController.prompts.length, 2)

  // Round two fails: resetting the branch back to a previously reviewed candidate is never accepted as a new round.
  await scene.failRound(reviewId, '仍然缺少失败路径')
  assert.equal((await scene.autoFix().trigger({ reviewId, roundNumber: 2 })).sent, true)
  await git(scene.worktree, ['reset', '--hard', firstCommit])
  result = (await rereview.processPending()).results[0]
  assert.equal(result.outcome, 'refused')
  assert.equal(result.reason, 'candidate-reused')
  record = scene.record(reviewId)
  assert.equal(record.status, 'fix-requested')
  assert.equal(record.rounds.length, 2)
  assert.equal(record.currentCandidate.round, 2)
  assert.equal(scene.sessionController.prompts.length, 3)
})

test('the repair-round limit stops auto-fix and auto-rereview while preserving the adjudication limit', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 0\n', 'feat: candidate')
  const started = await scene.start()
  const reviewId = started.record.id
  const autoFix = scene.autoFix()
  const rereview = scene.autoRereview()
  for (let round = 1; round <= MAX_REVIEW_ROUNDS; round += 1) {
    await scene.failRound(reviewId, '第 ' + round + ' 次审查仍有需求遗漏', { tests: [] })
    const auto = await autoFix.trigger({ reviewId, roundNumber: round })
    if (round < MAX_REVIEW_ROUNDS) {
      assert.equal(auto.sent, true)
      await commitFile(scene.worktree, 'feature.js', 'export const value = ' + round + '\n', 'fix: round ' + round)
      scene.executionStore.releaseSeat(scene.executionId, { reason: 'settled:fix-turn-ended' })
      const advanced = await rereview.processPending()
      assert.equal(advanced.results[0].outcome, 'advanced')
      assert.equal(scene.record(reviewId).currentCandidate.round, round + 1)
    } else {
      assert.equal(auto.stopped, true)
      assert.equal(auto.autoFix.status, 'stopped')
      assert.equal(auto.autoFix.reason, 'rounds-exhausted')
    }
  }
  let record = scene.record(reviewId)
  assert.equal(record.status, 'adjudication-required')
  assert.equal(record.rounds.length, MAX_REVIEW_ROUNDS)
  assert.equal(record.currentCandidate.round, MAX_REVIEW_ROUNDS)
  const promptsAtStop = scene.sessionController.prompts.length
  // 3 fix instructions (initial + 2 repair reminders) and 3 re-review briefings (rounds 2..4); the 4th failure sends no fix.
  assert.equal(promptsAtStop, 2 * (MAX_REVIEW_ROUNDS - 1))
  // A later executor commit after the limit is never advanced, briefed or re-sent.
  await commitFile(scene.worktree, 'feature.js', 'export const value = 99\n', 'fix: too late')
  const afterLimit = await rereview.processPending()
  assert.equal(afterLimit.results[0].outcome, 'stopped')
  assert.equal(afterLimit.results[0].reason, 'adjudication-required')
  record = scene.record(reviewId)
  assert.equal(record.status, 'adjudication-required')
  assert.equal(record.rounds.length, MAX_REVIEW_ROUNDS)
  assert.equal(record.currentCandidate.round, MAX_REVIEW_ROUNDS)
  assert.equal(scene.sessionController.prompts.length, promptsAtStop)
  await assert.rejects(resubmitForReview({ reviewStore: scene.reviewStore, reviewId, actorSessionId: 'session-executor' }), (error) => error.code === 'REVIEW_NOT_AWAITING_FIX')
})

test('a formal executor handoff sends the fix to the new executor, accepts its committed fix and test evidence, and refuses the old executor', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  const reviewId = started.record.id
  await scene.failRound(reviewId, '缺少失败路径')
  await scene.autoFix().trigger({ reviewId, roundNumber: 1 })
  assert.equal(scene.sessionController.prompts[0].sessionId, 'session-executor')

  // Formal handoff recorded by the execution ledger (#177): new session is the last verified executor.
  scene.executionStore.update(scene.executionId, next => {
    next.originalSessionId = 'session-executor'
    next.sessionId = 'session-executor-new'
    next.sessions.push({ sessionId: 'session-executor-new', openedAt: '2026-12-26T00:10:00.000Z', reason: 'user-requested', replaces: 'session-executor', verifiedAt: '2026-12-26T00:10:01.000Z', workspaceId: 'ws-1' })
  })

  // Old executor's submission is refused before any new round or briefing exists.
  await assert.rejects(resubmitForReview({ reviewStore: scene.reviewStore, reviewId, executionStore: scene.executionStore, actorSessionId: 'session-executor' }), (error) => error.code === 'REVIEW_EXECUTOR_MISMATCH')
  let record = scene.record(reviewId)
  assert.equal(record.status, 'fix-requested')
  assert.equal(record.rounds.length, 1)
  assert.equal(record.executorTransfers, undefined, 'old executor refusal records no handoff mutation')

  const fixCommit = await commitFile(scene.worktree, 'feature.js', 'export const value = 2\n', 'fix: new executor repairs')
  scene.executionStore.releaseSeat(scene.executionId, { reason: 'settled:fix-turn-ended' })
  await scene.autoFix().trigger({ reviewId, roundNumber: 1 })
  record = scene.record(reviewId)
  // The true auto path: auto-rereview records the same verified formal transfer and continues the round as the current executor.
  const rereview = scene.autoRereview()
  const advanced = await rereview.processPending()
  assert.equal(advanced.results[0].outcome, 'advanced')
  record = scene.record(reviewId)
  assert.equal(record.activeExecutorSessionId, 'session-executor-new')
  assert.equal(record.executorTransfers.length, 1)
  assert.equal(record.currentCandidate.round, 2)
  assert.equal(record.currentCandidate.commit, fixCommit)
  assert.equal(record.currentCandidate.ownerSessionId, 'session-executor-new')
  const briefing = scene.sessionController.prompts.at(-1)
  assert.equal(briefing.sessionId, 'session-reviewer')
  assert.match(briefing.text, /session-executor-new/)
  assert.match(briefing.text, /只接受该会话|当前候选执行会话/)

  // The reviewer only gets the NEW executor's real native test run at the new candidate.
  const call = scene.sessionController.push('session-executor-new', { type: 'tool/call', data: { callId: 'call-new', turn: 'turn-new', step: 1, name: 'bash' } })
  scene.sessionController.push('session-executor-new', { type: 'tool/result', data: { turn: 'turn-new', step: 1, message: { toolCallId: 'call-new', isError: false } } })
  scene.executionStore.recordTestRun({
    executionId: scene.executionId, spaceId: record.spaceId, sessionId: 'session-executor-new', rootCallId: 'call-new', callSeq: call.seq,
    commandDigest: createHash('sha256').update('node --test').digest('hex'), cwd: fs.realpathSync(scene.worktree), head: fixCommit, branch: BRANCH, exitCode: 0,
  })
  // #177 persisted field shape is also honoured: the candidate owner decides whose run counts.
  const owned = { ...record, executorSessionId: 'session-executor-new', activeExecutorSessionId: undefined, currentCandidate: { ...record.currentCandidate, ownerSessionId: 'session-executor-new' } }
  const runsNew = await readReviewTestRuns({ record: owned, tests: [{ command: 'node --test' }], executionStore: scene.executionStore, sessionController: scene.sessionController, signal: new AbortController().signal })
  assert.equal(runsNew.length, 1)
  assert.equal(runsNew[0].sessionId, 'session-executor-new')
  // Old executor's session is never consulted for the new candidate's evidence.
  const foreign = await readReviewTestRuns({ record: { ...owned, currentCandidate: { ...owned.currentCandidate, ownerSessionId: 'session-executor' } }, tests: [{ command: 'node --test' }], executionStore: scene.executionStore, sessionController: scene.sessionController, signal: new AbortController().signal })
  assert.equal(foreign.length, 0)

  // Reviewer's pass is bound to the new executor's actual native run (not an old-session declaration).
  const passed = await submitReviewRound({
    reviewStore: scene.reviewStore, reviewId, reviewerSessionId: 'session-reviewer',
    axes: completedAxes(), findings: [], tests: [{ command: 'node --test' }], nativeTestRuns: runsNew,
  })
  assert.equal(passed.round.verdict, 'pass')
  assert.equal(passed.round.tests[0].native.sessionId, 'session-executor-new')
  assert.equal(scene.record(reviewId).status, 'passed')
  await assert.rejects(resubmitForReview({ reviewStore: scene.reviewStore, reviewId, actorSessionId: 'session-executor' }), (error) => error.code === 'REVIEW_NOT_AWAITING_FIX' || error.code === 'REVIEW_EXECUTOR_MISMATCH')
})

test('space active/lifecycle gate and unauthorized intake stop auto-rereview before any round or briefing', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  const reviewId = started.record.id
  await scene.failRound(reviewId, '缺少失败路径')
  assert.equal((await scene.autoFix().trigger({ reviewId, roundNumber: 1 })).sent, true)
  const fixCommit = await commitFile(scene.worktree, 'feature.js', 'export const value = 2\n', 'fix: cover failure path')
  scene.executionStore.releaseSeat(scene.executionId, { reason: 'settled:fix-turn-ended' })

  let allowed = { allowed: false, paused: true, reason: 'space-paused' }
  const rereview = scene.autoRereview({ canAct: () => allowed })
  let result = (await rereview.processPending()).results[0]
  assert.equal(result.outcome, 'paused')
  assert.equal(result.reason, 'space-paused')
  let record = scene.record(reviewId)
  assert.equal(record.status, 'fix-requested')
  assert.equal(record.rounds.length, 1)
  assert.equal(record.currentCandidate.commit, started.record.currentCandidate.commit)
  assert.equal(scene.sessionController.prompts.length, 1)

  allowed = { allowed: false, paused: false, reason: 'hive-disabled' }
  result = (await rereview.processPending()).results[0]
  assert.equal(result.outcome, 'refused')
  assert.equal(result.reason, 'hive-disabled')
  assert.equal(scene.record(reviewId).status, 'fix-requested')
  assert.equal(scene.sessionController.prompts.length, 1)

  allowed = { allowed: true }
  scene.intakeStore.list[0].startIntent.requested = false
  result = (await rereview.processPending()).results[0]
  assert.equal(result.outcome, 'refused')
  assert.equal(result.reason, 'unauthorized')
  record = scene.record(reviewId)
  assert.equal(record.status, 'fix-requested')
  assert.equal(record.currentCandidate.round, 1)
  assert.equal(scene.sessionController.prompts.length, 1)

  scene.intakeStore.list[0].startIntent.requested = true
  result = (await rereview.processPending()).results[0]
  assert.equal(result.outcome, 'advanced')
  assert.equal(result.candidateCommit, fixCommit)
  assert.equal(scene.record(reviewId).currentCandidate.round, 2)
  assert.equal(scene.sessionController.prompts.length, 2)
})

test('auto-rereview waits until the current executor round is settled, then advances after seat release', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  const reviewId = started.record.id
  await scene.failRound(reviewId, '缺少失败路径')
  assert.equal((await scene.autoFix().trigger({ reviewId, roundNumber: 1 })).sent, true)
  const rereview = scene.autoRereview()
  const fixCommit = await commitFile(scene.worktree, 'feature.js', 'export const value = 2\n', 'fix: wip still running')
  // The fix prompt holds the executor seat while the executor is still active.
  scene.executionStore.update(scene.executionId, next => { next.status = 'active' })
  assert.equal(scene.executionStore.getById(scene.executionId).seats.at(-1).status, 'held')

  let result = (await rereview.processPending()).results[0]
  assert.equal(result.outcome, 'skipped')
  assert.equal(result.reason, 'executor-not-settled')
  let record = scene.record(reviewId)
  assert.equal(record.status, 'fix-requested')
  assert.equal(record.rounds.length, 1)
  assert.equal(record.currentCandidate.round, 1)
  assert.equal(record.briefings?.length ?? 0, 0)
  assert.equal(scene.sessionController.prompts.length, 1)

  // A released seat while the execution record is still active is not settled either.
  scene.executionStore.releaseSeat(scene.executionId, { reason: 'settled:fix-turn-ended' })
  result = (await rereview.processPending()).results[0]
  assert.equal(result.outcome, 'skipped')
  assert.equal(result.reason, 'executor-not-settled')
  record = scene.record(reviewId)
  assert.equal(record.status, 'fix-requested')
  assert.equal(record.currentCandidate.round, 1)
  assert.equal(scene.sessionController.prompts.length, 1)

  // Once the execution record is settled as well, the new candidate advances exactly once.
  scene.executionStore.update(scene.executionId, next => { next.status = 'settled' })
  result = (await rereview.processPending()).results[0]
  assert.equal(result.outcome, 'advanced')
  assert.equal(result.round, 2)
  record = scene.record(reviewId)
  assert.equal(record.status, 'in-review')
  assert.equal(record.currentCandidate.round, 2)
  assert.equal(record.currentCandidate.commit, fixCommit)
  assert.equal(scene.sessionController.prompts.length, 2)
})

test('manual gate, autoResendBlocked and terminal execution states stop auto-rereview with zero advance or briefing', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  const reviewId = started.record.id
  await scene.failRound(reviewId, '缺少失败路径')
  assert.equal((await scene.autoFix().trigger({ reviewId, roundNumber: 1 })).sent, true)
  const rereview = scene.autoRereview()
  const fixCommit = await commitFile(scene.worktree, 'feature.js', 'export const value = 2\n', 'fix: cover failure path')
  scene.executionStore.releaseSeat(scene.executionId, { reason: 'settled:fix-turn-ended' })
  scene.executionStore.update(scene.executionId, next => { next.status = 'settled' })

  const assertBlocked = (label) => {
    const record = scene.record(reviewId)
    assert.equal(record.status, 'fix-requested', label)
    assert.equal(record.rounds.length, 1, label)
    assert.equal(record.currentCandidate.commit, started.record.currentCandidate.commit, label)
    assert.equal(record.currentCandidate.round, 1, label)
    assert.equal(scene.sessionController.prompts.length, 1, label)
  }

  scene.executionStore.update(scene.executionId, next => { next.manualGate = { active: true, reason: 'user-stopped', at: '2026-12-26T01:00:00.000Z' } })
  let result = (await rereview.processPending()).results[0]
  assert.equal(result.outcome, 'skipped')
  assert.equal(result.reason, 'manual-gate')
  assertBlocked('manual gate')

  scene.executionStore.update(scene.executionId, next => { next.manualGate = { active: false, reason: 'cleared', at: '2026-12-26T01:01:00.000Z' }; next.autoResendBlocked = true })
  result = (await rereview.processPending()).results[0]
  assert.equal(result.outcome, 'skipped')
  assert.equal(result.reason, 'auto-resend-blocked')
  assertBlocked('auto resend blocked')

  scene.executionStore.update(scene.executionId, next => { next.autoResendBlocked = false; next.status = 'failed' })
  result = (await rereview.processPending()).results[0]
  assert.equal(result.outcome, 'skipped')
  assert.equal(result.reason, 'executor-failed')
  assertBlocked('executor failed')

  scene.executionStore.update(scene.executionId, next => { next.status = 'settled'; next.manualGate = null })
  result = (await rereview.processPending()).results[0]
  assert.equal(result.outcome, 'advanced')
  assert.equal(result.candidateCommit, fixCommit)
  assert.equal(scene.record(reviewId).currentCandidate.round, 2)
  assert.equal(scene.sessionController.prompts.length, 2)
})

test('auto-rereview refuses a reviewer that is a child or subagent of the new executor after formal handoff', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  const reviewId = started.record.id
  await scene.failRound(reviewId, '缺少失败路径')
  assert.equal((await scene.autoFix().trigger({ reviewId, roundNumber: 1 })).sent, true)

  // The original reviewer becomes a child/subagent of the new executor after the handoff.
  scene.sessionController.rows.find(row => row.sessionId === 'session-reviewer').parentSessionId = 'session-executor-new'
  scene.executionStore.update(scene.executionId, next => {
    next.sessionId = 'session-executor-new'
    next.sessions.push({ sessionId: 'session-executor-new', openedAt: '2026-12-26T00:10:00.000Z', reason: 'user-requested', replaces: 'session-executor', verifiedAt: '2026-12-26T00:10:01.000Z', workspaceId: 'ws-1' })
  })
  await commitFile(scene.worktree, 'feature.js', 'export const value = 2\n', 'fix: new executor repairs')
  scene.executionStore.releaseSeat(scene.executionId, { reason: 'settled:fix-turn-ended' })
  scene.executionStore.update(scene.executionId, next => { next.status = 'settled' })

  const result = (await scene.autoRereview().processPending()).results[0]
  assert.equal(result.outcome, 'refused')
  assert.equal(result.reason, 'REVIEWER_NOT_INDEPENDENT')
  const record = scene.record(reviewId)
  assert.equal(record.status, 'fix-requested')
  assert.equal(record.rounds.length, 1)
  assert.equal(record.currentCandidate.round, 1)
  assert.equal(scene.sessionController.prompts.length, 1)
})

test('auto-rereview refuses a reviewer that is an ancestor of the new executor after formal handoff', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  const reviewId = started.record.id
  await scene.failRound(reviewId, '缺少失败路径')
  assert.equal((await scene.autoFix().trigger({ reviewId, roundNumber: 1 })).sent, true)

  // The new executor is a child of the original reviewer.
  scene.sessionController.rows.find(row => row.sessionId === 'session-executor-new').parentSessionId = 'session-reviewer'
  scene.executionStore.update(scene.executionId, next => {
    next.sessionId = 'session-executor-new'
    next.sessions.push({ sessionId: 'session-executor-new', openedAt: '2026-12-26T00:10:00.000Z', reason: 'user-requested', replaces: 'session-executor', verifiedAt: '2026-12-26T00:10:01.000Z', workspaceId: 'ws-1' })
  })
  await commitFile(scene.worktree, 'feature.js', 'export const value = 2\n', 'fix: new executor repairs')
  scene.executionStore.releaseSeat(scene.executionId, { reason: 'settled:fix-turn-ended' })
  scene.executionStore.update(scene.executionId, next => { next.status = 'settled' })

  const result = (await scene.autoRereview().processPending()).results[0]
  assert.equal(result.outcome, 'refused')
  assert.equal(result.reason, 'REVIEWER_NOT_INDEPENDENT')
  const record = scene.record(reviewId)
  assert.equal(record.status, 'fix-requested')
  assert.equal(record.rounds.length, 1)
  assert.equal(record.currentCandidate.round, 1)
  assert.equal(scene.sessionController.prompts.length, 1)
})

test('auto-rereview conservatively refuses when host lineage cannot verify the current executor', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  const reviewId = started.record.id
  await scene.failRound(reviewId, '缺少失败路径')
  assert.equal((await scene.autoFix().trigger({ reviewId, roundNumber: 1 })).sent, true)

  scene.executionStore.update(scene.executionId, next => {
    next.sessionId = 'session-executor-new'
    next.sessions.push({ sessionId: 'session-executor-new', openedAt: '2026-12-26T00:10:00.000Z', reason: 'user-requested', replaces: 'session-executor', verifiedAt: '2026-12-26T00:10:01.000Z', workspaceId: 'ws-1' })
  })
  // Host session list omits the new executor, so lineage cannot be verified.
  scene.sessionController.rows.splice(scene.sessionController.rows.findIndex(row => row.sessionId === 'session-executor-new'), 1)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 2\n', 'fix: new executor repairs')
  scene.executionStore.releaseSeat(scene.executionId, { reason: 'settled:fix-turn-ended' })
  scene.executionStore.update(scene.executionId, next => { next.status = 'settled' })

  const result = (await scene.autoRereview().processPending()).results[0]
  assert.equal(result.outcome, 'refused')
  assert.equal(result.reason, 'REVIEWER_LINEAGE_UNVERIFIED')
  const record = scene.record(reviewId)
  assert.equal(record.status, 'fix-requested')
  assert.equal(record.rounds.length, 1)
  assert.equal(record.currentCandidate.round, 1)
  assert.equal(scene.sessionController.prompts.length, 1)
})

test('auto-rereview checks lineage against the old executor too when the new executor is unrelated', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  const reviewId = started.record.id
  await scene.failRound(reviewId, '缺少失败路径')
  assert.equal((await scene.autoFix().trigger({ reviewId, roundNumber: 1 })).sent, true)

  // The reviewer is an ancestor of the OLD executor only; the new executor is unrelated.
  scene.sessionController.rows.find(row => row.sessionId === 'session-executor').parentSessionId = 'session-reviewer'
  scene.executionStore.update(scene.executionId, next => {
    next.sessionId = 'session-executor-new'
    next.sessions.push({ sessionId: 'session-executor-new', openedAt: '2026-12-26T00:10:00.000Z', reason: 'user-requested', replaces: 'session-executor', verifiedAt: '2026-12-26T00:10:01.000Z', workspaceId: 'ws-1' })
  })
  await commitFile(scene.worktree, 'feature.js', 'export const value = 2\n', 'fix: new executor repairs')
  scene.executionStore.releaseSeat(scene.executionId, { reason: 'settled:fix-turn-ended' })
  scene.executionStore.update(scene.executionId, next => { next.status = 'settled' })

  const result = (await scene.autoRereview().processPending()).results[0]
  assert.equal(result.outcome, 'refused')
  assert.equal(result.reason, 'REVIEWER_NOT_INDEPENDENT')
  const record = scene.record(reviewId)
  assert.equal(record.status, 'fix-requested')
  assert.equal(record.rounds.length, 1)
  assert.equal(record.currentCandidate.round, 1)
  assert.equal(scene.sessionController.prompts.length, 1)
})
