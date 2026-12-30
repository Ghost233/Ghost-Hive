import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore, REVIEW_AXES, MAX_REPAIR_ROUNDS, MAX_REVIEW_ROUNDS } from '../plugin/dsh-ghost-hive/lib/review-store.js'
import { startIndependentReview, deliverReviewBriefing, submitReviewRound, requestExecutorFix, resubmitForReview, reviewMergeGate, buildFixInstruction } from '../plugin/dsh-ghost-hive/lib/review.js'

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

function makeIntake() {
  return {
    id: 'intake-1',
    spaceId: 'space-1',
    spaceName: 'Alpha 单仓空间',
    mainSessionId: 'session-main-1',
    repoKey: 'github.com/acme-org/service',
    host: 'github.com',
    owner: 'acme-org',
    repo: 'service',
    number: 36,
    url: 'https://github.com/acme-org/service/issues/36',
    title: 'T30 independent review and fix re-review',
    issueState: 'OPEN',
    takeover: { state: 'taken-over', takenOverAt: '2026-12-21T10:00:00.000Z', sessionId: 'session-main-1', model: null },
    startIntent: { requested: true, requestedAt: '2026-12-21T10:00:01.000Z', sessionId: 'session-main-1', model: null },
    activity: [],
    createdAt: '2026-12-21T10:00:00.000Z',
    updatedAt: '2026-12-21T10:00:01.000Z',
  }
}

function makeSlot(intake) {
  return { slotId: 'slot-1', status: 'granted', spaceId: intake.spaceId, issueKey: `${intake.repoKey}#${intake.number}` }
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
    calls: 0,
    async list() { this.calls += 1; return { items: rows.map(row => ({ ...row })) } },
  }
}

async function makeScene(t, { session = true, releaseSeat = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-review-'))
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
  const worktree = path.join(root, 'worktree')
  await git(repo, ['worktree', 'add', '-b', BRANCH, worktree, 'dev'])
  const base = await git(worktree, ['rev-parse', 'HEAD'])

  const space = makeSpace(worktree)
  const intake = makeIntake()
  const executionStore = openExecutionStore(path.join(root, 'state', 'executions.json'))
  const acquired = executionStore.acquireSeat({ space, intake, slot: makeSlot(intake) })
  const executionId = acquired.record.id
  executionStore.update(executionId, next => {
    next.worktreeId = 'worktree-1'
    next.worktreePath = worktree
    next.branch = BRANCH
    next.baseCommit = base
    next.status = 'settled'
    if (session) {
      next.sessionId = 'session-executor'
      next.originalSessionId = 'session-executor'
      next.sessions = [{ sessionId: 'session-executor', openedAt: '2026-12-21T10:01:00.000Z', reason: 'initial', replaces: null, verifiedAt: '2026-12-21T10:01:01.000Z', workspaceId: 'ws-1' }]
    }
  })
  if (releaseSeat) executionStore.releaseSeat(executionId, { reason: 'settled:latest-root-turn-ended' })

  const reviewStore = openReviewStore(path.join(root, 'state', 'reviews.json'))
  const reviewer = { sessionId: 'session-reviewer' }
  const sessionController = makeSessionController([
    { sessionId: 'session-executor', parentSessionId: undefined },
    { sessionId: 'session-reviewer', parentSessionId: undefined },
  ])
  const requirements = {
    source: 'https://github.com/acme-org/service/issues/36',
    title: 'T30 independent review and fix re-review',
    body: '初审通过即放行；未通过不得合入；初审后最多三轮修复复审；外部技能可选；独立审查能定位擅加限制、需求遗漏、无效测试与回归。',
  }
  let seq = 100
  const scene = {
    root, repo, worktree, base, space, intake, executionId, executionStore, reviewStore, reviewer, requirements, sessionController,
    async head() { return git(worktree, ['rev-parse', 'HEAD']) },
    async nativeRun(extra = {}) {
      seq += 1
      const head = await this.head()
      return { sessionId: 'session-executor', seq, command: 'node --test', exitCode: 0, cwd: fs.realpathSync(worktree), head, headBefore: head, statusBefore: '', ...extra }
    },
    async start(extra = {}) {
      return startIndependentReview({
        space, intake, executionStore, reviewStore, sessionController, executionId,
        reviewer, requirements, ...extra,
      })
    },
    async submit(reviewId, extra = {}) {
      const tests = extra.tests ?? [{ command: 'node --test' }]
      const nativeTestRuns = 'nativeTestRuns' in extra ? extra.nativeTestRuns : (tests.length > 0 ? [await this.nativeRun({ command: tests[0].command })] : [])
      const { tests: _tests, nativeTestRuns: _runs, ...rest } = extra
      return submitReviewRound({
        reviewStore, reviewId, reviewerSessionId: reviewer.sessionId,
        axes: completedAxes(), findings: [], tests, nativeTestRuns, ...rest,
      })
    },
    async deliverFix(reviewId, extra = {}) {
      return requestExecutorFix({
        reviewStore, reviewId, deliveryId: extra.deliveryId ?? 'fix-delivery-1',
        deliver: async ({ sessionId }) => ({ sessionId, outcome: 'accepted' }), ...extra,
      })
    },
    record(reviewId) { return reviewStore.getById(reviewId) },
  }
  return scene
}

async function failingRound(scene, reviewId, summary, extra = {}) {
  const tests = extra.tests ?? [{ command: 'node --test' }]
  const nativeTestRuns = extra.nativeTestRuns ?? (tests.length > 0 ? [await scene.nativeRun({ command: tests[0].command, exitCode: 1 })] : [])
  const { tests: _tests, nativeTestRuns: _runs, ...rest } = extra
  return scene.submit(reviewId, {
    findings: [{ category: 'requirement-omission', summary, evidence: '对照工单验收项，候选未覆盖。', location: 'feature.js:1' }],
    tests, nativeTestRuns, ...rest,
  })
}

test('a first-round pass releases the result but never authorizes a merge', async (t) => {
  const scene = await makeScene(t)
  const commit = await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: first candidate')
  const started = await scene.start()
  assert.equal(started.record.currentCandidate.commit, commit)
  assert.equal(started.independence.lineageCheckedFromHost, true)
  assert.deepEqual(started.candidate.changedFiles, ['feature.js'])
  const held = await scene.submit(started.record.id, { deferResult: () => ({ accepted: true, deferred: true }) })
  assert.equal(held.deferred, true)
  assert.equal(scene.record(started.record.id).status, 'in-review')
  assert.equal(scene.record(started.record.id).rounds.length, 0)
  const result = await scene.submit(started.record.id)
  assert.equal(result.round.verdict, 'pass')
  assert.equal(result.release, true)
  assert.equal(result.mergeAuthorized, false)
  assert.equal(result.fixInstruction, null)
  assert.equal(result.record.status, 'passed')
  assert.equal(result.record.mergeAuthorized, false)
  assert.equal(result.round.tests[0].exitCode, 0)
  assert.equal(result.round.tests[0].native.sessionId, 'session-executor')
  assert.equal(result.round.tests[0].native.head, commit)
  assert.deepEqual(reviewMergeGate(result.record), {
    allowed: false,
    mergeAuthorized: false,
    reason: '审查通过只放行交付；合入仍需用户针对该候选提交的明确授权。',
  })
})

test('findings, failing native tests or missing tests force a failing round', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  const withFinding = await scene.submit(started.record.id, {
    findings: [{ category: 'over-restriction', summary: '擅自把输入限制为 10 项', evidence: '需求没有上限。', location: 'feature.js:3' }],
  })
  assert.equal(withFinding.round.verdict, 'fail')
  assert.equal(withFinding.release, false)
  assert.match(withFinding.fixInstruction, /over-restriction/)

  const secondScene = await makeScene(t)
  await commitFile(secondScene.worktree, 'feature.js', 'export const value = 2\n', 'feat: candidate')
  const second = await secondScene.start()
  const failingTest = await secondScene.submit(second.record.id, { tests: [{ command: 'node --test' }], nativeTestRuns: [await secondScene.nativeRun({ exitCode: 1 })] })
  assert.equal(failingTest.round.verdict, 'fail')

  const thirdScene = await makeScene(t)
  await commitFile(thirdScene.worktree, 'feature.js', 'export const value = 3\n', 'feat: candidate')
  const third = await thirdScene.start()
  const noTests = await thirdScene.submit(third.record.id, { tests: [], nativeTestRuns: [] })
  assert.equal(noTests.round.verdict, 'fail')
})

test('the same candidate review retries its briefing and never resends an accepted receipt', async t => {
  const scene = await makeScene(t)
  const started = await scene.start({ resumeBriefing: true })
  const deliveries = []
  const deliver = async args => {
    deliveries.push(args)
    return { sessionId: args.sessionId, outcome: args.previousOutcome === 'unknown' ? 'observed' : 'unknown' }
  }
  const request = { reviewStore: scene.reviewStore, reviewId: started.record.id, deliver }
  const uncertain = await deliverReviewBriefing(request)
  assert.equal(uncertain.outcome, 'unknown')
  assert.equal((await scene.start({ resumeBriefing: true })).record.id, started.record.id)
  const [confirmed, duplicate] = await Promise.all([deliverReviewBriefing(request), deliverReviewBriefing(request)])
  assert.equal(confirmed.outcome, 'observed')
  assert.deepEqual(duplicate, confirmed)
  assert.equal(deliveries.length, 2)
  assert.equal(deliveries[1].deliveryId, deliveries[0].deliveryId)
  assert.equal(deliveries[0].sessionId, scene.reviewer.sessionId)
  assert.ok(deliveries[0].instruction.includes(scene.requirements.body))
  assert.ok(deliveries[0].instruction.includes(await scene.head()))
  assert.match(deliveries[0].instruction, new RegExp(`只依据受验版本 ${await scene.head()}`))
  assert.match(deliveries[0].instruction, /scope、uncovered、nextSteps 为字符串数组，basis 为字符串/)
  assert.match(deliveries[0].instruction, /hive_submit_review_round 会逐轮自动追加脱敏 Issue 评论.*不得再手工复制正式评论/)
  assert.match(deliveries[0].instruction, /审批待决\/被拒或回执未知时不得重试或重复发帖/)
  assert.match(deliveries[0].instruction, /hive_record_work（必填 reference、title、summary；另带 role=reviewer、kind=note、node=review、原 reviewId 与 round、evidence: \[\{url, label\?\}\]）/)
  assert.ok(deliveries[0].instruction.includes('HIVE-RESULT {"tool":"hive_submit_review_round","args":'))
  assert.match(deliveries[0].instruction, /reviewId.*axes.*checked.*findings.*tests.*commandDigest/)
  assert.match(deliveries[0].instruction, new RegExp(`git show ${await scene.head()}:<路径>`))
  assert.match(deliveries[0].instruction, /不要依据工作树中未提交或后续提交的内容/)
  const reopened = openReviewStore(path.join(scene.root, 'state', 'reviews.json'))
  assert.deepEqual(await deliverReviewBriefing({ ...request, reviewStore: reopened }), confirmed)
  assert.equal(deliveries.length, 2)
  assert.deepEqual(reopened.getById(started.record.id).rounds, [])
  assert.equal(reopened.getById(started.record.id).mergeAuthorized, false)
})

test('a review cannot pass while an axis is unchecked', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  const axes = completedAxes()
  axes.regression = { checked: false, evidence: '' }
  await assert.rejects(scene.submit(started.record.id, { axes }), (error) => error.code === 'REVIEW_AXES_INCOMPLETE' && /regression/.test(error.message))
  assert.equal(scene.record(started.record.id).rounds.length, 0)
})

test('initial briefing identifies the pinned candidate and verified plan entries for read-only delegation', async t => {
  const scene = await makeScene(t)
  const head = await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const { record } = await scene.start()
  const commentUrl = id => `${scene.requirements.source}#issuecomment-${id}`
  const workRecordStore = {
    list(filter) {
      assert.deepEqual(filter, { issueKey: record.issueKey, spaceId: record.spaceId })
      return [
        { status: 'verified', kind: 'plan', baseline: { comment: { url: commentUrl(1) } } },
        { status: 'verified', category: 'plan_adjustment', planLinked: true, receipt: { url: commentUrl(2) } },
        { status: 'unverified', category: 'plan_adjustment', planLinked: true, receipt: { url: commentUrl(3) } },
        { status: 'verified', category: 'outcome', planLinked: true, receipt: { url: commentUrl(4) } },
      ]
    },
  }
  await deliverReviewBriefing({
    reviewStore: scene.reviewStore, workRecordStore, reviewId: record.id,
    deliver: async ({ sessionId, instruction }) => {
      for (const cue of [head, scene.base, scene.worktree, scene.requirements.source, scene.requirements.body,
        commentUrl(1), commentUrl(2), 'hive-reviewer', `hive_read_review（reviewId=${record.id}）`]) {
        assert.ok(instruction.includes(cue), `briefing missing ${cue}`)
      }
      assert.ok(!instruction.includes(commentUrl(3)))
      assert.ok(!instruction.includes(commentUrl(4)))
      assert.match(instruction, /subagent 并行委派需求审查和代码审查/)
      assert.match(instruction, /只有可确认宿主给子会话继承只读权限时才委派/)
      return { sessionId, outcome: 'accepted' }
    },
  })
})

test('reviewer independence comes from the Host session lineage, not a passed parent id', async (t) => {
  const scene = await makeScene(t)
  scene.sessionController.rows.push({ sessionId: 'session-side', parentSessionId: 'session-executor' })
  scene.sessionController.rows.push({ sessionId: 'session-side-child', parentSessionId: 'session-side' })
  await assert.rejects(scene.start({ reviewer: { sessionId: 'session-side' } }), (error) => error.code === 'REVIEWER_NOT_INDEPENDENT')
  await assert.rejects(scene.start({ reviewer: { sessionId: 'session-side-child' } }), (error) => error.code === 'REVIEWER_NOT_INDEPENDENT')
  await assert.rejects(scene.start({ reviewer: { sessionId: 'session-unknown' } }), (error) => error.code === 'REVIEWER_SESSION_UNKNOWN')
  scene.sessionController.rows.push({ sessionId: 'session-parent', parentSessionId: undefined })
  scene.sessionController.rows.find(row => row.sessionId === 'session-executor').parentSessionId = 'session-parent'
  await assert.rejects(scene.start({ reviewer: { sessionId: 'session-parent' } }), (error) => error.code === 'REVIEWER_NOT_INDEPENDENT')
  // A caller-supplied parent id is ignored: the Host says this reviewer has no parent.
  const accepted = await scene.start({ reviewer: { sessionId: 'session-reviewer', parentSessionId: 'session-executor' } })
  assert.equal(accepted.independence.lineageCheckedFromHost, true)
})

test('formal review excludes current, former and helper developers after replacement, and refusal leaves room for a genuine independent reviewer', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  // The user-requested replacement keeps the previous executor in the execution history.
  scene.executionStore.update(scene.executionId, next => {
    next.sessionId = 'session-executor-2'
    next.sessions.push({ sessionId: 'session-executor-2', openedAt: '2026-12-21T11:00:00.000Z', reason: 'user-requested', replaces: 'session-executor', verifiedAt: '2026-12-21T11:00:01.000Z', workspaceId: 'ws-1' })
  })
  scene.sessionController.rows.push(
    { sessionId: 'session-executor-2', parentSessionId: undefined },
    { sessionId: 'session-dev-root', parentSessionId: undefined },
    { sessionId: 'session-old-helper', parentSessionId: 'session-executor' },
    { sessionId: 'session-old-helper-child', parentSessionId: 'session-old-helper' },
    { sessionId: 'session-new-helper', parentSessionId: 'session-executor-2' },
  )
  scene.sessionController.rows.find(row => row.sessionId === 'session-executor').parentSessionId = 'session-dev-root'
  const refused = [
    ['session-executor-2', '现任开发者'],
    ['session-executor', '历任开发者'],
    ['session-old-helper', '历任开发者'],
    ['session-old-helper-child', '历任开发者'],
    ['session-new-helper', '现任开发者'],
    ['session-dev-root', '历任开发者'],
  ]
  for (const [sessionId, reason] of refused) {
    await assert.rejects(scene.start({ reviewer: { sessionId } }), error => error.code === 'REVIEWER_NOT_INDEPENDENT' && error.message.includes(sessionId) && error.message.includes(reason))
  }
  assert.equal(scene.reviewStore.list().length, 0)

  const started = await scene.start()
  assert.equal(started.record.reviewer.sessionId, 'session-reviewer')
  assert.equal(scene.reviewStore.list().length, 1)
  const delivered = await deliverReviewBriefing({
    reviewStore: scene.reviewStore, reviewId: started.record.id,
    deliver: async ({ sessionId }) => ({ sessionId, outcome: 'accepted' }),
  })
  assert.equal(delivered.outcome, 'accepted')
  assert.equal(delivered.sessionId, 'session-reviewer')
  // The current developer cannot turn its own internal check into a formal verdict.
  const ownTest = await scene.nativeRun({ sessionId: 'session-executor-2' })
  await assert.rejects(
    scene.submit(started.record.id, { reviewerSessionId: 'session-executor-2', nativeTestRuns: [ownTest] }),
    error => error.code === 'REVIEWER_MISMATCH',
  )
  const result = await scene.submit(started.record.id, { nativeTestRuns: [await scene.nativeRun({ sessionId: 'session-executor-2' })] })
  assert.equal(result.round.verdict, 'pass')
  assert.equal(result.round.reviewerSessionId, 'session-reviewer')
})

test('review fails closed when a historical developer session is missing from the Host list, and recovers once the record is restored', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  scene.executionStore.update(scene.executionId, next => {
    next.sessionId = 'session-executor-2'
    next.sessions.push({ sessionId: 'session-executor-2', openedAt: '2026-12-21T11:00:00.000Z', reason: 'user-requested', replaces: 'session-executor', verifiedAt: '2026-12-21T11:00:01.000Z', workspaceId: 'ws-1' })
  })
  scene.sessionController.rows.push({ sessionId: 'session-executor-2', parentSessionId: undefined })
  const oldIndex = scene.sessionController.rows.findIndex(row => row.sessionId === 'session-executor')
  const [removed] = scene.sessionController.rows.splice(oldIndex, 1)
  await assert.rejects(
    scene.start({ reviewer: { sessionId: 'session-reviewer' } }),
    error => error.code === 'REVIEWER_LINEAGE_UNVERIFIED' && error.message.includes('session-executor') && error.message.includes('历任开发者'),
  )
  assert.equal(scene.reviewStore.list().length, 0)
  scene.sessionController.rows.splice(oldIndex, 0, removed)
  const accepted = await scene.start({ reviewer: { sessionId: 'session-reviewer' } })
  assert.equal(accepted.record.reviewer.sessionId, 'session-reviewer')
})

test('starting requires a released seat, a session, a clean matching worktree and the original requirements', async (t) => {
  const held = await makeScene(t, { releaseSeat: false })
  await commitFile(held.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  await assert.rejects(held.start(), (error) => error.code === 'EXECUTION_NOT_SETTLED')

  const noSession = await makeScene(t, { session: false })
  await assert.rejects(noSession.start(), (error) => error.code === 'EXECUTION_SESSION_REQUIRED')

  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  await assert.rejects(scene.start({ requirements: { source: scene.requirements.source, title: scene.requirements.title, body: '  ' } }), (error) => error.code === 'REQUIREMENTS_REQUIRED')
  await assert.rejects(scene.start({ sessionController: null }), (error) => error.code === 'SESSION_CONTROLLER_REQUIRED')
  fs.writeFileSync(path.join(scene.worktree, 'dirty.txt'), 'uncommitted\n')
  await assert.rejects(scene.start(), (error) => error.code === 'WORKTREE_DIRTY')
  fs.rmSync(path.join(scene.worktree, 'dirty.txt'))
  await git(scene.worktree, ['checkout', '-b', 'wrong-branch'])
  await assert.rejects(scene.start(), (error) => error.code === 'WORKTREE_BRANCH_MISMATCH')
})

test('a candidate that moves during review is an unacknowledged manual change and cannot be judged', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  await commitFile(scene.worktree, 'feature.js', 'export const value = 2\n', 'feat: moved while reviewing')
  await assert.rejects(scene.submit(started.record.id), (error) => error.code === 'MANUAL_CHANGE_UNACKNOWLEDGED')
  assert.equal(scene.record(started.record.id).rounds.length, 0)
})

test('ambiguous native runs identify usable result sequences without choosing a verdict', async t => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const { record } = await scene.start()
  const runs = [await scene.nativeRun({ seq: 12, exitCode: 1 }), await scene.nativeRun({ seq: 18 }),
    await scene.nativeRun({ seq: 999, sessionId: 'other' })]
  await assert.rejects(scene.submit(record.id, { nativeTestRuns: runs }), error => {
    assert.equal(error.code, 'TEST_EVIDENCE_AMBIGUOUS')
    assert.match(error.message, /nativeSeq=12.*退出码 1/)
    assert.match(error.message, /nativeSeq=18.*退出码 0/)
    assert.doesNotMatch(error.message, /999/)
    return true
  })
  assert.equal(scene.record(record.id).rounds.length, 0)
  await scene.submit(record.id, { nativeTestRuns: runs, tests: [{ command: 'node --test', nativeSeq: 12 }] })
  assert.equal(scene.record(record.id).rounds[0].verdict, 'fail')
})

test('a model-declared exit code or stale native run is never trusted', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  await assert.rejects(
    scene.submit(started.record.id, { tests: [{ command: 'node --test', exitCode: 0 }] }),
    (error) => error.code === 'MODEL_EXIT_CODE_NOT_TRUSTED',
  )
  await assert.rejects(
    scene.submit(started.record.id, { tests: [{ command: 'node --test' }], nativeTestRuns: null }),
    (error) => error.code === 'TEST_EVIDENCE_UNVERIFIED',
  )
  await assert.rejects(
    scene.submit(started.record.id, { tests: [{ command: 'node --test' }], nativeTestRuns: [await scene.nativeRun({ head: scene.base, headBefore: scene.base })] }),
    (error) => error.code === 'TEST_EVIDENCE_STALE',
  )
  await assert.rejects(
    scene.submit(started.record.id, { tests: [{ command: 'node --test' }], nativeTestRuns: [await scene.nativeRun({ cwd: scene.repo })] }),
    (error) => error.code === 'TEST_EVIDENCE_FOREIGN_WORKTREE',
  )
  await assert.rejects(
    scene.submit(started.record.id, { tests: [{ command: 'node --test' }], nativeTestRuns: [await scene.nativeRun({ sessionId: 'session-reviewer' })] }),
    (error) => error.code === 'TEST_EVIDENCE_FOREIGN_SESSION',
  )
  assert.equal(scene.record(started.record.id).rounds.length, 0)
})

test('a run whose candidate moved mid-test or ran against uncommitted content is not candidate evidence', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  const reviewId = started.record.id
  const head = await scene.head()
  await assert.rejects(
    scene.submit(reviewId, { tests: [{ command: 'node --test' }], nativeTestRuns: [await scene.nativeRun({ headBefore: scene.base })] }),
    (error) => error.code === 'TEST_EVIDENCE_CANDIDATE_MOVED',
  )
  await assert.rejects(
    scene.submit(reviewId, { tests: [{ command: 'node --test' }], nativeTestRuns: [await scene.nativeRun({ statusBefore: ' M feature.js\n' })] }),
    (error) => error.code === 'TEST_EVIDENCE_DIRTY_WORKTREE',
  )
  await assert.rejects(
    scene.submit(reviewId, { tests: [{ command: 'node --test' }], nativeTestRuns: [await scene.nativeRun({ headBefore: undefined })] }),
    (error) => error.code === 'TEST_EVIDENCE_UNVERIFIED',
  )
  assert.equal(scene.record(reviewId).rounds.length, 0)
  // Binding from an unrelated commit action is not trusted either.
  await assert.rejects(
    scene.submit(reviewId, { tests: [{ command: 'git commit -m fix' }], nativeTestRuns: [await scene.nativeRun({ command: 'git commit -m fix', headBefore: head, statusBefore: '' })] }),
    (error) => error.code === 'TEST_EVIDENCE_UNTRUSTED_COMMAND',
  )
  const passing = await scene.submit(reviewId)
  assert.equal(passing.round.verdict, 'pass')
})

test('an incomplete Host lineage reports unverifiable instead of trusting unknown rows', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  // Executor missing from the list: lineage cannot be verified.
  const noExecutor = makeSessionController([{ sessionId: 'session-reviewer', parentSessionId: undefined }])
  await assert.rejects(scene.start({ sessionController: noExecutor }), (error) => error.code === 'REVIEWER_LINEAGE_UNVERIFIED')
  // A missing intermediate ancestor row is never read as "no parent".
  const gap = makeSessionController([
    { sessionId: 'session-executor', parentSessionId: 'session-missing' },
    { sessionId: 'session-reviewer', parentSessionId: undefined },
  ])
  await assert.rejects(scene.start({ sessionController: gap }), (error) => error.code === 'REVIEWER_LINEAGE_UNVERIFIED' && /session-missing/.test(error.message))
  // Unrelated reviewer still accepted; side fork still rejected (existing path).
  const ok = await scene.start()
  assert.equal(ok.independence.lineageCheckedFromHost, true)
})

test('findings locate over-restriction, requirement omission, invalid test and regression, then the original executor fixes and round two passes', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const limit = 10\n', 'feat: first candidate')
  const started = await scene.start()
  const first = await scene.submit(started.record.id, {
    findings: [
      { category: 'over-restriction', summary: '擅自把数量上限设为 10', evidence: '工单没有数量上限。', location: 'feature.js:1' },
      { category: 'requirement-omission', summary: '没有实现失败路径', evidence: '验收项要求失败时保留现场。', location: 'feature.js:1' },
      { category: 'invalid-test', summary: '测试没有断言，任何实现都会通过', evidence: 'assert 未调用。', location: 'tests/feature.test.mjs:4' },
      { category: 'regression', summary: '既有导出被改名', evidence: '旧调用方仍引用 value。', location: 'feature.js:2' },
    ],
    tests: [{ command: 'node --test' }],
    nativeTestRuns: [await scene.nativeRun()],
    skills: ['code-review'],
  })
  assert.equal(first.round.verdict, 'fail')
  assert.equal(first.record.status, 'fix-requested')
  assert.deepEqual(first.round.findings.map(item => item.category), ['over-restriction', 'requirement-omission', 'invalid-test', 'regression'])
  assert.deepEqual(first.round.skills, ['code-review'])
  assert.match(first.fixInstruction, /HIVE-REVIEW-FIX/)
  assert.match(first.fixInstruction, /不得修改需求/)
  assert.match(first.fixInstruction, /round=1\/3 repair=1\/2/)

  const delivered = await scene.deliverFix(started.record.id)
  assert.equal(delivered.fixRequest.sessionId, 'session-executor')
  assert.equal(delivered.fixRequest.deliveryId, 'fix-delivery-1')

  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\nexport function onFailure() { return null }\n', 'fix: keep failure scene and restore export')
  const resubmitted = await resubmitForReview({ reviewStore: scene.reviewStore, reviewId: started.record.id })
  assert.equal(resubmitted.round, 2)
  const second = await scene.submit(started.record.id)
  assert.equal(second.round.verdict, 'pass')
  assert.equal(second.record.status, 'passed')
  assert.equal(second.mergeAuthorized, false)
  assert.equal(second.record.rounds.length, 2)
  const repeated = await scene.deliverFix(started.record.id, { deliver: async () => { throw new Error('a settled key must not be sent again') } })
  assert.equal(repeated.resent, false)
  assert.equal(repeated.fixRequest.deliveryId, 'fix-delivery-1')
})

test('unknown, rejected or exceptional fix deliveries never enable re-review', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  await failingRound(scene, started.record.id, '需求遗漏')
  const reviewId = started.record.id

  await assert.rejects(scene.deliverFix(reviewId, { deliver: async ({ sessionId }) => ({ sessionId, outcome: 'unknown' }) }), (error) => error.code === 'FIX_NOT_ACCEPTED')
  assert.equal(scene.record(reviewId).rounds.at(-1).fixRequest, null)
  assert.equal(scene.record(reviewId).rounds.at(-1).fixAttempts.at(-1).outcome, 'unknown')
  await assert.rejects(resubmitForReview({ reviewStore: scene.reviewStore, reviewId }), (error) => error.code === 'FIX_NOT_DELIVERED')

  await assert.rejects(scene.deliverFix(reviewId, { deliver: async () => ({ sessionId: 'session-other', outcome: 'accepted' }) }), (error) => error.code === 'FIX_NOT_TO_EXECUTOR')
  await assert.rejects(scene.deliverFix(reviewId, { deliver: async () => { throw new Error('transport reset') } }), (error) => error.code === 'FIX_DELIVERY_FAILED')
  assert.equal(scene.record(reviewId).rounds.at(-1).fixAttempts.at(-1).outcome, 'error')
  await assert.rejects(scene.deliverFix(reviewId, { deliveryId: 'different-key' }), (error) => error.code === 'FIX_DELIVERY_KEY_MISMATCH')

  let calls = 0
  const accepted = await scene.deliverFix(reviewId, { deliver: async ({ sessionId }) => { calls += 1; return { sessionId, outcome: 'accepted' } } })
  assert.equal(accepted.fixRequest.status, 'accepted')
  const repeated = await scene.deliverFix(reviewId, { deliver: async () => { calls += 1; return { sessionId: 'session-executor', outcome: 'accepted' } } })
  assert.equal(repeated.resent, false)
  assert.equal(calls, 1)
})

test('resubmission refuses an unchanged, dirty or out-of-base candidate', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  await failingRound(scene, started.record.id, '需求遗漏')
  await scene.deliverFix(started.record.id)
  await assert.rejects(resubmitForReview({ reviewStore: scene.reviewStore, reviewId: started.record.id }), (error) => error.code === 'CANDIDATE_UNCHANGED')
  fs.writeFileSync(path.join(scene.worktree, 'feature.js'), 'export const value = 2\n')
  await assert.rejects(resubmitForReview({ reviewStore: scene.reviewStore, reviewId: started.record.id }), (error) => error.code === 'WORKTREE_DIRTY')
  await git(scene.worktree, ['add', 'feature.js'])
  await git(scene.worktree, ['commit', '-m', 'fix: real change'])
  const resubmitted = await resubmitForReview({ reviewStore: scene.reviewStore, reviewId: started.record.id })
  assert.equal(resubmitted.round, 2)
})

test('a rewritten candidate outside the original start point is refused on resubmission', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  await failingRound(scene, started.record.id, '需求遗漏')
  await scene.deliverFix(started.record.id)
  await git(scene.worktree, ['checkout', '--orphan', 'rewritten'])
  fs.writeFileSync(path.join(scene.worktree, 'other.js'), 'export const other = 1\n')
  await git(scene.worktree, ['add', 'other.js'])
  await git(scene.worktree, ['commit', '-m', 'unrelated root'])
  await git(scene.worktree, ['branch', '-M', BRANCH])
  await assert.rejects(resubmitForReview({ reviewStore: scene.reviewStore, reviewId: started.record.id }), (error) => error.code === 'CANDIDATE_BASE_MISMATCH')
})

test('the third failed formal review stops the loop and no fourth verdict is accepted', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 0\n', 'feat: candidate')
  const started = await scene.start()
  let result
  for (let round = 1; round <= MAX_REVIEW_ROUNDS; round += 1) {
    result = await failingRound(scene, started.record.id, `第 ${round} 次审查仍有需求遗漏`)
    if (round < MAX_REVIEW_ROUNDS) {
      await scene.deliverFix(started.record.id, { deliveryId: `fix-${round}` })
      await commitFile(scene.worktree, 'feature.js', `export const value = ${round}\n`, `fix: round ${round}`)
      await resubmitForReview({ reviewStore: scene.reviewStore, reviewId: started.record.id })
    }
  }
  assert.equal(result.round.round, MAX_REVIEW_ROUNDS)
  assert.equal(result.loopStopped, true)
  assert.equal(result.release, false)
  assert.equal(result.record.status, 'adjudication-required')
  assert.equal(result.adjudication.required, true)
  assert.equal(result.fixInstruction, null)
  assert.equal(result.record.mergeAuthorized, false)
  assert.equal(result.record.rounds.length, 1 + MAX_REPAIR_ROUNDS)
  await assert.rejects(resubmitForReview({ reviewStore: scene.reviewStore, reviewId: started.record.id }), (error) => error.code === 'REVIEW_NOT_AWAITING_FIX')
  await assert.rejects(scene.deliverFix(started.record.id), (error) => error.code === 'FIX_NOT_REQUESTED')
})

test('external review skills stay optional', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  const result = await scene.submit(started.record.id)
  assert.deepEqual(result.round.skills, [])
  assert.equal(result.round.verdict, 'pass')
})

test('concurrent submissions judge exactly one round', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  const outcomes = await Promise.allSettled([scene.submit(started.record.id), scene.submit(started.record.id)])
  assert.equal(outcomes.filter(item => item.status === 'fulfilled').length, 1)
  assert.equal(outcomes.filter(item => item.status === 'rejected').length, 1)
  assert.equal(scene.record(started.record.id).rounds.length, 1)
})

test('corrupt, duplicated or merge-authorized persisted reviews fail closed', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  await scene.submit(started.record.id)
  const file = path.join(scene.root, 'state', 'reviews.json')
  const original = fs.readFileSync(file, 'utf8')
  const document = JSON.parse(original)
  document.reviews.push(structuredClone(document.reviews[0]))
  fs.writeFileSync(file, JSON.stringify(document))
  assert.throws(() => openReviewStore(file), /invalid review store/)
  const unauthorized = JSON.parse(original)
  unauthorized.reviews[0].mergeAuthorized = true
  fs.writeFileSync(file, JSON.stringify(unauthorized))
  assert.throws(() => openReviewStore(file), /invalid review store/)
})

test('three consecutive formal failures trigger adjudication even with different findings, while non-formal errors and duplicate receipts do not count', async (t) => {
  assert.equal(MAX_REPAIR_ROUNDS, 2)
  assert.equal(MAX_REVIEW_ROUNDS, 3)
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 0\n', 'feat: candidate')
  const started = await scene.start()

  // Incomplete axes (no formal conclusion) must not count as a failed round.
  const incompleteAxes = completedAxes()
  incompleteAxes.regression = { checked: false, evidence: '' }
  await assert.rejects(
    scene.submit(started.record.id, { axes: incompleteAxes, findings: [], tests: [{ command: 'node --test' }], nativeTestRuns: [await scene.nativeRun({ exitCode: 0 })] }),
    error => error.code === 'REVIEW_AXES_INCOMPLETE',
  )
  assert.equal(scene.record(started.record.id).rounds.length, 0)

  // Unverified test run (technical/evidence failure) must not count as a failed round.
  await assert.rejects(
    scene.submit(started.record.id, { findings: [], tests: [{ command: 'node --test' }], nativeTestRuns: [] }),
    error => error.code === 'TEST_EVIDENCE_UNVERIFIED',
  )
  assert.equal(scene.record(started.record.id).rounds.length, 0)

  // Round 1 (initial): fail with requirement-omission.
  const r1 = await failingRound(scene, started.record.id, '初审需求遗漏')
  assert.equal(r1.round.round, 1)
  assert.equal(r1.remainingRepairRounds, 2)
  assert.equal(r1.loopStopped, false)
  // Duplicate submission while awaiting fix must not increment rounds.
  await assert.rejects(failingRound(scene, started.record.id, '重复回执'), error => error.code === 'REVIEW_NOT_IN_REVIEW')
  assert.equal(scene.record(started.record.id).rounds.length, 1)

  // Round 2 (repair 1): fail with a DIFFERENT category/finding.
  await scene.deliverFix(started.record.id, { deliveryId: 'fix-1' })
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'fix: r1')
  await resubmitForReview({ reviewStore: scene.reviewStore, reviewId: started.record.id })
  const r2 = await scene.submit(started.record.id, {
    findings: [{ category: 'regression', summary: '复审出现回归', evidence: '旧用例失败', location: 'feature.js:2' }],
    tests: [{ command: 'node --test' }],
    nativeTestRuns: [await scene.nativeRun({ exitCode: 1 })],
  })
  assert.equal(r2.round.round, 2)
  assert.equal(r2.remainingRepairRounds, 1)
  assert.equal(r2.loopStopped, false)

  // Round 3 (repair 2): fail with yet another DIFFERENT finding -> stops the loop.
  await scene.deliverFix(started.record.id, { deliveryId: 'fix-2' })
  await commitFile(scene.worktree, 'feature.js', 'export const value = 2\n', 'fix: r2')
  await resubmitForReview({ reviewStore: scene.reviewStore, reviewId: started.record.id })
  const r3 = await scene.submit(started.record.id, {
    findings: [{ category: 'spec-deviation', summary: '二修仍偏离规格', evidence: '接口参数不一致', location: 'feature.js:3' }],
    tests: [{ command: 'node --test' }],
    nativeTestRuns: [await scene.nativeRun({ exitCode: 1 })],
  })
  assert.equal(r3.round.round, 3)
  assert.equal(r3.remainingRepairRounds, 0)
  assert.equal(r3.loopStopped, true)
  assert.equal(r3.record.status, 'adjudication-required')
  assert.equal(r3.adjudication.required, true)
  assert.equal(r3.record.rounds.length, 3)
  await assert.rejects(failingRound(scene, started.record.id, '第四轮不应接受'), error => error.code === 'REVIEW_NOT_IN_REVIEW')
})

test('a fix instruction names the original executor and every located finding', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'feature.js', 'export const value = 1\n', 'feat: candidate')
  const started = await scene.start()
  const result = await failingRound(scene, started.record.id, '缺少失败路径')
  const instruction = buildFixInstruction(result.record, result.round)
  assert.match(instruction, /executor=session-executor/)
  assert.match(instruction, /feature\.js:1/)
  assert.match(instruction, /缺少失败路径/)
  assert.match(instruction, /本轮主审确认的清单修复根因/)
  assert.match(instruction, /审查通过不等于获得合入授权/)
})
