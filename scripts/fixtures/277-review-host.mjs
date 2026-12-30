// Modular G8 review & adjudication verification attached after Phase 6 of scripts/run-277-combined-host.mjs.
// Reuses the SAME host, SAME single manager handoff, real temporary Git candidate commits, real native
// foreground sandboxed [HIVE-TEST] calls, and formal Hive tools only (never mutates internal ledgers).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function sanitizeText(input, { tempDir = null, homeDir = os.homedir() } = {}) {
  let out = String(input ?? '')
  const tempCandidates = new Set()
  if (typeof tempDir === 'string' && tempDir !== '') {
    tempCandidates.add(tempDir)
    try { tempCandidates.add(fs.realpathSync(tempDir)) } catch {}
  }
  for (const candidate of [...tempCandidates].sort((a, b) => b.length - a.length)) {
    out = out.replace(new RegExp(escapeRegex(candidate), 'g'), '<TEMP>')
  }
  // Redact URL query tokens, Bearer credentials, header tokens, and common API token formats.
  out = out.replace(/([?&]token=)(?!\[REDACTED\])[^\s"'&<>\\]+/gi, '$1[REDACTED]')
  out = out.replace(/(Bearer\s+)(?!\[REDACTED\])[^\s"'\\]+/gi, '$1[REDACTED]')
  out = out.replace(/("(?:x-probe-token|authorization|api[-_]?key|mock[-_]?key|access[-_]?token)"\s*:\s*")(?!\[REDACTED\])[^"]+/gi, '$1[REDACTED]')
  out = out.replace(/\b(?:token|x-probe-token|api[-_]?key|mock[-_]?key|access[-_]?token)=([^\s"'&;]+)/gi, (m, _v) => m.slice(0, m.indexOf('=') + 1) + '[REDACTED]')
  out = out.replace(/\bgh[pousr]_[A-Za-z0-9]{12,}/g, '[REDACTED]')
  out = out.replace(/\bsk-[A-Za-z0-9_-]{12,}/g, '[REDACTED]')
  // Redact host temp directories and user home directories.
  out = out.replace(/\/(?:private\/)?(?:var\/folders|tmp)\/[^\s"'`,;)\]\\]+/g, '<TEMP>')
  if (typeof homeDir === 'string' && homeDir !== '') {
    out = out.replace(new RegExp(escapeRegex(homeDir), 'g'), '<HOME>')
  }
  out = out.replace(/\/(?:Users|home)\/[^\s"'`,;)\]/\\]+/g, '<HOME>')
  return out
}

const SENSITIVE_KEY_NAMES = new Set([
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'authtoken',
  'bearertoken',
  'xprobetoken',
  'xauthtoken',
  'xaccesstoken',
  'authorization',
  'proxyauthorization',
  'apikey',
  'xapikey',
  'mockkey',
  'clientsecret',
  'secret',
  'password',
  'privatekey',
  'cookie',
  'setcookie',
])

function isSensitiveKey(key) {
  const normalized = String(key).trim().toLowerCase().replace(/[-_]+/g, '')
  return SENSITIVE_KEY_NAMES.has(normalized)
}

export function sanitizeEvidence(value, opts = {}) {
  if (typeof value === 'string') return sanitizeText(value, opts)
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(item => sanitizeEvidence(item, opts))
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    const safeKey = sanitizeText(key, opts)
    out[safeKey] = (isSensitiveKey(key) || isSensitiveKey(safeKey))
      ? '[REDACTED]'
      : sanitizeEvidence(item, opts)
  }
  return out
}

const REVIEW_AXES = [
  'requirements',
  'scope',
  'acceptance-evidence',
  'standards',
  'duplicate-implementation',
  'regression',
]

function buildFullAxes(label) {
  const axes = {}
  for (const key of REVIEW_AXES) axes[key] = { checked: true, evidence: label + ' ' + key }
  return axes
}

function buildMissingAxis(label) {
  const axes = buildFullAxes(label)
  axes.regression = { checked: false, evidence: '' }
  return axes
}

async function gitOut(cwd, args) {
  const { stdout } = await execFileAsync('git', args, { cwd, timeout: 15000 })
  return stdout.trim()
}

function parseNativeTestRefsFromText(text) {
  const refs = []
  const re = /nativeSeq=(\d+)\s+commandDigest=([a-f0-9]+)\s+exitCode=(\d+)/gi
  let m
  while ((m = re.exec(String(text ?? ''))) !== null) {
    refs.push({ nativeSeq: Number(m[1]), commandDigest: m[2], exitCode: Number(m[3]) })
  }
  return refs
}

function summarizeError(res) {
  if (!res) return 'no-response'
  const txt = rawErrorText(res)
  return (txt || JSON.stringify(res)).slice(0, 300)
}

function rawErrorText(res) {
  if (!res) return ''
  const txt = (res.content ?? []).map(p => typeof p?.text === 'string' ? p.text : '').join('')
  if (txt) return txt
  if (typeof res.error?.message === 'string' && res.error.message) return res.error.message
  if (typeof res.error === 'string' && res.error) return res.error
  return ''
}

function extractErrorCodeInfo(res) {
  if (typeof res?.code === 'string' && res.code.trim()) return { code: res.code.trim(), source: 'res.code' }
  if (typeof res?.error?.code === 'string' && res.error.code.trim()) return { code: res.error.code.trim(), source: 'res.error.code' }
  if (typeof res?.error?.info?.code === 'string' && res.error.info.code.trim()) return { code: res.error.info.code.trim(), source: 'res.error.info.code' }
  return { code: null, source: 'absent' }
}

function matchesIndependenceReason(text, { kind = 'any', candidateId = null, devSessionId = null } = {}) {
  if (kind === 'self' && candidateId && devSessionId) {
    const re = new RegExp(`审查者\\s+${escapeRegex(candidateId)}\\s+是(?:现任开发者|历任开发者)\\s+${escapeRegex(devSessionId)}，不能独立审查。`)
    return re.test(text)
  }
  if (kind === 'lineage-fork' && candidateId && devSessionId) {
    const re = new RegExp(`审查者\\s+${escapeRegex(candidateId)}\\s+位于(?:现任开发者|历任开发者)\\s+${escapeRegex(devSessionId)}\\s+的血缘中（临时子代理或同一会话链），不能独立审查。`)
    return re.test(text)
  }
  if (kind === 'self' || kind === 'lineage-fork') return false
  return /不能独立审查。/.test(text)
}

export function classifyStartReviewOutcome(res, { kind = 'any', candidateId = null, devSessionId = null } = {}) {
  const rawText = rawErrorText(res)
  const detail = summarizeError(res)
  const hitOutputSchemaError = rawText.includes('returned invalid output')
  // The direct-tool probe observes rendered content; dsh-tools only attaches info.code for HarnessError.
  // Check the formal error code whenever exposed, and verify the exact formal message from lib/review/independence.js.
  const toolIsError = res?.isError === true
  const queued = !toolIsError && /独立审查已登记全局队列.*尚未投递给审查者/.test(rawText)
  const { code: observedErrorCode, source: codeSource } = extractErrorCodeInfo(res)
  const expectedErrorCode = 'REVIEWER_NOT_INDEPENDENT'
  const codeMatches = observedErrorCode === null || observedErrorCode === expectedErrorCode
  const reasonMatched = matchesIndependenceReason(rawText, { kind, candidateId, devSessionId })
  const rejected = toolIsError && !hitOutputSchemaError && !queued && codeMatches && reasonMatched
  let outcome = 'other'
  if (hitOutputSchemaError) outcome = 'output-schema-error'
  else if (rejected) outcome = 'independence-rejected'
  else if (toolIsError) outcome = 'tool-error'
  else if (queued) outcome = 'queued'
  return {
    outcome,
    queued,
    rejected,
    expectedKind: kind,
    reasonMatched,
    expectedErrorCode,
    observedErrorCode,
    codeSource,
    toolIsError,
    hitOutputSchemaError,
    detail,
  }
}

export function summarizeDevSeedBashResults(results) {
  if (!Array.isArray(results)) return []
  return results.map(r => {
    const preview = String(r?.preview ?? '')
    const resultKind = /SandboxUnavailableError|SANDBOX_UNAVAILABLE/.test(preview)
      ? 'SANDBOX_UNAVAILABLE'
      : (r?.isError ? 'error' : (preview ? 'present' : 'empty'))
    return {
      seq: r?.seq ?? null,
      name: r?.name ?? null,
      isError: Boolean(r?.isError),
      resultKind,
    }
  })
}

export function summarizeReviewState(revSt) {
  if (!revSt || typeof revSt !== 'object') return null
  const reviews = Array.isArray(revSt.reviews) ? revSt.reviews : []
  const adjudications = Array.isArray(revSt.adjudications) ? revSt.adjudications : []
  const entries = Array.isArray(revSt.pool?.entries) ? revSt.pool.entries : []
  return {
    reviewsCount: reviews.length,
    reviews: reviews.map(r => ({
      id: r?.id ?? null,
      status: r?.status ?? null,
      currentCandidateCommit: r?.currentCandidate?.commit ?? null,
      reviewerSessionId: r?.reviewer?.sessionId ?? null,
      roundsCount: Array.isArray(r?.rounds) ? r.rounds.length : 0,
      mergeAuthorized: Boolean(r?.mergeAuthorized),
    })),
    adjudicationsCount: adjudications.length,
    adjudications: adjudications.map(a => ({
      id: a?.id ?? null,
      status: a?.status ?? null,
      conclusion: a?.conclusion ?? null,
      trigger: a?.trigger ?? null,
      adjudicatorSessionId: a?.adjudicator?.sessionId ?? null,
      mergeAuthorized: Boolean(a?.mergeAuthorized),
    })),
    pool: revSt.pool ? {
      capacity: revSt.pool.capacity ?? null,
      activeCount: Array.isArray(revSt.pool.active) ? revSt.pool.active.length : null,
      entriesCount: entries.length,
      entries: entries.map(e => ({
        workKey: e?.workKey ?? null,
        kind: e?.kind ?? null,
        status: e?.status ?? null,
        ...(typeof e?.auto === 'boolean' ? { auto: e.auto } : {}),
        ...(typeof e?.deferred === 'boolean' ? { deferred: e.deferred } : {}),
        deferReasonCode: e?.deferReasonCode ?? null,
        error: e?.error ? String(e.error).slice(0, 240) : null,
      })),
    } : null,
  }
}

export function writeReviewFailureFile(failPath, payload, { tempDir = null } = {}) {
  if (!failPath) return null
  fs.mkdirSync(path.dirname(failPath), { recursive: true })
  const safeFailure = sanitizeEvidence(payload, { tempDir })
  fs.writeFileSync(failPath, JSON.stringify(safeFailure, null, 2) + '\n', { mode: 0o600 })
  return safeFailure
}

export async function runReviewAdjudicationChecks(ctx) {
  const {
    api,
    fixture,
    direct,
    loadGroup,
    waitIdle,
    waitUntil,
    toolTextOf,
    getState,
    getTurnCounts,
    getGates,
    openGate,
    ghStatePath,
    ghLogPath,
    mockLog,
    mgr,
    p1,
    devSessionId,
    issueRef,
    issueNumber,
    readJson,
    readJsonl,
    recordPhase,
    evidence,
    reviewEvidenceFile,
    reviewFailureFile = null,
    onReviewFailure = null,
    tempDir = null,
  } = ctx
  const failPath = reviewFailureFile ?? (reviewEvidenceFile ? reviewEvidenceFile.replace(/-evidence\.json$/, '-failure.json') : null)

  const getReviewState = () => api(fixture, 'GET', '/review-state')
  const scriptPrompt = (sessionId, tag, text) => api(fixture, 'POST', '/review-prompt', { sessionId, requestId: 'h277r-script-' + tag, text })
  const waitHeldGate = (gateName, timeoutMs = 45000) => waitUntil('mock gate held: ' + gateName, async () => {
    const g = await getGates()
    const hit = (g.held ?? []).find(h => h.gate === gateName)
    return hit ? g : null
  }, timeoutMs, 150)

  const scriptDirectActions = []
  const recordScriptAction = (actor, action, detail) => {
    scriptDirectActions.push({ actor, action, detail, at: new Date().toISOString() })
  }

  const ghBefore = readJson(ghStatePath)
  const ghCommentsBefore = (ghBefore.commentsByIssue?.[String(issueNumber)] ?? []).length
  const ghLogBeforeLen = readJsonl(ghLogPath).length
  const mockLogBeforeLen = readJsonl(mockLog).length
  const mgrTurnsBefore = await getTurnCounts(mgr.sessionId)
  const stateBefore = await getState()
  const execRec = stateBefore.executions.find(e => e.sessionId === devSessionId) ?? stateBefore.executions[0]

  const negativeChecks = {}
  const commits = {}
  let reviewId = null
  let adjudicationId = null
  let reviewer = null
  let adjExtra = null
  let lineageForkChildId = null
  let lineageForkAvailable = false
  let c1TestRef = null
  let devSeedBashResults = []
  let c1Moved = false
  let currentStage = 'phase7-init'
  let failureSaved = false
  const saveReviewFailure = async (firstBlocker, extra = {}) => {
    if (!failPath || failureSaved) return
    failureSaved = true
    const revSt = await getReviewState().catch(() => null)
    const mgrTurnsNow = await getTurnCounts(mgr.sessionId).catch(() => null)
    const devTurnsNow = await getTurnCounts(devSessionId).catch(() => null)
    const ghNow = readJson(ghStatePath)
    const ghCallsDelta = readJsonl(ghLogPath).slice(ghLogBeforeLen)
    const mockReqsDelta = readJsonl(mockLog).slice(mockLogBeforeLen)
    const safeFailure = writeReviewFailureFile(failPath, {
      schemaVersion: 1,
      task: 'task-193 (G8)',
      runId: evidence.runId ?? null,
      startedAt: evidence.startedAt ?? null,
      generatedAt: new Date().toISOString(),
      passed: false,
      status: 'blocked',
      firstBlocker,
      head: evidence.head,
      productCandidate: evidence.productCandidate,
      versions: evidence.versions,
      issueRef,
      branch: execRec?.branch ?? null,
      commits,
      c1Moved,
      devSeedBashResults: summarizeDevSeedBashResults(devSeedBashResults),
      lineageForkAvailable,
      negativeChecks,
      reviewState: summarizeReviewState(revSt),
      extra,
      ghPublicRecords: {
        commentsBeforePhase7: ghCommentsBefore,
        commentsAfterAttempt: (ghNow.commentsByIssue?.[String(issueNumber)] ?? []).length,
        uniquePlanComments: (ghNow.commentsByIssue?.[String(issueNumber)] ?? []).filter(c => String(c.body).includes('ghost-hive-issue-plan')).length,
        ghCallsDuringPhase7: ghCallsDelta.length,
      },
      turnCounts: {
        mgrHumanUserMessagesBefore: mgrTurnsBefore.humanUserMessages,
        mgrHumanUserMessagesAfter: mgrTurnsNow?.humanUserMessages ?? null,
        mgrDelta: mgrTurnsNow ? mgrTurnsNow.humanUserMessages - mgrTurnsBefore.humanUserMessages : null,
        devHumanUserMessages: devTurnsNow?.humanUserMessages ?? null,
        devScriptReviewTriggers: devTurnsNow?.scriptReviewTriggers ?? null,
      },
      boundaries: {
        model: 'controlled local OpenAI-compatible mock LLM (scripts/fixtures/277-combined-mock-llm.mjs + 277-review-mock.mjs)',
        realRemoteOrGh: false,
        internalLedgerDirectWrites: 0,
        scriptDirectActionsCount: scriptDirectActions.length,
        scriptDirectActions,
        mockRequestsDuringPhase7: mockReqsDelta.map(r => ({
          seq: r.seq,
          role: r.role,
          toolName: r.toolName,
          actionKind: r.actionKind,
          timelineToolsCount: r.timelineTools?.length ?? 0,
          resultKind: /SandboxUnavailableError|SANDBOX_UNAVAILABLE/.test(String(r.lastToolResultPreview ?? '')) ? 'SANDBOX_UNAVAILABLE' : (r.lastToolResultPreview ? 'present' : 'empty'),
        })),
      },
    }, { tempDir })
    onReviewFailure?.({ firstBlocker: safeFailure.firstBlocker, failureFile: path.basename(failPath) })
  }

  try {
  assert.ok(execRec?.worktreePath, 'developer execution worktreePath must exist before Phase 7')
  const worktreePath = execRec.worktreePath
  const initialCommit = await gitOut(worktreePath, ['rev-parse', 'HEAD'])
  commits.initial = initialCommit

  // === STEP 7.1: Real temporary Git candidate c1 + real native [HIVE-TEST] in developer turn ===
  currentStage = 'phase7-1-dev-candidate-c1'
  recordScriptAction('developer', 'review-prompt', 'seed initial real Git candidate c1 and run native [HIVE-TEST]')
  await scriptPrompt(devSessionId, 'dev-seed-c1', `[HIVE-277-DEV-CANDIDATE] worktree=${worktreePath}\n请在当前隔离工作树提交候选 c1 并运行前台 # [HIVE-TEST] 验证。`)
  await waitIdle(devSessionId, 45000)
  devSeedBashResults = (await api(fixture, 'POST', '/session-bash-results', { sessionId: devSessionId })).results ?? []
  commits.c1 = await gitOut(worktreePath, ['rev-parse', 'HEAD'])
  c1Moved = commits.c1 !== initialCommit
  const statusAfterC1 = await gitOut(worktreePath, ['status', '--short'])
  const branchC1 = await gitOut(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD'])
  assert.equal(statusAfterC1, '', 'worktree must be clean after dev commits c1: ' + statusAfterC1)
  assert.equal(branchC1, execRec.branch, 'candidate c1 must be on registered execution branch')
  recordPhase('phase7-1-dev-candidate-c1', { initialCommit, commit: commits.c1, c1Moved, branch: branchC1 })

  // === STEP 7.2: Create independent reviewer + negative lineage checks ===
  currentStage = 'phase7-2-setup'
  reviewer = await api(fixture, 'POST', '/create-workspace-session')
  adjExtra = await api(fixture, 'POST', '/create-workspace-session')
  await loadGroup(mgr.sessionId, 'review_admin')

  // If dev could not create a real commit c1 (e.g. nested sandbox unavailable), capture honest diagnostic
  // before running start_issue_review negative probes that can collide with a deferred auto-review entry.
  // Negative: developer cannot review its own work.
  currentStage = 'phase7-2-self-review-negative'
  recordScriptAction('manager', 'direct-tool-check', 'hive_start_issue_review negative: self-review by devSessionId')
  const selfRevRes = await direct(mgr.sessionId, 'hive_start_issue_review', { reference: issueRef, reviewer: devSessionId })
  const selfRevOutcome = classifyStartReviewOutcome(selfRevRes, { kind: 'self', candidateId: devSessionId, devSessionId })
  negativeChecks.selfReviewRejected = selfRevOutcome
  if (c1Moved) {
    assert.equal(selfRevOutcome.queued, false, 'self-review must not be queued: ' + selfRevOutcome.detail)
    assert.equal(selfRevOutcome.rejected, true, 'self-review by developer session must be rejected by REVIEWER_NOT_INDEPENDENT with formal self-review wording, not schema error or queued: ' + JSON.stringify(selfRevOutcome))
  }

  // Negative: native lineage fork child of developer cannot review.
  currentStage = 'phase7-2-lineage-fork-negative'
  try {
    const forkRes = await api(fixture, 'POST', '/lineage-fork', { parentSessionId: devSessionId })
    if (forkRes?.childId) {
      lineageForkAvailable = true
      lineageForkChildId = forkRes.childId
      recordScriptAction('manager', 'direct-tool-check', 'hive_start_issue_review negative: native fork child of dev')
      const forkRevRes = await direct(mgr.sessionId, 'hive_start_issue_review', { reference: issueRef, reviewer: lineageForkChildId })
      const forkRevOutcome = classifyStartReviewOutcome(forkRevRes, { kind: 'lineage-fork', candidateId: lineageForkChildId, devSessionId })
      negativeChecks.lineageForkReviewRejected = {
        available: true,
        childId: lineageForkChildId,
        ...forkRevOutcome,
      }
    } else {
      negativeChecks.lineageForkReviewRejected = { available: false, reason: forkRes?.reason ?? 'no-child-id' }
    }
  } catch (err) {
    negativeChecks.lineageForkReviewRejected = { available: false, reason: String(err?.message ?? err).slice(0, 240) }
  }
  if (c1Moved && lineageForkAvailable) {
    const outcome = negativeChecks.lineageForkReviewRejected
    assert.equal(outcome.queued, false, 'native lineage fork child review must not be queued: ' + (outcome.detail ?? outcome.reason))
    assert.equal(outcome.rejected, true, 'native lineage fork child must be rejected by REVIEWER_NOT_INDEPENDENT with formal lineage wording: ' + JSON.stringify(outcome))
  }

  // Negative: premature start_adjudication before any review exists.
  currentStage = 'phase7-2-premature-adjudication-negative'
  recordScriptAction('manager', 'direct-tool-check', 'hive_start_adjudication negative: before review')
  const preAdjRes = await direct(mgr.sessionId, 'hive_start_adjudication', { reference: issueRef, reviewId: 'non-existent', adjudicator: adjExtra.sessionId })
  negativeChecks.prematureAdjudicationRejected = {
    rejected: preAdjRes.isError === true,
    detail: summarizeError(preAdjRes),
  }
  assert.equal(preAdjRes.isError, true, 'premature adjudication must be rejected')

  const revStatePreStart = await getReviewState()
  assert.equal(revStatePreStart.reviews.length, 0, 'negative start checks must leave 0 reviews')
  assert.equal(revStatePreStart.adjudications.length, 0, 'negative start checks must leave 0 adjudications')

  // === STEP 7.3: Start formal independent review (rev1) + R1 technical/duplicate guards ===
  currentStage = 'phase7-3-start-issue-review'
  recordScriptAction('manager', 'direct-tool-check', 'hive_start_issue_review positive: independent reviewer rev1')
  const startRes = await direct(mgr.sessionId, 'hive_start_issue_review', { reference: issueRef, reviewer: reviewer.sessionId })
  const startResOutcome = classifyStartReviewOutcome(startRes, { kind: 'any', candidateId: reviewer.sessionId, devSessionId })
  if (startRes.isError || !c1Moved) {
    const sandboxUnavailable = summarizeDevSeedBashResults(devSeedBashResults).some(r => r.resultKind === 'SANDBOX_UNAVAILABLE')
    const firstBlocker = !c1Moved
      ? {
          stage: 'phase7-1-dev-candidate-c1',
          code: sandboxUnavailable ? 'NESTED_SANDBOX_UNAVAILABLE' : 'DEV_CANDIDATE_C1_NOT_CREATED',
          message: sandboxUnavailable
            ? 'Dev session bash tool could not execute under workspace-write inside outer macOS Seatbelt sandbox, so real candidate commit c1 & [HIVE-TEST] did not run.'
            : 'Dev session did not create a new Git commit c1 from the starting commit.',
          secondaryStartIssueReviewError: startRes.isError ? summarizeError(startRes) : null,
          startIssueReviewOutcome: startResOutcome.outcome,
          startIssueReviewQueued: startResOutcome.queued,
          startIssueReviewHitOutputSchemaError: startResOutcome.hitOutputSchemaError,
        }
      : {
          stage: 'phase7-3-start-issue-review',
          code: 'START_ISSUE_REVIEW_FAILED',
          message: summarizeError(startRes),
        }
    await saveReviewFailure(firstBlocker, { startResIsError: startRes.isError, startResOutcome, startResText: summarizeError(startRes) })
  }
  assert.equal(c1Moved, true, 'dev session must create a real new Git commit c1 via native bash (nested sandbox backend refused workspace-write)')
  assert.equal(startRes.isError, false, 'start_issue_review must succeed: ' + summarizeError(startRes))
  await waitHeldGate('g8-r1-submit', 45000)

  const revStateR1Start = await getReviewState()
  assert.equal(revStateR1Start.reviews.length, 1, 'exactly 1 review record must exist')
  reviewId = revStateR1Start.reviews[0].id
  assert.equal(revStateR1Start.reviews[0].status, 'in-review')
  assert.equal(revStateR1Start.reviews[0].rounds.length, 0)
  assert.equal(revStateR1Start.reviews[0].currentCandidate.commit, commits.c1)

  // Read real verified native test ref for c1 via hive_read_review.
  await loadGroup(reviewer.sessionId, 'review')
  await loadGroup(p1.sessionId, 'review')
  const readR1Res = await direct(reviewer.sessionId, 'hive_read_review', { reviewId })
  assert.equal(readR1Res.isError, false, 'reviewer read_review must succeed: ' + summarizeError(readR1Res))
  const r1Refs = parseNativeTestRefsFromText(toolTextOf(readR1Res))
  assert.ok(r1Refs.length > 0, 'hive_read_review must surface real native [HIVE-TEST] ref for c1: ' + toolTextOf(readR1Res))
  c1TestRef = r1Refs.at(-1)

  // Duplicate start_issue_review with same reviewer & candidate must reuse the same review (no 2nd registration).
  currentStage = 'phase7-3-r1-negatives'
  recordScriptAction('manager', 'direct-tool-check', 'hive_start_issue_review duplicate: same reviewer & candidate')
  const dupStartRes = await direct(mgr.sessionId, 'hive_start_issue_review', { reference: issueRef, reviewer: reviewer.sessionId })
  assert.equal(dupStartRes.isError, false, 'duplicate start_issue_review should reuse cleanly: ' + summarizeError(dupStartRes))
  const afterDupStart = await getReviewState()
  assert.equal(afterDupStart.reviews.length, 1, 'duplicate start must not create a 2nd review record')
  assert.equal(afterDupStart.reviews[0].id, reviewId, 'duplicate start must keep same reviewId')
  negativeChecks.duplicateStartReused = { reviewsCount: afterDupStart.reviews.length, sameReviewId: true }

  // Technical failure: wrong reviewer session submitting round.
  recordScriptAction('p1', 'direct-tool-check', 'hive_submit_review_round negative: wrong reviewer session')
  const wrongRevRes = await direct(p1.sessionId, 'hive_submit_review_round', {
    reviewId,
    axes: buildFullAxes('wrong-reviewer'),
    findings: [{ category: 'standards', summary: 'wrong reviewer probe', evidence: 'should reject' }],
    tests: [c1TestRef],
  })
  negativeChecks.wrongReviewerRejected = { rejected: wrongRevRes.isError === true, detail: summarizeError(wrongRevRes) }
  assert.equal(wrongRevRes.isError, true, 'wrong reviewer must be rejected')

  // Technical failure: missing required axis (regression=false).
  recordScriptAction('reviewer', 'direct-tool-check', 'hive_submit_review_round negative: missing axis')
  const missingAxisRes = await direct(reviewer.sessionId, 'hive_submit_review_round', {
    reviewId,
    axes: buildMissingAxis('missing-axis'),
    findings: [{ category: 'standards', summary: 'missing axis probe', evidence: 'should reject' }],
    tests: [c1TestRef],
  })
  negativeChecks.missingAxisRejected = { rejected: missingAxisRes.isError === true, detail: summarizeError(missingAxisRes) }
  assert.equal(missingAxisRes.isError, true, 'missing required axis must be rejected')

  // Technical failure: forged unverified native test ref.
  recordScriptAction('reviewer', 'direct-tool-check', 'hive_submit_review_round negative: forged native test ref')
  const forgedTestRes = await direct(reviewer.sessionId, 'hive_submit_review_round', {
    reviewId,
    axes: buildFullAxes('forged-test'),
    findings: [],
    tests: [{ nativeSeq: 999999, commandDigest: '0'.repeat(64), exitCode: 0 }],
  })
  negativeChecks.forgedTestRejected = { rejected: forgedTestRes.isError === true, detail: summarizeError(forgedTestRes) }
  assert.equal(forgedTestRes.isError, true, 'forged test ref must fail closed (cannot pass without verified test)')

  const afterR1Negatives = await getReviewState()
  assert.equal(afterR1Negatives.reviews[0].rounds.length, 0, 'technical failures must NOT increment rounds.length')
  assert.equal(afterR1Negatives.adjudications.length, 0, 'technical failures must NOT trigger adjudication')
  recordPhase('phase7-3-r1-negatives-no-accumulation', { rounds: 0, adjudications: 0 })

  // === STEP 7.4: Release Round 1 formal fail -> auto-fix held before c2 commit ===
  currentStage = 'phase7-4-r1-fail-and-dup-guards'
  await openGate('g8-r1-submit')
  await waitUntil('round 1 formal fail recorded', async () => {
    const st = await getReviewState()
    return st.reviews[0]?.rounds?.length === 1 && st.reviews[0]?.status === 'fix-requested' ? st : null
  }, 45000, 150)
  await waitHeldGate('g8-fix1-commit', 45000)
  await waitIdle(reviewer.sessionId, 45000)

  const stAfterR1 = await getReviewState()
  assert.equal(stAfterR1.reviews[0].rounds.length, 1)
  assert.equal(stAfterR1.reviews[0].rounds[0].verdict, 'fail')
  assert.equal(stAfterR1.adjudications.length, 0)

  // Duplicate round submission while fix-requested must NOT accumulate.
  recordScriptAction('reviewer', 'direct-tool-check', 'hive_submit_review_round duplicate while fix-requested')
  const dupRoundRes = await direct(reviewer.sessionId, 'hive_submit_review_round', {
    reviewId,
    axes: buildFullAxes('dup-round'),
    findings: [{ category: 'spec-deviation', summary: 'duplicate submit', evidence: 'should reject' }],
    tests: [c1TestRef],
  })
  negativeChecks.duplicateRoundRejected = { rejected: dupRoundRes.isError === true, detail: summarizeError(dupRoundRes) }
  assert.equal(dupRoundRes.isError, true, 'duplicate round submit while fix-requested must be rejected')

  // Duplicate fix request with existing autoFix deliveryId must NOT duplicate delivery or add a round.
  const r1AutoFix = stAfterR1.reviews[0].rounds[0].autoFix
  const r1FixDelivId = r1AutoFix?.deliveryId ?? 'g8-fix-dup-key-1'
  const devFixCountBefore = (await api(fixture, 'POST', '/native-delivery-count', { sessionId: devSessionId, textContains: '[HIVE-REVIEW-FIX ' })).count
  recordScriptAction('reviewer', 'direct-tool-check', 'hive_request_review_fix duplicate deliveryId')
  const dupFixRes = await direct(reviewer.sessionId, 'hive_request_review_fix', { reviewId, deliveryId: r1FixDelivId })
  const devFixCountAfter = (await api(fixture, 'POST', '/native-delivery-count', { sessionId: devSessionId, textContains: '[HIVE-REVIEW-FIX ' })).count
  negativeChecks.duplicateFixRequest = {
    isError: dupFixRes.isError,
    deliveryId: r1FixDelivId,
    devFixMessagesBefore: devFixCountBefore,
    devFixMessagesAfter: devFixCountAfter,
    detail: summarizeError(dupFixRes),
  }
  assert.equal(devFixCountAfter, devFixCountBefore, 'duplicate fix deliveryId must NOT deliver a 2nd [HIVE-REVIEW-FIX] message')

  // Unchanged candidate resubmit must be rejected.
  await loadGroup(devSessionId, 'followup')
  recordScriptAction('developer', 'direct-tool-check', 'hive_resubmit_review negative: unchanged commit c1')
  const sameCommitRes = await direct(devSessionId, 'hive_resubmit_review', { reviewId })
  negativeChecks.unchangedCandidateResubmitRejected = { rejected: sameCommitRes.isError === true, detail: summarizeError(sameCommitRes) }
  assert.equal(sameCommitRes.isError, true, 'resubmit with unchanged commit c1 must be rejected')

  // Dirty worktree resubmit must be rejected (and temp file cleaned up immediately).
  const dirtyProbe = path.join(worktreePath, 'g8-dirty-probe.tmp')
  fs.writeFileSync(dirtyProbe, 'dirty\n')
  let dirtyRes
  try {
    recordScriptAction('developer', 'direct-tool-check', 'hive_resubmit_review negative: dirty worktree')
    dirtyRes = await direct(devSessionId, 'hive_resubmit_review', { reviewId })
  } finally {
    fs.rmSync(dirtyProbe, { force: true })
  }
  negativeChecks.dirtyWorktreeResubmitRejected = { rejected: dirtyRes.isError === true, detail: summarizeError(dirtyRes) }
  assert.equal(dirtyRes.isError, true, 'resubmit with dirty worktree must be rejected')
  assert.equal((await getReviewState()).reviews[0].rounds.length, 1, 'resubmit negatives must NOT add rounds')
  recordPhase('phase7-4-r1-fail-and-dup-guards', { rounds: 1, fixDeliveryCount: devFixCountAfter })

  // === STEP 7.5: Release fix1 -> dev commits c2 -> Round 2 stale test check -> Round 2 fail ===
  currentStage = 'phase7-5-r2-stale-and-fail'
  await openGate('g8-fix1-commit')
  await waitHeldGate('g8-r2-submit', 45000)
  commits.c2 = await gitOut(worktreePath, ['rev-parse', 'HEAD'])
  assert.notEqual(commits.c2, commits.c1, 'c2 must be a distinct Git commit from c1')
  const stAtR2Held = await getReviewState()
  assert.equal(stAtR2Held.reviews[0].status, 'in-review')
  assert.equal(stAtR2Held.reviews[0].currentCandidate.commit, commits.c2)
  assert.equal(stAtR2Held.reviews[0].rounds.length, 1)

  // Technical failure: stale test ref from c1 submitted for c2 must NOT pass.
  recordScriptAction('reviewer', 'direct-tool-check', 'hive_submit_review_round negative: stale c1 test ref on c2')
  const staleRefRes = await direct(reviewer.sessionId, 'hive_submit_review_round', {
    reviewId,
    axes: buildFullAxes('stale-c1-ref'),
    findings: [],
    tests: [c1TestRef],
  })
  negativeChecks.staleTestRefOnC2Rejected = { rejected: staleRefRes.isError === true, detail: summarizeError(staleRefRes) }
  assert.equal(staleRefRes.isError, true, 'stale test ref from c1 must be rejected on c2')
  assert.equal((await getReviewState()).reviews[0].rounds.length, 1, 'stale test rejection must NOT increment round count')

  await openGate('g8-r2-submit')

  // === STEP 7.6: Wait for Round 2 fail -> fix2 -> c3 -> Round 3 fail -> auto adjudication ===
  currentStage = 'phase7-6-three-fails-one-adjudication'
  const settledAdj = await waitUntil('3rd formal fail triggers exactly 1 automatic adjudication', async () => {
    const st = await getReviewState()
    const rev = st.reviews[0]
    if (rev?.rounds?.length === 3 && rev?.status === 'adjudication-required' && st.adjudications.length >= 1) {
      const adj = st.adjudications[0]
      if (adj.status !== 'in-progress') return st
    }
    return null
  }, 90000, 250)

  commits.c3 = await gitOut(worktreePath, ['rev-parse', 'HEAD'])
  assert.notEqual(commits.c3, commits.c2, 'c3 must be a distinct Git commit from c2')
  assert.notEqual(commits.c3, commits.c1, 'c3 must be a distinct Git commit from c1')
  assert.equal(settledAdj.reviews.length, 1, 'must remain exactly 1 review record')
  assert.equal(settledAdj.reviews[0].rounds.length, 3, 'must have exactly 3 formal review rounds')
  assert.ok(settledAdj.reviews[0].rounds.every(r => r.verdict === 'fail'), 'all 3 rounds must be formal failures')
  assert.equal(settledAdj.reviews[0].mergeAuthorized, false, 'review must never authorize merge')
  assert.equal(settledAdj.adjudications.length, 1, '3 consecutive formal failures must trigger EXACTLY 1 adjudication')

  const adj = settledAdj.adjudications[0]
  adjudicationId = adj.id
  const adjudicatorSessionId = adj.adjudicator?.sessionId
  assert.ok(adjudicatorSessionId, 'adjudication must have an independent adjudicator sessionId')
  assert.notEqual(adjudicatorSessionId, devSessionId, 'adjudicator must be independent from developer')
  assert.notEqual(adjudicatorSessionId, reviewer.sessionId, 'adjudicator must be independent from reviewer')
  if (lineageForkChildId) assert.notEqual(adjudicatorSessionId, lineageForkChildId, 'adjudicator must not be dev lineage fork child')
  assert.equal(adj.conclusion, 'misjudged', 'controlled adjudicator must submit ledger-grounded conclusion')
  assert.equal(adj.mergeAuthorized, false, 'adjudication must never authorize merge')
  await waitIdle(adjudicatorSessionId, 45000)
  await waitIdle(reviewer.sessionId, 30000)
  await waitIdle(devSessionId, 30000)

  recordPhase('phase7-6-three-fails-one-adjudication', {
    commits,
    rounds: settledAdj.reviews[0].rounds.length,
    adjudicationCount: settledAdj.adjudications.length,
    adjudicatorSessionId,
    conclusion: adj.conclusion,
  })

  // === STEP 7.7: Post-stop duplicate/bypass guards ===
  currentStage = 'phase7-7-post-stop-guards'
  recordScriptAction('reviewer', 'direct-tool-check', 'hive_submit_review_round negative: 4th round after loop stopped')
  const fourthRoundRes = await direct(reviewer.sessionId, 'hive_submit_review_round', {
    reviewId,
    axes: buildFullAxes('fourth-round'),
    findings: [{ category: 'spec-deviation', summary: '4th round attempt', evidence: 'should reject' }],
    tests: [],
  })
  negativeChecks.fourthRoundRejected = { rejected: fourthRoundRes.isError === true, detail: summarizeError(fourthRoundRes) }
  assert.equal(fourthRoundRes.isError, true, '4th review round after loop stop must be rejected')

  recordScriptAction('developer', 'direct-tool-check', 'hive_resubmit_review negative: after adjudication-required')
  const postStopResubRes = await direct(devSessionId, 'hive_resubmit_review', { reviewId })
  negativeChecks.postStopResubmitRejected = { rejected: postStopResubRes.isError === true, detail: summarizeError(postStopResubRes) }
  assert.equal(postStopResubRes.isError, true, 'resubmit after adjudication-required must be rejected')

  recordScriptAction('manager', 'direct-tool-check', 'hive_start_adjudication duplicate: after auto adjudication')
  const dupAdjRes = await direct(mgr.sessionId, 'hive_start_adjudication', { reference: issueRef, reviewId, adjudicator: adjExtra.sessionId })
  negativeChecks.duplicateAdjudicationRejected = { rejected: dupAdjRes.isError === true, detail: summarizeError(dupAdjRes) }
  assert.equal(dupAdjRes.isError, true, 'duplicate start_adjudication must be rejected')

  const finalRevState = await getReviewState()
  assert.equal(finalRevState.reviews.length, 1)
  assert.equal(finalRevState.reviews[0].rounds.length, 3)
  assert.equal(finalRevState.adjudications.length, 1)

  // === STEP 7.8: Verify fake-gh public comments, native turn counts, and boundaries ===
  currentStage = 'phase7-8-accounting-and-boundaries'
  const ghAfter = readJson(ghStatePath)
  const issueCommentsAfter = ghAfter.commentsByIssue?.[String(issueNumber)] ?? []
  const planCommentsAfter = issueCommentsAfter.filter(c => String(c.body).includes('ghost-hive-issue-plan'))
  const newGhComments = issueCommentsAfter.slice(ghCommentsBefore)
  const ghCallsDelta = readJsonl(ghLogPath).slice(ghLogBeforeLen)
  const mockReqsDelta = readJsonl(mockLog).slice(mockLogBeforeLen)

  assert.equal(planCommentsAfter.length, 1, 'unique plan comment must still be exactly 1 after review & adjudication')
  assert.equal(ghCallsDelta.filter(c => c.unexpected).length, 0, 'no unexpected fake-gh calls during Phase 7')

  const mgrTurnsAfter = await getTurnCounts(mgr.sessionId)
  const devTurnsAfter = await getTurnCounts(devSessionId)
  const revTurnsAfter = await getTurnCounts(reviewer.sessionId)
  const adjTurnsAfter = await getTurnCounts(adjudicatorSessionId)
  assert.equal(mgrTurnsAfter.humanUserMessages, mgrTurnsBefore.humanUserMessages, 'Phase 7 must add ZERO human user turns on manager')
  assert.equal(devTurnsAfter.humanUserMessages, 0, 'developer must have ZERO human user turns')
  assert.equal(revTurnsAfter.humanUserMessages, 0, 'reviewer must have ZERO human user turns')
  assert.equal(adjTurnsAfter.humanUserMessages, 0, 'adjudicator must have ZERO human user turns')

  const reviewRoleReqs = mockReqsDelta.filter(r => /reviewer|adjudicator|g8-/.test(String(r.role ?? '')))
  const reviewTimelineLeaks = reviewRoleReqs.filter(r => (r.timelineTools?.length ?? 0) > 0 || r.hasPlanningText)

  const phase7Evidence = {
    status: 'verified-local-host',
    reviewId,
    adjudicationId,
    reviewerSessionId: reviewer.sessionId,
    adjudicatorSessionId,
    devSessionId,
    lineageForkAvailable,
    branch: execRec.branch,
    commits,
    rounds: finalRevState.reviews[0].rounds.map(r => ({
      round: r.round,
      candidateCommit: r.candidateCommit,
      verdict: r.verdict,
      findingCount: r.findings.length,
      findingIds: r.findings.map(f => f.id),
      testCount: r.tests.length,
      testExitCodes: r.tests.map(t => t.exitCode),
      autoFixStatus: r.autoFix?.status ?? null,
      autoFixDeliveryId: r.autoFix?.deliveryId ?? null,
    })),
    adjudication: {
      id: finalRevState.adjudications[0].id,
      status: finalRevState.adjudications[0].status,
      conclusion: finalRevState.adjudications[0].conclusion,
      trigger: finalRevState.adjudications[0].trigger,
      mergeAuthorized: finalRevState.adjudications[0].mergeAuthorized,
      items: finalRevState.adjudications[0].items,
      briefingOutcomes: (finalRevState.adjudications[0].briefings ?? []).map(b => b.outcome),
    },
    negativeChecks,
    ghPublicRecords: {
      commentsBeforePhase7: ghCommentsBefore,
      commentsAfterPhase7: issueCommentsAfter.length,
      newCommentsCount: newGhComments.length,
      uniquePlanComments: planCommentsAfter.length,
      ghCallsDuringPhase7: ghCallsDelta.length,
      unexpectedCallsDuringPhase7: ghCallsDelta.filter(c => c.unexpected).length,
      commentPreviews: newGhComments.map(c => ({ id: c.id, firstLine: String(c.body).split('\n')[0].slice(0, 140), length: String(c.body).length })),
    },
    turnCounts: {
      mgrHumanUserMessagesBefore: mgrTurnsBefore.humanUserMessages,
      mgrHumanUserMessagesAfter: mgrTurnsAfter.humanUserMessages,
      mgrDelta: mgrTurnsAfter.humanUserMessages - mgrTurnsBefore.humanUserMessages,
      dev: { humanUserMessages: devTurnsAfter.humanUserMessages, scriptReviewTriggers: devTurnsAfter.scriptReviewTriggers ?? 0, hiveReviewFixes: devTurnsAfter.hiveReviewFixes ?? 0 },
      reviewer: { humanUserMessages: revTurnsAfter.humanUserMessages, hiveReviewBriefings: revTurnsAfter.hiveReviewBriefings ?? 0 },
      adjudicator: { humanUserMessages: adjTurnsAfter.humanUserMessages, hiveAdjudicationBriefings: adjTurnsAfter.hiveAdjudicationBriefings ?? 0 },
    },
    boundaries: {
      model: 'controlled local OpenAI-compatible mock LLM (scripts/fixtures/277-combined-mock-llm.mjs + 277-review-mock.mjs)',
      realRemoteOrGh: false,
      internalLedgerDirectWrites: 0,
      scriptDirectActionsCount: scriptDirectActions.length,
      scriptDirectActions,
      mockRequestsDuringPhase7: mockReqsDelta.length,
      reviewRoleRequests: reviewRoleReqs.map(r => ({ seq: r.seq, role: r.role, toolName: r.toolName, actionKind: r.actionKind, timelineToolsCount: r.timelineTools?.length ?? 0, hasPlanningText: Boolean(r.hasPlanningText) })),
      reviewTimelineLeaksCount: reviewTimelineLeaks.length,
    },
    limitations: [
      'Real remote GitHub PR merge, branch protection, and CI checks were not executed (local fake-gh only).',
      'Candidate commits c1/c2/c3 and [HIVE-TEST] runs are real local temp-Git & native foreground bash tool calls driven by the controlled local mock LLM.',
      'G3 (split/replace sub-issues) runs in Phase 4c of the same combined host run prior to Phase 7.',
    ],
  }

  evidence.phases.reviewAdjudication = phase7Evidence
  if (reviewEvidenceFile) {
    fs.mkdirSync(path.dirname(reviewEvidenceFile), { recursive: true })
    fs.writeFileSync(reviewEvidenceFile, JSON.stringify(sanitizeEvidence({
      schemaVersion: 1,
      task: 'task-193 (G8)',
      runId: evidence.runId ?? null,
      startedAt: evidence.startedAt ?? null,
      generatedAt: new Date().toISOString(),
      passed: true,
      head: evidence.head,
      productCandidate: evidence.productCandidate,
      versions: evidence.versions,
      issueRef,
      ...phase7Evidence,
    }, { tempDir }), null, 2) + '\n', { mode: 0o600 })
  }

  console.log('[combined] PHASE 7 G8 REVIEW & ADJUDICATION VERIFIED', JSON.stringify({
    reviewId,
    adjudicationId,
    rounds: 3,
    adjudications: 1,
    conclusion: adj.conclusion,
    newGhComments: newGhComments.length,
    mgrHumanDelta: mgrTurnsAfter.humanUserMessages - mgrTurnsBefore.humanUserMessages,
    lineageForkAvailable,
    reviewTimelineLeaks: reviewTimelineLeaks.length,
  }))

  return phase7Evidence
  } catch (error) {
    let code = error instanceof assert.AssertionError ? 'ASSERTION_FAILED' : 'REVIEW_PHASE_FAILED'
    if (currentStage === 'phase7-2-self-review-negative') code = 'SELF_REVIEW_NOT_REJECTED'
    else if (currentStage === 'phase7-2-lineage-fork-negative') code = 'LINEAGE_FORK_REVIEW_NOT_REJECTED'
    else if (currentStage === 'phase7-1-dev-candidate-c1' && !c1Moved) {
      const sandboxUnavailable = summarizeDevSeedBashResults(devSeedBashResults).some(r => r.resultKind === 'SANDBOX_UNAVAILABLE')
      code = sandboxUnavailable ? 'NESTED_SANDBOX_UNAVAILABLE' : 'DEV_CANDIDATE_C1_NOT_CREATED'
    }
    await saveReviewFailure({
      stage: currentStage,
      code,
      message: String(error?.message ?? error).slice(0, 600),
    })
    throw error
  }
}
