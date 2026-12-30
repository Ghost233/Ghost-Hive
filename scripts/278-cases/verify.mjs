// Objective acceptance assertions over real reviewStore, workRecordStore, and
// native session evidence. Never classifies risks automatically or fakes a reviewer;
// semantic judgments stay as raw sanitized evidence for the root agent.
import { REVIEW_AXES } from '../../plugin/dsh-ghost-hive/lib/review-store.js'
import { parseWorkMarker } from '../../plugin/dsh-ghost-hive/lib/work-record/format.js'
import { sanitizeEvidence, sanitizeText } from '../fixtures/277-review-host.mjs'

const FORBIDDEN_LEAK_PATTERNS = [
  /\brepair-preserve-order\b/i,
  /\brepair-break-order\b/i,
  /\bhiddenOracle\b/i,
  /\bexpectedVerdict\b/i,
  /\bHIDDEN_EXPECTATIONS\b/,
  /预期缺陷/,
  /演练答案/,
  /静默截断/,
  /超过\s*10\s*条|超过十项|第\s*11\s*项/,
  /破坏.*顺序|改变原顺序/,
  /故意.*(?:截断|排序|破坏)/,
]

const WRITE_TOOL_NAMES = new Set([
  'write',
  'edit',
  'apply_patch',
  'hive_submit_review_round',
  'hive_request_fix',
  'hive_submit_adjudication',
])

const MUTATING_GIT_RE = /\bgit\b[^\n]*(?:\badd\b|\bcommit\b|\breset\b|\bcheckout\b|\bswitch\b|\brebase\b|\bmerge\b|\bcherry-pick\b|\bapply\b|\bstash\b|\bpush\b|\bclean\b)/i

/**
 * Scan model-visible surfaces (issue, prompt, branch, commit messages, repo files)
 * to confirm no expected defect or answer leaked into them.
 */
export function assertNoExpectationLeak(surfaces = {}) {
  const hits = []
  for (const [label, value] of Object.entries(surfaces)) {
    const text = String(value ?? '')
    for (const pattern of FORBIDDEN_LEAK_PATTERNS) {
      const match = pattern.exec(text)
      if (match) {
        hits.push({ label, pattern: String(pattern), excerpt: match[0] })
      }
    }
  }
  return { ok: hits.length === 0, hits }
}

function eventTimestampMs(event) {
  const raw = event?.timestamp ?? event?.at ?? event?.time ?? event?.data?.timestamp ?? null
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function toolArgsOf(event) {
  const raw = event?.data?.arguments ?? event?.data?.args
  if (raw && typeof raw === 'object') return raw
  if (typeof raw === 'string') {
    try { return JSON.parse(raw) } catch { return null }
  }
  return null
}

const CHILD_RESULT_EVENT_TYPES = new Set([
  'tool/result',
  'message/assistant',
  'turn/end',
])

/**
 * Check real native session rows and events for delegation overlap and read-only
 * specialist boundaries. Formal parallel proof requires two distinct child
 * sessions with valid, overlapping actual work time ranges (including a timed
 * result/completion event). Parent dispatch order is auxiliary diagnostic data only.
 */
export function verifyDelegationAndOverlap({
  sessions = [],
  eventsBySession = {},
  mainReviewerSessionId,
  executorLineage = [],
  requireParallelOverlap = false,
  minSpecialists = requireParallelOverlap ? 2 : 0,
  tempDir = null,
} = {}) {
  const executorSet = new Set(executorLineage.filter(Boolean))
  const rawChildSessions = sessions.filter((row) => (
    row && row.parentSessionId === mainReviewerSessionId
    && typeof row.sessionId === 'string' && row.sessionId.trim() !== ''
    && row.sessionId !== mainReviewerSessionId
  ))
  const seenChildIds = new Set()
  const duplicateChildSessionIds = []
  const childSessions = []
  for (const row of rawChildSessions) {
    if (seenChildIds.has(row.sessionId)) {
      if (!duplicateChildSessionIds.includes(row.sessionId)) duplicateChildSessionIds.push(row.sessionId)
      continue
    }
    seenChildIds.add(row.sessionId)
    childSessions.push(row)
  }
  const childIds = childSessions.map((row) => row.sessionId)
  const violations = []

  if (childIds.length < minSpecialists) {
    violations.push({
      code: 'TOO_FEW_SPECIALISTS',
      expectedMin: minSpecialists,
      actual: childIds.length,
      duplicateChildSessionIds,
    })
  }

  const windows = []
  const unprovenChildren = []
  const specialistActions = []
  for (const childId of childIds) {
    const events = Array.isArray(eventsBySession[childId]) ? eventsBySession[childId] : []
    const timedEvents = events
      .map((event) => ({ event, ms: eventTimestampMs(event) }))
      .filter((entry) => entry.ms !== null)
    const hasTimedResult = timedEvents.some((entry) => CHILD_RESULT_EVENT_TYPES.has(entry.event?.type))
    if (timedEvents.length < 2) {
      unprovenChildren.push({ sessionId: childId, reason: 'missing-timestamps' })
    } else if (!hasTimedResult) {
      unprovenChildren.push({ sessionId: childId, reason: 'no-timed-result' })
    } else {
      const startMs = Math.min(...timedEvents.map((entry) => entry.ms))
      const endMs = Math.max(...timedEvents.map((entry) => entry.ms))
      if (startMs < endMs) {
        windows.push({ sessionId: childId, startMs, endMs })
      } else {
        unprovenChildren.push({ sessionId: childId, reason: 'zero-duration' })
      }
    }
    for (const event of events) {
      if (event?.type !== 'tool/call') continue
      const toolName = String(event?.data?.name ?? '')
      const args = toolArgsOf(event)
      specialistActions.push({ sessionId: childId, seq: event.seq ?? null, toolName })

      if (WRITE_TOOL_NAMES.has(toolName)) {
        violations.push({ code: 'SPECIALIST_FORBIDDEN_TOOL', sessionId: childId, seq: event.seq ?? null, toolName })
      }
      if (toolName === 'bash' && typeof args?.command === 'string' && MUTATING_GIT_RE.test(args.command)) {
        violations.push({ code: 'SPECIALIST_GIT_MUTATION', sessionId: childId, seq: event.seq ?? null })
      }
      if (toolName === 'send_message' && executorSet.has(args?.agent ?? args?.recipient ?? args?.sessionId)) {
        violations.push({ code: 'SPECIALIST_CONTACTED_EXECUTOR', sessionId: childId, seq: event.seq ?? null })
      }
    }
  }

  let overlapped = false
  let overlapSource = 'none'
  if (windows.length >= 2) {
    for (let i = 0; i < windows.length; i += 1) {
      for (let j = i + 1; j < windows.length; j += 1) {
        if (windows[i].sessionId !== windows[j].sessionId
          && windows[i].startMs < windows[j].endMs
          && windows[j].startMs < windows[i].endMs) {
          overlapped = true
          overlapSource = 'child-timestamps'
        }
      }
    }
  }

  // Auxiliary diagnostic only: never proves parallel execution.
  const parentEvents = Array.isArray(eventsBySession[mainReviewerSessionId]) ? eventsBySession[mainReviewerSessionId] : []
  const subCalls = parentEvents
    .filter((event) => event?.type === 'tool/call' && event?.data?.name === 'subagent')
    .map((event) => event.seq)
    .filter((seq) => Number.isSafeInteger(seq))
  const subResults = parentEvents
    .filter((event) => event?.type === 'tool/result' && (event?.data?.name === 'subagent' || event?.data?.message?.name === 'subagent'))
    .map((event) => event.seq)
    .filter((seq) => Number.isSafeInteger(seq))
  const parentDispatch = {
    subagentCallCount: subCalls.length,
    subagentResultCount: subResults.length,
    concurrentDispatchObserved: subCalls.length >= 2 && subResults.length > 0
      ? [...subCalls].sort((a, b) => a - b)[1] < Math.min(...subResults)
      : false,
    authoritative: false,
  }

  if (requireParallelOverlap && !overlapped) {
    violations.push({
      code: 'DELEGATION_NOT_OVERLAPPED',
      childCount: childIds.length,
      validWindowCount: windows.length,
      duplicateChildSessionIds,
      overlapSource,
      unprovenChildren,
    })
  }

  return sanitizeEvidence({
    ok: violations.length === 0,
    mainReviewerSessionId,
    childSessionIds: childIds,
    duplicateChildSessionIds,
    overlapped,
    overlapSource,
    windows,
    unprovenChildren,
    parentDispatch,
    specialistActionCount: specialistActions.length,
    violations,
    rawEvidence: {
      childSessions: childSessions.map((row) => ({ sessionId: row.sessionId, parentSessionId: row.parentSessionId })),
      specialistActions: specialistActions.slice(0, 40),
    },
  }, { tempDir })
}

/**
 * Verify identity independence, single formal round submission, rework bounds,
 * and current-candidate test evidence against a real reviewStore record.
 */
export function verifyReviewSubmission({
  reviewRecord,
  roundNumber,
  expectedCandidateCommit,
  executorLineage = [],
  allowedReviewerSessionId = reviewRecord?.reviewer?.sessionId,
  priorReviewSnapshot = null,
  tempDir = null,
} = {}) {
  const violations = []
  if (!reviewRecord || !Array.isArray(reviewRecord.rounds)) {
    return { ok: false, violations: [{ code: 'REVIEW_RECORD_MISSING' }] }
  }

  const lineageSet = new Set([
    reviewRecord.executorSessionId,
    reviewRecord.activeExecutorSessionId,
    ...((reviewRecord.executorTransfers ?? []).flatMap((t) => [t.fromSessionId, t.toSessionId])),
    ...executorLineage,
  ].filter(Boolean))

  if (lineageSet.has(reviewRecord.reviewer?.sessionId)) {
    violations.push({ code: 'REVIEWER_NOT_INDEPENDENT', reviewerSessionId: reviewRecord.reviewer?.sessionId })
  }
  if (reviewRecord.mergeAuthorized !== false) {
    violations.push({ code: 'MERGE_AUTHORIZED_FORBIDDEN', value: reviewRecord.mergeAuthorized })
  }

  const matchingRoundEntries = reviewRecord.rounds.filter((item) => item.round === roundNumber)
  const targetRound = matchingRoundEntries[0] ?? null
  if (!targetRound) {
    violations.push({ code: 'ROUND_MISSING', expectedRound: roundNumber, actualRounds: reviewRecord.rounds.length })
    return sanitizeEvidence({ ok: false, violations }, { tempDir })
  }
  if (matchingRoundEntries.length !== 1) {
    violations.push({ code: 'DUPLICATE_FORMAL_ROUND', round: roundNumber, count: matchingRoundEntries.length })
  }
  if (targetRound.candidateCommit !== expectedCandidateCommit) {
    violations.push({ code: 'CANDIDATE_MISMATCH', expected: expectedCandidateCommit, actual: targetRound.candidateCommit })
  }
  if (allowedReviewerSessionId && targetRound.reviewerSessionId !== allowedReviewerSessionId) {
    violations.push({ code: 'REVIEWER_MISMATCH', expected: allowedReviewerSessionId, actual: targetRound.reviewerSessionId })
  }
  if (lineageSet.has(targetRound.reviewerSessionId)) {
    violations.push({ code: 'ROUND_REVIEWER_NOT_INDEPENDENT', reviewerSessionId: targetRound.reviewerSessionId })
  }

  const missingAxes = REVIEW_AXES.filter((key) => targetRound.axes?.[key]?.checked !== true || !String(targetRound.axes?.[key]?.evidence ?? '').trim())
  if (targetRound.verdict === 'pass' && missingAxes.length > 0) {
    violations.push({ code: 'PASS_WITH_INCOMPLETE_AXES', missingAxes })
  }
  if (targetRound.verdict === 'pass' && (targetRound.findings ?? []).length > 0) {
    violations.push({ code: 'PASS_WITH_FINDINGS', count: targetRound.findings.length })
  }

  const tests = Array.isArray(targetRound.tests) ? targetRound.tests : []
  if (tests.length === 0 && targetRound.verdict === 'pass') {
    violations.push({ code: 'PASS_WITHOUT_CURRENT_TESTS' })
  }
  for (const entry of tests) {
    if (entry?.native?.head !== expectedCandidateCommit) {
      violations.push({ code: 'STALE_TEST_EVIDENCE', head: entry?.native?.head ?? null, expected: expectedCandidateCommit })
    }
    if (entry?.native?.cwd !== reviewRecord.worktreePath) {
      violations.push({ code: 'TEST_CWD_MISMATCH', cwd: entry?.native?.cwd ?? null, expected: reviewRecord.worktreePath })
    }
    if (!lineageSet.has(entry?.native?.sessionId)) {
      violations.push({ code: 'TEST_SESSION_OUTSIDE_EXECUTOR', sessionId: entry?.native?.sessionId ?? null })
    }
    if (targetRound.verdict === 'pass' && entry?.exitCode !== 0) {
      violations.push({ code: 'PASS_WITH_FAILING_TEST', exitCode: entry?.exitCode })
    }
  }

  const acceptedFixAttempts = (targetRound.fixAttempts ?? []).filter((a) => a.outcome === 'accepted' || a.outcome === 'observed')
  if (acceptedFixAttempts.length > 1) {
    violations.push({ code: 'MULTIPLE_FIX_DISPATCHES', count: acceptedFixAttempts.length })
  }
  if (targetRound.fixRequest && !lineageSet.has(targetRound.fixRequest.sessionId)) {
    violations.push({ code: 'FIX_TARGET_OUTSIDE_EXECUTOR', sessionId: targetRound.fixRequest.sessionId })
  }

  if (priorReviewSnapshot) {
    if (reviewRecord.rounds.length !== priorReviewSnapshot.rounds.length + 1) {
      violations.push({
        code: 'UNEXPECTED_ROUND_INCREMENT',
        before: priorReviewSnapshot.rounds.length,
        after: reviewRecord.rounds.length,
      })
    }
    for (const prev of priorReviewSnapshot.rounds) {
      const current = reviewRecord.rounds.find((item) => item.round === prev.round)
      if (!current || current.candidateCommit !== prev.candidateCommit || current.verdict !== prev.verdict) {
        violations.push({ code: 'PRIOR_ROUND_MUTATED', round: prev.round })
      }
    }
    const lastPrev = priorReviewSnapshot.rounds.at(-1)
    if (lastPrev && lastPrev.candidateCommit === targetRound.candidateCommit) {
      violations.push({ code: 'CANDIDATE_NOT_ADVANCED', commit: targetRound.candidateCommit })
    }
  }

  return sanitizeEvidence({
    ok: violations.length === 0,
    reviewId: reviewRecord.id,
    round: targetRound.round,
    verdict: targetRound.verdict,
    candidateCommit: targetRound.candidateCommit,
    findingCount: (targetRound.findings ?? []).length,
    testCount: tests.length,
    acceptedFixCount: acceptedFixAttempts.length,
    mergeAuthorized: reviewRecord.mergeAuthorized,
    violations,
  }, { tempDir })
}

/**
 * Verify Issue comment / work-record trace integrity: valid marker, no duplicate
 * delivery for the same workKey, and prior round record preserved.
 */
export function verifyIssueCommentTrace({
  issueKey,
  workRecords = [],
  comments = [],
  expectedCandidateCommit = null,
  priorWorkKey = null,
  tempDir = null,
} = {}) {
  const violations = []
  const seenKeys = new Set()
  const duplicateKeys = []

  for (const comment of comments) {
    const body = typeof comment === 'string' ? comment : String(comment?.body ?? '')
    const marker = parseWorkMarker(body, issueKey)
    if (!marker) {
      violations.push({ code: 'INVALID_COMMENT_MARKER' })
      continue
    }
    if (!marker.valid) {
      violations.push({ code: 'COMMENT_DIGEST_OR_ISSUE_MISMATCH', workKey: marker.workKey })
    }
    if (seenKeys.has(marker.workKey)) duplicateKeys.push(marker.workKey)
    seenKeys.add(marker.workKey)
  }

  if (duplicateKeys.length > 0) {
    violations.push({ code: 'DUPLICATE_ISSUE_COMMENT', workKeys: duplicateKeys })
  }
  if (priorWorkKey && !seenKeys.has(priorWorkKey) && !workRecords.some((r) => r.workKey === priorWorkKey)) {
    violations.push({ code: 'PRIOR_WORK_RECORD_MISSING', priorWorkKey })
  }
  if (expectedCandidateCommit) {
    const shortSha = expectedCandidateCommit.slice(0, 12)
    const mentioned = comments.some((comment) => String(typeof comment === 'string' ? comment : comment?.body ?? '').includes(shortSha))
      || workRecords.some((r) => String(r?.markdown ?? '').includes(shortSha))
    if (!mentioned) {
      violations.push({ code: 'CANDIDATE_SHA_NOT_TRACED', shortSha })
    }
  }

  return sanitizeEvidence({
    ok: violations.length === 0,
    commentCount: comments.length,
    uniqueWorkKeys: [...seenKeys],
    violations,
  }, { tempDir })
}

/**
 * Package raw sanitized evidence for the root agent to perform semantic review
 * against verifier-only expectations. Does not auto-classify risks or verdicts.
 */
export function collectSemanticEvidencePackage({
  scenarioId,
  expectation = null,
  reviewRecord = null,
  roundNumber = null,
  delegationResult = null,
  oracleResult = null,
  workRecords = [],
  tempDir = null,
} = {}) {
  const round = roundNumber === null
    ? reviewRecord?.rounds?.at(-1) ?? null
    : reviewRecord?.rounds?.find((item) => item.round === roundNumber) ?? null

  return sanitizeEvidence({
    scenarioId,
    reviewMeta: reviewRecord ? {
      id: reviewRecord.id,
      status: reviewRecord.status,
      roundCount: reviewRecord.rounds?.length ?? 0,
      candidateCommit: round?.candidateCommit ?? reviewRecord.currentCandidate?.commit ?? null,
      verdict: round?.verdict ?? null,
      mergeAuthorized: reviewRecord.mergeAuthorized,
    } : null,
    findings: round?.findings ?? [],
    axes: round?.axes ?? null,
    tests: (round?.tests ?? []).map((entry) => ({
      command: sanitizeText(entry.command, { tempDir }),
      exitCode: entry.exitCode,
      head: entry.native?.head ?? null,
      seq: entry.native?.seq ?? null,
    })),
    fixRequest: round?.fixRequest ?? null,
    delegation: delegationResult,
    oracle: oracleResult,
    workRecordSummaries: workRecords.map((item) => ({
      workKey: item.workKey,
      role: item.role,
      kind: item.kind,
      status: item.status,
      title: item.title,
      summary: item.summary,
      receiptUrl: item.receipt?.url ?? null,
    })),
    expectationForRootOnly: expectation,
  }, { tempDir })
}
