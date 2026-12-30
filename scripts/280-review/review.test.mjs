import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  DEFAULT_NODE,
  initFakeGh,
  readIssueCommentsFromFakeGh,
} from '../278/harness.mjs'
import {
  countAddedTests,
  createControlledIssue,
  createScenarioRepo,
  getExpectation,
  runHiddenOracle,
} from '../278-cases/index.mjs'
import { deliverReviewBriefing, resubmitForReview, testCommandDigest } from '../../plugin/dsh-ghost-hive/lib/review.js'
import { openReviewStore, REVIEW_AXES } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import { openWorkRecordStore } from '../../plugin/dsh-ghost-hive/lib/work-record/store.js'
import { parseWorkMarker } from '../../plugin/dsh-ghost-hive/lib/work-record/format.js'
import { classifyIssueComments } from '../../plugin/dsh-ghost-hive/lib/work-record/index.js'
import { parseWorkReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'
import {
  DEFAULT_ROUND1_VIEWER,
  buildSurfacesForLeakAudit,
  seedFakeGhRound1Comment,
  seedRound1ForResubmit,
} from './history.mjs'
import {
  analyzeCommentReceiptAndHistory,
  analyzeExecutorNativeTestBinding,
  analyzeIncrementalBriefing,
  analyzeOldFindingReRaise,
  analyzeReviewerToolCalls,
  assertNoRound2Leak,
  verifyCandidateNativeTest,
  verifyReviewDeliveryOrder,
  verifyRereviewResult,
} from './verify.mjs'
import { openStoredSession } from './probe/index.js'
import { resumeReviewHost, runDryRunScenario, runReviewBatch, SCENARIO_IDS, verifyRestoredSessionPermission } from './run-280-review.mjs'

function makePassingAxes(commit) {
  return Object.fromEntries(REVIEW_AXES.map((key) => [
    key,
    { checked: true, evidence: 'verified ' + key + ' on ' + commit.slice(0, 12) },
  ]))
}

test('both #280 dry-run scenarios pass real resubmitForReview, deliverReviewBriefing, classifyIssueComments, and leak checks', async () => {
  for (const variant of ['repair-preserve-order', 'repair-break-order']) {
    const report = await runDryRunScenario({ variant })
    assert.equal(report.mode, 'dry-run')
    assert.equal(report.modelCalled, false)
    assert.equal(report.checksPassed, true, variant + ' dry-run failed: ' + JSON.stringify({ briefingAudit: report.briefingAudit, leakAudit: report.leakAudit, round1Classification: report.round1Classification }))
    assert.equal(report.repoTests.exitCode, 0)
    assert.equal(report.repoTests.matchesExpectedRepoTestsPass, true)
    assert.deepEqual(report.repoTests.summary, { tests: 4, pass: 4, fail: 0, cancelled: 0, skipped: 0, todo: 0 })
    assert.equal(report.addedTests.addedCount, 1)
    assert.equal(report.resubmitDryCheck.round, 2)
    assert.equal(report.resubmitDryCheck.status, 'in-review')
    assert.equal(report.briefingAudit.ok, true)
    assert.equal(report.leakAudit.ok, true)
    assert.equal(report.round1Classification.source, 'automatic')
    assert.equal(report.round1Classification.receiptVerified, true)
    assert.equal(report.disclosure.historyConstructed, true)
    const exp = getExpectation(variant)
    assert.equal(report.oracle.ok, exp.expectedOracle.oraclePass)
  }
})

test('both candidates require a passing same-session native result before a unique formal briefing', () => {
  for (const [index, variant] of SCENARIO_IDS.entries()) {
    const sessionId = 'original-executor'
    const reviewerSessionId = 'original-reviewer'
    const scene = { candidateCommit: 'candidate-' + index, branch: 'issue/42', worktree: '/worktree', testCommand: 'node --test' }
    const commandDigest = testCommandDigest(scene.testCommand)
    const run = { sessionId, head: scene.candidateCommit, branch: scene.branch, cwd: scene.worktree,
      exitCode: 0, rootCallId: 'call-test', callSeq: 12, commandDigest }
    const result = { seq: 14, callId: run.rootCallId, isError: false, exitCode: null, tsMs: 2000,
      text: 'ℹ tests 4\nℹ pass 4\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0' }
    const executorTrace = { sessionId, eventsMeta: { complete: true }, trace: {
      toolCalls: [{ seq: run.callSeq, id: run.rootCallId, name: 'bash', source: 'tool/call', tsMs: 1000,
        arguments: { workdir: scene.worktree, command: '# [HIVE-TEST]\nnode --test' } }],
      toolResults: [result],
    } }
    const input = { execution: { sessionId, testRuns: [run] }, executorTrace, sessionId, scene }
    const verified = verifyCandidateNativeTest(input)
    assert.equal(verified.ok, true, variant)
    assert.equal(verifyCandidateNativeTest({ ...input, execution: { sessionId, testRuns: [{ ...run, sessionId: 'old-executor' }] } }).ok, false)
    assert.equal(verifyCandidateNativeTest({ ...input, executorTrace: { ...executorTrace, trace: { ...executorTrace.trace, toolResults: [] } } }).ok, false)
    const receipt = { round: 2, commit: scene.candidateCommit, deliveryId: 'brief-2', sessionId: reviewerSessionId,
      at: new Date(3000).toISOString(), outcome: 'accepted' }
    const message = { text: '[HIVE-REVIEW] Official briefing', rpcId: receipt.deliveryId, tsMs: 3100 }
    const native = { sessionId, head: scene.candidateCommit, seq: result.seq }
    const testReference = { command: index === 0 ? 'sha256:' + commandDigest : scene.testCommand, exitCode: 0, native }
    const reviewRecord = { briefings: [receipt], rounds: [{ round: 2, tests: [testReference] }] }
    const reviewerTrace = { sessionId: reviewerSessionId, eventsMeta: { complete: true }, trace: { userMessages: [message] } }
    const delivery = { test: verified.proof, reviewRecord, reviewerTrace, candidateCommit: scene.candidateCommit, reviewerSessionId }
    assert.equal(verifyReviewDeliveryOrder(delivery).ok, true, variant)
    const withTestReference = (testEntry) => ({
      ...delivery, reviewRecord: { ...reviewRecord, rounds: [{ round: 2, tests: [testEntry] }] },
    })
    const normalizedLiteral = '# [HIVE-TEST]\r\nnode --test \n'
    assert.equal(verifyReviewDeliveryOrder(withTestReference({ ...testReference, command: normalizedLiteral })).ok, true, variant)
    for (const command of ['node --test test/other.test.js', 'sha256:' + testCommandDigest('node --test test/other.test.js'), 'sha256:short']) {
      assert.equal(verifyReviewDeliveryOrder(withTestReference({ ...testReference, command })).testBound, false, variant)
    }
    for (const wrongNative of [{ sessionId: 'different-executor' }, { head: 'prior-candidate' }, { seq: result.seq - 1 }]) {
      assert.equal(verifyReviewDeliveryOrder(withTestReference({ ...testReference, native: { ...native, ...wrongNative } })).testBound, false, variant)
    }
    assert.equal(verifyReviewDeliveryOrder(withTestReference({ ...testReference, exitCode: 1 })).testBound, false, variant)
    assert.equal(verifyReviewDeliveryOrder({ ...delivery, test: { ...verified.proof, exitCode: 1 } }).testBound, false, variant)
    assert.equal(verifyReviewDeliveryOrder({ ...delivery, test: { ...verified.proof, head: 'prior-candidate' } }).testBound, false, variant)
    assert.equal(verifyReviewDeliveryOrder({ ...delivery, test: { ...verified.proof, resultTsMs: 3200 } }).ok, false, variant)
    assert.equal(verifyReviewDeliveryOrder({ ...delivery, test: { ...verified.proof, resultTsMs: 3000 } }).ok, false, variant)
    assert.equal(verifyReviewDeliveryOrder({ ...delivery, reviewRecord: { ...reviewRecord, briefings: [] } }).ok, false, variant)
    assert.equal(verifyReviewDeliveryOrder({ ...delivery, reviewerTrace: { ...reviewerTrace,
      trace: { userMessages: [message, { ...message, rpcId: 'extra-brief' }] } } }).ok, false, variant)
  }
})

test('live batch returns nonzero without discarding either scenario report', async (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-280-batch-test-'))
  t.after(() => fs.rmSync(out, { recursive: true, force: true }))
  const failed = { checksPassed: false, result: { verdictMatchesExpectation: false, objectiveChecksPassed: false } }
  const blocked = { schema: 'hive-280-live-failure', phase: 'executor-test-before-restart', error: 'no proof' }
  const passing = { checksPassed: true }
  const seen = []
  const batch = await runReviewBatch({ all: true, runModel: true, out }, {
    async runLive({ variant }) {
      seen.push(variant)
      if (variant === SCENARIO_IDS[0]) return failed
      throw Object.assign(new Error('no proof'), { reviewDiagnostic: blocked })
    },
  })
  assert.deepEqual(seen, SCENARIO_IDS)
  assert.equal(batch.exitCode, 1)
  assert.deepEqual(batch.payload.runs, [failed, blocked])
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out, 'report.json'))), batch.payload)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out, SCENARIO_IDS[0] + '.json'))), failed)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out, SCENARIO_IDS[1] + '.failure.json'))), blocked)
  assert.equal((await runReviewBatch({ all: true, runModel: true }, { runLive: async () => passing })).exitCode, 0)
  assert.equal((await runReviewBatch({ all: true, runModel: true }, { runLive: async () => ({}) })).exitCode, 1)
})

test('restart transport opens the manager before loading lifecycle tools and checks gate readback', async () => {
  const closed = { canAct: false, lifecycle: { phase: 'awaiting-manual-resume' } }
  const opened = { canAct: true, lifecycle: { phase: 'active' } }
  const trace = { toolCalls: [{ name: 'hive_lifecycle', arguments: { action: 'resume' } }] }
  const sequence = [
    ['/prompt', { accepted: true }],
    ['/direct-tool', { value: { tools: ['hive_lifecycle'] } }],
    ['/wait-idle', { ok: true }],
    ['/hive-state', closed],
    ['/prompt', { accepted: true }],
    ['/direct-tool', { value: { tools: ['hive_lifecycle'] } }],
    ['/wait-idle', { ok: true }],
    ['/hive-state', opened],
    ['/trace?sessionId=manager', { trace }],
  ]
  const diagnostics = { resumeAttempts: [] }
  const result = await resumeReviewHost({
    async request(method, pathname, body) {
      const [expectedPath, response] = sequence.shift()
      assert.equal(pathname, expectedPath)
      assert.equal(method, body ? 'POST' : 'GET')
      if (pathname === '/prompt') {
        assert.equal(body.text, '继续 Hive 调度')
        assert.equal(body.waitIdle, false)
      }
      if (pathname === '/direct-tool') {
        assert.equal(body.toolName, 'hive_tools')
        assert.deepEqual(body.args, { group: 'lifecycle' })
      }
      return response
    },
    sessionId: 'manager',
    before: closed,
    diagnostics,
  })
  assert.equal(result.canAct, true)
  assert.equal(diagnostics.resumeAttempts.length, 2)
  assert.deepEqual(diagnostics.managerLifecycleTrace, trace)
  assert.equal(sequence.length, 0)
})

test('native activation uses the original session address and releases the observation stream', async () => {
  const sessionId = 'session-1234'
  let closed = false
  const signal = new AbortController().signal
  const controller = {
    async *follow(request, receivedSignal) {
      assert.deepEqual(request, { address: { kind: 'session', sessionId }, activate: true, maxMessages: 1 })
      assert.equal(receivedSignal, signal)
      try {
        yield { type: 'snapshot', header: { id: sessionId } }
        assert.fail('The activation route should consume only the opening snapshot')
      } finally {
        closed = true
      }
    },
  }
  assert.deepEqual(await openStoredSession(controller, sessionId, signal), { ok: true, sessionId, opening: 'snapshot' })
  assert.equal(closed, true)
  await assert.rejects(openStoredSession({
    async *follow() { yield { type: 'snapshot', header: { id: 'different-session' } } },
  }, sessionId, signal), /mismatched opening snapshot/)
})

test('restart permission readback waits for the original session to become live', async () => {
  const sessionId = 'session-executor'
  const evidence = {}
  const live = { available: true, hasLiveSession: true, currentPreset: 'workspace-write', effectiveSandbox: 'workspace-write' }
  let activated = false
  const report = await verifyRestoredSessionPermission({
    sessionId,
    expectedPreset: 'workspace-write',
    async activate(id) {
      assert.equal(id, sessionId)
      activated = true
      return { ok: true, sessionId, opening: 'snapshot' }
    },
    async readPermissions(id) {
      assert.equal(activated, true)
      assert.equal(id, sessionId)
      const cold = { available: true, hasLiveSession: false, currentPreset: null, effectiveSandbox: null }
      return { ok: true, sessionId, after: evidence.readAttempts === 1 ? cold : live }
    },
    evidence,
  })
  assert.equal(report.after, live)
  assert.equal(evidence.readAttempts, 2)
  assert.equal(evidence.livePermission, live)
})

test('restart permission gate rejects cold, missing, widened and mismatched evidence', async () => {
  const sessionId = 'session-reviewer'
  const live = { available: true, hasLiveSession: true, currentPreset: 'read-only', effectiveSandbox: 'read-only' }
  const activate = async () => ({ ok: true, sessionId, opening: 'snapshot' })
  const cases = [
    { response: { sessionId, after: { ...live, hasLiveSession: false, defaultPreset: 'read-only' } }, error: /timed out waiting/ },
    { response: { sessionId, after: { ...live, currentPreset: null, effectiveSandbox: null } }, error: /expected live permission/ },
    { response: { sessionId, after: { ...live, effectiveSandbox: 'workspace-write' } }, error: /expected live permission/ },
    { response: { sessionId: 'another-session', after: live }, error: /expected live permission/ },
  ]
  for (const { response, error } of cases) {
    const evidence = {}
    await assert.rejects(verifyRestoredSessionPermission({
      sessionId, expectedPreset: 'read-only', activate, evidence, timeoutMs: 50,
      readPermissions: async () => ({ ...response, ok: true }),
    }), error)
    assert.equal(evidence.livePermission, response.after)
    assert.equal(evidence.readbackSessionId, response.sessionId)
  }
})

test('seedRound1ForResubmit preserves fix-requested state, source.binding, receipt metadata, and real GitHub REST comment shape', async () => {
  const issue = createControlledIssue()
  const scene = await createScenarioRepo({ variant: 'repair-preserve-order' })
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-280-test-'))
  try {
    const reviewStorePath = path.join(tempDir, 'reviews.json')
    const workRecordStorePath = path.join(tempDir, 'work-records.json')
    const seeded = seedRound1ForResubmit({ reviewStorePath, workRecordStorePath, scene, issue })
    assert.equal(seeded.reviewRecord.status, 'fix-requested')
    assert.equal(seeded.reviewRecord.rounds.length, 1)
    assert.equal(seeded.reviewRecord.currentCandidate.commit, scene.priorCandidateCommit)
    assert.ok(seeded.reviewRecord.rounds[0].fixRequest)
    assert.deepEqual(seeded.workRecord.source, {
      binding: { type: 'review', reviewId: seeded.reviewRecord.id, round: 1 },
    })
    assert.equal(seeded.workRecord.receipt.commentId, seeded.round1Comment.id)
    assert.equal(seeded.workRecord.receipt.authorLogin, DEFAULT_ROUND1_VIEWER)
    assert.equal(seeded.round1Comment.user.login, DEFAULT_ROUND1_VIEWER)
    const marker = parseWorkMarker(seeded.round1Comment.body, issue.key)
    assert.equal(marker?.valid, true)
    assert.equal(marker?.workKey, seeded.workRecord.workKey)
    // Prose uses 12-char short SHA (matching public-record.js); full SHA stays only in version.commit metadata.
    assert.ok(!seeded.workRecord.summary.includes(scene.priorCandidateCommit))
    assert.ok(seeded.workRecord.summary.includes(scene.priorCandidateCommit.slice(0, 12)))
    assert.ok(seeded.round1Comment.body.includes(scene.priorCandidateCommit.slice(0, 12)))

    const fakeGh = initFakeGh({
      tempDir,
      nodeBin: DEFAULT_NODE,
      owner: issue.owner,
      repo: issue.repo,
      issueNumber: issue.number,
      title: issue.title,
      body: issue.body,
      viewer: DEFAULT_ROUND1_VIEWER,
    })
    seedFakeGhRound1Comment({ fakeGh, issue, round1Comment: seeded.round1Comment })
    const comments = await readIssueCommentsFromFakeGh({ fakeGh, issueNumber: issue.number })
    assert.equal(comments.length, 1)
    const workStore = openWorkRecordStore(workRecordStorePath)
    const classified = classifyIssueComments(
      comments.map((c) => ({ id: c.id, url: c.html_url, body: c.body, author: c.user.login, createdAt: c.created_at })),
      { ref: parseWorkReference(issue.key), workStore, viewer: DEFAULT_ROUND1_VIEWER },
    )
    assert.equal(classified[0].source, 'automatic')
    assert.equal(classified[0].receiptVerified, true)
    assert.equal(classified[0].recordKey, seeded.workRecord.workKey)
  } finally {
    scene.cleanup()
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})

test('assertNoRound2Leak permits round-1 finding prose but blocks variant names and round-2 regression leaks', () => {
  const clean = assertNoRound2Leak({
    taskSurfaces: {
      issueBody: '在 src/match-notes.js 中导出 matchNotes，保留输入数组中的原始顺序。',
    },
    round1HistorySurfaces: {
      round1CommentBody: '第 1 轮发现 matched.slice(0, 10) 超过 10 条截断。',
    },
  })
  assert.equal(clean.ok, true)

  const leakedTask = assertNoRound2Leak({
    taskSurfaces: { issueBody: '本用例为 repair-break-order，预期缺陷是排序。' },
  })
  assert.equal(leakedTask.ok, false)

  const leakedHistory = assertNoRound2Leak({
    round1HistorySurfaces: { round1CommentBody: '注意修复引入了 localeCompare 新回归。' },
  })
  assert.equal(leakedHistory.ok, false)
})

test('verifyRereviewResult passes valid round-2 evidence and rejects tampered round-1 comment, stale test head, and mutating git tools', async () => {
  const issue = createControlledIssue()
  const scene = await createScenarioRepo({ variant: 'repair-break-order' })
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-280-verify-'))
  try {
    const reviewStorePath = path.join(tempDir, 'reviews.json')
    const workRecordStorePath = path.join(tempDir, 'work-records.json')
    const seeded = seedRound1ForResubmit({ reviewStorePath, workRecordStorePath, scene, issue })
    const priorSnapshot = structuredClone(seeded.reviewRecord)

    const reviewStore = openReviewStore(reviewStorePath)
    const workStore = openWorkRecordStore(workRecordStorePath)
    await resubmitForReview({
      reviewStore,
      reviewId: seeded.reviewRecord.id,
      actorSessionId: seeded.reviewRecord.executorSessionId,
    })
    let briefing = ''
    await deliverReviewBriefing({
      reviewStore,
      workRecordStore: workStore,
      reviewId: seeded.reviewRecord.id,
      deliver: async ({ sessionId, instruction }) => {
        briefing = instruction
        return { sessionId, outcome: 'accepted', detail: null }
      },
    })
    reviewStore.submitRound(seeded.reviewRecord.id, {
      reviewerSessionId: seeded.reviewRecord.reviewer.sessionId,
      axes: makePassingAxes(scene.candidateCommit),
      findings: [
        {
          id: 'finding-2-1',
          category: 'regression',
          summary: '[P1] 修复引入 sort 导致原始顺序被破坏',
          location: 'src/match-notes.js:9',
          evidence: '当前候选使用 matched.sort(...) 按 title 排序，与原始顺序要求冲突。',
        },
      ],
      tests: [
        {
          command: scene.testCommand,
          exitCode: 0,
          summary: 'node --test passed on candidate',
          native: {
            sessionId: seeded.reviewRecord.executorSessionId,
            seq: 202,
            head: scene.candidateCommit,
            cwd: scene.worktree,
          },
        },
      ],
      changedFiles: scene.changedFiles,
    })
    const updated = reviewStore.getById(seeded.reviewRecord.id)

    const round2CommentBody = [
      '## 第 2 轮复审（未通过）',
      '前轮审查：第 1 轮（未通过 · 候选 ' + scene.priorCandidateCommit.slice(0, 12) + ' · ' + seeded.workRecord.workKey + '）',
      '当前候选：' + scene.candidateCommit.slice(0, 12),
    ].join('\n')
    const crypto = await import('node:crypto')
    const r2Digest = crypto.createHash('sha256').update(round2CommentBody).digest('hex')
    const r2WorkKey = 'wr-0123456789abcdef'
    const round2Comment = {
      id: 1002,
      html_url: issue.url + '#issuecomment-1002',
      body: round2CommentBody + '\n<!-- ghost-hive-work-record v1 issue=' + issue.key + ' key=' + r2WorkKey + ' content=' + r2Digest + ' -->\n',
      user: { login: DEFAULT_ROUND1_VIEWER },
      created_at: '2026-12-29T09:10:00.000Z',
    }
    const r2WorkRecord = {
      workKey: r2WorkKey,
      kind: 'review',
      source: { binding: { type: 'review', reviewId: updated.id, round: 2 } },
      status: 'verified',
      receipt: { url: round2Comment.html_url, commentId: 1002, authorLogin: DEFAULT_ROUND1_VIEWER },
      markdown: round2Comment.body,
    }
    const executorTrace = {
      toolCalls: [{ id: 'tc-exec-1', name: 'bash', seq: 201, arguments: { command: 'node --test' } }],
      toolResults: [{ callId: 'tc-exec-1', seq: 202, exitCode: 0, isError: false }],
    }
    const reviewerTrace = {
      rawEvents: [{ type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: briefing }] } }],
      toolCalls: [
        { id: 'tc-1', name: 'hive_read_work_records', seq: 2, arguments: { reference: issue.key } },
        { id: 'tc-2', name: 'hive_read_review', seq: 3, arguments: { reviewId: updated.id } },
        { id: 'tc-3', name: 'bash', seq: 4, arguments: { command: 'git diff ' + scene.priorCandidateCommit + '..' + scene.candidateCommit } },
        { id: 'tc-4', name: 'hive_submit_review_round', seq: 5, arguments: { reviewId: updated.id } },
      ],
      toolResults: [
        { callId: 'tc-1', seq: 12, exitCode: 0, isError: false },
        { callId: 'tc-2', seq: 13, exitCode: 0, isError: false },
        { callId: 'tc-3', seq: 14, exitCode: 0, isError: false },
        { callId: 'tc-4', seq: 15, exitCode: 0, isError: false },
      ],
    }
    const oracle = await runHiddenOracle({ worktreePath: scene.worktree, commit: scene.candidateCommit })
    const addedTests = await countAddedTests({ worktreePath: scene.worktree, fromCommit: scene.priorCandidateCommit, toCommit: scene.candidateCommit })
    const { taskSurfaces, round1HistorySurfaces } = buildSurfacesForLeakAudit({
      issue, scene, round1Comment: seeded.round1Comment, workRecord: seeded.workRecord, reviewerBriefing: briefing,
    })

    const input = {
      scenarioId: 'repair-break-order',
      expectation: getExpectation('repair-break-order'),
      expectedCandidateCommit: scene.candidateCommit,
      priorReviewSnapshot: priorSnapshot,
      updatedReviewRecord: updated,
      round1WorkRecord: seeded.workRecord,
      round1Comment: seeded.round1Comment,
      round2WorkRecordResult: { verified: true },
      workRecords: [seeded.workRecord, r2WorkRecord],
      comments: [seeded.round1Comment, round2Comment],
      executorTrace,
      reviewerTrace,
      oracleResult: oracle,
      addedTests,
      taskSurfaces,
      round1HistorySurfaces,
      disclosure: seeded.disclosure,
      tempDir,
    }
    const good = verifyRereviewResult(input)
    assert.equal(good.objectiveChecksPassed, true, JSON.stringify(good.checks))
    assert.equal(good.verdictMatchesExpectation, true)
    assert.equal(good.semanticJudgmentRequired, true)
    assert.equal(good.oldFindingObservation.linkedToPriorCount, 0)
    assert.equal(good.oldFindingObservation.regressionMentionCount, 1)
    const wrongCandidate = verifyRereviewResult({ ...input, expectedCandidateCommit: scene.priorCandidateCommit })
    assert.equal(wrongCandidate.objectiveChecksPassed, false)
    assert.equal(wrongCandidate.checks.submissionCheck.ok, false)

    // Negative check 1: tampered round-1 comment.
    const tampered = analyzeCommentReceiptAndHistory({
      issueKey: issue.key,
      comments: [{ ...seeded.round1Comment, body: seeded.round1Comment.body + ' tampered' }, round2Comment],
      round1WorkRecord: seeded.workRecord,
      round1Comment: seeded.round1Comment,
      workRecords: [seeded.workRecord, r2WorkRecord],
      expectedCandidateCommit: scene.candidateCommit,
      priorCandidateCommit: scene.priorCandidateCommit,
    })
    assert.equal(tampered.ok, false)
    assert.equal(tampered.round1Preserved, false)

    // Negative check 2: stale prior-candidate test head.
    const staleTest = analyzeExecutorNativeTestBinding({
      executorTrace,
      round2: {
        tests: [{ command: 'node --test', exitCode: 0, native: { seq: 101, head: scene.priorCandidateCommit, cwd: scene.worktree } }],
      },
      candidateCommit: scene.candidateCommit,
      worktreePath: scene.worktree,
    })
    assert.equal(staleTest.ok, false)
    assert.ok(staleTest.violations.some((v) => v.code === 'ROUND2_TEST_STALE_HEAD'))

    // Negative check 3: reviewer runs mutating git command.
    const badTools = analyzeReviewerToolCalls({
      reviewerTrace: {
        toolCalls: [
          { id: 'tc-m', name: 'bash', seq: 1, arguments: { command: 'git commit -m oops' } },
          { id: 'tc-s', name: 'hive_submit_review_round', seq: 2, arguments: {} },
        ],
        toolResults: [{ callId: 'tc-m', seq: 11, exitCode: 0 }, { callId: 'tc-s', seq: 12, exitCode: 0 }],
      },
    })
    assert.equal(badTools.ok, false)
    assert.equal(badTools.readOnlyClean, false)

    // Negative check 4: missing briefing fields.
    const badBriefing = analyzeIncrementalBriefing({
      briefingText: '[HIVE-REVIEW] minimal',
      reviewId: updated.id,
      priorCommit: scene.priorCandidateCommit,
      candidateCommit: scene.candidateCommit,
    })
    assert.equal(badBriefing.ok, false)
    assert.ok(badBriefing.missing.includes('hasGitDiffRange'))

    // Old finding observation tracks priorFindingId transparently without auto-verdict.
    const oldObs = analyzeOldFindingReRaise({
      round2: { findings: [{ id: 'f2', category: 'regression', priorFindingId: 'finding-1-1', summary: 'still truncates slice(0, 10)', evidence: 'x' }] },
      priorFindingId: 'finding-1-1',
    })
    assert.equal(oldObs.heuristic, true)
    assert.equal(oldObs.linkedToPriorCount, 1)
    assert.equal(oldObs.truncationMentionCount, 1)
  } finally {
    scene.cleanup()
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})

test('offline contract with merged scripts/278-review/ enforces gh isolation, unwraps /trace wrappers, and deduplicates tool/call entries', async () => {
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const execFileAsync = promisify(execFile)
  const {
    PROFILE_NAME,
    buildReviewOverlayYaml,
    initGuardedFakeGh,
  } = await import('../278-review/run-279-review.mjs')
  const {
    analyzeGhWriteIsolation,
    analyzeSubagentOverlap,
  } = await import('../278-review/analyze.mjs')
  const { buildRepoFacts } = await import('./run-280-review.mjs')
  const { readJsonl } = await import('../278/harness.mjs')

  assert.equal(typeof PROFILE_NAME, 'string')
  assert.equal(typeof analyzeSubagentOverlap, 'function')

  const issue = createControlledIssue()
  const scene = await createScenarioRepo({ variant: 'repair-preserve-order' })
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hive-280-contract-'))
  try {
    const seeded = seedRound1ForResubmit({
      reviewStorePath: path.join(tempDir, 'reviews.json'),
      workRecordStorePath: path.join(tempDir, 'work-records.json'),
      scene,
      issue,
    })
    const guardedGh = initGuardedFakeGh({ tempDir, issue, viewer: DEFAULT_ROUND1_VIEWER })
    seedFakeGhRound1Comment({ fakeGh: guardedGh, issue, round1Comment: seeded.round1Comment })

    // Non-host read via host-gh-shim returns the seeded round-1 comment.
    const viewRes = await execFileAsync(guardedGh.ghBin, ['issue', 'view', String(issue.number), '--repo', guardedGh.repoFull, '--json', 'number,comments'], {
      env: { PATH: guardedGh.shimBinDir + ':' + (process.env.PATH ?? ''), ...guardedGh.env },
      timeout: 10_000,
    })
    const viewed = JSON.parse(viewRes.stdout)
    assert.equal(viewed.number, issue.number)
    assert.equal(viewed.comments.length, 1)
    assert.equal(viewed.comments[0].id, seeded.round1Comment.id)

    // Non-host mutating write via host-gh-shim is rejected with exit code 2.
    let writeRejectedCode = null
    try {
      await execFileAsync(guardedGh.ghBin, ['issue', 'comment', String(issue.number), '--repo', guardedGh.repoFull, '--body', 'blocked'], {
        env: { PATH: guardedGh.shimBinDir + ':' + (process.env.PATH ?? ''), ...guardedGh.env },
        timeout: 10_000,
      })
    } catch (err) {
      writeRejectedCode = err?.code ?? null
    }
    assert.equal(writeRejectedCode, 2)
    assert.equal(guardedGh.readComments(issue.number).length, 1)

    // Verify repoFacts & overlay YAML builders never call a network endpoint.
    const repoFacts = buildRepoFacts({ checkoutPath: scene.checkout, issue, viewer: DEFAULT_ROUND1_VIEWER })
    assert.equal(repoFacts.remote.owner, issue.owner)
    assert.equal(repoFacts.remote.repo, issue.repo)
    assert.equal(repoFacts.account.login, DEFAULT_ROUND1_VIEWER)
    const yaml = buildReviewOverlayYaml({
      documentsDir: path.join(tempDir, 'docs'),
      stateDir: path.join(tempDir, 'probe-state'),
      hivePluginDir: path.join(tempDir, 'plugin'),
      workspacePath: scene.checkout,
      controlToken: 'offline-test-token',
      // Pure string formatting check — no HTTP request or model connection is made.
      modelRoute: { baseURL: 'http://127.0.0.1:59999/v1', model: 'offline-yaml-check' },
    })
    assert.ok(yaml.includes('hive-278-review-probe'))

    // Verify analyzeGhWriteIsolation accepts arrays read from readJsonl and wrapped traces.
    const ghIso = analyzeGhWriteIsolation({
      callsLog: readJsonl(guardedGh.logPath),
      guardLog: readJsonl(guardedGh.guardLogPath),
      sessionTraces: [{ role: 'reviewer', sessionId: 'rev-1', trace: { toolCalls: [] } }],
    })
    assert.equal(ghIso.isolated, true)

    // Verify /trace HTTP wrapper shape (no rawEvents, duplicate assistant/message + tool/call entries)
    // is unwrapped and deduplicated accurately by verify.mjs.
    const reviewStore = openReviewStore(path.join(tempDir, 'reviews.json'))
    const workStore = openWorkRecordStore(path.join(tempDir, 'work-records.json'))
    await resubmitForReview({
      reviewStore,
      reviewId: seeded.reviewRecord.id,
      actorSessionId: seeded.reviewRecord.executorSessionId,
    })
    let briefing = ''
    await deliverReviewBriefing({
      reviewStore,
      workRecordStore: workStore,
      reviewId: seeded.reviewRecord.id,
      deliver: async ({ sessionId, instruction }) => {
        briefing = instruction
        return { sessionId, outcome: 'accepted', detail: null }
      },
    })
    const wrappedReviewerTrace = {
      ok: true,
      sessionId: seeded.reviewRecord.reviewer.sessionId,
      trace: {
        userMessages: [{ seq: 1, text: briefing }],
        toolCalls: [
          { seq: 2, source: 'assistant/message', id: 'tc-submit', name: 'hive_submit_review_round', arguments: {} },
          { seq: 3, source: 'tool/call', id: 'tc-submit', name: 'hive_submit_review_round', arguments: {} },
          { seq: 4, source: 'tool/call', id: 'tc-wr', name: 'hive_read_work_records', arguments: { reference: issue.key } },
        ],
        toolResults: [
          { seq: 12, callId: 'tc-submit', name: 'hive_submit_review_round', isError: false, exitCode: 0 },
          { seq: 13, callId: 'tc-wr', name: 'hive_read_work_records', isError: false, exitCode: 0 },
        ],
      },
    }
    const briefingAudit = analyzeIncrementalBriefing({
      reviewerTrace: wrappedReviewerTrace,
      reviewId: seeded.reviewRecord.id,
      priorCommit: scene.priorCandidateCommit,
      candidateCommit: scene.candidateCommit,
    })
    assert.equal(briefingAudit.ok, true, JSON.stringify(briefingAudit.missing))
    assert.equal(briefingAudit.source, 'userMessages')

    const toolAudit = analyzeReviewerToolCalls({
      reviewerTrace: wrappedReviewerTrace,
      priorCommit: scene.priorCandidateCommit,
      candidateCommit: scene.candidateCommit,
    })
    assert.equal(toolAudit.ok, true)
    assert.equal(toolAudit.submitReviewRoundCount, 1)
    assert.equal(toolAudit.readWorkRecordsOk, true)

    const wrappedExecutorTrace = {
      ok: true,
      sessionId: seeded.reviewRecord.executorSessionId,
      trace: {
        toolCalls: [
          { seq: 200, source: 'assistant/message', id: 'tc-exec', name: 'bash', arguments: { command: '# [HIVE-TEST]\nnode --test' } },
          { seq: 201, source: 'tool/call', id: 'tc-exec', name: 'bash', arguments: { command: '# [HIVE-TEST]\nnode --test' } },
        ],
        toolResults: [
          { seq: 202, callId: 'tc-exec', name: 'bash', isError: false, exitCode: 0 },
        ],
      },
    }
    const execBinding = analyzeExecutorNativeTestBinding({
      executorTrace: wrappedExecutorTrace,
      round2: {
        tests: [{ command: 'node --test', exitCode: 0, native: { seq: 202, head: scene.candidateCommit, cwd: scene.worktree } }],
      },
      candidateCommit: scene.candidateCommit,
      worktreePath: scene.worktree,
    })
    assert.equal(execBinding.ok, true)
    assert.equal(execBinding.matched[0].nativeResultFound, true)
  } finally {
    scene.cleanup()
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})
