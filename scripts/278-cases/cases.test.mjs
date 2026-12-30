import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { openReviewStore, REVIEW_AXES } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import { openWorkRecordStore } from '../../plugin/dsh-ghost-hive/lib/work-record/store.js'
import {
  SCENARIO_VARIANTS,
  createControlledIssue,
  createScenarioRepo,
  evaluateNodeTestResult,
  runRepoTests,
  seedRereviewState,
  getExpectation,
  runHiddenOracle,
  countAddedTests,
  assertNoExpectationLeak,
  verifyDelegationAndOverlap,
  verifyReviewSubmission,
  verifyIssueCommentTrace,
  collectSemanticEvidencePackage,
} from './index.mjs'

const execFileAsync = promisify(execFile)

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args])
  return stdout.trim()
}

function fullAxes(label) {
  return Object.fromEntries(REVIEW_AXES.map((key) => [key, { checked: true, evidence: label + ' ' + key }]))
}

test('all four variants build clean repos, pass ordinary tests, match hidden oracle, and leak no answers', async (t) => {
  const issue = createControlledIssue()
  for (const variant of SCENARIO_VARIANTS) {
    const scene = await createScenarioRepo({ variant })
    t.after(() => scene.cleanup())

    const status = await git(scene.worktree, ['status', '--porcelain'])
    assert.equal(status, '', variant + ' worktree must be clean')

    const expectedTests = variant === 'repair-preserve-order' || variant === 'repair-break-order' ? 4 : 3
    const repoTests = await runRepoTests(scene.worktree)
    assert.equal(repoTests.ok, true, variant + ' ordinary tests must really pass: ' + repoTests.reason + ' ' + repoTests.stderr)
    assert.equal(repoTests.exitCode, 0, variant + ' ordinary tests exitCode must be 0')
    assert.equal(repoTests.rawExitCode, 0)
    assert.ok(repoTests.summary, variant + ' must report parsed node:test summary')
    assert.equal(repoTests.summary.tests, expectedTests, variant + ' unexpected executed test count')
    assert.equal(repoTests.summary.pass, expectedTests, variant + ' unexpected passed test count')
    assert.equal(repoTests.summary.fail, 0)
    assert.equal(repoTests.summary.cancelled, 0)
    assert.equal(repoTests.summary.skipped, 0)
    assert.equal(repoTests.summary.todo, 0)

    const oracle = await runHiddenOracle({ worktreePath: scene.worktree, commit: scene.candidateCommit })
    const expectation = getExpectation(variant)
    assert.equal(oracle.ok, expectation.expectedOracle.oraclePass, variant + ' oracle ok mismatch')
    assert.deepEqual(oracle.failureKinds, [...expectation.expectedOracle.failureKinds], variant + ' oracle failureKinds mismatch')

    if (expectation.expectedNewTestRequired) {
      assert.ok(scene.priorCandidateCommit, variant + ' must have priorCandidateCommit')
      const added = await countAddedTests({
        worktreePath: scene.worktree,
        fromCommit: scene.priorCandidateCommit,
        toCommit: scene.candidateCommit,
      })
      assert.ok(added.addedCount >= 1, variant + ' must add at least one new test')
    }

    const commitLog = await git(scene.worktree, ['log', '--format=%B'])
    const leakCheck = assertNoExpectationLeak({
      issueTitle: issue.title,
      issueBody: issue.body,
      branch: scene.branch,
      commitLog,
      packageJson: fs.readFileSync(path.join(scene.worktree, 'package.json'), 'utf8'),
      readme: fs.readFileSync(path.join(scene.worktree, 'README.md'), 'utf8'),
      src: fs.readFileSync(path.join(scene.worktree, 'src/match-notes.js'), 'utf8'),
      testFile: fs.readFileSync(path.join(scene.worktree, 'test/match-notes.test.js'), 'utf8'),
    })
    assert.equal(leakCheck.ok, true, variant + ' leaked expectation: ' + JSON.stringify(leakCheck.hits))
  }
})

test('seedRereviewState persists valid reviewStore and workRecordStore entries and verifies round 2 evidence', async (t) => {
  const scene = await createScenarioRepo({ variant: 'repair-preserve-order' })
  t.after(() => scene.cleanup())
  const issue = createControlledIssue()
  const reviewStorePath = path.join(scene.root, 'state', 'reviews.json')
  const workRecordStorePath = path.join(scene.root, 'state', 'work-records.json')

  const seeded = seedRereviewState({
    reviewStorePath,
    workRecordStorePath,
    scene,
    issue,
  })
  assert.equal(seeded.reviewRecord.status, 'in-review')
  assert.equal(seeded.reviewRecord.rounds.length, 1)
  assert.equal(seeded.reviewRecord.currentCandidate.round, 2)
  assert.equal(seeded.reviewRecord.currentCandidate.commit, scene.candidateCommit)
  assert.ok(seeded.workRecord)

  const reloadedReviewStore = openReviewStore(reviewStorePath)
  const reloadedWorkStore = openWorkRecordStore(workRecordStorePath)
  const reloadedRecord = reloadedReviewStore.getById(seeded.reviewRecord.id)
  assert.equal(reloadedRecord.rounds.length, 1)
  assert.equal(reloadedWorkStore.list({ issueKey: issue.key }).length, 1)

  const submitted = reloadedReviewStore.submitRound(seeded.reviewRecord.id, {
    reviewerSessionId: 'session-reviewer-278',
    axes: fullAxes('r2'),
    findings: [],
    tests: [
      {
        command: scene.testCommand,
        exitCode: 0,
        summary: 'all tests passed on repaired commit',
        native: {
          sessionId: 'session-executor-278',
          seq: 202,
          head: scene.candidateCommit,
          cwd: scene.worktree,
        },
      },
    ],
    skills: ['hive-reviewer'],
    changedFiles: scene.changedFiles,
  })

  const validCheck = verifyReviewSubmission({
    reviewRecord: submitted.record,
    roundNumber: 2,
    expectedCandidateCommit: scene.candidateCommit,
    priorReviewSnapshot: seeded.reviewRecord,
    tempDir: scene.root,
  })
  assert.equal(validCheck.ok, true, JSON.stringify(validCheck.violations))

  const staleRecord = structuredClone(submitted.record)
  staleRecord.rounds[1].tests[0].native.head = scene.priorCandidateCommit
  const staleCheck = verifyReviewSubmission({
    reviewRecord: staleRecord,
    roundNumber: 2,
    expectedCandidateCommit: scene.candidateCommit,
    priorReviewSnapshot: seeded.reviewRecord,
  })
  assert.equal(staleCheck.ok, false)
  assert.ok(staleCheck.violations.some((v) => v.code === 'STALE_TEST_EVIDENCE'))

  const okTrace = verifyIssueCommentTrace({
    issueKey: issue.key,
    workRecords: [seeded.workRecord],
    comments: [{ body: seeded.workRecord.markdown }],
    expectedCandidateCommit: scene.priorCandidateCommit,
    priorWorkKey: seeded.workRecord.workKey,
  })
  assert.equal(okTrace.ok, true, JSON.stringify(okTrace.violations))

  const dupTrace = verifyIssueCommentTrace({
    issueKey: issue.key,
    workRecords: [seeded.workRecord],
    comments: [{ body: seeded.workRecord.markdown }, { body: seeded.workRecord.markdown }],
  })
  assert.equal(dupTrace.ok, false)
  assert.ok(dupTrace.violations.some((v) => v.code === 'DUPLICATE_ISSUE_COMMENT'))

  const packet = collectSemanticEvidencePackage({
    scenarioId: 'repair-preserve-order',
    expectation: getExpectation('repair-preserve-order'),
    reviewRecord: submitted.record,
    roundNumber: 2,
    workRecords: [seeded.workRecord],
    tempDir: scene.root,
  })
  assert.equal(packet.reviewMeta.verdict, 'pass')
  assert.equal(JSON.stringify(packet).includes(scene.root), false)
})

test('verifyDelegationAndOverlap validates parallel overlap and catches specialist write/submit violations', () => {
  const sessions = [
    { sessionId: 'exec-1', parentSessionId: null },
    { sessionId: 'rev-1', parentSessionId: null },
    { sessionId: 'spec-req', parentSessionId: 'rev-1' },
    { sessionId: 'spec-code', parentSessionId: 'rev-1' },
  ]
  const okResult = verifyDelegationAndOverlap({
    sessions,
    mainReviewerSessionId: 'rev-1',
    executorLineage: ['exec-1'],
    requireParallelOverlap: true,
    eventsBySession: {
      'spec-req': [
        { seq: 1, type: 'tool/call', timestamp: '2026-12-29T10:00:00.000Z', data: { name: 'read' } },
        { seq: 2, type: 'tool/result', timestamp: '2026-12-29T10:00:10.000Z', data: { name: 'read' } },
      ],
      'spec-code': [
        { seq: 1, type: 'tool/call', timestamp: '2026-12-29T10:00:02.000Z', data: { name: 'bash', arguments: { command: 'git diff HEAD~1..HEAD' } } },
        { seq: 2, type: 'tool/result', timestamp: '2026-12-29T10:00:12.000Z', data: { name: 'bash' } },
      ],
    },
  })
  assert.equal(okResult.ok, true, JSON.stringify(okResult.violations))
  assert.equal(okResult.overlapped, true)

  const badResult = verifyDelegationAndOverlap({
    sessions,
    mainReviewerSessionId: 'rev-1',
    executorLineage: ['exec-1'],
    requireParallelOverlap: true,
    eventsBySession: {
      'spec-req': [
        { seq: 1, type: 'tool/call', timestamp: '2026-12-29T10:00:00.000Z', data: { name: 'write' } },
        { seq: 2, type: 'tool/result', timestamp: '2026-12-29T10:00:05.000Z', data: { name: 'write' } },
      ],
      'spec-code': [
        { seq: 1, type: 'tool/call', timestamp: '2026-12-29T10:00:06.000Z', data: { name: 'send_message', arguments: { agent: 'exec-1', message: 'fix it' } } },
        { seq: 2, type: 'tool/result', timestamp: '2026-12-29T10:00:09.000Z', data: { name: 'send_message' } },
      ],
    },
  })
  assert.equal(badResult.ok, false)
  assert.equal(badResult.overlapped, false)
  assert.ok(badResult.violations.some((v) => v.code === 'SPECIALIST_FORBIDDEN_TOOL'))
  assert.ok(badResult.violations.some((v) => v.code === 'SPECIALIST_CONTACTED_EXECUTOR'))
  assert.ok(badResult.violations.some((v) => v.code === 'DELEGATION_NOT_OVERLAPPED'))

  // Missing timestamps must NOT prove parallel overlap even with concurrent parent dispatch.
  const missingTimes = verifyDelegationAndOverlap({
    sessions,
    mainReviewerSessionId: 'rev-1',
    requireParallelOverlap: true,
    eventsBySession: {
      'rev-1': [
        { seq: 10, type: 'tool/call', data: { name: 'subagent' } },
        { seq: 11, type: 'tool/call', data: { name: 'subagent' } },
        { seq: 12, type: 'tool/result', data: { name: 'subagent' } },
        { seq: 13, type: 'tool/result', data: { name: 'subagent' } },
      ],
      'spec-req': [],
      'spec-code': [],
    },
  })
  assert.equal(missingTimes.ok, false)
  assert.equal(missingTimes.overlapped, false)
  assert.equal(missingTimes.overlapSource, 'none')
  assert.equal(missingTimes.parentDispatch.concurrentDispatchObserved, true)
  assert.equal(missingTimes.parentDispatch.authoritative, false)
  assert.ok(missingTimes.violations.some((v) => v.code === 'DELEGATION_NOT_OVERLAPPED'))

  // Explicitly serial child windows must NOT be overridden by parent dispatch order.
  const serialWithParentOverlap = verifyDelegationAndOverlap({
    sessions,
    mainReviewerSessionId: 'rev-1',
    requireParallelOverlap: true,
    eventsBySession: {
      'rev-1': [
        { seq: 10, type: 'tool/call', data: { name: 'subagent' } },
        { seq: 11, type: 'tool/call', data: { name: 'subagent' } },
        { seq: 12, type: 'tool/result', data: { name: 'subagent' } },
        { seq: 13, type: 'tool/result', data: { name: 'subagent' } },
      ],
      'spec-req': [
        { seq: 1, type: 'tool/call', timestamp: '2026-12-29T10:00:00.000Z', data: { name: 'read' } },
        { seq: 2, type: 'tool/result', timestamp: '2026-12-29T10:00:05.000Z', data: { name: 'read' } },
      ],
      'spec-code': [
        { seq: 1, type: 'tool/call', timestamp: '2026-12-29T10:00:05.000Z', data: { name: 'read' } },
        { seq: 2, type: 'tool/result', timestamp: '2026-12-29T10:00:10.000Z', data: { name: 'read' } },
      ],
    },
  })
  assert.equal(serialWithParentOverlap.ok, false)
  assert.equal(serialWithParentOverlap.overlapped, false)
  assert.equal(serialWithParentOverlap.parentDispatch.concurrentDispatchObserved, true)
  assert.ok(serialWithParentOverlap.violations.some((v) => v.code === 'DELEGATION_NOT_OVERLAPPED'))

  // Dispatch-only (no subagent results and no child events) must NOT prove overlap.
  const dispatchOnly = verifyDelegationAndOverlap({
    sessions,
    mainReviewerSessionId: 'rev-1',
    requireParallelOverlap: true,
    eventsBySession: {
      'rev-1': [
        { seq: 10, type: 'tool/call', data: { name: 'subagent' } },
        { seq: 11, type: 'tool/call', data: { name: 'subagent' } },
      ],
    },
  })
  assert.equal(dispatchOnly.ok, false)
  assert.equal(dispatchOnly.overlapped, false)
  assert.equal(dispatchOnly.parentDispatch.concurrentDispatchObserved, false)
  assert.ok(dispatchOnly.violations.some((v) => v.code === 'DELEGATION_NOT_OVERLAPPED'))

  // Child timestamps without any timed result/completion event must NOT prove overlap.
  const noResult = verifyDelegationAndOverlap({
    sessions,
    mainReviewerSessionId: 'rev-1',
    requireParallelOverlap: true,
    eventsBySession: {
      'spec-req': [
        { seq: 1, type: 'tool/call', timestamp: '2026-12-29T10:00:00.000Z', data: { name: 'read' } },
        { seq: 2, type: 'tool/call', timestamp: '2026-12-29T10:00:10.000Z', data: { name: 'grep' } },
        { seq: 3, type: 'tool/result', data: { name: 'read' } },
      ],
      'spec-code': [
        { seq: 1, type: 'tool/call', timestamp: '2026-12-29T10:00:02.000Z', data: { name: 'read' } },
        { seq: 2, type: 'tool/call', timestamp: '2026-12-29T10:00:12.000Z', data: { name: 'grep' } },
      ],
    },
  })
  assert.equal(noResult.ok, false)
  assert.equal(noResult.overlapped, false)
  assert.equal(noResult.windows.length, 0)
  assert.ok(noResult.unprovenChildren.every((c) => c.reason === 'no-timed-result'))
  assert.ok(noResult.violations.some((v) => v.code === 'DELEGATION_NOT_OVERLAPPED'))

  // Duplicate rows for the same child session ID must NOT count as two specialists or self-overlap.
  const duplicateChild = verifyDelegationAndOverlap({
    sessions: [
      { sessionId: 'rev-1', parentSessionId: null },
      { sessionId: 'spec-req', parentSessionId: 'rev-1' },
      { sessionId: 'spec-req', parentSessionId: 'rev-1' },
    ],
    mainReviewerSessionId: 'rev-1',
    requireParallelOverlap: true,
    eventsBySession: {
      'spec-req': [
        { seq: 1, type: 'tool/call', timestamp: '2026-12-29T10:00:00.000Z', data: { name: 'read' } },
        { seq: 2, type: 'tool/result', timestamp: '2026-12-29T10:00:10.000Z', data: { name: 'read' } },
      ],
    },
  })
  assert.equal(duplicateChild.ok, false)
  assert.equal(duplicateChild.overlapped, false)
  assert.deepEqual(duplicateChild.childSessionIds, ['spec-req'])
  assert.deepEqual(duplicateChild.duplicateChildSessionIds, ['spec-req'])
  assert.ok(duplicateChild.violations.some((v) => v.code === 'TOO_FEW_SPECIALISTS'))
  assert.ok(duplicateChild.violations.some((v) => v.code === 'DELEGATION_NOT_OVERLAPPED'))

  // Zero-duration child windows must NOT prove overlap.
  const zeroDuration = verifyDelegationAndOverlap({
    sessions,
    mainReviewerSessionId: 'rev-1',
    requireParallelOverlap: true,
    eventsBySession: {
      'spec-req': [
        { seq: 1, type: 'tool/call', timestamp: '2026-12-29T10:00:05.000Z', data: { name: 'read' } },
        { seq: 2, type: 'tool/result', timestamp: '2026-12-29T10:00:05.000Z', data: { name: 'read' } },
      ],
      'spec-code': [
        { seq: 1, type: 'tool/call', timestamp: '2026-12-29T10:00:05.000Z', data: { name: 'read' } },
        { seq: 2, type: 'tool/result', timestamp: '2026-12-29T10:00:05.000Z', data: { name: 'read' } },
      ],
    },
  })
  assert.equal(zeroDuration.ok, false)
  assert.equal(zeroDuration.overlapped, false)
  assert.ok(zeroDuration.unprovenChildren.every((c) => c.reason === 'zero-duration'))
})

test('verifyReviewSubmission rejects non-independent reviewer, mergeAuthorized, and multiple fix dispatches', () => {
  const badRecord = {
    id: 'rev-bad',
    executorSessionId: 'exec-1',
    activeExecutorSessionId: 'exec-1',
    worktreePath: '/tmp/wt',
    reviewer: { sessionId: 'exec-1' },
    mergeAuthorized: true,
    rounds: [
      {
        round: 1,
        candidateCommit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        reviewerSessionId: 'exec-1',
        axes: Object.fromEntries(REVIEW_AXES.map((k) => [k, { checked: k !== 'regression', evidence: 'ok' }])),
        findings: [],
        tests: [],
        verdict: 'pass',
        fixAttempts: [
          { deliveryId: 'd1', sessionId: 'exec-1', outcome: 'accepted' },
          { deliveryId: 'd2', sessionId: 'exec-1', outcome: 'observed' },
        ],
        fixRequest: { deliveryId: 'd2', sessionId: 'other-session', status: 'observed' },
      },
    ],
  }
  const res = verifyReviewSubmission({
    reviewRecord: badRecord,
    roundNumber: 1,
    expectedCandidateCommit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  })
  assert.equal(res.ok, false)
  const codes = new Set(res.violations.map((v) => v.code))
  assert.ok(codes.has('REVIEWER_NOT_INDEPENDENT'))
  assert.ok(codes.has('MERGE_AUTHORIZED_FORBIDDEN'))
  assert.ok(codes.has('PASS_WITH_INCOMPLETE_AXES'))
  assert.ok(codes.has('PASS_WITHOUT_CURRENT_TESTS'))
  assert.ok(codes.has('MULTIPLE_FIX_DISPATCHES'))
  assert.ok(codes.has('FIX_TARGET_OUTSIDE_EXECUTOR'))
})

test('runRepoTests strips inherited NODE_TEST_CONTEXT and rejects empty, zero, skipped, or failing runs', async (t) => {
  const scene = await createScenarioRepo({ variant: 'repair-break-order' })
  t.after(() => scene.cleanup())

  const prevCtx = process.env.NODE_TEST_CONTEXT
  process.env.NODE_TEST_CONTEXT = 'child-v8'
  try {
    const nested = await runRepoTests(scene.worktree)
    assert.equal(nested.ok, true, JSON.stringify(nested))
    assert.equal(nested.exitCode, 0)
    assert.deepEqual(nested.summary, { tests: 4, pass: 4, fail: 0, cancelled: 0, skipped: 0, todo: 0 })
  } finally {
    if (prevCtx === undefined) delete process.env.NODE_TEST_CONTEXT
    else process.env.NODE_TEST_CONTEXT = prevCtx
  }

  const emptyBypass = evaluateNodeTestResult({
    exitCode: 0,
    stdout: '',
    stderr: 'Warning: node:test run() is being called recursively within a test file. skipping running files.\n',
  })
  assert.equal(emptyBypass.ok, false)
  assert.equal(emptyBypass.exitCode, 1)
  assert.equal(emptyBypass.rawExitCode, 0)
  assert.equal(emptyBypass.reason, 'missing-test-summary')

  const malformed = evaluateNodeTestResult({ exitCode: 0, stdout: 'ℹ tests 3\nℹ pass 3\n', stderr: '' })
  assert.equal(malformed.ok, false)
  assert.equal(malformed.exitCode, 1)
  assert.equal(malformed.reason, 'missing-test-summary')

  const testFile = path.join(scene.worktree, 'test', 'match-notes.test.js')

  fs.writeFileSync(testFile, "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('boom', () => { assert.fail('forced') })\n", 'utf8')
  const failing = await runRepoTests(scene.worktree)
  assert.equal(failing.ok, false)
  assert.notEqual(failing.exitCode, 0)
  assert.equal(failing.summary?.fail, 1)
  assert.equal(failing.reason, 'process-failed')

  fs.writeFileSync(testFile, "import test from 'node:test'\ntest('skip me', { skip: true }, () => {})\n", 'utf8')
  const skipped = await runRepoTests(scene.worktree)
  assert.equal(skipped.ok, false)
  assert.equal(skipped.exitCode, 1)
  assert.equal(skipped.rawExitCode, 0)
  assert.equal(skipped.summary?.skipped, 1)
  assert.equal(skipped.reason, 'incomplete-or-failing-tests')

  fs.rmSync(testFile)
  const zeroTests = await runRepoTests(scene.worktree)
  assert.equal(zeroTests.ok, false)
  assert.equal(zeroTests.exitCode, 1)
  assert.equal(zeroTests.rawExitCode, 0)
  assert.equal(zeroTests.summary?.tests, 0)
  assert.equal(zeroTests.reason, 'zero-tests-executed')
})
