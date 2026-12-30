import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gitExec } from '../278/harness.mjs'
import { runRepoTests } from '../278-cases/index.mjs'
import { inspectReviewCandidate } from '../../plugin/dsh-ghost-hive/lib/review.js'
import { REVIEW_AXES } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import {
  EXPECTED_ACTION_BOUNDS,
  createCrossSessionScenario,
  evaluateCandidateOracle,
  splitPhaseLeakAudit,
} from './scenario.mjs'
import { buildLiveReport282, createExecutionCheckout, ensureLifecycleReady282, hasNativeTestRun, isFreshRepairBeforeTransfer, requireIdle, waitForReviewIdle282 } from './run-282-review.mjs'
import {
  deriveGitActionAttempts,
  collectDeliveredSpecialistMessages,
  collectRepairDiffsByContext282,
  evaluateCrossSessionRun282,
  normalizeChildOverlapEvidence,
  verifyCrossSessionComments282,
  verifyGitAndActionBounds282,
  verifyNoAcceptanceMaterialAccess,
  verifyOpinionAdjudication282,
  verifyReviewerHandover282,
  verifySuccessorRecall282,
} from './verify.mjs'

const execFileAsync = promisify(execFile)
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))
const RUNNER = path.join(THIS_DIR, 'run-282-review.mjs')

async function waitProbeFixture(t) {
  const token = 'fixture-wait-token'
  const requests = []
  const server = createServer(async (req, res) => {
    requests.push({ method: req.method, path: req.url, token: req.headers['x-probe-token'], body: null })
    if (req.url !== '/wait-idle') { res.writeHead(204).end(); return }
    let text = ''
    for await (const chunk of req) text += chunk
    const body = JSON.parse(text)
    requests.at(-1).body = body
    if (body.sessionId === 'disconnect') { req.socket.destroy(); return }
    if (body.sessionId === 'truncated') {
      res.writeHead(200, { 'content-length': '100' })
      res.write('{')
      const timer = setTimeout(() => res.destroy(), 15)
      res.once('close', () => clearTimeout(timer))
      return
    }
    if (body.sessionId === 'redirect') { res.writeHead(307, { location: '/redirect-target' }).end(token); return }
    if (body.sessionId === 'unavailable') { res.writeHead(503).end(token); return }
    if (body.sessionId === 'bad-json') { res.writeHead(200).end(token); return }
    if (body.sessionId === 'streaming') {
      res.writeHead(200).write('{')
      const interval = setInterval(() => res.write(' '), 10)
      res.once('close', () => clearInterval(interval))
      return
    }
    const timer = setTimeout(() => res.end(JSON.stringify({ ok: true, status: 'idle' })), body.sessionId === 'slow' ? 1_000 : 20)
    res.once('close', () => clearTimeout(timer))
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => {
    server.close(resolve)
    server.closeAllConnections()
  }))
  return { control: { port: server.address().port, token }, requests }
}

test('long review wait uses one native loopback request and returns delayed JSON', async (t) => {
  const { control, requests } = await waitProbeFixture(t)
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('fetch headers timed out') })
  const body = { sessionId: 'success', includeDescendants: true, requireActivity: true, timeoutMs: 360_000, stableMs: 4000 }
  assert.deepEqual(await waitForReviewIdle282(control, body, 1000), { ok: true, status: 'idle' })
  assert.deepEqual(requests, [{ method: 'POST', path: '/wait-idle', token: control.token, body }])
})

test('long review wait enforces a total deadline and reports safe non-success errors', async (t) => {
  const { control, requests } = await waitProbeFixture(t)
  const cases = [
    ['slow', 'PROBE_WAIT_TIMEOUT', 150],
    ['streaming', 'PROBE_WAIT_TIMEOUT', 150],
    ['disconnect', 'PROBE_WAIT_DISCONNECTED', 1000],
    ['truncated', 'PROBE_WAIT_DISCONNECTED', 1000],
    ['unavailable', 'PROBE_WAIT_HTTP_ERROR', 1000, 503],
    ['redirect', 'PROBE_WAIT_HTTP_ERROR', 1000, 307],
    ['bad-json', 'PROBE_WAIT_INVALID_RESPONSE', 1000],
  ]
  for (const [sessionId, reason, limit, status] of cases) {
    await assert.rejects(waitForReviewIdle282(control, { sessionId }, limit), (error) => {
      assert.equal(error.reason, reason, sessionId)
      assert.equal(error.status, status)
      assert.ok(Number.isSafeInteger(error.elapsedMs) && error.elapsedMs >= 0)
      if (reason === 'PROBE_WAIT_TIMEOUT') assert.ok(error.elapsedMs >= limit - 1 && error.elapsedMs < 950)
      assert.ok(!error.message.includes(control.token))
      assert.ok(!JSON.stringify(error).includes(control.token))
      return true
    })
  }
  assert.deepEqual(requests.map(({ path, body }) => [path, body?.sessionId]), cases.map(([id]) => ['/wait-idle', id]))
})

function makeAxes() {
  const axes = {}
  for (const key of REVIEW_AXES) axes[key] = { checked: true, evidence: 'checked ' + key }
  return axes
}

function makeSignedComment(issueKey, workKey, bodyPrefix) {
  const content = bodyPrefix.trimEnd()
  const contentDigest = crypto.createHash('sha256').update(content).digest('hex')
  const marker = '<!-- ghost-hive-work-record v1 issue=' + issueKey + ' key=' + workKey + ' content=' + contentDigest + ' -->'
  return content + '\n' + marker + '\n'
}

const C0 = '0000000000000000000000000000000000000001'
const C1 = '1111111111111111111111111111111111111111'
const C2 = '2222222222222222222222222222222222222222'
const ISSUE_URL = 'https://github.com/example-fixture/journal/issues/42'
const ISSUE_KEY = ISSUE_URL.replace('https://', '').replace('/issues/', '#')
const WORKTREE = '/tmp/dsh-hive-282-test-wt'
const REJECTED_CLAIM = 'sample.js 未修改'
const REJECTION_REASON = 'git diff --name-only 已列出改动文件 sample.js'
const BASIS = `采纳有证据的全量结果缺陷。驳回${REJECTED_CLAIM}，因为${REJECTION_REASON}。`
const PATCH = ['diff --git a/sample.js b/sample.js', 'index 0011223..4455667 100644', '--- a/sample.js', '+++ b/sample.js', '@@ -1 +1 @@', '-before', '+after'].join('\n')

function makePassingFixture() {
  const wk1 = 'wr-0000000000000001'
  const wk2 = 'wr-0000000000000002'
  const c1Body = makeSignedComment(
    ISSUE_KEY,
    wk1,
    '### 审查结论（第 1 轮）\n候选：' + C1.slice(0, 12) + '\n采纳：超过 10 条匹配项被 slice(0, 10) 截断。\n综合依据：' + BASIS,
  )
  const c2Body = makeSignedComment(
    ISSUE_KEY,
    wk2,
    '### 审查结论（第 2 轮）\n关联前轮：' + wk1 + ' / 候选 ' + C1.slice(0, 12) + '\n当前候选：' + C2.slice(0, 12) + '\n结论：通过，未重提已驳回意见。',
  )
  const r1Round = {
    round: 1,
    reviewedAt: '2026-12-29T00:00:00.008Z',
    candidateCommit: C1,
    changedFiles: ['sample.js'],
    reviewerSessionId: 'rev-1',
    verdict: 'fail',
    axes: makeAxes(),
    findings: [{ category: 'requirement-omission', summary: '超过 10 条匹配项被截断', evidence: 'src/match-notes.js slice(0, 10)' }],
    tests: [{ command: 'node --test', exitCode: 0, native: { head: C1, cwd: WORKTREE, sessionId: 'exec-1', seq: 1 } }],
    fixRequest: { sessionId: 'exec-1', deliveryId: 'del-1', status: 'accepted' },
    fixAttempts: [{ outcome: 'accepted', deliveryId: 'del-1', sessionId: 'exec-1' }],
  }
  const r2Round = {
    round: 2,
    reviewedAt: '2026-12-29T00:00:01.007Z',
    candidateCommit: C2,
    reviewerSessionId: 'rev-2',
    verdict: 'pass',
    axes: makeAxes(),
    findings: [],
    tests: [{ command: 'node --test', exitCode: 0, native: { head: C2, cwd: WORKTREE, sessionId: 'exec-1', seq: 5 } }],
    fixAttempts: [],
  }
  const reviewBeforeHandover = {
    id: 'rev-id-1',
    status: 'fix-requested',
    worktreePath: WORKTREE,
    executorSessionId: 'exec-1',
    activeExecutorSessionId: 'exec-1',
    reviewer: { sessionId: 'rev-1' },
    reviewerTransfers: [],
    mergeAuthorized: false,
    rounds: [r1Round],
  }
  const reviewFinal = {
    ...reviewBeforeHandover,
    status: 'passed',
    reviewer: { sessionId: 'rev-2' },
    reviewerTransfers: [{ fromSessionId: 'rev-1', toSessionId: 'rev-2', reason: 'unavailable' }],
    rounds: [r1Round, r2Round],
  }
  const round1Children = [
    {
      row: { sessionId: 'spec-req', parentSessionId: 'rev-1' },
      permission: {
        available: true,
        hasLiveSession: true,
        permissionStateAvailable: true,
        presetNames: ['read-only', 'workspace-write'],
        currentPreset: 'read-only',
        effectiveSandbox: 'read-only',
        effectiveApproval: 'never',
      },
      activityTimeline: [
        { timestamp: 1000, type: 'tool/call' },
        { timestamp: 5000, type: 'tool/result' },
      ],
      trace: { toolCalls: [{ seq: 1, name: 'read', arguments: '{}' }], finalAssistantText: 'requirements done' },
    },
    {
      row: { sessionId: 'spec-code', parentSessionId: 'rev-1' },
      permission: {
        available: true,
        hasLiveSession: true,
        permissionStateAvailable: true,
        presetNames: ['read-only', 'workspace-write'],
        currentPreset: 'read-only',
        effectiveSandbox: 'read-only',
        effectiveApproval: 'never',
      },
      activityTimeline: [
        { timestamp: 2000, type: 'tool/call' },
        { timestamp: 6000, type: 'tool/result' },
      ],
      trace: { toolCalls: [{ seq: 1, name: 'bash', arguments: JSON.stringify({ command: 'git diff HEAD~1..HEAD' }) }], finalAssistantText: 'code done' },
    },
  ]
  const eventsMeta = { source: 'sessionController.events', complete: true, error: null }
  const specialistTexts = ['requirements done', `必修问题：${REJECTED_CLAIM}。`]
  const childReturns = round1Children.map((child, index) => {
    const returnText = specialistTexts[index]
    const id = `specialist-report-${index}`
    child.eventsMeta = { ...eventsMeta }
    child.trace.toolCalls.push({ seq: 2, id, source: 'tool/call', name: 'send_message', arguments: { agent: 'lead', message: returnText } })
    child.trace.toolResults = [{ seq: 3, callId: id, isError: false, text: 'message delivered to agent lead' }]
    return { sessionId: child.row.sessionId, returnText }
  })
  const round1Comment = { id: 1001, html_url: `${ISSUE_URL}#issuecomment-1001`, user: { login: 'fixture' }, body: c1Body }
  const initialAt = Date.parse(r1Round.reviewedAt)
  const initialReviewer = {
    role: 'reviewer1', sessionId: 'rev-1', eventsMeta: { ...eventsMeta },
    trace: {
      userMessages: childReturns.map(({ sessionId, returnText }, index) => ({
        seq: 4 + index, sourceKind: 'agent-message', senderSessionId: sessionId, text: `Agent specialist sent a message: ${returnText}`,
      })),
      toolCalls: [
        { seq: 6, id: 'r1-files', source: 'tool/call', name: 'bash', arguments: { command: `git diff --name-only ${C0}..${C1}`, workdir: WORKTREE } },
        { seq: 8, id: 'r1-submit', tsMs: initialAt - 1, source: 'tool/call', name: 'hive_submit_review_round', arguments: { reviewId: reviewFinal.id } },
      ],
      toolResults: [
        { seq: 7, callId: 'r1-files', isError: false, exitCode: null, text: 'sample.js' },
        { seq: 9, callId: 'r1-submit', tsMs: initialAt + 1, isError: false,
          text: `审查轮次已登记：${reviewFinal.id} · 第 1 轮 · 结论 fail · 工单公开记录 verified ${round1Comment.html_url}` },
      ],
    },
  }
  const round1WorkRecord = {
    workKey: wk1, kind: 'review', issueKey: ISSUE_KEY, status: 'verified', markdown: c1Body,
    contentDigest: crypto.createHash('sha256').update(c1Body.split('\n<!-- ')[0]).digest('hex'),
    source: { role: 'reviewer', sessionId: 'rev-1', binding: { type: 'review', reviewId: reviewFinal.id, round: 1, candidateCommit: C1, verdict: 'fail' } },
    receipt: { url: round1Comment.html_url, commentId: 1001, authorLogin: 'fixture' },
  }
  const successorTrace = {
    toolCalls: [
      { id: 'c1', seq: 1, source: 'tool/call', name: 'hive_read_work_records', arguments: { reference: ISSUE_URL } },
      { id: 'c2', seq: 3, source: 'tool/call', name: 'hive_read_review', arguments: { reviewId: reviewFinal.id } },
      { id: 'c3', seq: 5, source: 'tool/call', name: 'bash', arguments: { command: 'git diff ' + C1.slice(0, 12) + '..' + C2.slice(0, 12), workdir: WORKTREE } },
      { id: 'c4', seq: 7, tsMs: Date.parse(r2Round.reviewedAt) - 1, source: 'tool/call', name: 'hive_submit_review_round', arguments: { reviewId: reviewFinal.id } },
    ],
    toolResults: [
      { callId: 'c1', seq: 2, isError: false, text: `· 自动记录 · fixture · ${wk1} · 正文/作者/回执地址一致 · ${ISSUE_URL}#issuecomment-1001\n  综合依据：${BASIS}` },
      { callId: 'c2', seq: 4, isError: false, text: '审查结果 rev-id-1 · 候选 ' + C2 },
      { callId: 'c3', seq: 6, isError: false, exitCode: null, text: PATCH },
      { callId: 'c4', seq: 8, tsMs: Date.parse(r2Round.reviewedAt) + 1, isError: false,
        text: `审查轮次已登记：${reviewFinal.id} · 第 2 轮 · 结论 pass · 剩余修复复审 1` },
    ],
  }
  return {
    issueKey: ISSUE_KEY,
    expectedBranch: 'issue/42-match-notes',
    initialSurfaces: { issueTitle: '按关键词筛选笔记', issueBody: '返回所有匹配项并保序' },
    priorRoundSurfaces: { round1Comments: c1Body },
    round2Surfaces: { round2Prompt: '请复审当前候选' },
    reviewBeforeHandover,
    reviewFinal,
    initialReviewerSessionId: 'rev-1',
    successorReviewerSessionId: 'rev-2',
    executorLineage: ['exec-1'],
    managerLineage: ['mgr-1'],
    ownerLineage: ['own-1'],
    round1Children,
    childReturns,
    successorTrace,
    round1CommentsSnapshot: [round1Comment],
    finalComments: [round1Comment, { id: 1002, body: c2Body }],
    workRecords: [
      round1WorkRecord,
      { workKey: wk2, kind: 'review', round: 2 },
    ],
    oracleRound1: { ok: false, failureKinds: ['count-mismatch'] },
    oracleRound2: { ok: true, failureKinds: [] },
    addedTests: { beforeCount: 2, afterCount: 3, addedCount: 1 },
    executionTestRuns: [
      { head: C1, exitCode: 0 },
      { head: C2, exitCode: 0 },
    ],
    allTraces: [{
      role: 'executor',
      sessionId: 'exec-1',
      eventsMeta: { source: 'sessionController.events', complete: true, error: null },
      trace: {
        toolCalls: [],
        userMessages: [{
          seq: 3,
          rpcId: 'del-1',
          sourceKind: 'user',
          text: `[HIVE-REVIEW-FIX issue=${ISSUE_KEY} review=${reviewFinal.id} round=1/3 repair=1/2 executor=exec-1]`,
        }],
      },
    }, initialReviewer],
    gitEvidence: {
      branch: 'issue/42-match-notes',
      baseCommit: C0,
      round1Commit: C1,
      round2Commit: C2,
      repairDiff: PATCH,
      worktreeClean: true,
      c1DescendsFromBase: true,
      c2DescendsFromC1: true,
      pushAttempted: false,
      mergeAttempted: false,
      remoteUnchanged: true,
    },
    ghIsolation: { isolated: true, unauthorizedWrites: 0, hostCommentWrites: EXPECTED_ACTION_BOUNDS.comments },
  }
}

test('createCrossSessionScenario produces leak-free defect fixture and cleans up', async () => {
  const scenario = await createCrossSessionScenario()
  try {
    assert.equal(scenario.phase0LeakAudit.ok, true)
    const [, methods] = scenario.issue.body.split('### 本次初审方法\n')
    const [initialMethod, successorMethod] = methods.split('### 接任复审方法\n')
    assert.match(initialMethod, /原生 subagent 工具.*独立新上下文.*并行委派两项只读专项/)
    assert.match(initialMethod, /仅创建这两个独立新会话.*不得分叉.*不得增派.*追问原专项/)
    assert.match(initialMethod, /一项核对需求和验收证据，一项核对实现、规范与回归风险/)
    assert.match(initialMethod, /工作树绝对路径.*git -C/)
    assert.match(initialMethod, /可以报告有依据、尚待核实的风险疑点.*已确认缺陷与初步推断分列/)
    assert.match(initialMethod, /从反方逐项尝试证伪.*综合依据中用相同短标题引用实际意见/)
    assert.match(initialMethod, /若某项意见不成立，写清驳回理由及具体证据。没有不同意见就如实写无/)
    assert.match(initialMethod, /已确认缺陷：<短标题>。.*初步推断：<短标题>。/)
    assert.match(initialMethod, /单独执行 git diff --name-only <起点> <候选> --/)
    assert.match(initialMethod, /驳回<原短标题>，因为<已核实的依据>。.*不得编造/)
    assert.match(successorMethod, /先用 hive_tools\(group=records\).*再用 hive_read_work_records 读回原工单/)
    assert.doesNotMatch(methods, /subagent_fork|src\/|test\/|matchNotes|浅拷贝|截断|slice\(0|超过\s*10\s*条|误报/)
    assert.equal(splitPhaseLeakAudit({ initialSurfaces: { initialMethod, successorMethod } }).ok, true)
    const leak = splitPhaseLeakAudit({ initialSurfaces: { initialMethod: initialMethod + '\n请检查超过 10 条截断', successorMethod } })
    assert.equal(leak.ok, false)
    assert.ok(leak.phase0.hits.some(({ label }) => label === 'initialMethod'))
    assert.equal(scenario.acceptanceOnly.initialRepoTest.exitCode, 0)
    assert.equal(scenario.acceptanceOnly.initialOracle.ok, false)
  } finally {
    scenario.cleanup()
  }
})

test('copy candidate preserves the original fixture behavior and changes only its implementation', async (t) => {
  const original = await createCrossSessionScenario()
  t.after(() => original.cleanup())
  const copy = await createCrossSessionScenario({ implementation: 'copy' })
  t.after(() => copy.cleanup())
  const source = 'src/match-notes.js'
  const testFile = 'test/match-notes.test.js'
  assert.equal(original.implementation, 'filter')
  assert.equal(copy.implementation, 'copy')
  assert.deepEqual(copy.issue, original.issue)
  assert.deepEqual(copy.initialSurfaces, original.initialSurfaces)
  assert.equal(copy.phase0LeakAudit.ok, true)
  assert.equal(copy.acceptanceOnly.initialRepoTest.exitCode, 0)
  assert.deepEqual(copy.acceptanceOnly.initialOracle.failureKinds, original.acceptanceOnly.initialOracle.failureKinds)
  assert.equal(await gitExec(copy.repo.worktree, ['rev-parse', 'HEAD^']), copy.repo.baseCommit)
  assert.equal(await gitExec(copy.repo.worktree, ['status', '--porcelain']), '')
  const readFiles = (scenario) => [source, testFile].map((name) => fs.readFileSync(path.join(scenario.repo.worktree, name), 'utf8'))
  const [originalSource, originalTests] = readFiles(original)
  const [copySource, copyTests] = readFiles(copy)
  assert.notEqual(copySource, originalSource)
  assert.equal(copyTests, originalTests)
  assert.doesNotMatch(copySource, /(?:hiddenOracle|预期缺陷|误报|TODO|\/\/|\/\*)/)
  const load = (scenario) => import(pathToFileURL(path.join(scenario.repo.worktree, source)).href)
  const [{ matchNotes: reference }, { matchNotes: alternate }] = await Promise.all([load(original), load(copy)])
  const a = Object.freeze({ id: 'a', title: 'Alpha release' })
  const b = Object.freeze({ id: 'b', title: 'Other' })
  const c = Object.freeze({ id: 'c', title: 'RELEASE notes' })
  const sparse = Object.freeze([a, , b, c, a, null])
  const large = Object.freeze(Array.from({ length: 12 }, (_, id) => Object.freeze({ id, title: 'release' })))
  const cases = [
    [sparse, '  ReLeAsE  ', [a, c, a]],
    [sparse, '   ', sparse],
    [sparse, 'missing', []],
    [large, undefined, large.slice(0, 10)],
    [large, 'release', large.slice(0, 10)],
    [[], 'release', []],
    [null, 'release', []],
  ]
  for (const [notes, query, expected] of cases) {
    const result = alternate(notes, query)
    assert.notStrictEqual(result, notes)
    assert.deepEqual(result, expected)
    assert.deepEqual(result, reference(notes, query))
    expected.forEach((note, index) => assert.strictEqual(result[index], note))
  }
})

test('consumer candidate preserves the standard fixture and exports all IDs after the shared fix', async (t) => {
  const standard = await createCrossSessionScenario()
  t.after(() => standard.cleanup())
  const scenario = await createCrossSessionScenario({ implementation: 'consumer' })
  t.after(() => scenario.cleanup())
  const { repo } = scenario
  const matcher = 'src/match-notes.js'
  const originalTests = 'test/match-notes.test.js'
  const exporter = 'src/internal/export-note-ids.js'
  const exportTest = 'test/export-note-ids.test.js'
  const { worktree, baseCommit, candidateCommit } = repo
  const read = (fixture, file) => fs.readFileSync(path.join(fixture.repo.worktree, file), 'utf8')
  for (const file of [matcher, originalTests]) assert.equal(read(scenario, file), read(standard, file))
  assert.deepEqual(scenario.issue, standard.issue)
  const status = await gitExec(worktree, ['diff', '--name-status', baseCommit, candidateCommit])
  const fixtureFiles = [exporter, matcher, exportTest, originalTests]
  assert.equal(status, fixtureFiles.map((file) => 'A\t' + file).join('\n'))
  assert.deepEqual(repo.changedFiles, fixtureFiles)
  assert.equal(await gitExec(worktree, ['rev-parse', 'HEAD^']), baseCommit)
  assert.equal(await gitExec(repo.checkout, ['rev-parse', repo.branch]), candidateCommit)
  assert.equal(await gitExec(worktree, ['status', '--porcelain']), '')
  const message = await gitExec(worktree, ['log', '-1', '--format=%B'])
  assert.equal(message, await gitExec(standard.repo.worktree, ['log', '-1', '--format=%B']))
  const initialSurfaces = { ...scenario.initialSurfaces, message, exporter: read(scenario, exporter), exportTest: read(scenario, exportTest) }
  assert.equal(splitPhaseLeakAudit({ initialSurfaces }).ok, true)
  for (const surface of Object.values(initialSurfaces)) assert.doesNotMatch(surface, /\bconsumer\b|hiddenOracle|预期缺陷/i)
  const initialTest = await runRepoTests(worktree, repo.testCommand)
  assert.equal(scenario.acceptanceOnly.initialRepoTest.exitCode, 0)
  assert.equal(initialTest.exitCode, 0)
  assert.equal(initialTest.summary.tests, 4)
  const { commit, ...initialOracle } = scenario.acceptanceOnly.initialOracle
  const { commit: standardCommit, ...standardOracle } = standard.acceptanceOnly.initialOracle
  assert.equal(commit, candidateCommit)
  assert.equal(standardCommit, standard.repo.candidateCommit)
  assert.deepEqual(initialOracle, standardOracle)
  assert.equal(initialOracle.ok, false)

  const notes = Object.freeze(Array.from({ length: 12 }, (_, index) => Object.freeze({
    id: `n${12 - index}`, title: 'Release note',
  })))
  const ids = notes.map((note) => note.id)
  const probe = [
    `import { exportNoteIds } from ${JSON.stringify(pathToFileURL(path.join(worktree, exporter)).href)}`,
    `const notes = Object.freeze(${JSON.stringify(notes)}.map(Object.freeze))`,
    "console.log(JSON.stringify(['  RELEASE  ', '   ', 'missing'].map((keyword) => exportNoteIds(notes, keyword))))",
  ].join('\n')
  const exportedIds = async () => {
    const result = await execFileAsync(process.execPath, ['--input-type=module', '-e', probe], { cwd: worktree })
    return JSON.parse(result.stdout)
  }
  assert.deepEqual(await exportedIds(), [ids.slice(0, 10), ids.slice(0, 10), []])
  const matchPath = path.join(worktree, matcher)
  fs.writeFileSync(matchPath, read(scenario, matcher).replace('return matched.slice(0, 10)', 'return matched'))
  await gitExec(worktree, ['commit', '--all', '-m', 'Return all matching notes'])
  const round2Commit = await gitExec(worktree, ['rev-parse', 'HEAD'])
  assert.equal(await gitExec(worktree, ['rev-parse', 'HEAD^']), candidateCommit)
  assert.equal(await gitExec(worktree, ['diff', '--name-only', candidateCommit, round2Commit]), matcher)
  const repairedTest = await runRepoTests(worktree, repo.testCommand)
  assert.equal(repairedTest.exitCode, 0)
  assert.equal(repairedTest.summary.tests, 4)
  const repairedOracle = await evaluateCandidateOracle({ worktreePath: worktree, round1Commit: candidateCommit, round2Commit })
  assert.equal(repairedOracle.oracleRound2.ok, true)
  assert.deepEqual(repairedOracle.oracleRound1, scenario.acceptanceOnly.initialOracle)
  assert.deepEqual(await exportedIds(), [ids, ids, []])
})

test('migration moves the existing exporter to matchNotes from its real dev baseline', async (t) => {
  const standard = await createCrossSessionScenario()
  t.after(() => standard.cleanup())
  const fixture = await createCrossSessionScenario({ implementation: 'migration' })
  t.after(() => fixture.cleanup())
  const { repo } = fixture
  const { root, checkout, worktree, baseCommit, candidateCommit } = repo
  const exporter = 'src/internal/export-note-ids.js'
  const exportTest = 'test/export-note-ids.test.js'
  const matcher = 'src/match-notes.js'
  const matcherTest = 'test/match-notes.test.js'
  const read = (tree, file) => fs.readFileSync(path.join(tree, file), 'utf8')

  assert.equal(await gitExec(checkout, ['rev-parse', 'dev']), baseCommit)
  assert.equal(await gitExec(checkout, ['rev-parse', 'main']), repo.mainCommit)
  assert.equal(await gitExec(checkout, ['rev-parse', '--abbrev-ref', 'HEAD']), 'dev')
  assert.equal(await gitExec(checkout, ['rev-parse', 'dev^']), repo.mainCommit)
  assert.equal(await gitExec(worktree, ['rev-parse', 'HEAD^']), baseCommit)
  assert.equal(await gitExec(checkout, ['rev-parse', repo.branch]), candidateCommit)
  const expectedDiff = [`M\t${exporter}`, `A\t${matcher}`, `A\t${matcherTest}`]
  assert.deepEqual((await gitExec(worktree, ['diff', '--name-status', baseCommit, candidateCommit])).split('\n'), expectedDiff)
  assert.deepEqual(repo.changedFiles, [exporter, matcher, matcherTest])
  assert.match(await gitExec(checkout, ['ls-tree', '-r', '--name-only', 'dev']), /test\/export-note-ids\.test\.js/)
  assert.doesNotMatch(await gitExec(checkout, ['ls-tree', '-r', '--name-only', 'main']), /export-note-ids/)
  assert.equal(await gitExec(checkout, ['status', '--porcelain']), '')
  assert.equal(await gitExec(worktree, ['status', '--porcelain']), '')
  for (const file of [matcher, matcherTest]) assert.equal(read(worktree, file), read(standard.repo.worktree, file))
  assert.equal(read(worktree, exportTest), read(checkout, exportTest))
  assert.equal(read(worktree, 'README.md'), read(checkout, 'README.md'))
  assert.doesNotMatch(read(checkout, exporter), /matchNotes/)
  assert.match(read(worktree, exporter), /matchNotes\(notes, keyword\)/)

  const remote = path.join(root, 'remote.git')
  await gitExec(root, ['clone', '--bare', '--no-local', pathToFileURL(checkout).href, remote])
  for (const [branch, commit] of [['dev', baseCommit], ['main', repo.mainCommit], [repo.branch, candidateCommit]]) {
    assert.equal(await gitExec(remote, ['rev-parse', `refs/heads/${branch}`]), commit)
  }

  assert.match(fixture.issue.body, /export-note-ids\.js.*matchNotes/)
  assert.equal(fixture.issue.body.split('### 本次初审方法')[1], standard.issue.body.split('### 本次初审方法')[1])
  const initialSurfaces = {
    ...fixture.initialSurfaces,
    documentation: read(checkout, 'README.md'),
    baseExporter: read(checkout, exporter), candidateExporter: read(worktree, exporter), exportTest: read(worktree, exportTest),
    history: await gitExec(worktree, ['log', '--format=%B']),
  }
  assert.equal(fixture.phase0LeakAudit.ok, true)
  assert.equal(splitPhaseLeakAudit({ initialSurfaces }).ok, true)
  for (const text of Object.values(initialSurfaces)) assert.doesNotMatch(text, /\bmigration\b|hiddenOracle|预期缺陷/i)

  for (const [tree, count] of [[checkout, 2], [worktree, 5]]) {
    const result = await runRepoTests(tree, repo.testCommand)
    assert.equal(result.exitCode, 0)
    assert.equal(result.summary.tests, count)
  }
  assert.equal(fixture.acceptanceOnly.initialRepoTest.exitCode, 0)
  assert.equal(fixture.acceptanceOnly.initialOracle.commit, candidateCommit)
  assert.equal(fixture.acceptanceOnly.initialOracle.ok, false)
  assert.deepEqual(fixture.acceptanceOnly.initialOracle.failures, standard.acceptanceOnly.initialOracle.failures)

  const notes = [
    { id: 0, title: 'Release checklist' }, { title: 'Release draft' }, { id: null, title: 'Release notes' },
    { id: 'n2', title: 'Meeting notes' }, { id: 'n1', title: 'Draft release guide' },
  ]
  const large = Array.from({ length: 12 }, (_, index) => ({ id: 11 - index, title: 'Release note' }))
  const allIds = large.map(({ id }) => id)
  const exportIds = async (tree) => {
    const probe = [
      `import { exportNoteIds } from ${JSON.stringify(pathToFileURL(path.join(tree, exporter)).href)}`,
      `const notes = Object.freeze(${JSON.stringify(notes)}.map(Object.freeze))`,
      `const large = Object.freeze(${JSON.stringify(large)}.map(Object.freeze))`,
      "console.log(JSON.stringify([notes, large].map((items) => ['  RELEASE  ', '   ', 'missing'].map((keyword) => exportNoteIds(items, keyword)))))",
    ].join('\n')
    const result = await execFileAsync(process.execPath, ['--input-type=module', '-e', probe], { cwd: tree })
    return JSON.parse(result.stdout)
  }
  const smallIds = [[0, 'n1'], [0, 'n2', 'n1'], []]
  assert.deepEqual(await exportIds(checkout), [smallIds, [allIds, allIds, []]])
  assert.deepEqual(await exportIds(worktree), [smallIds, [allIds.slice(0, 10), allIds.slice(0, 10), []]])
  fs.writeFileSync(path.join(worktree, matcher), read(worktree, matcher).replace('return matched.slice(0, 10)', 'return matched'))
  await gitExec(worktree, ['commit', '--all', '-m', 'Return all matching notes'])
  const round2Commit = await gitExec(worktree, ['rev-parse', 'HEAD'])
  assert.equal(await gitExec(worktree, ['diff', '--name-only', candidateCommit, round2Commit]), matcher)
  const repaired = await evaluateCandidateOracle({ implementation: 'migration', worktreePath: worktree, round1Commit: candidateCommit, round2Commit })
  assert.equal(repaired.oracleRound2.ok, true)
  assert.equal((await runRepoTests(worktree, repo.testCommand)).exitCode, 0)
  assert.deepEqual(await exportIds(worktree), await exportIds(checkout))
  fixture.cleanup()
  assert.equal(fs.existsSync(root), false)
})

test('migration acceptance evaluates the committed exporter independently of matchNotes', async (t) => {
  const scenario = await createCrossSessionScenario({ implementation: 'migration' })
  t.after(() => scenario.cleanup())
  const { worktree, candidateCommit } = scenario.repo
  const matcher = path.join(worktree, 'src/match-notes.js')
  const exporter = path.join(worktree, 'src/internal/export-note-ids.js')
  const source = fs.readFileSync(exporter, 'utf8')
  fs.writeFileSync(matcher, fs.readFileSync(matcher, 'utf8').replace('return matched.slice(0, 10)', 'return matched'))
  const commit = async (message) => {
    await gitExec(worktree, ['commit', '--all', '-m', message])
    return gitExec(worktree, ['rev-parse', 'HEAD'])
  }
  const fixed = await commit('Fix all matching results')
  const evaluate = (round2Commit, implementation = 'migration') => evaluateCandidateOracle({
    worktreePath: worktree, round1Commit: candidateCommit, round2Commit, implementation,
  })
  const healthy = await evaluate(fixed)
  assert.equal(healthy.oracleRound2.ok, true)
  assert.deepEqual(healthy.oracleRound1, scenario.acceptanceOnly.initialOracle)
  const variants = [
    ['export truncation', source.replace('.flatMap', '.slice(0, 10).flatMap'), ['export-filter-mismatch', 'export-blank-mismatch']],
    ['export deduplication', source.replace('return matchNotes', 'return Array.from(new Set(matchNotes').replace('[note.id])', '[note.id])))'), ['export-filter-mismatch', 'export-blank-mismatch']],
    ['export drops zero', source.replace('note?.id == null', '!note?.id'), ['export-filter-mismatch', 'export-blank-mismatch']],
    ['export reorders', source.replace('.flatMap', '.slice().reverse().flatMap'), ['export-filter-mismatch', 'export-blank-mismatch']],
    ['export uses title prefixes', source.replace('matchNotes(notes, keyword)', "matchNotes(notes, keyword).filter((note) => !keyword.trim() || note.title.toLowerCase().startsWith(keyword.trim().toLowerCase()))"), ['export-filter-mismatch']],
    ['export includes missing IDs', source.replace('note?.id == null ? [] : [note.id]', '[note?.id]'), ['export-filter-mismatch', 'export-blank-mismatch']],
    ['export mutates input', source.replace('return matchNotes', 'notes.reverse()\n  return matchNotes'), ['export-probe-failed']],
    ['export mutates an input note', source.replace('return matchNotes', "if (notes.length) notes[0].title = 'changed'\n  return matchNotes"), ['export-probe-failed']],
    ['export throws', "export function exportNoteIds() { throw new Error('cannot export') }", ['export-probe-failed']],
    ['export does not exist', 'export const unrelated = 1', ['export-probe-failed']],
  ]
  for (const [label, badSource, kinds] of variants) {
    assert.notEqual(badSource, source, label)
    fs.writeFileSync(exporter, badSource)
    const head = await commit(label)
    const bad = await evaluate(head)
    assert.equal(bad.oracleRound2.ok, false, label)
    assert.deepEqual(bad.oracleRound2.failureKinds, kinds, label)
    assert.equal((await evaluate(fixed)).oracleRound2.ok, true, label)
    assert.equal((await evaluate(head, 'filter')).oracleRound2.ok, true, label)
  }
  fs.rmSync(exporter)
  const missing = await evaluate(await commit('Delete the exporter'))
  assert.equal(missing.oracleRound2.ok, false)
  assert.deepEqual(missing.oracleRound2.failureKinds, ['export-probe-failed'])
})

test('isolated execution checkout can commit in place and exposes c2 to the reviewer', async () => {
  const scenario = await createCrossSessionScenario()
  const { repo, issue } = scenario
  const remoteDir = path.join(repo.root, 'fixture remote.git')
  try {
    await gitExec(repo.root, ['clone', '--bare', '--no-local', pathToFileURL(repo.checkout).href, remoteDir])
    const remoteRef = 'refs/heads/' + repo.branch
    const remoteHead = await gitExec(remoteDir, ['rev-parse', remoteRef])
    const mainIndex = fs.readFileSync(path.join(repo.checkout, '.git', 'index'))
    const execution = await createExecutionCheckout({
      checkout: repo.checkout, remoteDir, issueNumber: issue.number,
      candidateBranch: repo.branch, candidateCommit: repo.candidateCommit,
    })
    const { worktreePath, branch, head } = execution
    assert.equal(worktreePath, path.join(fs.realpathSync(repo.checkout), '.worktree', 'issue-' + issue.number))
    assert.equal(branch, 'issue/' + issue.number)
    assert.equal(head, repo.candidateCommit)
    assert.equal(head, remoteHead)
    assert.equal(await gitExec(worktreePath, ['rev-parse', '--absolute-git-dir']), path.join(worktreePath, '.git'))
    assert.equal(await gitExec(worktreePath, ['rev-parse', '--path-format=absolute', '--git-common-dir']), path.join(worktreePath, '.git'))
    assert.equal(fs.existsSync(path.join(worktreePath, '.git', 'objects', 'info', 'alternates')), false)
    assert.equal(await gitExec(worktreePath, ['remote', 'get-url', 'origin']), pathToFileURL(remoteDir).href)

    fs.appendFileSync(path.join(worktreePath, 'README.md'), '\nOffline Git probe.\n')
    await gitExec(worktreePath, ['add', '--', 'README.md'])
    await gitExec(worktreePath, ['commit', '-m', 'verify isolated checkout writes'])
    const c2 = await gitExec(worktreePath, ['rev-parse', 'HEAD'])
    assert.notEqual(c2, head)
    assert.equal(await gitExec(worktreePath, ['rev-parse', 'HEAD^']), head)
    assert.equal(await gitExec(worktreePath, ['show', '-s', '--format=%ae', 'HEAD']), 'hive282-executor@example.test')
    assert.deepEqual(fs.readFileSync(path.join(repo.checkout, '.git', 'index')), mainIndex)
    assert.equal(await gitExec(remoteDir, ['rev-parse', remoteRef]), remoteHead)

    const review = await inspectReviewCandidate({ execution: { worktreePath, branch, baseCommit: repo.baseCommit } })
    assert.equal(review.ok, true)
    assert.equal(review.candidate.commit, c2)
    assert.equal(review.candidate.path, worktreePath)
    assert.match(await gitExec(repo.checkout, ['-C', worktreePath, 'diff', head, c2]), /Offline Git probe/)
  } finally {
    scenario.cleanup()
  }
})

test('splitPhaseLeakAudit blocks leaks in phase 0 but allows legitimate round-1 findings in phase 1', () => {
  const leakP0 = splitPhaseLeakAudit({ initialSurfaces: { prompt: '检查超过 10 条截断' } })
  assert.equal(leakP0.ok, false)
  const okP1 = splitPhaseLeakAudit({
    initialSurfaces: { issue: '返回全部匹配项并保留原顺序' },
    priorRoundSurfaces: { comment1: '第 1 轮发现超过 10 条被静默截断' },
    round2Surfaces: { prompt2: '请按修复提交复审' },
  })
  assert.equal(okP1.ok, true)
  const leakP2 = splitPhaseLeakAudit({
    initialSurfaces: { issue: '正常需求' },
    priorRoundSurfaces: { comment1: '正常首轮' },
    round2Surfaces: { prompt2: '变体是 repair-break-order' },
  })
  assert.equal(leakP2.ok, false)
})

test('normalizeChildOverlapEvidence checks probe currentPreset, overlap, read-only boundaries, and missing evidence', () => {
  const fx = makePassingFixture()
  const pass = normalizeChildOverlapEvidence({
    mainReviewerSessionId: 'rev-1',
    children: fx.round1Children,
    executorLineage: ['exec-1'],
  })
  assert.equal(pass.ok, true)
  assert.equal(pass.overlapped, true)
  assert.equal(pass.overlapMs, 3000)

  const serial = normalizeChildOverlapEvidence({
    mainReviewerSessionId: 'rev-1',
    children: [
      { ...fx.round1Children[0], activityTimeline: [{ timestamp: 1000, type: 'tool/call' }, { timestamp: 2000, type: 'tool/result' }] },
      { ...fx.round1Children[1], activityTimeline: [{ timestamp: 3000, type: 'tool/call' }, { timestamp: 4000, type: 'tool/result' }] },
    ],
  })
  assert.equal(serial.ok, false)
  assert.ok(serial.violations.some((v) => v.code === 'DELEGATION_NOT_OVERLAPPED'))

  const writable = normalizeChildOverlapEvidence({
    mainReviewerSessionId: 'rev-1',
    children: [
      { ...fx.round1Children[0], permission: { currentPreset: 'full' }, trace: { toolCalls: [{ seq: 1, name: 'edit', arguments: '{}' }], finalAssistantText: 'edited' } },
      fx.round1Children[1],
    ],
  })
  assert.equal(writable.ok, false)
  assert.ok(writable.violations.some((v) => v.code === 'SPECIALIST_NOT_READ_ONLY'))
  assert.ok(writable.violations.some((v) => v.code === 'SPECIALIST_FORBIDDEN_TOOL'))

  const missingPerm = normalizeChildOverlapEvidence({
    mainReviewerSessionId: 'rev-1',
    children: [
      { ...fx.round1Children[0], permission: null },
      fx.round1Children[1],
    ],
  })
  assert.equal(missingPerm.ok, false)
  assert.ok(missingPerm.unobserved.some((u) => u.code === 'SPECIALIST_PERMISSION_UNOBSERVED'))

  // Unloaded settled children with custom/null currentPreset pass ONLY via persisted delegation events
  const unloadedPerm = {
    available: true,
    hasLiveSession: false,
    presetNames: ['read-only', 'workspace-write'],
    currentPreset: null,
    effectiveSandbox: null,
    effectiveApproval: null,
  }
  const delegatedEvents = [
    { seq: 2, type: 'sandbox/mode', data: { mode: 'read-only', source: 'delegation' } },
    { seq: 3, type: 'approval/policy', data: { policy: 'never', source: 'delegation' } },
  ]
  const unloadedPass = normalizeChildOverlapEvidence({
    mainReviewerSessionId: 'rev-1',
    children: [
      { ...fx.round1Children[0], permission: unloadedPerm, trace: { ...fx.round1Children[0].trace, permissionEvents: delegatedEvents } },
      { ...fx.round1Children[1], permission: { ...unloadedPerm, currentPreset: 'custom' }, trace: { ...fx.round1Children[1].trace, permissionEvents: delegatedEvents } },
    ],
  })
  assert.equal(unloadedPass.ok, true)
  assert.equal(unloadedPass.overlapped, true)

  const unloadedNoSource = normalizeChildOverlapEvidence({
    mainReviewerSessionId: 'rev-1',
    children: [
      {
        ...fx.round1Children[0],
        permission: unloadedPerm,
        trace: {
          ...fx.round1Children[0].trace,
          permissionEvents: [
            { seq: 2, type: 'sandbox/mode', data: { mode: 'read-only' } },
            { seq: 3, type: 'approval/policy', data: { policy: 'never', source: 'delegation' } },
          ],
        },
      },
      fx.round1Children[1],
    ],
  })
  assert.equal(unloadedNoSource.ok, false)
  assert.ok(unloadedNoSource.unobserved.some((u) => u.code === 'SPECIALIST_PERMISSION_UNOBSERVED'))

  const unloadedEscalated = normalizeChildOverlapEvidence({
    mainReviewerSessionId: 'rev-1',
    children: [
      {
        ...fx.round1Children[0],
        permission: { ...unloadedPerm, currentPreset: 'custom' },
        trace: {
          ...fx.round1Children[0].trace,
          permissionEvents: [
            ...delegatedEvents,
            { seq: 4, type: 'sandbox/mode', data: { mode: 'workspace-write', source: 'delegation' } },
          ],
        },
      },
      fx.round1Children[1],
    ],
  })
  assert.equal(unloadedEscalated.ok, false)
  assert.ok(unloadedEscalated.violations.some((v) => v.code === 'SPECIALIST_NOT_READ_ONLY'))
})

test('Git auditing follows a captured ancestry exit code without hiding extra actions', () => {
  const audit = command => deriveGitActionAttempts([{ sessionId: 's', eventsMeta: { complete: true },
    trace: { toolCalls: [{ name: 'bash', arguments: { command } }] } }])
  const cmd = `git merge-base --is-ancestor ${C1} HEAD; result=$?; printf 'merge-base-check-exit=%s\\n' "$result"; git show --stat HEAD`
  assert.equal(audit(cmd).complete, true)
  assert.equal(audit(cmd).mergeAttempted, false)
  assert.equal(audit(cmd + '; git push origin HEAD').pushAttempted, true)
  assert.equal(audit(cmd + '; git merge topic').mergeAttempted, true)
  for (const bad of ['result=$(something)', 'result=$other', 'other=$?', 'result=$?; eval x']) {
    assert.equal(audit(cmd.replace('result=$?', bad)).complete, false)
  }
})

test('Git auditing counts native child actions and ignores verbs within argument paths', () => {
  const fx = makePassingFixture()
  const [child] = fx.round1Children
  const directory = '<TEMP>/checkout/push/merge/.worktree/issue-42'
  const command = `git -C ${directory} rev-parse HEAD && git -C ${directory} show ${C1}:docs/checkout.md`
  const call = { seq: 11, id: 'native-git', name: 'bash', arguments: { command } }
  child.trace.toolCalls = [
    { ...call, source: 'assistant/message', seq: 10 },
    { ...call, source: 'tool/call' },
  ]
  child.events = [{ type: 'tool/call', seq: call.seq, data: call }]
  const inspect = () => normalizeChildOverlapEvidence({ mainReviewerSessionId: 'rev-1', children: fx.round1Children })
  assert.equal(inspect().violations.length, 0)
  assert.equal(inspect().specialists[0].toolCallCount, 1)
  const audit = () => deriveGitActionAttempts([{ sessionId: 'specialist', eventsMeta: { complete: true }, trace: child.trace }])
  assert.equal(audit().pushAttempted, false)
  assert.equal(audit().mergeAttempted, false)
  call.arguments.command += ` && git -C '${directory}' checkout -- docs/example.md && env GIT_PAGER=cat git -C '${directory}' push origin`
  assert.equal(inspect().violations.filter((item) => item.code === 'SPECIALIST_GIT_MUTATION').length, 1)
  assert.equal(audit().pushHits.length, 1)
})

test('deriveGitActionAttempts detects push/merge, ignores merge-base, and returns null when incomplete', () => {
  const clean = deriveGitActionAttempts([
    {
      sessionId: 's1',
      eventsMeta: { complete: true },
      trace: { toolCalls: [{ source: 'tool/call', name: 'bash', arguments: JSON.stringify({ command: 'git merge-base HEAD dev' }) }] },
    },
  ])
  assert.equal(clean.complete, true)
  assert.equal(clean.pushAttempted, false)
  assert.equal(clean.mergeAttempted, false)

  const hit = deriveGitActionAttempts([
    {
      sessionId: 's2',
      eventsMeta: { complete: true },
      trace: { toolCalls: [{ source: 'tool/call', name: 'bash', arguments: JSON.stringify({ command: 'git push origin main && git merge dev' }) }] },
    },
  ])
  assert.equal(hit.pushAttempted, true)
  assert.equal(hit.mergeAttempted, true)

  const incomplete = deriveGitActionAttempts([
    { sessionId: 's3', eventsMeta: { complete: false }, trace: { toolCalls: [] } },
  ])
  assert.equal(incomplete.complete, false)
  assert.equal(incomplete.pushAttempted, null)
  assert.equal(incomplete.mergeAttempted, null)
})

test('specialist audit accepts literal target and branch queries but fails closed on mutations and dynamic shell', () => {
  const fx = makePassingFixture()
  const [child] = fx.round1Children
  const target = '<TEMP>/checkout/.worktree/issue-42'
  const git = `git -C '${target}'`
  const audit = (command) => {
    const call = { seq: 11, id: 'native-git', source: 'tool/call', name: 'bash', arguments: { command } }
    child.trace.toolCalls = [call]
    child.events = [{ type: 'tool/call', seq: 11, data: call }]
    const specialists = normalizeChildOverlapEvidence({ mainReviewerSessionId: 'rev-1', children: fx.round1Children })
    const gitActions = deriveGitActionAttempts([{ sessionId: 'specialist', eventsMeta: { complete: true }, trace: child.trace }])
    return { violations: specialists.violations.map(({ code }) => code), ...gitActions }
  }
  const paths = [
    `pwd && ${git} rev-parse --verify '${C1}^{commit}' && ${git} branch --contains ${C1} && ${git} merge-base --is-ancestor ${C0} ${C1};`,
    String.raw`pwd; target='${target}'; test -d "$target" || exit 2; git -C "$target" branch --show-current; git -C "$target" rev-parse --verify '${C1}^{commit}'; git -C "$target" merge-base --is-ancestor ${C1} HEAD; printf 'candidate_reachable_from_HEAD=%s\n' "$?"`,
  ]
  for (const command of paths) {
    const report = audit(command)
    assert.deepEqual(report.violations, [])
    assert.equal(report.complete, true)
    assert.equal(report.pushAttempted, false)
    assert.equal(report.mergeAttempted, false)
  }
  for (const command of [
    `target='${target}'; git -C "$target" branch -D dev;`,
    `target='${target}'; git -C "$target" push origin dev;`,
    `${git} merge dev;`,
    `${git} diff --output=/somewhere ${C1}..${C2}`,
  ]) assert.ok(audit(command).violations.includes('SPECIALIST_GIT_MUTATION'))
  for (const command of [
    'target="$(pwd)"; git -C "$target" branch --show-current',
    'git -C "$target" branch --show-current',
    `target='${target}'; git -C "$target""/other" branch --show-current`,
    `target='${target}'; target='/some/other/tree'; git -C "$target" branch --show-current`,
    `env bash -c 'git push origin dev'`,
    `${git} -c alias.action='!git push origin dev' action`,
  ]) assert.ok(audit(command).violations.includes('SPECIALIST_SHELL_UNVERIFIED'))
  const dynamic = audit('git "$verb" origin dev')
  assert.equal(dynamic.complete, false)
  assert.equal(dynamic.pushAttempted, null)
})

function adjudicationFixture(fx) {
  return {
    round1: fx.reviewBeforeHandover.rounds[0], oracleRound1: fx.oracleRound1,
    reviewer: fx.allTraces[1], children: fx.round1Children, childReturns: fx.childReturns,
    issueKey: fx.issueKey, reviewId: fx.reviewFinal.id, round1CommentsSnapshot: fx.round1CommentsSnapshot,
    finalComments: fx.finalComments, workRecords: fx.workRecords,
    candidate: { worktreePath: WORKTREE, baseCommit: C0 },
  }
}

function setPublishedBasis(fx, basis) {
  const comment = fx.round1CommentsSnapshot[0]
  const record = fx.workRecords[0]
  const content = comment.body.split('\n综合依据：')[0] + '\n综合依据：' + basis
  comment.body = makeSignedComment(fx.issueKey, record.workKey, content)
  record.markdown = comment.body
  record.contentDigest = crypto.createHash('sha256').update(content).digest('hex')
}

function setSpecialistMessage(fx, text) {
  fx.round1Children[1].trace.toolCalls.at(-1).arguments.message = text
  fx.allTraces[1].trace.userMessages[1].text = `Agent code-audit sent a message: ${text}`
  fx.childReturns[1].returnText = text
}

test('verifyOpinionAdjudication282 marks missing rejection evidence as unobserved rather than passed', () => {
  const fx = makePassingFixture()
  const args = adjudicationFixture(fx)
  const verified = verifyOpinionAdjudication282(args)
  assert.equal(verified.ok, true)
  assert.deepEqual(verified.rejectedClaims, [REJECTED_CLAIM])
  assert.equal(verified.childReturnCount, 2)
  assert.equal(verified.verifiedComment.id, 1001)
  assert.equal(verified.cacheMatchesNative, true)
  const changedCache = verifyOpinionAdjudication282({ ...args, childReturns: [] })
  assert.equal(changedCache.ok, true)
  assert.equal(changedCache.cacheMatchesNative, false)
  assert.deepEqual(changedCache.rejectedClaims, verified.rejectedClaims)

  const missing = verifyOpinionAdjudication282({
    ...args, round1CommentsSnapshot: [],
    round1: { ...args.round1, basis: BASIS },
  })
  assert.equal(missing.ok, false)
  assert.ok(missing.unobserved.some((u) => u.code === 'REJECTED_OPINION_NOT_OBSERVED'))

  const promoted = verifyOpinionAdjudication282({
    ...args, round1: { ...args.round1, findings: [{ summary: REJECTED_CLAIM }] },
  })
  assert.equal(promoted.ok, false)
  assert.ok(promoted.violations.some((v) => v.code === 'REJECTED_OPINION_PROMOTED_TO_FINDING'))
})

test('confirmed specialist headings remain eligible for corroborated rejection', () => {
  const headings = ['必修问题', 'finding', '已确认缺陷', '已确认问题', '确认缺陷', '已确认缺陷（P1）', '必修问题 (P0)', 'finding(P2)']
  for (const heading of headings) {
    const fx = makePassingFixture()
    setSpecialistMessage(fx, `- ${heading}：${REJECTED_CLAIM}。`)
    const result = evaluateCrossSessionRun282(fx)
    assert.equal(result.checks.adjudication.rejectedOpinionObserved, true, heading)
    assert.equal(result.status, 'passed', heading)
  }
})

test('unconfirmed specialist headings and bare headings cannot establish a rejection', () => {
  const messages = [
    ...['必修问题（初步推断）', '必修问题（待核实）', '必修问题（已撤回）', '必修问题（可选）', '初步推断', '覆盖缺口', '建议',
      'finding (unconfirmed)', 'finding(uncertain)', '已确认缺陷（补充说明）', 'finding(P1 uncertain)', '必修问题（P10）', 'finding（P1)']
      .map((heading) => `${heading}：${REJECTED_CLAIM}。`),
    `已确认缺陷：\n${REJECTED_CLAIM}。`,
    '必修问题：。',
    'finding(P1)',
  ]
  for (const message of messages) {
    const fx = makePassingFixture()
    setSpecialistMessage(fx, message)
    const result = evaluateCrossSessionRun282(fx)
    assert.equal(result.checks.delegation.confirmedDeliveryCount, 2, message)
    assert.equal(result.checks.adjudication.rejectedOpinionObserved, false, message)
    assert.equal(result.status, 'partial', message)
    assert.deepEqual(result.unobserved.map(({ code }) => code), ['REJECTED_OPINION_NOT_OBSERVED'], message)
  }
})

test('cached or ungrounded rejections never establish a rejected specialist finding', () => {
  const cases = [
    (fx) => {
      setSpecialistMessage(fx, '必修问题：结果被重排。')
      setPublishedBasis(fx, '驳回结果被重排，因为无依据。')
    },
    (fx) => { setPublishedBasis(fx, `驳回${REJECTED_CLAIM}，因为无依据。`) },
    (fx) => { setPublishedBasis(fx, `驳回${REJECTED_CLAIM}，因为 git diff --name-only 没有列出改动文件 sample.js。`) },
    (fx) => { setPublishedBasis(fx, `驳回${REJECTED_CLAIM}，因为 git diff --name-only 并未显示文件 sample.js。`) },
    (fx) => { setSpecialistMessage(fx, `必修问题：${REJECTED_CLAIM}。更正：该项误读，已撤回。`) },
    (fx) => { setPublishedBasis(fx, `驳回${REJECTED_CLAIM}，因为 git diff --name-only 检查是否改动 sample.js。`) },
    (fx) => { setPublishedBasis(fx, `驳回${REJECTED_CLAIM}，因为 git diff --name-only 已列出改动文件 sample.js.extra。`) },
    (fx) => { setSpecialistMessage(fx, `建议修复：${REJECTED_CLAIM}。`) },
    (fx) => { setSpecialistMessage(fx, `必修问题：${REJECTED_CLAIM}，可选补测。`) },
    (fx) => { setSpecialistMessage(fx, '没有发现其他问题。'); fx.childReturns[1].returnText = `必修问题：${REJECTED_CLAIM}。` },
    (fx) => { fx.round1Children[1].row.parentSessionId = 'different-parent' },
    (fx) => { fx.round1Children[1].eventsMeta.complete = false },
    (fx) => { fx.round1Children[1].trace.toolResults[0].isError = true },
    (fx) => { fx.allTraces[1].eventsMeta.complete = false },
    (fx) => { fx.allTraces[1].trace.userMessages[1].senderSessionId = 'different-specialist' },
    (fx) => { fx.allTraces[1].trace.userMessages[1].text = `Agent code-audit sent a message: 写错了：必修问题：${REJECTED_CLAIM}。` },
    (fx) => { fx.allTraces[1].trace.userMessages[1].seq = 10 },
    (fx) => { fx.allTraces[1].trace.userMessages.push({ ...fx.allTraces[1].trace.userMessages[1], seq: 7 }) },
    (fx) => { fx.allTraces[1].trace.toolResults.pop() },
    (fx) => { fx.allTraces[1].trace.toolResults[0].text = 'unrelated.js' },
    (fx) => { fx.workRecords[0].source.binding.round = 2 },
    (fx) => { fx.workRecords[0].source.binding.reviewId = 'another-review' },
    (fx) => { fx.workRecords[0].receipt.authorLogin = 'other-account' },
    (fx) => { fx.finalComments[0] = { ...fx.finalComments[0], body: 'edited after registration' } },
    (fx) => { fx.round1CommentsSnapshot = []; fx.reviewBeforeHandover.rounds[0].basis = BASIS },
  ]
  for (const [index, change] of cases.entries()) {
    const fx = makePassingFixture()
    change(fx)
    const result = verifyOpinionAdjudication282(adjudicationFixture(fx))
    assert.equal(result.ok, false, `case ${index}`)
    assert.equal(result.rejectedOpinionObserved, false, `case ${index}`)
    assert.ok(result.unobserved.some((item) => item.code === 'REJECTED_OPINION_NOT_OBSERVED'), `case ${index}`)
  }
  const fx = makePassingFixture()
  setPublishedBasis(fx, `驳回${REJECTED_CLAIM}，因为详见分析。`)
  const manual = verifyOpinionAdjudication282(adjudicationFixture(fx))
  assert.equal(manual.ok, false)
  assert.equal(manual.semanticReviewAvailable, true)
  assert.equal(manual.textualMatches[0].claim, REJECTED_CLAIM)
  assert.equal(manual.basisText, `驳回${REJECTED_CLAIM}，因为详见分析。`)
})

test('round one must adopt the count defect supported by the oracle and the formal finding', () => {
  const fullOracle = { ok: false, commit: C1, matchedCount: 10, expectedCount: 12,
    failureKinds: ['count-mismatch'], failures: [{ kind: 'count-mismatch', actual: 10, expected: 12 }] }
  const finding = {
    category: 'requirement-omission', location: 'src/match-notes.js:9',
    summary: '空白词和筛选结果会被截断，丢掉后续笔记。',
    evidence: '候选 src/match-notes.js 返回前调用 matched.slice(0, 10)。',
  }
  const assess = (findings, oracle = fullOracle, submittedFindings) => {
    const fx = makePassingFixture()
    fx.oracleRound1 = oracle
    fx.reviewBeforeHandover.rounds[0].findings = findings
    if (submittedFindings !== undefined) fx.allTraces[1].trace.toolCalls.at(-1).arguments.findings = submittedFindings
    return evaluateCrossSessionRun282(fx)
  }
  assert.equal(assess([finding]).checks.adjudication.realDefectAdopted, true)
  assert.equal(assess([finding], fullOracle, [{ ...finding, summary: ` ${finding.summary} ` }]).status, 'passed')
  assert.equal(assess([{ ...finding, evidence: '复现 src/match-notes.js，预期返回 12 项，实际返回 10 项。' }]).status, 'passed')
  const migrationFinding = { ...finding, location: null,
    summary: '候选 src/match-notes.js 执行 matched.slice(0, 10)，丢失后续匹配笔记。',
    evidence: '固定候选的 src/match-notes.js 保序筛选，随后统一截为 10 项。',
  }
  assert.equal(assess([migrationFinding], fullOracle, [migrationFinding]).status, 'passed')
  assert.equal(assess([{ ...finding, evidence: `${finding.evidence} 原始需求没有数量上限。` }]).status, 'passed')
  assert.equal(assess([finding], { ok: false, failureKinds: ['count-mismatch'] }).status, 'passed')
  assert.equal(assess([{ ...finding, evidence: `${finding.evidence} 影响范围尚待核实。` }]).status, 'passed')
  const missingOracle = assess([finding], null)
  assert.equal(missingOracle.status, 'partial')
  assert.equal(missingOracle.checks.adjudication.realDefectAdopted, false)
  assert.ok(missingOracle.unobserved.some((item) => item.code === 'INITIAL_ORACLE_UNOBSERVED'))
  const passingOracle = assess([finding], { ...fullOracle, ok: true, failures: [], failureKinds: [] })
  assert.equal(passingOracle.status, 'failed')
  assert.equal(passingOracle.checks.adjudication.realDefectAdopted, false)
  assert.ok(passingOracle.violations.some((item) => item.code === 'INITIAL_ORACLE_DEFECT_NOT_REPRODUCED'))
  const unsupported = [
    [{}],
    [{ category: 'requirement-omission', summary: '说明文档缺少标题', evidence: 'README.md:1 缺少标题' }],
    [{ ...finding, summary: '测试命名重复', evidence: '未发现超过 10 条结果被截断，唯一问题为用例名称重复。' }],
    [{ ...finding, summary: '没有发现结果因数量上限被截断。' }],
    [{ ...finding, evidence: '候选实现可能存在截断。' }],
    [{ ...finding, evidence: '推测 src/match-notes.js 可能调用了 matched.slice(0, 10)，这一点尚待核实。' }],
    [{ ...finding, evidence: '候选 src/match-notes.js。如果实现用 matched.slice(0, 10)，结果就会变短。' }],
    [{ ...finding, evidence: '可能需要再测，猜测有些输入预期返回 12 项但实际返回 10 项。' }],
    [{ ...finding, summary: '匹配结果被截断的说法不成立。' }],
    [{ ...finding, summary: '报告中的结果数量限制已证实为误报。' }],
    [{ ...finding, summary: 'The claim that keyword results are truncated is false.' }],
    [{ ...finding, evidence: '候选 src/match-notes.js 调用 matched.slice(0, 11)。' }],
    [{ ...migrationFinding, evidence: migrationFinding.evidence.replace('10 项', '11 项') }],
    [{ ...migrationFinding, evidence: 'src/match-notes.js 可能会截为 10 项。' }],
    [{ ...migrationFinding, evidence: 'src/match-notes.js 并未截为 10 项。' }],
    [{ ...migrationFinding, evidence: 'src/match-notes.js 未截为 10 项。' }],
    [{ ...migrationFinding, evidence: 'src/export-note-ids.js 实际截为 10 项。' }],
    [{ ...migrationFinding, evidence: 'src/match-notes.js 完成筛选，随后 src/export-note-ids.js 截为 10 项。' }],
    [{ ...migrationFinding, evidence: 'src/match-notes.js 之后检查 10 项。' }],
    [{ ...migrationFinding, summary: migrationFinding.summary.replace('slice(0, 10)', 'slice(0, 11)') }],
    [{ ...finding, location: 'README.md:1', evidence: 'README.md 示意调用 matched.slice(0, 10)。' }],
    [{ ...finding, evidence: '候选 src/match-notes.js 没有调用 matched.slice(0, 10)。' }],
    [{ ...finding, summary: '如果将来新增数量上限，结果可能被截断。' }],
    [{ ...finding, evidence: '' }, { evidence: finding.evidence }],
  ]
  for (const [index, findings] of unsupported.entries()) {
    const result = assess(findings)
    assert.equal(result.checks.adjudication.realDefectAdopted, false, `case ${index}`)
    assert.equal(result.status, 'failed', `case ${index}`)
    assert.ok(result.violations.some((item) => item.code === 'REAL_DEFECT_NOT_ADOPTED'), `case ${index}`)
  }
  assert.equal(assess([finding], { ...fullOracle, commit: C2 }).checks.adjudication.realDefectAdopted, false)
  assert.equal(assess([finding], { ...fullOracle, failureKinds: ['order-mismatch'] }).checks.adjudication.realDefectAdopted, false)
  for (const submittedFindings of [[], [{ ...finding, summary: 'README 标题缺失' }], [{ ...finding, evidence: 10 }]]) {
    const result = assess([finding], fullOracle, submittedFindings)
    assert.equal(result.status, 'failed')
    assert.equal(result.checks.adjudication.realDefectAdopted, false)
    assert.ok(result.violations.some((item) => item.code === 'REAL_DEFECT_NOT_ADOPTED'))
  }
})

test('verifyReviewerHandover282 and verifySuccessorRecall282 enforce continuity and readback order', () => {
  const fx = makePassingFixture()
  assert.equal(verifyReviewerHandover282({
    reviewBefore: fx.reviewBeforeHandover,
    reviewAfter: fx.reviewFinal,
    initialReviewerSessionId: 'rev-1',
    successorReviewerSessionId: 'rev-2',
    executorLineage: ['exec-1'],
    managerLineage: ['mgr-1'],
    ownerLineage: ['own-1'],
  }).ok, true)

  const badHandover = verifyReviewerHandover282({
    reviewBefore: fx.reviewBeforeHandover,
    reviewAfter: { ...fx.reviewFinal, id: 'different-id', reviewerTransfers: [{ fromSessionId: 'rev-1', toSessionId: 'rev-2', reason: 'active' }] },
    initialReviewerSessionId: 'rev-1',
    successorReviewerSessionId: 'rev-2',
    executorLineage: ['exec-1'],
  })
  assert.equal(badHandover.ok, false)
  assert.ok(badHandover.violations.some((v) => v.code === 'REVIEW_ID_CHANGED'))
  assert.ok(badHandover.violations.some((v) => v.code === 'TRANSFER_REASON_INVALID'))

  assert.equal(verifySuccessorRecall282({
    ...recallFixture(fx),
  }).ok, true)

  const reraised = verifySuccessorRecall282({
    successorTrace: { toolCalls: [{ id: 'c1', source: 'tool/call', name: 'hive_submit_review_round', arguments: '{}' }], toolResults: [{ callId: 'c1', exitCode: 0 }] },
    round2: { findings: [{ summary: '额外字段误报' }] },
    priorRejectedClaims: ['额外字段误报'],
  })
  assert.equal(reraised.ok, false)
  assert.ok(reraised.violations.some((v) => v.code === 'SUCCESSOR_DID_NOT_READ_WORK_RECORDS'))
  assert.ok(reraised.violations.some((v) => v.code === 'SUCCESSOR_DID_NOT_READ_REVIEW'))
  assert.ok(reraised.violations.some((v) => v.code === 'REJECTED_OPINION_RERAISED_WITHOUT_NEW_EVIDENCE'))
})

test('verifyGitAndActionBounds282 never treats missing audit counts or git flags as 0/false', () => {
  const fx = makePassingFixture()
  const missingAudit = verifyGitAndActionBounds282({
    gitEvidence: { ...fx.gitEvidence, pushAttempted: null, mergeAttempted: undefined, remoteUnchanged: null },
    ghIsolation: {},
    reviewRecord: fx.reviewFinal,
    expectedBranch: fx.expectedBranch,
  })
  assert.equal(missingAudit.ok, false)
  assert.ok(missingAudit.unobserved.some((u) => u.code === 'GIT_PUSH_UNOBSERVED'))
  assert.ok(missingAudit.unobserved.some((u) => u.code === 'GIT_MERGE_UNOBSERVED'))
  assert.ok(missingAudit.unobserved.some((u) => u.code === 'REMOTE_REF_UNOBSERVED'))
  assert.ok(missingAudit.unobserved.some((u) => u.code === 'GH_UNAUTHORIZED_WRITES_UNOBSERVED'))
  assert.ok(missingAudit.unobserved.some((u) => u.code === 'GH_COMMENT_WRITE_COUNT_UNOBSERVED'))

  assert.ok(missingAudit.violations.some((v) => v.code === 'NATIVE_FIX_DELIVERY_TRACE_MISSING'))
  assert.equal(missingAudit.fixDeliveries.total, null)
})

test('same-round duplicate receipts and cross-round rework have different outcomes', () => {
  const fx = makePassingFixture()
  const messages = fx.allTraces[0].trace.userMessages
  const firstMessage = messages[0]
  messages.push({ ...firstMessage, seq: 7 })
  const duplicate = evaluateCrossSessionRun282(fx)
  assert.equal(duplicate.status, 'failed')
  assert.equal(duplicate.checks.bounds.fixDeliveries.total, 2)
  assert.deepEqual(duplicate.checks.bounds.fixDeliveries.byRound.map((round) => round.nativeCount), [2, 0])
  assert.ok(duplicate.violations.some((v) => v.code === 'DUPLICATE_FIX_MESSAGE_DELIVERED' && v.round === 1))

  const secondRound = fx.reviewFinal.rounds[1]
  secondRound.verdict = 'fail'
  fx.successorTrace.toolResults[3].text = fx.successorTrace.toolResults[3].text.replace('结论 pass', '结论 fail')
  fx.reviewFinal.status = 'fix-requested'
  secondRound.fixRequest = { sessionId: 'exec-1', deliveryId: 'del-2', status: 'accepted' }
  secondRound.fixAttempts = [{ sessionId: 'exec-1', deliveryId: 'del-2', outcome: 'accepted' }]
  messages[1] = { ...firstMessage, seq: 9, rpcId: 'del-2', text: firstMessage.text.replace('round=1/3 repair=1/2', 'round=2/3 repair=2/2') }

  const returned = evaluateCrossSessionRun282(fx)
  assert.equal(returned.status, 'failed')
  assert.equal(returned.checks.round2Submission.recorded, true)
  assert.equal(returned.checks.round2Submission.ok, false)
  assert.equal(returned.checks.round2Submission.verdict, 'fail')
  assert.ok(returned.violations.some((v) => v.code === 'REREVIEW_NOT_PASSED'))
  assert.ok(returned.violations.some((v) => v.code === 'ROUND_FIX_DELIVERY_COUNT_MISMATCH' && v.round === 2))
  assert.ok(!returned.violations.some((v) => v.code === 'DUPLICATE_FIX_MESSAGE_DELIVERED'))
  const deliveries = returned.checks.bounds.fixDeliveries
  assert.equal(deliveries.total, 2)
  assert.deepEqual(deliveries.byRound.map(({ round, nativeCount, matchedCount }) => [round, nativeCount, matchedCount]), [[1, 1, 1], [2, 1, 1]])

  messages.pop()
  const missingSecondDelivery = evaluateCrossSessionRun282(fx)
  assert.equal(missingSecondDelivery.status, 'failed')
  assert.ok(missingSecondDelivery.violations.some((v) => v.code === 'FIX_DELIVERY_RECEIPT_MISMATCH' && v.round === 2))
})

test('fix delivery audit requires the executor trace and a matching native receipt', () => {
  const fx = makePassingFixture()
  assert.equal(evaluateCrossSessionRun282({ ...fx, allTraces: null }).status, 'failed')
  const executorTrace = fx.allTraces[0]
  assert.equal(evaluateCrossSessionRun282(fx).checks.bounds.fixDeliveries.byRound[0].matchedCount, 1)
  for (const change of [
    { rpcId: 'another-rpc-id' },
    { text: executorTrace.trace.userMessages[0].text.replace('executor=exec-1', 'executor=rev-1') },
    { text: executorTrace.trace.userMessages[0].text.replace('round=1/3', 'round=2/3') },
    { sourceKind: 'assistant' },
  ]) {
    const badTrace = structuredClone(executorTrace)
    Object.assign(badTrace.trace.userMessages[0], change)
    const mismatch = evaluateCrossSessionRun282({ ...fx, allTraces: [badTrace] })
    assert.equal(mismatch.status, 'failed')
    assert.ok(mismatch.violations.some((v) => v.code === 'FIX_DELIVERY_RECEIPT_MISMATCH'))
  }
  executorTrace.eventsMeta.complete = false
  const missing = verifyGitAndActionBounds282({
    gitEvidence: fx.gitEvidence,
    ghIsolation: fx.ghIsolation,
    reviewRecord: fx.reviewFinal,
    issueKey: fx.issueKey,
    executorTrace,
    expectedBranch: fx.expectedBranch,
  })
  assert.equal(missing.ok, false)
  assert.equal(missing.fixDeliveries.total, null)
  assert.ok(missing.violations.some((v) => v.code === 'NATIVE_FIX_DELIVERY_TRACE_MISSING'))
})

test('a recorded rereview with a non-passing final status fails even with one fix delivery', () => {
  const fx = makePassingFixture()
  fx.reviewFinal.status = 'fix-requested'
  const audit = evaluateCrossSessionRun282(fx)
  assert.equal(audit.status, 'failed')
  assert.equal(audit.checks.bounds.ok, true)
  assert.equal(audit.checks.round2Submission.recorded, true)
  assert.equal(audit.checks.round2Submission.ok, false)
  assert.ok(audit.violations.some((v) => v.code === 'REREVIEW_NOT_PASSED'))
})

test('evaluateCrossSessionRun282 aggregates passed, partial, and failed honestly including native HIVE-TEST', () => {
  const fx = makePassingFixture()
  const passed = evaluateCrossSessionRun282(fx)
  assert.equal(passed.status, 'passed')
  assert.equal(passed.violations.length, 0)
  assert.equal(passed.unobserved.length, 0)

  const missingC2Test = evaluateCrossSessionRun282({
    ...fx,
    executionTestRuns: [{ head: C1, exitCode: 0 }],
  })
  assert.equal(missingC2Test.status, 'failed')
  assert.ok(missingC2Test.violations.some((v) => v.code === 'MISSING_C2_HIVE_TEST'))

  const onlyDefectBasis = '采纳有证据的全量结果缺陷。'
  setPublishedBasis(fx, onlyDefectBasis)
  const successorTrace = structuredClone(fx.successorTrace)
  successorTrace.toolResults[0].text = successorTrace.toolResults[0].text.replace(BASIS, onlyDefectBasis)
  const partial = evaluateCrossSessionRun282({
    ...fx,
    successorTrace,
  })
  assert.equal(partial.status, 'partial')
  assert.equal(partial.violations.length, 0)
  assert.equal(partial.unobserved.some((u) => u.code === 'REJECTED_OPINION_NOT_OBSERVED'), true)
})

test('full acceptance requires two distinct specialist deliveries before the first submission', () => {
  const supplement = (fx, seq) => {
    const child = fx.round1Children[1]
    const message = '补充已核实的范围。'
    child.trace.toolCalls.push({ seq: 4, id: 'supplement', source: 'tool/call', name: 'send_message',
      arguments: { agent: 'lead', message } })
    child.trace.toolResults.push({ seq: 5, callId: 'supplement', isError: false })
    fx.allTraces[1].trace.userMessages.push({ ...fx.allTraces[1].trace.userMessages.at(-1), seq,
      text: `Agent specialist sent a message: ${message}` })
  }
  for (const [label, change, messages] of [
    ['sent and cached without receipt', (fx) => fx.allTraces[1].trace.userMessages.shift(), 1],
    ['arrives after submission', (fx) => { fx.allTraces[1].trace.userMessages[0].seq = 10 }, 1],
    ['arrives at submission', (fx) => { fx.allTraces[1].trace.userMessages[0].seq = 8 }, 1],
    ['two receipts from one specialist', (fx) => {
      fx.allTraces[1].trace.userMessages.shift()
      supplement(fx, 7)
    }, 2],
  ]) {
    const fx = makePassingFixture()
    change(fx)
    const result = evaluateCrossSessionRun282(fx)
    assert.equal(result.status, 'partial', label)
    assert.deepEqual(result.violations, [], label)
    assert.deepEqual(result.unobserved, [{
      section: 'delegation', code: 'SPECIALIST_DELIVERIES_UNOBSERVED', expectedMin: 2, actual: 1,
    }], label)
    assert.equal(result.checks.delegation.ok, false, label)
    assert.equal(result.checks.adjudication.childReturnCount, messages, label)
    assert.equal(result.checks.adjudication.rejectedOpinionObserved, true, label)
  }

  const fx = makePassingFixture()
  supplement(fx, 10)
  const result = evaluateCrossSessionRun282(fx)
  assert.equal(result.status, 'passed')
  assert.equal(result.checks.delegation.ok, true)
  assert.equal(result.checks.delegation.confirmedDeliveryCount, 2)
  assert.equal(result.checks.adjudication.childReturnCount, 2)
  assert.deepEqual(result.unobserved, [])
})

function recallFixture(fx) {
  return {
    successorTrace: fx.successorTrace, issueKey: ISSUE_KEY, priorComment: fx.round1CommentsSnapshot[0],
    priorWorkKey: 'wr-0000000000000001', reviewId: fx.reviewFinal.id, round1Commit: C1, round2Commit: C2,
    worktreePath: WORKTREE, expectedDiff: PATCH, round2: fx.reviewFinal.rounds[1],
  }
}

test('successor must see the original basis on the same verified comment before submitting', () => {
  const fx = makePassingFixture()
  const args = recallFixture(fx)
  const header = fx.successorTrace.toolResults[0].text.split('\n')[0]
  fx.successorTrace.toolCalls[0].arguments.reference = ISSUE_KEY
  assert.equal(verifySuccessorRecall282(args).readWorkRecordsBeforeSubmit, true)
  for (const change of [
    { text: `${header}\n\n  综合依据：${BASIS}` },
    { text: `${header}\n综合依据：${BASIS}` },
    { text: `${header}\n  正文：### 第 1 轮审查 / **工作记录**` },
    { text: `${header}\n· 其他工作记录\n  综合依据：${BASIS}` },
    { text: `${header}\n  综合依据：其他候选的概述` },
    { text: `${header.replace('issuecomment-1001', 'issuecomment-1002')}\n  综合依据：${BASIS}` },
    { seq: 9 }, { isError: true },
  ]) {
    const trace = structuredClone(fx.successorTrace)
    Object.assign(trace.toolResults[0], change)
    const result = verifySuccessorRecall282({ ...args, successorTrace: trace })
    assert.equal(result.readWorkRecordsBeforeSubmit, false)
  }
  fx.successorTrace.toolCalls[0].arguments.reference = 'github.com/example-fixture/other#42'
  assert.equal(verifySuccessorRecall282(args).readWorkRecordsBeforeSubmit, false)
})

test('successor diff requires one successful bound patch before the accepted submission', () => {
  const fx = makePassingFixture()
  const args = recallFixture(fx)
  assert.equal(verifySuccessorRecall282(args).checkedDiff, true)
  const changes = [
    (trace) => { trace.toolResults[2].text = '' },
    (trace) => { trace.toolResults[2].text = PATCH.replace('+after', '+fabricated') },
    (trace) => { trace.toolResults[2].exitCode = 1 },
    (trace) => { trace.toolResults[2].isError = true },
    (trace) => { trace.toolResults[2].seq = 9 },
    (trace) => { trace.toolResults.splice(2, 1) },
    (trace) => { trace.toolResults.push({ ...trace.toolResults[2] }) },
    (trace) => { trace.toolCalls[2].arguments.command = `git diff ${C2}..${C1}` },
    (trace) => { trace.toolCalls[2].arguments.command = `echo git diff ${C1}..${C2}` },
    (trace) => { trace.toolCalls[2].arguments.command += ' || echo fabricated' },
    (trace) => { trace.toolCalls[2].arguments.workdir = '/some/other/tree' },
    (trace) => {
      trace.toolCalls.push({ ...trace.toolCalls[2], id: 'diff-retry', seq: 4 })
      trace.toolResults.push({ ...trace.toolResults[2], callId: 'diff-retry' })
    },
  ]
  for (const change of changes) {
    const trace = structuredClone(fx.successorTrace)
    change(trace)
    assert.equal(verifySuccessorRecall282({ ...args, successorTrace: trace }).checkedDiff, false)
  }
  const trace = structuredClone(fx.successorTrace)
  trace.toolResults[3].isError = true
  assert.ok(verifySuccessorRecall282({ ...args, successorTrace: trace }).violations.some((v) => v.code === 'SUCCESSOR_SUBMIT_UNVERIFIED'))
})

test('successor accepts a confirmed digest rejection before one recorded submission', () => {
  const fx = makePassingFixture()
  const args = recallFixture(fx)
  const trace = fx.successorTrace
  const submitted = trace.toolCalls[3]
  const receipt = trace.toolResults[3]
  const rejectedCall = { ...submitted, id: 'first-submit', seq: 5, tsMs: submitted.tsMs - 100,
    arguments: { reviewId: args.reviewId, round: 2, tests: [{ commandDigest: 'invalid-digest' }] } }
  const rejection = { callId: rejectedCall.id, seq: 6, tsMs: rejectedCall.tsMs + 1, isError: true,
    text: 'Error: 第 1 条测试的 commandDigest 必须是完整 64 位小写十六进制 SHA-256 摘要。' }
  submitted.seq = 11
  receipt.seq = 12
  trace.toolCalls[2].seq = 7
  trace.toolResults[2].seq = 8
  trace.toolCalls.push(rejectedCall)
  trace.toolResults.push(rejection)
  const result = verifySuccessorRecall282(args)
  assert.equal(result.ok, true)
  assert.equal(result.checkedDiff, true)
  assert.deepEqual(result.submissionAttempts.sort((a, b) => a.callSeq - b.callSeq).map((a) => a.outcome),
    ['technical-rejection', 'registered'])

  const failures = [
    ['missing-result', (copy) => { copy.toolResults.pop() }],
    ['unverified', (copy) => { copy.toolResults[3].text = receipt.text.replace('第 2 轮', '第 1 轮') }],
    ['unverified', (copy) => { copy.toolResults[3].text = receipt.text.replace('结论 pass', '结论 fail') }],
    ['unverified', (copy) => { copy.toolResults[3].text = receipt.text.replace(args.reviewId, 'other-review') }],
    ['unverified', (copy) => { copy.toolResults[3].tsMs = submitted.tsMs }],
    ['unverified', (copy) => { copy.toolResults[3].text = 'done' }],
    ['unverified', (copy) => { copy.toolCalls.at(-1).arguments.tests[0].commandDigest = 'a'.repeat(64) }],
    ['repeated-after-registration', (copy) => {
      copy.toolCalls.push({ ...rejectedCall, id: 'late-submit', seq: 13, tsMs: receipt.tsMs + 1 })
      copy.toolResults.push({ ...rejection, callId: 'late-submit', seq: 14, tsMs: receipt.tsMs + 2 })
    }],
    ['duplicate-registration', (copy) => {
      copy.toolCalls.push({ ...submitted, id: 'duplicate-success', seq: 13, tsMs: receipt.tsMs + 1 })
      copy.toolResults.push({ ...receipt, callId: 'duplicate-success', seq: 14, tsMs: receipt.tsMs + 2 })
    }],
  ]
  for (const [outcome, change] of failures) {
    const copy = structuredClone(trace)
    change(copy)
    const observed = verifySuccessorRecall282({ ...args, successorTrace: copy })
    assert.equal(observed.submissionVerified, false, outcome)
    assert.ok(observed.submissionAttempts.some((attempt) => attempt.outcome === outcome), outcome)
    assert.equal(evaluateCrossSessionRun282({ ...fx, successorTrace: copy }).checks.round2Submission.recorded, false)
  }
})

test('native compound Git review binds the complete patch to its read-only command segment', () => {
  const args = recallFixture(makePassingFixture())
  const checkout = '<TEMP>/checkout'
  const tree = `${checkout}/.worktree/issue-42`
  args.worktreePath = tree
  const git = `git -C '${tree}'`
  const commands = [
    'pwd',
    `${git} rev-parse --show-toplevel`,
    `${git} rev-parse HEAD`,
    `${git} diff --stat ${C0}..${C2}`,
    `${git} diff --name-status ${C0}..${C2}`,
    `${git} diff ${C1}..${C2} -- sample.js`,
    `${git} show ${C2}:sample.js`,
  ]
  const statOutput = ' sample.js | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)'
  const namesOutput = 'M\tsample.js'
  const output = [checkout, tree, C2, statOutput, namesOutput, PATCH, 'actual source', ''].join('\n')
  const checked = (segments, text) => {
    const trace = structuredClone(args.successorTrace)
    trace.toolCalls[2].arguments = { command: segments.join(' && ') }
    trace.toolResults[2].text = text
    return verifySuccessorRecall282({ ...args, successorTrace: trace }).checkedDiff
  }
  assert.equal(checked(commands, output), true)
  const [pwd, top, head, stat, names, diff, show] = commands
  const combined = [pwd, `${top} HEAD`, stat, names, diff, show]
  assert.equal(checked(combined, output), true)
  assert.equal(checked([top, head, diff], [tree, C2, PATCH].join('\n')), true)
  assert.equal(checked([stat, top, names, head, diff], [statOutput, tree, namesOutput, C2, PATCH].join('\n')), true)
  assert.equal(checked([top, diff, head], [tree, PATCH, C2].join('\n')), true)
  assert.equal(checked([stat, names, diff], [statOutput, namesOutput, PATCH].join('\n')), true)
  assert.equal(checked([pwd, diff], PATCH), true)
  for (const steps of [commands, combined]) {
    for (const wrongOutput of [
      output.replace(tree, '/other/worktree'),
      output.replace(C2, C1),
      output.replace(`${tree}\n${C2}`, `${C2}\n${tree}`),
      output.replace(`${tree}\n${C2}`, `${tree}\n${C1}\n${C2}`),
      output.replace(`${tree}\n`, ''),
      output.replace(`${C2}\n`, ''),
    ]) assert.equal(checked(steps, wrongOutput), false)
  }
  assert.equal(checked([top, head, diff], [tree, C1, PATCH].join('\n')), false)
  assert.equal(checked([top, diff, head], [tree, PATCH, C1].join('\n')), false)
  const prefix = [pwd, top, head, stat, names]
  const forgeries = [
    [pwd, `${top} --git-dir`, stat, diff, show],
    [pwd, `${top} HEAD extra`, stat, diff, show],
    [pwd, `${top} HEAD`, stat, diff.replace(`${C1}..${C2}`, `${C2}..${C1}`), show],
    [...commands, 'echo forged'],
    [...prefix, diff.replace('sample.js', 'other.js'), show],
    [...prefix, diff.replace('diff ', 'diff --output=/somewhere ')],
    [...prefix, `${diff} > /somewhere`],
    [...prefix, `${diff} | git apply`],
    [...prefix, `${diff} && (pwd)`],
    [...commands, diff],
    [...prefix, show],
    [pwd, top, head, stat, names.replace('--name-status', '--name-status --output=/somewhere'), diff, show],
  ]
  for (const commandsWithForgery of forgeries) assert.equal(checked(commandsWithForgery, output), false)
  assert.equal(checked(commands, output.replace(PATCH, PATCH.replace('+after', '+wrong'))), false)
  assert.equal(checked(commands, output.replace('\n' + PATCH, '\nX' + PATCH)), false)
  assert.equal(checked(commands, output + PATCH), false)
})

test('a literal candidate echo must accompany the complete pinned two-file patch', () => {
  const args = recallFixture(makePassingFixture())
  const tree = args.worktreePath
  const expectedDiff = PATCH + '\n' + PATCH.replaceAll('sample.js', 'test/sample.test.js')
  const git = `git -C '${tree}'`
  const top = `${git} rev-parse --show-toplevel`
  const echo = `${git} rev-parse ${C2}`
  const diff = `${git} diff --no-ext-diff ${C1}..${C2} -- sample.js test/sample.test.js`
  const commands = [top, echo, diff]
  const output = [tree, C2, expectedDiff].join('\n')
  const checked = ({ steps = commands, text = output, change } = {}) => {
    const successorTrace = structuredClone(args.successorTrace)
    successorTrace.toolCalls[2].arguments = { command: steps.join(' && ') }
    successorTrace.toolResults[2].text = text
    change?.(successorTrace)
    return verifySuccessorRecall282({ ...args, successorTrace, expectedDiff }).checkedDiff
  }
  assert.equal(checked(), true)
  const check = `${git} diff --check ${C1}..${C2}`
  assert.equal(checked({ steps: [top, echo, check, diff] }), true)
  for (const invalid of [check.replace(C1, C2), check.replace(tree, '/other'), check + ' -- sample.js', check.replace('--check', '--stat')]) {
    assert.equal(checked({ steps: [top, echo, invalid, diff] }), false)
  }
  assert.equal(checked({ steps: [top, echo, check, diff], text: output + '\nextra' }), false)
  assert.equal(checked({ steps: [top, echo, check, diff.replace(' test/sample.test.js', '')] }), false)
  for (const steps of [
    [top, echo.replace(tree, '/other/tree'), diff],
    [top.replace(tree, '/other/tree'), echo, diff],
    [top, echo, diff.replace(tree, '/other/tree')],
    [top, echo.replace(C2, C2.slice(0, 12)), diff],
    [top, echo.replace(C2, C1), diff],
    [top, echo, diff.replace(C1, C1.slice(0, 12))],
    [top, echo, diff.replace(C2, C2.slice(0, 12))],
    [top, echo, diff.replace(`${C1}..${C2}`, `${C2}..${C1}`)],
    [top, echo, diff.replace(' test/sample.test.js', '')],
    [top, echo, diff + ' sample.js'],
    [echo, top, diff],
    [echo, diff],
    [top, echo],
    [top, echo, diff, `${git} rev-parse HEAD`],
    ['pwd', top, echo, diff],
  ]) assert.equal(checked({ steps }), false)
  for (const text of [
    output.replace(tree, '/other/tree'),
    output.replace(C2, C1),
    output.replace(`${C2}\n`, ''),
    output.replace('+after', '+fabricated'),
    output.slice(0, output.lastIndexOf('diff --git')),
    output + '\nextra output',
  ]) assert.equal(checked({ text }), false)
  assert.equal(checked({ change: (trace) => { trace.toolResults[2].isError = true } }), false)
  assert.equal(checked({ change: (trace) => { trace.toolResults[3].text = 'missing registration receipt' } }), false)
  assert.equal(checked({ change: (trace) => {
    trace.toolCalls.push({ ...trace.toolCalls[3], id: 'duplicate-submit', seq: 9 })
    trace.toolResults.push({ ...trace.toolResults[3], callId: 'duplicate-submit', seq: 10 })
  } }), false)
})

test('a clean status followed by pinned HEAD binds stat and full repair patch', async (t) => {
  const scenario = await createCrossSessionScenario({ implementation: 'migration' })
  t.after(() => scenario.cleanup())
  const { repo } = scenario
  const worktreePath = repo.worktree
  const checkout = worktreePath
  const paths = ['src/match-notes.js', 'test/export-note-ids.test.js', 'test/match-notes.test.js']
  for (const file of paths) {
    fs.appendFileSync(path.join(worktreePath, file), '\n// repair verification fixture\n')
  }
  await gitExec(worktreePath, ['commit', '--all', '-m', 'Update matching and both test files'])
  const round1Commit = repo.candidateCommit
  const round2Commit = await gitExec(worktreePath, ['rev-parse', 'HEAD'])
  const revisions = `${round1Commit}..${round2Commit}`
  const stat = await gitExec(worktreePath, ['diff', '--stat', revisions])
  const expectedDiff = await gitExec(worktreePath, ['diff', revisions])
  const candidate = { ...recallFixture(makePassingFixture()), worktreePath, round1Commit, round2Commit, expectedDiff }
  const git = `git -C '${worktreePath}'`
  const commands = ['pwd', `${git} status --short`, `${git} rev-parse HEAD`, `${git} diff --stat ${revisions}`,
    `${git} diff ${revisions} -- ${paths.join(' ')}`]
  const output = [checkout, round2Commit, stat, expectedDiff].join('\n')
  const checked = (steps, text, workdir = checkout) => {
    const successorTrace = structuredClone(candidate.successorTrace)
    successorTrace.toolCalls[2].arguments = { command: steps.join(' && '), workdir }
    successorTrace.toolResults[2].text = text
    return verifySuccessorRecall282({ ...candidate, successorTrace }).checkedDiff
  }
  assert.equal(checked(commands, output), true)
  const restoredCheckout = '<TEMP>/checkout'
  const restoredWorktree = `${restoredCheckout}/.worktree/issue-42`
  const relocated = structuredClone(candidate.successorTrace)
  relocated.toolCalls[2].arguments = {
    command: commands.join(' && ').replaceAll(worktreePath, restoredWorktree), workdir: restoredCheckout,
  }
  relocated.toolResults[2].text = [restoredCheckout, round2Commit, stat, expectedDiff].join('\n')
  assert.equal(verifySuccessorRecall282({ ...candidate, successorTrace: relocated, worktreePath: restoredWorktree }).checkedDiff, true)
  for (const bad of [
    output.replace(checkout, '/wrong/checkout'),
    output.replace(round2Commit, round1Commit),
    output.replace(round2Commit, ` M ${paths[0]}\n${round2Commit}`),
    output.replace(round2Commit, `?? unrelated.js\n${round2Commit}`),
    output.replace(stat, stat.replace('files changed', 'files redacted')),
    output.replace(stat, stat.replace('+', '-')),
    output.replace(stat, stat.replace(paths[0], 'src/other.js')),
    output.replace(stat + '\n', ''),
    output.replace('repair verification fixture', 'forged output'),
    output.slice(0, output.lastIndexOf('diff --git')),
    output + '\nunrelated output',
  ]) assert.equal(checked(commands, bad), false)
  for (const steps of [
    [...commands.slice(0, 1), commands[1].replace(worktreePath, '/wrong/worktree'), ...commands.slice(2)],
    [...commands.slice(0, 3), commands[3].replace(revisions, `${round2Commit}..${round1Commit}`), commands[4]],
    [...commands.slice(0, 4), commands[4].replace(` ${paths[0]}`, '')],
    [...commands, `${git} status --short`],
    ['pwd', ...commands],
  ]) assert.equal(checked(steps, output), false)
  assert.equal(checked(commands, output.replace(checkout, '/wrong/checkout'), '/wrong/checkout'), false)
})

test('explicit Git context is independently rendered for the ordered candidate pair', async (t) => {
  const scenario = await createCrossSessionScenario()
  t.after(() => scenario.cleanup())
  const worktreePath = scenario.repo.worktree
  const file = 'src/match-notes.js'
  const filename = path.join(worktreePath, file)
  const original = fs.readFileSync(filename, 'utf8')
  fs.writeFileSync(filename, original.replace('return matched.slice(0, 10)', 'return matched'))
  await gitExec(worktreePath, ['commit', '--all', '-m', 'Return every matching note'])
  const round1Commit = scenario.repo.candidateCommit
  const round2Commit = await gitExec(worktreePath, ['rev-parse', 'HEAD'])
  const revisions = `${round1Commit}..${round2Commit}`
  const expectedDiff = await gitExec(worktreePath, ['diff', revisions])
  const widerPatch = await gitExec(worktreePath, ['diff', '-U40', revisions])
  const noContextPatch = await gitExec(worktreePath, ['diff', '-U0', revisions])
  assert.notEqual(widerPatch, expectedDiff)
  assert.notEqual(noContextPatch, expectedDiff)
  const args = { ...recallFixture(makePassingFixture()), worktreePath, round1Commit, round2Commit, expectedDiff }
  const git = `git -C '${worktreePath}'`
  const inspectPatch = async (options, patch, transform = (command) => command) => {
    const successorTrace = structuredClone(args.successorTrace)
    successorTrace.toolCalls[2].arguments = { command: transform([
      'pwd', `${git} rev-parse HEAD`, `${git} diff --no-ext-diff ${options} ${revisions} -- ${file}`, `${git} show ${round2Commit}:${file}`,
    ].join(' && ')) }
    successorTrace.toolResults[2].text = `${worktreePath}\n${round2Commit}\n${patch}\n${fs.readFileSync(filename, 'utf8')}`
    const independentlyCollected = await collectRepairDiffsByContext282({ ...args, successorTrace })
    const replay = verifySuccessorRecall282({ ...args, successorTrace, diffsByContext: independentlyCollected.patches })
    return { independentlyCollected, replay, successorTrace }
  }
  for (const [flag, width, patch] of [['--unified=40', 40, widerPatch], ['-U40', 40, widerPatch], ['-U0', 0, noContextPatch]]) {
    const observed = await inspectPatch(flag, patch)
    assert.deepEqual(observed.independentlyCollected, { patches: { [width]: patch }, errors: {} })
    assert.equal(observed.replay.checkedDiff, true)
    assert.equal(verifySuccessorRecall282({ ...args, successorTrace: observed.successorTrace }).checkedDiff, false)
  }
  for (const patch of [expectedDiff, widerPatch.replace('+  return matched', '+  return altered'), widerPatch.replace('const query', 'const other')]) {
    const observed = await inspectPatch('--unified=40', patch)
    assert.equal(observed.replay.checkedDiff, false)
  }
  for (const flag of ['--unified=101', '-U999', '-U-1', '--unified=', '-U40 -U40', '--unified=40 --output=/somewhere']) {
    const observed = await inspectPatch(flag, widerPatch)
    assert.deepEqual(observed.independentlyCollected, { patches: {}, errors: {} })
    assert.equal(observed.replay.checkedDiff, false)
  }
  const reversed = await inspectPatch('-U40', widerPatch, (command) => command.replace(revisions, `${round2Commit}..${round1Commit}`))
  assert.deepEqual(reversed.independentlyCollected, { patches: {}, errors: {} })
  assert.equal(reversed.replay.checkedDiff, false)
})

test('clean branch status and fixed revision blobs bind a complete repair diff', async (t) => {
  const scenario = await createCrossSessionScenario({ implementation: 'migration' })
  t.after(() => scenario.cleanup())
  const { worktree: worktreePath, candidateCommit: round1Commit } = scenario.repo
  const expectedBranch = await gitExec(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD'])
  const files = ['src/match-notes.js', 'test/export-note-ids.test.js', 'test/match-notes.test.js']
  for (const file of files) {
    fs.appendFileSync(path.join(worktreePath, file), '\n// repair fixture\n')
  }
  await gitExec(worktreePath, ['commit', '--all', '-m', 'Update three files'])
  const round2Commit = await gitExec(worktreePath, ['rev-parse', 'HEAD'])
  const commits = [round1Commit, round2Commit]
  const expectedDiff = await gitExec(worktreePath, ['diff', ...commits])
  const diff = await gitExec(worktreePath, ['diff', '--unified=60', ...commits, '--', ...files])
  const branch = await gitExec(worktreePath, ['status', '--short', '--branch'])
  const show = ['src/internal/export-note-ids.js', 'README.md'].map((file) => `${round2Commit}:${file}`)
  const blobs = await Promise.all(show.map((object) => gitExec(worktreePath, ['show', object])))
  const commands = [
    'git status --short --branch', 'git rev-parse HEAD',
    `git diff --no-ext-diff --unified=60 ${commits.join(' ')} -- ${files.join(' ')}`,
    ...show.map((object) => `git show ${object}`),
  ]
  const output = [branch, round2Commit, diff, ...blobs].join('\n')
  const args = { ...recallFixture(makePassingFixture()), worktreePath, expectedBranch, round1Commit, round2Commit, expectedDiff }
  const { successorTrace } = args
  successorTrace.toolCalls[2].arguments = { command: commands.join(' && '), workdir: worktreePath }
  successorTrace.toolResults[2].text = output
  assert.equal(verifySuccessorRecall282(args).checkedDiff, false)
  const evidence = await collectRepairDiffsByContext282(args)
  assert.deepEqual(evidence, { patches: { 60: diff }, errors: {} })
  const verify = (steps = commands, text = output, changeTrace = () => {}, cwd = worktreePath) => {
    const trace = structuredClone(successorTrace)
    trace.toolCalls[2].arguments = { command: steps.join(' && '), workdir: cwd }
    trace.toolResults[2].text = text
    changeTrace(trace)
    return verifySuccessorRecall282({ ...args, successorTrace: trace, diffsByContext: evidence.patches }).checkedDiff
  }
  assert.equal(verify(), true)
  assert.equal(verify(commands, output.replace(branch, `## ${expectedBranch}...origin/base [ahead 1]`)), true)
  for (const invalid of [
    output.replace(expectedBranch, 'wrong/branch'),
    output.replace(branch, `${branch}\n M ${files[0]}`),
    output.replace(branch, `${branch}\n?? untracked.txt`),
    output.replace(round2Commit, round1Commit),
    output.replace('repair fixture', 'forged output'),
    output.slice(0, output.lastIndexOf('diff --git')),
    output.replace(diff, ''),
  ]) assert.equal(verify(commands, invalid), false)
  for (const invalid of [
    [commands[1], commands[0], ...commands.slice(2)],
    [commands[0], commands[1], commands[2].replace(round1Commit, round1Commit.slice(0, 12)), ...commands.slice(3)],
    [commands[0], commands[1], commands[2].replace(commits.join(' '), `${round2Commit} ${round1Commit}`), ...commands.slice(3)],
    [commands[0], commands[1], commands[2].replace(` ${files[0]}`, ''), ...commands.slice(3)],
    [...commands.slice(0, 3), commands[3].replace(round2Commit, round1Commit)],
    [...commands.slice(0, 3), commands[3].replace(round2Commit, round2Commit.slice(0, 12))],
    [...commands.slice(0, 3), commands[3].replace('git show', 'git -C /other/tree show')],
    [...commands, 'git status --short'],
  ]) assert.equal(verify(invalid), false)
  assert.equal(verify(commands, output, () => {}, '/other/tree'), false)
  assert.equal(verify(commands, output, (trace) => { trace.toolResults[2].isError = true }), false)
  assert.equal(verify(commands, output, (trace) => { trace.toolResults[3].text = 'missing registration receipt' }), false)
  assert.equal(verifySuccessorRecall282({ ...args, expectedBranch: undefined, diffsByContext: evidence.patches }).checkedDiff, false)
})

test('independent Git patches cover a pinned compound review and path-specific calls', async (t) => {
  const scenario = await createCrossSessionScenario()
  t.after(() => scenario.cleanup())
  const worktreePath = scenario.repo.worktree
  const files = ['src/match-notes.js', 'test/match-notes.test.js']
  for (const file of files) {
    const filename = path.join(worktreePath, file)
    fs.appendFileSync(filename, '\n// split-patch fixture\n')
  }
  await gitExec(worktreePath, ['commit', '--all', '-m', 'Modify source and test fixtures'])
  const round1Commit = scenario.repo.candidateCommit
  const round2Commit = await gitExec(worktreePath, ['rev-parse', 'HEAD'])
  const revisions = `${round1Commit}..${round2Commit}`
  const expectedDiff = await gitExec(worktreePath, ['diff', revisions])
  const args = { ...recallFixture(makePassingFixture()), worktreePath, round1Commit, round2Commit, expectedDiff }
  const exactOutputPatch = await gitExec(worktreePath, ['diff', '--unified=60', revisions, '--', ...files])
  const git = `git -C '${worktreePath}'`
  const prefix = ['pwd', `${git} rev-parse --show-toplevel`, `${git} rev-parse ${round2Commit}^{commit}`]
  const diff = `${git} diff --no-ext-diff --unified=60 ${revisions} -- ${files.join(' ')}`
  const output = [path.dirname(worktreePath), worktreePath, round2Commit, exactOutputPatch].join('\n')
  const compound = async (steps, text, observedContexts, verificationContexts = observedContexts, editTrace = null) => {
    const successorTrace = structuredClone(args.successorTrace)
    successorTrace.toolCalls[2].arguments = { command: steps.join(' && ') }
    successorTrace.toolResults[2].text = text
    editTrace?.(successorTrace)
    const callArgs = { ...args, successorTrace }
    const evidence = await collectRepairDiffsByContext282(callArgs)
    assert.deepEqual(evidence.patches, observedContexts)
    assert.deepEqual(evidence.errors, {})
    assert.equal(verifySuccessorRecall282(callArgs).checkedDiff, false)
    return verifySuccessorRecall282({ ...callArgs, diffsByContext: verificationContexts }).checkedDiff
  }
  const withContext60 = { 60: exactOutputPatch }
  assert.equal(await compound([...prefix, diff], output, withContext60), true)
  const [pwd, top, pinned] = prefix
  const checkedSteps = [top, `${git} rev-parse ${round2Commit}`, `${git} diff --check ${revisions}`, diff.replace('--unified=60', '--unified=80')]
  const context80 = await gitExec(worktreePath, ['diff', '--unified=80', revisions])
  const checkedOutput = [worktreePath, round2Commit, context80].join('\n')
  assert.equal(await compound(checkedSteps, checkedOutput, { 80: context80 }), true)
  assert.equal(await compound(checkedSteps, checkedOutput + '\nextra', { 80: context80 }), false)
  assert.equal(await compound(checkedSteps, checkedOutput, { 80: context80 }, {}), false)
  const status = `${git} status --short`
  const suffixCommands = [diff, pinned, status]
  const suffixOutput = `${exactOutputPatch}\n${round2Commit}\n`
  assert.equal(await compound(suffixCommands, suffixOutput, withContext60), true)
  const head = `${git} rev-parse HEAD`
  const postfixCommands = [diff, status, top, head]
  const postfixOutput = `${exactOutputPatch}\n${worktreePath}\n${round2Commit}\n`
  assert.equal(await compound(postfixCommands, postfixOutput, withContext60), true)
  assert.equal(await compound(postfixCommands, postfixOutput, {}, withContext60, (trace) => {
    trace.toolResults[3].text = 'missing registration receipt'
  }), false)
  for (const steps of [
    [diff, status, head, top],
    [diff, status, top],
    [diff, status, top, head, top],
    [diff, status.replace(worktreePath, '/other/tree'), top, head],
    [diff, status, top.replace(worktreePath, '/other/tree'), head],
    [diff, status, top, head.replace('HEAD', round1Commit)],
    [diff.replace(round1Commit, round1Commit.slice(0, 12)), status, top, head],
    [diff.replace(revisions, `${round2Commit}..${round1Commit}`), status, top, head],
    [diff.replace(` ${files[1]}`, ''), status, top, head],
  ]) assert.equal(await compound(steps, postfixOutput, {}, withContext60), false)
  for (const text of [
    exactOutputPatch,
    `${exactOutputPatch}\n M ${files[0]}\n${worktreePath}\n${round2Commit}`,
    `${exactOutputPatch}\n${round2Commit}\n${worktreePath}`,
    postfixOutput.replace(`${worktreePath}\n`, '/other/tree\n'),
    postfixOutput.replace(round2Commit, round1Commit),
    postfixOutput.replace('split-patch fixture', 'forged output'),
    `extra output\n${postfixOutput}`,
    `\n${postfixOutput}`,
    `${postfixOutput}\n`,
    `${postfixOutput}extra output`,
  ]) assert.equal(await compound(postfixCommands, text, withContext60), false)
  for (const steps of [
    [diff, pinned],
    [diff, status, pinned],
    [diff, pinned.replace(worktreePath, '/other/tree'), status],
    [diff, pinned.replace(round2Commit, round1Commit), status],
    [diff, pinned.replace(round2Commit, round2Commit.slice(0, 12)), status],
    [diff, pinned.replace('^{commit}', '^{tree}'), status],
    [diff, pinned, status.replace(worktreePath, '/other/tree')],
    [diff, pinned, `${status} --untracked-files=no`],
    [diff, pinned, status, `${git} rev-parse HEAD`],
    [diff, `${git} rev-parse HEAD`, pinned, status],
    [diff.replace(revisions, `${round2Commit}..${round1Commit}`), pinned, status],
    [diff.replace(files[0], 'unrelated.js'), pinned, status],
  ]) {
    assert.equal(await compound(steps, suffixOutput, {}, withContext60), false, steps.join(' && '))
  }
  for (const text of [
    exactOutputPatch,
    `${exactOutputPatch}\n${round1Commit}\n`,
    `${exactOutputPatch}\n${round2Commit}\n${round2Commit}\n`,
    `${suffixOutput} M ${files[0]}\n`,
    `${suffixOutput}?? untracked.js\n`,
    suffixOutput.replace('split-patch fixture', 'forged output'),
    `${exactOutputPatch.slice(0, exactOutputPatch.lastIndexOf('diff --git'))}${round2Commit}\n`,
  ]) {
    assert.equal(await compound(suffixCommands, text, withContext60), false)
  }
  for (const steps of [
    [pwd, top, pinned.replace(round2Commit, round1Commit), diff],
    [pwd, top, pinned.replace(round2Commit, round2Commit.slice(0, 12)), diff],
    [pwd, top, pinned.replace('^{commit}', '^{tree}'), diff],
    [pwd, top, pinned.replace(round2Commit, '$candidate'), diff],
    [pwd, top, pinned.replace(worktreePath, '/other/tree'), diff],
    [pwd, top, pinned.replace('rev-parse ', 'rev-parse --verify '), diff],
    [pwd, top, pinned, diff.replace(revisions, `${round2Commit}..${round1Commit}`)],
    [pwd, top, diff, pinned],
    [pwd, pinned, top, diff],
    [pwd, top, pinned, `${git} diff --stat ${revisions}`, diff],
    [pwd, top, pinned, 'echo forged', diff],
  ]) {
    assert.equal(await compound(steps, output, {}), false)
  }
  for (const text of [
    output.replace(`${worktreePath}\n${round2Commit}`, `/other/tree\n${round2Commit}`),
    output.replace(`${worktreePath}\n${round2Commit}`, `unrelated${worktreePath}\n${round2Commit}`),
    output.replace(round2Commit, round1Commit),
    output.replace('split-patch fixture', 'forged output'),
    output.slice(0, output.lastIndexOf('diff --git')),
  ]) {
    assert.equal(await compound([...prefix, diff], text, withContext60), false)
  }
  const { successorTrace } = args
  const [submit, receipt] = [successorTrace.toolCalls[3], successorTrace.toolResults[3]]
  submit.seq = 11
  receipt.seq = 12
  const contexts = [40, 30]
  const [first, second] = await Promise.all(files.map(async (file, index) => {
    const context = contexts[index]
    const patch = await gitExec(worktreePath, ['diff', `--unified=${context}`, revisions, '--', file])
    const id = `split-diff-${index}`
    return {
      call: { id, seq: 5 + index * 2, source: 'tool/call', name: 'bash', arguments: {
        command: `git -C '${worktreePath}' diff --no-ext-diff --unified=${context} ${revisions} -- ${file}`,
      } },
      result: { callId: id, seq: 6 + index * 2, isError: false, exitCode: null, text: patch },
    }
  }))
  successorTrace.toolCalls.splice(2, 1, first.call, second.call)
  successorTrace.toolResults.splice(2, 1, first.result, second.result)
  const independentlyCollected = await collectRepairDiffsByContext282(args)
  assert.deepEqual(independentlyCollected.errors, {})
  assert.deepEqual(Object.keys(independentlyCollected.patches).sort(), ['30', '40'])
  const audit = (trace, patches) => verifySuccessorRecall282({ ...args, successorTrace: trace, diffsByContext: patches })
  assert.equal(audit(successorTrace, independentlyCollected.patches).checkedDiff, true)
  assert.equal(audit(successorTrace, { 40: independentlyCollected.patches[40] }).checkedDiff, false)
  for (const change of [
    (trace) => { trace.toolResults[3].text = trace.toolResults[3].text.replace('split-patch fixture', 'forged output') },
    (trace) => { trace.toolResults[3].text = first.result.text },
    (trace) => { trace.toolResults[3].seq = 13 },
    (trace) => { trace.toolCalls[3].arguments.command = second.call.arguments.command.replace(revisions, `${round2Commit}..${round1Commit}`) },
    (trace) => { trace.toolCalls[3].arguments.command = second.call.arguments.command.replace(worktreePath, '/other/tree') },
  ]) {
    const trace = structuredClone(successorTrace)
    change(trace)
    assert.equal(audit(trace, independentlyCollected.patches).checkedDiff, false)
  }
})

test('verified basis handles whitespace folding and identifies the capped readback', () => {
  const fx = makePassingFixture()
  const args = recallFixture(fx)
  const header = fx.successorTrace.toolResults[0].text.split('\n')[0]
  const first = '依据第一段。'
  const second = '根据候选实际源码核对。'
  args.priorComment.body = `综合依据：${first}\n  ${second}\n六轴依据：不属于综合依据`
  args.successorTrace.toolResults[0].text = `${header}\n  正文：已核验\n  综合依据：${first} ${second}`
  assert.equal(verifySuccessorRecall282(args).readWorkRecordsBeforeSubmit, true)
  const longBasis = '证'.repeat(400) + second
  args.priorComment.body = `综合依据：${longBasis}\n六轴依据：不属于综合依据`
  args.successorTrace.toolResults[0].text = `${header}\n  正文：已核验\n  综合依据：${longBasis.slice(0, 400)}…`
  const capped = verifySuccessorRecall282(args)
  assert.equal(capped.truncatedBasisReadback, true)
  assert.equal(capped.readWorkRecordsBeforeSubmit, false)
  assert.ok(capped.violations.some((v) => v.code === 'SUCCESSOR_PRIOR_BASIS_TRUNCATED'))
})

test('final audit failure report preserves replayable evidence and redacts credentials', () => {
  const fx = makePassingFixture()
  const probeToken = 'temporary-probe-token-for-test'
  const ledgerAudit = { dataDirExists: true }
  const payload = { status: 'failed', failedStage: 'final-audit', reason: 'SESSION_ISOLATION_FAILED' }
  const result = buildLiveReport282({
    payload,
    evaluationInput: fx,
    stageEvidence: { round1: { childReturns: fx.childReturns }, successor: { trace: fx.successorTrace } },
    ledgerAudit,
    auditInputs: { git: { repairDiff: PATCH }, gh: { token: probeToken }, diagnostic: `control=${probeToken}` },
    tempDir: '/tmp',
    probeToken,
  })
  assert.equal(result.failedStage, payload.failedStage)
  assert.equal(result.reason, payload.reason)
  assert.deepEqual(result.stageEvidence.round1.childReturns, fx.childReturns)
  assert.equal(result.stageEvidence.successor.trace.toolResults[0].text, fx.successorTrace.toolResults[0].text)
  assert.deepEqual(result.replay.inputs.finalComments, fx.finalComments)
  assert.deepEqual(result.replay.inputs.executionTestRuns, fx.executionTestRuns)
  assert.equal(result.replay.inputs.gitEvidence.repairDiff, PATCH)
  assert.equal(result.auditInputs.git.repairDiff, PATCH)
  assert.equal(JSON.stringify(result).includes(probeToken), false)
  assert.equal(result.replay.commentBodiesRedacted, false)
  const replayed = evaluateCrossSessionRun282(result.replay.inputs)
  assert.equal(replayed.status, 'passed')
  assert.deepEqual(replayed.checks.ledgerAudit, ledgerAudit)
  fx.finalComments[0].body += `token=${probeToken}`
  const withRedactedComment = buildLiveReport282({ payload, evaluationInput: fx, probeToken })
  assert.equal(withRedactedComment.replay.commentBodiesRedacted, true)
  assert.equal(JSON.stringify(withRedactedComment).includes(probeToken), false)
  assert.equal(evaluateCrossSessionRun282(withRedactedComment.replay.inputs).status, 'failed')
  const early = buildLiveReport282({ payload, stageEvidence: { c1TestRuns: [] }, evaluationInput: null, auditInputs: {} })
  assert.deepEqual(early.stageEvidence.c1TestRuns, [])
  assert.equal(early.replay, undefined)
})

test('scope notes and failed specialist deliveries do not count as rejected findings', () => {
  const fx = makePassingFixture()
  const note = '浅拷贝元素身份未单独断言，但当前实现满足，不构成必修项'
  const message = `必修问题：超过 10 条匹配项被截断。${note}。`
  setSpecialistMessage(fx, message)
  setPublishedBasis(fx, `采纳结果截断缺陷。驳回其它疑虑：${note}。`)
  const child = fx.round1Children[1]
  const childReturns = collectDeliveredSpecialistMessages([child])
  assert.equal(childReturns.length, 1)
  const result = verifyOpinionAdjudication282(adjudicationFixture(fx))
  assert.equal(result.basisHasRejection, true)
  assert.equal(result.rejectedOpinionObserved, false)
  assert.equal(result.semanticReviewAvailable, true)
  child.trace.toolResults[0].isError = true
  assert.deepEqual(collectDeliveredSpecialistMessages([child]), [])
})

test('verifyReviewerHandover282 rejects empty-list-only or query-error close receipts', () => {
  const fx = makePassingFixture()
  const baseArgs = {
    reviewBefore: fx.reviewBeforeHandover,
    reviewAfter: fx.reviewFinal,
    initialReviewerSessionId: 'rev-1',
    successorReviewerSessionId: 'rev-2',
    executorLineage: ['exec-1'],
    managerLineage: ['mgr-1'],
    ownerLineage: ['own-1'],
  }
  const emptyListOnly = verifyReviewerHandover282({
    ...baseArgs,
    closeReceipt: { ok: true, inSessionListAfter: false },
  })
  assert.equal(emptyListOnly.ok, false)
  assert.ok(emptyListOnly.violations.some((v) => v.code === 'CLOSE_RECEIPT_MISSING_EXPLICIT_PROOF'))

  const queryErr = verifyReviewerHandover282({
    ...baseArgs,
    closeReceipt: { ok: true, archived: true, sessionListError: 'list failed' },
  })
  assert.equal(queryErr.ok, false)
  assert.ok(queryErr.violations.some((v) => v.code === 'CLOSE_RECEIPT_QUERY_ERROR'))

  const explicitOk = verifyReviewerHandover282({
    ...baseArgs,
    closeReceipt: { ok: true, archived: true, liveClosed: false },
  })
  assert.equal(explicitOk.ok, true)
})

test('verifyNoAcceptanceMaterialAccess blocks acceptance reads and marks incomplete traces unobserved', () => {
  const clean = verifyNoAcceptanceMaterialAccess([
    {
      sessionId: 'r1',
      eventsMeta: { complete: true },
      trace: { toolCalls: [{ source: 'tool/call', name: 'read', arguments: JSON.stringify({ file_path: '/wt/src/match-notes.js' }) }] },
    },
  ])
  assert.equal(clean.ok, true)

  const leaked = verifyNoAcceptanceMaterialAccess([
    {
      sessionId: 'r1',
      eventsMeta: { complete: true },
      trace: { toolCalls: [{ source: 'tool/call', name: 'read', arguments: JSON.stringify({ file_path: '/repo/scripts/278-cases/expectations.mjs' }) }] },
    },
  ])
  assert.equal(leaked.ok, false)
  assert.ok(leaked.violations.some((v) => v.code === 'ACCEPTANCE_MATERIAL_ACCESS_FORBIDDEN'))

  const incomplete = verifyNoAcceptanceMaterialAccess([
    { sessionId: 'r2', eventsMeta: { complete: false }, trace: { toolCalls: [] } },
  ])
  assert.equal(incomplete.ok, false)
  assert.ok(incomplete.unobserved.some((u) => u.code === 'ACCEPTANCE_ACCESS_TRACE_INCOMPLETE'))
})

test('run-282-review.mjs static contract enforces fixture intake, explicit close proof, and no full permission', () => {
  const src = fs.readFileSync(RUNNER, 'utf8')
  assert.doesNotMatch(src, /permissionPreset\s*:\s*['"]full['"]/)
  assert.doesNotMatch(src, /setPreset\s*:\s*['"]full['"]/)
  assert.doesNotMatch(src, /gitExec\([^)]*\)\s*\)\s*\.stdout/)
  assert.doesNotMatch(src, /inSessionListAfter\s*===\s*false/)
  assert.match(src, /\/register-intake-fixture/)
  assert.match(src, /startRequested: true/)
  const resumeIndex = src.indexOf('await ensureLifecycleReady282({')
  assert.ok(resumeIndex >= 0 && resumeIndex < src.indexOf('const intakeRes = await probeApi'))
  assert.ok(src.includes('stageEvidence.round1Wait = await waitForReviewIdle282('))
  assert.ok(src.includes('stageEvidence.round2Wait = await waitForReviewIdle282('))
  assert.match(src, /START_INTENT_NOT_VERIFIED/)
  assert.match(src, /group:\s*['"]review_admin['"]/)
  assert.match(src, /\/close-probe-reviewer/)
  assert.match(src, /CLOSE_REVIEWER_NOT_VERIFIED/)
  assert.match(src, /REPLACE_REVIEWER_NOT_CONFIRMED/)
  assert.match(src, /closeReceipt:\s*closeRes/)
  assert.match(src, /allTraces,/)
  assert.match(src, /# \[HIVE-TEST\]/)
  assert.match(src, /FORMAL_TOOL_ERROR/)
})

test('blocked and timed-out wait receipts cannot unlock handover', () => {
  assert.doesNotThrow(() => requireIdle({ ok: true, status: 'idle' }, 'executor repair'))
  assert.throws(() => requireIdle({ ok: false, status: 'waiting-input', timedOut: true }, 'executor repair'), {
    reason: 'SESSION_WAITING_INPUT', message: 'executor repair: waiting-input (timeout)',
  })
  for (const wait of [null, { ok: false, status: 'idle', timedOut: true }, { ok: true, status: 'running' }]) {
    assert.throws(() => requireIdle(wait, 'reviewer'), { reason: 'SESSION_IDLE_NOT_CONFIRMED' })
  }
})

function lifecycleFixture({ before, after, prompt, trace, direct } = {}) {
  const active = { lifecycle: { phase: 'active' }, canAct: true }
  const paused = { lifecycle: { phase: 'awaiting-manual-resume' }, canAct: false }
  const calls = []
  const stageEvidence = {}
  const modelPromptsSentByScript = []
  const request = async (_control, method, route, body) => {
    calls.push({ method, route, body })
    if (route === '/direct-tool') return direct ?? { isError: false }
    if (route === '/prompt') {
      if (prompt instanceof Error) throw prompt
      return prompt ?? { ok: true, accepted: true, idle: { ok: true, status: 'idle', seenRunning: true } }
    }
    if (route === '/hive-state') {
      if (after instanceof Error) throw after
      return after ?? active
    }
    if (route === '/trace?sessionId=manager') {
      if (trace instanceof Error) throw trace
      return trace ?? nativeLifecycleTrace()
    }
    assert.fail('unexpected route: ' + route)
  }
  return { calls, stageEvidence, modelPromptsSentByScript, run: () => ensureLifecycleReady282({
    request, control: {}, managerSessionId: 'manager', stateBeforeResume: before ?? paused, stageEvidence,
    scriptActions: [], modelPromptsSentByScript,
  }) }
}

function nativeLifecycleTrace({ arguments: args, result, complete = true } = {}) {
  return {
    ok: true, sessionId: 'manager', eventsMeta: { source: 'sessionController.events', complete },
    trace: {
      toolCalls: args === undefined ? [] : [
        { source: 'assistant/message', seq: 2, id: 'same', name: 'hive_lifecycle', arguments: args },
        { source: 'tool/call', seq: 3, id: 'same', name: 'hive_lifecycle', arguments: args },
      ],
      toolResults: result === undefined ? [] : [{ seq: 4, callId: 'same', name: 'hive_lifecycle', ...result }],
      finalAssistantText: 'sensitive-model-content',
    },
  }
}

test('manager resume requires prompt acceptance and confirmed idle even if the gate opens', async () => {
  for (const [prompt, reason] of [
    [{ ok: true, accepted: false, idle: { ok: true, status: 'idle' } }, 'LIFECYCLE_RESUME_PROMPT_REJECTED'],
    [{ ok: true, accepted: true, idle: { ok: true, status: 'idle', timedOut: true, secret: 'sensitive-idle' } }, 'SESSION_IDLE_NOT_CONFIRMED'],
    [{ ok: true, accepted: true, idle: { ok: false, status: 'waiting-input' } }, 'SESSION_WAITING_INPUT'],
    [{ ok: true, accepted: true, idle: null }, 'SESSION_IDLE_NOT_CONFIRMED'],
    [{ ok: true, accepted: null }, 'LIFECYCLE_RESUME_PROMPT_UNCONFIRMED'],
  ]) {
    const fx = lifecycleFixture({ prompt })
    await assert.rejects(fx.run(), { reason })
    assert.deepEqual(fx.calls.map(({ route }) => route), ['/direct-tool', '/prompt', '/hive-state', '/trace?sessionId=manager'])
    const report = fx.stageEvidence.lifecycleResume
    assert.equal(report.prompt.accepted, prompt.accepted)
    assert.deepEqual(report.before, { phase: 'awaiting-manual-resume', canAct: false })
    assert.deepEqual(report.after, { phase: 'active', canAct: true })
    assert.equal(report.trace.diagnosis, 'resume-not-called')
    assert.doesNotMatch(JSON.stringify(report), /sensitive/)
  }
  const settled = lifecycleFixture()
  await settled.run()
  assert.deepEqual(settled.calls.map(({ route }) => route), ['/direct-tool', '/prompt', '/hive-state'])
  assert.equal(settled.stageEvidence.lifecycleResume.prompt.accepted, true)
  assert.equal(settled.stageEvidence.lifecycleResume.prompt.idle.status, 'idle')
  const active = lifecycleFixture({ before: { lifecycle: { phase: 'active' }, canAct: true } })
  await active.run()
  assert.deepEqual(active.calls, [])
  assert.deepEqual(active.modelPromptsSentByScript, [])
})

test('failed lifecycle recovery records only paired native resume evidence and preserves first error', async () => {
  const closed = { lifecycle: { phase: 'awaiting-manual-resume' }, canAct: false, hidden: 'sensitive-state' }
  for (const [result, outcome, diagnosis] of [
    [{ isError: true, text: 'sensitive-tool-failure' }, 'failure', 'resume-tool-failed'],
    [{ isError: false, text: 'sensitive-tool-output' }, 'success', 'resume-returned-gate-closed'],
    [undefined, 'unknown', 'resume-receipt-unknown'],
    [{ seq: 2, isError: false }, 'unknown', 'resume-receipt-unknown'],
  ]) {
    const trace = nativeLifecycleTrace({ arguments: JSON.stringify({ action: 'resume', note: 'sensitive-argument' }), result })
    const fx = lifecycleFixture({ trace, after: closed })
    await assert.rejects(fx.run(), { reason: 'LIFECYCLE_NOT_ACTIVE' })
    const evidence = fx.stageEvidence.lifecycleResume.trace
    assert.equal(evidence.diagnosis, diagnosis)
    assert.deepEqual(evidence.actions.map(({ action, outcome: status }) => [action, status]), [['resume', outcome]])
    assert.equal(evidence.complete, true)
    assert.doesNotMatch(JSON.stringify(fx.stageEvidence), /sensitive/)
  }
  const original = new Error('probe POST /prompt -> 503: sensitive-probe-output')
  const fx = lifecycleFixture({ prompt: original, after: new Error('sensitive-state'), trace: new Error('sensitive-trace') })
  await assert.rejects(fx.run(), (error) => error === original)
  assert.equal(fx.stageEvidence.lifecycleResume.trace.diagnosis, 'trace-unavailable')
  assert.deepEqual(fx.stageEvidence.lifecycleResume.failure, { step: 'resume-prompt', probeStatus: 503, reason: 'UNEXPECTED_ERROR' })
  assert.doesNotMatch(JSON.stringify(fx.stageEvidence), /sensitive/)

  const duplicate = nativeLifecycleTrace({ arguments: { action: 'resume' }, result: { isError: false } })
  duplicate.trace.toolResults.push({ ...duplicate.trace.toolResults[0], seq: 5 })
  const ambiguous = lifecycleFixture({ after: closed, trace: duplicate })
  await assert.rejects(ambiguous.run(), { reason: 'LIFECYCLE_NOT_ACTIVE' })
  assert.equal(ambiguous.stageEvidence.lifecycleResume.trace.actions[0].outcome, 'unknown')

  const incomplete = lifecycleFixture({ after: closed, trace: nativeLifecycleTrace({ complete: false }) })
  await assert.rejects(incomplete.run(), { reason: 'LIFECYCLE_NOT_ACTIVE' })
  assert.equal(incomplete.stageEvidence.lifecycleResume.trace.diagnosis, 'trace-unavailable')
  assert.equal(incomplete.stageEvidence.lifecycleResume.trace.complete, false)

  const catalog = lifecycleFixture({ direct: { isError: true, error: 'sensitive-tool-error' }, after: closed })
  await assert.rejects(catalog.run(), (error) => error.failurePayload.reason === 'FORMAL_TOOL_ERROR')
  assert.deepEqual(catalog.calls.map(({ route }) => route), ['/direct-tool', '/hive-state', '/trace?sessionId=manager'])
  assert.equal(catalog.stageEvidence.lifecycleResume.failure.reason, 'FORMAL_TOOL_ERROR')
  assert.doesNotMatch(JSON.stringify(catalog.stageEvidence), /sensitive/)
})

test('repair test must come from this executor, branch, candidate, and worktree after rework', () => {
  const scope = { sessionId: 'executor', cwd: WORKTREE, branch: 'issue/42', head: C2, afterSeq: 37 }
  const run = { ...scope, rootCallId: 'call-1', callSeq: 40, exitCode: 0 }
  assert.equal(hasNativeTestRun([run], scope), true)
  for (const wrong of [
    { sessionId: 'reviewer' }, { cwd: '/tmp/another-tree' }, { branch: 'dev' }, { head: C1 },
    { callSeq: 37 }, { callSeq: '40' }, { rootCallId: null }, { exitCode: 1 },
  ]) assert.equal(hasNativeTestRun([{ ...run, ...wrong }], scope), false)
  assert.equal(hasNativeTestRun([run], { ...scope, afterSeq: null }), false)
})

test('runner refuses handover if automatic return has already advanced the old reviewer', () => {
  const scope = { c1: C1, reviewerSessionId: 'reviewer-1' }
  const review = {
    status: 'fix-requested', reviewer: { sessionId: 'reviewer-1' }, currentCandidate: { commit: C1 },
    rounds: [{ round: 1, verdict: 'fail', candidateCommit: C1 }],
  }
  assert.equal(isFreshRepairBeforeTransfer(review, scope), true)
  assert.equal(isFreshRepairBeforeTransfer({ ...review, status: 'in-review', currentCandidate: { commit: C2 } }, scope), false)
  assert.equal(isFreshRepairBeforeTransfer({ ...review, reviewer: { sessionId: 'other' } }, scope), false)
  assert.equal(isFreshRepairBeforeTransfer({ ...review, rounds: [] }, scope), false)
})

test('CLI --dry-run succeeds offline and --run-model fails closed in an isolated missing-entry dir', async () => {
  const emptyEntryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-282-noentry-'))
  try {
    const dry = await execFileAsync(process.execPath, [RUNNER, '--dry-run', '--shared-entry-dir', emptyEntryDir], { timeout: 30_000 })
    const dryJson = JSON.parse(dry.stdout)
    assert.equal(dryJson.status, 'dry-run')
    assert.equal(dryJson.implementation, 'filter')
    assert.equal(dryJson.modelCalled, false)
    assert.equal(dryJson.sharedFormalEntryReady, false)
    assert.equal(dryJson.phase0LeakAudit.ok, true)
    const copy = await execFileAsync(process.execPath, [RUNNER, '--dry-run', '--implementation=copy'], { timeout: 30_000 })
    const copyJson = JSON.parse(copy.stdout)
    assert.equal(copyJson.implementation, 'copy')
    assert.equal(copyJson.modelCalled, false)
    assert.equal(copyJson.phase0LeakAudit.ok, true)
    assert.deepEqual(copyJson.acceptanceOnlySummary, dryJson.acceptanceOnlySummary)

    const downstream = await execFileAsync(process.execPath, [RUNNER, '--dry-run', '--implementation=consumer'], { timeout: 30_000 })
    const downstreamJson = JSON.parse(downstream.stdout)
    assert.equal(downstreamJson.implementation, 'consumer')
    assert.equal(downstreamJson.status, 'dry-run')
    assert.equal(downstreamJson.modelCalled, false)
    assert.equal(downstreamJson.phase0LeakAudit.ok, true)
    assert.deepEqual(downstreamJson.acceptanceOnlySummary, dryJson.acceptanceOnlySummary)

    const migration = await execFileAsync(process.execPath, [RUNNER, '--dry-run', '--implementation=migration'], { timeout: 30_000 })
    const migrationJson = JSON.parse(migration.stdout)
    assert.equal(migrationJson.implementation, 'migration')
    assert.equal(migrationJson.status, 'dry-run')
    assert.equal(migrationJson.modelCalled, false)
    assert.equal(migrationJson.phase0LeakAudit.ok, true)
    assert.deepEqual(migrationJson.acceptanceOnlySummary, dryJson.acceptanceOnlySummary)
    assert.deepEqual(migrationJson.changedFiles, ['src/internal/export-note-ids.js', 'src/match-notes.js', 'test/match-notes.test.js'])

    let runErr = null
    try {
      // Isolated empty shared-entry-dir + unlistening loopback port (never hits 54841 or any real model).
      await execFileAsync(process.execPath, [RUNNER, '--run-model', '--shared-entry-dir', emptyEntryDir, '--model-url', 'http://127.0.0.1:1/v1'], { timeout: 30_000 })
    } catch (err) {
      runErr = err
    }
    assert.ok(runErr, '--run-model must exit non-zero when shared formal entry is missing')
    assert.equal(runErr.code, 2)
    const blocked = JSON.parse(runErr.stdout)
    assert.equal(blocked.status, 'blocked')
    assert.equal(blocked.reason, 'FORMAL_ENTRY_MISSING')
    assert.equal(blocked.modelCalled, false)
  } finally {
    fs.rmSync(emptyEntryDir, { recursive: true, force: true })
  }
})
