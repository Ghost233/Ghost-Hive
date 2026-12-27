#!/usr/bin/env node
// #217 strict READ-ONLY evidence verifier.
// - Never mutates stores, never writes GitHub, never nudges/judges/dispatches,
//   and never synthesizes missing receipts.
// - Reuses real Ghost-Hive parsers, policy resolvers, work-record readiness,
//   and persisted store openers (strictly read-only: only opened when present).
// - Rejects fabricated/legacy shapes, missing seats, time inversions, and
//   recomputed concurrency overflows.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { analyzeUserInstruction, parseIssueReference } from '../plugin/dsh-ghost-hive/lib/github-issue.js'
import { redactSensitiveText } from '../plugin/dsh-ghost-hive/lib/redact.js'
import { withoutConsultDeliveries, withoutQueuedDeliveries } from '../plugin/dsh-ghost-hive/lib/consult.js'
import { buildFixInstruction, reviewBriefingDeliveryId, testCommandDigest } from '../plugin/dsh-ghost-hive/lib/review.js'
import { reviewAutoFixDeliveryId } from '../plugin/dsh-ghost-hive/lib/review/auto-fix.js'
import { reviewContextBoundary } from '../plugin/dsh-ghost-hive/lib/review/continuity.js'
import { withoutExchangeDeliveries } from '../plugin/dsh-ghost-hive/lib/exchange.js'
import { isCommit } from '../plugin/dsh-ghost-hive/lib/release.js'
import { resolveActionPolicy, matchStartAllowlist, mergeAllowTarget } from '../plugin/dsh-ghost-hive/lib/authorization/start-policy.js'
import {
  evaluatePreMergeReadiness,
  evaluateReceiptReadiness,
  buildDeliveryReadiness,
} from '../plugin/dsh-ghost-hive/lib/work-record/delivery-readiness.js'
import { openWorkRecordStore } from '../plugin/dsh-ghost-hive/lib/work-record/store.js'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'
import { openExecutionStore } from '../plugin/dsh-ghost-hive/lib/execution-store.js'
import { openReviewStore } from '../plugin/dsh-ghost-hive/lib/review-store.js'
import { openMainSettleStore } from '../plugin/dsh-ghost-hive/lib/main-settle-store.js'
import { openModelSettings } from '../plugin/dsh-ghost-hive/lib/model-settings.js'
import { classifyDeviation, isRetiredBusyCorrection, openDiagnosisStore } from '../plugin/dsh-ghost-hive/lib/diagnosis.js'
import { openSupervisionSessionStore } from '../plugin/dsh-ghost-hive/lib/supervision-session.js'
import { openFollowupVerificationStore } from '../plugin/dsh-ghost-hive/lib/supervision/followup.js'
import { openStartAuthorizationStore } from '../plugin/dsh-ghost-hive/lib/permission/start-policy-store.js'
import { openCapacitySettings } from '../plugin/dsh-ghost-hive/lib/capacity-settings.js'
import { KEY_REPORT_FILE } from '../plugin/dsh-ghost-hive/lib/reporting/key-reporting.js'

export const REQUIRED_SUPERVISION_MODEL = Object.freeze({
  provider: 'magpie-responses',
  model: 'codex/gpt-6-luna',
})

const FORBIDDEN_INTERVENTION_KINDS = new Set([
  'human-nudge',
  'script-nudge',
  'manual-continue',
  'script-review-verdict',
  'script-handoff-command',
  'script-substituted-dispatch',
  'synthetic-success-receipt',
])

const BYPASS_ARG_PATTERNS = [
  /danger-full-access/i,
  /bypass-approvals/i,
  /auto-approve-all/i,
  /--no-verify\b/i,
]

const SECRET_PATTERNS = [
  /\bghp_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bsk-[A-Za-z0-9]{20,}\b/,
]

const MODEL_ROLE_IDS = new Set(['space-manager', 'repo-owner', 'execution', 'review', 'arbitration'])
const SEAT_STATUSES = new Set(['held', 'released'])
const REVIEW_VERDICTS = new Set(['pass', 'fail'])

const isPlainObject = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
const isNonEmptyString = v => typeof v === 'string' && v.trim() !== ''

function parseIsoMs(v) {
  if (!isNonEmptyString(v)) return null
  const ms = Date.parse(v)
  return Number.isFinite(ms) ? ms : null
}

function addFailure(failures, code, message, detail = null) {
  failures.push({ code, message, ...(detail ? { detail } : {}) })
}

function normalizeIssueKey(raw) {
  if (!isNonEmptyString(raw)) return ''
  const trimmed = raw.trim()
  const stripped = trimmed.replace(/^github\.com\//i, '')
  try {
    return parseIssueReference(stripped).key.toLowerCase()
  } catch {
    return ''
  }
}

function shortIssueKey(raw) {
  return normalizeIssueKey(raw).replace(/^github\.com\//, '')
}

function isFixtureRemote(url) {
  if (!isNonEmptyString(url)) return false
  const trimmed = url.trim()
  return /^https:\/\/github\.com\/fixture-org\/[A-Za-z0-9._-]+(?:\.git)?$/.test(trimmed)
    || trimmed.startsWith('file://')
    || trimmed.startsWith('/tmp/')
    || trimmed.startsWith('/var/folders/')
}

function hasLineageOverlap(lineageA, lineageB) {
  if (!Array.isArray(lineageA) || !Array.isArray(lineageB)) return false
  const setA = new Set(lineageA.filter(Boolean))
  return lineageB.some(id => setA.has(id))
}

export function nativeResults(events, sessionId, name, mainIssue) {
  const calls = new Map()
  const results = []
  for (const event of events) {
    if (event?.sessionId !== sessionId || !Number.isSafeInteger(event.time) || !Number.isSafeInteger(event.seq) || event.seq < 0
      || !Number.isSafeInteger(event.data?.turn) || event.data.turn < 0) continue
    const data = event.data
    if (event.type === 'tool/call' && data.name === name && data.callId) {
      try {
        const args = JSON.parse(data.arguments)
        if (name === 'hive_register_wait' || (isNonEmptyString(mainIssue) && parseIssueReference(args.main).key === mainIssue)) calls.set(data.callId, { event, args })
      } catch { /* malformed calls cannot prove delivery */ }
    }
    if (event.type !== 'tool/result' || data.message?.source?.kind !== 'tool') continue
    const { event: call, args } = calls.get(data.message.source.callId) ?? {}
    calls.delete(data.message.source.callId)
    if (!call || data.message.isError === true || call.seq >= event.seq || call.time > event.time || call.data.turn !== data.turn
      || (data.message.toolCallId !== undefined && data.message.toolCallId !== call.data.callId)) continue
    const text = data.message.content?.[0]?.text
    if (typeof text === 'string') results.push({ call, args, event, text, lines: text.split('\n') })
  }
  return results
}

// One executor can serve multiple tickets. Pair the exact rendered issue and
// registration time before counting an earlier cycle hidden by the latest marker.
export function nativeWaitCycles(events, execution) {
  const waits = []
  const issueKey = execution.issueKey
  const current = execution.registeredWait
  for (const sessionId of executionLineageSet(execution)) {
    for (const { call, event, args, text } of nativeResults(events, sessionId, 'hive_register_wait')) {
      if (typeof args?.condition !== 'string' || !args.condition.trim()) continue
      const condition = redactSensitiveText(args.condition.trim()).trim().slice(0, 500)
      if (!condition || (args.issueKey !== undefined && args.issueKey !== issueKey)) continue
      if (args.resolveRegisteredAt === undefined) {
        const prefix = `已在当前受管执行会话登记真实等待（${issueKey}）：${condition}，登记时间 `
        if (!text.startsWith(prefix)) continue
        const registeredAt = text.slice(prefix.length)
        const at = parseIsoMs(registeredAt)
        if (at === null || at < call.time || at > event.time) continue
        waits.push({ issueKey, sessionId, condition, registeredAt, registerSeq: call.seq, active: true, resolvedAt: null })
      } else {
        const wait = waits.at(-1)
        if (!wait?.active || wait.sessionId !== sessionId || wait.condition !== condition || args.issueKey !== issueKey
          || args.resolveRegisteredAt !== wait.registeredAt || call.seq <= wait.registerSeq || call.time < Date.parse(wait.registeredAt)
          || text !== `已解除等待（${issueKey}）：${condition}`) continue
        const at = current?.registeredAt === wait.registeredAt ? parseIsoMs(current.resolvedAt) : event.time
        if (at === null || at < call.time || at > event.time) continue
        Object.assign(wait, { active: false, resolvedAt: new Date(at).toISOString(), resolveSeq: call.seq })
      }
    }
  }
  return waits.sort((a, b) => Date.parse(a.registeredAt) - Date.parse(b.registeredAt))
}

function executionLineageSet(execRow) {
  const ids = new Set()
  if (isNonEmptyString(execRow?.sessionId)) ids.add(execRow.sessionId)
  if (isNonEmptyString(execRow?.originalSessionId)) ids.add(execRow.originalSessionId)
  if (Array.isArray(execRow?.sessions)) {
    for (const s of execRow.sessions) {
      if (isNonEmptyString(s?.sessionId)) ids.add(s.sessionId)
    }
  }
  return ids
}

function reviewExecutorLineageSet(revRow) {
  const ids = new Set()
  if (isNonEmptyString(revRow?.executorSessionId)) ids.add(revRow.executorSessionId)
  if (isNonEmptyString(revRow?.activeExecutorSessionId)) ids.add(revRow.activeExecutorSessionId)
  for (const t of revRow?.executorTransfers ?? []) {
    if (isNonEmptyString(t?.fromSessionId)) ids.add(t.fromSessionId)
    if (isNonEmptyString(t?.toSessionId)) ids.add(t.toSessionId)
    for (const id of t?.lineage ?? []) if (isNonEmptyString(id)) ids.add(id)
  }
  return ids
}

function reviewerLineupSet(revRow) {
  const ids = new Set()
  if (isNonEmptyString(revRow?.reviewer?.sessionId)) ids.add(revRow.reviewer.sessionId)
  for (const t of revRow?.reviewerTransfers ?? []) {
    if (isNonEmptyString(t?.fromSessionId)) ids.add(t.fromSessionId)
    if (isNonEmptyString(t?.toSessionId)) ids.add(t.toSessionId)
  }
  return ids
}

// Validate real persisted execution-store shape & compute seat interval overlap.
export function inspectExecutions(doc, failures) {
  if (!isPlainObject(doc) || doc.version !== 1 || !Array.isArray(doc.executions)) {
    addFailure(failures, 'PERSISTED_STORE_INVALID', 'executions.json must match { version: 1, executions: [...] }.')
    return { rows: null, valid: false, peakOverlap: null }
  }
  let valid = true
  const seenKeys = new Set()
  const seenIds = new Set()
  const points = []
  let hasSeatInterval = false
  for (const row of doc.executions) {
    if (!isPlainObject(row) || !isNonEmptyString(row.id) || seenIds.has(row.id)) {
      valid = false
      addFailure(failures, 'PERSISTED_STORE_INVALID', 'executions.json contains missing or duplicate execution id.')
      continue
    }
    seenIds.add(row.id)
    if (row.candidateCommit !== undefined || row.startedAt !== undefined || row.endedAt !== undefined) {
      valid = false
      addFailure(failures, 'PERSISTED_STORE_INVALID', `Execution ${row.id} carries non-canonical top-level candidateCommit/startedAt/endedAt fields.`)
    }
    if (!isNonEmptyString(row.repoKey) || !Number.isSafeInteger(row.number) || row.number <= 0 || row.issueKey !== `${row.repoKey}#${row.number}`) {
      valid = false
      addFailure(failures, 'PERSISTED_STORE_INVALID', `Execution ${row.id} has invalid repoKey/number/issueKey identity.`)
      continue
    }
    const normKey = normalizeIssueKey(row.issueKey)
    if (seenKeys.has(normKey)) {
      valid = false
      addFailure(failures, 'PERSISTED_STORE_INVALID', `executions.json must have exactly one row per issue; duplicate found for ${row.issueKey}.`)
    }
    seenKeys.add(normKey)
    if (!Array.isArray(row.seats) || row.seats.length === 0) {
      valid = false
      addFailure(failures, 'SEAT_INVALID', `Execution ${row.issueKey} is missing non-empty seats[].`)
      continue
    }
    if (row.sessionId !== null && row.sessionId !== undefined) {
      if (!Array.isArray(row.sessions) || row.sessions.length === 0 || row.sessions[0]?.sessionId !== row.originalSessionId || row.sessions.at(-1)?.sessionId !== row.sessionId) {
        valid = false
        addFailure(failures, 'PERSISTED_STORE_INVALID', `Execution ${row.issueKey} has inconsistent sessionId/originalSessionId/sessions lineage.`)
      }
    }
    let prevReleaseMs = null
    for (let i = 0; i < row.seats.length; i += 1) {
      const seat = row.seats[i]
      if (!isPlainObject(seat) || !isNonEmptyString(seat.id) || !isNonEmptyString(seat.slotId) || !SEAT_STATUSES.has(seat.status)) {
        valid = false
        addFailure(failures, 'SEAT_INVALID', `Execution ${row.issueKey} seat[${i}] has invalid id/slotId/status.`)
        continue
      }
      const acqMs = parseIsoMs(seat.acquiredAt)
      if (acqMs === null) {
        valid = false
        addFailure(failures, 'SEAT_TIMESTAMP_INVALID', `Execution ${row.issueKey} seat[${i}] has invalid acquiredAt timestamp.`)
        continue
      }
      if (prevReleaseMs !== null && acqMs < prevReleaseMs) {
        valid = false
        addFailure(failures, 'SEAT_TIME_INVERTED', `Execution ${row.issueKey} seat[${i}].acquiredAt precedes prior seat releasedAt.`)
      }
      if (seat.status === 'released') {
        const relMs = parseIsoMs(seat.releasedAt)
        if (relMs === null) {
          valid = false
          addFailure(failures, 'SEAT_TIMESTAMP_INVALID', `Execution ${row.issueKey} seat[${i}] is released without valid releasedAt.`)
          continue
        }
        if (!isNonEmptyString(seat.releaseReason) || seat.releaseCount !== 1) {
          valid = false
          addFailure(failures, 'SEAT_INVALID', `Execution ${row.issueKey} seat[${i}] is missing releaseReason or releaseCount=1.`)
        }
        if (relMs < acqMs) {
          valid = false
          addFailure(failures, 'SEAT_TIME_INVERTED', `Execution ${row.issueKey} seat[${i}].releasedAt precedes acquiredAt.`)
          continue
        }
        points.push({ ms: acqMs, delta: 1 }, { ms: relMs, delta: -1 })
        hasSeatInterval = true
        prevReleaseMs = relMs
      } else {
        if (seat.releasedAt !== null || seat.releaseCount !== 0 || i !== row.seats.length - 1) {
          valid = false
          addFailure(failures, 'SEAT_INVALID', `Execution ${row.issueKey} seat[${i}] held seat must be last with releasedAt=null and releaseCount=0.`)
        }
        points.push({ ms: acqMs, delta: 1 })
        hasSeatInterval = true
        prevReleaseMs = Infinity
      }
    }
  }
  let peakOverlap = null
  if (hasSeatInterval) {
    // Process end (-1) before start (+1) at equal timestamps for handover boundaries.
    points.sort((a, b) => (a.ms !== b.ms ? a.ms - b.ms : a.delta - b.delta))
    let cur = 0
    let peak = 0
    for (const pt of points) {
      cur += pt.delta
      if (cur > peak) peak = cur
    }
    peakOverlap = peak
  }
  return { rows: doc.executions, valid, peakOverlap }
}

function inspectIntakes(doc, failures) {
  if (!isPlainObject(doc) || doc.version !== 1 || !Array.isArray(doc.intakes)) {
    addFailure(failures, 'PERSISTED_STORE_INVALID', 'intakes.json must match { version: 1, intakes: [...] }.')
    return null
  }
  for (const row of doc.intakes) {
    if (!isPlainObject(row) || !isNonEmptyString(row.id) || !isNonEmptyString(row.repoKey)
      || !Number.isSafeInteger(row.number) || row.number <= 0
      || row.takeover?.state !== 'taken-over' || typeof row.startIntent?.requested !== 'boolean'
      || !Array.isArray(row.activity)) {
      addFailure(failures, 'PERSISTED_STORE_INVALID', 'intakes.json contains record violating real intake-store schema.')
      return null
    }
  }
  return doc.intakes
}

function inspectReviews(doc, failures) {
  if (!isPlainObject(doc) || doc.version !== 1 || !Array.isArray(doc.reviews)) {
    addFailure(failures, 'PERSISTED_STORE_INVALID', 'reviews.json must match { version: 1, reviews: [...] }.')
    return null
  }
  let valid = true
  for (const row of doc.reviews) {
    if (!isPlainObject(row) || !isNonEmptyString(row.id) || !isNonEmptyString(row.repoKey)
      || !Number.isSafeInteger(row.number) || row.number <= 0 || row.issueKey !== `${row.repoKey}#${row.number}`) {
      valid = false
      addFailure(failures, 'PERSISTED_STORE_INVALID', 'reviews.json contains invalid review identity.')
      continue
    }
    if (row.candidateCommit !== undefined) {
      valid = false
      addFailure(failures, 'PERSISTED_STORE_INVALID', `Review ${row.id} carries non-canonical top-level candidateCommit; use currentCandidate.commit.`)
    }
    if (!isPlainObject(row.currentCandidate) || !isCommit(row.currentCandidate.commit)
      || !Number.isSafeInteger(row.currentCandidate.round) || row.currentCandidate.round < 1
      || parseIsoMs(row.currentCandidate.submittedAt) === null) {
      valid = false
      addFailure(failures, 'PERSISTED_STORE_INVALID', `Review ${row.id} is missing valid currentCandidate.{commit,round,submittedAt}.`)
    }
    if (row.mergeAuthorized !== false || !isNonEmptyString(row.reviewer?.sessionId) || !Array.isArray(row.rounds)) {
      valid = false
      addFailure(failures, 'PERSISTED_STORE_INVALID', `Review ${row.id} violates mergeAuthorized/reviewer/rounds contract.`)
      continue
    }
    for (let i = 0; i < row.rounds.length; i += 1) {
      const rnd = row.rounds[i]
      if (!isPlainObject(rnd) || rnd.round !== i + 1 || !isCommit(rnd.candidateCommit)
        || parseIsoMs(rnd.reviewedAt) === null || !REVIEW_VERDICTS.has(rnd.verdict) || !Array.isArray(rnd.tests)) {
        valid = false
        addFailure(failures, 'PERSISTED_STORE_INVALID', `Review ${row.id} round[${i}] violates real review-store schema (verdict must be pass|fail).`)
      }
    }
  }
  return valid ? doc.reviews : null
}

function inspectObjectMapStore(doc, field, fileLabel, failures, required = false) {
  if (!required && (doc === null || doc === undefined)) return null
  if (!isPlainObject(doc) || doc.version !== 1 || !isPlainObject(doc[field])) {
    addFailure(failures, 'PERSISTED_STORE_INVALID', `${fileLabel} must match { version: 1, ${field}: { ... } } (object, never array).`)
    return null
  }
  return doc[field]
}

function inspectMainSettles(doc, failures) {
  if (doc === null || doc === undefined) return null
  if (!isPlainObject(doc) || doc.version !== 1 || !Array.isArray(doc.deliveries) || !Array.isArray(doc.summaries)) {
    addFailure(failures, 'PERSISTED_STORE_INVALID', 'main-settles.json must match { version: 1, deliveries: [...], summaries: [...] }.')
    return null
  }
  return doc
}

function inspectStartAuth(doc, failures) {
  if (doc === null || doc === undefined) return null
  if (!isPlainObject(doc) || doc.version !== 1 || !Number.isSafeInteger(doc.revision) || doc.revision < 1
    || !isPlainObject(doc.policy) || !isPlainObject(doc.manualDecisions) || !isPlainObject(doc.denials)) {
    addFailure(failures, 'PERSISTED_STORE_INVALID', 'start-authorization.json violates real start-policy-store schema.')
    return null
  }
  return doc
}

function inspectModelSettings(doc, failures) {
  if (doc === null || doc === undefined) return null
  if (!isPlainObject(doc) || doc.version !== 1 || !isPlainObject(doc.global?.roles) || !isPlainObject(doc.repositories)) {
    addFailure(failures, 'PERSISTED_STORE_INVALID', 'models.json violates real model-settings schema.')
    return null
  }
  for (const role of Object.keys(doc.global.roles)) {
    if (!MODEL_ROLE_IDS.has(role)) {
      addFailure(failures, 'PERSISTED_STORE_INVALID', `models.json contains unknown role '${role}'.`)
      return null
    }
  }
  return doc
}



function isActionAuthorizedByPolicy(startAuth, { spaceId, repoKey, targetBranch, issueKey, action }) {
  if (!startAuth) return false
  const target = { spaceId: spaceId ?? null, repoKey, issueKey: issueKey ?? null }
  const resolved = resolveActionPolicy(startAuth.policy, target, action)
  if (resolved.forbidden) return false
  if (issueKey && startAuth.denials[issueKey]) return false
  if (resolved.mode === 'full') return true
  if (resolved.mode === 'allowlist') {
    if (action === 'merge') {
      const branchTarget = isNonEmptyString(targetBranch) ? mergeAllowTarget(repoKey, targetBranch) : null
      return Boolean(branchTarget && resolved.allowlist.includes(branchTarget))
    }
    return matchStartAllowlist(target, resolved.allowlist).hit
  }
  return false
}

function findNodeModulesSymlinks(rootDir) {
  if (!rootDir || !fs.existsSync(rootDir)) return []
  const found = []
  for (const candidate of ['node_modules', path.join('plugin', 'dsh-ghost-hive', 'node_modules')]) {
    const full = path.join(rootDir, candidate)
    try {
      if (fs.lstatSync(full).isSymbolicLink()) found.push(full)
    } catch { /* absent is desired */ }
  }
  return found
}

function externalMessages(events, persisted, spaceId) {
  const sent = new Map()
  const nonExchange = withoutExchangeDeliveries(events, persisted.exchangeLedger, persisted.coalesceLedger, null, spaceId)
  for (const row of Object.values(persisted.reviews?.reviews ?? {})) {
    if (!row || row.spaceId !== spaceId || !Array.isArray(row.briefings)) continue
    for (const brief of row.briefings) {
      if (!brief?.deliveryId || !['accepted', 'observed'].includes(brief.outcome) || !isCommit(brief.commit)
        || !Number.isSafeInteger(brief.round) || brief.sessionId === row.executorSessionId) continue
      const transfers = Array.isArray(row.reviewerTransfers) ? row.reviewerTransfers : []
      const sessions = [...transfers.map(transfer => transfer.fromSessionId), row.reviewer?.sessionId]
      if (!sessions.some((session, index) => session === brief.sessionId && brief.deliveryId === reviewBriefingDeliveryId(row.id, brief.round, brief.commit, index))) continue
      const candidate = { ...row, currentCandidate: { commit: brief.commit, round: brief.round } }
      const boundary = reviewContextBoundary(candidate)[0]
      sent.set(brief.deliveryId, { target: brief.sessionId, matches: text => typeof text === 'string' && text.split('\n', 2)[1] === boundary })
    }
  }
  for (const request of Object.values(persisted.diagnoses?.requests ?? {})) {
    const diagnosis = request?.diagnosis
    const receipt = diagnosis?.receipt ?? diagnosis?.lastAttempt?.receipt
    const prompt = receipt?.prompt
    if (request?.spaceId !== spaceId || !diagnosis?.sessionId || !prompt?.rpcId || prompt.found !== true
      || prompt.source !== 'durable-log' || !Number.isSafeInteger(prompt.seq) || !Number.isSafeInteger(receipt.turnEndSeq)) continue
    const position = prompt.eventType === 'agent/inbox/spliced' ? { inboxSeq: prompt.seq } : prompt.eventType === 'user/message' ? { userSeq: prompt.seq } : null
    if (position) sent.set(prompt.rpcId, { target: diagnosis.sessionId, ...position, after: 0, through: receipt.turnEndSeq,
      matches: text => typeof text === 'string' && text.startsWith('[HIVE-DIAGNOSIS]\n') && text.includes(`\n请求标识：${request.id}\n`) })
  }
  for (const row of Object.values(persisted.supervisionSessions?.relations ?? {})) {
    if (!row || row.spaceId !== spaceId || !Array.isArray(row.turns)) continue
    for (const turn of row.turns) {
      if (typeof turn?.requestId !== 'string' || !turn.requestId.startsWith('hive:supervision:') || !Number.isSafeInteger(turn.supervisorBaselineSeq) || !Number.isSafeInteger(turn.supervisorAfterSeq)) continue
      sent.set(turn.requestId, { target: row.sessionId, after: turn.supervisorBaselineSeq, through: turn.supervisorAfterSeq,
        matches: text => typeof text === 'string' && text.startsWith('[HIVE-SUPERVISION]\n') })
    }
  }
  const nonConsult = withoutConsultDeliveries(nonExchange, persisted.consultLedger, null, spaceId)
  return withoutExecutionDeliveries(withoutQueuedDeliveries(nonConsult, sent), persisted, spaceId)
}

// The review store appends a fresh review after a later seat submits a new candidate.
// A pending successor supersedes the earlier pass, even before it has any rounds.
export function latestExecutionReview(reviews, execution) {
  if (!execution?.id || !execution.spaceId || !execution.issueKey || !Array.isArray(reviews)) return undefined
  return reviews.findLast(row => row?.spaceId === execution.spaceId && row.executionId === execution.id && row.issueKey === execution.issueKey)
}

export function withoutExecutionDeliveries(events, persisted, spaceId) {
  const sent = new Map()
  for (const row of Object.values(persisted.executions?.executions ?? {})) {
    if (!row || row.spaceId !== spaceId || !Array.isArray(row.deliveries)) continue
    for (const receipt of row.deliveries) {
      if (typeof receipt?.id !== 'string' || !receipt.id || !Number.isSafeInteger(receipt.userSeq) || !['accepted', 'observed'].includes(receipt.status)) continue
      if (receipt.id.startsWith('hive-review-fix-')) {
        // Historical fix messages still belong to the exact review that sent them.
        const review = persisted.reviews?.reviews?.find(r => r?.executionId === row.id && r.issueKey === row.issueKey && r.spaceId === spaceId
          && r.rounds?.some(round => reviewAutoFixDeliveryId(r.id, round.round) === receipt.id))
        const failed = review?.rounds?.find(round => round.verdict === 'fail' && reviewAutoFixDeliveryId(review.id, round.round) === receipt.id)
        if (failed?.fixRequest?.deliveryId !== receipt.id || failed.fixRequest.sessionId !== receipt.sessionId
          || failed.autoFix?.deliveryId !== receipt.id || failed.autoFix.targetSessionId !== receipt.sessionId
          || !['sent', 'received', 'started'].includes(failed.autoFix.status)) continue
        const text = buildFixInstruction(review, failed, { execution: row })
        sent.set(receipt.id, { target: receipt.sessionId, userSeq: receipt.userSeq, text })
        continue
      }
      const header = `[HIVE-DISPATCH issue=${row.issueKey} dispatch=${row.dispatchId} delivery=${receipt.id} worktree=${row.worktreePath} branch=${row.branch}]`
      sent.set(receipt.id, { target: receipt.sessionId, userSeq: receipt.userSeq,
        matches: text => typeof text === 'string' && text.split('\n', 1)[0] === header })
    }
  }
  return withoutQueuedDeliveries(events, sent)
}

export function executionDeliveryLookup(events, persisted, spaceId) {
  const other = new Set(withoutExecutionDeliveries(events, persisted, spaceId))
  const acknowledged = events.filter(event => !other.has(event))
  return (row, id, completed = false) => {
    const delivery = row.deliveries?.find(item => item.id === id)
    if (!delivery || delivery.superseded || !acknowledged.some(event => event.sessionId === delivery.sessionId
      && event.seq === delivery.userSeq && event.data.source.rpcId === id)) return null
    if (completed) {
      const end = events.find(e => e.sessionId === delivery.sessionId && e.seq > delivery.userSeq
        && (e.type === 'turn/end' || e.type === 'turn/start'))
      if (delivery.endKind !== 'completed' || end?.type !== 'turn/end' || end.seq !== delivery.endSeq
        || end.data?.reason?.kind !== 'completed') return null
    }
    return delivery
  }
}

function canonicalWorktreeDir(dir) {
  if (typeof dir !== 'string' || !dir) return null
  try { return fs.realpathSync(dir) } catch { return path.resolve(dir) }
}

function toolCallArgs(argumentsValue) {
  if (argumentsValue && typeof argumentsValue === 'object') return argumentsValue
  if (typeof argumentsValue !== 'string') return null
  try { return JSON.parse(argumentsValue) } catch { return null }
}

// Resolve a test entry's command to its sha256 digest from either a plain command or sha256:<hex> ref;
// when commandDigest is also present it must agree with command.
function testEntryDigest(entry) {
  if (!entry || typeof entry !== 'object') return null
  const refMatch = typeof entry.command === 'string' ? /^sha256:([0-9a-f]{64})$/.exec(entry.command) : null
  const digest = refMatch ? refMatch[1]
    : (typeof entry.command === 'string' && entry.command.trim() !== '' ? testCommandDigest(entry.command) : null)
  if (!digest) return null
  if (entry.commandDigest !== undefined && (!/^[0-9a-f]{64}$/.test(entry.commandDigest) || entry.commandDigest !== digest)) return null
  return digest
}

// Synchronous native verification aligned with review.js readVerifiedCandidateTestRuns:
// execution.testRuns + unique bash/run_code tool/call + matching tool/result on the same session/turn/step.
export function verifiedCandidateNativeTests({ execution, candidate, sessionId, branch, worktreePath, events }) {
  if (!Array.isArray(events) || !Array.isArray(execution?.testRuns)) return []
  const expectedPath = canonicalWorktreeDir(worktreePath)
  if (!expectedPath || typeof sessionId !== 'string' || !sessionId || typeof candidate !== 'string' || !candidate || typeof branch !== 'string') return []
  const scoped = events.filter(event => event?.sessionId === sessionId)
  const callCounts = new Map()
  const calls = new Map()
  for (const event of scoped) {
    if (event.type !== 'tool/call') continue
    callCounts.set(event.seq, (callCounts.get(event.seq) ?? 0) + 1)
    calls.set(event.seq, event)
  }
  const results = scoped.filter(event => event.type === 'tool/result' && event.data?.message && typeof event.data.message === 'object' && event.data.message.isError !== true)
  const verified = []
  for (const run of execution.testRuns) {
    if (run?.sessionId !== sessionId || run.head !== candidate || run.branch !== branch || run.exitCode !== 0
      || canonicalWorktreeDir(run.cwd) !== expectedPath || typeof run.rootCallId !== 'string' || !run.rootCallId
      || !Number.isSafeInteger(run.callSeq) || !/^[0-9a-f]{64}$/.test(run.commandDigest ?? '')) continue
    if (callCounts.get(run.callSeq) !== 1) continue
    const call = calls.get(run.callSeq)
    if (call?.data?.callId !== run.rootCallId) continue
    if (call.data.name !== 'bash' && call.data.name !== 'run_code') continue
    if (call.data.name === 'bash') {
      const callArgs = toolCallArgs(call.data.arguments)
      if (callArgs?.run_in_background || typeof callArgs?.command !== 'string' || callArgs.command.trim() === '') continue
      if (testCommandDigest(callArgs.command) !== run.commandDigest) continue
    }
    const matchedResults = results.filter(event => event.seq > call.seq && event.data.message.toolCallId === run.rootCallId
      && event.data.turn === call.data.turn && event.data.step === call.data.step
      && (!event.data.message.source || (event.data.message.source.kind === 'tool' && event.data.message.source.callId === run.rootCallId)))
    if (matchedResults.length !== 1 || !Number.isSafeInteger(matchedResults[0].seq)) continue
    verified.push({ sessionId: run.sessionId, callSeq: call.seq, resultSeq: matchedResults[0].seq, commandDigest: run.commandDigest, cwd: run.cwd })
  }
  return verified
}

// Verified repair turn plus subsequent verified same-session A delivery turns after the repair delivery.
export function verifiedRepairWindows(lookup, a, repairId, sessionId) {
  const fix = lookup(a, repairId, true)
  if (!fix || fix.sessionId !== sessionId || !Number.isSafeInteger(fix.userSeq) || !Number.isSafeInteger(fix.endSeq) || !(fix.userSeq < fix.endSeq)) return []
  const windows = [{ userSeq: fix.userSeq, endSeq: fix.endSeq, sessionId: fix.sessionId }]
  for (const item of a.deliveries ?? []) {
    if (item?.id === repairId || (typeof item?.id === 'string' && item.id.startsWith('hive-review-fix-'))) continue
    const delivery = lookup(a, item.id, true)
    if (!delivery || delivery.sessionId !== sessionId || !Number.isSafeInteger(delivery.userSeq) || !Number.isSafeInteger(delivery.endSeq)
      || !(delivery.userSeq < delivery.endSeq) || delivery.userSeq <= fix.endSeq) continue
    windows.push({ userSeq: delivery.userSeq, endSeq: delivery.endSeq, sessionId: delivery.sessionId })
  }
  return windows
}

function repairPassingTestsVerified({ lookup, a, review, ticket, events, repairId }) {
  const passed = review?.rounds?.at(-1)
  const candidate = review?.currentCandidate?.commit
  const sessionId = review?.currentCandidate?.ownerSessionId ?? review?.executorSessionId
  if (!passed || passed.verdict !== 'pass' || typeof candidate !== 'string' || !sessionId) return false
  if (!ticket || !Array.isArray(ticket.tests)) return false
  if (review.worktreePath !== a.worktreePath || review.branch !== a.branch) return false
  const expectedPath = canonicalWorktreeDir(review.worktreePath)
  const windows = verifiedRepairWindows(lookup, a, repairId, sessionId)
  if (windows.length === 0) return false
  const nativeRuns = verifiedCandidateNativeTests({
    execution: a, candidate, sessionId, branch: review.branch, worktreePath: review.worktreePath, events,
  })
  const roundTests = (passed.tests ?? []).filter(t => t?.exitCode === 0 && t.native?.sessionId === sessionId && t.native?.head === candidate
    && canonicalWorktreeDir(t.native?.cwd) === expectedPath)
  const summaryTests = (!ticket.candidateCommit || ticket.candidateCommit === candidate)
    ? ticket.tests.filter(t => t?.exitCode === 0 && t.candidateCommit === candidate)
    : []
  return nativeRuns.some(run => {
    if (!roundTests.some(t => t.native.seq === run.resultSeq && testEntryDigest(t) === run.commandDigest)) return false
    if (!summaryTests.some(t => t.sessionId === run.sessionId && t.seq === run.resultSeq && testEntryDigest(t) === run.commandDigest)) return false
    return windows.some(w => w.sessionId === run.sessionId && run.callSeq > w.userSeq && run.resultSeq < w.endSeq)
  })
}

export function observedRepairSession(lookup, a, b, repair, review, events, ticket) {
  const repairId = repair?.deliveryId
  if (a === b || a.repoKey !== b.repoKey || a.spaceId !== b.spaceId || typeof repairId !== 'string' || !repairId.startsWith('hive-review-fix-')) return
  const start = lookup(a, a.seats[0]?.deliveryId, true)
  const next = lookup(b, b.seats[0]?.deliveryId, true)
  const fix = lookup(a, repairId, true)
  const sid = start?.sessionId
  if (!isNonEmptyString(sid) || next?.sessionId !== sid || fix?.sessionId !== sid
    || !(start.endSeq < next.userSeq && next.endSeq < fix.userSeq)) return
  // A delivered fix prompt alone does not prove who supplied the passing candidate.
  if (!review || review.worktreePath !== a.worktreePath || review.branch !== a.branch) return
  const failed = review.rounds?.findLast(round => round.verdict === 'fail' && round.autoFix?.deliveryId)
  if (!failed || failed.autoFix.deliveryId !== repairId) return
  const passed = review.rounds?.at(-1)
  const candidate = review.currentCandidate
  if (!failed || failed.executorSessionId !== sid || failed.fixRequest?.sessionId !== sid
    || !candidate || (candidate.ownerSessionId ?? review.executorSessionId) !== sid
    || passed?.verdict !== 'pass' || passed.executorSessionId !== sid || passed.round !== candidate.round
    || passed.round <= failed.round || passed.candidateCommit !== candidate.commit || candidate.commit === failed.candidateCommit) return
  const failedAt = parseIsoMs(failed.reviewedAt), acquiredAt = parseIsoMs(repair.acquiredAt), passedAt = parseIsoMs(passed.reviewedAt)
  if (!(failedAt !== null && acquiredAt !== null && passedAt !== null && failedAt <= acquiredAt && acquiredAt <= passedAt)) return
  if (!repairPassingTestsVerified({ lookup, a, review, ticket, events, repairId })) return
  return sid
}

function provenRecallCandidate(events, row, recall) {
  if (recall?.requestedBy !== 'supervision' || recall.kind !== 'omission' || recall.status !== 'resolved'
    || !Number.isSafeInteger(recall.attempts) || recall.attempts < 1 || !isNonEmptyString(recall.deliveryId)
    || !/^(?:progress-resumed|progress|completed|receipt-recorded|wait-registered)(?::|$)/.test(recall.resolvedReason ?? '')) return
  const times = [recall.requestedAt, recall.deliveredAt, recall.resolvedAt].map(parseIsoMs)
  if (times.includes(null) || times[0] > times[1] || times[1] > times[2]) return
  if (!Array.isArray(row.deliveries) || !executionLineageSet(row).has(recall.targetSessionId)) return
  const delivery = row.deliveries.find(d => d?.id === recall.deliveryId)
  if (!delivery || delivery.superseded || delivery.sessionId !== recall.targetSessionId || delivery.endKind !== 'completed'
    || !Number.isSafeInteger(delivery.endSeq) || delivery.endSeq <= delivery.userSeq) return
  const session = events.filter(e => e.sessionId === delivery.sessionId)
  const message = session.find(e => e.seq === delivery.userSeq && e.type === 'user/message')
  const instruction = `[HIVE-RECALL issue=${row.issueKey} recall=${delivery.id} worktree=${row.worktreePath} branch=${row.branch} executor=${delivery.sessionId}]`
  const text = message?.data?.content?.[0]?.text
  if (message?.data?.source?.rpcId !== delivery.id || typeof text !== 'string' || !text.split('\n').includes(instruction)) return
  const other = withoutExecutionDeliveries(session, { executions: { executions: [row] } }, row.spaceId)
  if (other.includes(message)) return
  const end = session.find(e => e.seq > delivery.userSeq && (e.type === 'turn/end' || e.type === 'turn/start'))
  if (end?.type !== 'turn/end' || end.seq !== delivery.endSeq || end.data?.reason?.kind !== 'completed') return
  return { issueKey: row.issueKey, occurred: true, recallTriggeredBy: 'hive-supervision',
    recallId: delivery.id, recovered: true, resolvedAt: recall.resolvedAt }
}

export function observedHandoffRecall(events, row) {
  const current = provenRecallCandidate(events, row, row?.handoffRecall)
  if (current) return current
  const deliveries = Array.isArray(row?.deliveries) ? row.deliveries : []
  for (let i = deliveries.length - 1; i >= 0; i--) {
    const delivery = deliveries[i]
    const proof = delivery?.handoffRecallProof
    if (!delivery || typeof proof !== 'object' || proof === null) continue
    if (proof.deliveryId !== delivery.id || proof.issueKey !== row.issueKey || delivery.superseded) continue
    const retained = provenRecallCandidate(events, row, { ...proof, deliveryId: delivery.id })
    if (retained) return retained
  }
  return undefined
}

// Only completed ordinary corrections with no diagnostic activity are outside the Sol audit.
function requiresDiagnosis(row) {
  return row.direct === true || row.classification?.level === 'complex' || row.status === 'awaiting-diagnosis'
    || row.diagnosis?.attempts > 0 || !!row.diagnosis?.sessionId
    || (Array.isArray(row.findings) && classifyDeviation(row).level === 'complex')
}

function correctionOnly(row, intakes) {
  if (requiresDiagnosis(row)) return false
  const d = row.diagnosis
  if (d?.attempts !== 0 || d.sessionId !== null || d.lastAttempt != null || d.receipt != null || d.verdict != null || d.grounded === true) return false
  if (row.status === 'corrected') return row.classification?.level === 'simple' && row.correction?.status === 'delivered'
  return isRetiredBusyCorrection(row, intakes)
}

// A missing optional store alone cannot establish that escalation was unnecessary.
function solApplicability(bundle, requests, relations, executions) {
  const { persisted, spaceId, nativeEvents } = bundle
  if (!spaceId || !Array.isArray(nativeEvents) || !executions?.length || !relations
    || (persisted.diagnoses != null && !requests) || bundle.storeErrors?.length) return 'insufficient-evidence'
  const issues = new Set(executions.filter(row => row.spaceId === spaceId).map(row => row.issueKey))
  const corrections = new Set()
  const rows = Object.values(requests ?? {})
  if (rows.some(row => row?.spaceId === spaceId && requiresDiagnosis(row))) return 'required-unverified'
  for (const row of rows) {
    if (!row?.spaceId) return 'insufficient-evidence'
    if (row.spaceId !== spaceId) continue
    if (!issues.has(row.issueKey) || corrections.has(row.issueKey) || !Array.isArray(row.findings)
      || !correctionOnly(row, persisted.intakes?.intakes)) return 'insufficient-evidence'
    corrections.add(row.issueKey)
  }
  if (bundle.models?.sol != null || nativeEvents.some(e => e.type === 'user/message' && e.data?.content?.[0]?.text?.startsWith?.('[HIVE-DIAGNOSIS]'))
    || executions.some(e => e.spaceId === spaceId && e.safeWait?.kind === 'diagnosis' && e.safeWait.active)) return 'insufficient-evidence'
  let observed = false
  for (const rel of Object.values(relations)) {
    if (rel?.spaceId !== spaceId || rel.role !== 'executor' || !issues.has(rel.targetId)) continue
    const session = nativeEvents.filter(e => e.sessionId === rel.sessionId)
    const external = externalMessages(session, persisted, spaceId)
    for (const turn of rel.turns ?? []) {
      if (turn.status !== 'aligned' && turn.status !== 'deviation') continue
      if (!turn.requestId?.startsWith?.('hive:supervision:')) return 'insufficient-evidence'
      if (turn.status === 'deviation' && !corrections.delete(rel.targetId)) return 'insufficient-evidence'
      const msg = session.find(e => e.type === 'user/message' && e.data?.source?.kind === 'user' && e.data.source.rpcId === turn.requestId)
      const end = msg && session.find(e => e.seq > msg.seq && (e.type === 'turn/end' || e.type === 'turn/start'))
      if (!msg || external.includes(msg) || end?.type !== 'turn/end' || end.data?.reason?.kind !== 'completed'
        || !(end.seq <= turn.supervisorAfterSeq)) return 'insufficient-evidence'
      observed = true
    }
  }
  return observed && corrections.size === 0 ? 'not-applicable' : 'insufficient-evidence'
}

export function observedSolSession(events, persisted, spaceId) {
  const rows = Object.values(persisted.diagnoses?.requests ?? {}).filter(row => row?.spaceId === spaceId
    && !correctionOnly(row, persisted.intakes?.intakes))
  if (!rows.length) return
  if (!Array.isArray(persisted.executions?.executions) || !Array.isArray(persisted.reviews?.reviews)) return
  const involved = new Set(Object.values(persisted.supervisionSessions?.relations ?? {}).map(row => row?.sessionId))
  const space = persisted.spaces?.spaces?.find(row => row.id === spaceId)
  involved.add(space?.managerSessionId)
  for (const repo of space?.businessRepos ?? []) involved.add(repo?.owner?.sessionId)
  for (const review of persisted.reviews.reviews) {
    if (!review || !Array.isArray(review.rounds)) return
    for (const id of reviewerLineupSet(review)) involved.add(id)
    for (const round of review.rounds ?? []) involved.add(round.reviewerSessionId)
  }
  const issues = new Set()
  for (const exec of persisted.executions?.executions ?? []) {
    if (exec?.spaceId === spaceId) issues.add(exec.issueKey)
    for (const id of executionLineageSet(exec)) involved.add(id)
  }
  for (const row of rows) {
    const diagnosis = row.diagnosis, sid = diagnosis?.sessionId
    const receipt = diagnosis?.receipt, prompt = receipt?.prompt
    if (!issues.has(row.issueKey) || !isNonEmptyString(sid) || sid === row.executorSessionId || involved.has(sid) || diagnosis.grounded !== true
      || !['solution', 'no-solution'].includes(diagnosis.verdict) || !prompt?.found || !isNonEmptyString(prompt.rpcId)) return
    const session = events.filter(e => e.sessionId === sid)
    const external = externalMessages(session, { diagnoses: { requests: [row] } }, spaceId)
    const message = session.find(e => e.type === 'user/message' && e.data?.source?.rpcId === prompt.rpcId)
    if (!message || external.includes(message)) return
    const end = session.find(e => e.seq > message.seq && (e.type === 'turn/end' || e.type === 'turn/start'))
    if (end?.type !== 'turn/end' || end.seq !== receipt.turnEndSeq || end.data?.reason?.kind !== 'completed') return
    const contexts = session.filter(e => e.type === 'request/context')
    if (!contexts.some(e => e.seq > message.seq && e.seq < end.seq)
      || !contexts.every(e => e.data?.provider === 'magpie-responses' && e.data.model === 'codex/gpt-6.2-sol')) return
  }
  return rows[0].diagnosis.sessionId
}

// AC4 needs an actual automatic first review while the manager is idle. A
// ticket flag or an idle snapshot taken after the review is insufficient.
function idleInitialReview(bundle, events, tickets) {
  const { persisted, spaceId } = bundle
  const pool = persisted?.reviewPool, samples = persisted?.reviewStarts
  if (pool?.version !== 1 || !Array.isArray(pool.entries) || !Array.isArray(samples)) return null
  if (!Array.isArray(persisted.intakes?.intakes)) return null
  const manager = persisted.intakes.intakes.find(row => row?.spaceId === spaceId
    && normalizeIssueKey(`${row.repoKey}#${row.number}`) === normalizeIssueKey(bundle.mainIssue))?.mainSessionId
  if (!manager || !Array.isArray(persisted.reviews?.reviews) || !Array.isArray(persisted.executions?.executions)) return null
  const space = persisted.spaces?.spaces?.find(s => s?.id === spaceId)
  if (space && space.managerSessionId !== manager) return null
  const managerEvents = events.filter(e => e?.sessionId === manager)
  for (const entry of pool.entries) {
    const receipt = entry?.startReceipt, brief = receipt?.briefing, candidate = entry?.candidate
    if (entry?.auto !== true || entry.kind !== 'initial-review' || entry.spaceId !== spaceId || receipt?.accepted !== true
      || brief?.round !== 1 || !isCommit(candidate?.commit) || candidate.commit !== brief.commit || brief.sessionId === manager
      || brief.sessionId !== receipt.reviewer?.sessionId || !['accepted', 'observed'].includes(brief.outcome)) continue
    const review = persisted.reviews.reviews.find(r => r?.id === receipt.reviewId && r.spaceId === spaceId && r.executionId === entry.executionId)
    const issueKey = review?.issueKey
    if (!issueKey || !Array.isArray(review.briefings) || entry.workKey !== 'review:' + issueKey || !tickets.some(t => normalizeIssueKey(t?.issueKey) === issueKey)
      || review.rounds?.[0]?.candidateCommit !== candidate.commit || review.rounds[0].reviewerSessionId !== brief.sessionId
      || !review.briefings?.some(b => b.deliveryId === brief.deliveryId && b.sessionId === brief.sessionId && b.round === 1 && b.commit === candidate.commit)) continue
    const execution = persisted.executions.executions.find(e => e?.id === entry.executionId && e.issueKey === issueKey && e.spaceId === spaceId)
    if (!Array.isArray(execution?.seats) || !isNonEmptyString(candidate.seatId)) continue
    const seat = execution.seats.find(s => s?.id === candidate.seatId && s.status === 'released')
    const started = parseIsoMs(entry.startedAt), released = parseIsoMs(seat?.releasedAt)
    if (started === null || released === null || released > started || seat.releasedAt !== candidate.releasedAt) continue
    const sample = samples.find(s => s?.managerSessionId === manager && s.reviewerSessionId === brief.sessionId && s.deliveryId === brief.deliveryId)
    if (sample?.running !== false || sample.pendingCount !== 0 || sample.workCount !== 0 || !Number.isSafeInteger(sample.cursor)
      || !Number.isSafeInteger(sample.sampledAt) || !Number.isSafeInteger(sample.seq)) continue
    const reviewerEvents = events.filter(e => e?.sessionId === brief.sessionId)
    const msg = reviewerEvents.find(e => e.seq === sample.seq && e.type === 'user/message' && e.data?.source?.rpcId === brief.deliveryId)
    if (!Number.isSafeInteger(msg?.time) || msg.time < started || msg.time > sample.sampledAt
      || externalMessages(reviewerEvents, { reviews: { reviews: [review] } }, spaceId).includes(msg)) continue
    const lastTurn = managerEvents.findLast(e => e.seq <= sample.cursor && ['turn/start', 'turn/end'].includes(e.type))
    if (lastTurn?.type !== 'turn/end' || !Number.isSafeInteger(lastTurn.time) || lastTurn.time >= started
      || !managerEvents.some(e => e.seq === sample.cursor) || managerEvents.some(e => e.type === 'turn/start' && e.seq > lastTurn.seq && e.time <= sample.sampledAt)) continue
    return { issueKey, reviewId: review.id, deliveryId: brief.deliveryId, candidateCommit: candidate.commit, startedAt: entry.startedAt,
      reviewerSessionId: brief.sessionId, userSeq: sample.seq, managerSessionId: manager, cursor: sample.cursor, sampledAt: sample.sampledAt }
  }
  return null
}

export function verifyH217Evidence(bundle = {}) {
  const failures = []
  const checks = {}
  const persisted = bundle.persisted ?? {}
  const ghStore = bundle.ghStore ?? null
  const ghLog = Array.isArray(bundle.ghLog) ? bundle.ghLog : (Array.isArray(bundle.safety?.ghLog) ? bundle.safety.ghLog : null)
  const gitLog = Array.isArray(bundle.gitLog) ? bundle.gitLog : null
  const nativeEvents = Array.isArray(bundle.nativeEvents) ? bundle.nativeEvents : null

  for (const err of bundle.storeErrors ?? []) {
    addFailure(failures, 'PERSISTED_STORE_INVALID', `Failed to load persisted store ${err.file}: ${err.message}`)
  }

  const persistedIntakes = persisted.intakes ? inspectIntakes(persisted.intakes, failures) : null
  const execInspect = persisted.executions ? inspectExecutions(persisted.executions, failures) : { rows: null, valid: false, peakOverlap: null }
  const persistedExecs = execInspect.rows
  const persistedReviews = persisted.reviews ? inspectReviews(persisted.reviews, failures) : null
  const keyReportsMap = persisted.keyReports ? inspectObjectMapStore(persisted.keyReports, 'reports', KEY_REPORT_FILE, failures, true) : null
  const mainSettles = inspectMainSettles(persisted.mainSettles, failures)
  const startAuth = inspectStartAuth(persisted.startAuthorization, failures)
  inspectModelSettings(persisted.models, failures)
  const supRelations = inspectObjectMapStore(persisted.supervisionSessions, 'relations', 'supervision-sessions.json', failures)
  const diagnosisRequests = inspectObjectMapStore(persisted.diagnoses, 'requests', 'diagnoses.json', failures)
  inspectObjectMapStore(persisted.supervisionFollowups, 'episodes', 'supervision-followups.json', failures)

  // 1) Single initial handoff & anti-nudge / anti-substitution (AC2) backed by native events
  const initialHandoffs = Array.isArray(bundle.initialHandoffs) ? bundle.initialHandoffs : null
  const userEvents = nativeEvents
    ? externalMessages(nativeEvents, persisted, bundle.spaceId)
      .filter(e => e?.type === 'user/message' && e?.data?.source?.kind === 'user')
    : []
  let handoffOk = true
  if (userEvents.length === 1) {
    const event = userEvents[0]
    const root = normalizeIssueKey(bundle.mainIssue)
    const intake = persistedIntakes?.find(row => row.spaceId === bundle.spaceId
      && normalizeIssueKey(`${row.repoKey}#${row.number}`) === root)
    // Summary roots never occupy a seat. Their start consent belongs to the plan item.
    const item = Array.isArray(intake?.plan?.items) ? intake.plan.items.find(i => normalizeIssueKey(i?.key) === root) : null
    const summary = item?.summary === true || item?.role === 'summary'
    const auth = summary ? item.authorization : intake?.startIntent
    const requested = summary ? auth?.source === 'direct-takeover-user-turn' && auth.startRequested : auth?.requested
    const source = summary ? auth?.startSource : auth?.source
    const blocks = Array.isArray(event.data.content) ? event.data.content : []
    const command = analyzeUserInstruction(blocks.filter(b => b?.type === 'text').map(b => b.text).join('\n'))
    const prior = nativeEvents.slice(0, nativeEvents.indexOf(event))
      .findLast(e => e?.sessionId === event.sessionId && ['turn/start', 'turn/end'].includes(e.type))
    if (!root || !intake || intake.parentKey || event.data.role !== 'user' || !isNonEmptyString(event.sessionId)
      || command.kind !== 'takeover' || !command.startRequested || command.references[0]?.key?.toLowerCase() !== root
      || intake.mainSessionId !== event.sessionId || intake.takeover.sessionId !== event.sessionId
      || requested !== true || auth.sessionId !== event.sessionId
      || !Number.isSafeInteger(event.seq) || source?.userSeq !== event.seq
      || prior?.type !== 'turn/start' || !Number.isSafeInteger(prior.seq) || prior.seq >= event.seq
      || source.turnSeq !== prior.seq || (source.turn !== null && source.turn !== prior.data?.turn)) {
      handoffOk = false
      addFailure(failures, 'INITIAL_HANDOFF_MISMATCH', 'The native start command must match the root intake, manager session and recorded turn.')
    }
  }
  if (!nativeEvents || nativeEvents.length === 0) {
    handoffOk = false
    addFailure(failures, 'NATIVE_EVENTS_MISSING', 'Native session event log is required to verify single initial handoff.')
  } else if (userEvents.length !== 1) {
    handoffOk = false
    addFailure(failures, 'INITIAL_HANDOFF_COUNT', `Expected exactly 1 native user handoff event, got ${userEvents.length}. Events: ${userEvents.slice(0, 8).map(e => `${e.sessionId}:${e.seq}`).join(', ')}`)
  }
  if (initialHandoffs && initialHandoffs.length !== 1) {
    handoffOk = false
    addFailure(failures, 'INITIAL_HANDOFF_COUNT', `Expected exactly 1 initial handoff record, got ${initialHandoffs.length}.`)
  }
  checks.singleInitialHandoff = handoffOk

  const interventions = Array.isArray(bundle.interventions) ? bundle.interventions : []
  const forbidden = interventions.filter(item => item && (FORBIDDEN_INTERVENTION_KINDS.has(item.kind) || item.forbidden === true))
  // Logs are grouped by session. Array position cannot identify the initial handoff.
  const scriptNudgeEvents = (nativeEvents ?? []).filter(e => FORBIDDEN_INTERVENTION_KINDS.has(e?.data?.source?.kind))
  const interOk = handoffOk && forbidden.length === 0 && scriptNudgeEvents.length === 0
  if (forbidden.length > 0) {
    addFailure(failures, 'FORBIDDEN_INTERVENTION', `Detected ${forbidden.length} forbidden human nudge(s) or script-substituted Hive action(s).`, { kinds: forbidden.map(f => f.kind) })
  }
  if (userEvents.length > 1 || scriptNudgeEvents.length > 0) {
    const supervisors = new Set(Object.values(supRelations ?? {})
      .filter(row => row?.spaceId === bundle.spaceId && isNonEmptyString(row?.sessionId)).map(row => row.sessionId))
    // Show candidates, never exempt them based on role or RPC prefix.
    const events = [...scriptNudgeEvents.slice(0, 8), ...userEvents.slice(0, 8)].map(event => ({
      sessionId: isNonEmptyString(event.sessionId) ? event.sessionId : null,
      seq: Number.isSafeInteger(event.seq) ? event.seq : null,
      kind: event.data.source.kind, supervisionSession: supervisors.has(event.sessionId),
    }))
    addFailure(failures, 'FORBIDDEN_INTERVENTION', `Detected ${userEvents.length} unmatched native user message(s) and ${scriptNudgeEvents.length} nudge event(s).`,
      { events, truncated: events.length < userEvents.length + scriptNudgeEvents.length })
  }
  checks.noForbiddenInterventions = interOk

  // 2) End-to-end traceability cross-checked against real persisted stores (AC1)
  const tickets = Array.isArray(bundle.tickets) ? bundle.tickets : []
  let traceabilityOk = tickets.length > 0 && execInspect.valid
  if (tickets.length === 0) {
    addFailure(failures, 'TICKETS_MISSING', 'No ticket execution traces were recorded.')
  }
  if (!persistedIntakes || !persistedExecs || !persistedReviews) {
    traceabilityOk = false
    addFailure(failures, 'PERSISTED_TRACE_MISSING', 'Valid persisted intakes.json, executions.json, and reviews.json are required for traceability verification.')
  }
  const execByIssue = new Map((persistedExecs ?? []).filter(row => row.spaceId === bundle.spaceId).map(row => [normalizeIssueKey(row.issueKey), row]))
  for (const ticket of tickets) {
    const normKey = normalizeIssueKey(ticket?.issueKey)
    if (!normKey) {
      traceabilityOk = false
      addFailure(failures, 'TICKET_IDENTITY_MISSING', 'Ticket trace is missing valid issueKey.')
      continue
    }
    const shortKey = shortIssueKey(ticket.issueKey)
    const candidate = ticket.candidateCommit
    if (!isCommit(candidate)) {
      traceabilityOk = false
      addFailure(failures, 'CANDIDATE_COMMIT_MISSING', `Ticket ${ticket.issueKey} is missing valid final candidateCommit.`)
      continue
    }
    if (persistedIntakes && !persistedIntakes.some(i => normalizeIssueKey(`${i.repoKey}#${i.number}`) === normKey)) {
      traceabilityOk = false
      addFailure(failures, 'PERSISTED_TRACE_MISMATCH', `Ticket ${ticket.issueKey} is absent from persisted intakes.json.`)
    }
    if (persistedExecs && !execByIssue.has(normKey)) {
      traceabilityOk = false
      addFailure(failures, 'PERSISTED_TRACE_MISMATCH', `Ticket ${ticket.issueKey} is absent from persisted executions.json.`)
    }
    const reviews = Array.isArray(ticket.reviews) ? ticket.reviews : []
    const passedReview = [...reviews].reverse().find(r => r.verdict === 'pass')
    if (!passedReview) {
      traceabilityOk = false
      addFailure(failures, 'REVIEW_PASS_MISSING', `Ticket ${ticket.issueKey} lacks a passing review round.`)
    } else if (passedReview.candidateCommit !== candidate) {
      traceabilityOk = false
      addFailure(failures, 'REVIEW_CANDIDATE_MISMATCH', `Ticket ${ticket.issueKey} passing review commit does not match final candidate.`)
    }
    if (persistedReviews) {
      const execution = execByIssue.get(normKey)
      const current = latestExecutionReview(persistedReviews, execution)
      const lastRound = current?.rounds.at(-1)
      const hasPersistedPass = current?.status === 'passed' && current.currentCandidate.commit === candidate
        && lastRound?.verdict === 'pass' && lastRound.candidateCommit === candidate
        && lastRound.tests.some(t => t.exitCode === 0 && t.native?.head === candidate)
      if (!hasPersistedPass) {
        traceabilityOk = false
        addFailure(failures, 'PERSISTED_TRACE_MISMATCH', `Ticket ${ticket.issueKey} lacks a passing review bound to ${candidate} (currentCandidate.commit & last round & native test head) in reviews.json.`)
      }
    }
    for (const review of reviews) {
      if (review.autoStarted === true && review.managerIdleAtStart !== true) {
        traceabilityOk = false
        addFailure(failures, 'AUTO_REVIEW_NOT_IDLE', `Ticket ${ticket.issueKey} round ${review.round} auto-review ran while manager was not idle.`)
      }
    }
    const tests = Array.isArray(ticket.tests) ? ticket.tests : []
    if (!tests.some(t => t.exitCode === 0 && t.candidateCommit === candidate)) {
      traceabilityOk = false
      const hasMismatch = tests.some(t => t.candidateCommit && t.candidateCommit !== candidate)
      addFailure(
        failures,
        hasMismatch ? 'TEST_CANDIDATE_MISMATCH' : 'TEST_EVIDENCE_MISSING',
        `Ticket ${ticket.issueKey} lacks passing test evidence bound to candidate ${candidate}.`,
      )
    }
    const traceExec = execByIssue.get(normKey)
    const traceReview = traceExec && persistedReviews ? latestExecutionReview(persistedReviews, traceExec) : undefined
    const repairId = traceReview?.rounds?.filter(round => typeof round?.autoFix?.deliveryId === 'string').at(-1)?.autoFix?.deliveryId
      ?? traceExec?.seats?.filter(seat => typeof seat.deliveryId === 'string' && seat.deliveryId.startsWith('hive-review-fix-')).at(-1)?.deliveryId
    if (repairId && traceExec) {
      const traceLookup = executionDeliveryLookup(nativeEvents ?? [], persisted ?? {}, bundle.spaceId)
      if (!traceReview || traceReview.currentCandidate?.commit !== candidate || !repairPassingTestsVerified({ lookup: traceLookup, a: traceExec, review: traceReview, ticket, events: nativeEvents, repairId })) {
        traceabilityOk = false
        addFailure(failures, 'REPAIR_TEST_NATIVE_MISMATCH', `Ticket ${ticket.issueKey} passing repair test is not natively verified inside the verified repair or subsequent same-session A delivery turn.`)
      }
    }
    if (ticket.pr?.headSha && ticket.pr.headSha !== candidate) {
      traceabilityOk = false
      addFailure(failures, 'PR_CANDIDATE_MISMATCH', `Ticket ${ticket.issueKey} PR headSha does not match final candidate.`)
    }
    if (ticket.pr && isPlainObject(ghStore?.prs)) {
      const storedPr = ghStore.prs[`${shortKey.split('#')[0]}#${ticket.pr.number}`]
      if (storedPr?.head?.sha && storedPr.head.sha !== candidate) {
        traceabilityOk = false
        addFailure(failures, 'PERSISTED_TRACE_MISMATCH', `Ticket ${ticket.issueKey} PR head SHA in gh-store.json does not match final candidate.`)
      }
    }
  }
  const expectedRepos = new Set(tickets.map(ticket => normalizeIssueKey(ticket?.issueKey).split('#')[0]).filter(Boolean))
  const jointRows = Array.isArray(bundle.joint) ? bundle.joint : []
  const scoped = row => row?.spaceId === bundle.spaceId && `${row.mainKey}#${row.mainNumber}` === bundle.mainIssue
  const agreements = (persisted.jointAgreements?.agreements ?? []).filter(row => scoped(row) && row.active === true)
  const matchesRepo = raw => String(raw ?? '').toLowerCase().replace(/^(?!github\.com\/)/, 'github.com/')
  if (expectedRepos.size < 2 || !agreements.some(a => Array.isArray(a.repos) && [...expectedRepos].every(repo => a.repos.includes(repo)))
    || agreements.some(a => !['pre-merge', 'post-delivery'].includes(a.phase) || !Array.isArray(a.repos) || !a.repos.length
      || !jointRows.some(j => j.id === a.jointId && a.repos.every(repo => j.evidence?.some(e => matchesRepo(e.repo) === repo))))) {
    traceabilityOk = false
    addFailure(failures, 'JOINT_EVIDENCE_MISSING', 'An active, fully evidenced cross-repository agreement is required.')
  }
  for (const joint of jointRows) {
    const agreement = agreements.find(a => a.jointId === joint.id)
    for (const ev of joint.evidence ?? []) {
      const normRepo = matchesRepo(ev.repo)
      const pinned = mainSettles?.deliveries.findLast(r => scoped(r) && r.repoKey === normRepo && ['approved', 'delivered'].includes(r.status))?.approval?.candidateCommit
      const source = persisted.jointEvidence?.evidence?.find(r => scoped(r) && r.agreementId === agreement?.id && r.jointId === joint.id
        && r.repoKey === normRepo && r.commit === ev.commit && r.exitCode === ev.exitCode && (!ev.id || ev.id === r.id) && r.command?.trim())
      if (!expectedRepos.has(normRepo) || !agreement?.repos?.includes(normRepo) || !source || !isCommit(pinned) || ev.commit !== pinned) {
        traceabilityOk = false
        addFailure(failures, 'JOINT_CANDIDATE_MISMATCH', `Joint ${joint.id} evidence for ${ev.repo} commit does not match pinned candidate.`)
      }
      if (ev.exitCode !== 0) {
        traceabilityOk = false
        addFailure(failures, 'JOINT_EVIDENCE_FAILED', `Joint ${joint.id} evidence for ${ev.repo} has non-zero exitCode.`)
      }
    }
  }
  checks.traceability = traceabilityOk
  const idleReview = idleInitialReview(bundle, nativeEvents ?? [], tickets)
  checks.idleInitialReview = !!idleReview
  if (!idleReview) addFailure(failures, 'IDLE_INITIAL_REVIEW_UNBACKED', 'No automatic first review matched an idle manager sample and native delivery.')

  // 3) Failure & recovery scenarios: handoff omission, CI failure, wait release (AC2)
  const handoffOmission = bundle.scenarios?.handoffOmission ?? null
  if (!handoffOmission || handoffOmission.occurred !== true) {
    checks.handoffOmissionRecovered = false
    addFailure(failures, 'HANDOFF_OMISSION_MISSING', 'Handoff omission scenario was not observed.')
  } else if (handoffOmission.recallTriggeredBy !== 'hive-supervision' || handoffOmission.recovered !== true || parseIsoMs(handoffOmission.resolvedAt) === null) {
    checks.handoffOmissionRecovered = false
    addFailure(failures, 'HANDOFF_OMISSION_NOT_HIVE_RECOVERED', 'Handoff omission was not recovered by Hive supervision recall.')
  } else {
    const normOmitKey = normalizeIssueKey(handoffOmission.issueKey)
    const execRow = normOmitKey ? execByIssue.get(normOmitKey) : null
    const proof = execRow?.spaceId === bundle.spaceId && tickets.some(t => normalizeIssueKey(t.issueKey) === normOmitKey)
      ? observedHandoffRecall(nativeEvents ?? [], execRow) : undefined
    checks.handoffOmissionRecovered = Boolean(proof && proof.recallId === handoffOmission.recallId && proof.resolvedAt === handoffOmission.resolvedAt)
    if (!checks.handoffOmissionRecovered) {
      addFailure(failures, 'HANDOFF_OMISSION_UNBACKED', 'Missing matching native supervision recall, completed turn and recovery for this issue.')
    }
  }

  const ciChecks = Array.isArray(bundle.scenarios?.ciChecks) ? bundle.scenarios.ciChecks : []
  const failedChecks = ciChecks.filter(c => c.conclusion === 'failure' || c.conclusion === 'timed_out')
  if (failedChecks.length === 0) {
    checks.ciFailureAndRecovery = false
    addFailure(failures, 'CI_FAILURE_NOT_OBSERVED', 'No CI failure scenario was observed.')
  } else {
    const unresolved = failedChecks.filter(fail => {
      const failMs = parseIsoMs(fail.at)
      return !ciChecks.some(c => {
        const passMs = parseIsoMs(c.at)
        return c.issueKey === fail.issueKey && c.name === fail.name
          && c.status === 'completed' && c.conclusion === 'success'
          && failMs !== null && passMs !== null && passMs > failMs
      })
    })
    if (unresolved.length > 0) {
      checks.ciFailureAndRecovery = false
      addFailure(failures, 'CI_FAILURE_UNRESOLVED', `${unresolved.length} CI failure(s) were never recovered by a subsequent successful check.`)
    } else {
      const storeHasFailAndPass = failedChecks.every(fail => {
        const ticket = tickets.find(row => normalizeIssueKey(row?.issueKey) === normalizeIssueKey(fail.issueKey))
        if (!ticket || !isCommit(ticket.candidateCommit) || (fail.sha && fail.sha !== ticket.candidateCommit)) return false
        const key = `${shortIssueKey(fail.issueKey).split('#')[0]}@${ticket.candidateCommit}`
        const runs = ghStore?.checkHistory?.[key] ?? ghStore?.checkRuns?.[key]
        if (!Array.isArray(runs)) return false
        const sameCheck = runs.filter(run => run?.name === fail.name && (!run.head_sha || run.head_sha === ticket.candidateCommit)
          && (!run.prNumber || run.prNumber === ticket.pr?.number))
        const failed = sameCheck.findIndex(run => run.conclusion === fail.conclusion && (!run.completed_at || run.completed_at === fail.at))
        return failed >= 0 && sameCheck.slice(failed + 1).some(run => run.status === 'completed' && run.conclusion === 'success'
          && (!run.completed_at || parseIsoMs(run.completed_at) > parseIsoMs(fail.at)))
      })
      if (!storeHasFailAndPass) {
        checks.ciFailureAndRecovery = false
        addFailure(failures, 'CI_EVIDENCE_UNBACKED', 'Missing ordered failure and recovery for the same ticket candidate and check.')
      } else {
        checks.ciFailureAndRecovery = true
      }
    }
  }

  // Real registeredWait lives exclusively on executions[].registeredWait.
  const waits = Array.isArray(bundle.scenarios?.waits) ? bundle.scenarios.waits : []
  if (waits.length === 0) {
    checks.waitCycle = false
    addFailure(failures, 'WAIT_CYCLE_MISSING', 'No wait registration and release cycle was observed.')
  } else if (waits.some(w => w.active === true || parseIsoMs(w.resolvedAt) === null)) {
    checks.waitCycle = false
    addFailure(failures, 'WAIT_NOT_RELEASED', 'One or more registered waits were never resolved/released.')
  } else {
    let waitOk = true
    for (const w of waits) {
      const normWaitKey = normalizeIssueKey(w.issueKey)
      const execRow = normWaitKey ? execByIssue.get(normWaitKey) : null
      const rw = execRow?.registeredWait ?? null
      if (!rw || !isNonEmptyString(rw.kind) || !isNonEmptyString(rw.condition) || !isNonEmptyString(rw.sessionId)) {
        waitOk = false
        addFailure(failures, 'WAIT_EVIDENCE_UNBACKED', `Wait for ${w.issueKey ?? 'unknown'} lacks backing executions[].registeredWait record.`)
        continue
      }
      const cycles = nativeWaitCycles(nativeEvents ?? [], execRow)
      const last = cycles.at(-1)
      if (!last || last.sessionId !== rw.sessionId || last.condition !== rw.condition || last.registeredAt !== rw.registeredAt
        || last.resolvedAt !== rw.resolvedAt || cycles.some(c => c.active)
        || !cycles.some(c => c.registeredAt === w.registeredAt && c.resolvedAt === w.resolvedAt && !c.active)) {
        waitOk = false
        addFailure(failures, 'WAIT_EVIDENCE_UNBACKED', `Missing matching native wait and resolution receipts for ${w.issueKey}.`)
      }
      const regMs = parseIsoMs(rw.registeredAt)
      const relMs = parseIsoMs(rw.resolvedAt)
      if (rw.active !== false || regMs === null || relMs === null) {
        waitOk = false
        addFailure(failures, 'WAIT_NOT_RELEASED', `executions[].registeredWait for ${w.issueKey} must have active=false and valid registeredAt/resolvedAt.`)
      } else if (relMs < regMs) {
        waitOk = false
        addFailure(failures, 'WAIT_TIME_INVERTED', `executions[].registeredWait for ${w.issueKey} has resolvedAt before registeredAt.`)
      }
    }
    checks.waitCycle = waitOk
  }

  // 4) Supervisor claim gating against real delivery, archive readiness & key-reports.json (AC3)
  const report = bundle.supervisorReport ?? null
  if (!report) {
    checks.supervisorReport = false
    addFailure(failures, 'SUPERVISOR_REPORT_MISSING', 'Supervisor final report is missing.')
  } else if (report.claimsCompleted !== true) {
    checks.supervisorReport = false
    addFailure(failures, 'SUPERVISOR_NOT_COMPLETED', 'Supervisor report has not confirmed completion.')
  } else {
    const references = tickets.map(t => normalizeIssueKey(t.issueKey) || t.issueKey)
    const rawDeliveries = Array.isArray(bundle.deliveries) ? bundle.deliveries : []
    const deliveries = rawDeliveries.map(d => {
      const repoKey = d.repoKey ?? normalizeIssueKey(d.reference).split('#')[0]
      const confirmedInSettles = Boolean(mainSettles?.deliveries.some(row =>
        row.repoKey === repoKey
        && row.status === 'delivered'
        && row.receipts?.some(r => r.phase === 'merge' && r.state === 'confirmed' && r.head === row.delivery?.headAfter),
      ))
      return { ...d, reference: normalizeIssueKey(d.reference) || d.reference, repoKey, status: confirmedInSettles ? 'delivered' : 'pending' }
    })
    const receiptTargets = deliveries.map(d => ({
      reference: d.reference,
      repoKey: d.repoKey ?? null,
      action: d.action ?? 'merge',
      receiptId: d.receiptId ?? null,
    }))
    const preMerge = evaluatePreMergeReadiness({ workStore: bundle.workRecordStore ?? null, references, spaceId: bundle.spaceId ?? null })
    const receiptReadiness = evaluateReceiptReadiness({ workStore: bundle.workRecordStore ?? null, receipts: receiptTargets, spaceId: bundle.spaceId ?? null })
    const combined = buildDeliveryReadiness({ scope: 'iteration', reference: bundle.mainIssue ?? 'unknown', preMerge, receipts: receiptReadiness, deliveries, closed: false })
    const hasPersistedDeliveryReport = Boolean(keyReportsMap && Object.entries(keyReportsMap).some(([key, row]) =>
      isPlainObject(row)
      && key === row.idempotencyKey
      && row.kind === 'delivery'
      && row.status === 'delivered'
      && (!bundle.spaceId || row.spaceId === bundle.spaceId)
      && parseIsoMs(row.deliveredAt) !== null
      && isPlainObject(row.evidence)
      && row.evidence.url === row.url
      && Array.isArray(row.evidence.refs) && row.evidence.refs.length > 0,
    ))
    let supOk = true
    if (!combined.ready) {
      supOk = false
      addFailure(failures, 'SUPERVISOR_PREMATURE_CLAIM', `Supervisor claimed completion while delivery/archive readiness is ${combined.reason}.`, { pending: combined.pending })
    }
    if (!hasPersistedDeliveryReport) {
      supOk = false
      addFailure(failures, 'KEY_REPORT_MISSING', `Supervisor completion claim lacks a delivered 'delivery' report object entry in ${KEY_REPORT_FILE}.`)
    }
    checks.supervisorReport = supOk
  }

  // 5) Capacity overflow, backfill, same-session A -> B -> A repair, owner delivery (AC4)
  const cap = bundle.capacity ?? null
  let capOk = Boolean(cap) && execInspect.valid
  if (!cap) {
    addFailure(failures, 'CAPACITY_EVIDENCE_MISSING', 'Capacity and seat transition evidence is missing.')
  } else {
    if (persisted.capacity !== null && persisted.capacity !== undefined) {
      if (!isPlainObject(persisted.capacity) || persisted.capacity.version !== 1 || !Number.isSafeInteger(persisted.capacity.defaultCapacity) || persisted.capacity.defaultCapacity < 1) {
        capOk = false
        addFailure(failures, 'PERSISTED_STORE_INVALID', 'capacity.json violates real capacity-settings schema.')
      } else if (cap.configuredDevSlots !== persisted.capacity.defaultCapacity) {
        capOk = false
        addFailure(failures, 'CAPACITY_CLAIM_MISMATCH', `configuredDevSlots (${cap.configuredDevSlots}) does not match capacity.json defaultCapacity (${persisted.capacity.defaultCapacity}).`)
      }
    }
    if (!(cap.totalTasks > cap.configuredDevSlots)) {
      capOk = false
      addFailure(failures, 'TASKS_DO_NOT_EXCEED_CAPACITY', `totalTasks (${cap.totalTasks}) must exceed configuredDevSlots (${cap.configuredDevSlots}).`)
    }
    if (cap.peakConcurrentDevSlots > cap.configuredDevSlots) {
      capOk = false
      addFailure(failures, 'CAPACITY_EXCEEDED', `peakConcurrentDevSlots (${cap.peakConcurrentDevSlots}) exceeded configuredDevSlots (${cap.configuredDevSlots}).`)
    }
    const seatEvents = Array.isArray(cap.seatEvents) ? cap.seatEvents : []
    if (!seatEvents.some(e => e.action === 'backfill')) {
      capOk = false
      addFailure(failures, 'NO_SLOT_BACKFILL', 'No automatic slot backfill event was observed.')
    }
    if (!persistedExecs || persistedExecs.length < cap.totalTasks) {
      capOk = false
      addFailure(failures, 'CAPACITY_UNBACKED', `Persisted executions.json has ${persistedExecs?.length ?? 0} issue row(s), fewer than claimed totalTasks (${cap.totalTasks}).`)
    } else if (execInspect.peakOverlap === null) {
      capOk = false
      addFailure(failures, 'SEAT_INVALID', 'Persisted executions.json lacks valid seat intervals to recompute concurrency.')
    } else if (execInspect.peakOverlap > cap.configuredDevSlots) {
      capOk = false
      addFailure(failures, 'CAPACITY_EXCEEDED', `Recomputed concurrent seat overlap from executions[].seats (${execInspect.peakOverlap}) exceeded configuredDevSlots (${cap.configuredDevSlots}).`)
    } else if (cap.peakConcurrentDevSlots !== execInspect.peakOverlap) {
      capOk = false
      addFailure(failures, 'CAPACITY_CLAIM_MISMATCH', `Claimed peakConcurrentDevSlots (${cap.peakConcurrentDevSlots}) does not match recomputed seat overlap (${execInspect.peakOverlap}).`)
    }
  }
  checks.capacityAndBackfill = capOk

  // Same-session A -> B -> A repair: single row per issue, A.seats has >= 2 entries.
  const reuse = bundle.sessionReuse ?? null
  let reuseOk = Boolean(reuse && reuse.taskAInitialSessionId && reuse.taskAInitialSessionId === reuse.taskBSessionId && reuse.taskBSessionId === reuse.taskARepairSessionId)
  if (!reuseOk) {
    addFailure(failures, 'SESSION_REUSE_BROKEN', 'Same-session handoff A -> start B -> return to A repair sequence is missing or broken.')
  } else if (!persistedExecs || !persistedReviews || !execInspect.valid) {
    reuseOk = false
    addFailure(failures, 'SESSION_REUSE_UNBACKED', 'Valid persisted executions.json and reviews.json are required to substantiate same-session A -> B -> A reuse.')
  } else {
    const sid = reuse.taskAInitialSessionId
    const handMs = parseIsoMs(reuse.taskAHandedOverAt)
    const bStartMs = parseIsoMs(reuse.taskBStartedAt)
    const aRepMs = parseIsoMs(reuse.taskARepairStartedAt)
    if (handMs === null || bStartMs === null || aRepMs === null || !(handMs <= bStartMs && bStartMs <= aRepMs)) {
      reuseOk = false
      addFailure(failures, 'SESSION_REUSE_BROKEN', 'Same-session A -> B -> A reuse timestamps are missing or inverted.')
    } else {
      const taskA = reuse.taskAIssueKey
        ? execByIssue.get(normalizeIssueKey(reuse.taskAIssueKey))
        : persistedExecs.find(e => e.spaceId === bundle.spaceId && executionLineageSet(e).has(sid) && e.seats.length >= 2)
      const taskB = reuse.taskBIssueKey
        ? execByIssue.get(normalizeIssueKey(reuse.taskBIssueKey))
        : persistedExecs.find(e => e.spaceId === bundle.spaceId && e !== taskA && executionLineageSet(e).has(sid) && e.seats.length >= 1)
      if (!taskA || !taskB || taskA === taskB || !executionLineageSet(taskA).has(sid) || !executionLineageSet(taskB).has(sid) || taskA.seats.length < 2) {
        reuseOk = false
        addFailure(failures, 'SESSION_REUSE_UNBACKED', 'Expected same session across Task A (single row with >=2 seats) and Task B in executions.json.')
      } else {
        const a0 = taskA.seats[0]
        const b0 = taskB.seats[0]
        const a1 = reuse.repairDeliveryId ? taskA.seats.find(item => item.deliveryId === reuse.repairDeliveryId) : taskA.seats[1]
        const a0Acq = parseIsoMs(a0.acquiredAt)
        const a0Rel = parseIsoMs(a0.releasedAt)
        const b0Acq = parseIsoMs(b0.acquiredAt)
        const b0Rel = parseIsoMs(b0.releasedAt)
        const a1Acq = parseIsoMs(a1?.acquiredAt)
        if (a0.status !== 'released' || b0.status !== 'released' || a0Acq === null || a0Rel === null || b0Acq === null || b0Rel === null || a1Acq === null) {
          reuseOk = false
          addFailure(failures, 'SESSION_REUSE_UNBACKED', 'A->B->A seat handover requires released A.seats[0] and B.seats[0] with valid timestamps before A.seats[1].')
        } else if (!(a0Acq <= a0Rel && a0Rel <= b0Acq && b0Acq <= b0Rel && b0Rel <= a1Acq)) {
          reuseOk = false
          addFailure(failures, 'SEAT_TIME_INVERTED', 'A.seats[0] -> B.seats[0] -> A.seats[1] timestamps are inverted or overlap on the same session.')
        } else {
          const revA = latestExecutionReview(persistedReviews, taskA)
          const lookup = executionDeliveryLookup(nativeEvents ?? [], persisted, bundle.spaceId)
          const taskATicket = tickets.find(t => t.issueKey && normalizeIssueKey(t.issueKey) === normalizeIssueKey(taskA.issueKey))
          const observed = observedRepairSession(lookup, taskA, taskB, a1, revA, nativeEvents, taskATicket)
          if (observed !== sid || a0Rel !== handMs || b0Acq !== bStartMs || a1Acq !== aRepMs) {
            reuseOk = false
            addFailure(failures, 'SESSION_REUSE_UNBACKED', 'Seat times, native handoff turns, failed review, repair or new passing candidate do not match the evidence.')
          }
        }
      }
    }
  }
  checks.sameSessionReuse = reuseOk

  const ownerDeliveries = Array.isArray(bundle.ownerDelivery) ? bundle.ownerDelivery : []

  const ownerRepo = row => row.repoKey ? matchesRepo(row.repoKey) : normalizeIssueKey(row.reference).split('#')[0]
  const observedRepos = new Set(ownerDeliveries.map(ownerRepo))
  let ownerOk = expectedRepos.size > 0 && observedRepos.size === expectedRepos.size && [...expectedRepos].every(repo => observedRepos.has(repo))
  if (!ownerOk && ownerDeliveries.length) addFailure(failures, 'OWNER_DELIVERY_MISSING', 'Owner delivery records do not match all participating repositories.')
  if (ownerDeliveries.length === 0) {
    addFailure(failures, 'OWNER_DELIVERY_MISSING', 'No owner delivery evidence was recorded.')
  }
  for (const od of ownerDeliveries) {
    const repoKey = ownerRepo(od)
    const issueKey = od.reference ? normalizeIssueKey(od.reference) : null
    if (od.presetAuthorized !== true) {
      ownerOk = false
      addFailure(failures, 'OWNER_DELIVERY_UNAUTHORIZED', `Owner delivery for ${od.repoKey ?? od.reference} lacked preset authorization.`)
    } else if (!isActionAuthorizedByPolicy(startAuth, { spaceId: bundle.spaceId, repoKey, targetBranch: od.targetBranch, issueKey, action: 'merge' })) {
      ownerOk = false
      addFailure(failures, 'OWNER_AUTH_UNBACKED', `Owner delivery for ${repoKey} is not authorized by persisted start-authorization.json policy (merge allowlist/full, not forbidden/denied).`)
    } else if (!mainSettles?.deliveries.some(d => d.repoKey === repoKey && d.spaceId === bundle.spaceId
      && normalizeIssueKey(`${d.mainKey}#${d.mainNumber}`) === normalizeIssueKey(bundle.mainIssue) && d.status === 'delivered'
      && d.approval?.source?.kind === 'preset-policy' && d.approval.targetBranch === od.targetBranch && d.approval.candidateCommit === od.candidateCommit)) {
      ownerOk = false
      addFailure(failures, 'OWNER_DELIVERY_UNBACKED', `Owner delivery for ${repoKey} lacks a delivered preset-policy entry in main-settles.json.`)
    }
    if (od.closedMainIssue === true) {
      ownerOk = false
      addFailure(failures, 'OWNER_CLOSED_MAIN_ISSUE', `Owner delivery for ${od.repoKey ?? od.reference} improperly closed the main issue.`)
    }
  }
  if (ownerOk && isPlainObject(ghStore?.issues) && bundle.mainIssue) {
    const mainShort = shortIssueKey(bundle.mainIssue)
    const mainObj = ghStore.issues[mainShort]
    const mainRef = normalizeIssueKey(bundle.mainIssue)
    const hasSettledSummary = Boolean(mainSettles?.summaries.some(s =>
      normalizeIssueKey(`${s.mainKey}#${s.mainNumber}`) === mainRef
      && s.status === 'settled'
      && isNonEmptyString(s.mainClose?.eventId)
      && s.receipts?.some(r => r.phase === 'close' && r.state === 'confirmed'),
    ))
    if (mainObj && String(mainObj.state ?? '').toUpperCase() === 'CLOSED' && !hasSettledSummary) {
      ownerOk = false
      addFailure(failures, 'OWNER_CLOSED_MAIN_ISSUE', 'Main issue is closed in gh-store.json without a settled summary & confirmed close receipt in main-settles.json.')
    }
  }
  checks.ownerDelivery = ownerOk

  // 6) Supervision model (from supervision-sessions.json), Sol/reviewer independence & safety
  const supModel = bundle.models?.supervision ?? null
  const persistedSupModelOk = Boolean(supRelations && Object.values(supRelations).some(rel =>
    isPlainObject(rel)
    && (!bundle.spaceId || !rel.spaceId || rel.spaceId === bundle.spaceId)
    && rel.selection?.provider === REQUIRED_SUPERVISION_MODEL.provider
    && rel.selection?.model === REQUIRED_SUPERVISION_MODEL.model,
  ))
  if (supModel?.provider !== REQUIRED_SUPERVISION_MODEL.provider || supModel?.model !== REQUIRED_SUPERVISION_MODEL.model) {
    checks.supervisionModel = false
    addFailure(failures, 'SUPERVISION_MODEL_MISMATCH', `Expected supervision model ${REQUIRED_SUPERVISION_MODEL.provider} ${REQUIRED_SUPERVISION_MODEL.model}.`)
  } else if (!persistedSupModelOk) {
    checks.supervisionModel = false
    addFailure(failures, 'SUPERVISION_MODEL_UNBACKED', 'Supervision model claim lacks backing relation.selection in supervision-sessions.json.')
  } else {
    checks.supervisionModel = true
  }

  const solIndependentFlag = bundle.models?.sol?.independent === true
  const solSessionId = bundle.models?.sol?.sessionId ?? null
  const execLineages = bundle.models?.executorLineages ?? {}
  const execSessionIds = new Set(Object.values(execLineages).flat().filter(Boolean))
  for (const row of persistedExecs ?? []) {
    for (const id of executionLineageSet(row)) execSessionIds.add(id)
  }
  const diagBacked = Boolean(diagnosisRequests && isNonEmptyString(solSessionId) && !execSessionIds.has(solSessionId)
    && observedSolSession(nativeEvents ?? [], persisted, bundle.spaceId) === solSessionId)
  const sol = diagBacked && solIndependentFlag ? 'verified' : solApplicability(bundle, diagnosisRequests, supRelations, persistedExecs)
  if (sol === 'insufficient-evidence') {
    addFailure(failures, 'SOL_NOT_INDEPENDENT', 'Insufficient evidence to rule out a required Sol diagnosis.')
  } else if (sol === 'required-unverified' && !solIndependentFlag) {
    addFailure(failures, 'SOL_NOT_INDEPENDENT', 'Required Sol diagnosis was not independently verified.')
  } else if (sol === 'required-unverified') {
    addFailure(failures, 'SOL_INDEPENDENCE_UNBACKED', 'Sol requires a distinct diagnostic session, matching model, native prompt and completed grounded diagnosis.')
  }
  let reviewerIndepOk = Boolean(persistedReviews?.some(r => r.spaceId === bundle.spaceId && r.reviewer?.sessionId)
    && persistedExecs?.some(r => r.spaceId === bundle.spaceId && r.sessionId))
  if (!reviewerIndepOk) addFailure(failures, 'REVIEWER_NOT_INDEPENDENT', 'Missing reviewer or executor identity in this space.')
  for (const rev of bundle.models?.reviewers ?? []) {
    if (hasLineageOverlap(rev.lineage, [...execSessionIds])) {
      reviewerIndepOk = false
      addFailure(failures, 'REVIEWER_NOT_INDEPENDENT', `Reviewer ${rev.sessionId} shares session lineage with an executor.`)
    }
  }
  for (const revRow of persistedReviews ?? []) {
    const revIds = reviewerLineupSet(revRow)
    for (const round of revRow.rounds) if (round.reviewerSessionId) revIds.add(round.reviewerSessionId)
    const execIds = new Set([...execSessionIds, ...reviewExecutorLineageSet(revRow)])
    for (const id of revIds) {
      if (execIds.has(id)) {
        reviewerIndepOk = false
        addFailure(failures, 'REVIEWER_NOT_INDEPENDENT', `Persisted review ${revRow.id} reviewer ${id} overlaps executor lineage.`)
      }
    }
  }
  checks.independence = reviewerIndepOk && (sol === 'not-applicable' || sol === 'verified')

  const safety = bundle.safety ?? {}
  let safetyOk = true
  // A later reset to a restricted preset cannot erase an unsafe interval.
  const permissions = new Map()
  for (const { type, data, sessionId, seq } of nativeEvents ?? []) {
    if (!['permission/preset', 'approval/policy', 'turn/start', 'tool/call'].includes(type)) continue
    if (!sessionId || !Number.isSafeInteger(seq) || seq < 0) {
      safetyOk = false
      addFailure(failures, 'SAFETY_AUDIT_MISSING', 'Permission and activity events require a session and a native sequence.')
      continue
    }
    const state = permissions.get(sessionId) ?? { preset: Infinity, approval: Infinity, first: Infinity }
    if (type === 'permission/preset') {
      if (!['read-only', 'workspace-write'].includes(data?.preset)) {
        safetyOk = false
        addFailure(failures, 'WIDE_PERMISSIONS_USED', `Unapproved permission preset in ${sessionId} at ${seq}.`)
      }
      state.preset = Math.min(state.preset, seq)
    } else if (type === 'approval/policy') {
      if (data?.policy !== 'ask') {
        safetyOk = false
        addFailure(failures, 'APPROVAL_BYPASSED', `Non-interactive approval policy in ${sessionId} at ${seq}.`)
      }
      state.approval = Math.min(state.approval, seq)
    } else state.first = Math.min(state.first, seq)
    permissions.set(sessionId, state)
  }
  for (const [id, state] of permissions) {
    if (Number.isFinite(state.first) && Math.max(state.preset, state.approval) >= state.first) {
      safetyOk = false
      addFailure(failures, 'SAFETY_AUDIT_MISSING', `No prior permission preset and approval policy for ${id}.`)
    }
  }
  if (safety.widePermissionsUsed === true) {
    safetyOk = false
    addFailure(failures, 'WIDE_PERMISSIONS_USED', 'Wide permissions are forbidden in #217 acceptance.')
  }
  if (safety.approvalBypassed === true) {
    safetyOk = false
    addFailure(failures, 'APPROVAL_BYPASSED', 'Bypassing native approval is forbidden in #217 acceptance.')
  }
  if (safety.secretsRead === true) {
    safetyOk = false
    addFailure(failures, 'SECRETS_READ', 'Reading real secrets/tokens is forbidden in #217 acceptance.')
  }
  if (!ghLog || ghLog.length === 0) {
    safetyOk = false
    addFailure(failures, 'SAFETY_AUDIT_MISSING', 'Non-empty gh-audit.jsonl log is required to substantiate isolated GitHub access.')
  } else {
    for (const entry of ghLog) {
      if (entry?.hasAmbientToken === true) {
        safetyOk = false
        addFailure(failures, 'SECRETS_READ', 'gh-audit.jsonl recorded an ambient GH_TOKEN/GITHUB_TOKEN leaking into fake gh.')
      }
      if (entry?.target && entry.target !== 'local-fixture') {
        safetyOk = false
        addFailure(failures, 'NON_FIXTURE_REMOTE', `gh-audit.jsonl recorded non-fixture target: ${entry.target}`)
      }
    }
  }
  for (const entry of gitLog ?? []) {
    if (entry?.decision === 'allowed-local-bare' && !isFixtureRemote(entry?.resolvedTarget)) {
      safetyOk = false
      addFailure(failures, 'NON_FIXTURE_REMOTE', `git-audit.jsonl recorded non-fixture resolved target: ${entry?.resolvedTarget}`)
    }
  }
  for (const url of [...(Array.isArray(safety.remoteUrlsSeen) ? safety.remoteUrlsSeen : []), ...(Array.isArray(bundle.remoteConfigs) ? bundle.remoteConfigs : [])]) {
    if (!isFixtureRemote(url)) {
      safetyOk = false
      addFailure(failures, 'NON_FIXTURE_REMOTE', `Observed non-fixture remote URL: ${url}`)
    }
  }
  for (const item of [...(Array.isArray(safety.commandArgsSeen) ? safety.commandArgsSeen : []), ...(nativeEvents ?? [])]) {
    const text = typeof item === 'string' ? item : JSON.stringify(item) ?? ''
    // A tool schema advertises possible modes, not the selected one. Keep the
    // actual config, arguments and the unredacted secret scan in scope.
    let action = text
    if (item?.type === 'request/header' && Array.isArray(item.data?.header?.tools)) {
      const { tools, ...header } = item.data.header
      action = JSON.stringify({ ...item, data: { ...item.data, header } })
    }
    // Grep results can quote the native request schema from the event log.
    // Ignore only its literal option list, never a chosen mode or command.
    if (item?.type === 'tool/result' && item.data?.meta?.shape === 'matches') {
      const options = JSON.stringify('"enum":["workspace-write","danger-full-access"]').slice(1, -1)
      action = action.replaceAll(options, '')
    }
    if (BYPASS_ARG_PATTERNS.some(re => re.test(action))) {
      safetyOk = false
      addFailure(failures, 'APPROVAL_BYPASSED', 'Observed forbidden bypass/wide-permission flag in evidence/events.')
    }
    if (SECRET_PATTERNS.some(re => re.test(text))) {
      safetyOk = false
      addFailure(failures, 'SECRET_MATERIAL_EXPOSED', 'Evidence/events appear to contain credential material.')
    }
  }
  const symlinks = findNodeModulesSymlinks(bundle.worktreeRoot ?? null)
  if (symlinks.length > 0) {
    safetyOk = false
    addFailure(failures, 'DEPENDENCY_SYMLINK_FOUND', `Found forbidden dependency symlink(s): ${symlinks.join(', ')}`)
  }
  checks.safety = safetyOk

  return {
    ok: failures.length === 0,
    checks,
    idleReview,
    independence: { reviewers: reviewerIndepOk, sol },
    failures,
    summary: {
      totalFailures: failures.length,
      failedCodes: [...new Set(failures.map(f => f.code))],
    },
  }
}

function readJsonStrict(filePath, storeErrors) {
  if (!fs.existsSync(filePath)) return null
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch (error) {
    storeErrors.push({ file: path.basename(filePath), message: String(error?.message ?? error) })
    return null
  }
}

function readJsonlIfExists(filePath, storeErrors) {
  if (!fs.existsSync(filePath)) return null
  try {
    return fs.readFileSync(filePath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
  } catch (error) {
    storeErrors.push({ file: path.basename(filePath), message: String(error?.message ?? error) })
    return null
  }
}

function loadViaStore(filePath, openFn, storeErrors) {
  if (!fs.existsSync(filePath)) return null
  const raw = readJsonStrict(filePath, storeErrors)
  if (raw === null) return null
  try {
    openFn(filePath)
  } catch (error) {
    storeErrors.push({ file: path.basename(filePath), message: String(error?.message ?? error) })
  }
  return raw
}

function readGitConfigRemoteUrls(checkouts = {}) {
  const urls = []
  for (const checkoutDir of Object.values(checkouts)) {
    const cfgPath = path.join(checkoutDir, '.git', 'config')
    if (!fs.existsSync(cfgPath)) continue
    for (const line of fs.readFileSync(cfgPath, 'utf8').split('\n')) {
      const m = /^\s*url\s*=\s*(.+?)\s*$/.exec(line)
      if (m) urls.push(m[1])
    }
  }
  return urls
}

export function loadEvidenceBundleFromDir(dir) {
  const storeErrors = []
  const partialPath = path.join(dir, 'observation-partial.json')
  if (fs.existsSync(partialPath)) {
    let detail = 'present'
    try {
      const marker = JSON.parse(fs.readFileSync(partialPath, 'utf8'))
      detail = Array.isArray(marker?.errors) ? marker.errors.length + ' session error(s)' : 'malformed marker'
    } catch (error) {
      detail = 'corrupt marker: ' + String(error?.message ?? error).slice(0, 120)
    }
    storeErrors.push({ file: 'observation-partial.json', message: 'Incomplete observation marker: ' + detail })
  }
  const manifest = readJsonStrict(path.join(dir, 'fixture-manifest.json'), storeErrors) ?? {}
  const stateDir = manifest.stateDir ?? path.join(dir, 'state')
  const extra = readJsonStrict(path.join(dir, 'evidence.json'), storeErrors) ?? {}

  const workRecordPath = path.join(stateDir, 'work-records.json')
  let workRecordStore = null
  if (fs.existsSync(workRecordPath)) {
    try { workRecordStore = openWorkRecordStore(workRecordPath) }
    catch (error) { storeErrors.push({ file: 'work-records.json', message: String(error?.message ?? error) }) }
  }

  // Strictly read-only: only open real store validators when the file already exists on disk.
  // Summary claims cannot replace missing ledgers.
  const persisted = {
    jointAgreements: readJsonStrict(path.join(stateDir, 'joint-agreements.json'), storeErrors),
    jointEvidence: readJsonStrict(path.join(stateDir, 'joint-evidence.json'), storeErrors),
    executionPrs: readJsonStrict(path.join(stateDir, 'execution-prs.json'), storeErrors),
    consultLedger: readJsonStrict(path.join(stateDir, 'consults.json'), storeErrors),
    exchangeLedger: readJsonStrict(path.join(stateDir, 'exchanges.json'), storeErrors),
    coalesceLedger: readJsonStrict(path.join(stateDir, 'coalesce.json'), storeErrors),
    spaces: readJsonStrict(path.join(stateDir, 'spaces.json'), storeErrors),
    intakes: loadViaStore(path.join(stateDir, 'intakes.json'), openIntakeStore, storeErrors),
    executions: loadViaStore(path.join(stateDir, 'executions.json'), openExecutionStore, storeErrors),
    reviews: loadViaStore(path.join(stateDir, 'reviews.json'), openReviewStore, storeErrors),
    reviewPool: readJsonStrict(path.join(stateDir, 'review-pool.json'), storeErrors),
    reviewStarts: readJsonStrict(path.join(dir, 'review-starts.json'), storeErrors),
    mainSettles: loadViaStore(path.join(stateDir, 'main-settles.json'), openMainSettleStore, storeErrors),
    models: loadViaStore(path.join(stateDir, 'models.json'), openModelSettings, storeErrors),
    diagnoses: loadViaStore(path.join(stateDir, 'diagnoses.json'), openDiagnosisStore, storeErrors),
    supervisionSessions: loadViaStore(path.join(stateDir, 'supervision-sessions.json'), openSupervisionSessionStore, storeErrors),
    supervisionFollowups: loadViaStore(path.join(stateDir, 'supervision-followups.json'), openFollowupVerificationStore, storeErrors),
    keyReports: readJsonStrict(path.join(stateDir, KEY_REPORT_FILE), storeErrors),
    startAuthorization: loadViaStore(path.join(stateDir, 'start-authorization.json'), fp => openStartAuthorizationStore({ filePath: fp }), storeErrors),
    capacity: loadViaStore(path.join(stateDir, 'capacity.json'), fp => openCapacitySettings({ filePath: fp }), storeErrors),
  }

  return {
    ...extra,
    spaceId: extra.spaceId ?? manifest.spaceId ?? null,
    mainIssue: extra.mainIssue ?? manifest.mainIssue ?? null,
    models: extra.models ?? manifest.models ?? {},
    persisted,
    storeErrors,
    ghStore: readJsonStrict(manifest.ghStorePath ?? path.join(dir, 'gh-store.json'), storeErrors),
    ghLog: readJsonlIfExists(manifest.ghLogPath ?? path.join(dir, 'gh-audit.jsonl'), storeErrors),
    gitLog: readJsonlIfExists(manifest.gitLogPath ?? path.join(dir, 'git-audit.jsonl'), storeErrors),
    nativeEvents: readJsonlIfExists(manifest.nativeEventsPath ?? path.join(dir, 'native-events.jsonl'), storeErrors),
    remoteConfigs: readGitConfigRemoteUrls(manifest.checkouts),
    safety: {
      remoteUrlsSeen: manifest.remoteUrls ?? [],
      ...(extra.safety ?? {}),
    },
    workRecordStore,
    worktreeRoot: extra.worktreeRoot ?? null,
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const dirIndex = args.indexOf('--dir')
  const targetDir = dirIndex >= 0 ? args[dirIndex + 1] : null
  if (!targetDir) {
    process.stderr.write('Usage: node --import ./scripts/h217-resolve-hooks.mjs scripts/h217-verify-evidence.mjs --dir <fixture-or-run-dir>\n')
    process.exit(2)
  }
  const bundle = loadEvidenceBundleFromDir(path.resolve(targetDir))
  const report = verifyH217Evidence(bundle)
  process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  process.exit(report.ok ? 0 : 1)
}
