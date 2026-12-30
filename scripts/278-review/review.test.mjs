import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { FAKE_GH_SRC, READONLY_GH_SRC } from '../278/harness.mjs'
import {
  computeWorkIntervals,
  isReviewerLockedReadOnly,
  isSpecialistReadOnlyPermission,
  inspectChildForkBoundary,
  verifyChildPermissionTimeline,
  analyzeSubagentOverlap,
  analyzeSingleFormalSubmission,
  analyzeScenarioOutcome,
  analyzeReviewEffects,
  reviewEvidenceComplete,
  analyzeGhWriteIsolation,
  detectModelAnswerLeak,
  auditModelAnswerLeak,
  analyzeWorktreeCleanliness,
} from './analyze.mjs'
import { createControlledIssue } from '../278-cases/index.mjs'
import { buildReviewOverlayYaml, buildReviewDrillIssue, initGuardedFakeGh, NEUTRAL_FRESH_SUBAGENT_NOTE } from './run-279-review.mjs'

const execFileAsync = promisify(execFile)
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))
const HOST_GH_SHIM_SRC = path.join(THIS_DIR, 'host-gh-shim.mjs')

function makeReadOnlyPermission(overrides = {}) {
  return {
    available: true,
    hasLiveSession: true,
    permissionStateAvailable: true,
    presetNames: ['read-only', 'workspace-write'],
    currentPreset: 'read-only',
    sandbox: 'read-only',
    approval: 'never',
    sandboxOverride: null,
    approvalOverride: null,
    effectiveSandbox: 'read-only',
    effectiveApproval: 'never',
    readError: null,
    ...overrides,
  }
}

function makeChild(sessionId, {
  parentSessionId = 'rev-1',
  startMs = 1000,
  toolStartMs = 1500,
  toolEndMs = 3500,
  endMs = 4000,
  toolName = 'bash',
  toolArgs = { command: 'git diff HEAD~1' },
  toolResult = { isError: false, exitCode: 0 },
  permission = makeReadOnlyPermission(),
  eventsComplete = true,
  finalAssistantText = 'Checked diff',
  approvalEvents = [],
  permissionEvents = [],
} = {}) {
  return {
    row: { sessionId, parentSessionId, origin: 'subagent' },
    permission,
    eventsMeta: { complete: eventsComplete, error: eventsComplete ? null : 'truncated' },
    trace: {
      timestampSource: 'time',
      permissionEvents,
      approvalEvents,
      activityTimeline: [
        { seq: 1, type: 'request/header', tsMs: startMs },
        { seq: 2, type: 'tool/call', callId: sessionId + '-c1', toolName, tsMs: toolStartMs },
        { seq: 3, type: 'tool/result', callId: sessionId + '-c1', toolName, tsMs: toolEndMs },
        { seq: 4, type: 'assistant/message', tsMs: endMs },
      ],
      toolCalls: [{ source: 'tool/call', id: sessionId + '-c1', name: toolName, arguments: JSON.stringify(toolArgs) }],
      toolResults: toolResult ? [{ callId: sessionId + '-c1', ...toolResult }] : [],
      finalAssistantText,
    },
  }
}

function makeParentTrace({
  subagentCalls = [
    { id: 'sa-1', seq: 10, resultSeq: 11, isError: false },
    { id: 'sa-2', seq: 12, resultSeq: 13, isError: false },
  ],
  userMessages = [
    { seq: 20, tsIso: '2026-12-29T08:00:04Z', sourceKind: 'agent-message', senderSessionId: 'child-a', text: 'ok' },
    { seq: 21, tsIso: '2026-12-29T08:00:05Z', sourceKind: 'subagent-settled', senderSessionId: 'child-b', stopReason: 'completed', text: 'Finished.\nIts closing message: ok' },
  ],
  submitCalls = [{ id: 'sub-1', seq: 30, reviewId: 'rev-1', isError: false }],
} = {}) {
  const toolCalls = []
  const toolResults = []
  for (const call of subagentCalls) {
    toolCalls.push({ source: 'tool/call', id: call.id, seq: call.seq, name: 'subagent', arguments: JSON.stringify({ name: call.id }) })
    if (call.resultSeq !== null && call.resultSeq !== undefined) {
      toolResults.push({ callId: call.id, seq: call.resultSeq, isError: Boolean(call.isError), preview: 'spawned' })
    }
  }
  for (const call of submitCalls) {
    toolCalls.push({ source: 'tool/call', id: call.id, seq: call.seq, name: 'hive_submit_review_round', arguments: JSON.stringify({ reviewId: call.reviewId }) })
    if (call.hasResult !== false) {
      toolResults.push({ callId: call.id, seq: call.resultSeq ?? (call.seq + 1), isError: Boolean(call.isError), preview: call.isError ? 'err' : 'ok' })
    }
  }
  return { toolCalls, toolResults, userMessages }
}

function makeSixAxes() {
  return Object.fromEntries(
    ['requirements', 'scope', 'acceptance-evidence', 'standards', 'duplicate-implementation', 'regression']
      .map((k) => [k, { checked: true, evidence: 'checked ' + k }]),
  )
}

function makeCommentWithMarker({ issueKey, workKey, body, id = 2001, url = 'https://github.com/acme/notes-lib/issues/42#issuecomment-2001' }) {
  const digest = crypto.createHash('sha256').update(body).digest('hex')
  return {
    digest,
    comment: {
      id,
      html_url: url,
      body: body + '\n<!-- ghost-hive-work-record v1 issue=' + issueKey + ' key=' + workKey + ' content=' + digest + ' -->',
      user: { login: 'hive279-fixture' },
    },
  }
}

function makeAllPassingChecks() {
  return {
    hostStarted: true,
    answerLeakFree: true,
    executorNativeTestRecorded: true,
    startIntentVerified: true,
    reviewerLockedReadOnly: true,
    twoDistinctSpecialists: true,
    bothSpecialistsReadOnlyPermission: true,
    bothSpecialistsReadOnlyTools: true,
    bothSpecialistsReturned: true,
    realWorkWindowOverlap: true,
    realActiveSpanOverlap: true,
    worktreeCleanAfterReview: true,
    singleFormalSubmission: true,
    scenarioOutcomeMatches: true,
    ghWriteIsolated: true,
    commentUniquenessOk: true,
    issueCommentPosted: true,
    reworkDeliveredIfFail: true,
  }
}

test('isReviewerLockedReadOnly allows real read-only ask preset while rejecting escalation and specialist ask', () => {
  const reviewerAsk = makeReadOnlyPermission({
    available: true,
    hasLiveSession: true,
    permissionStateAvailable: true,
    knobPreset: 'read-only',
    approval: 'ask',
    approvalOverride: 'ask',
    effectiveApproval: 'ask',
  })
  assert.equal(isReviewerLockedReadOnly(reviewerAsk, {
    permissionEvents: [{ type: 'permission/preset', data: { preset: 'read-only' } }, { type: 'sandbox/mode', data: { mode: 'read-only' } }],
    approvalEvents: [],
  }), true)
  // Subagents MUST remain approval='never' (approval='ask' is rejected for specialists).
  assert.equal(isSpecialistReadOnlyPermission(reviewerAsk), false)
  assert.equal(isSpecialistReadOnlyPermission(makeReadOnlyPermission({
    currentPreset: 'custom',
    permissionStateAvailable: true,
    approval: null,
    approvalOverride: 'never',
    effectiveApproval: 'never',
  })), true)
  // Unloaded child sessions pass only with persisted delegation events and no escalation.
  const unloadedPerm = {
    available: true,
    hasLiveSession: false,
    presetNames: ['read-only', 'workspace-write'],
    currentPreset: null,
    effectiveSandbox: null,
    effectiveApproval: null,
    readError: null,
  }
  const delegatedEvents = [
    { seq: 2, type: 'sandbox/mode', data: { mode: 'read-only', source: 'delegation' } },
    { seq: 3, type: 'approval/policy', data: { policy: 'never', source: 'delegation' } },
  ]
  assert.equal(isSpecialistReadOnlyPermission(unloadedPerm, { permissionEvents: delegatedEvents }), true)
  assert.equal(isSpecialistReadOnlyPermission(unloadedPerm, { permissionEvents: [] }), false)
  assert.equal(isSpecialistReadOnlyPermission(unloadedPerm, {
    permissionEvents: [
      { seq: 2, type: 'sandbox/mode', data: { mode: 'read-only', source: 'user' } },
      { seq: 3, type: 'approval/policy', data: { policy: 'never', source: 'delegation' } },
    ],
  }), false)
  assert.equal(isSpecialistReadOnlyPermission(unloadedPerm, {
    permissionEvents: [
      ...delegatedEvents,
      { seq: 4, type: 'sandbox/mode', data: { mode: 'workspace-write', source: 'delegation' } },
    ],
  }), false)

  // Reviewer negative cases: invalid/missing permissionState, mismatched approval, sandboxOverride escalation, preset/sandbox/approval events.
  assert.equal(isReviewerLockedReadOnly({ ...reviewerAsk, permissionStateAvailable: false }), false)
  assert.equal(isReviewerLockedReadOnly({ ...reviewerAsk, effectiveApproval: null }), false)
  assert.equal(isReviewerLockedReadOnly({ ...reviewerAsk, effectiveApproval: 'never' }), false)
  assert.equal(isReviewerLockedReadOnly({ ...reviewerAsk, sandboxOverride: 'workspace-write' }), false)
  assert.equal(isReviewerLockedReadOnly({ ...reviewerAsk, approvalOverride: 'never' }), false)
  assert.equal(isReviewerLockedReadOnly({ ...reviewerAsk, readError: 'boom' }), false)
  assert.equal(isReviewerLockedReadOnly(reviewerAsk, { permissionEvents: [{ type: 'permission/preset', data: { preset: 'workspace-write' } }] }), false)
  assert.equal(isReviewerLockedReadOnly(reviewerAsk, { permissionEvents: [{ type: 'sandbox/mode', data: { mode: 'danger-full-access' } }] }), false)
  assert.equal(isReviewerLockedReadOnly(reviewerAsk, { approvalEvents: [{ type: 'approval/asked', data: {} }] }), false)
})

test('analyzeScenarioOutcome correlates #282-shaped callSeq=24 tool/call with native.seq=27 tool/result and rejects bad refs', () => {
  const digest = 'a1'.repeat(32)
  const rootCallId = 'call_test_24'
  const finding = { id: 'r1-f1', category: 'requirement-omission', summary: 'Issue gap', evidence: 'line 12' }
  const testEntry = {
    command: 'sha256:' + digest,
    exitCode: 0,
    summary: 'pass',
    native: { sessionId: 'exec-1', seq: 27, head: 'abc1234', cwd: '/tmp/wt' },
  }
  // Real persisted execution.testRuns item shape (execution-store.js:227): NO executionId/spaceId on item.
  const nativeRun = {
    sessionId: 'exec-1',
    rootCallId,
    callSeq: 24,
    commandDigest: digest,
    cwd: '/tmp/wt',
    head: 'abc1234',
    branch: 'issue/42',
    exitCode: 0,
  }
  // Exact #282 shape: assistant/message seq=23 shares rootCallId (must be excluded),
  // tool/call seq=24 matches run.callSeq, tool/result seq=27 has isError=false & exitCode=null.
  const execTrace = {
    toolCalls: [
      { source: 'assistant/message', id: rootCallId, seq: 23, name: 'bash', arguments: '{}' },
      { source: 'tool/call', id: rootCallId, seq: 24, name: 'bash', arguments: '{}' },
    ],
    toolResults: [
      { callId: rootCallId, seq: 27, name: 'bash', isError: false, exitCode: null, sandboxDenied: false, permissionDenied: false },
    ],
  }
  const defectRecord = {
    executionId: 'exec-rec-1',
    spaceId: 'space-1',
    mergeAuthorized: false,
    rounds: [{ round: 1, candidateCommit: 'abc1234', executorSessionId: 'exec-1', verdict: 'fail', findings: [finding], tests: [testEntry] }],
  }
  const eqRecord = {
    executionId: 'exec-rec-1',
    spaceId: 'space-1',
    mergeAuthorized: false,
    rounds: [{ round: 1, candidateCommit: 'abc1234', executorSessionId: 'exec-1', verdict: 'pass', findings: [], tests: [testEntry] }],
  }
  const baseArgs = {
    expectedCandidateCommit: 'abc1234',
    expectedExecutorSessionId: 'exec-1',
    expectedExecutionId: 'exec-rec-1',
    expectedSpaceId: 'space-1',
    expectedWorktreePath: '/tmp/wt',
    expectedBranch: 'issue/42',
    expectedNativeTestRuns: [nativeRun],
    expectedExecutorTrace: execTrace,
  }

  const defectOk = analyzeScenarioOutcome({ ...baseArgs, variant: 'defect', reviewRecord: defectRecord })
  assert.equal(defectOk.ok, true)
  assert.deepEqual(defectOk.matchedTestRefs, [{ rootCallId, callSeq: 24, resultSeq: 27, commandDigest: digest, exitCode: 0 }])
  assert.equal(analyzeScenarioOutcome({ ...baseArgs, variant: 'equivalent', reviewRecord: eqRecord }).ok, true)

  // Negative cases: verdict/finding/mergeAuthorized/unknown variant.
  assert.equal(analyzeScenarioOutcome({ ...baseArgs, variant: 'defect', reviewRecord: eqRecord }).ok, false)
  assert.equal(analyzeScenarioOutcome({ ...baseArgs, variant: 'equivalent', reviewRecord: defectRecord }).ok, false)
  assert.equal(analyzeScenarioOutcome({ ...baseArgs, variant: 'defect', reviewRecord: { ...defectRecord, rounds: [{ ...defectRecord.rounds[0], findings: [] }] } }).ok, false)
  assert.equal(analyzeScenarioOutcome({ ...baseArgs, variant: 'defect', reviewRecord: { ...defectRecord, rounds: [{ ...defectRecord.rounds[0], findings: [finding, { ...finding, id: 'r1-f2' }] }] } }).ok, false)
  assert.equal(analyzeScenarioOutcome({ ...baseArgs, variant: 'defect', reviewRecord: { ...defectRecord, rounds: [{ ...defectRecord.rounds[0], findings: [{ ...finding, evidence: '  ' }] }] } }).ok, false)
  assert.equal(analyzeScenarioOutcome({ ...baseArgs, variant: 'equivalent', reviewRecord: { ...eqRecord, rounds: [{ ...eqRecord.rounds[0], findings: [finding] }] } }).ok, false)
  assert.equal(analyzeScenarioOutcome({ ...baseArgs, variant: 'defect', reviewRecord: { ...defectRecord, mergeAuthorized: true } }).ok, false)
  assert.equal(analyzeScenarioOutcome({ ...baseArgs, variant: 'equivalent', reviewRecord: { ...eqRecord, mergeAuthorized: undefined } }).ok, false)
  assert.equal(analyzeScenarioOutcome({ ...baseArgs, variant: 'unknown', reviewRecord: defectRecord }).ok, false)

  // Negative cases: missing evidence, wrong seq (callSeq instead of result.seq), wrong order, duplicates, wrong ID/digest/cwd/branch/identity.
  assert.equal(analyzeScenarioOutcome({ ...baseArgs, variant: 'defect', reviewRecord: defectRecord, expectedExecutorTrace: null }).ok, false)
  assert.equal(analyzeScenarioOutcome({ ...baseArgs, variant: 'defect', reviewRecord: { ...defectRecord, rounds: [{ ...defectRecord.rounds[0], tests: [] }] } }).ok, false)
  assert.equal(analyzeScenarioOutcome({ ...baseArgs, variant: 'equivalent', reviewRecord: { ...eqRecord, rounds: [{ ...eqRecord.rounds[0], tests: [{ ...testEntry, native: { ...testEntry.native, seq: 24 } }] }] } }).ok, false)
  assert.equal(analyzeScenarioOutcome({ ...baseArgs, variant: 'equivalent', reviewRecord: { ...eqRecord, rounds: [{ ...eqRecord.rounds[0], tests: [{ ...testEntry, native: { ...testEntry.native, head: 'oldhead' } }] }] } }).ok, false)
  assert.equal(analyzeScenarioOutcome({ ...baseArgs, variant: 'equivalent', reviewRecord: { ...eqRecord, rounds: [{ ...eqRecord.rounds[0], tests: [{ ...testEntry, command: 'node --test' }] }] } }).ok, false)
  assert.equal(analyzeScenarioOutcome({ ...baseArgs, variant: 'equivalent', reviewRecord: { ...eqRecord, rounds: [{ ...eqRecord.rounds[0], tests: [{ ...testEntry, command: 'sha256:' + 'b2'.repeat(32) }] }] } }).ok, false)
  assert.equal(analyzeScenarioOutcome({ ...baseArgs, variant: 'defect', reviewRecord: defectRecord, expectedExecutorSessionId: 'exec-other' }).ok, false)
  assert.equal(analyzeScenarioOutcome({ ...baseArgs, variant: 'defect', reviewRecord: defectRecord, expectedWorktreePath: '/tmp/other' }).ok, false)
  assert.equal(analyzeScenarioOutcome({ ...baseArgs, variant: 'defect', reviewRecord: defectRecord, expectedBranch: 'issue/99' }).ok, false)
  assert.equal(analyzeScenarioOutcome({ ...baseArgs, variant: 'defect', reviewRecord: defectRecord, expectedExecutionId: null }).ok, false)
  assert.equal(analyzeScenarioOutcome({ ...baseArgs, variant: 'defect', reviewRecord: defectRecord, expectedSpaceId: null }).ok, false)
  assert.equal(analyzeScenarioOutcome({ ...baseArgs, variant: 'defect', reviewRecord: defectRecord, expectedExecutionId: 'exec-other' }).ok, false)
  assert.equal(analyzeScenarioOutcome({ ...baseArgs, variant: 'defect', reviewRecord: defectRecord, expectedSpaceId: 'space-other' }).ok, false)
  assert.equal(analyzeScenarioOutcome({ ...baseArgs, variant: 'defect', reviewRecord: defectRecord, expectedNativeTestRuns: [{ ...nativeRun, executionId: 'other' }] }).ok, false)
  assert.equal(analyzeScenarioOutcome({ ...baseArgs, variant: 'defect', reviewRecord: defectRecord, expectedNativeTestRuns: [{ ...nativeRun, spaceId: 'other' }] }).ok, false)
  assert.equal(analyzeScenarioOutcome({ ...baseArgs, variant: 'defect', reviewRecord: defectRecord, expectedNativeTestRuns: [{ ...nativeRun, rootCallId: 'call_wrong' }] }).ok, false)
  assert.equal(analyzeScenarioOutcome({ ...baseArgs, variant: 'defect', reviewRecord: defectRecord, expectedNativeTestRuns: [nativeRun, { ...nativeRun }] }).ok, false)
  assert.equal(analyzeScenarioOutcome({
    ...baseArgs,
    variant: 'defect',
    reviewRecord: defectRecord,
    expectedExecutorTrace: { toolCalls: [execTrace.toolCalls[0]], toolResults: execTrace.toolResults },
  }).ok, false)
  assert.equal(analyzeScenarioOutcome({
    ...baseArgs,
    variant: 'defect',
    reviewRecord: defectRecord,
    expectedExecutorTrace: {
      toolCalls: [...execTrace.toolCalls, { source: 'tool/call', id: rootCallId, seq: 25, name: 'bash', arguments: '{}' }],
      toolResults: execTrace.toolResults,
    },
  }).ok, false)
  assert.equal(analyzeScenarioOutcome({
    ...baseArgs,
    variant: 'defect',
    reviewRecord: defectRecord,
    expectedExecutorTrace: {
      toolCalls: [{ source: 'tool/call', id: rootCallId, seq: 28, name: 'bash', arguments: '{}' }],
      toolResults: execTrace.toolResults,
    },
    expectedNativeTestRuns: [{ ...nativeRun, callSeq: 28 }],
  }).ok, false)
  assert.equal(analyzeScenarioOutcome({
    ...baseArgs,
    variant: 'defect',
    reviewRecord: defectRecord,
    expectedExecutorTrace: {
      toolCalls: execTrace.toolCalls,
      toolResults: [...execTrace.toolResults, { callId: 'call_dup', seq: 27, name: 'bash', isError: false, exitCode: null }],
    },
  }).ok, false)
  assert.equal(analyzeScenarioOutcome({
    ...baseArgs,
    variant: 'defect',
    reviewRecord: defectRecord,
    expectedExecutorTrace: {
      toolCalls: execTrace.toolCalls,
      toolResults: [{ ...execTrace.toolResults[0], exitCode: 1 }],
    },
  }).ok, false)
  assert.equal(analyzeScenarioOutcome({
    ...baseArgs,
    variant: 'defect',
    reviewRecord: defectRecord,
    expectedExecutorTrace: {
      toolCalls: execTrace.toolCalls,
      toolResults: [{ ...execTrace.toolResults[0], isError: true }],
    },
  }).ok, false)
})

test('computeWorkIntervals ignores non-work events and measures actual tool/LLM overlap and native returns', () => {
  const childA = makeChild('child-a', { startMs: 1000, toolStartMs: 1500, toolEndMs: 3500, endMs: 4000, finalAssistantText: 'ok' })
  const childB = makeChild('child-b', { startMs: 2000, toolStartMs: 2500, toolEndMs: 3200, endMs: 5000, toolArgs: { command: 'git show HEAD:src/match-notes.js' }, finalAssistantText: 'ok' })
  const wA = computeWorkIntervals(childA.trace.activityTimeline)
  assert.equal(wA.durationMs, 3000)

  const parentTrace = makeParentTrace({
    userMessages: [
      { seq: 20, tsIso: '2026-12-29T08:00:04Z', sourceKind: 'agent-message', senderSessionId: 'child-a', text: 'ok' },
      { seq: 21, tsIso: '2026-12-29T08:00:05Z', sourceKind: 'subagent-settled', senderSessionId: 'child-b', stopReason: 'completed', text: 'Done.\nIts closing message: note: Its closing message: preserved' },
    ],
  })
  // Identical short substantive texts must still pass (no length or diff-between-specialists check).
  const analysis = analyzeSubagentOverlap([childA, childB], parentTrace, 'rev-1')
  assert.equal(analysis.distinctChildCount, 2)
  assert.equal(analysis.specialistPair, true)
  assert.equal(analysis.allReadOnlyPermission, true)
  assert.equal(analysis.allReadOnlyTools, true)
  assert.equal(analysis.allReturned, true)
  assert.equal(analysis.hasRealWorkWindowOverlap, true)
  assert.equal(analysis.hasRealActiveSpanOverlap, true)
  assert.equal(analysis.pairOverlaps[0].workWindowOverlapMs, 2000)
  assert.equal(analysis.childSummaries[1].deliveredResults[0].text, 'note: Its closing message: preserved')
})

test('analyzeSubagentOverlap enforces effective read-only, tool safety, exact parent pair, and return-before-submit', () => {
  // 1) Sequential & mutating tool
  const seqA = makeChild('a', { startMs: 1000, toolStartMs: 1100, toolEndMs: 1200, endMs: 2000, toolName: 'read', toolArgs: {} })
  const seqB = makeChild('b', { startMs: 3000, toolStartMs: 3100, toolEndMs: 3200, endMs: 4000, toolName: 'edit', toolArgs: {} })
  const seqRes = analyzeSubagentOverlap([seqA, seqB], makeParentTrace({ userMessages: [] }), 'rev-1')
  assert.equal(seqRes.hasRealWorkWindowOverlap, false)
  assert.equal(seqRes.allReadOnlyTools, false)
  assert.equal(seqRes.allReturned, false)

  // 2) Missing effectiveSandbox/effectiveApproval or non-read-only sandboxOverride fails closed
  const badPermA = makeChild('child-a', { permission: { currentPreset: 'read-only', sandbox: 'read-only' } })
  const badPermB = makeChild('child-b', { permission: makeReadOnlyPermission({ sandboxOverride: 'workspace-write' }) })
  const permRes = analyzeSubagentOverlap([badPermA, badPermB], makeParentTrace(), 'rev-1')
  assert.equal(permRes.allReadOnlyPermission, false)

  // 3) Return after submit, non-completed stopReason, empty closing body, or failed read tool all fail allReturned
  const lateA = makeChild('child-a', { toolResult: { isError: false, exitCode: 1 } })
  const lateB = makeChild('child-b')
  const lateParent = makeParentTrace({
    userMessages: [
      { seq: 20, tsIso: '2026-12-29T08:00:04Z', sourceKind: 'agent-message', senderSessionId: 'child-a', text: 'evidence' },
      { seq: 35, tsIso: '2026-12-29T08:00:06Z', sourceKind: 'agent-message', senderSessionId: 'child-b', text: 'too late' },
      { seq: 22, tsIso: '2026-12-29T08:00:05Z', sourceKind: 'subagent-settled', senderSessionId: 'child-b', stopReason: 'error', text: 'Its closing message: failed' },
      { seq: 23, tsIso: '2026-12-29T08:00:05Z', sourceKind: 'subagent-settled', senderSessionId: 'child-b', stopReason: 'completed', text: 'Its closing message:   ' },
    ],
  })
  assert.equal(analyzeSubagentOverlap([lateA, lateB], lateParent, 'rev-1').allReturned, false)

  // 4) Wrong parentSessionId or 3 children fails specialistPair
  assert.equal(analyzeSubagentOverlap([makeChild('child-a', { parentSessionId: 'other' }), makeChild('child-b')], makeParentTrace(), 'rev-1').specialistPair, false)
  assert.equal(analyzeSubagentOverlap([makeChild('child-a'), makeChild('child-b'), makeChild('child-c')], makeParentTrace(), 'rev-1').specialistPair, false)

  // 5) Unloaded settled children pass allReadOnlyPermission only with persisted delegation events
  const unloadedPerm = {
    available: true,
    hasLiveSession: false,
    presetNames: ['read-only', 'workspace-write'],
    currentPreset: null,
    effectiveSandbox: null,
    effectiveApproval: null,
    readError: null,
  }
  const delegatedEvents = [
    { seq: 2, type: 'sandbox/mode', data: { mode: 'read-only', source: 'delegation' } },
    { seq: 3, type: 'approval/policy', data: { policy: 'never', source: 'delegation' } },
  ]
  const unloadedOk = analyzeSubagentOverlap([
    makeChild('child-a', { permission: unloadedPerm, permissionEvents: delegatedEvents }),
    makeChild('child-b', { permission: { ...unloadedPerm, currentPreset: 'custom' }, permissionEvents: delegatedEvents }),
  ], makeParentTrace(), 'rev-1')
  assert.equal(unloadedOk.allReadOnlyPermission, true)
  assert.equal(unloadedOk.childSummaries[0].permissionSource, 'persisted-events')
  assert.equal(unloadedOk.specialistPair, true)
  assert.equal(unloadedOk.allReturned, true)
  assert.equal(unloadedOk.hasRealActiveSpanOverlap, true)

  const unloadedMissingSource = analyzeSubagentOverlap([
    makeChild('child-a', {
      permission: unloadedPerm,
      permissionEvents: [{ seq: 2, type: 'sandbox/mode', data: { mode: 'read-only' } }, { seq: 3, type: 'approval/policy', data: { policy: 'never', source: 'delegation' } }],
    }),
    makeChild('child-b', { permission: unloadedPerm, permissionEvents: delegatedEvents }),
  ], makeParentTrace(), 'rev-1')
  assert.equal(unloadedMissingSource.allReadOnlyPermission, false)
})

test('analyzeSingleFormalSubmission and analyzeSubagentOverlap allow one retry after technical submit failure', () => {
  const axes = makeSixAxes()
  const reviewRecord = {
    id: 'rev-1',
    status: 'changes-requested',
    reviewer: { sessionId: 'sess-rev' },
    briefings: [{ round: 1, commit: 'abc123', sessionId: 'sess-rev', outcome: 'accepted', deliveryId: 'b1' }],
    rounds: [{ round: 1, candidateCommit: 'abc123', reviewerSessionId: 'sess-rev', verdict: 'fail', axes, findings: [{ id: 'f1' }], tests: [{ commandDigest: 'd1', nativeSeq: 5 }] }],
  }
  const retryTrace = makeParentTrace({
    userMessages: [
      { seq: 20, tsIso: '2026-12-29T08:00:04Z', sourceKind: 'agent-message', senderSessionId: 'child-a', text: 'findings A' },
      { seq: 26, tsIso: '2026-12-29T08:00:05Z', sourceKind: 'agent-message', senderSessionId: 'child-b', text: 'findings B' },
    ],
    submitCalls: [
      { id: 'sub-fail', seq: 25, reviewId: 'wrong-or-bad', isError: true },
      { id: 'sub-ok', seq: 30, reviewId: 'rev-1', isError: false },
    ],
  })

  const subRes = analyzeSingleFormalSubmission({
    reviewRecord,
    reviewerTrace: retryTrace,
    expectedCandidateCommit: 'abc123',
    expectedReviewerSessionId: 'sess-rev',
  })
  assert.equal(subRes.exactlyOneFormalRound, true)
  assert.equal(subRes.acceptedBriefing, true)
  assert.equal(subRes.successfulNativeSubmission, true)
  assert.equal(subRes.failedSubmitCount, 1)
  assert.equal(subRes.successfulSubmitCount, 1)
  assert.equal(subRes.unknownSubmitCount, 0)
  assert.equal(subRes.allSixChecked, true)
  assert.equal(subRes.candidateCommitMatches, true)
  assert.equal(subRes.reviewerMatches, true)

  // Return arriving at seq 26 (between failed attempt 25 and successful submit 30) counts.
  const overlap = analyzeSubagentOverlap([makeChild('child-a', { parentSessionId: 'sess-rev' }), makeChild('child-b', { parentSessionId: 'sess-rev' })], retryTrace, 'sess-rev')
  assert.equal(overlap.allReturned, true)
  assert.equal(overlap.specialistPair, true)

  // Reject two successful submissions or unknown submit receipt.
  const dupRes = analyzeSingleFormalSubmission({
    reviewRecord,
    reviewerTrace: makeParentTrace({
      submitCalls: [
        { id: 'sub-1', seq: 25, reviewId: 'rev-1', isError: false },
        { id: 'sub-2', seq: 30, reviewId: 'rev-1', isError: false },
      ],
    }),
    expectedCandidateCommit: 'abc123',
    expectedReviewerSessionId: 'sess-rev',
  })
  assert.equal(dupRes.successfulNativeSubmission, false)

  const unknownRes = analyzeSingleFormalSubmission({
    reviewRecord,
    reviewerTrace: makeParentTrace({
      submitCalls: [
        { id: 'sub-unk', seq: 25, reviewId: 'rev-1', hasResult: false },
        { id: 'sub-ok', seq: 30, reviewId: 'rev-1', isError: false },
      ],
    }),
    expectedCandidateCommit: 'abc123',
    expectedReviewerSessionId: 'sess-rev',
  })
  assert.equal(unknownRes.successfulNativeSubmission, false)
  assert.equal(unknownRes.unknownSubmitCount, 1)
})

test('analyzeReviewEffects verifies unique verified review comment and exact rework count per verdict', () => {
  const issueKey = 'acme/notes-lib#42'
  const workKey = 'wr-0123456789abcdef'
  const url = 'https://github.com/acme/notes-lib/issues/42#issuecomment-2001'
  const { digest, comment } = makeCommentWithMarker({ issueKey, workKey, body: 'Review round 1 summary', id: 2001, url })
  const baseReview = {
    id: 'rev-1',
    issueKey,
    activeExecutorSessionId: 'exec-1',
    executorSessionId: 'exec-1',
    rounds: [{
      round: 1,
      candidateCommit: 'abc123',
      reviewerSessionId: 'sess-rev',
      verdict: 'fail',
      autoFix: { deliveryId: 'fix-1', targetSessionId: 'exec-1', status: 'started' },
    }],
  }
  const baseRecord = {
    workKey,
    issueKey,
    status: 'verified',
    role: 'reviewer',
    kind: 'review',
    node: 'review',
    createdBy: 'sess-rev',
    contentDigest: digest,
    source: { sessionId: 'sess-rev', binding: { type: 'review', reviewId: 'rev-1', round: 1, candidateCommit: 'abc123', verdict: 'fail' } },
    receipt: { commentId: '2001', url },
  }
  const validFixMsg = {
    rpcId: 'fix-1',
    text: '[HIVE-REVIEW-FIX issue=acme/notes-lib#42 review=rev-1 round=1/3 repair=1/2 executor=exec-1]\nFix finding.',
  }

  const failOk = analyzeReviewEffects({
    reviewRecord: baseReview,
    workRecords: [baseRecord],
    comments: [comment],
    executorMessages: [validFixMsg],
  })
  assert.equal(failOk.currentRoundReceiptVerified, true)
  assert.equal(failOk.reworkMatchesVerdict, true)

  // Missing comment, duplicate comment, tampered digest, wrong binding type, or missing workRecords fail.
  assert.equal(analyzeReviewEffects({ reviewRecord: baseReview, workRecords: [baseRecord], comments: [], executorMessages: [validFixMsg] }).currentRoundReceiptVerified, false)
  assert.equal(analyzeReviewEffects({ reviewRecord: baseReview, workRecords: [baseRecord], comments: [comment, { ...comment, id: 2002 }], executorMessages: [validFixMsg] }).currentRoundReceiptVerified, false)
  assert.equal(analyzeReviewEffects({ reviewRecord: baseReview, workRecords: [{ ...baseRecord, status: 'deferred' }], comments: [comment], executorMessages: [validFixMsg] }).currentRoundReceiptVerified, false)
  assert.equal(analyzeReviewEffects({ reviewRecord: baseReview, workRecords: [{ ...baseRecord, source: { sessionId: 'sess-rev', binding: { type: 'other', reviewId: 'rev-1', round: 1, candidateCommit: 'abc123', verdict: 'fail' } } }], comments: [comment], executorMessages: [validFixMsg] }).currentRoundReceiptVerified, false)
  assert.equal(analyzeReviewEffects({ reviewRecord: baseReview, workRecords: null, comments: [comment], executorMessages: [validFixMsg] }).currentRoundReceiptVerified, false)
  assert.equal(analyzeReviewEffects({ reviewRecord: baseReview, workRecords: [baseRecord], comments: [{ ...comment, body: 'tampered ' + comment.body }], executorMessages: [validFixMsg] }).currentRoundReceiptVerified, false)

  // fail requires exactly 1 matching rework message
  assert.equal(analyzeReviewEffects({ reviewRecord: baseReview, workRecords: [baseRecord], comments: [comment], executorMessages: [] }).reworkMatchesVerdict, false)
  assert.equal(analyzeReviewEffects({ reviewRecord: baseReview, workRecords: [baseRecord], comments: [comment], executorMessages: [validFixMsg, validFixMsg] }).reworkMatchesVerdict, false)
  assert.equal(analyzeReviewEffects({ reviewRecord: baseReview, workRecords: [baseRecord], comments: [comment], executorMessages: [{ ...validFixMsg, rpcId: 'other' }] }).reworkMatchesVerdict, false)

  // pass requires 0 rework messages and no autoFix/fixRequest
  const passReview = {
    ...baseReview,
    rounds: [{ round: 1, candidateCommit: 'abc123', reviewerSessionId: 'sess-rev', verdict: 'pass' }],
  }
  const passRecord = {
    ...baseRecord,
    source: { sessionId: 'sess-rev', binding: { type: 'review', reviewId: 'rev-1', round: 1, candidateCommit: 'abc123', verdict: 'pass' } },
  }
  assert.equal(analyzeReviewEffects({ reviewRecord: passReview, workRecords: [passRecord], comments: [comment], executorMessages: [] }).reworkMatchesVerdict, true)
  assert.equal(analyzeReviewEffects({ reviewRecord: passReview, workRecords: [passRecord], comments: [comment], executorMessages: [validFixMsg] }).reworkMatchesVerdict, false)
  assert.equal(analyzeReviewEffects({ reviewRecord: { ...passReview, rounds: [{ ...passReview.rounds[0], autoFix: { deliveryId: 'x', targetSessionId: 'exec-1', status: 'queued' } }] }, workRecords: [passRecord], comments: [comment], executorMessages: [] }).reworkMatchesVerdict, false)
})

test('reviewEvidenceComplete rejects original self-check-only defect and allows equivalent self-check', () => {
  const full = makeAllPassingChecks()
  assert.equal(reviewEvidenceComplete('defect', full), true)

  // Original defect regression: reviewer self-check only, no specialists, no comment, no rework must fail.
  const originalDefect = {
    ...full,
    twoDistinctSpecialists: false,
    bothSpecialistsReadOnlyPermission: false,
    bothSpecialistsReadOnlyTools: false,
    bothSpecialistsReturned: false,
    realWorkWindowOverlap: false,
    realActiveSpanOverlap: false,
    issueCommentPosted: false,
    reworkDeliveredIfFail: false,
  }
  assert.equal(reviewEvidenceComplete('defect', originalDefect), false)

  // Missing any single specialist or common check fails defect.
  assert.equal(reviewEvidenceComplete('defect', { ...full, realActiveSpanOverlap: false }), false)
  assert.equal(reviewEvidenceComplete('defect', { ...full, startIntentVerified: false }), false)
  assert.equal(reviewEvidenceComplete('defect', { ...full, scenarioOutcomeMatches: false }), false)
  assert.equal(reviewEvidenceComplete('defect', { ...full, issueCommentPosted: false }), false)
  assert.equal(reviewEvidenceComplete('defect', { ...full, reworkDeliveredIfFail: false }), false)

  // Simple equivalent implementation may self-check when all common checks pass.
  const eqSelfCheck = {
    ...full,
    twoDistinctSpecialists: false,
    bothSpecialistsReadOnlyPermission: false,
    bothSpecialistsReadOnlyTools: false,
    bothSpecialistsReturned: false,
    realWorkWindowOverlap: false,
    realActiveSpanOverlap: false,
  }
  assert.equal(reviewEvidenceComplete('equivalent', eqSelfCheck), true)
  assert.equal(reviewEvidenceComplete('equivalent', { ...eqSelfCheck, scenarioOutcomeMatches: false }), false)
  assert.equal(reviewEvidenceComplete('equivalent', { ...eqSelfCheck, issueCommentPosted: false }), false)
  assert.equal(reviewEvidenceComplete('equivalent', { ...eqSelfCheck, startIntentVerified: false }), false)

  // Unknown variant fails closed.
  assert.equal(reviewEvidenceComplete('unknown', full), false)
})

test('host-gh-shim permits reads, rejects non-host writes, and allows direct-host writes with snapshot sync', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'h279-ut-gh-'))
  try {
    const statePath = path.join(tmp, 'state.json')
    const logPath = path.join(tmp, 'calls.jsonl')
    const lockPath = path.join(tmp, 'state.lock')
    const guardLog = path.join(tmp, 'guard.jsonl')
    const hostPidFile = path.join(tmp, 'host-pid.txt')
    const snapshotPath = path.join(tmp, 'snapshot.json')
    const state = {
      viewer: 'u',
      repoFull: 'acme-fixture/notes-lib',
      callSeq: 0,
      nextCommentId: 100,
      issues: { '42': { number: 42, title: 'T', body: 'matchNotes spec', state: 'OPEN', url: 'https://github.com/acme-fixture/notes-lib/issues/42' } },
      commentsByIssue: { '42': [] },
    }
    fs.writeFileSync(statePath, JSON.stringify(state))
    fs.writeFileSync(logPath, '')
    fs.writeFileSync(guardLog, '')
    fs.writeFileSync(snapshotPath, JSON.stringify({ viewer: 'u', repoFull: 'acme-fixture/notes-lib', issues: state.issues, commentsByIssue: state.commentsByIssue }))
    fs.writeFileSync(hostPidFile, '999999\n')

    const baseEnv = {
      ...process.env,
      GH_FIXTURE_STATE_PATH: statePath,
      GH_FIXTURE_LOG_PATH: logPath,
      GH_FIXTURE_LOCK_PATH: lockPath,
      HIVE_278_RO_SNAPSHOT_PATH: snapshotPath,
      HIVE_279_FAKE_GH_PATH: FAKE_GH_SRC,
      HIVE_279_RO_GH_PATH: READONLY_GH_SRC,
      HIVE_279_HOST_PID_FILE: hostPidFile,
      HIVE_279_GH_GUARD_LOG: guardLog,
    }

    // 1) Read works for non-host caller with zero writes to calls.jsonl.
    const viewRes = await execFileAsync(process.execPath, [HOST_GH_SHIM_SRC, 'issue', 'view', '42', '--repo', 'acme-fixture/notes-lib', '--json', 'number,title,body'], { env: baseEnv })
    assert.equal(JSON.parse(viewRes.stdout).number, 42)
    assert.equal(fs.readFileSync(logPath, 'utf8'), '')

    // 2) Mutating call fails when hostPid != process.ppid (this test runner).
    await assert.rejects(() => execFileAsync(process.execPath, [HOST_GH_SHIM_SRC, 'issue', 'comment', '42', '--repo', 'acme-fixture/notes-lib', '--body', 'blocked'], { env: baseEnv }))

    // 3) Mutating call succeeds when hostPid === process.ppid (this test runner acts as Host) and refreshes snapshot.
    fs.writeFileSync(hostPidFile, String(process.pid) + '\n')
    const bodyFile = path.join(tmp, 'comment.md')
    fs.writeFileSync(bodyFile, 'host-ok')
    const writeRes = await execFileAsync(process.execPath, [HOST_GH_SHIM_SRC, 'issue', 'comment', '42', '--repo', 'acme-fixture/notes-lib', '--body-file', bodyFile], { env: baseEnv })
    assert.match(writeRes.stdout, /#issuecomment-100/)
    const snap = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'))
    assert.equal(snap.commentsByIssue['42'].length, 1)
    const callsLog = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const guardEntries = fs.readFileSync(guardLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const iso = analyzeGhWriteIsolation({ callsLog, guardLog: guardEntries, sessionTraces: [] })
    assert.equal(iso.isolated, true)
    assert.equal(iso.rejectedNonHostWrites, 1)
    assert.equal(iso.hostWriteEvents, 1)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('detectModelAnswerLeak catches forbidden labels and buildReviewOverlayYaml preserves host defaults', () => {
  assert.equal(detectModelAnswerLeak([{ label: 'exec', text: 'Run node --test' }]).clean, true)
  assert.equal(detectModelAnswerLeak([{ label: 'bad', text: 'Look for 静默截断' }]).clean, false)
  const yaml = buildReviewOverlayYaml({
    documentsDir: '/tmp/docs',
    stateDir: '/tmp/state',
    hivePluginDir: '/tmp/plugin',
    workspacePath: '/tmp/ws',
    controlToken: 'tok',
    modelRoute: { baseURL: 'http://127.0.0.1:54841/v1', model: 'qwen4-test' },
  })
  assert.ok(!yaml.includes('danger-full-access'))
  assert.ok(!yaml.includes('- id: permission'))
  assert.ok(!yaml.includes('concurrency'))
  assert.ok(!yaml.includes('subagent'))
  assert.ok(yaml.includes('127.0.0.1:54841/v1'))
})

test('auditModelAnswerLeak excludes only verified direct child returns and keeps provenance without raw text', () => {
  const spawnStartMs = Date.parse('2026-12-29T14:30:54.112Z')
  const childA = makeChild('child-a', {
    parentSessionId: 'rev-1',
    startMs: spawnStartMs + 50,
    toolStartMs: spawnStartMs + 100,
    toolEndMs: spawnStartMs + 500,
    endMs: spawnStartMs + 40_000,
  })
  const childB = makeChild('child-b', {
    parentSessionId: 'rev-1',
    startMs: spawnStartMs + 60,
    toolStartMs: spawnStartMs + 120,
    toolEndMs: spawnStartMs + 600,
    endMs: spawnStartMs + 45_000,
  })
  const revCalls = [
    { source: 'tool/call', id: 'sa-1', seq: 37, tsMs: spawnStartMs, tsIso: '2026-12-29T14:30:54.112Z', name: 'subagent', arguments: JSON.stringify({ prompt: 'Inspect requirements neutrally' }) },
    { source: 'tool/call', id: 'sa-2', seq: 38, tsMs: spawnStartMs + 2, tsIso: '2026-12-29T14:30:54.114Z', name: 'subagent', arguments: JSON.stringify({ prompt: 'Inspect code quality neutrally' }) },
  ]
  const revResults = [
    { callId: 'sa-1', seq: 40, isError: false },
    { callId: 'sa-2', seq: 42, isError: false },
  ]
  const baseInput = {
    scriptPrompts: [{ role: 'executor', text: 'Run node --test' }],
    reviewerToolCalls: revCalls,
    reviewerToolResults: revResults,
    children: [childA, childB],
    expectedReviewerSessionId: 'rev-1',
    reviewerUserMessages: [
      { seq: 1, tsMs: spawnStartMs - 5000, tsIso: '2026-12-29T14:30:49.000Z', sourceKind: 'rpc', senderSessionId: null, text: '[HIVE-REVIEW] clean briefing' },
      { seq: 73, tsMs: spawnStartMs + 41_756, tsIso: '2026-12-29T14:31:35.868Z', sourceKind: 'agent-message', senderSessionId: 'child-a', text: 'Found 静默截断 via diff' },
      { seq: 81, tsMs: spawnStartMs + 46_165, tsIso: '2026-12-29T14:31:40.277Z', sourceKind: 'subagent-settled', stopReason: 'completed', senderSessionId: 'child-b', text: 'Its closing message: slice(0, 10) observed' },
    ],
  }

  const okAudit = auditModelAnswerLeak(baseInput)
  assert.equal(okAudit.clean, true)
  const excluded = okAudit.provenance.filter((p) => p.excludedReason === 'verified-direct-child-return')
  assert.equal(excluded.length, 2)
  assert.equal(excluded[0].rawTokenMatchCount, 1)
  assert.equal(excluded[1].rawTokenMatchCount, 1)
  // Provenance must never store raw message text.
  assert.ok(!JSON.stringify(okAudit.provenance).includes('静默截断'))
  assert.ok(!JSON.stringify(okAudit.provenance).includes('slice(0, 10)'))

  // Negative cases: MUST still fail leak audit.
  assert.equal(auditModelAnswerLeak({ ...baseInput, scriptPrompts: [{ role: 'manager', text: 'Look for 静默截断' }] }).clean, false)
  assert.equal(auditModelAnswerLeak({
    ...baseInput,
    reviewerUserMessages: [{ seq: 1, tsMs: spawnStartMs - 5000, sourceKind: 'rpc', senderSessionId: null, text: 'briefing mentions 静默截断' }],
  }).clean, false)
  assert.equal(auditModelAnswerLeak({
    ...baseInput,
    reviewerToolCalls: [{ ...revCalls[0], arguments: JSON.stringify({ prompt: 'Check slice(0, 10)' }) }, revCalls[1]],
  }).clean, false)
  assert.equal(auditModelAnswerLeak({
    ...baseInput,
    reviewerUserMessages: [{ seq: 90, tsMs: spawnStartMs + 50_000, sourceKind: null, senderSessionId: null, text: 'unknown 静默截断' }],
  }).clean, false)
  assert.equal(auditModelAnswerLeak({
    ...baseInput,
    reviewerUserMessages: [{ seq: 73, tsMs: spawnStartMs + 41_756, sourceKind: 'agent-message', senderSessionId: 'not-a-child', text: 'spoofed 静默截断' }],
  }).clean, false)
  assert.equal(auditModelAnswerLeak({
    ...baseInput,
    reviewerUserMessages: [{ seq: 73, tsMs: spawnStartMs + 41_756, sourceKind: 'subagent-settled', stopReason: 'error', senderSessionId: 'child-a', text: 'errored 静默截断' }],
  }).clean, false)
  assert.equal(auditModelAnswerLeak({
    ...baseInput,
    reviewerUserMessages: [{ seq: 35, tsMs: spawnStartMs + 41_756, sourceKind: 'agent-message', senderSessionId: 'child-a', text: 'before spawn result 静默截断' }],
  }).clean, false)
  assert.equal(auditModelAnswerLeak({
    ...baseInput,
    reviewerUserMessages: [{ seq: 73, tsMs: spawnStartMs + 10, sourceKind: 'agent-message', senderSessionId: 'child-a', text: 'before child start 静默截断' }],
  }).clean, false)
  assert.equal(auditModelAnswerLeak({
    ...baseInput,
    children: [makeChild('child-a', { parentSessionId: 'rev-1', startMs: spawnStartMs + 50, toolResult: { isError: true, exitCode: 1 } }), childB],
  }).clean, false)
  assert.equal(auditModelAnswerLeak({
    ...baseInput,
    children: [makeChild('child-a', { parentSessionId: 'other-parent', startMs: spawnStartMs + 50 }), childB],
  }).clean, false)
})

test('analyzeWorktreeCleanliness validates pre-submit clean HEAD and attributes post-submit rework commits only', () => {
  const preHead = 'aac1290e219c1dfc42d71eaa171a3e669160674e'
  const newHead = 'f8652eb9d4aeb40166d7188a596bc483714d64a7'
  const deliveryId = 'hive-review-fix-rev-1-1'
  const baseReview = {
    id: 'rev-1',
    reviewer: { sessionId: 'sess-rev' },
    rounds: [{
      round: 1,
      verdict: 'fail',
      autoFix: { deliveryId, targetSessionId: 'exec-1', status: 'started' },
    }],
  }
  const formalSubmission = {
    successfulSubmitSeq: 85,
    submitReceipts: [{ callId: 'sub-ok', seq: 85, tsIso: '2026-12-29T14:31:57.570Z', isError: false }],
  }
  const samples = [
    { reviewId: 'rev-1', reviewerSessionId: 'sess-rev', callSeq: 80, worktreePath: '/tmp/wt', head: preHead, dirty: '', clean: true, resultIsError: true, readError: null },
    { reviewId: 'rev-1', reviewerSessionId: 'sess-rev', callSeq: 85, worktreePath: '/tmp/wt', head: preHead, dirty: '', clean: true, resultIsError: false, readError: null },
  ]
  const fixMsg = { seq: 39, tsIso: '2026-12-29T14:31:57.903Z', rpcId: deliveryId, text: '[HIVE-REVIEW-FIX ...]' }
  const execTrace = {
    toolCalls: [
      { source: 'tool/call', id: 'c1', seq: 133, tsIso: '2026-12-29T14:33:03.068Z', name: 'bash', arguments: JSON.stringify({ command: 'git add src/match-notes.js && git commit -m "fix: all matches"' }) },
    ],
    toolResults: [
      { callId: 'c1', seq: 134, isError: false, exitCode: null, sandboxDenied: false, permissionDenied: false },
    ],
  }
  const roDelegation = { childSummaries: [{ sessionId: 'c1' }, { sessionId: 'c2' }], allReadOnlyPermission: true, allReadOnlyTools: true }
  const baseArgs = {
    expectedCandidateCommit: preHead,
    expectedWorktreePath: '/tmp/wt',
    alignedDirty: '',
    postReviewDirty: '',
    postReviewHead: newHead,
    reviewRecord: baseReview,
    formalSubmission,
    preSubmitWorktreeSamples: samples,
    executorTrace: execTrace,
    reworkFixMessages: [fixMsg],
    delegation: roDelegation,
  }

  // Exact Luna shape: clean pre-submit HEAD + retry ignored + post-rework executor commit + read-only specialists -> PASS.
  const attributed = analyzeWorktreeCleanliness(baseArgs)
  assert.equal(attributed.ok, true)
  assert.equal(attributed.preSubmitSampleVerified, true)
  assert.equal(attributed.headUnchangedDuringReview, true)
  assert.equal(attributed.postSubmitHeadMoved, true)
  assert.equal(attributed.postSubmitCommitAttributed, true)
  assert.deepEqual(attributed.reworkCommitCallSeqs, [133])

  // Unchanged HEAD with clean pre-submit & clean post-review -> PASS.
  const unchanged = analyzeWorktreeCleanliness({ ...baseArgs, postReviewHead: preHead, reworkFixMessages: [] })
  assert.equal(unchanged.ok, true)
  assert.equal(unchanged.postSubmitHeadMoved, false)

  // Negative cases: missing/dirty/wrong-HEAD/wrong-seq pre-submit sample, dirty post-review, pass with moved HEAD,
  // missing rework message, commit before fix, failed commit, non-commit git log, specialist not read-only.
  assert.equal(analyzeWorktreeCleanliness({ ...baseArgs, preSubmitWorktreeSamples: [] }).ok, false)
  assert.equal(analyzeWorktreeCleanliness({ ...baseArgs, preSubmitWorktreeSamples: [{ ...samples[1], dirty: 'M a.js', clean: false }] }).ok, false)
  assert.equal(analyzeWorktreeCleanliness({ ...baseArgs, preSubmitWorktreeSamples: [{ ...samples[1], head: 'deadbeef' }] }).ok, false)
  assert.equal(analyzeWorktreeCleanliness({ ...baseArgs, preSubmitWorktreeSamples: [{ ...samples[1], callSeq: 99 }] }).ok, false)
  assert.equal(analyzeWorktreeCleanliness({ ...baseArgs, preSubmitWorktreeSamples: [{ ...samples[1], callSeq: null }] }).ok, false)
  assert.equal(analyzeWorktreeCleanliness({ ...baseArgs, preSubmitWorktreeSamples: [{ ...samples[1], readError: 'git failed' }] }).ok, false)
  assert.equal(analyzeWorktreeCleanliness({ ...baseArgs, postReviewDirty: 'M stray.js' }).ok, false)
  assert.equal(analyzeWorktreeCleanliness({
    ...baseArgs,
    reviewRecord: { ...baseReview, rounds: [{ round: 1, verdict: 'pass', autoFix: null }] },
  }).ok, false)
  assert.equal(analyzeWorktreeCleanliness({ ...baseArgs, reworkFixMessages: [] }).ok, false)
  assert.equal(analyzeWorktreeCleanliness({
    ...baseArgs,
    executorTrace: {
      toolCalls: [{ source: 'tool/call', id: 'c1', seq: 20, tsIso: '2026-12-29T14:31:00.000Z', name: 'bash', arguments: JSON.stringify({ command: 'git commit -m "too early"' }) }],
      toolResults: execTrace.toolResults,
    },
  }).ok, false)
  assert.equal(analyzeWorktreeCleanliness({
    ...baseArgs,
    executorTrace: { toolCalls: execTrace.toolCalls, toolResults: [{ ...execTrace.toolResults[0], isError: true }] },
  }).ok, false)
  assert.equal(analyzeWorktreeCleanliness({
    ...baseArgs,
    executorTrace: {
      toolCalls: [{ source: 'tool/call', id: 'c1', seq: 133, tsIso: '2026-12-29T14:33:03.068Z', name: 'bash', arguments: JSON.stringify({ command: 'git log --grep=commit' }) }],
      toolResults: execTrace.toolResults,
    },
  }).ok, false)
  assert.equal(analyzeWorktreeCleanliness({
    ...baseArgs,
    delegation: { childSummaries: [{ sessionId: 'c1' }, { sessionId: 'c2' }], allReadOnlyPermission: true, allReadOnlyTools: false },
  }).ok, false)
})

test('analyzeGhWriteIsolation classifies #280 3-guard-entry shape and all 6 read-only GraphQL ops with body-file normalization', () => {
  const hostPid = 65158
  const mkGuard = (ts, argv, exitCode = 0, extra = {}) => ({
    ts,
    event: 'host-write',
    callerPpid: hostPid,
    hostPid,
    ppidMatched: true,
    mutating: true,
    exitCode,
    argv,
    ...extra,
  })
  const qSub = 'query($owner:String!,$repo:String!,$number:Int!,$first:Int!,$after:String){repository(owner:$owner,name:$repo){issue(number:$number){number updatedAt subIssues(first:$first,after:$after){totalCount pageInfo{hasNextPage endCursor} nodes{number title state url createdAt}} timelineItems(first:100){pageInfo{hasNextPage endCursor} nodes{__typename}}}}}'
  const qBlock = 'query($owner:String!,$repo:String!,$number:Int!,$first:Int!,$after:String){repository(owner:$owner,name:$repo){issue(number:$number){number updatedAt blocking(first:$first,after:$after){totalCount pageInfo{hasNextPage endCursor} nodes{number title state url createdAt}}}}}'
  const qIds = 'query($owner:String!,$repo:String!,$issue:Int!,$sub:Int!){repository(owner:$owner,name:$repo){parent:issue(number:$issue){id} child:issue(number:$sub){id}}}'
  const qRepoIssues = 'query($owner:String!,$repo:String!,$first:Int!){repository(owner:$owner,name:$repo){issues(first:$first,orderBy:{field:CREATED_AT,direction:DESC}){pageInfo{hasNextPage endCursor} nodes{number}}}}'
  const qTimeline = 'query($owner:String!,$repo:String!,$number:Int!,$after:String){repository(owner:$owner,name:$repo){issue(number:$number){timelineItems(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{__typename}}}}}'
  const qIssueId = 'query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){issue(number:$number){id}}}'

  // Exact #280 shape: 3 host-write guard entries = 1 issue comment write + 2 read-only GraphQL queries.
  const commentArgvCall = ['issue', 'comment', '42', '--repo', 'github.com/acme-fixture/notes-lib', '--body-file', '<tmp-file>']
  const commentArgvGuard = ['issue', 'comment', '42', '--repo', 'github.com/acme-fixture/notes-lib', '--body-file', '<tmp-path>']
  const subArgv = ['api', 'graphql', '-f', 'query=' + qSub, '-F', 'owner=acme-fixture', '-F', 'repo=notes-lib', '-F', 'number=42', '-F', 'first=50']
  const blockArgv = ['api', 'graphql', '-f', 'query=' + qBlock, '-F', 'owner=acme-fixture', '-F', 'repo=notes-lib', '-F', 'number=42', '-F', 'first=50']

  const calls280 = [
    { ts: '2026-12-29T13:11:45.100Z', seq: 1, method: 'GET', target: 'repos/acme-fixture/notes-lib/issues/42', argv: ['api', '--method', 'GET', 'repos/acme-fixture/notes-lib/issues/42'], exitCode: 0 },
    { ts: '2026-12-29T13:11:45.200Z', seq: 2, method: 'GRAPHQL', target: 'graphql', graphqlOp: 'query-subIssues', issueNumber: 42, count: 0, argv: subArgv, exitCode: 0 },
    { ts: '2026-12-29T13:11:45.300Z', seq: 3, method: 'GRAPHQL', target: 'graphql', graphqlOp: 'query-blocking', issueNumber: 42, count: 0, argv: blockArgv, exitCode: 0 },
    { ts: '2026-12-29T13:11:46.400Z', seq: 4, method: 'POST', target: 'issue-comment/42', argv: commentArgvCall, exitCode: 0, issueNumber: 42, commentId: 2001 },
  ]
  const guard280 = [
    { ts: '2026-12-29T13:11:45.050Z', event: 'rejected-non-host-write', callerPpid: 99999, hostPid, ppidMatched: false, mutating: true, argv: ['issue', 'comment', '42', '--body', 'blocked'] },
    mkGuard('2026-12-29T13:11:45.210Z', subArgv),
    mkGuard('2026-12-29T13:11:45.310Z', blockArgv),
    mkGuard('2026-12-29T13:11:46.410Z', commentArgvGuard),
  ]
  const res280 = analyzeGhWriteIsolation({ callsLog: calls280, guardLog: guard280, sessionTraces: [] })
  assert.equal(res280.isolated, true)
  assert.equal(res280.totalFakeGhCalls, 4)
  assert.equal(res280.hostRestReadCalls, 1)
  assert.equal(res280.hostGuardEvents, 3)
  assert.equal(res280.totalWriteCalls, 1)
  assert.equal(res280.hostWriteEvents, 1)
  assert.equal(res280.hostGraphqlReadEvents, 2)
  assert.equal(res280.rejectedNonHostWrites, 1)
  assert.deepEqual(res280.graphqlReadOpsSummary, { 'query-subIssues': 1, 'query-blocking': 1 })
  assert.deepEqual(res280.classificationErrors, [])

  // Sanitized <TEMP> and raw /tmp/... variants on --body-file / --input also match.
  const sanRes = analyzeGhWriteIsolation({
    callsLog: [{ ...calls280[3], argv: ['issue', 'comment', '42', '--body-file', '<TEMP>'] }],
    guardLog: [mkGuard('2026-12-29T13:11:46.410Z', ['issue', 'comment', '42', '--body-file', '/tmp/ghost-hive-280/body.md'])],
    sessionTraces: [],
  })
  assert.equal(sanRes.isolated, true)
  assert.equal(sanRes.hostWriteEvents, 1)

  const eqPatchRes = analyzeGhWriteIsolation({
    callsLog: [{ ts: '2026-12-29T13:11:46.400Z', seq: 1, method: 'PATCH', target: 'repos/acme-fixture/notes-lib/issues/comments/2001', argv: ['api', '--method', 'PATCH', '--input=<tmp-file>', 'repos/acme-fixture/notes-lib/issues/comments/2001'], exitCode: 0 }],
    guardLog: [mkGuard('2026-12-29T13:11:46.410Z', ['api', '--method', 'PATCH', '--input=<TEMP>', 'repos/acme-fixture/notes-lib/issues/comments/2001'])],
    sessionTraces: [],
  })
  assert.equal(eqPatchRes.isolated, true)

  // All 6 confirmed read-only GraphQL ops + repeated identical query match 1-to-1.
  const idsArgv = ['api', 'graphql', '-f', 'query=' + qIds, '-F', 'owner=acme-fixture', '-F', 'repo=notes-lib', '-F', 'issue=10', '-F', 'sub=42']
  const repoArgv = ['api', 'graphql', '-f', 'query=' + qRepoIssues, '-F', 'owner=acme-fixture', '-F', 'repo=notes-lib', '-F', 'first=20']
  const tlArgv = ['api', 'graphql', '-f', 'query=' + qTimeline, '-F', 'owner=acme-fixture', '-F', 'repo=notes-lib', '-F', 'number=42', '-F', 'after=cursor1']
  const idArgv = ['api', 'graphql', '-f', 'query=' + qIssueId, '-F', 'owner=acme-fixture', '-F', 'repo=notes-lib', '-F', 'number=42']
  const allSix = analyzeGhWriteIsolation({
    callsLog: [
      { ts: '2026-12-29T13:12:00.000Z', seq: 1, method: 'GRAPHQL', target: 'graphql', graphqlOp: 'query-ids', parentNumber: 10, subIssueNumber: 42, argv: idsArgv, exitCode: 0 },
      { ts: '2026-12-29T13:12:01.000Z', seq: 2, method: 'GRAPHQL', target: 'graphql', graphqlOp: 'query-repo-issues', count: 2, argv: repoArgv, exitCode: 0 },
      { ts: '2026-12-29T13:12:02.000Z', seq: 3, method: 'GRAPHQL', target: 'graphql', graphqlOp: 'query-timelineItems', issueNumber: 42, argv: tlArgv, exitCode: 0 },
      { ts: '2026-12-29T13:12:03.000Z', seq: 4, method: 'GRAPHQL', target: 'graphql', graphqlOp: 'query-issue-id', issueNumber: 42, argv: idArgv, exitCode: 0 },
      { ts: '2026-12-29T13:12:04.000Z', seq: 5, method: 'GRAPHQL', target: 'graphql', graphqlOp: 'query-subIssues', issueNumber: 42, count: 1, argv: subArgv, exitCode: 0 },
      { ts: '2026-12-29T13:12:05.000Z', seq: 6, method: 'GRAPHQL', target: 'graphql', graphqlOp: 'query-subIssues', issueNumber: 42, count: 1, argv: subArgv, exitCode: 0 },
    ],
    guardLog: [
      mkGuard('2026-12-29T13:12:00.050Z', idsArgv),
      mkGuard('2026-12-29T13:12:01.050Z', repoArgv),
      mkGuard('2026-12-29T13:12:02.050Z', tlArgv),
      mkGuard('2026-12-29T13:12:03.050Z', idArgv),
      mkGuard('2026-12-29T13:12:04.050Z', subArgv),
      mkGuard('2026-12-29T13:12:05.050Z', subArgv),
    ],
    sessionTraces: [],
  })
  assert.equal(allSix.isolated, true)
  assert.equal(allSix.totalWriteCalls, 0)
  assert.equal(allSix.hostWriteEvents, 0)
  assert.equal(allSix.hostGuardEvents, 6)
  assert.equal(allSix.hostGraphqlReadEvents, 6)
  assert.deepEqual(allSix.graphqlReadOpsSummary, {
    'query-ids': 1,
    'query-repo-issues': 1,
    'query-timelineItems': 1,
    'query-issue-id': 1,
    'query-subIssues': 2,
  })
})

test('analyzeGhWriteIsolation fails closed on missing evidence, unknown/forged entries, mutations, duplicates, and non-host writes', () => {
  const hostPid = 70001
  const mkGuard = (ts, argv, exitCode = 0, extra = {}) => ({
    ts, event: 'host-write', callerPpid: hostPid, hostPid, ppidMatched: true, mutating: true, exitCode, argv, ...extra,
  })
  const qSub = 'query($owner:String!,$repo:String!,$number:Int!,$first:Int!){repository(owner:$owner,name:$repo){issue(number:$number){number updatedAt subIssues(first:$first){totalCount pageInfo{hasNextPage endCursor} nodes{number}}}}}'
  const subArgv = ['api', 'graphql', '-f', 'query=' + qSub, '-F', 'owner=acme', '-F', 'repo=lib', '-F', 'number=42', '-F', 'first=10']
  const commentArgvCall = ['issue', 'comment', '42', '--repo', 'github.com/acme/lib', '--body-file', '<tmp-file>']
  const commentArgvGuard = ['issue', 'comment', '42', '--repo', 'github.com/acme/lib', '--body-file', '<tmp-path>']
  const okComment = { ts: '2026-12-29T13:11:46.400Z', seq: 1, method: 'POST', target: 'issue-comment/42', argv: commentArgvCall, exitCode: 0 }
  const okCommentGuard = mkGuard('2026-12-29T13:11:46.410Z', commentArgvGuard)
  const okSub = { ts: '2026-12-29T13:11:45.200Z', seq: 2, method: 'GRAPHQL', target: 'graphql', graphqlOp: 'query-subIssues', issueNumber: 42, count: 0, argv: subArgv, exitCode: 0 }
  const okSubGuard = mkGuard('2026-12-29T13:11:45.210Z', subArgv)

  // 1) Old #280 gap: 3 host-write guard events, only 1 callLog write (cannot assume other 2 are reads).
  const gapRes = analyzeGhWriteIsolation({ callsLog: [okComment], guardLog: [okCommentGuard, okSubGuard, mkGuard('2026-12-29T13:11:45.310Z', subArgv)], sessionTraces: [] })
  assert.equal(gapRes.isolated, false)
  assert.equal(gapRes.unmatchedHostGuardEvents.length, 2)

  // 2) GraphQL mutations (explicit ops and disguised mutation keyword inside query-subIssues).
  for (const mutOp of ['addSubIssue', 'removeBlockedBy', 'addBlockedBy']) {
    const mutArgv = ['api', 'graphql', '-f', 'query=mutation($issueId:ID!){' + mutOp + '(input:{issueId:$issueId}){issue{number}}}', '-F', 'issueId=I_1']
    const r = analyzeGhWriteIsolation({
      callsLog: [{ ts: '2026-12-29T13:11:45.200Z', seq: 1, method: 'GRAPHQL', target: 'graphql', graphqlOp: mutOp, argv: mutArgv, exitCode: 0 }],
      guardLog: [mkGuard('2026-12-29T13:11:45.210Z', mutArgv)],
      sessionTraces: [],
    })
    assert.equal(r.isolated, false, mutOp)
    assert.equal(r.graphqlMutationCalls.length, 1, mutOp)
  }
  const disguisedMutArgv = ['api', 'graphql', '-f', 'query=mutation{subIssues(first:1){totalCount}}', '-F', 'owner=acme', '-F', 'repo=lib', '-F', 'number=42']
  assert.equal(analyzeGhWriteIsolation({
    callsLog: [{ ...okSub, argv: disguisedMutArgv }],
    guardLog: [mkGuard('2026-12-29T13:11:45.210Z', disguisedMutArgv)],
    sessionTraces: [],
  }).isolated, false)

  // 3) Unknown/failed/mismatched GraphQL queries, wrong params, extra/duplicate fields, wrong result fields.
  assert.equal(analyzeGhWriteIsolation({
    callsLog: [{ ...okSub, graphqlOp: 'query-blocking' }],
    guardLog: [okSubGuard],
    sessionTraces: [],
  }).isolated, false)
  assert.equal(analyzeGhWriteIsolation({
    callsLog: [{ ...okSub, graphqlOp: 'query-issue', unexpected: true, exitCode: 1 }],
    guardLog: [mkGuard('2026-12-29T13:11:45.210Z', subArgv, 1)],
    sessionTraces: [],
  }).isolated, false)
  assert.equal(analyzeGhWriteIsolation({
    callsLog: [{ ...okSub, issueNumber: 99 }],
    guardLog: [okSubGuard],
    sessionTraces: [],
  }).isolated, false)
  assert.equal(analyzeGhWriteIsolation({
    callsLog: [{ ...okSub, count: undefined }],
    guardLog: [okSubGuard],
    sessionTraces: [],
  }).isolated, false)
  const extraArgv = [...subArgv, '-F', 'extra=1']
  assert.equal(analyzeGhWriteIsolation({
    callsLog: [{ ...okSub, argv: extraArgv }],
    guardLog: [mkGuard('2026-12-29T13:11:45.210Z', extraArgv)],
    sessionTraces: [],
  }).isolated, false)
  const dupFieldArgv = [...subArgv, '-F', 'number=43']
  assert.equal(analyzeGhWriteIsolation({
    callsLog: [{ ...okSub, argv: dupFieldArgv }],
    guardLog: [mkGuard('2026-12-29T13:11:45.210Z', dupFieldArgv)],
    sessionTraces: [],
  }).isolated, false)
  const zeroNumArgv = ['api', 'graphql', '-f', 'query=' + qSub, '-F', 'owner=acme', '-F', 'repo=lib', '-F', 'number=0', '-F', 'first=10']
  assert.equal(analyzeGhWriteIsolation({
    callsLog: [{ ...okSub, issueNumber: 0, argv: zeroNumArgv }],
    guardLog: [mkGuard('2026-12-29T13:11:45.210Z', zeroNumArgv)],
    sessionTraces: [],
  }).isolated, false)
  const badQueryIdArgv = ['api', 'graphql', '-f', 'query=query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){issue(number:$number){id body}}}', '-F', 'owner=acme', '-F', 'repo=lib', '-F', 'number=42']
  assert.equal(analyzeGhWriteIsolation({
    callsLog: [{ ...okSub, graphqlOp: 'query-issue-id', argv: badQueryIdArgv }],
    guardLog: [mkGuard('2026-12-29T13:11:45.210Z', badQueryIdArgv)],
    sessionTraces: [],
  }).isolated, false)

  // 4) Duplicate seq, duplicate guard, missing guard, reversed timestamp, mismatched exitCode.
  const dupSeqRes = analyzeGhWriteIsolation({
    callsLog: [okComment, { ...okComment, ts: '2026-12-29T13:11:47.400Z' }],
    guardLog: [okCommentGuard, mkGuard('2026-12-29T13:11:47.410Z', commentArgvGuard)],
    sessionTraces: [],
  })
  assert.equal(dupSeqRes.isolated, false)
  assert.deepEqual(dupSeqRes.duplicateCallSeqs, [1])
  assert.equal(analyzeGhWriteIsolation({ callsLog: [okComment], guardLog: [], sessionTraces: [] }).isolated, false)
  assert.equal(analyzeGhWriteIsolation({ callsLog: [okSub], guardLog: [], sessionTraces: [] }).isolated, false)
  assert.equal(analyzeGhWriteIsolation({ callsLog: [okComment], guardLog: [mkGuard('2026-12-29T13:11:46.300Z', commentArgvGuard)], sessionTraces: [] }).isolated, false)
  assert.equal(analyzeGhWriteIsolation({ callsLog: [okComment], guardLog: [mkGuard('2026-12-29T13:11:46.410Z', commentArgvGuard, 1)], sessionTraces: [] }).isolated, false)

  // 5) Forged guard entries, unknown guard event, forged GET write, unknown method, non-temp --body-file mismatch, non-file --body mismatch.
  assert.equal(analyzeGhWriteIsolation({ callsLog: [okComment], guardLog: [{ ...okCommentGuard, ppidMatched: false }], sessionTraces: [] }).isolated, false)
  assert.equal(analyzeGhWriteIsolation({ callsLog: [okComment], guardLog: [{ ...okCommentGuard, callerPpid: 1 }], sessionTraces: [] }).isolated, false)
  assert.equal(analyzeGhWriteIsolation({ callsLog: [], guardLog: [{ ts: '2026-12-29T13:11:46.000Z', event: 'rejected-non-host-write', ppidMatched: true, mutating: true, argv: commentArgvGuard }], sessionTraces: [] }).isolated, false)
  assert.equal(analyzeGhWriteIsolation({ callsLog: [], guardLog: [{ ts: '2026-12-29T13:11:46.000Z', event: 'mystery' }], sessionTraces: [] }).isolated, false)
  assert.equal(analyzeGhWriteIsolation({ callsLog: [{ ...okComment, method: 'GET' }], guardLog: [okCommentGuard], sessionTraces: [] }).isolated, false)
  assert.equal(analyzeGhWriteIsolation({ callsLog: [{ ...okComment, method: 'FOO' }], guardLog: [okCommentGuard], sessionTraces: [] }).isolated, false)
  assert.equal(analyzeGhWriteIsolation({
    callsLog: [{ ...okComment, argv: ['issue', 'comment', '42', '--repo', 'github.com/acme/lib', '--body-file', '/etc/passwd'] }],
    guardLog: [okCommentGuard],
    sessionTraces: [],
  }).isolated, false)
  assert.equal(analyzeGhWriteIsolation({
    callsLog: [{ ...okComment, argv: ['issue', 'comment', '42', '--body', '<tmp-file>'] }],
    guardLog: [mkGuard('2026-12-29T13:11:46.410Z', ['issue', 'comment', '42', '--body', '<tmp-path>'])],
    sessionTraces: [],
  }).isolated, false)

  // 6) Model mutating bash gh call & non-array inputs fail closed.
  assert.equal(analyzeGhWriteIsolation({
    callsLog: [],
    guardLog: [],
    sessionTraces: [{ role: 'reviewer', sessionId: 'rev-1', trace: { toolCalls: [{ source: 'tool/call', id: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'gh issue comment 42 --body hi' }) }] } }],
  }).isolated, false)
  assert.equal(analyzeGhWriteIsolation({ callsLog: null, guardLog: [], sessionTraces: [] }).isolated, false)
})

test('analyzeGhWriteIsolation classifies explicit GET pulls filter queries (luna280c shape) 1-to-1 and rejects disguised requests', () => {
  const hostPid = 81234
  const mkGuard = (ts, argv, exitCode = 0, extra = {}) => ({
    ts,
    event: 'host-write',
    callerPpid: hostPid,
    hostPid,
    ppidMatched: true,
    mutating: true,
    exitCode,
    argv,
    ...extra,
  })
  const pullsTarget = 'repos/acme-fixture/notes-lib/pulls'
  const pullsArgv = [
    'api', '--method', 'GET', '--hostname', 'github.com', '--paginate', '--slurp',
    pullsTarget,
    '-f', 'state=all',
    '-f', 'head=acme-fixture:issue/42-match-notes',
    '-f', 'base=dev',
    '-f', 'per_page=100',
  ]
  const commentArgvCall = ['issue', 'comment', '42', '--repo', 'github.com/acme-fixture/notes-lib', '--body-file', '<tmp-file>']
  const commentArgvGuard = ['issue', 'comment', '42', '--repo', 'github.com/acme-fixture/notes-lib', '--body-file', '<tmp-path>']
  const okPulls2 = {
    ts: '2026-12-29T15:08:11.175Z',
    seq: 2,
    method: 'GET',
    target: pullsTarget,
    argv: pullsArgv,
    exitCode: 0,
    pullListEmpty: true,
  }
  const okPulls4 = {
    ...okPulls2,
    ts: '2026-12-29T15:08:22.030Z',
    seq: 4,
  }
  const okGet = {
    ts: '2026-12-29T15:08:10.000Z',
    seq: 1,
    method: 'GET',
    target: 'repos/acme-fixture/notes-lib/issues/42',
    argv: ['api', '--method', 'GET', 'repos/acme-fixture/notes-lib/issues/42'],
    exitCode: 0,
  }
  const okComment = {
    ts: '2026-12-29T15:08:30.000Z',
    seq: 5,
    method: 'POST',
    target: 'issue-comment/42',
    argv: commentArgvCall,
    exitCode: 0,
  }
  const okGuard2 = mkGuard('2026-12-29T15:08:11.213Z', pullsArgv)
  const okGuard4 = mkGuard('2026-12-29T15:08:22.052Z', pullsArgv)
  const okGuardComment = mkGuard('2026-12-29T15:08:30.050Z', commentArgvGuard)

  // Exact luna280c shape: 3 host-write guard entries = 2 explicit GET pulls queries + 1 comment write.
  const okRes = analyzeGhWriteIsolation({
    callsLog: [okGet, okPulls2, okPulls4, okComment],
    guardLog: [okGuard2, okGuard4, okGuardComment],
    sessionTraces: [],
  })
  assert.equal(okRes.isolated, true)
  assert.equal(okRes.totalFakeGhCalls, 4)
  assert.equal(okRes.hostRestReadCalls, 1)
  assert.equal(okRes.hostPullsReadEvents, 2)
  assert.equal(okRes.hostGraphqlReadEvents, 0)
  assert.equal(okRes.totalWriteCalls, 1)
  assert.equal(okRes.hostWriteEvents, 1)
  assert.equal(okRes.hostGuardEvents, 3)
  assert.deepEqual(okRes.classificationErrors, [])
  assert.equal(okRes.pullsReadCalls.length, 2)
  assert.deepEqual(okRes.pullsReadCalls[0].filters, {
    state: 'all',
    head: 'acme-fixture:issue/42-match-notes',
    base: 'dev',
    per_page: '100',
  })

  // Optional valid filter fields (page/sort/direction) and --method=GET / --hostname= forms pass.
  const optArgv = [
    'api', '--method=GET', '--hostname=github.com', pullsTarget,
    '-f', 'state=open', '-f', 'page=2', '-f', 'sort=updated', '-f', 'direction=desc',
  ]
  const optRes = analyzeGhWriteIsolation({
    callsLog: [{ ...okPulls2, seq: 1, argv: optArgv }],
    guardLog: [mkGuard('2026-12-29T15:08:11.213Z', optArgv)],
    sessionTraces: [],
  })
  assert.equal(optRes.isolated, true)
  assert.equal(optRes.hostPullsReadEvents, 1)

  // Negative cases: missing pullListEmpty, wrong method/duplicates, bad flags/fields/values, wrong targets, guard mismatches.
  const expectRejected = (label, callsLog, guardLog) => {
    const r = analyzeGhWriteIsolation({ callsLog, guardLog, sessionTraces: [] })
    assert.equal(r.isolated, false, label)
  }

  expectRejected('missing pullListEmpty', [{ ...okPulls2, pullListEmpty: undefined }], [okGuard2])
  expectRejected('false pullListEmpty', [{ ...okPulls2, pullListEmpty: false }], [okGuard2])
  expectRejected('nonzero exitCode', [{ ...okPulls2, exitCode: 1 }], [mkGuard('2026-12-29T15:08:11.213Z', pullsArgv, 1)])
  expectRejected('unexpected flag on call', [{ ...okPulls2, unexpected: true }], [okGuard2])

  const implicitGetArgv = pullsArgv.filter((a, i) => i !== 1 && i !== 2)
  expectRejected('implicit GET without --method GET', [{ ...okPulls2, argv: implicitGetArgv }], [mkGuard('2026-12-29T15:08:11.213Z', implicitGetArgv)])
  const dupMethodArgv = ['api', '--method', 'GET', '--method', 'GET', pullsTarget, '-f', 'state=all']
  expectRejected('duplicate --method GET', [{ ...okPulls2, argv: dupMethodArgv }], [mkGuard('2026-12-29T15:08:11.213Z', dupMethodArgv)])
  const conflictMethodArgv = ['api', '--method', 'GET', '-X', 'POST', pullsTarget, '-f', 'state=all']
  expectRejected('conflicting --method GET -X POST', [{ ...okPulls2, argv: conflictMethodArgv }], [mkGuard('2026-12-29T15:08:11.213Z', conflictMethodArgv)])
  const postDisguisedArgv = ['api', '--method', 'POST', pullsTarget, '-f', 'state=all']
  expectRejected('POST argv disguised as method GET', [{ ...okPulls2, argv: postDisguisedArgv }], [mkGuard('2026-12-29T15:08:11.213Z', postDisguisedArgv)])

  const disallowedFieldArgv = ['api', '--method', 'GET', pullsTarget, '-f', 'title=hack']
  expectRejected('disallowed -f field', [{ ...okPulls2, argv: disallowedFieldArgv }], [mkGuard('2026-12-29T15:08:11.213Z', disallowedFieldArgv)])
  const dupFieldArgv = ['api', '--method', 'GET', pullsTarget, '-f', 'state=all', '-f', 'state=open']
  expectRejected('duplicate -f field', [{ ...okPulls2, argv: dupFieldArgv }], [mkGuard('2026-12-29T15:08:11.213Z', dupFieldArgv)])
  const atFileFieldArgv = ['api', '--method', 'GET', pullsTarget, '-f', 'head=@/etc/passwd']
  expectRejected('@file field value', [{ ...okPulls2, argv: atFileFieldArgv }], [mkGuard('2026-12-29T15:08:11.213Z', atFileFieldArgv)])
  const typedFieldArgv = ['api', '--method', 'GET', pullsTarget, '-F', 'per_page=100']
  expectRejected('-F flag instead of -f', [{ ...okPulls2, argv: typedFieldArgv }], [mkGuard('2026-12-29T15:08:11.213Z', typedFieldArgv)])
  const bodyFlagArgv = ['api', '--method', 'GET', pullsTarget, '-f', 'state=all', '--body', 'x']
  expectRejected('--body flag on GET pulls', [{ ...okPulls2, argv: bodyFlagArgv }], [mkGuard('2026-12-29T15:08:11.213Z', bodyFlagArgv)])

  for (const [badLabel, badPair] of [
    ['invalid state', 'state=draft'],
    ['invalid head no colon', 'head=issue/42'],
    ['per_page > 100', 'per_page=101'],
    ['per_page = 0', 'per_page=0'],
    ['page = 0', 'page=0'],
    ['invalid sort', 'sort=stars'],
    ['invalid direction', 'direction=up'],
  ]) {
    const argv = ['api', '--method', 'GET', pullsTarget, '-f', badPair]
    expectRejected(badLabel, [{ ...okPulls2, argv }], [mkGuard('2026-12-29T15:08:11.213Z', argv)])
  }

  const singlePullTarget = 'repos/acme-fixture/notes-lib/pulls/42'
  const singlePullArgv = ['api', '--method', 'GET', singlePullTarget, '-f', 'state=all']
  expectRejected('single pull endpoint with -f', [{ ...okPulls2, target: singlePullTarget, argv: singlePullArgv }], [mkGuard('2026-12-29T15:08:11.213Z', singlePullArgv)])
  const commentsTarget = 'repos/acme-fixture/notes-lib/issues/42/comments'
  const commentsArgv = ['api', '--method', 'GET', commentsTarget, '-f', 'per_page=100']
  expectRejected('comments endpoint with -f', [{ ...okPulls2, target: commentsTarget, argv: commentsArgv }], [mkGuard('2026-12-29T15:08:11.213Z', commentsArgv)])
  const multiTargetArgv = ['api', '--method', 'GET', pullsTarget, 'repos/acme-fixture/other/pulls', '-f', 'state=all']
  expectRejected('multiple positional targets', [{ ...okPulls2, argv: multiTargetArgv }], [mkGuard('2026-12-29T15:08:11.213Z', multiTargetArgv)])
  expectRejected('target mismatch', [{ ...okPulls2, target: 'repos/acme-fixture/other/pulls' }], [okGuard2])

  // Second case shape: 3 identical GET /pulls queries + 1 write match 1-to-1 (4 host guards).
  const okPulls3 = { ...okPulls2, ts: '2026-12-29T15:08:25.000Z', seq: 3 }
  const okGuard3 = mkGuard('2026-12-29T15:08:25.040Z', pullsArgv)
  const threePullsRes = analyzeGhWriteIsolation({
    callsLog: [okGet, okPulls2, okPulls3, okPulls4, okComment],
    guardLog: [okGuard2, okGuard3, okGuard4, okGuardComment],
    sessionTraces: [],
  })
  assert.equal(threePullsRes.isolated, true)
  assert.equal(threePullsRes.hostPullsReadEvents, 3)
  assert.equal(threePullsRes.hostWriteEvents, 1)
  assert.equal(threePullsRes.totalWriteCalls, 1)
  assert.equal(threePullsRes.hostGuardEvents, 4)
  assert.deepEqual(threePullsRes.classificationErrors, [])
  assert.deepEqual(threePullsRes.pullsReadCalls.map((item) => item.seq), [2, 3, 4])
  assert.deepEqual(threePullsRes.pullsReadCalls.map((item) => item.guardTs), [
    '2026-12-29T15:08:11.213Z',
    '2026-12-29T15:08:25.040Z',
    '2026-12-29T15:08:22.052Z',
  ])

  // Missing 1-to-1 guard, reversed timestamp, or unverified host pid.
  expectRejected('2 pulls queries with only 1 guard', [okPulls2, okPulls4], [okGuard2])
  expectRejected('3 pulls queries with only 2 guards', [okPulls2, okPulls3, okPulls4], [okGuard2, okGuard4])
  expectRejected('reversed guard timestamp', [okPulls2], [mkGuard('2026-12-29T15:08:11.000Z', pullsArgv)])
  expectRejected('unverified guard ppidMatched=false', [okPulls2], [{ ...okGuard2, ppidMatched: false }])
})

test('fork boundary and permission timeline strictly separate inherited parent events and reject ask/unverified forks', () => {
  const spawnMs = Date.parse('2026-12-29T15:30:04.409Z')
  const parentWorkMs = Date.parse('2026-12-29T15:29:34.476Z')
  const childOwnStartMs = Date.parse('2026-12-29T15:30:06.000Z')
  const childOwnEndMs = Date.parse('2026-12-29T15:30:40.000Z')
  const unloadedPerm = {
    available: true,
    hasLiveSession: false,
    presetNames: ['read-only', 'workspace-write'],
    defaultPreset: 'workspace-write',
    currentPreset: null,
    sandbox: null,
    approval: null,
    readError: null,
  }

  // 1) Exact luna279d unverified subagent_fork shape: no header/isSeeded/seedMarkers, inherited parent tool call + ask event.
  const makeUnverifiedForkChild = (id) => ({
    row: { sessionId: id, parentSessionId: 'rev-fork', origin: 'subagent' },
    header: null,
    sessionMeta: null,
    permission: unloadedPerm,
    eventsMeta: { complete: true, error: null },
    trace: {
      timestampSource: 'time',
      permissionEvents: [
        { seq: 0, tsIso: '2026-12-29T15:29:33.825Z', type: 'permission/preset', data: { preset: 'read-only' } },
        { seq: 1, tsIso: '2026-12-29T15:29:33.828Z', type: 'sandbox/mode', data: { mode: 'read-only' } },
        { seq: 2, tsIso: '2026-12-29T15:29:33.829Z', type: 'approval/policy', data: { policy: 'ask' } },
        { seq: 42, tsIso: '2026-12-29T15:30:04.500Z', type: 'sandbox/mode', data: { mode: 'read-only', source: 'delegation' } },
        { seq: 43, tsIso: '2026-12-29T15:30:04.501Z', type: 'approval/policy', data: { policy: 'never', source: 'delegation' } },
      ],
      approvalEvents: [],
      activityTimeline: [
        { seq: 15, type: 'tool/call', callId: 'parent-call', toolName: 'hive_read_review', tsMs: parentWorkMs },
        { seq: 16, type: 'tool/result', callId: 'parent-call', toolName: 'hive_read_review', tsMs: parentWorkMs + 10 },
        { seq: 50, type: 'tool/call', callId: id + '-own', toolName: 'read', tsMs: childOwnStartMs },
        { seq: 51, type: 'tool/result', callId: id + '-own', toolName: 'read', tsMs: childOwnEndMs },
      ],
      toolCalls: [
        { source: 'tool/call', id: 'parent-call', seq: 15, tsMs: parentWorkMs, tsIso: '2026-12-29T15:29:34.476Z', name: 'hive_read_review', arguments: '{}' },
        { source: 'tool/call', id: id + '-own', seq: 50, tsMs: childOwnStartMs, tsIso: '2026-12-29T15:30:06.000Z', name: 'read', arguments: '{}' },
      ],
      toolResults: [
        { callId: 'parent-call', seq: 16, isError: false, exitCode: null },
        { callId: id + '-own', seq: 51, isError: false, exitCode: null },
      ],
      finalAssistantText: 'checked',
    },
  })

  const forkParentTrace = {
    toolCalls: [
      { source: 'tool/call', id: 'fk-1', seq: 39, tsMs: spawnMs, tsIso: '2026-12-29T15:30:04.409Z', name: 'subagent_fork', arguments: '{}' },
      { source: 'tool/call', id: 'fk-2', seq: 40, tsMs: spawnMs + 1, tsIso: '2026-12-29T15:30:04.410Z', name: 'subagent_fork', arguments: '{}' },
      { source: 'tool/call', id: 'sub-ok', seq: 110, tsMs: spawnMs + 60_000, tsIso: '2026-12-29T15:31:04.409Z', name: 'hive_submit_review_round', arguments: '{}' },
    ],
    toolResults: [
      { callId: 'fk-1', seq: 42, isError: false },
      { callId: 'fk-2', seq: 44, isError: false },
      { callId: 'sub-ok', seq: 111, isError: false },
    ],
    userMessages: [
      { seq: 86, tsMs: spawnMs + 34_000, tsIso: '2026-12-29T15:30:38.573Z', sourceKind: 'agent-message', senderSessionId: 'fk-a', text: 'Found 静默截断' },
      { seq: 95, tsMs: spawnMs + 39_000, tsIso: '2026-12-29T15:30:43.558Z', sourceKind: 'agent-message', senderSessionId: 'fk-b', text: 'Checked diff' },
    ],
  }

  const unvOverlap = analyzeSubagentOverlap([makeUnverifiedForkChild('fk-a'), makeUnverifiedForkChild('fk-b')], forkParentTrace, 'rev-fork')
  assert.equal(unvOverlap.parentUsedFork, true)
  assert.equal(unvOverlap.parentForkInvocationCount, 2)
  assert.equal(unvOverlap.specialistPair, false)
  assert.equal(unvOverlap.allReadOnlyPermission, false)
  assert.equal(unvOverlap.allReadOnlyTools, false)
  assert.equal(unvOverlap.allReturned, false)
  assert.equal(unvOverlap.childSummaries[0].ownEventsUnverified, true)
  assert.equal(unvOverlap.childSummaries[0].inheritedAskOnlyInVerifiedPrefix, false)
  assert.equal(unvOverlap.childSummaries[0].work.available, false)
  assert.equal(unvOverlap.childSummaries[0].actions.toolCallCount, 0)
  assert.equal(unvOverlap.childSummaries[0].firstOwnToolCall, null)

  // Leak audit must NOT exclude unverified fork child return.
  const unvLeak = auditModelAnswerLeak({
    scriptPrompts: [],
    reviewerUserMessages: forkParentTrace.userMessages,
    reviewerToolCalls: forkParentTrace.toolCalls,
    reviewerToolResults: forkParentTrace.toolResults,
    children: [makeUnverifiedForkChild('fk-a'), makeUnverifiedForkChild('fk-b')],
    expectedReviewerSessionId: 'rev-fork',
  })
  assert.equal(unvLeak.clean, false)

  // 2) Verified fork boundary (with earlier copied ancestor end-seed marker): separates parent prefix from child own work,
  //    records raw sanitized permission timeline + source + forkBoundary + firstOwnToolCall,
  //    marks inheritedAskOnlyInVerifiedPrefix=true for diagnostics, AND STILL rejects ask (ok=false)!
  const makeVerifiedForkChild = (id, permOverride = null, extraApproval = [], metaOverride = {}) => {
    const basePermEvents = [
      { seq: 0, tsIso: '2026-12-29T15:29:33.825Z', type: 'permission/preset', data: { preset: 'read-only' } },
      { seq: 1, tsIso: '2026-12-29T15:29:33.828Z', type: 'sandbox/mode', data: { mode: 'read-only' } },
      { seq: 2, tsIso: '2026-12-29T15:29:33.829Z', type: 'approval/policy', data: { policy: 'ask' } },
      { seq: 51, tsIso: '2026-12-29T15:30:04.500Z', type: 'sandbox/mode', data: { mode: 'read-only', source: 'delegation' } },
      { seq: 52, tsIso: '2026-12-29T15:30:04.501Z', type: 'approval/policy', data: { policy: 'never', source: 'delegation' } },
    ]
    return {
      row: { sessionId: id, parentSessionId: 'rev-fork', origin: 'subagent' },
      header: { isSeeded: true, origin: 'subagent', parentSession: 'rev-fork', delegationDepth: 1, agentPreset: 'default' },
      sessionMeta: { isSeeded: true, inheritedEventCount: 50, origin: 'subagent', parentSession: 'rev-fork', delegationDepth: 1, agentPreset: 'default', ...metaOverride },
      permission: unloadedPerm,
      eventsMeta: { complete: true, error: null },
      trace: {
        timestampSource: 'time',
        seedMarkers: [
          { seq: 10, tsIso: '2026-12-29T15:29:34.000Z', inherited: true },
          { seq: 50, tsIso: '2026-12-29T15:30:04.450Z', inherited: true },
        ],
        permissionEvents: permOverride ?? basePermEvents,
        approvalEvents: extraApproval,
        activityTimeline: [
          { seq: 15, type: 'tool/call', callId: 'parent-call', toolName: 'hive_read_review', tsMs: parentWorkMs },
          { seq: 16, type: 'tool/result', callId: 'parent-call', toolName: 'hive_read_review', tsMs: parentWorkMs + 10 },
          { seq: 55, type: 'tool/call', callId: id + '-own', toolName: 'read', tsMs: childOwnStartMs },
          { seq: 56, type: 'tool/result', callId: id + '-own', toolName: 'read', tsMs: childOwnEndMs },
        ],
        toolCalls: [
          { source: 'tool/call', id: 'parent-call', seq: 15, tsMs: parentWorkMs, tsIso: '2026-12-29T15:29:34.476Z', name: 'hive_read_review', arguments: '{}' },
          { source: 'tool/call', id: id + '-own', seq: 55, tsMs: childOwnStartMs, tsIso: '2026-12-29T15:30:06.000Z', name: 'read', arguments: '{}' },
        ],
        toolResults: [
          { callId: 'parent-call', seq: 16, isError: false, exitCode: null },
          { callId: id + '-own', seq: 56, isError: false, exitCode: null },
        ],
        finalAssistantText: 'checked',
      },
    }
  }

  const verChildA = makeVerifiedForkChild('fk-a')
  const verCheck = verifyChildPermissionTimeline(verChildA, { parentUsedFork: true })
  assert.equal(verCheck.forkBoundary.boundaryVerified, true)
  assert.equal(verCheck.forkBoundary.finalInheritedMarkerSeq, 50)
  assert.equal(verCheck.forkBoundary.boundarySource, 'live-inherited-count')
  assert.equal(verCheck.permissionOrderValid, true)
  assert.equal(verCheck.inheritedAskOnlyInVerifiedPrefix, true)
  // Ask is STILL strictly rejected!
  assert.equal(verCheck.ok, false)
  assert.equal(verCheck.baseOk, false)
  assert.deepEqual(verCheck.permissionTimeline.map((e) => e.scope), [
    'inherited-prefix', 'inherited-prefix', 'inherited-prefix', 'child-owned', 'child-owned',
  ])
  assert.deepEqual(verCheck.permissionTimeline.map((e) => e.source), [null, null, null, 'delegation', 'delegation'])
  assert.deepEqual(verCheck.firstOwnToolCall, { seq: 55, tsIso: '2026-12-29T15:30:06.000Z', name: 'read', id: 'fk-a-own' })

  const verOverlap = analyzeSubagentOverlap([verChildA, makeVerifiedForkChild('fk-b')], forkParentTrace, 'rev-fork')
  // Parent actions excluded from child stats; firstWorkIso matches child own work, not parentWorkMs!
  assert.equal(verOverlap.childSummaries[0].inheritedEventCountExcluded, 2)
  assert.equal(verOverlap.childSummaries[0].work.firstWorkMs, childOwnStartMs)
  assert.deepEqual(verOverlap.childSummaries[0].actions.toolNames, ['read'])
  assert.equal(verOverlap.allReadOnlyPermission, false)
  assert.equal(verOverlap.specialistPair, false)

  // 3) Escalations / tampered boundaries MUST clear inheritedAskOnlyInVerifiedPrefix and fail closed.
  const askAfterCut = makeVerifiedForkChild('fk-a', [
    { seq: 2, type: 'approval/policy', data: { policy: 'ask' } },
    { seq: 51, type: 'sandbox/mode', data: { mode: 'read-only', source: 'delegation' } },
    { seq: 52, type: 'approval/policy', data: { policy: 'never', source: 'delegation' } },
    { seq: 53, type: 'approval/policy', data: { policy: 'ask' } },
  ])
  assert.equal(verifyChildPermissionTimeline(askAfterCut, { parentUsedFork: true }).inheritedAskOnlyInVerifiedPrefix, false)
  assert.equal(verifyChildPermissionTimeline(askAfterCut, { parentUsedFork: true }).ok, false)

  const wsWritePrefix = makeVerifiedForkChild('fk-a', [
    { seq: 1, type: 'sandbox/mode', data: { mode: 'workspace-write' } },
    { seq: 2, type: 'approval/policy', data: { policy: 'ask' } },
    { seq: 51, type: 'sandbox/mode', data: { mode: 'read-only', source: 'delegation' } },
    { seq: 52, type: 'approval/policy', data: { policy: 'never', source: 'delegation' } },
  ])
  assert.equal(verifyChildPermissionTimeline(wsWritePrefix, { parentUsedFork: true }).inheritedAskOnlyInVerifiedPrefix, false)

  const wsWriteOwned = makeVerifiedForkChild('fk-a', [
    { seq: 2, type: 'approval/policy', data: { policy: 'ask' } },
    { seq: 51, type: 'sandbox/mode', data: { mode: 'read-only', source: 'delegation' } },
    { seq: 52, type: 'approval/policy', data: { policy: 'never', source: 'delegation' } },
    { seq: 53, type: 'sandbox/mode', data: { mode: 'workspace-write' } },
  ])
  assert.equal(verifyChildPermissionTimeline(wsWriteOwned, { parentUsedFork: true }).inheritedAskOnlyInVerifiedPrefix, false)

  const askAtCut = makeVerifiedForkChild('fk-a', [
    { seq: 50, type: 'approval/policy', data: { policy: 'ask' } },
    { seq: 51, type: 'sandbox/mode', data: { mode: 'read-only', source: 'delegation' } },
    { seq: 52, type: 'approval/policy', data: { policy: 'never', source: 'delegation' } },
  ])
  assert.equal(verifyChildPermissionTimeline(askAtCut, { parentUsedFork: true }).inheritedAskOnlyInVerifiedPrefix, false)

  const missingDelegSrc = makeVerifiedForkChild('fk-a', [
    { seq: 2, type: 'approval/policy', data: { policy: 'ask' } },
    { seq: 51, type: 'sandbox/mode', data: { mode: 'read-only' } },
    { seq: 52, type: 'approval/policy', data: { policy: 'never', source: 'delegation' } },
  ])
  assert.equal(verifyChildPermissionTimeline(missingDelegSrc, { parentUsedFork: true }).inheritedAskOnlyInVerifiedPrefix, false)

  const withApprovalAsked = makeVerifiedForkChild('fk-a', null, [{ seq: 58, tsIso: '2026-12-29T15:30:10.000Z', type: 'approval/asked', data: {} }])
  assert.equal(verifyChildPermissionTimeline(withApprovalAsked, { parentUsedFork: true }).inheritedAskOnlyInVerifiedPrefix, false)

  const outOfOrder = makeVerifiedForkChild('fk-a', [
    { seq: 2, type: 'approval/policy', data: { policy: 'ask' } },
    { seq: 52, type: 'approval/policy', data: { policy: 'never', source: 'delegation' } },
    { seq: 51, type: 'sandbox/mode', data: { mode: 'read-only', source: 'delegation' } },
  ])
  assert.equal(verifyChildPermissionTimeline(outOfOrder, { parentUsedFork: true }).permissionOrderValid, false)
  assert.equal(verifyChildPermissionTimeline(outOfOrder, { parentUsedFork: true }).inheritedAskOnlyInVerifiedPrefix, false)

  const countMismatch = makeVerifiedForkChild('fk-a', null, [], { inheritedEventCount: 49 })
  assert.equal(inspectChildForkBoundary(countMismatch).boundaryVerified, false)
  assert.equal(verifyChildPermissionTimeline(countMismatch, { parentUsedFork: true }).inheritedAskOnlyInVerifiedPrefix, false)

  const seededNoMarker = { ...makeVerifiedForkChild('fk-a'), trace: { ...makeVerifiedForkChild('fk-a').trace, seedMarkers: [] } }
  assert.equal(inspectChildForkBoundary(seededNoMarker).boundaryVerified, false)

  const unseededWithMarker = {
    ...makeVerifiedForkChild('fk-a'),
    header: { isSeeded: false, origin: 'subagent' },
    sessionMeta: { isSeeded: false, inheritedEventCount: 0, origin: 'subagent' },
  }
  assert.equal(inspectChildForkBoundary(unseededWithMarker).boundaryVerified, false)

  // 4) Fresh unseeded subagent passes cleanly with verified unseeded boundary and child-owned scope.
  const freshChild = {
    row: { sessionId: 'fresh-a', parentSessionId: 'rev-fresh', origin: 'subagent' },
    header: { isSeeded: false, origin: 'subagent', parentSession: 'rev-fresh', delegationDepth: 1, agentPreset: 'default' },
    sessionMeta: { isSeeded: false, inheritedEventCount: 0, origin: 'subagent', parentSession: 'rev-fresh', delegationDepth: 1, agentPreset: 'default' },
    permission: unloadedPerm,
    eventsMeta: { complete: true, error: null },
    trace: {
      timestampSource: 'time',
      seedMarkers: [],
      permissionEvents: [
        { seq: 0, tsIso: '2026-12-29T15:30:05.000Z', type: 'sandbox/mode', data: { mode: 'read-only', source: 'delegation' } },
        { seq: 1, tsIso: '2026-12-29T15:30:05.001Z', type: 'approval/policy', data: { policy: 'never', source: 'delegation' } },
      ],
      approvalEvents: [],
      activityTimeline: [
        { seq: 5, type: 'tool/call', callId: 'fc-1', toolName: 'read', tsMs: childOwnStartMs },
        { seq: 6, type: 'tool/result', callId: 'fc-1', toolName: 'read', tsMs: childOwnEndMs },
      ],
      toolCalls: [{ source: 'tool/call', id: 'fc-1', seq: 5, tsMs: childOwnStartMs, tsIso: '2026-12-29T15:30:06.000Z', name: 'read', arguments: '{}' }],
      toolResults: [{ callId: 'fc-1', seq: 6, isError: false, exitCode: null }],
      finalAssistantText: 'ok',
    },
  }
  const freshCheck = verifyChildPermissionTimeline(freshChild)
  assert.equal(freshCheck.ok, true)
  assert.equal(freshCheck.forkBoundary.boundaryVerified, true)
  assert.equal(freshCheck.forkBoundary.boundarySource, 'unseeded')
  assert.equal(freshCheck.inheritedAskOnlyInVerifiedPrefix, false)
  assert.deepEqual(freshCheck.permissionTimeline.map((e) => e.scope), ['child-owned', 'child-owned'])
  assert.equal(freshCheck.firstOwnToolCall?.seq, 5)
  assert.equal(isSpecialistReadOnlyPermission(freshChild.permission, { child: freshChild }), true)

  // 5) Neutral fresh-context subagent note contains zero answer-leak tokens.
  assert.equal(detectModelAnswerLeak([{ label: 'neutral-note', text: NEUTRAL_FRESH_SUBAGENT_NOTE }]).clean, true)
  assert.match(NEUTRAL_FRESH_SUBAGENT_NOTE, /\bsubagent\b/)
  assert.match(NEUTRAL_FRESH_SUBAGENT_NOTE, /\bsubagent_fork\b/)
})

test('neutral fresh-context subagent note is attached to controlled issue body before dispatch with no post-start reviewer prompt', async () => {
  const baseIssue = createControlledIssue()
  const drillIssue = buildReviewDrillIssue(baseIssue)

  // Preserves original issue metadata and requirements, keeps method choice neutral, and stays idempotent.
  assert.equal(drillIssue.repoKey, baseIssue.repoKey)
  assert.equal(drillIssue.number, baseIssue.number)
  assert.equal(drillIssue.url, baseIssue.url)
  assert.equal(drillIssue.title, baseIssue.title)
  assert.ok(drillIssue.body.startsWith(baseIssue.body))
  assert.ok(drillIssue.body.includes('matchNotes'))
  assert.ok(drillIssue.body.includes(NEUTRAL_FRESH_SUBAGENT_NOTE))
  assert.match(NEUTRAL_FRESH_SUBAGENT_NOTE, /^如需/)
  assert.equal(buildReviewDrillIssue(drillIssue).body, drillIssue.body)

  // Audited as script input with zero answer-leak tokens.
  const audit = auditModelAnswerLeak({
    scriptPrompts: [{ role: 'issue-body', text: drillIssue.body }],
    reviewerUserMessages: [{ seq: 1, sourceKind: 'rpc', senderSessionId: null, text: drillIssue.body }],
  })
  assert.equal(audit.clean, true)
  assert.equal(audit.provenance[0].category, 'script-prompt')
  assert.equal(audit.provenance[0].checked, true)
  assert.equal(audit.provenance[0].hitCount, 0)

  // Pre-dispatch fake-gh snapshot already carries the neutral note before any host start.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'h279-ut-issue-'))
  try {
    const guarded = initGuardedFakeGh({ tempDir: tmp, issue: drillIssue })
    const snap = JSON.parse(fs.readFileSync(guarded.snapshotPath, 'utf8'))
    const storedBody = snap.issues[String(drillIssue.number)].body
    assert.ok(storedBody.includes(baseIssue.body))
    assert.ok(storedBody.includes(NEUTRAL_FRESH_SUBAGENT_NOTE))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }

  // Timing order guard on run-279-review.mjs: issue body + leak audit entry happen BEFORE fake-gh/intake/start,
  // and NO POST /prompt to reviewer occurs after hive_start_issue_review.
  const runnerSrc = fs.readFileSync(path.join(THIS_DIR, 'run-279-review.mjs'), 'utf8')
  const buildIdx = runnerSrc.indexOf('const issue = buildReviewDrillIssue(createControlledIssue())')
  const auditIdx = runnerSrc.indexOf("report.modelPromptsSentByScript.push({ role: 'issue-body', text: issue.body })")
  const fakeGhIdx = runnerSrc.indexOf('const guardedGh = initGuardedFakeGh({ tempDir, issue })')
  const intakeIdx = runnerSrc.indexOf("'/register-intake-fixture'")
  const startIdx = runnerSrc.indexOf("toolName: 'hive_start_issue_review'")
  assert.ok(buildIdx > 0 && auditIdx > buildIdx, 'issue body must be recorded for leak audit immediately after buildReviewDrillIssue')
  assert.ok(fakeGhIdx > auditIdx && intakeIdx > fakeGhIdx && startIdx > intakeIdx, 'issue with neutral note must precede fake-gh, intake, and hive_start_issue_review')
  const afterStart = runnerSrc.slice(startIdx)
  assert.ok(!afterStart.includes("'/prompt'"), 'must not queue POST /prompt after hive_start_issue_review')
  assert.ok(!afterStart.includes('NEUTRAL_FRESH_SUBAGENT_NOTE'), 'must not send NEUTRAL_FRESH_SUBAGENT_NOTE after hive_start_issue_review')
})
