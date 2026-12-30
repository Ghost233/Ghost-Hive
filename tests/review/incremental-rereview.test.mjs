import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore, REVIEW_AXES, MAX_REVIEW_ROUNDS, MAX_REPAIR_ROUNDS } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import { openAdjudicationStore } from '../../plugin/dsh-ghost-hive/lib/adjudicate-store.js'
import { startAdjudication, submitAdjudication } from '../../plugin/dsh-ghost-hive/lib/adjudicate.js'
import {
  startIndependentReview,
  deliverReviewBriefing,
  submitReviewRound,
  requestExecutorFix,
  resubmitForReview,
  replaceReviewer,
  reviewBriefingDeliveryId,
} from '../../plugin/dsh-ghost-hive/lib/review.js'
import { createReviewAutoRereview } from '../../plugin/dsh-ghost-hive/lib/review/auto-rereview.js'

const execFileAsync = promisify(execFile)
const BRANCH = 'issue/280-incremental-rereview'

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 })
  return stdout.trim()
}

function makeSpace(worktreePath) {
  return {
    id: 'space-1',
    name: 'Incremental Review Space',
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

function makeIntake(number = 280) {
  return {
    id: 'intake-' + number,
    spaceId: 'space-1',
    spaceName: 'Incremental Review Space',
    mainSessionId: 'session-main',
    repoKey: 'github.com/acme-org/service',
    host: 'github.com',
    owner: 'acme-org',
    repo: 'service',
    number,
    url: `https://github.com/acme-org/service/issues/${number}`,
    title: '保留所有匹配项并维持原始顺序',
    issueState: 'OPEN',
    takeover: { state: 'taken-over', takenOverAt: '2026-12-29T00:00:00.000Z', sessionId: 'session-main', model: null },
    startIntent: { requested: true, requestedAt: '2026-12-29T00:00:01.000Z', sessionId: 'session-main', model: null },
    activity: [],
    createdAt: '2026-12-29T00:00:00.000Z',
    updatedAt: '2026-12-29T00:00:01.000Z',
  }
}

function completedAxes() {
  return Object.fromEntries(REVIEW_AXES.map(key => [key, { checked: true, evidence: `${key} 已对照受验候选核对。` }]))
}

function nativeTestRun({ command, head, cwd, exitCode = 0, sessionId = 'session-executor', seq = 1 }) {
  const realCwd = fs.realpathSync(cwd)
  return { sessionId, seq, command, exitCode, cwd: realCwd, head, headBefore: head, statusBefore: '' }
}

async function commitFile(worktree, name, content, message) {
  const target = path.join(worktree, name)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content)
  await git(worktree, ['add', name])
  await git(worktree, ['commit', '-m', message])
  return git(worktree, ['rev-parse', 'HEAD'])
}

function makeNativeController(sessionIds = ['session-main', 'session-executor', 'session-reviewer-1', 'session-reviewer-2', 'session-adjudicator']) {
  const rows = sessionIds.map(sessionId => ({ sessionId, parentSessionId: undefined }))
  const controller = {
    rows,
    prompts: [],
    async list() { return { items: rows.map(row => ({ ...row })) } },
    async prompt(request) {
      controller.prompts.push({ sessionId: request.sessionId, deliveryId: request.requestId, text: request.content?.[0]?.text ?? '' })
      return { accepted: true }
    },
    async events() { return { records: [], hasMore: false } },
    async state() { return { running: false, queue: [], pendingInput: [], active: true } },
  }
  return controller
}

async function makeScene(t, { number = 280 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-inc-rereview-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const repo = path.join(root, 'checkout')
  fs.mkdirSync(repo)
  await git(repo, ['init', '-b', 'main'])
  await git(repo, ['config', 'user.email', 'hive@example.test'])
  await git(repo, ['config', 'user.name', 'Hive Test'])
  await commitFile(repo, 'README.md', '# service\n', 'initial')
  await git(repo, ['checkout', '-b', 'dev'])
  const baseCommit = await commitFile(repo, 'src/filter.js', 'export function selectMatches(items, pred) { return items.filter(pred) }\n', 'dev base')
  const worktree = path.join(root, 'wt')
  await git(repo, ['worktree', 'add', '-b', BRANCH, worktree, 'dev'])
  const space = makeSpace(worktree)
  const intake = makeIntake(number)
  const executionStore = openExecutionStore(path.join(root, 'state', 'executions.json'))
  const acquired = executionStore.acquireSeat({
    space, intake, slot: { slotId: 'slot-1', status: 'granted', spaceId: space.id, issueKey: intake.repoKey + '#' + intake.number },
  })
  const executionId = acquired.record.id
  executionStore.update(executionId, next => {
    next.worktreeId = 'worktree-1'
    next.worktreePath = worktree
    next.branch = BRANCH
    next.baseCommit = baseCommit
    next.status = 'settled'
    next.sessionId = 'session-executor'
    next.originalSessionId = 'session-executor'
    next.sessions = [{ sessionId: 'session-executor', openedAt: '2026-12-29T00:01:00.000Z', reason: 'initial', replaces: null, verifiedAt: '2026-12-29T00:01:01.000Z', workspaceId: 'ws-1' }]
  })
  executionStore.releaseSeat(executionId, { reason: 'settled:latest-root-turn-ended' })
  const reviewStore = openReviewStore(path.join(root, 'state', 'reviews.json'))
  const adjudicationStore = openAdjudicationStore(path.join(root, 'state', 'adjudications.json'))
  const sessionController = makeNativeController()
  const requirements = {
    source: intake.url,
    title: intake.title,
    body: '原始需求：返回所有匹配项并保持输入顺序；不得静默截断到 10 项。',
  }
  async function startReview(reviewerId = 'session-reviewer-1') {
    const started = await startIndependentReview({
      space, intake, executionStore, reviewStore, adjudicationStore, sessionController,
      executionId, reviewer: { sessionId: reviewerId }, requirements,
    })
    return started.record
  }
  return {
    root, repo, worktree, baseCommit, space, intake, requirements,
    executionStore, reviewStore, adjudicationStore, sessionController,
    executionId, startReview,
  }
}

function assertRereviewBriefingEntries(text, { reviewId, issueKey, fromCommit, toCommit, baseCommit, filePath }) {
  assert.match(text, /hive-reviewer/)
  assert.equal(text.split('hive-reviewer').length - 1, 1, 'role skill pointer must appear once')
  assert.match(text, /未注册该 Skill|无需等待注册/)
  assert.doesNotMatch(text, /改变原有顺序/)
  assert.match(text, /原始需求：返回所有匹配项并保持输入顺序/)
  assert.ok(text.includes(fromCommit), 'briefing must include previous candidate commit')
  assert.ok(text.includes(toCommit), 'briefing must include current candidate commit')
  const incCmd = `git diff ${fromCommit}..${toCommit}`
  const firstDiffIdx = text.indexOf('git diff ')
  const incDiffIdx = text.indexOf(incCmd)
  assert.ok(incDiffIdx >= 0, 'briefing must include diff command entry')
  assert.equal(firstDiffIdx, incDiffIdx, 'first git diff command must be the incremental range, not optional baseline full diff')
  assert.ok(text.includes(`git show ${toCommit}:`), 'briefing must include show command entry')
  assert.match(text, /真实修复补丁/)
  assert.match(text, /受影响行为/)
  if (baseCommit && baseCommit !== fromCommit) {
    const fullCmd = `git diff --name-status ${baseCommit}..${toCommit}`
    const fullDiffIdx = text.indexOf(fullCmd)
    assert.ok(fullDiffIdx > incDiffIdx, 'full-range scope expansion command must follow the primary incremental diff command')
    assert.match(text, /不代替|不能替代/)
  }
  assert.ok(text.includes(filePath), 'briefing must include changed file path')
  assert.match(text, /hive_read_review/)
  assert.match(text, new RegExp(reviewId))
  assert.match(text, /candidateTestRuns/)
  assert.match(text, /hive_read_work_records/)
  assert.ok(text.includes(issueKey), 'briefing must include issueKey for work records')
  assert.match(text, /扩大范围/)
  assert.match(text, /新回归/)
  assert.match(text, /priorFindingId/)
  assert.match(text, /newEvidence/)
}

test('initial review briefing stays distinct from re-review-only sections', async (t) => {
  const scene = await makeScene(t)
  await commitFile(scene.worktree, 'src/filter.js', 'export const selectMatches = (items, p) => items.filter(p).slice(0, 10)\n', 'feat: filter')
  const record = await scene.startReview('session-reviewer-1')
  const sent = []
  await deliverReviewBriefing({
    reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore, reviewId: record.id,
    deliver: async args => { sent.push(args); return { sessionId: args.sessionId, outcome: 'accepted' } },
  })
  assert.equal(sent.length, 1)
  assert.doesNotMatch(sent[0].instruction, /复审指引入口/)
  assert.doesNotMatch(sent[0].instruction, /增量差异入口/)
  assert.doesNotMatch(sent[0].instruction, /最新测试证据入口/)
  assert.doesNotMatch(sent[0].instruction, /补充范围（可选/)
  assert.doesNotMatch(sent[0].instruction, /真实修复补丁/)
  assert.equal(sent[0].instruction.split('hive-reviewer').length - 1, 1, 'initial briefing includes role skill pointer once')
  assert.match(sent[0].instruction, /角色 Skill：hive-reviewer/)
  assert.match(sent[0].instruction, /计划调整入口：/)
})

test('automatic re-review delivers complete briefing, accepts fix with fresh test, rejects old-candidate test, and enforces six axes', async (t) => {
  const scene = await makeScene(t)
  const c1 = await commitFile(scene.worktree, 'src/filter.js', 'export const selectMatches = (items, p) => items.filter(p).slice(0, 10)\n', 'feat: filter with truncation')
  const record = await scene.startReview('session-reviewer-1')
  const r1 = await submitReviewRound({
    reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore, reviewId: record.id,
    reviewerSessionId: 'session-reviewer-1', axes: completedAxes(),
    findings: [{ category: 'requirement-omission', summary: '超过十项时静默截断', evidence: 'slice(0, 10) 丢弃第 11 项及之后结果', location: 'src/filter.js:1' }],
    tests: [{ command: 'node --test test/filter.test.mjs' }],
    nativeTestRuns: [nativeTestRun({ command: 'node --test test/filter.test.mjs', head: c1, cwd: scene.worktree, seq: 1 })],
  })
  const findingId = r1.round.findings[0].id
  await requestExecutorFix({
    reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore, reviewId: record.id,
    deliveryId: 'fix-1', deliver: async args => ({ sessionId: args.sessionId, outcome: 'accepted' }),
  })
  const c2 = await commitFile(scene.worktree, 'src/filter.js', 'export const selectMatches = (items, p) => items.filter(p)\n', 'fix: remove truncation and keep order')
  const autoRereview = createReviewAutoRereview({
    reviewStore: scene.reviewStore, executionStore: scene.executionStore, adjudicationStore: scene.adjudicationStore,
    nativeServices: () => ({ sessionController: scene.sessionController }),
  })
  const res = await autoRereview.processPending()
  assert.equal(res.results.length, 1)
  assert.equal(res.results[0].outcome, 'advanced')
  assert.equal(res.results[0].round, 2)
  assert.equal(scene.sessionController.prompts.length, 1)
  const briefing = scene.sessionController.prompts[0].text
  assertRereviewBriefingEntries(briefing, {
    reviewId: record.id, issueKey: record.issueKey, fromCommit: c1, toCommit: c2, baseCommit: scene.baseCommit, filePath: 'src/filter.js',
  })
  assert.ok(briefing.includes(findingId), 're-review briefing must include prior finding id for priorFindingId')
  assert.match(briefing, /超过十项时静默截断/)
  assert.match(briefing, /slice\(0, 10\) 丢弃第 11 项及之后结果/)
  assert.match(briefing, /差异统计/)
  assert.match(briefing, /失效测试证据/)
  assert.ok(briefing.includes(c1))
  assert.match(briefing, /受影响证据/)

  // Old-candidate test evidence must be rejected on c2.
  await assert.rejects(
    () => submitReviewRound({
      reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore, reviewId: record.id,
      reviewerSessionId: 'session-reviewer-1', axes: completedAxes(), findings: [],
      tests: [{ command: 'node --test test/filter.test.mjs' }],
      nativeTestRuns: [nativeTestRun({ command: 'node --test test/filter.test.mjs', head: c1, cwd: scene.worktree, seq: 1 })],
    }),
    err => /当前候选|候选|NATIVE_TEST|TEST_EVIDENCE/.test(String(err.code) + ' ' + String(err.message)),
  )

  // Six-axes completeness remains enforced.
  const incompleteAxes = completedAxes()
  incompleteAxes.regression = { checked: false, evidence: '' }
  await assert.rejects(
    () => submitReviewRound({
      reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore, reviewId: record.id,
      reviewerSessionId: 'session-reviewer-1', axes: incompleteAxes, findings: [],
      tests: [{ command: 'node --test test/filter.test.mjs' }],
      nativeTestRuns: [nativeTestRun({ command: 'node --test test/filter.test.mjs', head: c2, cwd: scene.worktree, seq: 2 })],
    }),
    err => err.code === 'REVIEW_AXES_INCOMPLETE',
  )

  // Fix with fresh c2 native test and empty skills/subagent reports passes and ends rework.
  const passed = await submitReviewRound({
    reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore, reviewId: record.id,
    reviewerSessionId: 'session-reviewer-1', axes: completedAxes(), findings: [], skills: [],
    tests: [{ command: 'node --test test/filter.test.mjs' }],
    nativeTestRuns: [nativeTestRun({ command: 'node --test test/filter.test.mjs', head: c2, cwd: scene.worktree, seq: 2 })],
  })
  assert.equal(passed.record.status, 'passed')
  assert.equal(passed.mergeAuthorized, false)

  // Duplicate processPending does not resend or advance.
  const dup = await autoRereview.processPending()
  assert.equal(dup.results.length, 0)
  assert.equal(scene.sessionController.prompts.length, 1)
})

test('manual re-review surfaces new regression in round 2, preserves full round 1+2 history in round 3, and stops at MAX_REVIEW_ROUNDS (#271)', async (t) => {
  const scene = await makeScene(t)
  const c1 = await commitFile(scene.worktree, 'src/filter.js', 'export const selectMatches = (items, p) => items.filter(p).slice(0, 10)\n', 'feat: truncate')
  const record = await scene.startReview('session-reviewer-1')
  const r1 = await submitReviewRound({
    reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore, reviewId: record.id,
    reviewerSessionId: 'session-reviewer-1', axes: completedAxes(),
    findings: [{ category: 'requirement-omission', summary: '静默截断到 10 项', evidence: 'slice(0, 10)', location: 'src/filter.js:1' }],
    tests: [{ command: 'node --test' }],
    nativeTestRuns: [nativeTestRun({ command: 'node --test', head: c1, cwd: scene.worktree, seq: 1 })],
  })
  await requestExecutorFix({
    reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore, reviewId: record.id,
    deliveryId: 'fix-r1', deliver: async args => ({ sessionId: args.sessionId, outcome: 'accepted' }),
  })

  const c2 = await commitFile(scene.worktree, 'src/filter.js', 'export const selectMatches = (items, p) => items.filter(p).reverse()\n', 'fix: remove truncation but reverse order')
  await resubmitForReview({
    reviewStore: scene.reviewStore, reviewId: record.id, executionStore: scene.executionStore, actorSessionId: 'session-executor',
    requireNewCommitFrom: c1, rejectCandidateReuse: true,
  })
  const sent = []
  await deliverReviewBriefing({
    reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore, reviewId: record.id,
    deliver: async args => { sent.push(args); return { sessionId: args.sessionId, outcome: 'accepted' } },
  })
  assertRereviewBriefingEntries(sent[0].instruction, {
    reviewId: record.id, issueKey: record.issueKey, fromCommit: c1, toCommit: c2, baseCommit: scene.baseCommit, filePath: 'src/filter.js',
  })

  const r2 = await submitReviewRound({
    reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore, reviewId: record.id,
    reviewerSessionId: 'session-reviewer-1', axes: completedAxes(),
    findings: [{ category: 'regression', summary: '修复截断时反转了原始顺序', evidence: 'reverse() 改变了输入项顺序', location: 'src/filter.js:1' }],
    tests: [{ command: 'node --test' }],
    nativeTestRuns: [nativeTestRun({ command: 'node --test', head: c2, cwd: scene.worktree, seq: 2 })],
  })
  assert.equal(r2.record.status, 'fix-requested')
  await requestExecutorFix({
    reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore, reviewId: record.id,
    deliveryId: 'fix-r2', deliver: async args => ({ sessionId: args.sessionId, outcome: 'accepted' }),
  })

  const c3 = await commitFile(scene.worktree, 'src/filter.js', 'export const selectMatches = (items, p) => [...items].reverse().filter(p)\n', 'fix: still reversed')
  await resubmitForReview({
    reviewStore: scene.reviewStore, reviewId: record.id, executionStore: scene.executionStore, actorSessionId: 'session-executor',
    requireNewCommitFrom: c2, rejectCandidateReuse: true,
  })
  await deliverReviewBriefing({
    reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore, reviewId: record.id,
    deliver: async args => { sent.push(args); return { sessionId: args.sessionId, outcome: 'accepted' } },
  })
  const r3Briefing = sent[1].instruction
  assertRereviewBriefingEntries(r3Briefing, {
    reviewId: record.id, issueKey: record.issueKey, fromCommit: c2, toCommit: c3, baseCommit: scene.baseCommit, filePath: 'src/filter.js',
  })
  assert.ok(r3Briefing.includes(r2.round.findings[0].id))
  assert.match(r3Briefing, /修复截断时反转了原始顺序/)
  assert.match(r3Briefing, /更早轮次历史记录/)
  assert.ok(r3Briefing.includes(r1.round.findings[0].id))
  assert.match(r3Briefing, /静默截断到 10 项/)

  assert.equal(MAX_REVIEW_ROUNDS, 3)
  assert.equal(MAX_REPAIR_ROUNDS, 2)
  const r3 = await submitReviewRound({
    reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore, reviewId: record.id,
    reviewerSessionId: 'session-reviewer-1', axes: completedAxes(),
    findings: [{ category: 'regression', summary: '仍反转原始顺序', evidence: 'reverse() 仍在 filter 前执行', location: 'src/filter.js:1', priorFindingId: r2.round.findings[0].id }],
    tests: [{ command: 'node --test' }],
    nativeTestRuns: [nativeTestRun({ command: 'node --test', head: c3, cwd: scene.worktree, seq: 3 })],
  })
  assert.equal(r3.loopStopped, true)
  assert.equal(r3.record.status, 'adjudication-required')
  assert.equal(r3.adjudication.required, true)
})

test('withdrawn adjudication opinions appear in automatic re-review briefing and block re-raising without newEvidence', async (t) => {
  const scene = await makeScene(t, { number: 281 })
  const c1 = await commitFile(scene.worktree, 'src/filter.js', 'export const selectMatches = (items, p) => items.filter(p)\n', 'feat: v1')
  const first = await scene.startReview('session-reviewer-1')
  const f1 = await submitReviewRound({
    reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore, reviewId: first.id,
    reviewerSessionId: 'session-reviewer-1', axes: completedAxes(),
    findings: [{ category: 'standards', summary: '偏好改为 for 循环', evidence: '建议不用 filter', location: 'src/filter.js:1' }],
    tests: [{ command: 'node --test' }],
    nativeTestRuns: [nativeTestRun({ command: 'node --test', head: c1, cwd: scene.worktree, seq: 1 })],
  })
  await requestExecutorFix({ reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore, reviewId: first.id, deliveryId: 'af1', deliver: async args => ({ sessionId: args.sessionId, outcome: 'accepted' }) })
  const c2 = await commitFile(scene.worktree, 'src/filter.js', 'export const selectMatches = (items, p) => items.filter(p) // v2\n', 'fix: v2')
  await resubmitForReview({ reviewStore: scene.reviewStore, reviewId: first.id, executionStore: scene.executionStore, actorSessionId: 'session-executor' })
  await submitReviewRound({
    reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore, reviewId: first.id,
    reviewerSessionId: 'session-reviewer-1', axes: completedAxes(),
    findings: [{ category: 'standards', summary: '偏好改为 for 循环', evidence: '建议不用 filter', location: 'src/filter.js:1' }],
    tests: [{ command: 'node --test' }],
    nativeTestRuns: [nativeTestRun({ command: 'node --test', head: c2, cwd: scene.worktree, seq: 2 })],
  })
  await requestExecutorFix({ reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore, reviewId: first.id, deliveryId: 'af2', deliver: async args => ({ sessionId: args.sessionId, outcome: 'accepted' }) })
  const c3 = await commitFile(scene.worktree, 'src/filter.js', 'export const selectMatches = (items, p) => items.filter(p) // v3\n', 'fix: v3')
  await resubmitForReview({ reviewStore: scene.reviewStore, reviewId: first.id, executionStore: scene.executionStore, actorSessionId: 'session-executor' })
  await submitReviewRound({
    reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore, reviewId: first.id,
    reviewerSessionId: 'session-reviewer-1', axes: completedAxes(),
    findings: [{ category: 'standards', summary: '偏好改为 for 循环', evidence: '建议不用 filter', location: 'src/filter.js:1' }],
    tests: [{ command: 'node --test' }],
    nativeTestRuns: [nativeTestRun({ command: 'node --test', head: c3, cwd: scene.worktree, seq: 3 })],
  })
  const adjStarted = await startAdjudication({
    space: scene.space, intake: scene.intake, executionStore: scene.executionStore, reviewStore: scene.reviewStore,
    adjudicationStore: scene.adjudicationStore, sessionController: scene.sessionController,
    reviewId: first.id, adjudicator: { sessionId: 'session-adjudicator' },
  })
  await submitAdjudication({
    adjudicationStore: scene.adjudicationStore, reviewStore: scene.reviewStore, adjudicationId: adjStarted.record.id,
    adjudicatorSessionId: 'session-adjudicator', conclusion: 'misjudged',
    items: [{ round: 1, findingId: f1.round.findings[0].id, summary: '偏好改为 for 循环', basis: '原需求未要求禁用 filter，属个人风格偏好。', established: false, requiredInIssue: false, blocking: false }],
    evidence: 'filter 满足需求且保持原顺序，原拦截意见不成立。',
    deliveryId: 'adj-ret-1', deliver: async args => ({ sessionId: args.sessionId, outcome: 'accepted' }),
  })

  const c3b = await commitFile(scene.worktree, 'src/filter.js', 'export const selectMatches = (items, p) => items.filter(p) // v3b\n', 'feat: v3b new candidate after adjudication')
  const second = await scene.startReview('session-reviewer-2')
  await submitReviewRound({
    reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore, reviewId: second.id,
    reviewerSessionId: 'session-reviewer-2', axes: completedAxes(),
    findings: [{ category: 'requirement-omission', summary: '缺少空数组测试', evidence: '未覆盖空数组用例', location: 'src/filter.js:1' }],
    tests: [{ command: 'node --test' }],
    nativeTestRuns: [nativeTestRun({ command: 'node --test', head: c3b, cwd: scene.worktree, seq: 4 })],
  })
  await requestExecutorFix({ reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore, reviewId: second.id, deliveryId: 'sf1', deliver: async args => ({ sessionId: args.sessionId, outcome: 'accepted' }) })
  const c4 = await commitFile(scene.worktree, 'src/filter.js', 'export const selectMatches = (items, p) => (items ?? []).filter(p)\n', 'fix: handle empty')
  const autoRereview = createReviewAutoRereview({
    reviewStore: scene.reviewStore, executionStore: scene.executionStore, adjudicationStore: scene.adjudicationStore,
    nativeServices: () => ({ sessionController: scene.sessionController }),
  })
  const res = await autoRereview.processPending()
  const firstRes = res.results.find(item => item.reviewId === first.id)
  const secondRes = res.results.find(item => item.reviewId === second.id)
  assert.equal(firstRes?.outcome, 'stopped')
  assert.equal(secondRes?.outcome, 'advanced')
  const briefing = scene.sessionController.prompts[0].text
  assert.match(briefing, /已由仲裁判定不成立、撤销或不阻塞的意见/)
  assert.ok(briefing.includes(adjStarted.record.id))
  assert.match(briefing, /偏好改为 for 循环/)
  assert.match(briefing, /个人风格偏好/)

  await assert.rejects(
    () => submitReviewRound({
      reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore, reviewId: second.id,
      reviewerSessionId: 'session-reviewer-2', axes: completedAxes(),
      findings: [{ category: 'standards', summary: '偏好改为 for 循环', evidence: '建议不用 filter', location: 'src/filter.js:1' }],
      tests: [{ command: 'node --test' }],
      nativeTestRuns: [nativeTestRun({ command: 'node --test', head: c4, cwd: scene.worktree, seq: 5 })],
    }),
    err => err.code === 'WITHDRAWN_FINDING_REBLOCK_DENIED',
  )

  const reRaised = await submitReviewRound({
    reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore, reviewId: second.id,
    reviewerSessionId: 'session-reviewer-2', axes: completedAxes(),
    findings: [{ category: 'standards', summary: '偏好改为 for 循环', evidence: '新基准显示 filter 触发栈溢出', newEvidence: '在 20 万条稀疏数组实测 filter 抛错，附栈信息', location: 'src/filter.js:1' }],
    tests: [{ command: 'node --test' }],
    nativeTestRuns: [nativeTestRun({ command: 'node --test', head: c4, cwd: scene.worktree, seq: 5 })],
  })
  assert.equal(reRaised.record.status, 'fix-requested')
})

test('reviewer takeover preserves history without duplicating earlier rounds, notes work-record fallback, and keeps scope fallback when manualChanges is absent', async (t) => {
  const scene = await makeScene(t, { number: 282 })
  const c1 = await commitFile(scene.worktree, 'src/filter.js', 'export const selectMatches = (items, p) => items.filter(p).slice(0, 10)\n', 'feat: truncate')
  const record = await scene.startReview('session-reviewer-1')
  const r1 = await submitReviewRound({
    reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore, reviewId: record.id,
    reviewerSessionId: 'session-reviewer-1', axes: completedAxes(),
    findings: [{ category: 'requirement-omission', summary: '截断导致丢项', evidence: 'slice(0, 10) 截断', location: 'src/filter.js:1' }],
    tests: [{ command: 'node --test' }],
    nativeTestRuns: [nativeTestRun({ command: 'node --test', head: c1, cwd: scene.worktree, seq: 1 })],
  })
  await requestExecutorFix({
    reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore, reviewId: record.id,
    deliveryId: 'tk-fix-1', deliver: async args => ({ sessionId: args.sessionId, outcome: 'accepted' }),
  })
  const c2 = await commitFile(scene.worktree, 'src/filter.js', 'export const selectMatches = (items, p) => items.filter(p)\n', 'fix: keep all')
  scene.reviewStore.beginNextRound(record.id, { candidateCommit: c2, ownerSessionId: 'session-executor' })

  const liveSessions = new Map([['session-reviewer-2', { id: 'session-reviewer-2' }]])
  const replaced = await replaceReviewer({
    space: scene.space, intake: scene.intake, executionStore: scene.executionStore, reviewStore: scene.reviewStore,
    sessionController: scene.sessionController, liveSessions,
    setPermission: async () => {}, reviewId: record.id, reviewer: { sessionId: 'session-reviewer-2' },
  })
  assert.equal(replaced.changed, true)
  const sent = []
  await deliverReviewBriefing({
    reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore, reviewId: record.id,
    deliver: async args => { sent.push(args); return { sessionId: args.sessionId, outcome: 'accepted' } },
  })
  assert.equal(sent.length, 1)
  assert.equal(sent[0].deliveryId, reviewBriefingDeliveryId(record.id, 2, c2, 1))
  const text = sent[0].instruction
  assertRereviewBriefingEntries(text, {
    reviewId: record.id, issueKey: record.issueKey, fromCommit: c1, toCommit: c2, baseCommit: scene.baseCommit, filePath: 'src/filter.js',
  })
  assert.match(text, /审查者失效接任/)
  assert.match(text, /session-reviewer-1/)
  assert.match(text, /剩余修复复审 2 轮/)
  assert.match(text, /提交前先调用 hive_read_work_records.*读回上轮评论（含驳回依据）/)
  assert.doesNotMatch(text, /接任审查者因本单尚无本人已提交轮次而被拒读/)
  assert.match(text, /变更文件涉及的待修复问题/)
  assert.ok(text.includes(r1.round.findings[0].id))
  assert.match(text, /截断导致丢项/)
  assert.doesNotMatch(text, /更早轮次历史记录/)

  await assert.rejects(
    () => replaceReviewer({
      space: scene.space, intake: scene.intake, executionStore: scene.executionStore, reviewStore: scene.reviewStore,
      sessionController: scene.sessionController, liveSessions: new Map([['session-executor', { id: 'session-executor' }]]),
      setPermission: async () => {}, reviewId: record.id, reviewer: { sessionId: 'session-executor' },
    }),
    err => err.code === 'REVIEWER_NOT_INDEPENDENT',
  )
})

test('multi-round reviewer takeover prioritizes last reviewed candidate to current candidate over earlier rounds and baseline', async (t) => {
  const scene = await makeScene(t, { number: 283 })
  const c1 = await commitFile(scene.worktree, 'src/filter.js', 'export const selectMatches = (items, p) => items.filter(p).slice(0, 10)\n', 'feat: truncate')
  const record = await scene.startReview('session-reviewer-1')
  const r1 = await submitReviewRound({
    reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore, reviewId: record.id,
    reviewerSessionId: 'session-reviewer-1', axes: completedAxes(),
    findings: [{ category: 'requirement-omission', summary: '截断丢项', evidence: 'slice(0, 10)', location: 'src/filter.js:1' }],
    tests: [{ command: 'node --test' }],
    nativeTestRuns: [nativeTestRun({ command: 'node --test', head: c1, cwd: scene.worktree, seq: 1 })],
  })
  await requestExecutorFix({
    reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore, reviewId: record.id,
    deliveryId: 'mtk-fix-1', deliver: async args => ({ sessionId: args.sessionId, outcome: 'accepted' }),
  })
  const c2 = await commitFile(scene.worktree, 'src/filter.js', 'export const selectMatches = (items, p) => items.filter(p).reverse()\n', 'fix: remove truncation but reverse')
  await resubmitForReview({
    reviewStore: scene.reviewStore, reviewId: record.id, executionStore: scene.executionStore, actorSessionId: 'session-executor',
    requireNewCommitFrom: c1, rejectCandidateReuse: true,
  })
  const r2 = await submitReviewRound({
    reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore, reviewId: record.id,
    reviewerSessionId: 'session-reviewer-1', axes: completedAxes(),
    findings: [{ category: 'regression', summary: '反转原顺序', evidence: 'reverse()', location: 'src/filter.js:1' }],
    tests: [{ command: 'node --test' }],
    nativeTestRuns: [nativeTestRun({ command: 'node --test', head: c2, cwd: scene.worktree, seq: 2 })],
  })
  await requestExecutorFix({
    reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore, reviewId: record.id,
    deliveryId: 'mtk-fix-2', deliver: async args => ({ sessionId: args.sessionId, outcome: 'accepted' }),
  })
  const c3 = await commitFile(scene.worktree, 'src/filter.js', 'export const selectMatches = (items, p) => items.filter(p)\n', 'fix: keep original order')
  scene.reviewStore.beginNextRound(record.id, { candidateCommit: c3, ownerSessionId: 'session-executor' })
  await replaceReviewer({
    space: scene.space, intake: scene.intake, executionStore: scene.executionStore, reviewStore: scene.reviewStore,
    sessionController: scene.sessionController, liveSessions: new Map([['session-reviewer-2', { id: 'session-reviewer-2' }]]),
    setPermission: async () => {}, reviewId: record.id, reviewer: { sessionId: 'session-reviewer-2' },
  })
  const sent = []
  await deliverReviewBriefing({
    reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore, reviewId: record.id,
    deliver: async args => { sent.push(args); return { sessionId: args.sessionId, outcome: 'accepted' } },
  })
  const text = sent[0].instruction
  assertRereviewBriefingEntries(text, {
    reviewId: record.id, issueKey: record.issueKey, fromCommit: c2, toCommit: c3, baseCommit: scene.baseCommit, filePath: 'src/filter.js',
  })
  assert.ok(!text.includes(`git diff ${c1}..${c3}`), 'multi-round takeover must not present round1..round3 as primary incremental diff')
  assert.ok(text.includes(r1.round.findings[0].id))
  assert.ok(text.includes(r2.round.findings[0].id))
  assert.doesNotMatch(text, /更早轮次历史记录/)
})

test('re-review briefing reports empty file delta and unreadable incremental diff honestly', async (t) => {
  const scene = await makeScene(t, { number: 284 })
  const c1 = await commitFile(scene.worktree, 'src/filter.js', 'export const selectMatches = (items, p) => items.filter(p).slice(0, 10)\n', 'feat: truncate')
  const record = await scene.startReview('session-reviewer-1')
  await submitReviewRound({
    reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore, reviewId: record.id,
    reviewerSessionId: 'session-reviewer-1', axes: completedAxes(),
    findings: [{ category: 'requirement-omission', summary: '截断丢项', evidence: 'slice(0, 10)', location: 'src/filter.js:1' }],
    tests: [{ command: 'node --test' }],
    nativeTestRuns: [nativeTestRun({ command: 'node --test', head: c1, cwd: scene.worktree, seq: 1 })],
  })
  await requestExecutorFix({
    reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore, reviewId: record.id,
    deliveryId: 'empty-fix-1', deliver: async args => ({ sessionId: args.sessionId, outcome: 'accepted' }),
  })
  await git(scene.worktree, ['commit', '--allow-empty', '-m', 'chore: empty commit'])
  const c2Empty = await git(scene.worktree, ['rev-parse', 'HEAD'])
  await resubmitForReview({
    reviewStore: scene.reviewStore, reviewId: record.id, executionStore: scene.executionStore, actorSessionId: 'session-executor',
    requireNewCommitFrom: c1, rejectCandidateReuse: true,
  })

  // 1) Empty file delta between c1 and c2Empty.
  const emptySent = []
  await deliverReviewBriefing({
    reviewStore: scene.reviewStore, adjudicationStore: scene.adjudicationStore, reviewId: record.id,
    deliver: async args => { emptySent.push(args); return { sessionId: args.sessionId, outcome: 'accepted' } },
  })
  const emptyText = emptySent[0].instruction
  assert.equal(emptyText.indexOf('git diff '), emptyText.indexOf(`git diff ${c1}..${c2Empty}`))
  assert.match(emptyText, /无文件差异/)
  assert.match(emptyText, /如实记录/)

  // 2) Unreadable incremental git diff.
  const latest = { ...scene.reviewStore.getById(record.id), briefings: [] }
  const failingDiffExec = async (cmd, args, opts) => {
    if (cmd === 'git' && args.includes('diff')) throw new Error('diff unavailable')
    return execFileAsync(cmd, args, opts)
  }
  const failSent = []
  await deliverReviewBriefing({
    reviewStore: { getById: () => latest, list: () => [], recordBriefing: (_id, receipt) => receipt },
    adjudicationStore: scene.adjudicationStore,
    reviewId: record.id,
    exec: failingDiffExec,
    deliver: async args => { failSent.push(args); return { sessionId: args.sessionId, outcome: 'accepted' } },
  })
  const failText = failSent[0].instruction
  assert.match(failText, /无法读取/)
  assert.match(failText, /如实记录/)
  assert.match(failText, /不.*代替/)
})