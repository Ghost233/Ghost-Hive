import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore, REVIEW_AXES } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import { startIndependentReview, submitReviewRound, requestExecutorFix, resubmitForReview, readReviewTestRuns, observeReviewTestRuns } from '../../plugin/dsh-ghost-hive/lib/review.js'
import { handoverIssueExecution } from '../../plugin/dsh-ghost-hive/lib/handover/index.js'

const execFileAsync = promisify(execFile)
const BRANCH_A = 'issue/177-handover-a'
const BRANCH_B = 'issue/177-handover-b'
const OLD = 'session-executor-old'
const NEW = 'session-executor-new'
const REVIEWER = 'session-reviewer'
const OWNER = 'session-manager'

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 })
  return stdout.trim()
}

function makeSpace(worktreePath) {
  return {
    id: 'space-1', name: 'Alpha', multiRepoMode: false,
    repo: {
      workspaceId: 'ws-1', workspacePath: worktreePath,
      remote: { name: 'origin', url: 'https://github.com/acme-org/service.git', host: 'github.com', owner: 'acme-org', repo: 'service' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev', remote: null },
      owner: { id: 'owner-1', role: 'repo-owner', displayName: 'owner', sessionId: null },
    },
  }
}

function makeIntake(number, title) {
  return {
    id: `intake-${number}`, spaceId: 'space-1', spaceName: 'Alpha', mainSessionId: OWNER,
    repoKey: 'github.com/acme-org/service', host: 'github.com', owner: 'acme-org', repo: 'service', number,
    url: `https://github.com/acme-org/service/issues/${number}`, title, issueState: 'OPEN',
    takeover: { state: 'taken-over', takenOverAt: '2026-12-25T10:00:00.000Z', sessionId: OWNER, model: null },
    startIntent: { requested: true, requestedAt: '2026-12-25T10:00:01.000Z', sessionId: OWNER, model: null },
    activity: [], createdAt: '2026-12-25T10:00:00.000Z', updatedAt: '2026-12-25T10:00:01.000Z',
  }
}

function makeSlot(intake, suffix = '') {
  return { slotId: `slot-${intake.number}${suffix}`, status: 'granted', spaceId: intake.spaceId, issueKey: `${intake.repoKey}#${intake.number}` }
}

function completedAxes() {
  return Object.fromEntries(REVIEW_AXES.map(key => [key, { checked: true, evidence: `${key} 已对照原需求。` }]))
}

async function makeWorktree(root, repo, name, branch) {
  const worktree = path.join(root, name)
  await git(repo, ['worktree', 'add', '-b', branch, worktree, 'dev'])
  return worktree
}

async function commitFile(worktree, name, content, message) {
  fs.writeFileSync(path.join(worktree, name), content)
  await git(worktree, ['add', name])
  await git(worktree, ['commit', '-m', message])
  return git(worktree, ['rev-parse', 'HEAD'])
}

function makeSessionController(scene, options = {}) {
  const rows = new Map()
  const events = new Map()
  const runtime = new Map()
  const calls = { prompt: [], create: [], delete: [], archive: [], modelSelected: [] }
  const addSession = (sessionId, { cwd = scene.worktreeA, running = false, state = {} } = {}) => {
    rows.set(sessionId, { sessionId, cwd, parentSessionId: undefined, running, agentAvailable: true })
    events.set(sessionId, [])
    runtime.set(sessionId, { running, active: true, pendingInput: [], queue: [], ...state })
  }
  const addEvent = (sessionId, event) => { events.get(sessionId).push(event) }
  addSession(OLD, { cwd: options.oldCwd ?? scene.worktreeA })
  addSession(NEW)
  addSession(REVIEWER)
  addSession(OWNER)
  const gateway = {
    rows, eventsMap: events, runtime, calls, addSession, addEvent,
    async list() { return { items: [...rows.values()].map(row => ({ ...row })) } },
    async events({ address }) {
      const sid = address.sessionId
      if (options.missingSessions?.includes(sid)) { const e = new Error('session not found'); e.name = 'ApiSessionNotFound'; e.code = 'session/not-found'; throw e }
      if (options.unreadableSessions?.includes(sid)) throw new Error('native session store unreadable')
      if (!events.has(sid)) { const e = new Error('session not found'); e.name = 'ApiSessionNotFound'; e.code = 'session/not-found'; throw e }
      return { records: events.get(sid).map(event => ({ type: 'event', event })), hasMore: false }
    },
    async state({ sessionId }) {
      if (options.missingSessions?.includes(sessionId)) { const e = new Error('session not found'); e.name = 'ApiSessionNotFound'; e.code = 'session/not-found'; throw e }
      if (options.unreadableSessions?.includes(sessionId)) throw new Error('native session store unreadable')
      if (!runtime.has(sessionId)) { const e = new Error('session not found'); e.name = 'ApiSessionNotFound'; e.code = 'session/not-found'; throw e }
      return { ...runtime.get(sessionId) }
    },
    async prompt({ requestId, sessionId, mode, content }) {
      calls.prompt.push({ requestId, sessionId, mode, content })
      if (options.rejectPromptFor === sessionId) return { accepted: false, reason: 'mock refused' }
      if (options.promptErrorFor === sessionId) throw new Error('transport down')
      if (!events.has(sessionId)) { const e = new Error('session not found'); e.name = 'ApiSessionNotFound'; e.code = 'session/not-found'; throw e }
      const seq = events.get(sessionId).length + 1
      events.get(sessionId).push({ seq, type: 'user/message', data: { source: { rpcId: requestId }, content } })
      return { accepted: true }
    },
    async create({ workspaceId }) {
      calls.create.push({ workspaceId })
      if (options.failCreate) throw new Error('native create failed')
      const sequential = `session-created-${calls.create.length}`
      addSession(sequential)
      rows.get(sequential).workspaceId = workspaceId
      return { sessionId: sequential }
    },
    async resolveAgent(sessionId) {
      if (options.failModel) throw new Error('model apply failed')
      return { agent: { model: { select(selection) { calls.modelSelected.push({ sessionId, selection }) } } } }
    },
    async delete(...args) { calls.delete.push(args) },
    async archive(...args) { calls.archive.push(args) },
  }
  return gateway
}

function makeWorkspaceRegistry(scene, options = {}) {
  const items = [{ id: 'ws-1', title: 'Hive worktree A', path: fs.realpathSync(scene.worktreeA), sessionIds: [OLD, NEW, REVIEWER, OWNER], attachSession(sessionId) { if (!this.sessionIds.includes(sessionId)) this.sessionIds.push(sessionId) } }]
  return {
    items,
    list() { return items.map(item => ({ ...item, sessionIds: [...item.sessionIds], attachSession: async sessionId => { if (!item.sessionIds.includes(sessionId)) item.sessionIds.push(sessionId) } })) },
    get(id) { const item = items.find(entry => entry.id === id); return item ? { ...item, sessionIds: [...item.sessionIds], attachSession: async sessionId => { if (!item.sessionIds.includes(sessionId)) item.sessionIds.push(sessionId) } } : undefined },
    async create(directory, title) {
      if (options.failWorkspaceCreate) throw new Error('workspace create failed')
      const item = { id: `ws-created-${items.length}`, title, path: directory, sessionIds: [] }
      items.push(item)
      return item
    },
  }
}

async function makeScene(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-handover-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const repo = path.join(root, 'checkout')
  fs.mkdirSync(repo, { recursive: true })
  await git(repo, ['init', '-b', 'main'])
  await git(repo, ['config', 'user.email', 'hive@example.test'])
  await git(repo, ['config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), '# handover fixture\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-m', 'initial'])
  await git(repo, ['checkout', '-b', 'dev'])
  fs.writeFileSync(path.join(repo, 'dev.txt'), 'dev base\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-m', 'dev base'])
  const worktreeA = await makeWorktree(root, repo, 'worktree-a', BRANCH_A)
  const worktreeB = await makeWorktree(root, repo, 'worktree-b', BRANCH_B)
  const baseA = await git(worktreeA, ['rev-parse', 'HEAD'])
  const baseB = await git(worktreeB, ['rev-parse', 'HEAD'])
  const space = makeSpace(worktreeA)
  const intakeA = { ...makeIntake(177, 'Hive #184 · M5 · 执行者沿用原现场交接'), spaceId: 'space-1' }
  const intakeB = makeIntake(178, 'Hive #184 · M5 · 交接后新消息寻址')
  const executionStore = openExecutionStore(path.join(root, 'state', 'executions.json'))
  const acquiredA = executionStore.acquireSeat({ space, intake: intakeA, slot: makeSlot(intakeA) })
  executionStore.update(acquiredA.record.id, next => {
    next.worktreeId = 'worktree-a-id'
    next.worktreePath = worktreeA
    next.branch = BRANCH_A
    next.baseCommit = baseA
    next.status = 'settled'
    next.sessionId = OLD
    next.originalSessionId = OLD
    next.sessions = [{ sessionId: OLD, openedAt: '2026-12-25T10:01:00.000Z', reason: 'initial', replaces: null, verifiedAt: '2026-12-25T10:01:01.000Z', workspaceId: 'ws-1' }]
    next.model = { role: 'execution', label: '执行', selection: { provider: 'old', model: 'old-model' }, source: 'old-session', sessionId: OLD, status: 'applied', appliedAt: '2026-12-25T10:01:02.000Z', error: null }
  })
  const aId = acquiredA.record.id
  executionStore.releaseSeat(aId, { reason: 'settled:latest-root-turn-ended' })
  const scene = { root, repo, worktreeA, worktreeB, baseA, baseB, space, intakeA, intakeB, executionStore, aId, options }
  const sessionController = makeSessionController(scene, options)
  scene.sessionController = sessionController
  scene.workspaceRegistry = makeWorkspaceRegistry(scene, options)
  const reviewStore = openReviewStore(path.join(root, 'state', 'reviews.json'))
  scene.reviewStore = reviewStore
  let seq = 100
  scene.nativeRun = async (sessionId, extra = {}) => {
    seq += 1
    const head = await git(worktreeA, ['rev-parse', 'HEAD'])
    const run = { sessionId, seq, callSeq: seq, rootCallId: `call-${seq}`, commandDigest: createHash('sha256').update('node --test').digest('hex'), command: 'node --test', exitCode: 0, cwd: fs.realpathSync(worktreeA), branch: BRANCH_A, head, headBefore: head, statusBefore: '', ...extra }
    if (sessionController.eventsMap.has(sessionId)) {
      sessionController.eventsMap.get(sessionId).push({ seq: run.seq, type: 'tool/call', data: { callId: `call-${run.seq}`, turn: 9, step: 1, name: 'bash' } })
      sessionController.eventsMap.get(sessionId).push({ seq: run.seq + 1, type: 'tool/result', data: { message: { toolCallId: `call-${run.seq}`, isError: false }, turn: 9, step: 1 } })
    }
    return run
  }
  const requirements = { source: intakeA.url, title: intakeA.title, body: '交接后保留原单、分支、工作树、候选与审查轮次；旧任不可再操作 A，仍可继续 B。' }
  scene.requirements = requirements
  scene.reviewer = { sessionId: REVIEWER }
  return scene
}

async function createReview(scene, { fixRequested = false } = {}) {
  const commit = await commitFile(scene.worktreeA, 'feature.js', 'export const value = 1\n', 'feat: candidate A1')
  const started = await startIndependentReview({
    space: scene.space, intake: scene.intakeA, executionStore: scene.executionStore, reviewStore: scene.reviewStore,
    sessionController: scene.sessionController, executionId: scene.aId, reviewer: scene.reviewer, requirements: scene.requirements,
  })
  const oldRun = await scene.nativeRun(OLD, { command: 'node --test', exitCode: 1 })
  const result = await submitReviewRound({
    reviewStore: scene.reviewStore, reviewId: started.record.id, reviewerSessionId: REVIEWER,
    axes: completedAxes(), findings: [{ category: 'requirement-omission', summary: '修复候选', evidence: '对照原需求。', location: 'feature.js:1' }],
    tests: [{ command: 'node --test' }], nativeTestRuns: [oldRun],
  })
  if (fixRequested) {
    await requestExecutorFix({ reviewStore: scene.reviewStore, reviewId: started.record.id, deliveryId: 'fix-old-1', deliver: async ({ sessionId }) => ({ sessionId, outcome: 'accepted' }) })
  }
  scene.sessionController.addEvent(OLD, { seq: 1, type: 'user/message', data: { source: { rpcId: scene.executionStore.getById(scene.aId).dispatchId }, content: [{ type: 'text', text: 'dispatch A' }] } })
  scene.sessionController.addEvent(OLD, { seq: 2, type: 'turn/start', data: { turn: 1 } })
  scene.sessionController.addEvent(OLD, { seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  scene.executionStore.update(scene.aId, next => {
    next.deliveries = [{ id: next.dispatchId, sessionId: OLD, requestedAt: '2026-12-25T10:01:03.000Z', acceptedAt: '2026-12-25T10:01:04.000Z', userSeq: 1, turn: 1, endSeq: 3, endKind: 'completed', endError: null, modelFailure: null, provider: 'old', model: 'old-model', status: 'observed', error: null, iteration: null }]
    next.testRuns = [{ sessionId: OLD, rootCallId: 'call-old', callSeq: 50, commandDigest: 'a'.repeat(64), cwd: fs.realpathSync(scene.worktreeA), head: commit, branch: BRANCH_A, exitCode: 0 }]
  })
  return { commit, reviewId: started.record.id }
}

async function handover(scene, extra = {}) {
  return handoverIssueExecution({
    space: scene.space, intake: scene.intakeA, executionStore: scene.executionStore, reviewStore: scene.reviewStore,
    worktreeStore: null, sessionController: scene.sessionController, workspaceRegistry: scene.workspaceRegistry,
    agents: null, subagents: null, jobs: null, targetSessionId: NEW, kind: 'user-designated', reason: '用户指定交接',
    modelForRole: async () => ({ selection: { provider: 'latest', model: 'latest-model' }, source: 'repo' }),
    now: () => '2026-12-25T12:00:00.000Z', ...extra,
  })
}

test('user-designated handover preserves scene, candidates and rounds; latest config applies; old session stays untouched', async (t) => {
  const scene = await makeScene(t)
  const { commit, reviewId } = await createReview(scene, { fixRequested: true })
  const roundsBefore = structuredClone(scene.reviewStore.getById(reviewId).rounds)
  const candidateBefore = structuredClone(scene.reviewStore.getById(reviewId).currentCandidate)
  const result = await handover(scene)
  assert.equal(result.execution.sessionId, NEW)
  assert.deepEqual(result.execution.sessions.map(item => item.sessionId), [OLD, NEW])
  assert.equal(result.execution.sessions.at(-1).reason, 'handover')
  assert.equal(result.execution.originalSessionId, OLD)
  assert.equal(result.handover.fromSessionId, OLD)
  assert.equal(result.handover.toSessionId, NEW)
  assert.equal(result.handover.verification.issue.title, scene.intakeA.title)
  assert.equal(result.handover.verification.issue.key, 'github.com/acme-org/service#177')
  assert.equal(result.handover.verification.branch.matches, true)
  assert.equal(result.handover.verification.worktree.preserved, true)
  assert.equal(result.handover.verification.progress.reviewStatus, 'fix-requested')
  assert.equal(result.handover.verification.progress.candidate, commit)
  assert.equal(result.handover.verification.progress.roundCount, 1)
  assert.equal(result.handover.verification.oldSession.status, 'normal')
  assert.equal(result.handover.verification.oldSession.stoppedOnIssue, true)
  assert.deepEqual(result.handover.latestConfig.model.selection, { provider: 'latest', model: 'latest-model' })
  assert.equal(result.handover.latestConfig.model.sessionId, NEW)
  assert.deepEqual(scene.sessionController.calls.modelSelected, [{ sessionId: NEW, selection: { provider: 'latest', model: 'latest-model' } }])
  assert.equal(result.handover.delivery.sessionId, NEW)
  assert.equal(result.handover.delivery.outcome, 'accepted')
  assert.ok(scene.sessionController.calls.prompt.every(call => call.sessionId === NEW))
  assert.match(scene.sessionController.calls.prompt[0].content[0].text, /handover/i)
  assert.match(scene.sessionController.calls.prompt[0].content[0].text, /issue\/177-handover-a/)
  assert.match(scene.sessionController.calls.prompt[0].content[0].text, /latest-model/)
  const review = scene.reviewStore.getById(reviewId)
  assert.equal(review.executorSessionId, NEW)
  assert.equal(review.executorTransfers.length, 1)
  assert.deepEqual(review.executorTransfers[0], { executionId: scene.aId, lineage: [OLD, NEW], at: '2026-12-25T12:00:00.000Z', fromSessionId: OLD, toSessionId: NEW, reason: '用户指定交接', handoverId: result.handover.id })
  assert.deepEqual(review.rounds, roundsBefore)
  assert.deepEqual(review.currentCandidate, candidateBefore)
  assert.deepEqual(review.rounds[0].tests[0].native.sessionId, OLD)
  assert.equal(scene.sessionController.calls.delete.length, 0)
  assert.deepEqual(scene.sessionController.calls.archive, [])
  assert.ok(scene.sessionController.rows.has(OLD), '旧会话不得被自动删除或归档')
  assert.equal(scene.executionStore.getBySession(OLD), undefined, '旧会话不再对 A 有效')
  assert.equal(scene.executionStore.getBySession(NEW).id, scene.aId)
  // 旧候选测试来源保留在原轮次；新证据只属于新任的新候选轮次。
  await assert.rejects(
    requestExecutorFix({ reviewStore: scene.reviewStore, reviewId, deliveryId: 'fix-old-1', deliver: async ({ sessionId }) => ({ sessionId, outcome: 'accepted' }) }),
    error => error.code === 'FIX_DELIVERY_KEY_SUPERSEDED',
    '旧任的稳定键不能被沿用为现任投递键',
  )
  await assert.rejects(
    requestExecutorFix({ reviewStore: scene.reviewStore, reviewId, deliveryId: 'fix-new-1', deliver: async ({ sessionId }) => ({ sessionId: 'session-wrong', outcome: 'accepted' }) }),
    error => error.code === 'FIX_NOT_TO_EXECUTOR',
  )
  assert.throws(() => scene.reviewStore.recordFixAttempt(reviewId, { deliveryId: 'fix-older', sessionId: OLD, outcome: 'accepted' }), error => error.code === 'FIX_NOT_TO_EXECUTOR')
  const delivered = await requestExecutorFix({ reviewStore: scene.reviewStore, reviewId, deliveryId: 'fix-new-1', deliver: async ({ sessionId }) => { assert.equal(sessionId, NEW); return { sessionId, outcome: 'accepted' } } })
  assert.equal(delivered.fixRequest.sessionId, NEW)
  assert.equal(delivered.fixRequest.deliveryId, 'fix-new-1')
  assert.equal(scene.reviewStore.getById(reviewId).rounds[0].fixAttempts.length, 3)
  const oldTestsAtCurrent = await readReviewTestRuns({ record: scene.reviewStore.getById(reviewId), tests: [{ command: 'node --test' }], executionStore: scene.executionStore, sessionController: scene.sessionController })
  assert.deepEqual(oldTestsAtCurrent, [], '旧任旧测试不能冒充新任当前证据')
  const repaired = await commitFile(scene.worktreeA, 'feature.js', 'export const value = 2\n', 'fix: successor repairs A')
  assert.notEqual(repaired, commit)
  const newRun = await scene.nativeRun(NEW, { command: 'node --test', exitCode: 0 })
  scene.executionStore.recordTestRun({ executionId: scene.aId, spaceId: 'space-1', ...newRun })
  const testsAtOldCandidate = await readReviewTestRuns({ record: scene.reviewStore.getById(reviewId), tests: [{ command: 'node --test' }], executionStore: scene.executionStore, sessionController: scene.sessionController })
  assert.deepEqual(testsAtOldCandidate, [], '旧候选仍只认旧任证据；新任新证据归新候选')
  await assert.rejects(resubmitForReview({ reviewStore: scene.reviewStore, reviewId, actorSessionId: OLD }), error => error.code === 'REVIEW_EXECUTOR_MISMATCH')
  const next = await resubmitForReview({ reviewStore: scene.reviewStore, reviewId, actorSessionId: NEW })
  assert.equal(next.round, 2)
  assert.equal(next.candidateCommit, repaired, '新任可在原现场以新证据提交新候选轮次')
  const newTests = await readReviewTestRuns({ record: scene.reviewStore.getById(reviewId), tests: [{ command: 'node --test' }], executionStore: scene.executionStore, sessionController: scene.sessionController })
  assert.equal(newTests.length, 1)
  assert.equal(newTests[0].sessionId, NEW)
  const submitted = await submitReviewRound({
    reviewStore: scene.reviewStore, reviewId, reviewerSessionId: REVIEWER,
    axes: completedAxes(), findings: [], tests: [{ command: 'node --test' }], nativeTestRuns: newTests,
  })
  assert.equal(submitted.round.verdict, 'pass')
  assert.equal(submitted.round.candidateCommit, repaired)
  assert.equal(submitted.round.tests[0].native.sessionId, NEW)
  assert.equal(submitted.round.executorSessionId, NEW)
  const finalReview = scene.reviewStore.getById(reviewId)
  assert.equal(finalReview.rounds.length, 2)
  assert.equal(finalReview.rounds[0].tests[0].native.sessionId, OLD, '旧候选测试真实来源保留')
  assert.equal(finalReview.rounds[1].tests[0].native.sessionId, NEW, '新证据归新候选')
  assert.deepEqual(finalReview.rounds[0].tests, roundsBefore[0].tests)
  assert.deepEqual(finalReview.rounds[0].fixAttempts[0], roundsBefore[0].fixAttempts[0])
  assert.deepEqual(finalReview.rounds[0].fixAttempts.slice(1).map(item => item.sessionId), [NEW, NEW])
  assert.equal(finalReview.executorSessionId, NEW)
})

test('handover verifies a damaged old session and marks unverifiable history unknown', async (t) => {
  const scene = await makeScene(t, { missingSessions: [OLD] })
  const { reviewId } = await createReview(scene, { fixRequested: true })
  // createReview 的旧会话事件已写入，但交接时原生读取为 not-found。
  const result = await handover(scene)
  assert.equal(result.execution.sessionId, NEW)
  assert.equal(result.handover.verification.oldSession.status, 'not-found')
  assert.equal(result.handover.verification.oldSession.stoppedOnIssue, true)
  assert.equal(result.handover.verification.oldSession.historyUnknown, true)
  assert.ok(result.handover.verification.oldSession.unknownFields.includes('native-events'))
  assert.equal(result.handover.verification.oldSession.historical, 'unknown')
  assert.equal(scene.reviewStore.getById(reviewId).executorSessionId, NEW)
  assert.equal(scene.executionStore.getById(scene.aId).sessionId, NEW)
  assert.equal(scene.sessionController.calls.delete.length, 0)
})

test('unreadable damaged old session is unknown, not fabricated, and still hands over only after receipt', async (t) => {
  const scene = await makeScene(t, { unreadableSessions: [OLD] })
  const { reviewId } = await createReview(scene, { fixRequested: true })
  const result = await handover(scene)
  assert.equal(result.handover.verification.oldSession.status, 'unreadable')
  assert.equal(result.handover.verification.oldSession.historyUnknown, true)
  assert.equal(result.handover.verification.oldSession.historical, 'unknown')
  assert.equal(scene.reviewStore.getById(reviewId).executorSessionId, NEW)
})

test('rejected handover prompt does not seize ownership and leaves old executor and review intact', async (t) => {
  const scene = await makeScene(t, { rejectPromptFor: NEW })
  const { reviewId } = await createReview(scene, { fixRequested: true })
  const beforeExec = structuredClone(scene.executionStore.getById(scene.aId))
  const beforeReview = structuredClone(scene.reviewStore.getById(reviewId))
  await assert.rejects(handover(scene), error => error.code === 'HANDOVER_DELIVERY_REJECTED')
  assert.deepEqual(scene.executionStore.getById(scene.aId), beforeExec)
  assert.deepEqual(scene.reviewStore.getById(reviewId), beforeReview)
  assert.equal(scene.executionStore.getById(scene.aId).sessionId, OLD)
  assert.equal(scene.sessionController.calls.delete.length, 0)
})

test('invalid target, model failure or creation failure never seizes ownership', async (t) => {
  const missingTarget = await makeScene(t)
  await createReview(missingTarget, { fixRequested: true })
  const beforeMissing = structuredClone(missingTarget.executionStore.getById(missingTarget.aId))
  await assert.rejects(handover(missingTarget, { targetSessionId: 'session-missing' }), error => error.code === 'HANDOVER_TARGET_UNAVAILABLE')
  assert.deepEqual(missingTarget.executionStore.getById(missingTarget.aId), beforeMissing)

  const modelFail = await makeScene(t, { failModel: true })
  await createReview(modelFail, { fixRequested: true })
  const beforeModel = structuredClone(modelFail.executionStore.getById(modelFail.aId))
  await assert.rejects(handover(modelFail), error => error.code === 'HANDOVER_CONFIG_FAILED')
  assert.deepEqual(modelFail.executionStore.getById(modelFail.aId), beforeModel)
  assert.equal(modelFail.sessionController.calls.prompt.length, 0, '配置失败前不得投递')

  const createFail = await makeScene(t, { failCreate: true })
  await createReview(createFail, { fixRequested: true })
  const beforeCreate = structuredClone(createFail.executionStore.getById(createFail.aId))
  await assert.rejects(handover(createFail, { targetSessionId: undefined }), error => error.code === 'HANDOVER_TARGET_CREATE_FAILED')
  assert.deepEqual(createFail.executionStore.getById(createFail.aId), beforeCreate)
})

test('creating a new target session in the original worktree succeeds and switches only after accepted receipt', async (t) => {
  const scene = await makeScene(t)
  await createReview(scene, { fixRequested: true })
  const result = await handover(scene, { targetSessionId: undefined })
  assert.equal(scene.sessionController.calls.create.length, 1)
  assert.equal(scene.workspaceRegistry.items[0].sessionIds.includes(result.execution.sessionId), true)
  assert.equal(result.execution.sessionId, result.handover.toSessionId)
  assert.equal(result.execution.sessionId === OLD, false)
  assert.equal(scene.executionStore.getBySession(OLD), undefined)
})

test('urgent owner transfer A while old executor runs B: A stops, B unaffected, old can continue B only', async (t) => {
  const scene = await makeScene(t, { oldCwd: null })
  // B 由旧会话承接（同一会话跨工作树），A 等待返修。
  scene.sessionController.rows.get(OLD).cwd = scene.worktreeB
  const acquiredB = scene.executionStore.acquireSeat({ space: scene.space, intake: scene.intakeB, slot: makeSlot(scene.intakeB) })
  scene.executionStore.update(acquiredB.record.id, next => {
    next.worktreeId = 'worktree-b-id'
    next.worktreePath = scene.worktreeB
    next.branch = BRANCH_B
    next.baseCommit = scene.baseB
    next.status = 'active'
    next.sessionId = OLD
    next.originalSessionId = OLD
    next.sessions = [{ sessionId: OLD, openedAt: '2026-12-25T10:05:00.000Z', reason: 'initial', replaces: null, verifiedAt: '2026-12-25T10:05:01.000Z', workspaceId: 'ws-1' }]
    next.deliveries = [{ id: next.dispatchId, sessionId: OLD, requestedAt: '2026-12-25T10:05:02.000Z', acceptedAt: '2026-12-25T10:05:03.000Z', userSeq: 4, turn: 2, endSeq: null, endKind: null, endError: null, modelFailure: null, provider: null, model: null, status: 'accepted', error: null, iteration: null }]
  })
  scene.executionStore.releaseSeat(scene.aId, { reason: 'settled:latest-root-turn-ended' })
  const { reviewId } = await createReview(scene, { fixRequested: true })
  // 旧会话正在做 B：B 的投递开放，根回合打开；A 的提示早已结束。
  const bId = acquiredB.record.id
  const bDispatch = scene.executionStore.getById(bId).dispatchId
  scene.sessionController.addEvent(OLD, { seq: 4, type: 'user/message', data: { source: { rpcId: bDispatch }, content: [{ type: 'text', text: 'dispatch B' }] } })
  scene.sessionController.addEvent(OLD, { seq: 5, type: 'turn/start', data: { turn: 2 } })
  scene.sessionController.runtime.get(OLD).running = true
  scene.sessionController.rows.get(OLD).running = true
  const bRecordBefore = structuredClone(scene.executionStore.getById(bId))
  // 普通协助不改变归属：记一条活动/消息不触发 owner 变更。
  const execBeforeAssist = structuredClone(scene.executionStore.getById(scene.aId))
  await assert.rejects(handover(scene, { kind: 'assist' }), error => error.code === 'HANDOVER_KIND_INVALID')
  assert.deepEqual(scene.executionStore.getById(scene.aId), execBeforeAssist)
  const result = await handover(scene, { kind: 'owner-transfer', reason: 'A 紧急返修受阻，核实 A 已停稳' })
  assert.equal(result.handover.kind, 'owner-transfer')
  assert.equal(result.handover.verification.oldSession.stoppedOnIssue, true)
  assert.equal(result.handover.verification.oldSession.running, true, '旧会话仍在忙 B，不得中断')
  assert.equal(result.execution.sessionId, NEW)
  assert.deepEqual(scene.executionStore.getById(bId), bRecordBefore, 'B 登记完全不受干扰')
  assert.equal(scene.executionStore.getBySession(OLD).id, bId, '旧会话仍是 B 的有效执行者')
  assert.equal(scene.executionStore.getBySession(NEW).id, scene.aId)
  assert.equal(scene.reviewStore.getById(reviewId).executorSessionId, NEW)
  const roundBefore = structuredClone(scene.reviewStore.getById(reviewId).rounds)
  assert.equal(scene.reviewStore.getById(reviewId).rounds.length, 1)
  assert.deepEqual(scene.reviewStore.getById(reviewId).rounds, roundBefore)
  // 旧任仍可继续 B：测试记录写入 B；对 A 的旧任操作与证据被拒绝。
  const bRun = { sessionId: OLD, rootCallId: 'call-b', callSeq: 60, commandDigest: 'b'.repeat(64), cwd: fs.realpathSync(scene.worktreeB), head: scene.baseB, branch: BRANCH_B, exitCode: 0 }
  scene.executionStore.recordTestRun({ executionId: bId, spaceId: 'space-1', ...bRun })
  assert.equal(scene.executionStore.getById(bId).testRuns.length, 1)
  const aRun = { sessionId: OLD, rootCallId: 'call-old-a', callSeq: 70, commandDigest: 'c'.repeat(64), cwd: fs.realpathSync(scene.worktreeA), head: scene.baseA, branch: BRANCH_A, exitCode: 0 }
  scene.executionStore.recordTestRun({ executionId: scene.aId, spaceId: 'space-1', ...aRun })
  assert.equal(scene.executionStore.getById(scene.aId).testRuns.some(run => run.rootCallId === 'call-old-a'), false, '旧任不能再向 A 提交证据')
  assert.throws(() => scene.reviewStore.recordFixAttempt(reviewId, { deliveryId: 'fix-old-after', sessionId: OLD, outcome: 'accepted' }), error => error.code === 'FIX_NOT_TO_EXECUTOR')
  await assert.rejects(resubmitForReview({ reviewStore: scene.reviewStore, reviewId, actorSessionId: OLD }), error => error.code === 'REVIEW_EXECUTOR_MISMATCH')
  assert.equal(scene.sessionController.calls.delete.length, 0)
  assert.deepEqual(scene.sessionController.calls.archive, [])
})


test('a former reviewer cannot take over execution after reviewer replacement', async t => {
  const scene = await makeScene(t)
  const { reviewId } = await createReview(scene, { fixRequested: true })
  scene.sessionController.addSession('new-reviewer', { cwd: scene.worktreeA })
  scene.reviewStore.recordReviewerTransfer(reviewId, { reviewer: { sessionId: 'new-reviewer' }, reason: 'replacement' })
  await assert.rejects(handover(scene, { targetSessionId: REVIEWER }), { code: 'HANDOVER_REVIEW_CONFLICT' })
  assert.equal(scene.sessionController.calls.prompt.length, 0)
  assert.equal(scene.executionStore.getById(scene.aId).sessionId, OLD)
})

test('review conflict and reviewer lineage are preflighted with zero native or ledger side effects', async (t) => {
  const scene = await makeScene(t)
  const { reviewId } = await createReview(scene, { fixRequested: true })
  // reviewer 的血缘子会话与父会话都应视为冲突参与者。
  const child = 'session-reviewer-child'
  const parent = 'session-reviewer-parent'
  scene.sessionController.addSession(child, { cwd: scene.worktreeA })
  scene.sessionController.addSession(parent, { cwd: scene.worktreeA })
  scene.sessionController.rows.get(child).parentSessionId = REVIEWER
  scene.sessionController.rows.get(REVIEWER).parentSessionId = parent
  scene.workspaceRegistry.items[0].sessionIds.push(child, parent)
  const beforeExec = structuredClone(scene.executionStore.getById(scene.aId))
  const beforeReview = structuredClone(scene.reviewStore.getById(reviewId))
  const beforeWorkspace = [...scene.workspaceRegistry.items[0].sessionIds]
  const beforeReviewerEvents = scene.sessionController.eventsMap.get(REVIEWER).length
  for (const target of [REVIEWER, child, parent]) {
    await assert.rejects(
      handover(scene, { targetSessionId: target }),
      error => error.code === 'HANDOVER_REVIEW_CONFLICT',
      '本单审查者或其血缘不能被选为接任执行者：' + target,
    )
  }
  assert.deepEqual(scene.executionStore.getById(scene.aId), beforeExec)
  assert.deepEqual(scene.reviewStore.getById(reviewId), beforeReview)
  assert.deepEqual(scene.workspaceRegistry.items[0].sessionIds, beforeWorkspace)
  assert.equal(scene.sessionController.calls.modelSelected.length, 0, '预检失败不得改写任何会话的模型')
  assert.equal(scene.sessionController.calls.prompt.length, 0, '预检失败不得发送任何原生指令')
  assert.equal(scene.sessionController.calls.create.length, 0, '预检失败不得创建会话')
  assert.equal(scene.sessionController.eventsMap.get(REVIEWER).length, beforeReviewerEvents)
})

test('in-review handover validates old candidate evidence by its owner and new candidate evidence by the new executor', async (t) => {
  const scene = await makeScene(t)
  const commit = await commitFile(scene.worktreeA, 'feature.js', 'export const value = 1\n', 'feat: candidate A1')
  const started = await startIndependentReview({
    space: scene.space, intake: scene.intakeA, executionStore: scene.executionStore, reviewStore: scene.reviewStore,
    sessionController: scene.sessionController, executionId: scene.aId, reviewer: scene.reviewer, requirements: scene.requirements,
  })
  // 旧候选的真实测试由旧任在其仍有效时记录；交接后旧任不能再写 A。
  const oldRun = await scene.nativeRun(OLD, { command: 'node --test', exitCode: 1 })
  scene.executionStore.recordTestRun({ executionId: scene.aId, spaceId: 'space-1', ...oldRun })
  const result = await handover(scene)
  assert.equal(result.execution.sessionId, NEW)
  const afterHandover = scene.reviewStore.getById(started.record.id)
  assert.equal(afterHandover.executorSessionId, NEW)
  assert.equal(afterHandover.currentCandidate.ownerSessionId, OLD, '交接前已提交的候选归旧任所有')
  const oldNative = await readReviewTestRuns({
    record: afterHandover, tests: [{ command: 'node --test' }],
    executionStore: scene.executionStore, sessionController: scene.sessionController,
  })
  assert.equal(oldNative.length, 1, '旧候选仍应能引用旧任的真实原生测试')
  assert.equal(oldNative[0].sessionId, OLD)
  const first = await submitReviewRound({
    reviewStore: scene.reviewStore, reviewId: started.record.id, reviewerSessionId: REVIEWER,
    axes: completedAxes(), findings: [{ category: 'requirement-omission', summary: '修复候选', evidence: '对照原需求。', location: 'feature.js:1' }],
    tests: [{ command: 'node --test' }], nativeTestRuns: oldNative,
  })
  assert.equal(first.round.verdict, 'fail')
  assert.equal(first.round.executorSessionId, OLD, '旧候选轮次保留旧任归属')
  assert.equal(first.round.tests[0].native.sessionId, OLD)
  const fix = await requestExecutorFix({
    reviewStore: scene.reviewStore, reviewId: started.record.id, deliveryId: 'fix-new-after-old-round',
    deliver: async ({ sessionId }) => { assert.equal(sessionId, NEW, '旧候选退回修复应交给现任执行者'); return { sessionId, outcome: 'accepted' } },
  })
  assert.equal(fix.fixRequest.sessionId, NEW)

  const repaired = await commitFile(scene.worktreeA, 'feature.js', 'export const value = 2\n', 'fix: successor repairs A')
  assert.notEqual(repaired, commit)
  const newRun = await scene.nativeRun(NEW, { command: 'node --test', exitCode: 0 })
  scene.executionStore.recordTestRun({ executionId: scene.aId, spaceId: 'space-1', ...newRun })
  const beforeResubmit = await readReviewTestRuns({
    record: scene.reviewStore.getById(started.record.id), tests: [{ command: 'node --test' }],
    executionStore: scene.executionStore, sessionController: scene.sessionController,
  })
  assert.equal(beforeResubmit.length, 1, '旧候选只认旧任证据；新任新证据不混入')
  assert.equal(beforeResubmit[0].sessionId, OLD, '新任仍在旧候选现场运行的新证据不得冒充旧候选证据')
  const next = await resubmitForReview({ reviewStore: scene.reviewStore, reviewId: started.record.id, actorSessionId: NEW })
  assert.equal(next.record.currentCandidate.ownerSessionId, NEW, '新任在原现场提交的新候选归新任')
  const newNative = await readReviewTestRuns({
    record: next.record, tests: [{ command: 'node --test' }],
    executionStore: scene.executionStore, sessionController: scene.sessionController,
  })
  assert.equal(newNative.length, 1)
  assert.equal(newNative[0].sessionId, NEW)
  await assert.rejects(
    submitReviewRound({
      reviewStore: scene.reviewStore, reviewId: started.record.id, reviewerSessionId: REVIEWER,
      axes: completedAxes(), findings: [], tests: [{ command: 'node --test' }], nativeTestRuns: oldNative,
    }),
    error => error.code === 'TEST_EVIDENCE_FOREIGN_SESSION',
    '新候选不能沿用旧任证据',
  )
  const pass = await submitReviewRound({
    reviewStore: scene.reviewStore, reviewId: started.record.id, reviewerSessionId: REVIEWER,
    axes: completedAxes(), findings: [], tests: [{ command: 'node --test' }], nativeTestRuns: newNative,
  })
  assert.equal(pass.round.verdict, 'pass')
  assert.equal(pass.round.candidateCommit, repaired)
  assert.equal(pass.round.executorSessionId, NEW)
  assert.equal(pass.round.tests[0].native.sessionId, NEW)
  const finalReview = scene.reviewStore.getById(started.record.id)
  assert.equal(finalReview.rounds[0].executorSessionId, OLD)
  assert.equal(finalReview.rounds[0].tests[0].native.sessionId, OLD)
  assert.equal(finalReview.rounds[1].executorSessionId, NEW)
})

test('execution lookup matches the canonical worktree for a session that owns two issues', async (t) => {
  const scene = await makeScene(t, { oldCwd: null })
  scene.sessionController.rows.get(OLD).cwd = scene.worktreeB
  const acquiredB = scene.executionStore.acquireSeat({ space: scene.space, intake: scene.intakeB, slot: makeSlot(scene.intakeB) })
  const bId = acquiredB.record.id
  scene.executionStore.update(bId, next => {
    next.worktreeId = 'worktree-b-id'
    next.worktreePath = scene.worktreeB
    next.branch = BRANCH_B
    next.baseCommit = scene.baseB
    next.status = 'active'
    next.sessionId = OLD
    next.originalSessionId = OLD
    next.sessions = [{ sessionId: OLD, openedAt: '2026-12-25T10:05:00.000Z', reason: 'initial', replaces: null, verifiedAt: '2026-12-25T10:05:01.000Z', workspaceId: 'ws-1' }]
  })
  const realA = fs.realpathSync(scene.worktreeA)
  const realB = fs.realpathSync(scene.worktreeB)
  assert.equal(scene.executionStore.getBySession(OLD, realA)?.id, scene.aId)
  assert.equal(scene.executionStore.getBySession(OLD, realB)?.id, bId, 'B 的测试应精确记录到 B，不能错配到先登记的 A')
  assert.equal(scene.executionStore.getBySession(OLD, scene.worktreeB)?.id, bId, 'canonical(cwd) 应兼容未规范化的路径')
  assert.equal(scene.executionStore.getBySession(OLD, path.join(scene.root, 'other')), undefined)
  await handover(scene)
  assert.equal(scene.executionStore.getBySession(OLD, realA), undefined, '转交后旧任不可再记录 A')
  assert.equal(scene.executionStore.getBySession(OLD, realB)?.id, bId, '旧任仍可记录 B')
  assert.equal(scene.executionStore.getBySession(NEW, realA)?.id, scene.aId)
  assert.equal(scene.executionStore.getBySession(NEW, realB), undefined)
})

test('owner-transfer refuses an unclosed A trigger whose queue item was already dequeued', async (t) => {
  const scene = await makeScene(t)
  const { reviewId } = await createReview(scene, { fixRequested: true })
  // 已出现指向 A 的触发消息，但尚无对应 turn/start；队列恰好已出队，不能据此证明 A 已停稳。
  scene.sessionController.addEvent(OLD, {
    seq: 4, type: 'user/message',
    data: { source: { rpcId: 'hive-review-fix-open' }, content: [{ type: 'text', text: '[HIVE-REVIEW-FIX issue=github.com/acme-org/service#177] 修复' }] },
  })
  const beforeExec = structuredClone(scene.executionStore.getById(scene.aId))
  const beforeReview = structuredClone(scene.reviewStore.getById(reviewId))
  await assert.rejects(
    handover(scene, { kind: 'owner-transfer', reason: 'A 紧急返修受阻' }),
    error => error.code === 'HANDOVER_OLD_EXECUTOR_ACTIVE' || error.code === 'HANDOVER_OLD_ACTIVITY_UNKNOWN',
  )
  assert.deepEqual(scene.executionStore.getById(scene.aId), beforeExec)
  assert.deepEqual(scene.reviewStore.getById(reviewId), beforeReview)
  assert.equal(scene.sessionController.calls.prompt.length, 0)
  assert.equal(scene.sessionController.calls.modelSelected.length, 0)
})

test('old executor active on A blocks handover; open A delivery refuses without mutation', async (t) => {
  const scene = await makeScene(t)
  const { reviewId } = await createReview(scene, { fixRequested: true })
  scene.executionStore.update(scene.aId, next => { next.deliveries[0].endSeq = null; next.deliveries[0].status = 'accepted' })
  const beforeExec = structuredClone(scene.executionStore.getById(scene.aId))
  const beforeReview = structuredClone(scene.reviewStore.getById(reviewId))
  await assert.rejects(handover(scene), error => error.code === 'HANDOVER_OLD_EXECUTOR_ACTIVE')
  assert.deepEqual(scene.executionStore.getById(scene.aId), beforeExec)
  assert.deepEqual(scene.reviewStore.getById(reviewId), beforeReview)
  assert.equal(scene.sessionController.calls.prompt.length, 0)
})

test('native test hook records old executor B evidence in B and refuses old A after transfer', async (t) => {
  const scene = await makeScene(t, { oldCwd: null })
  scene.sessionController.rows.get(OLD).cwd = scene.worktreeB
  const acquiredB = scene.executionStore.acquireSeat({ space: scene.space, intake: scene.intakeB, slot: makeSlot(scene.intakeB) })
  const bId = acquiredB.record.id
  scene.executionStore.update(bId, next => {
    next.worktreeId = 'worktree-b-id'
    next.worktreePath = scene.worktreeB
    next.branch = BRANCH_B
    next.baseCommit = scene.baseB
    next.status = 'active'
    next.sessionId = OLD
    next.originalSessionId = OLD
    next.sessions = [{ sessionId: OLD, openedAt: '2026-12-25T10:05:00.000Z', reason: 'initial', replaces: null, verifiedAt: '2026-12-25T10:05:01.000Z', workspaceId: 'ws-1' }]
  })
  const handlers = {}
  observeReviewTestRuns({ ctx: { on: (name, fn) => { handlers[name] = fn } }, executionStore: scene.executionStore, canRecord: () => true })
  let seq = 20
  const invoke = async (sessionId, worktree, rootCallId) => {
    const real = fs.realpathSync(worktree)
    const call = {
      name: 'bash', host: false, toolStep: true,
      agent: { id: sessionId, session: { header: { cwd: real }, snapshotEvents: () => [{ seq: ++seq, type: 'tool/call', data: { callId: rootCallId, name: 'bash' } }] } },
      signal: { aborted: false }, parent: null, token: rootCallId, rootCallId,
      arguments: { command: '# [HIVE-TEST]\necho ok', description: '[HIVE-TEST] verify', workdir: real },
    }
    const result = { isError: false, value: { kind: 'foreground', signal: null, timedOut: false, aborted: false, stopped: false, sandbox: null, exitCode: 0, cwd: real } }
    const ret = await handlers['tools/execute'](call, async () => result)
    handlers['tools/result'](call, ret)
  }
  await invoke(OLD, scene.worktreeB, 'root-b-1')
  assert.deepEqual(scene.executionStore.getById(bId).testRuns.map(run => run.rootCallId), ['root-b-1'], '旧任进行的 B 测试必须确切记录到 B')
  assert.equal((scene.executionStore.getById(scene.aId).testRuns ?? []).length, 0)
  assert.equal((scene.executionStore.getById(bId).testRuns ?? []).length, 1)
  await handover(scene)
  await invoke(OLD, scene.worktreeA, 'root-old-a')
  assert.equal((scene.executionStore.getById(scene.aId).testRuns ?? []).some(run => run.rootCallId === 'root-old-a'), false, '转交后旧任经钩子不能再记录 A')
  await invoke(OLD, scene.worktreeB, 'root-b-2')
  assert.deepEqual(scene.executionStore.getById(bId).testRuns.map(run => run.rootCallId), ['root-b-1', 'root-b-2'], '旧任仍可继续记录 B')
  await invoke(NEW, scene.worktreeA, 'root-new-a')
  assert.deepEqual(scene.executionStore.getById(scene.aId).testRuns.map(run => run.rootCallId), ['root-new-a'])
})

test('owner-transfer recognizes closed A triggers whether user/message precedes or follows turn/start', async (t) => {
  const variants = [
    ['user/message-first', [4], [5], 6],
    ['turn/start-first next=user/message', [4, 5], [], 7],
    ['turn/start-first next=assistant', [4, 5], [], 7],
    ['turn/start-first next=turn/end', [4, 5], [], 6],
    ['user/message-first with a second queued message', [4, 5], [], 7],
  ]
  for (const [name, startSeqs, otherMessageSeqs, endSeq] of variants) {
    const scene = await makeScene(t)
    const { reviewId } = await createReview(scene, { fixRequested: true })
    const events = []
    for (let seq = 4; seq < endSeq; seq += 1) {
      if (startSeqs.includes(seq)) events.push({ seq, type: 'turn/start', data: { turn: 2 } })
      else if (otherMessageSeqs.includes(seq)) events.push({ seq, type: 'user/message', data: { source: { rpcId: 'other-request' }, content: [{ type: 'text', text: 'B 的普通消息' }] } })
      else if (seq === 6 && name === 'user/message-first with a second queued message') events.push({ seq, type: 'user/message', data: { source: { rpcId: 'another-queued-request' }, content: [{ type: 'text', text: '另一条排队消息' }] } })
      else if (seq === 6 && name === 'turn/start-first next=assistant') events.push({ seq, type: 'assistant/message', data: { turn: 2 } })
      else events.push({ seq, type: 'user/message', data: { source: { rpcId: 'fix-old-1' }, content: [{ type: 'text', text: '[HIVE-REVIEW-FIX issue=github.com/acme-org/service#177] 修复' }] } })
    }
    events.push({ seq: endSeq, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
    for (const event of events) scene.sessionController.addEvent(OLD, event)
    const result = await handover(scene, { kind: 'owner-transfer', reason: 'A 紧急返修受阻，已核实停稳' })
    assert.equal(result.handover.verification.oldSession.stoppedOnIssue, true, name + ' 应识别对应 turn/end 已闭合')
    assert.equal(result.handover.verification.oldSession.activeA, false, name + ' 不应把已闭合触发视为在途')
    assert.equal(result.execution.sessionId, NEW, name + ' 应完成交接')
    assert.equal(scene.sessionController.calls.prompt.length, 1)
  }
})

test('owner-transfer refuses unclosed A triggers in either event order or still queued before start', async (t) => {
  const variants = [
    ['start-first without matching turn/end', [{ seq: 4, type: 'turn/start', data: { turn: 2 } }, { seq: 5, type: 'user/message', data: { source: { rpcId: 'fix-old-1' }, content: [{ type: 'text', text: 'A 修复' }] } }]],
    ['message-first then turn/start without turn/end', [{ seq: 4, type: 'user/message', data: { source: { rpcId: 'fix-old-1' }, content: [{ type: 'text', text: 'A 修复' }] } }, { seq: 5, type: 'turn/start', data: { turn: 2 } }]],
    ['message-first still queued before any turn/start', [{ seq: 4, type: 'user/message', data: { source: { rpcId: 'fix-old-1' }, content: [{ type: 'text', text: 'A 修复' }] } }]],
    ['start-first followed by another user/message without turn/end', [{ seq: 4, type: 'turn/start', data: { turn: 2 } }, { seq: 5, type: 'user/message', data: { source: { rpcId: 'fix-old-1' }, content: [{ type: 'text', text: 'A 修复' }] } }, { seq: 6, type: 'user/message', data: { source: { rpcId: 'other' }, content: [{ type: 'text', text: '其他消息' }] } }]],
  ]
  for (const [name, events] of variants) {
    const scene = await makeScene(t)
    const { reviewId } = await createReview(scene, { fixRequested: true })
    for (const event of events) scene.sessionController.addEvent(OLD, event)
    const beforeExec = structuredClone(scene.executionStore.getById(scene.aId))
    const beforeReview = structuredClone(scene.reviewStore.getById(reviewId))
    await assert.rejects(
      handover(scene, { kind: 'owner-transfer', reason: 'A 紧急返修受阻' }),
      error => error.code === 'HANDOVER_OLD_EXECUTOR_ACTIVE' || error.code === 'HANDOVER_OLD_ACTIVITY_UNKNOWN',
      name + ' 必须保守判为未停稳',
    )
    assert.deepEqual(scene.executionStore.getById(scene.aId), beforeExec, name + ' 不写台账')
    assert.deepEqual(scene.reviewStore.getById(reviewId), beforeReview, name + ' 不改审查')
    assert.equal(scene.sessionController.calls.prompt.length, 0, name + ' 不发交接 prompt')
    assert.equal(scene.sessionController.calls.modelSelected.length, 0, name + ' 不改模型')
  }
})
