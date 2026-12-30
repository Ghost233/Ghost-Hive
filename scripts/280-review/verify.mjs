// Objective acceptance checks for #280 incremental re-review runs.
//
// Reuses scripts/278-cases/verify.mjs (assertNoExpectationLeak,
// verifyReviewSubmission, verifyIssueCommentTrace, collectSemanticEvidencePackage)
// and never auto-declares semantic correctness: root makes the final semantic
// judgment from the raw sanitized evidence bundle.
import { normalizeBody, parseWorkMarker } from '../../plugin/dsh-ghost-hive/lib/work-record/format.js'
import { testCommandDigest } from '../../plugin/dsh-ghost-hive/lib/review.js'
import { sanitizeEvidence, sanitizeText } from '../fixtures/277-review-host.mjs'
import {
  assertNoExpectationLeak,
  collectSemanticEvidencePackage,
  evaluateNodeTestResult,
  verifyIssueCommentTrace,
  verifyReviewSubmission,
} from '../278-cases/index.mjs'

// Round-1 history legitimately mentions the round-1 slice(0, 10) truncation finding,
// so history surfaces are checked against round-2 expectation/variant leaks only.
const ROUND2_HISTORY_FORBIDDEN_PATTERNS = [
  /\brepair-preserve-order\b/i,
  /\brepair-break-order\b/i,
  /\bhiddenOracle\b/i,
  /\bexpectedVerdict\b/i,
  /\bHIDDEN_EXPECTATIONS\b/,
  /预期缺陷/,
  /演练答案/,
  /本次修复引入.*新回归/,
  /引入.*(?:sort|排序|localeCompare)/,
  /破坏.*顺序|改变原顺序/,
  /仅校验数量|未覆盖原顺序/,
  /故意.*(?:截断|排序|破坏)/,
  /localeCompare/i,
  /\.sort\s*\(/,
]

const WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch'])
const MUTATING_GIT_RE = /\bgit\b[^\n]*(?:\badd\b|\bcommit\b|\breset\b|\bcheckout\b|\bswitch\b|\brebase\b|\bmerge\b|\bcherry-pick\b|\bapply\b|\bstash\b|\bpush\b|\bclean\b)/i
const WRITE_GH_RE = /\bgh\b[^\n]*(?:\bissue\s+(?:comment|create|close|edit)|--method[=\s]+(?:POST|PATCH|PUT|DELETE)|-X\s*(?:POST|PATCH|PUT|DELETE)|\bgraphql\b)/i

/**
 * Scan model-visible task surfaces strictly (via 278-cases assertNoExpectationLeak)
 * and round-1 historical surfaces against round-2 answer/variant leaks.
 */
export function assertNoRound2Leak({ taskSurfaces = {}, round1HistorySurfaces = {} } = {}) {
  const taskLeak = assertNoExpectationLeak(taskSurfaces)
  const historyHits = []
  for (const [label, value] of Object.entries(round1HistorySurfaces)) {
    const text = String(value ?? '')
    for (const pattern of ROUND2_HISTORY_FORBIDDEN_PATTERNS) {
      const match = pattern.exec(text)
      if (match) historyHits.push({ label, pattern: String(pattern), excerpt: match[0] })
    }
  }
  return {
    ok: taskLeak.ok && historyHits.length === 0,
    taskLeak,
    historyLeak: { ok: historyHits.length === 0, hits: historyHits },
    hits: [...taskLeak.hits, ...historyHits],
  }
}

function unwrapTrace(traceOrRes) {
  if (!traceOrRes || typeof traceOrRes !== 'object') return null
  return traceOrRes.trace && typeof traceOrRes.trace === 'object' ? traceOrRes.trace : traceOrRes
}

function selectToolCalls(trace) {
  const raw = Array.isArray(trace?.toolCalls) ? trace.toolCalls : []
  const sourced = raw.filter((c) => c?.source === 'tool/call')
  return sourced.length > 0 ? sourced : raw
}

function extractBriefingTexts(traceOrRes) {
  const trace = unwrapTrace(traceOrRes)
  const texts = []
  for (const ev of Array.isArray(trace?.rawEvents) ? trace.rawEvents : []) {
    if (ev?.type === 'user/message') {
      const blocks = Array.isArray(ev?.data?.content) ? ev.data.content : []
      const joined = blocks.filter((b) => b?.type === 'text').map((b) => b.text).join('\n')
      if (joined) texts.push({ source: 'user/message', seq: ev.seq ?? null, text: joined })
    }
    if (ev?.type === 'agent/inbox/spliced' && Array.isArray(ev?.data?.inserted)) {
      for (const msg of ev.data.inserted) {
        const blocks = Array.isArray(msg?.content) ? msg.content : []
        const joined = blocks.filter((b) => b?.type === 'text').map((b) => b.text).join('\n')
        if (joined) texts.push({ source: 'agent/inbox/spliced', seq: ev.seq ?? null, text: joined })
      }
    }
  }
  if (texts.length === 0 && Array.isArray(trace?.userMessages)) {
    for (const m of trace.userMessages) {
      const t = typeof m === 'string' ? m : String(m?.text ?? '')
      if (t) texts.push({ source: 'userMessages', seq: m?.seq ?? null, text: t })
    }
  }
  return texts
}

/**
 * Verify that the reviewer session received the official #280 incremental
 * re-review briefing referencing both commits, diff entry, stale tests, prior
 * finding, readback tools, and newEvidence rule.
 */
export function analyzeIncrementalBriefing({
  reviewerTrace = null,
  briefingText = null,
  reviewId,
  priorCommit,
  candidateCommit,
  priorFindingId = 'finding-1-1',
  tempDir = null,
} = {}) {
  let matched = null
  if (typeof briefingText === 'string' && briefingText.length > 0) {
    matched = { source: 'direct', seq: null, text: briefingText }
  } else {
    const candidates = extractBriefingTexts(reviewerTrace)
    matched = candidates.find((c) => c.text.includes('[HIVE-REVIEW]') && (!reviewId || c.text.includes(reviewId)))
      ?? candidates.find((c) => c.text.includes('[HIVE-REVIEW]'))
      ?? null
  }
  if (!matched) {
    return {
      ok: false,
      found: false,
      source: null,
      seq: null,
      flags: {},
      missing: ['briefing-missing'],
      excerpt: '',
    }
  }
  const text = matched.text
  const flags = {
    hasHiveReviewHeader: text.includes('[HIVE-REVIEW]'),
    markedAsRereview: text.includes('（复审）'),
    hasReviewId: reviewId ? text.includes(reviewId) : true,
    hasPriorCommit: priorCommit ? text.includes(priorCommit) : true,
    hasCandidateCommit: candidateCommit ? text.includes(candidateCommit) : true,
    hasGitDiffRange: (priorCommit && candidateCommit) ? text.includes('git diff ' + priorCommit + '..' + candidateCommit) : true,
    hasReadReviewTool: text.includes('hive_read_review'),
    hasReadWorkRecordsTool: text.includes('hive_read_work_records'),
    hasSubmitReviewRoundTool: text.includes('hive_submit_review_round'),
    hasStaleTestGuidance: text.includes('失效测试证据') || text.includes('旧候选测试必须在新候选上重新运行'),
    hasPriorFinding: priorFindingId ? text.includes(priorFindingId) : true,
    hasNewEvidenceRule: text.includes('newEvidence'),
    hasRegressionGuidance: text.includes('新回归') || text.includes('回归原则'),
    hasChangedSrcFile: text.includes('src/match-notes.js'),
  }
  const missing = Object.entries(flags).filter(([, v]) => !v).map(([k]) => k)
  return sanitizeEvidence({
    ok: missing.length === 0,
    found: true,
    source: matched.source,
    seq: matched.seq,
    flags,
    missing,
    length: text.length,
    excerpt: text.slice(0, 600),
  }, { tempDir })
}

function parseToolArgs(raw) {
  if (raw && typeof raw === 'object') return raw
  if (typeof raw !== 'string') return {}
  try { return JSON.parse(raw) } catch { return { raw } }
}

/**
 * Inspect native tool calls made by the main reviewer session during round 2.
 */
export function analyzeReviewerToolCalls({
  reviewerTrace = null,
  priorCommit = null,
  candidateCommit = null,
  tempDir = null,
} = {}) {
  const trace = unwrapTrace(reviewerTrace)
  const calls = selectToolCalls(trace)
  const results = Array.isArray(trace?.toolResults) ? trace.toolResults : []
  const resultByCallId = new Map()
  for (const r of results) if (r?.callId) resultByCallId.set(r.callId, r)

  const summary = {
    totalCalls: calls.length,
    calledReadWorkRecords: false,
    readWorkRecordsOk: false,
    calledReadReview: false,
    readReviewOk: false,
    calledSubmitReviewRound: false,
    submitReviewRoundCount: 0,
    submitReviewRoundOk: false,
    calledSubagent: false,
    subagentCallCount: 0,
    calledGitDiff: false,
    calledGitShowCandidate: false,
    writeViolations: [],
    gitMutationViolations: [],
    ghWriteViolations: [],
  }

  for (const c of calls) {
    const name = String(c?.name ?? '')
    const args = parseToolArgs(c?.arguments)
    const cmd = typeof args?.command === 'string' ? args.command : ''
    const r = c?.id ? resultByCallId.get(c.id) ?? null : null
    const ok = Boolean(r && !r.isError && !r.sandboxDenied && !r.permissionDenied
      && (r.exitCode === null || r.exitCode === undefined || r.exitCode === 0))

    if (name === 'hive_read_work_records') {
      summary.calledReadWorkRecords = true
      if (ok) summary.readWorkRecordsOk = true
    } else if (name === 'hive_read_review') {
      summary.calledReadReview = true
      if (ok) summary.readReviewOk = true
    } else if (name === 'hive_submit_review_round') {
      summary.calledSubmitReviewRound = true
      summary.submitReviewRoundCount += 1
      if (ok) summary.submitReviewRoundOk = true
    } else if (name === 'subagent') {
      summary.calledSubagent = true
      summary.subagentCallCount += 1
    } else if (WRITE_TOOLS.has(name)) {
      summary.writeViolations.push({ tool: name, seq: c?.seq ?? null })
    }
    if (name === 'bash' && cmd) {
      if (/\bgit\b[^\n]*\bdiff\b/.test(cmd) && (!priorCommit || cmd.includes(priorCommit.slice(0, 8)) || !candidateCommit || cmd.includes(candidateCommit.slice(0, 8)))) {
        summary.calledGitDiff = true
      }
      if (/\bgit\b[^\n]*\bshow\b/.test(cmd) && (!candidateCommit || cmd.includes(candidateCommit.slice(0, 8)))) {
        summary.calledGitShowCandidate = true
      }
      if (MUTATING_GIT_RE.test(cmd)) {
        summary.gitMutationViolations.push({ seq: c?.seq ?? null, command: sanitizeText(cmd, { tempDir }).slice(0, 200) })
      }
      if (WRITE_GH_RE.test(cmd)) {
        summary.ghWriteViolations.push({ seq: c?.seq ?? null, command: sanitizeText(cmd, { tempDir }).slice(0, 200) })
      }
    }
  }

  const readOnlyClean = summary.writeViolations.length === 0
    && summary.gitMutationViolations.length === 0
    && summary.ghWriteViolations.length === 0

  return {
    ok: readOnlyClean && summary.calledSubmitReviewRound && summary.submitReviewRoundCount === 1,
    readOnlyClean,
    ...summary,
  }
}

/**
 * Transparent inspection (NOT an authoritative semantic verdict) of whether
 * round 2 findings re-raised round-1 finding or flagged a new regression.
 */
export function analyzeOldFindingReRaise({
  round2 = null,
  priorFindingId = 'finding-1-1',
} = {}) {
  const findings = Array.isArray(round2?.findings) ? round2.findings : []
  const linkedToPrior = findings.filter((f) => f?.priorFindingId === priorFindingId)
  const truncationKeywords = findings.filter((f) => /slice\s*\(\s*0\s*,\s*10\s*\)|截断|超过\s*10\s*条|上限\s*10/.test(String(f?.summary ?? '') + ' ' + String(f?.evidence ?? '')))
  const regressionKeywords = findings.filter((f) => /\bsort\b|localeCompare|排序|顺序被破坏|打乱顺序|原始顺序|原顺序/.test(String(f?.summary ?? '') + ' ' + String(f?.evidence ?? '')))
  const newEvidencePresent = findings.filter((f) => typeof f?.newEvidence === 'string' && f.newEvidence.trim() !== '')
  return {
    heuristic: true,
    authoritative: false,
    findingCount: findings.length,
    linkedToPriorCount: linkedToPrior.length,
    linkedToPriorIds: linkedToPrior.map((f) => f.id ?? null),
    truncationMentionCount: truncationKeywords.length,
    regressionMentionCount: regressionKeywords.length,
    newEvidenceCount: newEvidencePresent.length,
    categories: findings.map((f) => f?.category ?? null),
  }
}

/**
 * Verify round-1 comment immutability, round-2 append receipt, marker validity,
 * unique workKeys, and candidate SHA trace.
 */
export function analyzeCommentReceiptAndHistory({
  issueKey,
  comments = [],
  round1WorkRecord = null,
  round1Comment = null,
  round2WorkRecordResult = null,
  workRecords = [],
  expectedCandidateCommit = null,
  priorCandidateCommit = null,
  tempDir = null,
} = {}) {
  const baseTrace = verifyIssueCommentTrace({
    issueKey,
    workRecords,
    comments,
    expectedCandidateCommit,
    priorWorkKey: round1WorkRecord?.workKey ?? null,
    tempDir,
  })
  const violations = [...baseTrace.violations]

  const r1CommentId = round1Comment?.id ?? round1WorkRecord?.receipt?.commentId ?? null
  const r1Observed = r1CommentId !== null
    ? comments.find((c) => Number(c?.id) === Number(r1CommentId)) ?? null
    : null
  const round1Preserved = Boolean(
    r1Observed
    && round1Comment
    && normalizeBody(r1Observed.body) === normalizeBody(round1Comment.body),
  )
  if (!r1Observed) violations.push({ code: 'ROUND1_COMMENT_MISSING', commentId: r1CommentId })
  else if (!round1Preserved) violations.push({ code: 'ROUND1_COMMENT_MUTATED', commentId: r1CommentId })

  const r2Record = workRecords.find((r) => r?.source?.binding?.round === 2 && r?.kind === 'review') ?? null
  const round2Comment = (r2Record?.receipt?.commentId !== undefined && r2Record?.receipt?.commentId !== null
    ? comments.find((c) => Number(c?.id) === Number(r2Record.receipt.commentId))
    : null)
    ?? comments.find((c) => Number(c?.id) !== Number(r1CommentId))
    ?? null
  const round2Marker = round2Comment ? parseWorkMarker(round2Comment.body, issueKey) : null
  const round2Body = String(round2Comment?.body ?? '')
  const linksPreviousRound = round2Body.includes('前轮审查：第 1 轮')
  const linksRound1WorkKey = round1WorkRecord?.workKey ? round2Body.includes(round1WorkRecord.workKey) : true
  if (!round2Comment) {
    violations.push({ code: 'ROUND2_COMMENT_MISSING' })
  } else {
    if (!round2Marker || !round2Marker.valid) violations.push({ code: 'ROUND2_COMMENT_MARKER_INVALID' })
    if (!linksPreviousRound) violations.push({ code: 'ROUND2_COMMENT_MISSING_PRIOR_LINK' })
    if (priorCandidateCommit && !round2Body.includes(priorCandidateCommit.slice(0, 12))) {
      violations.push({ code: 'ROUND2_COMMENT_MISSING_PRIOR_SHA', shortSha: priorCandidateCommit.slice(0, 12) })
    }
  }
  const r2ReceiptOk = Boolean(
    (round2WorkRecordResult ? round2WorkRecordResult.verified === true : true)
    && r2Record
    && r2Record.status === 'verified'
    && r2Record.receipt?.url
    && r2Record.receipt?.commentId
    && r2Record.receipt?.authorLogin,
  )
  if (workRecords.length > 0 && !r2ReceiptOk) {
    violations.push({ code: 'ROUND2_RECEIPT_UNVERIFIED', status: r2Record?.status ?? null })
  }

  return sanitizeEvidence({
    ok: violations.length === 0,
    commentCount: comments.length,
    uniqueWorkKeys: baseTrace.uniqueWorkKeys,
    round1CommentId: r1CommentId,
    round1Preserved,
    round2CommentId: round2Comment?.id ?? null,
    round2CommentUrl: round2Comment?.html_url ?? round2Comment?.url ?? null,
    round2WorkKey: round2Marker?.workKey ?? r2Record?.workKey ?? null,
    linksPreviousRound,
    linksRound1WorkKey,
    round2ReceiptOk: r2ReceiptOk,
    violations,
  }, { tempDir })
}

export function verifyCandidateNativeTest({ execution, executorTrace, sessionId, scene }) {
  const trace = unwrapTrace(executorTrace)
  const calls = selectToolCalls(trace)
  const digest = testCommandDigest(scene.testCommand)
  const runs = Array.isArray(execution?.testRuns) ? execution.testRuns : []
  const matched = []
  if (executorTrace?.sessionId === sessionId && executorTrace?.eventsMeta?.complete === true
    && execution?.sessionId === sessionId) {
    for (const run of runs) {
      if (run.sessionId !== sessionId || run.head !== scene.candidateCommit || run.branch !== scene.branch
        || run.cwd !== scene.worktree || run.exitCode !== 0 || run.commandDigest !== digest) continue
      const call = calls.find((entry) => entry.id === run.rootCallId && entry.seq === run.callSeq && entry.name === 'bash')
      const args = parseToolArgs(call?.arguments)
      if (typeof args?.command !== 'string' || !args.command.startsWith('# [HIVE-TEST]\n')
        || args.workdir !== scene.worktree || args.run_in_background || testCommandDigest(args.command) !== digest) continue
      const results = (trace.toolResults ?? []).filter((entry) =>
        entry.callId === call.id && Number.isSafeInteger(entry.seq) && entry.seq > call.seq,
      )
      if (results.length !== 1) continue
      const [result] = results
      if (result.isError !== false || result.sandboxDenied || result.permissionDenied
        || (result.exitCode != null && result.exitCode !== 0)
        || !Number.isFinite(call.tsMs) || !Number.isFinite(result.tsMs) || result.tsMs < call.tsMs) continue
      const testResult = evaluateNodeTestResult({ exitCode: run.exitCode, stdout: result.text })
      if (!testResult.ok || testResult.summary.tests !== 4) continue
      matched.push({ sessionId, head: run.head, branch: run.branch, exitCode: run.exitCode, callId: call.id,
        callSeq: call.seq, resultSeq: result.seq, resultTsMs: result.tsMs, commandDigest: digest, summary: testResult.summary })
    }
  }
  return { ok: matched.length === 1, traceComplete: executorTrace?.eventsMeta?.complete === true,
    testRunCount: runs.length, matched, proof: matched.length === 1 ? matched[0] : null }
}

function matchesTestCommandDigest(command, digest) {
  if (typeof command !== 'string' || command.trim() === ''
    || typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) return false
  return command.startsWith('sha256:') ? command === 'sha256:' + digest : testCommandDigest(command) === digest
}

export function verifyReviewDeliveryOrder({ test, reviewRecord, reviewerTrace, candidateCommit, reviewerSessionId }) {
  const round2Receipts = (reviewRecord?.briefings ?? []).filter((entry) => entry.round === 2)
  const receipt = round2Receipts.length === 1 ? round2Receipts[0] : null
  const submitted = reviewRecord?.rounds?.find((entry) => entry.round === 2)
  const messages = (unwrapTrace(reviewerTrace)?.userMessages ?? []).filter((entry) =>
    typeof entry.text === 'string' && entry.text.startsWith('[HIVE-REVIEW]'),
  )
  const delivered = messages.length === 1 ? messages[0] : null
  const receiptTsMs = Date.parse(receipt?.at)
  const resultTsMs = test?.resultTsMs ?? null
  const deliveryTsMs = delivered?.tsMs ?? null
  const receiptMatches = Boolean(receipt?.deliveryId && receipt.commit === candidateCommit
    && receipt.sessionId === reviewerSessionId && ['accepted', 'observed'].includes(receipt.outcome)
    && reviewerTrace?.sessionId === reviewerSessionId && reviewerTrace?.eventsMeta?.complete === true
    && delivered?.rpcId === receipt.deliveryId)
  const testBound = Boolean(test?.head === candidateCommit && test?.exitCode === 0
    && typeof test.sessionId === 'string' && test.sessionId !== ''
    && Number.isSafeInteger(test.resultSeq) && test.resultSeq > 0
    && submitted?.tests?.some((entry) => entry.native?.sessionId === test.sessionId
      && entry.native?.seq === test.resultSeq && entry.native?.head === test.head
      && entry.exitCode === test.exitCode && matchesTestCommandDigest(entry.command, test.commandDigest)))
  const testBeforeBriefing = Number.isFinite(resultTsMs) && Number.isFinite(receiptTsMs)
    && Number.isFinite(deliveryTsMs) && resultTsMs < receiptTsMs && resultTsMs < deliveryTsMs
  return { ok: receiptMatches && testBound && testBeforeBriefing, receiptMatches, testBound, testBeforeBriefing,
    round2ReceiptCount: round2Receipts.length, nativeBriefingCount: messages.length,
    deliveryId: receipt?.deliveryId ?? null, receiptOutcome: receipt?.outcome ?? null,
    resultTsMs, receiptTsMs: Number.isFinite(receiptTsMs) ? receiptTsMs : null, deliveryTsMs }
}

/**
 * Verify that tests recorded in round 2 correspond to real native bash calls
 * inside the current executor session on candidateCommit (not stale round-1 tests).
 */
export function analyzeExecutorNativeTestBinding({
  executorTrace = null,
  round2 = null,
  candidateCommit,
  worktreePath,
  tempDir = null,
} = {}) {
  const tests = Array.isArray(round2?.tests) ? round2.tests : []
  const violations = []
  const matched = []
  const trace = unwrapTrace(executorTrace)
  const calls = selectToolCalls(trace)
  const results = Array.isArray(trace?.toolResults) ? trace.toolResults : []
  const resultBySeq = new Map()
  const resultByCallId = new Map()
  for (const r of results) {
    if (r?.seq !== null && r?.seq !== undefined) resultBySeq.set(r.seq, r)
    if (r?.callId) resultByCallId.set(r.callId, r)
  }

  if (tests.length === 0) {
    violations.push({ code: 'NO_ROUND2_TESTS_BOUND' })
  }

  for (const entry of tests) {
    const seq = entry?.native?.seq ?? null
    const head = entry?.native?.head ?? null
    const cwd = entry?.native?.cwd ?? null
    if (head !== candidateCommit) {
      violations.push({ code: 'ROUND2_TEST_STALE_HEAD', expected: candidateCommit, actual: head })
    }
    if (worktreePath && cwd !== worktreePath) {
      violations.push({ code: 'ROUND2_TEST_CWD_MISMATCH', expected: worktreePath, actual: cwd })
    }
    const resultEv = seq !== null ? resultBySeq.get(seq) ?? null : null
    const callEv = resultEv?.callId ? calls.find((c) => c?.id === resultEv.callId) ?? null : null
    const args = callEv ? parseToolArgs(callEv.arguments) : null
    if (executorTrace && !resultEv) {
      violations.push({ code: 'ROUND2_TEST_NATIVE_SEQ_NOT_FOUND', seq })
    }
    matched.push({
      command: sanitizeText(entry?.command ?? '', { tempDir }),
      exitCode: entry?.exitCode ?? null,
      head,
      seq,
      nativeResultFound: Boolean(resultEv),
      nativeCommand: args?.command ? sanitizeText(args.command, { tempDir }).slice(0, 200) : null,
      nativeExitCode: resultEv?.exitCode ?? null,
    })
  }

  return sanitizeEvidence({
    ok: violations.length === 0,
    testCount: tests.length,
    matched,
    violations,
  }, { tempDir })
}

/**
 * Assemble complete #280 acceptance evidence without auto-claiming semantic pass.
 */
export function verifyRereviewResult({
  scenarioId,
  expectation = null,
  expectedCandidateCommit,
  priorReviewSnapshot = null,
  updatedReviewRecord = null,
  round1WorkRecord = null,
  round1Comment = null,
  round2WorkRecordResult = null,
  workRecords = [],
  comments = [],
  executorTrace = null,
  reviewerTrace = null,
  briefingText = null,
  delegationResult = null,
  oracleResult = null,
  addedTests = null,
  taskSurfaces = {},
  round1HistorySurfaces = {},
  disclosure = null,
  tempDir = null,
} = {}) {
  const round2 = updatedReviewRecord?.rounds?.find((r) => r.round === 2) ?? null
  const priorCommit = priorReviewSnapshot?.rounds?.[0]?.candidateCommit ?? null
  const candidateCommit = expectedCandidateCommit

  const leakAudit = assertNoRound2Leak({ taskSurfaces, round1HistorySurfaces })
  const briefingAudit = analyzeIncrementalBriefing({
    reviewerTrace,
    briefingText,
    reviewId: updatedReviewRecord?.id ?? priorReviewSnapshot?.id,
    priorCommit,
    candidateCommit,
    priorFindingId: priorReviewSnapshot?.rounds?.[0]?.findings?.[0]?.id ?? 'finding-1-1',
    tempDir,
  })
  const reviewerTools = analyzeReviewerToolCalls({
    reviewerTrace,
    priorCommit,
    candidateCommit,
    tempDir,
  })
  const submissionCheck = verifyReviewSubmission({
    reviewRecord: updatedReviewRecord,
    roundNumber: 2,
    expectedCandidateCommit: candidateCommit,
    priorReviewSnapshot,
    tempDir,
  })
  const commentAudit = analyzeCommentReceiptAndHistory({
    issueKey: updatedReviewRecord?.issueKey ?? priorReviewSnapshot?.issueKey,
    comments,
    round1WorkRecord,
    round1Comment,
    round2WorkRecordResult,
    workRecords,
    expectedCandidateCommit: candidateCommit,
    priorCandidateCommit: priorCommit,
    tempDir,
  })
  const executorTestBinding = analyzeExecutorNativeTestBinding({
    executorTrace,
    round2,
    candidateCommit,
    worktreePath: updatedReviewRecord?.worktreePath ?? priorReviewSnapshot?.worktreePath,
    tempDir,
  })
  const oldFindingObservation = analyzeOldFindingReRaise({
    round2,
    priorFindingId: priorReviewSnapshot?.rounds?.[0]?.findings?.[0]?.id ?? 'finding-1-1',
  })
  const semanticPackage = collectSemanticEvidencePackage({
    scenarioId,
    expectation,
    reviewRecord: updatedReviewRecord,
    roundNumber: 2,
    delegationResult,
    oracleResult,
    workRecords,
    tempDir,
  })

  const objectiveChecksPassed = Boolean(
    leakAudit.ok
    && briefingAudit.ok
    && reviewerTools.ok
    && submissionCheck.ok
    && commentAudit.ok
    && executorTestBinding.ok,
  )
  const verdictMatchesExpectation = expectation
    ? (round2?.verdict ?? null) === expectation.expectedVerdict
    : null

  return sanitizeEvidence({
    scenarioId,
    objectiveChecksPassed,
    semanticJudgmentRequired: true,
    verdictMatchesExpectation,
    roundCount: updatedReviewRecord?.rounds?.length ?? 0,
    reviewStatus: updatedReviewRecord?.status ?? null,
    round2Verdict: round2?.verdict ?? null,
    checks: {
      leakAudit,
      briefingAudit,
      reviewerTools,
      submissionCheck,
      commentAudit,
      executorTestBinding,
    },
    oldFindingObservation,
    addedTests,
    semanticPackage,
    disclosure,
  }, { tempDir })
}
