import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { makeScene, REF, submit, read, recoverWorkRecordsAutomatically } from '../work-record/helpers.mjs'
import { resumeManagement } from '../resume-management.mjs'
import { REVIEW_AXES, openReviewStore } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import { openExecutionStore } from '../../plugin/dsh-ghost-hive/lib/execution-store.js'
import { syncExecution } from '../../plugin/dsh-ghost-hive/lib/execution.js'
import { openHiveStore } from '../../plugin/dsh-ghost-hive/lib/store.js'
import { openIntakeStore } from '../../plugin/dsh-ghost-hive/lib/intake-store.js'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import { startIndependentReview, testCommandDigest } from '../../plugin/dsh-ghost-hive/lib/review.js'
import { publishReviewRoundRecord, publishAdjudicationRecord } from '../../plugin/dsh-ghost-hive/lib/review/public-record.js'
import { renderWorkRecordResult } from '../../plugin/dsh-ghost-hive/lib/work-record/index.js'
import { getHostEntry } from '../../plugin/dsh-ghost-hive/lib/host-registry.js'
import { openWorktreeStore } from '../../plugin/dsh-ghost-hive/lib/worktree-store.js'

const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const hostAnchor = pathToFileURL(path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/package.json')).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@deepseek-ai/')) {
      try { return nextResolve(specifier, context) } catch { return nextResolve(specifier, { ...context, parentURL: hostAnchor }) }
    }
    return nextResolve(specifier, context)
  },
})
const { apply } = await import('../../plugin/dsh-ghost-hive/index.js')

const BASE_COMMIT = '0'.repeat(40)
const COMMIT_1 = '1'.repeat(40)
const COMMIT_2 = '2'.repeat(40)
const COMMIT_3 = '3'.repeat(40)

const axes = (note = '已核对') => Object.fromEntries(REVIEW_AXES.map(key => [key, { checked: true, evidence: `${key}: ${note}` }]))

function makeSessionController(rows) {
  return {
    async list() { return { items: rows.map(row => ({ ...row })) } },
    async state() { return { running: false, active: true, queue: [], pendingInput: [] } },
    async events() { return { records: [], hasMore: false } },
    async prompt() { return { accepted: true } },
  }
}

function seedReviewScene({ extraSessionRows = [] } = {}) {
  const scene = makeScene()
  const execution = scene.executions.get(REF.key)
  execution.id = 'exec-rec-1'
  execution.sessionId = 'exec-1'
  execution.originalSessionId = 'exec-0'
  execution.sessions = [{ sessionId: 'exec-0' }, { sessionId: 'exec-1' }]
  execution.status = 'settled'
  execution.seats = [{ status: 'released' }]
  execution.branch = 'issue/1-demo'
  execution.baseCommit = BASE_COMMIT
  execution.worktreePath = scene.worktreePath
  scene.executions.set(REF.key, execution)
  const execGetById = scene.deps.executionStore.getById
  scene.deps.executionStore.getById = id => (id === execution.id ? structuredClone(execution) : execGetById?.(id))

  const intake = scene.intakes.find(item => item.issueKey === REF.key)
  intake.plan = {
    commentId: 777,
    items: [{ key: REF.key, title: '原计划项', included: true, cancelled: false }],
  }

  const review = {
    id: 'review-1',
    spaceId: 'space-1',
    repoKey: REF.repoKey,
    number: REF.number,
    issueKey: REF.key,
    executionId: execution.id,
    executorSessionId: 'exec-1',
    activeExecutorSessionId: 'exec-1',
    branch: 'issue/1-demo',
    baseCommit: BASE_COMMIT,
    worktreePath: scene.worktreePath,
    requirements: { source: 'https://github.com/acme/example/issues/1', title: '测试需求标题', body: '原始验收标准：必须逐轮公开记录。' },
    reviewer: { sessionId: 'reviewer-2' },
    reviewerTransfers: [{ fromSessionId: 'reviewer-1', toSessionId: 'reviewer-2', reason: 'unavailable', round: 1, candidateCommit: COMMIT_1, at: '2026-12-29T00:00:00Z' }],
    manualChanges: [{ id: 'mc-1', note: '人工调整计划边界，保留原验收。', at: '2026-12-29T00:01:00Z' }],
    currentCandidate: { commit: COMMIT_2, round: 2, ownerSessionId: 'exec-1' },
    status: 'passed',
    mergeAuthorized: false,
    rounds: [
      {
        round: 1,
        candidateCommit: COMMIT_1,
        executorSessionId: 'exec-1',
        changedFiles: ['src/a.js'],
        reviewedAt: '2026-12-29T00:02:00Z',
        reviewerSessionId: 'reviewer-1',
        axes: axes('初审检查'),
        findings: [{ id: 'R1-F1', category: 'requirement-omission', summary: '缺少通过轮次公开记录', location: 'src/a.js:10', evidence: '提交 1111111 未追加评论' }],
        tests: [{ command: 'node --test tests/a.test.mjs', exitCode: 1, summary: '1 fail', native: { sessionId: 'exec-1', seq: 11, head: COMMIT_1, cwd: scene.worktreePath } }],
        skills: [],
        verdict: 'fail',
      },
      {
        round: 2,
        candidateCommit: COMMIT_2,
        executorSessionId: 'exec-1',
        changedFiles: ['src/a.js', 'tests/a.test.mjs'],
        reviewedAt: '2026-12-29T00:05:00Z',
        reviewerSessionId: 'reviewer-2',
        axes: axes('复审通过'),
        findings: [],
        tests: [{ command: 'node --test tests/a.test.mjs', exitCode: 0, summary: 'all pass', native: { sessionId: 'exec-1', seq: 22, head: COMMIT_2, cwd: scene.worktreePath } }],
        skills: [],
        verdict: 'pass',
      },
    ],
  }
  scene.reviews.push(review)
  const sessionController = makeSessionController([
    { sessionId: 'exec-0', cwd: scene.worktreePath },
    { sessionId: 'exec-1', cwd: scene.worktreePath },
    { sessionId: 'reviewer-1', cwd: scene.workspacePath },
    { sessionId: 'reviewer-2', cwd: scene.workspacePath },
    { sessionId: 'arbiter-1', cwd: scene.workspacePath },
    { sessionId: 'exec-sub-1', cwd: scene.worktreePath, parentSessionId: 'exec-1' },
    { sessionId: 'rev-sub-1', cwd: scene.workspacePath, parentSessionId: 'reviewer-1' },
    ...extraSessionRows,
  ])
  const prRecords = [{ executionId: execution.id, candidateCommit: COMMIT_2, status: 'verified', pr: { number: 42, url: 'https://github.com/acme/example/pull/42' } }]
  const executionPrStore = {
    findByExecutionCandidate: (execId, commit) => prRecords.find(item => item.executionId === execId && item.candidateCommit === commit),
  }
  return { scene, execution, intake, review, sessionController, executionPrStore }
}

test('逐轮审查（含失败与通过）各自独立追加评论、关联前轮并包含完整核查字段，重复调用不重复写', async () => {
  const { scene, execution, intake, review, sessionController, executionPrStore } = seedReviewScene()
  try {
    const writesBefore = scene.gh.writes
    // First record an execution outcome while active, then settle before review.
    execution.status = 'active'
    execution.seats = [{ id: 'seat-1', status: 'held' }]
    const execRec = await submit(scene.deps, {
      reference: REF.key,
      title: '执行成果：提交候选 2',
      summary: '已完成修复。',
      tradeoffs: ['复用现有工作记录接口。'],
      version: { branch: 'issue/1-demo', commit: COMMIT_2 },
      verification: [{ command: 'node --test tests/a.test.mjs', exitCode: 0, passed: true, result: '通过' }],
      evidence: [{ label: '候选提交', url: 'https://github.com/acme/example/commit/' + COMMIT_2 }],
    }, scene.agent('exec-1'))
    assert.equal(execRec.status, 'verified')
    execution.status = 'settled'
    execution.seats = [{ id: 'seat-1', status: 'released' }]

    const r1 = await publishReviewRoundRecord({
      ...scene.deps, review, round: review.rounds[0], execution, intake, sessionController, executionPrStore,
      agent: scene.agent('reviewer-1', scene.workspacePath),
      scope: ['核对需求与计划变更', '检查 src/a.js'],
      uncovered: ['未执行真机 UI 验收'],
      nextSteps: ['补齐通过轮次公开记录并重新提交'],
    })
    assert.equal(r1.ready, true)
    assert.equal(r1.status, 'verified')
    assert.equal(r1.wrote, true)
    assert.equal(r1.independenceChecked, true)
    assert.match(r1.record.markdown, /测试需求标题/)
    assert.match(r1.record.markdown, /mc-1/)
    assert.match(r1.record.markdown, new RegExp(COMMIT_1.slice(0, 12)))
    assert.match(r1.record.markdown, /R1-F1/)
    assert.match(r1.record.markdown, /未执行真机 UI 验收/)
    assert.match(r1.record.markdown, /补齐通过轮次公开记录并重新提交/)
    assert.match(r1.record.markdown, /第 1 轮/)

    const r2 = await publishReviewRoundRecord({
      ...scene.deps, review, round: review.rounds[1], execution, intake, sessionController, executionPrStore,
      agent: scene.agent('reviewer-2', scene.workspacePath),
      scope: ['复审修复差异 src/a.js..tests/a.test.mjs'],
      uncovered: ['性能基准未复跑'],
      nextSteps: ['等待仓库规则与固定候选批准后合入'],
    })
    assert.equal(r2.ready, true)
    assert.equal(r2.status, 'verified')
    assert.equal(r2.wrote, true)
    assert.notEqual(r2.workKey, r1.workKey)
    assert.notEqual(r2.url, r1.url)
    assert.match(r2.record.markdown, /通过/)
    assert.match(r2.record.markdown, /前轮审查/)
    assert.match(r2.record.markdown, new RegExp(r1.workKey))
    assert.match(r2.record.markdown, new RegExp(COMMIT_1.slice(0, 12)))
    assert.match(r2.record.markdown, /pull\/42/)
    assert.match(r2.record.markdown, new RegExp(execRec.workKey))
    assert.match(r2.record.markdown, /性能基准未复跑/)
    assert.match(r2.record.markdown, /等待仓库规则与固定候选批准后合入/)
    assert.match(r2.record.markdown, /不构成合入授权|仍需.*批准/)

    // Plan comment id untouched
    assert.equal(intake.plan.commentId, 777)

    // Repeat publishing round 2 must reuse without another GitHub write.
    const r2Again = await publishReviewRoundRecord({
      ...scene.deps, review, round: review.rounds[1], execution, intake, sessionController, executionPrStore,
      agent: scene.agent('reviewer-2', scene.workspacePath),
      scope: ['复审修复差异 src/a.js..tests/a.test.mjs'],
      uncovered: ['性能基准未复跑'],
      nextSteps: ['等待仓库规则与固定候选批准后合入'],
    })
    assert.equal(r2Again.wrote, false)
    assert.equal(r2Again.reused, true)
    assert.equal(r2Again.workKey, r2.workKey)
    assert.equal(scene.gh.writes - writesBefore, 3)

    // Readback preserves both independent comments verbatim.
    const back = await read(scene.deps, scene.agent('main-1'))
    assert.equal(back.nodes.review.length, 2)
    assert.ok(back.comments.some(c => c.recordKey === r1.workKey && c.receiptVerified))
    assert.ok(back.comments.some(c => c.recordKey === r2.workKey && c.receiptVerified))
  } finally { scene.cleanup() }
})

test('同一审查者第 1 轮暂存待写后提交第 2 轮，自动恢复仍能补写第 1 轮（保留全部轮次绑定）', async () => {
  const { scene, execution, intake, review, sessionController } = seedReviewScene()
  try {
    review.reviewerTransfers = []
    review.reviewer = { sessionId: 'reviewer-1' }
    review.rounds[1].reviewerSessionId = 'reviewer-1'
    scene.gh.fail.viewer = 1
    const r1 = await publishReviewRoundRecord({
      ...scene.deps, review, round: review.rounds[0], execution, intake, sessionController,
      agent: scene.agent('reviewer-1', scene.workspacePath),
    })
    assert.equal(r1.status, 'deferred')
    assert.equal(scene.gh.writes, 0)

    const r2 = await publishReviewRoundRecord({
      ...scene.deps, review, round: review.rounds[1], execution, intake, sessionController,
      agent: scene.agent('reviewer-1', scene.workspacePath),
    })
    assert.equal(r2.status, 'verified')
    assert.equal(scene.gh.writes, 1)

    const recovered = await recoverWorkRecordsAutomatically({ ...scene.deps, lifecycleGate: { canAct: () => true } })
    assert.equal(recovered.summary.verified, 1)
    assert.equal(recovered.skipped.length, 0)
    assert.equal(scene.gh.writes, 2)
    const back = await read(scene.deps, scene.agent('main-1'))
    assert.equal(back.nodes.review.filter(item => item.status === 'verified').length, 2)
  } finally { scene.cleanup() }
})

test('仲裁纠正意见独立追加且保留前文评论；#195/#219 独立身份核验拒绝开发者、前任审查者与子代理', async () => {
  const { scene, execution, intake, review, sessionController } = seedReviewScene()
  try {
    const r1 = await publishReviewRoundRecord({
      ...scene.deps, review, round: review.rounds[0], execution, intake, sessionController,
      agent: scene.agent('reviewer-1', scene.workspacePath),
    })
    assert.equal(r1.status, 'verified')
    const r1BodyBefore = scene.gh.commentBody(REF.key, r1.record.receipt.commentId)

    // Non-independent reviewer (developer subagent) is blocked with zero write.
    const badRev = { ...review, rounds: [...review.rounds, { ...review.rounds[1], round: 3, reviewerSessionId: 'exec-sub-1', verdict: 'fail' }] }
    const blockedRev = await publishReviewRoundRecord({
      ...scene.deps, review: badRev, round: badRev.rounds[2], execution, intake, sessionController,
      agent: scene.agent('exec-sub-1', scene.worktreePath),
    })
    assert.equal(blockedRev.ready, false)
    assert.equal(blockedRev.status, 'blocked')
    assert.equal(blockedRev.errorCode, 'REVIEWER_NOT_INDEPENDENT')

    // Missing sessionController fails closed.
    const noCtrl = await publishReviewRoundRecord({
      ...scene.deps, review, round: review.rounds[1], execution, intake, sessionController: null,
      agent: scene.agent('reviewer-2', scene.workspacePath),
    })
    assert.equal(noCtrl.ready, false)
    assert.equal(noCtrl.status, 'blocked')
    assert.equal(noCtrl.errorCode, 'SESSION_CONTROLLER_REQUIRED')

    // Adjudicator who was a former reviewer or subagent of a reviewer is blocked.
    const badAdj = {
      id: 'adj-bad', spaceId: 'space-1', repoKey: REF.repoKey, number: REF.number, issueKey: REF.key, reviewId: review.id,
      adjudicator: { sessionId: 'rev-sub-1' }, status: 'concluded', conclusion: 'misjudged',
      items: [{ round: 1, findingId: 'R1-F1', summary: '测试误判', basis: '依据提交证据' }],
      evidence: '原结论误判。', delivery: null, routedTo: null, handoff: null,
    }
    scene.adjudications.push(badAdj)
    const blockedAdj = await publishAdjudicationRecord({
      ...scene.deps, adjudication: badAdj, review, execution, intake, sessionController,
      agent: scene.agent('rev-sub-1', scene.workspacePath),
    })
    assert.equal(blockedAdj.ready, false)
    assert.equal(blockedAdj.status, 'blocked')
    assert.equal(blockedAdj.errorCode, 'ADJUDICATOR_NOT_INDEPENDENT')

    // Legitimate independent arbiter publishes misjudged correction preserving prior text.
    const goodAdj = {
      id: 'adj-1', spaceId: 'space-1', repoKey: REF.repoKey, number: REF.number, issueKey: REF.key, reviewId: review.id,
      adjudicator: { sessionId: 'arbiter-1' }, status: 'concluded', conclusion: 'misjudged',
      items: [{ round: 1, findingId: 'R1-F1', summary: '初审证据与受验需求不符', basis: '核对原始要求与提交 1111111 确认无需额外字段。' }],
      evidence: '综合核验为误审，但不构成放行或合入授权。', delivery: null, routedTo: null, handoff: null,
    }
    scene.adjudications.push(goodAdj)
    const arb = await publishAdjudicationRecord({
      ...scene.deps, adjudication: goodAdj, review, execution, intake, sessionController,
      agent: scene.agent('arbiter-1', scene.workspacePath),
      uncovered: ['仍未验证线上发布环境'],
      nextSteps: ['由仓库负责人决定后续审查安排'],
    })
    assert.equal(arb.ready, true)
    assert.equal(arb.status, 'verified')
    assert.equal(arb.wrote, true)
    assert.match(arb.record.markdown, /misjudged|误审/)
    assert.match(arb.record.markdown, /R1-F1/)
    assert.match(arb.record.markdown, /保留|不编辑|不删除/)
    assert.match(arb.record.markdown, new RegExp(r1.workKey))
    assert.match(arb.record.markdown, /不构成放行|不授权合入|mergeAuthorized=false/)
    assert.match(arb.record.markdown, /仍未验证线上发布环境/)

    // Original round 1 comment body MUST remain byte-for-byte unchanged!
    assert.equal(scene.gh.commentBody(REF.key, r1.record.receipt.commentId), r1BodyBefore)
    assert.equal(scene.gh.writes, 2)
  } finally { scene.cleanup() }
})

test('执行者不可伪造或改写审查结论，外部篡改审查评论在读回时被标记待核实', async () => {
  const { scene, execution, intake, review, sessionController } = seedReviewScene()
  try {
    const r1 = await publishReviewRoundRecord({
      ...scene.deps, review, round: review.rounds[0], execution, intake, sessionController,
      agent: scene.agent('reviewer-1', scene.workspacePath),
    })
    assert.equal(r1.status, 'verified')

    execution.status = 'active'
    execution.seats = [{ id: 'seat-1', status: 'held' }]
    const execBase = {
      reference: REF.key, title: '尝试改写审查', summary: '覆盖结论',
      tradeoffs: ['尝试'], version: { commit: COMMIT_1 },
      verification: [{ command: 'x', exitCode: 0, passed: true, result: 'ok' }],
      evidence: [{ label: 'link', url: 'https://github.com/acme/example/issues/1' }],
    }
    await assert.rejects(submit(scene.deps, { ...execBase, role: 'reviewer', kind: 'review' }, scene.agent('exec-1')), e => e.code === 'WORK_RECORD_ROLE_MISMATCH')
    await assert.rejects(submit(scene.deps, { ...execBase, kind: 'review' }, scene.agent('exec-1')), e => e.code === 'WORK_RECORD_ROLE_DUTY')
    await assert.rejects(submit(scene.deps, { ...execBase, kind: 'arbitration' }, scene.agent('exec-1')), e => e.code === 'WORK_RECORD_ROLE_DUTY')
    await assert.rejects(submit(scene.deps, { ...execBase, node: 'review' }, scene.agent('exec-1')), e => e.code === 'WORK_RECORD_ROLE_DUTY')
    await assert.rejects(submit(scene.deps, { ...execBase, reviewId: 'review-1', round: 1 }, scene.agent('exec-1')), e => e.code === 'WORK_RECORD_ROLE_MISMATCH')

    // Even reusing the exact recordId yields a different role-bound workKey and leaves round 1 untouched.
    const spoof = await submit(scene.deps, { ...execBase, recordId: 'review-review-1-r1' }, scene.agent('exec-1'))
    assert.notEqual(spoof.workKey, r1.workKey)
    assert.equal(spoof.role, 'execution')

    // External alteration of the review comment is detected as automatic-edited, never silently trusted.
    scene.gh.setCommentBody(REF.key, r1.record.receipt.commentId, '已被改为通过')
    const back = await read(scene.deps, scene.agent('main-1'))
    const altered = back.comments.find(c => c.recordKey === r1.workKey)
    assert.equal(altered.source, 'automatic-edited')
    assert.equal(altered.receiptVerified, false)
    assert.equal(back.records.find(r => r.workKey === r1.workKey).status, 'unverified')
  } finally { scene.cleanup() }
})

const FAKE_GH = [
  '#!/usr/bin/env node',
  "const fs = require('node:fs')",
  "const stateFile = process.env.HIVE_FAKE_GH_STATE",
  "const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))",
  'const args = process.argv.slice(2)',
  "if (args[0] === 'issue' && args[1] === 'view') {",
  "  const slug = String(args[args.indexOf('--repo') + 1]).replace(/^github\\.com\\//, '')",
  "  const issue = state.issues[slug + '#' + Number(args[2])]",
  "  if (!state.supportsIssueView || !issue) process.exit(2)",
  "  process.stdout.write(JSON.stringify({ number: issue.number, title: issue.title, body: issue.body, url: issue.url, state: 'OPEN', updatedAt: '2026-12-29T00:00:00Z' })); process.exit(0)",
  '}',
  "const save = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2))",
  "if (args[0] === 'api' && args.includes('user')) { process.stdout.write(state.viewer + '\\n'); process.exit(0) }",
  "if (args[0] === 'api') {",
  "  const endpoint = String(args.find(value => value.startsWith('repos/')) ?? '')",
  "  const parts = endpoint.slice(6).split('/')",
  "  const slug = parts.slice(0, 2).join('/')",
  "  const tail = parts.slice(2).join('/')",
  '  const repo = state.repos[slug]',
  "  if (!repo) process.exit(4)",
  "  if (tail === '') { process.stdout.write(JSON.stringify(repo)); process.exit(0) }",
  "  const match = /^issues\\/(\\d+)(\\/comments)?(?:\\?.*)?$/.exec(tail)",
  '  if (!match) process.exit(5)',
  '  const issue = state.issues[slug + "#" + match[1]]',
  '  if (!issue) process.exit(4)',
  '  if (match[2]) { process.stdout.write(JSON.stringify([issue.comments])); process.exit(0) }',
  "  process.stdout.write(JSON.stringify({ number: issue.number, url: issue.apiUrl, html_url: issue.url, state: 'open', title: issue.title, locked: false, body: issue.body, comments: issue.comments.length })); process.exit(0)",
  '}',
  "if (args[0] === 'issue' && args[1] === 'comment') {",
  '  const number = Number(args[2])',
  "  const slug = String(args[args.indexOf('--repo') + 1]).replace(/^github\\.com\\//, '')",
  '  const issue = state.issues[slug + "#" + number]',
  "  const body = fs.readFileSync(args[args.indexOf('--body-file') + 1], 'utf8')",
  '  const id = state.nextId++',
  "  const url = issue.url + '#issuecomment-' + id",
  "  issue.comments.push({ id, html_url: url, user: { login: state.viewer }, body, created_at: '2026-12-29T00:10:00Z', updated_at: '2026-12-29T00:10:00Z' })",
  '  save()',
  "  process.stdout.write(url + '\\n'); process.exit(0)",
  '}',
  'process.exit(3)',
].join('\n')

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'Hive Test', GIT_AUTHOR_EMAIL: 'hive@example.invalid',
      GIT_COMMITTER_NAME: 'Hive Test', GIT_COMMITTER_EMAIL: 'hive@example.invalid',
    },
  }).trim()
}

test('端到端：通过 hive_submit_review_round 自动逐轮追加并回执（含通过与未通过）', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hive-review-public-')))
  const stateDir = path.join(root, 'state')
  const binDir = path.join(root, 'bin')
  const repoDir = path.join(root, 'repo')
  const wtDir = path.join(root, 'wt')
  fs.mkdirSync(binDir, { recursive: true })
  fs.mkdirSync(repoDir, { recursive: true })
  const ghFile = path.join(binDir, 'gh')
  fs.writeFileSync(ghFile, FAKE_GH, { mode: 0o755 })
  const ghStateFile = path.join(root, 'gh-state.json')
  fs.writeFileSync(ghStateFile, JSON.stringify({
    viewer: 'alice', nextId: 500,
    repos: { 'acme/example': { full_name: 'acme/example', archived: false, has_issues: true, permissions: { pull: true, push: true, admin: false } } },
    issues: { 'acme/example#1': { number: 1, title: 'T16 test', body: '原单要求', apiUrl: 'https://api.github.com/repos/acme/example/issues/1', url: 'https://github.com/acme/example/issues/1', comments: [] } },
  }, null, 2))
  const origPath = process.env.PATH
  const origGhState = process.env.HIVE_FAKE_GH_STATE
  const origGitGlobal = process.env.GIT_CONFIG_GLOBAL
  const origGitSystem = process.env.GIT_CONFIG_SYSTEM
  const origGitNoSystem = process.env.GIT_CONFIG_NOSYSTEM
  process.env.PATH = binDir + path.delimiter + origPath
  process.env.HIVE_FAKE_GH_STATE = ghStateFile
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_SYSTEM = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'

  git(repoDir, ['init', '-b', 'dev'])
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'base\n')
  git(repoDir, ['add', '.'])
  git(repoDir, ['commit', '-m', 'base'])
  git(repoDir, ['remote', 'add', 'origin', 'https://github.com/acme/example.git'])
  const baseCommit = git(repoDir, ['rev-parse', 'HEAD'])
  git(repoDir, ['worktree', 'add', '-b', 'issue/1-t16', wtDir, baseCommit])
  fs.writeFileSync(path.join(wtDir, 'impl.js'), 'export const ok = true\n')
  git(wtDir, ['add', '.'])
  git(wtDir, ['commit', '-m', 'feat: impl'])
  const head = git(wtDir, ['rev-parse', 'HEAD'])

  const hiveStore = openHiveStore(path.join(stateDir, 'spaces.json'))
  const space = hiveStore.createSpace({ name: 'demo', multiRepoMode: false })
  hiveStore.bindWorkspace({
    spaceId: space.id,
    workspace: { id: 'ws-main', path: repoDir, title: 'example' },
    repoFacts: {
      repoName: 'example',
      remote: { name: 'origin', url: 'https://github.com/acme/example.git', host: 'github.com', owner: 'acme', repo: 'example' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'dev' },
    },
  })
  hiveStore.setManagerSession({ spaceId: space.id, sessionId: 'main-1' })
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const ref = parseIssueReference('acme/example#1')
  const issue = {
    number: 1, title: 'T16 test', body: '原单要求', state: 'OPEN',
    url: 'https://github.com/acme/example/issues/1',
    author: { login: 'alice' }, updatedAt: '2026-12-29T00:00:00Z', closedAt: null, subIssues: [], parent: null, blockedBy: [],
  }
  const planItem = { key: ref.key, role: 'root', title: issue.title, included: true, executableScope: 'ready', queue: { ready: true, blockers: [], manualPriority: 0 } }
  intakeStore.takeOverPlan({ space: hiveStore.getSpace(space.id), rootRef: ref, rootIssue: issue, plan: { version: 1, items: [planItem], ignored: [], ignoredTotal: 0 }, included: [{ item: planItem, ref, issue }], sessionId: 'main-1', startRequested: true })
  const intake = intakeStore.getTakeover(ref)
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const { record: acquired } = executionStore.acquireSeat({ space: hiveStore.getSpace(space.id), intake, slot: { status: 'granted', slotId: 'slot-1', issueKey: ref.key, spaceId: space.id, resources: [] } })
  executionStore.update(acquired.id, next => {
    next.worktreeId = 'wt-1'; next.worktreePath = wtDir; next.branch = 'issue/1-t16'; next.baseCommit = baseCommit
    next.originalSessionId = 'exec-1'; next.sessionId = 'exec-1'; next.status = 'settled'
    next.sessions.push({ sessionId: 'exec-1', openedAt: new Date().toISOString(), reason: 'initial', replaces: null, verifiedAt: new Date().toISOString(), workspaceId: 'ws-main' })
  })
  executionStore.releaseSeat(acquired.id, { reason: 'settled:fixture' })
  const execution = executionStore.getById(acquired.id)
  const reviewStore = openReviewStore(path.join(stateDir, 'reviews.json'))
  const cmd = '# [HIVE-TEST]\nnode --test tests/demo.test.mjs'
  const cmdDigest = testCommandDigest(cmd)
  executionStore.recordTestRun({
    executionId: execution.id, spaceId: space.id, sessionId: 'exec-1', rootCallId: 'c1', callSeq: 1,
    commandDigest: cmdDigest, cwd: wtDir, head, branch: 'issue/1-t16', exitCode: 0,
  })
  const sessionEvents = new Map([
    ['exec-1', [
      { seq: 1, type: 'tool/call', data: { callId: 'c1', turn: 't1', step: 1, name: 'bash', arguments: JSON.stringify({ command: cmd, workdir: wtDir }) } },
      { seq: 2, type: 'tool/result', data: { turn: 't1', step: 1, message: { toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'ok\n[exit code: 0]' }] } } },
    ]],
    ['reviewer-1', []],
  ])
  const sessionController = {
    async list() { return { items: [
      { sessionId: 'main-1', cwd: repoDir },
      { sessionId: 'exec-1', cwd: wtDir },
      { sessionId: 'reviewer-1', cwd: repoDir },
    ] } },
    async state() { return { running: false, active: true, queue: [], pendingInput: [] } },
    async events({ address, sessionId }) { const id = address?.sessionId ?? sessionId; return { records: [...(sessionEvents.get(id) ?? [])], hasMore: false } },
    async prompt({ sessionId, requestId, content }) {
      if (sessionEvents.has(sessionId)) {
        const list = sessionEvents.get(sessionId)
        list.push({ seq: list.length + 1, type: 'user/message', data: { source: { rpcId: requestId }, content } })
      }
      return { accepted: true }
    },
  }
  const workspaces = [{ id: 'ws-main', path: repoDir, title: 'example', sessionIds: ['main-1', 'owner-1', 'reviewer-1'] }]
  const workspaceRegistry = { get: id => workspaces.find(w => w.id === id), list: () => [...workspaces], environments: { mainDirectory: () => repoDir } }
  const started = await startIndependentReview({
    space: hiveStore.getSpace(space.id), intake: intakeStore.getTakeover(ref), executionStore, reviewStore, sessionController,
    executionId: execution.id, reviewer: { sessionId: 'reviewer-1', workspacePath: repoDir },
    requirements: { source: 'https://github.com/acme/example/issues/1', title: 'T16 test', body: '原单要求' },
  })
  // Mark briefing delivered so continuity check passes.
  reviewStore.recordBriefing(started.record.id, { deliveryId: 'brief-1', sessionId: 'reviewer-1', outcome: 'accepted', round: 1, commit: head })
  sessionEvents.get('reviewer-1').push({ seq: 1, type: 'user/message', data: { source: { rpcId: 'brief-1' }, content: [{ type: 'text', text: 'review' }] } })

  const tools = new Map()
  const handlers = new Map()
  const disposers = []
  const noop = () => {}
  const stubs = {
    tools: { register: def => tools.set(def.name, def) }, logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry, sessionController, sessions: new Map(), agents: {}, permissionPresets: {}, llm: {}, jobs: {},
    subagents: {}, commands: { register: noop }, userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name],
    on: (name, fn) => { if (!handlers.has(name)) handlers.set(name, []); handlers.get(name).push(fn) },
    emit: noop,
    effect: install => { const d = install(); if (typeof d === 'function') disposers.push(d) },
    reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    inject: (_deps, cb) => cb(ctx),
  }
  apply(ctx, { stateDir, pollEnabled: false, workRecordAutoRecovery: false })
  t.after(() => {
    while (disposers.length) { try { disposers.pop()() } catch {} }
    process.env.PATH = origPath
    if (origGhState === undefined) delete process.env.HIVE_FAKE_GH_STATE
    else process.env.HIVE_FAKE_GH_STATE = origGhState
    if (origGitGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = origGitGlobal
    if (origGitSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM
    else process.env.GIT_CONFIG_SYSTEM = origGitSystem
    if (origGitNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM
    else process.env.GIT_CONFIG_NOSYSTEM = origGitNoSystem
    fs.rmSync(root, { recursive: true, force: true })
  })
  await resumeManagement(tools.get('hive_lifecycle'), 'main-1', repoDir)

  const reviewerExec = { agent: { id: 'reviewer-1', session: { id: 'reviewer-1', header: { cwd: repoDir } } }, signal: new AbortController().signal }
  // Round 1: fail -> independent comment #1 appended.
  const round1Res = await tools.get('hive_submit_review_round').execute({
    reviewId: started.record.id,
    axes: axes('初审端到端核对'),
    findings: [{ category: 'requirement-omission', summary: '缺少边界说明', evidence: 'impl.js 未注释假设', location: 'impl.js:1' }],
    tests: [{ commandDigest: cmdDigest, nativeSeq: 2 }],
    scope: ['impl.js 初审检查'],
    uncovered: ['未做并发压测'],
    nextSteps: ['补充说明后提交新候选复审'],
  }, reviewerExec)
  assert.equal(round1Res.verdict, 'fail')
  assert.ok(round1Res.workRecord, 'hive_submit_review_round fail must return workRecord receipt')
  assert.equal(round1Res.workRecord.status, 'verified', JSON.stringify(round1Res.workRecord.gap))
  assert.equal(round1Res.workRecord.wrote, true)
  const ghAfterR1 = JSON.parse(fs.readFileSync(ghStateFile, 'utf8'))
  assert.equal(ghAfterR1.issues['acme/example#1'].comments.length, 1)
  const r1Body = ghAfterR1.issues['acme/example#1'].comments[0].body
  assert.match(r1Body, /未通过/)
  assert.match(r1Body, /缺少边界说明/)
  assert.match(r1Body, /未做并发压测/)

  // Record accepted fix + commit round 2 candidate + resubmit.
  // autoFix already delivered the fix instruction to exec-1.
  fs.writeFileSync(path.join(wtDir, 'impl.js'), '// boundary documented\nexport const ok = true\n')
  git(wtDir, ['add', '.'])
  git(wtDir, ['commit', '-m', 'fix: document boundary'])
  const head2 = git(wtDir, ['rev-parse', 'HEAD'])
  const cmd2 = '# [HIVE-TEST]\nnode --test tests/demo.test.mjs --r2'
  const cmd2Digest = testCommandDigest(cmd2)
  const execEvents = sessionEvents.get('exec-1')
  execEvents.push(
    { seq: 3, type: 'tool/call', data: { callId: 'c2', turn: 't2', step: 1, name: 'bash', arguments: JSON.stringify({ command: cmd2, workdir: wtDir }) } },
    { seq: 4, type: 'tool/result', data: { turn: 't2', step: 1, message: { toolCallId: 'c2', isError: false, content: [{ type: 'text', text: 'ok\n[exit code: 0]' }] } } },
  )
  // Drive the real observeReviewTestRuns hooks so the plugin's in-memory executionStore records round 2.
  const call2 = {
    name: 'bash', host: false, toolStep: 1, token: 'tok-c2', rootCallId: 'c2',
    arguments: { command: cmd2, workdir: wtDir },
    signal: new AbortController().signal,
    agent: { id: 'exec-1', session: { id: 'exec-1', header: { cwd: wtDir }, snapshotEvents: () => [...execEvents] } },
  }
  const result2 = { isError: false, value: { kind: 'foreground', exitCode: 0, cwd: wtDir } }
  for (const fn of handlers.get('tools/execute') ?? []) await fn(call2, async () => result2)
  for (const fn of handlers.get('tools/result') ?? []) fn(call2, result2)
  await tools.get('hive_resubmit_review').execute({ reviewId: started.record.id }, { agent: { id: 'exec-1', session: { id: 'exec-1', header: { cwd: wtDir } } }, signal: new AbortController().signal })

  // Round 2: pass -> independent comment #2 appended, referencing round 1 without altering it.
  const submitRes = await tools.get('hive_submit_review_round').execute({
    reviewId: started.record.id,
    axes: axes('端到端核对'),
    findings: [],
    tests: [{ commandDigest: cmd2Digest, nativeSeq: 4 }],
    scope: ['impl.js 端到端通过检查'],
    uncovered: ['未做线上压测'],
    nextSteps: ['等待批准后合入'],
  }, reviewerExec)

  assert.equal(submitRes.verdict, 'pass')
  assert.ok(submitRes.workRecord, 'hive_submit_review_round must return workRecord receipt')
  assert.equal(submitRes.workRecord.status, 'verified', JSON.stringify(submitRes.workRecord.gap))
  assert.equal(submitRes.workRecord.wrote, true)

  const ghState = JSON.parse(fs.readFileSync(ghStateFile, 'utf8'))
  assert.equal(ghState.issues['acme/example#1'].comments.length, 2)
  assert.equal(ghState.issues['acme/example#1'].comments[0].body, r1Body)
  assert.match(ghState.issues['acme/example#1'].comments[1].body, /通过/)
  assert.match(ghState.issues['acme/example#1'].comments[1].body, /前轮审查/)
  assert.match(ghState.issues['acme/example#1'].comments[1].body, new RegExp(round1Res.workRecord.workKey))
  assert.match(ghState.issues['acme/example#1'].comments[1].body, /未做线上压测/)
  assert.match(ghState.issues['acme/example#1'].comments[1].body, /等待批准后合入/)
  assert.match(ghState.issues['acme/example#1'].comments[1].body, new RegExp(head2))
})

test('端到端：三次正式失败触发独立仲裁，经真实 apply 工具 hive_submit_adjudication 核验身份并独立追加至受控 gh', t => runAdjudicationScene(t))
test('端到端：漏修退回一次，再失败由升级模型接任，修复经过独立复审', t => runAdjudicationScene(t, true))

async function runAdjudicationScene(t, missedFix = false) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hive-adj-public-')))
  const stateDir = path.join(root, 'state')
  const binDir = path.join(root, 'bin')
  const repoDir = path.join(root, 'repo')
  const wtDir = path.join(root, 'wt')
  fs.mkdirSync(binDir, { recursive: true })
  fs.mkdirSync(repoDir, { recursive: true })
  fs.writeFileSync(path.join(binDir, 'gh'), FAKE_GH, { mode: 0o755 })
  const ghStateFile = path.join(root, 'gh-state.json')
  fs.writeFileSync(ghStateFile, JSON.stringify({
    viewer: 'alice', nextId: 800, supportsIssueView: missedFix,
    repos: { 'acme/example': { full_name: 'acme/example', archived: false, has_issues: true, permissions: { pull: true, push: true, admin: false } } },
    issues: { 'acme/example#1': { number: 1, title: 'T17 adjudication test', body: '原单要求：仅实现核心功能。', apiUrl: 'https://api.github.com/repos/acme/example/issues/1', url: 'https://github.com/acme/example/issues/1', comments: [] } },
  }, null, 2))
  const origEnv = Object.fromEntries(['PATH', 'HIVE_FAKE_GH_STATE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM'].map(k => [k, process.env[k]]))
  process.env.PATH = binDir + path.delimiter + origEnv.PATH
  process.env.HIVE_FAKE_GH_STATE = ghStateFile
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_SYSTEM = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'

  git(repoDir, ['init', '-b', 'dev'])
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'base\n')
  git(repoDir, ['add', '.'])
  git(repoDir, ['commit', '-m', 'base'])
  git(repoDir, ['remote', 'add', 'origin', 'https://github.com/acme/example.git'])
  const baseCommit = git(repoDir, ['rev-parse', 'HEAD'])
  git(repoDir, ['worktree', 'add', '-b', 'issue/1-t17', wtDir, baseCommit])
  fs.writeFileSync(path.join(wtDir, 'impl.js'), 'export const step = 1\n')
  git(wtDir, ['add', '.'])
  git(wtDir, ['commit', '-m', 'feat: r1'])
  const head1 = git(wtDir, ['rev-parse', 'HEAD'])

  const hiveStore = openHiveStore(path.join(stateDir, 'spaces.json'))
  const space = hiveStore.createSpace({ name: 'demo', multiRepoMode: false })
  hiveStore.bindWorkspace({
    spaceId: space.id,
    workspace: { id: 'ws-main', path: repoDir, title: 'example' },
    repoFacts: {
      repoName: 'example',
      remote: { name: 'origin', url: 'https://github.com/acme/example.git', host: 'github.com', owner: 'acme', repo: 'example' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'dev' },
    },
  })
  hiveStore.setManagerSession({ spaceId: space.id, sessionId: 'main-1' })
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const ref = parseIssueReference('acme/example#1')
  const issue = {
    number: 1, title: 'T17 adjudication test', body: '原单要求：仅实现核心功能。', state: 'OPEN',
    url: 'https://github.com/acme/example/issues/1',
    author: { login: 'alice' }, updatedAt: '2026-12-29T00:00:00Z', closedAt: null, subIssues: [], parent: null, blockedBy: [],
  }
  const planItem = { key: ref.key, role: 'root', title: issue.title, included: true, executableScope: 'ready', queue: { ready: true, blockers: [], manualPriority: 0 } }
  intakeStore.takeOverPlan({ space: hiveStore.getSpace(space.id), rootRef: ref, rootIssue: issue, plan: { version: 1, items: [planItem], ignored: [], ignoredTotal: 0 }, included: [{ item: planItem, ref, issue }], sessionId: 'main-1', startRequested: true })
  const intake = intakeStore.getTakeover(ref)
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const branch = 'issue/1-t17'
  const worktreeStore = openWorktreeStore(path.join(stateDir, 'worktrees.json'))
  const { record: worktree } = worktreeStore.register({
    spaceId: space.id, repoKey: ref.repoKey, number: ref.number, path: wtDir, branch, baseRef: 'dev', baseCommit,
    repoIdentity: fs.realpathSync(path.resolve(repoDir, git(repoDir, ['rev-parse', '--git-common-dir']))),
  })
  worktreeStore.update(worktree.id, next => { next.status = 'ready' })
  const { record: acquired } = executionStore.acquireSeat({ space: hiveStore.getSpace(space.id), intake, slot: { status: 'granted', slotId: 'slot-1', issueKey: ref.key, spaceId: space.id, resources: [] } })
  executionStore.update(acquired.id, next => {
    next.worktreeId = worktree.id; next.worktreePath = wtDir; next.branch = branch; next.baseCommit = baseCommit
    next.originalSessionId = 'exec-1'; next.sessionId = 'exec-1'; next.status = 'settled'
    next.sessions.push({ sessionId: 'exec-1', openedAt: new Date().toISOString(), reason: 'initial', replaces: null, verifiedAt: new Date().toISOString(), workspaceId: 'ws-wt' })
  })
  executionStore.releaseSeat(acquired.id, { reason: 'settled:fixture' })
  const execution = executionStore.getById(acquired.id)
  const reviewStore = openReviewStore(path.join(stateDir, 'reviews.json'))

  const sessionRows = [
    { sessionId: 'main-1', cwd: repoDir },
    { sessionId: 'exec-1', cwd: wtDir },
    { sessionId: 'exec-2', cwd: wtDir },
    { sessionId: 'reviewer-2', cwd: repoDir },
    { sessionId: 'reviewer-1', cwd: repoDir },
    { sessionId: 'rev-sub-1', cwd: repoDir, parentSessionId: 'reviewer-1' },
  ]
  const liveSessions = new Map()
  const permissions = []
  const selections = []
  const prompts = []
  const sessionEvents = new Map(sessionRows.map(row => [row.sessionId, []]))
  const sessionController = {
    async list() { return { items: sessionRows.map(r => ({ ...r })) } },
    async state() { return { running: false, active: true, queue: [], pendingInput: [] } },
    async events({ address, sessionId }) { const id = address?.sessionId ?? sessionId; return { records: [...(sessionEvents.get(id) ?? [])], hasMore: false } },
    async create() {
      const sessionId = 'arbiter-auto-1'
      sessionRows.push({ sessionId, cwd: repoDir })
      sessionEvents.set(sessionId, [])
      liveSessions.set(sessionId, { id: sessionId, session: { id: sessionId, header: { cwd: repoDir } } })
      return { sessionId }
    },
    async rename() {},
    async resolveAgent(sessionId) { return { agent: { model: { select: selection => selections.push({ sessionId, selection }) } } } },
    async prompt({ sessionId, requestId, content }) {
      prompts.push({ sessionId, requestId, text: content[0]?.text })
      if (sessionEvents.has(sessionId)) {
        const list = sessionEvents.get(sessionId)
        const nextSeq = () => (list.at(-1)?.seq ?? 0) + 1
        const completedRepair = sessionId === 'exec-1' && (requestId === 'targeted-return' || requestId.startsWith('hive-review-fix-'))
        if (completedRepair) list.push({ seq: nextSeq(), type: 'turn/start', data: { turn: requestId } })
        list.push({ seq: nextSeq(), type: 'user/message', data: { source: { rpcId: requestId }, content } })
        if (completedRepair) list.push({ seq: nextSeq(), type: 'turn/end', data: { turn: requestId, reason: 'completed' } })
      }
      return { accepted: true }
    },
  }
  const workspaces = [
    { id: 'ws-main', path: repoDir, title: 'example', sessionIds: ['main-1', 'reviewer-1', 'reviewer-2'] },
    { id: 'ws-wt', path: wtDir, title: 'worktree', sessionIds: ['exec-1', 'exec-2'] },
  ]
  const workspaceRegistry = {
    get: id => workspaces.find(w => w.id === id), list: () => [...workspaces],
    create: () => assert.fail('必须复用已登记的工作区'),
    environments: { mainDirectory: workspace => workspace.path },
  }
  const started = await startIndependentReview({
    space: hiveStore.getSpace(space.id), intake: intakeStore.getTakeover(ref), executionStore, reviewStore, sessionController,
    executionId: execution.id, reviewer: { sessionId: 'reviewer-1', workspacePath: repoDir },
    requirements: { source: issue.url, title: issue.title, body: issue.body },
  })
  reviewStore.recordBriefing(started.record.id, { deliveryId: 'brief-1', sessionId: 'reviewer-1', outcome: 'accepted', round: 1, commit: head1 })
  sessionEvents.get('reviewer-1').push({ seq: 1, type: 'user/message', data: { source: { rpcId: 'brief-1' }, content: [{ type: 'text', text: 'review' }] } })

  const tools = new Map()
  const handlers = new Map()
  const disposers = []
  const noop = () => {}
  const stubs = {
    tools: { register: def => tools.set(def.name, def) }, logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry, sessionController, sessions: liveSessions, agents: {}, jobs: {},
    subagents: {}, commands: { register: noop }, userQuestions: {},
    llm: { listProviders: () => [{ id: 'fixture' }], listModels: async () => [{ provider: 'fixture', id: 'upgraded' }] },
  }
  const ctx = {
    get: name => stubs[name],
    on: (name, fn) => { if (!handlers.has(name)) handlers.set(name, []); handlers.get(name).push(fn) },
    emit: noop,
    effect: install => { const d = install(); if (typeof d === 'function') disposers.push(d) },
    reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions,
    permissionPresets: { set(live, preset) { permissions.push({ sessionId: live.id, preset }) } },
    inject: (_deps, cb) => cb(ctx),
  }
  apply(ctx, { stateDir, pollEnabled: false, workRecordAutoRecovery: false })
  t.after(() => {
    while (disposers.length) { try { disposers.pop()() } catch {} }
    for (const [k, v] of Object.entries(origEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    fs.rmSync(root, { recursive: true, force: true })
  })
  await resumeManagement(tools.get('hive_lifecycle'), 'main-1', repoDir)

  const recordTest = async (tag, sessionId = 'exec-1', exitCode = 1) => {
    const cmd = '# [HIVE-TEST]\nnode --test tests/demo.test.mjs --' + tag
    const cmdDigest = testCommandDigest(cmd)
    const events = sessionEvents.get(sessionId)
    const seqBase = (events.at(-1)?.seq ?? 0) + 1
    events.push(
      { seq: seqBase, type: 'tool/call', data: { callId: 'c-' + tag, turn: 't-' + tag, step: 1, name: 'bash', arguments: JSON.stringify({ command: cmd, workdir: wtDir }) } },
      { seq: seqBase + 1, type: 'tool/result', data: { turn: 't-' + tag, step: 1, message: { toolCallId: 'c-' + tag, isError: false, content: [{ type: 'text', text: `[exit code: ${exitCode}]` }] } } },
    )
    const call = {
      name: 'bash', host: false, toolStep: 1, token: 'tok-' + tag, rootCallId: 'c-' + tag,
      arguments: { command: cmd, workdir: wtDir }, signal: new AbortController().signal,
      agent: { id: sessionId, session: { id: sessionId, header: { cwd: wtDir }, snapshotEvents: () => [...events] } },
    }
    const result = { isError: false, value: { kind: 'foreground', exitCode, cwd: wtDir } }
    for (const fn of handlers.get('tools/execute') ?? []) await fn(call, async () => result)
    for (const fn of handlers.get('tools/result') ?? []) fn(call, result)
    return { commandDigest: cmdDigest, nativeSeq: seqBase + 1 }
  }

  const reviewerExec = { agent: { id: 'reviewer-1', session: { id: 'reviewer-1', header: { cwd: repoDir } } }, signal: new AbortController().signal }
  const executorExec = { agent: { id: 'exec-1', session: { id: 'exec-1', header: { cwd: wtDir } } }, signal: new AbortController().signal }

  const roundFindings = [
    { category: 'over-restriction', summary: '额外要求无用缓存层', evidence: 'impl.js 无缓存', location: 'impl.js:1' },
    { category: 'standards', summary: '命名未按非需求偏好改写', evidence: 'step 命名', location: 'impl.js:1' },
    missedFix ? { category: 'other', summary: '空输入崩溃', evidence: 'TypeError', location: 'impl.js:1' }
      : { category: 'other', summary: '仍要求非原单的扩展点', evidence: '无插件钩子', location: 'impl.js:1' },
  ]
  let lastRoundRes
  for (let round = 1; round <= 3; round += 1) {
    if (round > 1) {
      fs.writeFileSync(path.join(wtDir, 'impl.js'), 'export const step = ' + round + '\n')
      git(wtDir, ['add', '.'])
      git(wtDir, ['commit', '-m', 'fix: r' + round])
      await tools.get('hive_resubmit_review').execute({ reviewId: started.record.id }, executorExec)
    }
    const refTest = await recordTest('r' + round)
    lastRoundRes = await tools.get('hive_submit_review_round').execute({
      reviewId: started.record.id, axes: axes('r' + round),
      findings: [roundFindings[round - 1]],
      tests: [refTest],
    }, reviewerExec)
    assert.equal(lastRoundRes.verdict, 'fail')
    assert.equal(lastRoundRes.workRecord.status, 'verified', JSON.stringify(lastRoundRes.workRecord.gap))
    if (round < 3) {
      assert.equal(lastRoundRes.autoFix?.receipt, 'accepted', JSON.stringify({ autoFix: lastRoundRes.autoFix, autoFixOutcome: lastRoundRes.autoFixOutcome }))
      if (missedFix) await syncExecution({ executionStore: getHostEntry('dsh-ghost-hive').executionStore, executionId: execution.id, sessionController, allowRelease: false })
      getHostEntry('dsh-ghost-hive').executionStore.releaseSeat(execution.id, { reason: 'settled:fixture-fix-r' + round })
    }
  }
  assert.equal(lastRoundRes.record.status, 'adjudication-required')
  assert.equal(lastRoundRes.record.rounds.length, 3)
  assert.equal(lastRoundRes.adjudication.required, true)
  const adjudication = lastRoundRes.adjudication.record
  assert.ok(adjudication?.id, JSON.stringify(lastRoundRes.adjudication))
  assert.deepEqual(permissions, [{ sessionId: 'arbiter-auto-1', preset: 'read-only' }])

  const ghBeforeAdj = JSON.parse(fs.readFileSync(ghStateFile, 'utf8')).issues['acme/example#1'].comments
  assert.equal(ghBeforeAdj.length, 3)

  const submitArgs = {
    adjudicationId: adjudication.id,
    conclusion: 'misjudged',
    items: [{
      round: 3, findingId: lastRoundRes.round.findings[0].id,
      summary: '第 3 轮意见超出原单范围', basis: '原单正文仅要求核心功能，不要求额外扩展点',
      established: false, requiredInIssue: false, blocking: false,
    }],
    evidence: '对照原单与三轮台账，意见均超出原单要求，属误判撤销阻塞。',
    scope: ['三轮审查意见逐项核对'],
    uncovered: ['未重跑外部压力测试'],
  }

  // Identity enforcement: executor, reviewer, and reviewer subagent must all be refused without writing to gh.
  for (const [id, cwd] of [['exec-1', wtDir], ['reviewer-1', repoDir], ['rev-sub-1', repoDir]]) {
    await assert.rejects(
      tools.get('hive_submit_adjudication').execute(submitArgs, { agent: { id, session: { id, header: { cwd } } }, signal: new AbortController().signal }),
      /不是登记的独立裁定者/,
    )
  }
  assert.equal(JSON.parse(fs.readFileSync(ghStateFile, 'utf8')).issues['acme/example#1'].comments.length, 3)

  // Registered independent read-only arbiter submits adjudication -> appended to controlled gh with verified receipt.
  const arbiterExec = { agent: { id: 'arbiter-auto-1', session: { id: 'arbiter-auto-1', header: { cwd: repoDir } } }, signal: new AbortController().signal }
  if (missedFix) {
    const before = prompts.length
    const targeted = { ...submitArgs, conclusion: 'missed-fix', deliveryId: 'targeted-return', evidence: '按原验收复现崩溃。' }
    await assert.rejects(tools.get('hive_submit_adjudication').execute(targeted, arbiterExec), { code: 'NO_BLOCKING_MISSED_FIX' })
    assert.equal(prompts.length, before)
    const confirmed = { ...targeted.items[0], summary: '空输入崩溃', basis: '按原验收复现', established: true, requiredInIssue: true, blocking: true }
    const excluded = { ...targeted.items[0], round: 1, findingId: lastRoundRes.record.rounds[0].findings[0].id, summary: '额外要求无用缓存层' }
    const adj = await tools.get('hive_submit_adjudication').execute({ ...targeted, items: [confirmed, excluded] }, arbiterExec)
    assert.equal(adj.record.status, 'returned')
    await assert.rejects(tools.get('hive_submit_adjudication').execute({ ...targeted, items: [confirmed] }, arbiterExec))
    const returnPrompts = prompts.filter(prompt => prompt.requestId === 'targeted-return')
    assert.deepEqual(returnPrompts.map(prompt => prompt.sessionId), ['exec-1'])
    assert.ok(returnPrompts[0].text.includes(confirmed.summary))
    assert.ok(!returnPrompts[0].text.includes(excluded.summary))
    const execAs = (id, cwd) => ({ agent: { id, session: { id, header: { cwd } } }, signal: new AbortController().signal })
    const manager = execAs('main-1', repoDir)
    const successor = execAs('exec-2', wtDir)
    const checker = execAs('reviewer-2', repoDir)
    const handoverArgs = { reference: 'acme/example#1', kind: 'owner-transfer', adjudicationId: adjudication.id }
    const transfer = tools.get('hive_handover_issue')
    await assert.rejects(transfer.execute({ ...handoverArgs, toSessionId: 'exec-2' }, manager), { code: 'ADJUDICATION_REPAIR_NOT_FAILED' })
    const commitFix = step => {
      fs.writeFileSync(path.join(wtDir, 'impl.js'), `export const step = ${step}\n`)
      git(wtDir, ['add', '.'])
      git(wtDir, ['commit', '-m', `fix: r${step}`])
      return git(wtDir, ['rev-parse', 'HEAD'])
    }
    const attempted = commitFix(4)
    const start = await tools.get('hive_start_issue_review').execute({ reference: 'acme/example#1', reviewer: 'reviewer-2' }, manager)
    const repairReviewPrompt = prompts.find(prompt => prompt.requestId === start.briefing.deliveryId).text
    for (const part of [adjudication.id, confirmed.findingId, 'priorFindingId']) assert.ok(repairReviewPrompt.includes(part), part)
    const failed = await tools.get('hive_submit_review_round').execute({
      reviewId: start.record.id, axes: axes('targeted'), findings: [{ ...roundFindings[2], priorFindingId: confirmed.findingId }],
      tests: [await recordTest('targeted')],
    }, checker)
    assert.equal(failed.verdict, 'fail')
    assert.deepEqual(failed.adjudicationRepair, { adjudicationId: adjudication.id, remainingFindingIds: [confirmed.findingId] })
    assert.equal(prompts.filter(p => p.sessionId === 'exec-1').length, 3)
    await assert.rejects(tools.get('hive_request_review_fix').execute({ reviewId: start.record.id, deliveryId: 'duplicate-targeted' }, checker), /转交/)
    await assert.rejects(transfer.execute({ ...handoverArgs, toSessionId: 'arbiter-auto-1' }, manager), { code: 'HANDOVER_ADJUDICATION_CONFLICT' })
    await assert.rejects(transfer.execute({ ...handoverArgs, toSessionId: 'exec-2' }, manager), { code: 'ADJUDICATION_REPAIR_MODEL_REQUIRED' })
    assert.equal(getHostEntry('dsh-ghost-hive').executionStore.getById(execution.id).sessionId, 'exec-1')
    getHostEntry('dsh-ghost-hive').modelSettings.setGlobal({ role: 'execution', selection: { provider: 'fixture', model: 'upgraded' } })
    const moved = await transfer.execute({ ...handoverArgs, toSessionId: 'exec-2' }, manager)
    assert.equal(moved.execution.sessionId, 'exec-2')
    assert.equal(moved.execution.worktreePath, wtDir)
    assert.equal(moved.handover.latestConfig.model.selection.model, 'upgraded')
    assert.deepEqual(selections.at(-1), { sessionId: 'exec-2', selection: { provider: 'fixture', model: 'upgraded' } })
    const briefing = prompts.find(prompt => prompt.requestId === moved.handover.deliveryId).text
    for (const part of [adjudication.id, lastRoundRes.round.candidateCommit, attempted, 'targeted-return', '空输入崩溃', '独立审查']) assert.ok(briefing.includes(part), part)
    await assert.rejects(tools.get('hive_resubmit_review').execute({ reviewId: start.record.id }, executorExec), /不是当前有效执行会话/)
    const fixed = commitFix(5)
    await tools.get('hive_resubmit_review').execute({ reviewId: start.record.id }, successor)
    const passed = await tools.get('hive_submit_review_round').execute({
      reviewId: start.record.id, axes: axes('successor'), findings: [], tests: [await recordTest('successor', 'exec-2', 0)],
    }, checker)
    assert.equal(passed.record.status, 'passed')
    assert.equal(passed.record.currentCandidate.commit, fixed)
    assert.equal(passed.record.mergeAuthorized, false)
    return
  }
  const adjRes = await tools.get('hive_submit_adjudication').execute(submitArgs, arbiterExec)
  assert.equal(adjRes.record.status, 'concluded')
  assert.equal(adjRes.record.conclusion, 'misjudged')
  assert.equal(adjRes.releaseAuthorized, false)
  assert.equal(adjRes.mergeAuthorized, false)
  assert.equal(adjRes.workRecord.status, 'verified', JSON.stringify(adjRes.workRecord.gap))
  assert.equal(adjRes.workRecord.wrote, true)
  assert.equal(adjRes.workRecord.role, 'arbiter')
  assert.equal(adjRes.workRecord.record.source.role, 'arbiter')
  assert.equal(adjRes.workRecord.record.source.binding.adjudicationId, adjudication.id)

  const ghAfterAdj = JSON.parse(fs.readFileSync(ghStateFile, 'utf8')).issues['acme/example#1'].comments
  assert.equal(ghAfterAdj.length, 4)
  for (let i = 0; i < 3; i += 1) assert.equal(ghAfterAdj[i].body, ghBeforeAdj[i].body)
  const adjBody = ghAfterAdj[3].body
  assert.match(adjBody, new RegExp(adjudication.id))
  assert.match(adjBody, /不成立/)
  assert.match(adjBody, /非本单必修/)
  assert.match(adjBody, /不阻塞/)
  assert.match(adjBody, /无新证据不得重复阻塞/)

  // Duplicate submission is refused and must not append a 5th comment.
  await assert.rejects(tools.get('hive_submit_adjudication').execute(submitArgs, arbiterExec))
  assert.equal(JSON.parse(fs.readFileSync(ghStateFile, 'utf8')).issues['acme/example#1'].comments.length, 4)
}

test('端到端 #281：统一结论脱敏汇总、重复投递复用、纠正保留原文、接任主审提交前读回并完成复审', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hive-review-281-')))
  const stateDir = path.join(root, 'state')
  const binDir = path.join(root, 'bin')
  const repoDir = path.join(root, 'repo')
  const wtDir = path.join(root, 'wt')
  fs.mkdirSync(binDir, { recursive: true })
  fs.mkdirSync(repoDir, { recursive: true })
  fs.writeFileSync(path.join(binDir, 'gh'), FAKE_GH, { mode: 0o755 })
  const ghStateFile = path.join(root, 'gh-state.json')
  fs.writeFileSync(ghStateFile, JSON.stringify({
    viewer: 'alice', nextId: 800,
    repos: { 'acme/example': { full_name: 'acme/example', archived: false, has_issues: true, permissions: { pull: true, push: true, admin: false } } },
    issues: { 'acme/example#1': { number: 1, title: 'T3 #281 test', body: '要求保留全部匹配项和原顺序。', apiUrl: 'https://api.github.com/repos/acme/example/issues/1', url: 'https://github.com/acme/example/issues/1', comments: [] } },
  }, null, 2))
  const origPath = process.env.PATH
  const origGhState = process.env.HIVE_FAKE_GH_STATE
  const origGitGlobal = process.env.GIT_CONFIG_GLOBAL
  const origGitSystem = process.env.GIT_CONFIG_SYSTEM
  const origGitNoSystem = process.env.GIT_CONFIG_NOSYSTEM
  process.env.PATH = binDir + path.delimiter + origPath
  process.env.HIVE_FAKE_GH_STATE = ghStateFile
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  process.env.GIT_CONFIG_SYSTEM = '/dev/null'
  process.env.GIT_CONFIG_NOSYSTEM = '1'

  git(repoDir, ['init', '-b', 'dev'])
  fs.writeFileSync(path.join(repoDir, 'list.js'), 'export const keep = xs => xs.slice(0, 10)\n')
  git(repoDir, ['add', '.'])
  git(repoDir, ['commit', '-m', 'base'])
  git(repoDir, ['remote', 'add', 'origin', 'https://github.com/acme/example.git'])
  const baseCommit = git(repoDir, ['rev-parse', 'HEAD'])
  git(repoDir, ['worktree', 'add', '-b', 'issue/1-281', wtDir, baseCommit])
  fs.writeFileSync(path.join(wtDir, 'list.js'), 'export const keep = xs => xs.filter(Boolean).slice(0, 10)\n')
  git(wtDir, ['add', '.'])
  git(wtDir, ['commit', '-m', 'feat: filter'])
  const head1 = git(wtDir, ['rev-parse', 'HEAD'])

  const hiveStore = openHiveStore(path.join(stateDir, 'spaces.json'))
  const space = hiveStore.createSpace({ name: 'demo-281', multiRepoMode: false })
  hiveStore.bindWorkspace({
    spaceId: space.id,
    workspace: { id: 'ws-main', path: repoDir, title: 'example' },
    repoFacts: {
      repoName: 'example',
      remote: { name: 'origin', url: 'https://github.com/acme/example.git', host: 'github.com', owner: 'acme', repo: 'example' },
      account: { status: 'verified', login: 'alice', host: 'github.com' },
      devBranch: { name: 'dev' },
    },
  })
  hiveStore.setManagerSession({ spaceId: space.id, sessionId: 'main-1' })
  const intakeStore = openIntakeStore(path.join(stateDir, 'intakes.json'))
  const ref = parseIssueReference('acme/example#1')
  const issue = {
    number: 1, title: 'T3 #281 test', body: '要求保留全部匹配项和原顺序。', state: 'OPEN',
    url: 'https://github.com/acme/example/issues/1',
    author: { login: 'alice' }, updatedAt: '2026-12-29T00:00:00Z', closedAt: null, subIssues: [], parent: null, blockedBy: [],
  }
  const planItem = { key: ref.key, role: 'root', title: issue.title, included: true, executableScope: 'ready', queue: { ready: true, blockers: [], manualPriority: 0 } }
  intakeStore.takeOverPlan({ space: hiveStore.getSpace(space.id), rootRef: ref, rootIssue: issue, plan: { version: 1, items: [planItem], ignored: [], ignoredTotal: 0 }, included: [{ item: planItem, ref, issue }], sessionId: 'main-1', startRequested: true })
  const intake = intakeStore.getTakeover(ref)
  const executionStore = openExecutionStore(path.join(stateDir, 'executions.json'))
  const { record: acquired } = executionStore.acquireSeat({ space: hiveStore.getSpace(space.id), intake, slot: { status: 'granted', slotId: 'slot-1', issueKey: ref.key, spaceId: space.id, resources: [] } })
  executionStore.update(acquired.id, next => {
    next.worktreeId = 'wt-1'; next.worktreePath = wtDir; next.branch = 'issue/1-281'; next.baseCommit = baseCommit
    next.originalSessionId = 'exec-1'; next.sessionId = 'exec-1'; next.status = 'settled'
    next.sessions.push({ sessionId: 'exec-1', openedAt: new Date().toISOString(), reason: 'initial', replaces: null, verifiedAt: new Date().toISOString(), workspaceId: 'ws-main' })
  })
  executionStore.releaseSeat(acquired.id, { reason: 'settled:fixture' })
  const execution = executionStore.getById(acquired.id)
  const reviewStore = openReviewStore(path.join(stateDir, 'reviews.json'))
  const cmd1 = '# [HIVE-TEST]\nnode --test tests/list.test.mjs'
  const cmd1Digest = testCommandDigest(cmd1)
  executionStore.recordTestRun({
    executionId: execution.id, spaceId: space.id, sessionId: 'exec-1', rootCallId: 'c1', callSeq: 1,
    commandDigest: cmd1Digest, cwd: wtDir, head: head1, branch: 'issue/1-281', exitCode: 0,
  })
  const sessionEvents = new Map([
    ['exec-1', [
      { seq: 1, type: 'tool/call', data: { callId: 'c1', turn: 't1', step: 1, name: 'bash', arguments: JSON.stringify({ command: cmd1, workdir: wtDir }) } },
      { seq: 2, type: 'tool/result', data: { turn: 't1', step: 1, message: { toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'ok\n[exit code: 0]' }] } } },
    ]],
    ['reviewer-1', []],
    ['reviewer-2', []],
  ])
  const liveIds = new Set(['main-1', 'exec-1', 'reviewer-1', 'reviewer-2'])
  const sessions = new Map([
    ['reviewer-1', { id: 'reviewer-1', permissions: { preset: 'read-only' }, snapshotEvents: () => [...(sessionEvents.get('reviewer-1') ?? [])] }],
    ['reviewer-2', { id: 'reviewer-2', permissions: { preset: 'read-only' }, snapshotEvents: () => [...(sessionEvents.get('reviewer-2') ?? [])] }],
  ])
  const sessionController = {
    async list() {
      return {
        items: [
          { sessionId: 'main-1', cwd: repoDir },
          { sessionId: 'exec-1', cwd: wtDir },
          ...(liveIds.has('reviewer-1') ? [{ sessionId: 'reviewer-1', cwd: repoDir }] : []),
          ...(liveIds.has('reviewer-2') ? [{ sessionId: 'reviewer-2', cwd: repoDir }] : []),
        ],
      }
    },
    async state({ sessionId }) { return { running: false, active: liveIds.has(sessionId), queue: [], pendingInput: [] } },
    async resolveAgent() { return { model: { select: async () => {} } } },
    async events({ address, sessionId }) { const id = address?.sessionId ?? sessionId; return { records: [...(sessionEvents.get(id) ?? [])], hasMore: false } },
    async prompt({ sessionId, requestId, content }) {
      if (sessionEvents.has(sessionId)) {
        const list = sessionEvents.get(sessionId)
        list.push({ seq: list.length + 1, type: 'user/message', data: { source: { rpcId: requestId }, content } })
      }
      return { accepted: true }
    },
  }
  const workspaces = [{ id: 'ws-main', path: repoDir, title: 'example', sessionIds: ['main-1', 'owner-1', 'reviewer-1', 'reviewer-2'] }]
  const workspaceRegistry = { get: id => workspaces.find(w => w.id === id), list: () => [...workspaces], environments: { mainDirectory: () => repoDir } }
  const started = await startIndependentReview({
    space: hiveStore.getSpace(space.id), intake: intakeStore.getTakeover(ref), executionStore, reviewStore, sessionController,
    executionId: execution.id, reviewer: { sessionId: 'reviewer-1', workspacePath: repoDir },
    requirements: { source: 'https://github.com/acme/example/issues/1', title: 'T3 #281 test', body: '要求保留全部匹配项和原顺序。' },
  })
  reviewStore.recordBriefing(started.record.id, { deliveryId: 'brief-1', sessionId: 'reviewer-1', outcome: 'accepted', round: 1, commit: head1 })
  sessionEvents.get('reviewer-1').push({ seq: 1, type: 'user/message', data: { source: { rpcId: 'brief-1' }, content: [{ type: 'text', text: 'review' }] } })

  const tools = new Map()
  const handlers = new Map()
  const disposers = []
  const noop = () => {}
  const stubs = {
    tools: { register: def => tools.set(def.name, def) }, logger: { info: noop, warn: noop, error: noop, debug: noop },
    workspaceRegistry, sessionController, sessions, agents: {},
    permissionPresets: { set: async (live, preset) => { live.permissions = { preset } }, get: live => live.permissions?.preset ?? 'read-only' },
    llm: { listProviders: () => [{ id: 'mock' }], listModels: async () => [{ provider: 'mock', id: 'sol-latest', name: 'Sol' }] }, jobs: {}, subagents: {}, commands: { register: noop }, userQuestions: {},
  }
  const ctx = {
    get: name => stubs[name],
    on: (name, fn) => { if (!handlers.has(name)) handlers.set(name, []); handlers.get(name).push(fn) },
    emit: noop,
    effect: install => { const d = install(); if (typeof d === 'function') disposers.push(d) },
    reflect: { provide: noop }, tools: stubs.tools, commands: stubs.commands, userQuestions: stubs.userQuestions, permissionPresets: stubs.permissionPresets,
    inject: (_deps, cb) => cb(ctx),
  }
  apply(ctx, { stateDir, pollEnabled: false, workRecordAutoRecovery: false })
  t.after(() => {
    while (disposers.length) { try { disposers.pop()() } catch {} }
    process.env.PATH = origPath
    if (origGhState === undefined) delete process.env.HIVE_FAKE_GH_STATE
    else process.env.HIVE_FAKE_GH_STATE = origGhState
    if (origGitGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = origGitGlobal
    if (origGitSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM
    else process.env.GIT_CONFIG_SYSTEM = origGitSystem
    if (origGitNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM
    else process.env.GIT_CONFIG_NOSYSTEM = origGitNoSystem
    fs.rmSync(root, { recursive: true, force: true })
  })
  await resumeManagement(tools.get('hive_lifecycle'), 'main-1', repoDir)

  const managerExec = { agent: { id: 'main-1', session: { id: 'main-1', header: { cwd: repoDir } } }, signal: new AbortController().signal }
  const reviewer1Exec = { agent: { id: 'reviewer-1', session: { id: 'reviewer-1', header: { cwd: repoDir } } }, signal: new AbortController().signal }
  const reviewer2Exec = { agent: { id: 'reviewer-2', session: { id: 'reviewer-2', header: { cwd: repoDir } } }, signal: new AbortController().signal }
  const fakeSecret = 'ghp_' + 'Ab12Cd34Ef56Gh78Ij90Kl12Mn34'

  // Round 1 (fail): single sanitized comment with delegation, severity [P1], merged rationale, rejected opinion + secret redaction.
  const r1Args = {
    reviewId: started.record.id,
    axes: axes('初审双专项汇总'),
    findings: [{ category: 'requirement-omission', summary: '[P1] 静默截断到 10 项', evidence: 'list.js:1 使用 slice(0, 10)', location: 'list.js:1' }],
    tests: [{ commandDigest: cmd1Digest, nativeSeq: 2 }],
    scope: ['实际分工：并行委派需求审查与代码审查，主审独立复核', '范围：list.js 与原单全部匹配要求'],
    basis: '合并与采纳：两专项均指出 slice(0, 10) 截断违反全量要求，按 [P1] 采纳；驳回意见：代码专项建议改写变量名 keep 为 filterAll（理由：无行为差异，属个人偏好；证据：list.js:1 对外导出名不变）。泄露测试 token=' + fakeSecret,
    uncovered: ['超过 10 项的大输入边界未跑测试'],
    nextSteps: ['移除 slice(0, 10) 并补充 >10 项顺序与全量测试后复审'],
  }
  const r1Res = await tools.get('hive_submit_review_round').execute(r1Args, reviewer1Exec)
  assert.equal(r1Res.verdict, 'fail')
  assert.equal(r1Res.workRecord.status, 'verified', JSON.stringify(r1Res.workRecord.gap))
  assert.equal(r1Res.workRecord.wrote, true)
  const commentsAfterR1 = JSON.parse(fs.readFileSync(ghStateFile, 'utf8')).issues['acme/example#1'].comments
  assert.equal(commentsAfterR1.length, 1)
  const r1Body = commentsAfterR1[0].body
  assert.match(r1Body, /实际分工：并行委派需求审查与代码审查/)
  assert.match(r1Body, /\[P1\] 静默截断到 10 项/)
  assert.match(r1Body, /合并与采纳/)
  assert.match(r1Body, /驳回意见：.*无行为差异/)
  assert.match(r1Body, /超过 10 项的大输入边界未跑测试/)
  assert.match(r1Body, /移除 slice\(0, 10\)/)
  assert.match(r1Body, /mergeAuthorized=false/)
  assert.ok(!r1Body.includes(fakeSecret), 'secret token must be redacted before posting')

  // Verify formal round submission is immutable/single-comment for round 1 before correction.
  assert.equal(JSON.parse(fs.readFileSync(ghStateFile, 'utf8')).issues['acme/example#1'].comments.length, 1)

  // Correction via hive_record_work appends a new comment preserving round 1 verbatim.
  const corrRes = await tools.get('hive_record_work').execute({
    reference: 'acme/example#1',
    role: 'reviewer',
    kind: 'note',
    node: 'review',
    reviewId: started.record.id,
    round: 1,
    title: '第 1 轮纠正说明：补充驳回行号',
    summary: '纠正第 1 轮驳回证据中的描述：导出函数名位于 list.js:1，原第 1 轮评论原样保留。',
    evidence: [{ label: '第 1 轮审查评论', url: r1Res.workRecord.url }],
  }, reviewer1Exec)
  assert.equal(corrRes.status, 'verified', JSON.stringify(corrRes.gap))
  assert.equal(corrRes.wrote, true)
  const commentsAfterCorr = JSON.parse(fs.readFileSync(ghStateFile, 'utf8')).issues['acme/example#1'].comments
  assert.equal(commentsAfterCorr.length, 2)
  assert.equal(commentsAfterCorr[0].body, r1Body)
  assert.match(commentsAfterCorr[1].body, /原第 1 轮评论原样保留/)

  // Executor fixes and resubmits candidate 2.
  fs.writeFileSync(path.join(wtDir, 'list.js'), 'export const keep = xs => xs.filter(Boolean)\n')
  git(wtDir, ['add', '.'])
  git(wtDir, ['commit', '-m', 'fix: keep all items in order'])
  const head2 = git(wtDir, ['rev-parse', 'HEAD'])
  const cmd2 = '# [HIVE-TEST]\nnode --test tests/list.test.mjs --over-10'
  const cmd2Digest = testCommandDigest(cmd2)
  const execEvents = sessionEvents.get('exec-1')
  execEvents.push(
    { seq: 3, type: 'tool/call', data: { callId: 'c2', turn: 't2', step: 1, name: 'bash', arguments: JSON.stringify({ command: cmd2, workdir: wtDir }) } },
    { seq: 4, type: 'tool/result', data: { turn: 't2', step: 1, message: { toolCallId: 'c2', isError: false, content: [{ type: 'text', text: 'ok\n[exit code: 0]' }] } } },
  )
  const call2 = {
    name: 'bash', host: false, toolStep: 1, token: 'tok-c2', rootCallId: 'c2',
    arguments: { command: cmd2, workdir: wtDir }, signal: new AbortController().signal,
    agent: { id: 'exec-1', session: { id: 'exec-1', header: { cwd: wtDir }, snapshotEvents: () => [...execEvents] } },
  }
  const result2 = { isError: false, value: { kind: 'foreground', exitCode: 0, cwd: wtDir } }
  for (const fn of handlers.get('tools/execute') ?? []) await fn(call2, async () => result2)
  for (const fn of handlers.get('tools/result') ?? []) fn(call2, result2)
  await tools.get('hive_resubmit_review').execute({ reviewId: started.record.id }, { agent: { id: 'exec-1', session: { id: 'exec-1', header: { cwd: wtDir } } }, signal: new AbortController().signal })

  // reviewer-1 closes (no longer live, still listed for #219 lineage verification); formally replace with reviewer-2.
  sessions.delete('reviewer-1')
  const replaced = await tools.get('hive_replace_reviewer').execute({
    reference: 'acme/example#1',
    reviewId: started.record.id,
    reviewer: 'reviewer-2',
  }, managerExec)
  assert.equal(replaced.changed, true)
  assert.equal(replaced.record.reviewer.sessionId, 'reviewer-2')

  // Before submitting round 2, takeover reviewer-2 CAN read back prior round + rejection rationale + correction.
  const recovered = await tools.get('hive_read_work_records').execute({ reference: 'acme/example#1' }, reviewer2Exec)
  assert.equal(recovered.comments.length, 2)
  assert.ok(recovered.comments.some(c => /驳回意见：.*无行为差异/.test(c.body)))
  assert.ok(recovered.comments.some(c => /原第 1 轮评论原样保留/.test(c.body)))
  const recoveredText = tools.get('hive_read_work_records').output.render({ reference: 'acme/example#1' }, recovered)[0].text
  assert.match(recoveredText, /  正文：### 第 1 轮初审/)
  assert.match(recoveredText, /  综合依据：合并与采纳：两专项均指出 slice\(0, 10\) 截断违反全量要求.*驳回意见：.*无行为差异/)
  assert.ok(!recoveredText.includes(fakeSecret), 'rendered basis must remain redacted')

  // Before submitting round 2, takeover reviewer-2 still CANNOT write comments, and old reviewer-1 CANNOT submit round 2.
  await assert.rejects(tools.get('hive_record_work').execute({
    reference: 'acme/example#1', role: 'reviewer', kind: 'note', node: 'review',
    title: '未提交前越权写入', summary: '应被拒绝', evidence: [{ label: 'issue', url: 'https://github.com/acme/example/issues/1' }],
  }, reviewer2Exec), err => err.code === 'WORK_RECORD_ROLE_MISMATCH')
  await assert.rejects(tools.get('hive_submit_review_round').execute({
    reviewId: started.record.id, axes: axes('旧主审越权'), findings: [], tests: [{ commandDigest: cmd2Digest, nativeSeq: 4 }],
  }, reviewer1Exec))

  // Round 2 (pass) by takeover reviewer-2 appends unique comment referencing round 1 without changing prior comments.
  const r2Res = await tools.get('hive_submit_review_round').execute({
    reviewId: started.record.id,
    axes: axes('接任增量复审'),
    findings: [],
    tests: [{ commandDigest: cmd2Digest, nativeSeq: 4 }],
    scope: ['实际分工：接任主审独立完成增量复审', '范围：head1..head2 差异与 >10 项测试'],
    basis: '核对第 1 轮 [P1] 截断问题已移除 slice(0, 10) 且保序测试通过；无新证据不重提第 1 轮已驳回的变量名建议。',
    uncovered: ['未做生产环境压测'],
    nextSteps: ['审查通过，等待仓库规则与固定候选批准'],
  }, reviewer2Exec)
  assert.equal(r2Res.verdict, 'pass')
  assert.equal(r2Res.workRecord.status, 'verified', JSON.stringify(r2Res.workRecord.gap))
  assert.equal(r2Res.workRecord.wrote, true)
  const commentsAfterR2 = JSON.parse(fs.readFileSync(ghStateFile, 'utf8')).issues['acme/example#1'].comments
  assert.equal(commentsAfterR2.length, 3)
  assert.equal(commentsAfterR2[0].body, r1Body)
  assert.equal(commentsAfterR2[1].body, commentsAfterCorr[1].body)
  assert.match(commentsAfterR2[2].body, /第 2 轮（复审） · 结论：通过/)
  assert.match(commentsAfterR2[2].body, /前轮审查：第 1 轮/)
  assert.match(commentsAfterR2[2].body, new RegExp(r1Res.workRecord.workKey))
  assert.match(commentsAfterR2[2].body, /无新证据不重提第 1 轮已驳回的变量名建议/)
  assert.match(commentsAfterR2[2].body, /mergeAuthorized=false/)
  assert.match(commentsAfterR2[2].body, new RegExp(head2))

  // Also verify priorFindingId + newEvidence are rendered in Issue comments when a finding references a prior round.
  const scene = makeScene()
  try {
    const sc = { async list() { return { items: [{ sessionId: 'reviewer-1', cwd: scene.workspacePath }, { sessionId: 'exec-1', cwd: scene.workspacePath }] } }, async events() { return { records: [], hasMore: false } } }
    const rev = {
      id: 'rev-prior-ref', spaceId: 'space-1', repoKey: 'github.com/acme/example', number: 1, issueKey: REF.key,
      branch: 'issue/1', baseCommit: 'a'.repeat(40), requirements: { source: 'https://github.com/acme/example/issues/1', title: 'req', body: 'body' },
      status: 'fix-requested', rounds: [
        { round: 1, reviewerSessionId: 'reviewer-1', candidateCommit: 'a'.repeat(40), verdict: 'fail', findings: [{ id: 'R1-F1', category: 'regression', summary: '[P1] 顺序错乱', evidence: 'a.js:1' }] },
        { round: 2, reviewerSessionId: 'reviewer-1', candidateCommit: 'b'.repeat(40), verdict: 'fail', findings: [{ id: 'R2-F1', category: 'regression', summary: '[P1] 顺序仍错乱', evidence: 'a.js:2', priorFindingId: 'R1-F1', newEvidence: '补充 >10 项反序复现用例' }] },
      ],
    }
    scene.reviews.push(rev)
    const pub = await publishReviewRoundRecord({
      ...scene.deps, review: rev, round: rev.rounds[1],
      execution: { id: 'exec-1', sessionId: 'exec-1', originalSessionId: 'exec-1', worktreePath: scene.workspacePath },
      sessionController: sc, agent: scene.agent('reviewer-1', scene.workspacePath),
      basis: '依据新复现用例确认仍需修复。',
    })
    assert.equal(pub.status, 'verified', JSON.stringify(pub.gap))
    const pubAgain = await publishReviewRoundRecord({
      ...scene.deps, review: rev, round: rev.rounds[1],
      execution: { id: 'exec-1', sessionId: 'exec-1', originalSessionId: 'exec-1', worktreePath: scene.workspacePath },
      sessionController: sc, agent: scene.agent('reviewer-1', scene.workspacePath),
      basis: '依据新复现用例确认仍需修复。',
    })
    assert.equal(pubAgain.wrote, false)
    assert.equal(pubAgain.reused, true)
    assert.equal(pubAgain.workKey, pub.workKey)
    const priorBack = await read(scene.deps, scene.agent('reviewer-1', scene.workspacePath))
    const pubComments = priorBack.comments.filter(c => c.recordKey === pub.workKey)
    assert.equal(pubComments.length, 1)
    const commentBody = pubComments[0].body
    assert.match(commentBody, /关联前轮 R1-F1/)
    assert.match(commentBody, /新证据：补充 >10 项反序复现用例/)
  } finally { scene.cleanup() }
})

test('task-212: renderWorkRecordResult shows sanitized bounded 综合依据 only for verified same-issue automatic review records', async () => {
  const scene = makeScene()
  try {
    const longTail = '边界核对'.repeat(120)
    const rawSecret = 'sk-' + '1234567890abcdef'
    const sc = { async list() { return { items: [{ sessionId: 'reviewer-1', cwd: scene.workspacePath }, { sessionId: 'exec-1', cwd: scene.workspacePath }] } }, async events() { return { records: [], hasMore: false } } }
    const rev = {
      id: 'rev-basis-readback', spaceId: 'space-1', repoKey: 'github.com/acme/example', number: 1, issueKey: REF.key,
      branch: 'issue/1', baseCommit: 'a'.repeat(40), requirements: { source: 'https://github.com/acme/example/issues/1', title: 'req', body: 'body' },
      status: 'fix-requested', rounds: [
        { round: 1, reviewerSessionId: 'reviewer-1', candidateCommit: 'a'.repeat(40), verdict: 'fail', axes: {}, findings: [{ id: 'R1-F1', category: 'regression', summary: '[P1] 浅拷贝问题', evidence: 'a.js:1' }], tests: [] },
      ],
    }
    scene.reviews.push(rev)
    const pub = await publishReviewRoundRecord({
      ...scene.deps, review: rev, round: rev.rounds[0],
      execution: { id: 'exec-1', sessionId: 'exec-1', originalSessionId: 'exec-1', worktreePath: scene.workspacePath },
      sessionController: sc, agent: scene.agent('reviewer-1', scene.workspacePath),
      basis: `浅拷贝元素身份未单独断言；密钥样例=${rawSecret}。\n第二行说明。${longTail}`,
    })
    assert.equal(pub.status, 'verified')
    const reviewer = scene.agent('reviewer-1', scene.workspacePath)
    const note = await submit(scene.deps, {
      reference: REF.key, role: 'reviewer', kind: 'note', node: 'review', reviewId: rev.id, round: 1,
      evidence: [{ label: '候选', url: rev.requirements.source }],
      title: '补充核查', summary: '驳回输入突变意见。slice 创建新数组，测试确认原数组未改变。',
    }, reviewer)
    const readBack = await read(scene.deps, reviewer)
    const rendered = renderWorkRecordResult(readBack)
    assert.match(rendered, /审查补充：驳回输入突变意见。slice 创建新数组，测试确认原数组未改变。/)
    const noteComment = readBack.comments.find(c => c.recordKey === note.workKey)
    assert.doesNotMatch(renderWorkRecordResult({ ...readBack, comments: [{ ...noteComment, contentMatches: false }] }), /审查补充：/)
    assert.match(rendered, /  正文：### 第 1 轮初审/)
    const basisMatches = rendered.split('\n').filter(line => line.startsWith('  综合依据：'))
    assert.equal(basisMatches.length, 1)
    assert.match(basisMatches[0], /浅拷贝元素身份未单独断言/)
    assert.match(basisMatches[0], /第二行说明。/)
    assert.ok(!basisMatches[0].includes('六轴依据：'), 'basis line must stop before 六轴依据')
    assert.ok(!basisMatches[0].includes(rawSecret), 'basis line must redact secrets')
    assert.ok(basisMatches[0].endsWith('…'), 'long basis line must be bounded')
    assert.ok(basisMatches[0].slice('  综合依据：'.length).length <= 401)

    const autoComment = readBack.comments.find(c => c.recordKey === pub.workKey)
    const autoRecord = readBack.records.find(r => r.workKey === pub.workKey)
    assert.ok(autoComment && autoRecord)

    const renderSingle = (comment, record = autoRecord, reference = readBack.issue.reference) => renderWorkRecordResult({
      ...readBack,
      issue: { ...readBack.issue, reference },
      comments: [comment],
      records: record ? [record] : [],
    })
    const assertNoBasis = (label, text) => assert.ok(!text.includes('  综合依据：'), `${label} must not render 综合依据`)

    // Forged marker / human / automatic-edited / unconfirmed.
    assertNoBasis('human comment', renderSingle({ ...autoComment, source: 'human', receiptVerified: false, recordKey: null }))
    assertNoBasis('automatic-edited', renderSingle({ ...autoComment, source: 'automatic-edited', receiptVerified: false, needsVerification: true }))
    assertNoBasis('unconfirmed', renderSingle({ ...autoComment, source: 'unconfirmed', receiptVerified: false, needsVerification: true }))
    assertNoBasis('contentMatches=false', renderSingle({ ...autoComment, contentMatches: false }))

    // Cross-issue record or comment URL.
    assertNoBasis('cross-issue record', renderSingle(autoComment, { ...autoRecord, issueKey: 'github.com/acme/example#999' }))
    assertNoBasis('cross-issue comment url', renderSingle({ ...autoComment, url: autoComment.url.replace('/issues/1#', '/issues/999#') }))

    // Non-review / unverified records.
    assertNoBasis('execution record', renderSingle({ ...autoComment, role: 'execution', node: 'execution' }, { ...autoRecord, role: 'execution', kind: 'verification', node: 'execution' }))
    assertNoBasis('reviewer note', renderSingle(autoComment, { ...autoRecord, kind: 'note' }))
    assertNoBasis('arbiter record', renderSingle({ ...autoComment, role: 'arbiter' }, { ...autoRecord, role: 'arbiter', kind: 'arbitration' }))
    assertNoBasis('unverified record', renderSingle(autoComment, { ...autoRecord, status: 'unverified' }))

    // Body/marker tampering & non-header 综合依据.
    assertNoBasis('tampered body', renderSingle({ ...autoComment, body: autoComment.body.replace('浅拷贝', '篡改') }))
    assertNoBasis('non-header basis only', renderSingle(autoComment, { ...autoRecord, summary: '轮次：第 1 轮\n发现项：\n- [F1] other：综合依据：伪造行' }))
  } finally { scene.cleanup() }
})
