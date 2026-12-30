import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { validateStandaloneReviewSnapshot, validateStandaloneDelivery } from './standalone/model.js'

export class ReviewStoreError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ReviewStoreError'
    this.code = code
  }
}

/** The axes an independent review must account for before it may pass. */
export const REVIEW_AXES = Object.freeze([
  'requirements',
  'scope',
  'acceptance-evidence',
  'standards',
  'duplicate-implementation',
  'regression',
])

export const FINDING_CATEGORIES = Object.freeze([
  'requirement-omission',
  'over-restriction',
  'invalid-test',
  'regression',
  'spec-deviation',
  'duplicate-implementation',
  'standards',
  'other',
])

/**
 * Q23–Q30 (#271): three consecutive formal review failures including the
 * initial review (initial review + two repair re-reviews) stop the loop and
 * trigger one independent read-only adjudication.
 */
export const MAX_REPAIR_ROUNDS = 2
export const MAX_REVIEW_ROUNDS = 1 + MAX_REPAIR_ROUNDS

const REVIEW_STATUS = new Set(['in-review', 'fix-requested', 'passed', 'adjudication-required'])
const FIX_OUTCOMES = new Set(['accepted', 'observed', 'rejected', 'unknown', 'error'])
const ACCEPTED_FIX = new Set(['accepted', 'observed'])
const AUTO_FIX_STATUS = new Set(['queued', 'sending', 'sent', 'received', 'started', 'unknown', 'rejected', 'failed', 'stopped'])
const AUTO_FIX_RECEIPTS = new Set(['accepted', 'observed', 'unknown', 'rejected'])
export const MANUAL_CHANGE_KINDS = Object.freeze(['uncommitted', 'committed', 'conflict', 'remote', 'resolved'])
export const MANUAL_CHANGE_EFFECTS = Object.freeze(['preserved-pending', 'rebound', 'round-advance', 'reverification-pending', 'paused', 'resolved'])

function invalid(reason) {
  throw new Error(`dsh-ghost-hive: invalid review store (${reason})`)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function isCommit(value) {
  return typeof value === 'string' && /^[0-9a-f]{7,64}$/i.test(value)
}

function validateAxes(axes) {
  if (!axes || typeof axes !== 'object' || Array.isArray(axes)) invalid('axes')
  for (const key of REVIEW_AXES) {
    const axis = axes[key]
    if (!axis || typeof axis !== 'object') invalid(`axis ${key}`)
    if (typeof axis.checked !== 'boolean') invalid(`axis ${key} checked`)
    if (axis.checked && !isNonEmptyString(axis.evidence)) invalid(`axis ${key} evidence`)
  }
}

function validateFindings(findings) {
  if (!Array.isArray(findings)) invalid('findings')
  const ids = new Set()
  for (const finding of findings) {
    if (!finding || !isNonEmptyString(finding.id) || ids.has(finding.id)) invalid('finding id')
    if (!FINDING_CATEGORIES.includes(finding.category)) invalid('finding category')
    if (!isNonEmptyString(finding.summary)) invalid('finding summary')
    if (!isNonEmptyString(finding.evidence)) invalid('finding evidence')
    if (finding.location !== null && typeof finding.location !== 'string') invalid('finding location')
    if (finding.newEvidence !== undefined && finding.newEvidence !== null && typeof finding.newEvidence !== 'string') invalid('finding newEvidence')
    if (finding.priorFindingId !== undefined && finding.priorFindingId !== null && typeof finding.priorFindingId !== 'string') invalid('finding priorFindingId')
    ids.add(finding.id)
  }
}

function validateTests(tests) {
  if (!Array.isArray(tests)) invalid('tests')
  for (const entry of tests) {
    if (!entry || !isNonEmptyString(entry.command)) invalid('test command')
    if (!Number.isSafeInteger(entry.exitCode) || entry.exitCode < 0 || entry.exitCode > 255) invalid('test exit code')
    if (entry.summary !== null && typeof entry.summary !== 'string') invalid('test summary')
    const native = entry.native
    if (!native || !isNonEmptyString(native.sessionId) || !Number.isSafeInteger(native.seq) || native.seq <= 0 || !isCommit(native.head) || !isNonEmptyString(native.cwd)) invalid('test native evidence')
  }
}

function validateRound(round, index, lineage) {
  const number = index + 1
  if (!round || round.round !== number) invalid('round sequence')
  if (!isCommit(round.candidateCommit)) invalid('round candidate commit')
  if (round.executorSessionId !== undefined && (!isNonEmptyString(round.executorSessionId) || !lineage.has(round.executorSessionId))) invalid('round executor session')
  if (!isNonEmptyString(round.reviewedAt)) invalid('round reviewedAt')
  if (!isNonEmptyString(round.reviewerSessionId)) invalid('round reviewer')
  if (!Array.isArray(round.changedFiles)) invalid('round changed files')
  validateAxes(round.axes)
  validateFindings(round.findings)
  validateTests(round.tests)
  if (!Array.isArray(round.skills)) invalid('round skills')
  for (const entry of round.tests) {
    if (!lineage.has(entry.native.sessionId)) invalid('test evidence outside executor lineage')
    if (round.executorSessionId !== undefined && entry.native.sessionId !== round.executorSessionId) invalid('test evidence outside round executor')
  }
  if (round.verdict !== 'pass' && round.verdict !== 'fail') invalid('round verdict')
  if (round.verdict === 'pass') {
    if (round.findings.length > 0) invalid('pass with findings')
    if (round.tests.length === 0) invalid('pass without tests')
    if (round.tests.some(entry => entry.exitCode !== 0)) invalid('pass with failing tests')
    if (REVIEW_AXES.some(key => round.axes[key].checked !== true)) invalid('pass with unchecked axis')
  }
  if (!Array.isArray(round.fixAttempts)) invalid('fix attempts')
  const keyBySession = new Map()
  const acceptedBySession = new Map()
  let lastAccepted = null
  round.fixAttempts.forEach(attempt => {
    if (!attempt || !isNonEmptyString(attempt.at) || !isNonEmptyString(attempt.deliveryId) || !FIX_OUTCOMES.has(attempt.outcome)) invalid('fix attempt')
    if (!isNonEmptyString(attempt.sessionId) || !lineage.has(attempt.sessionId)) invalid('fix attempt session')
    if (attempt.detail !== null && typeof attempt.detail !== 'string') invalid('fix attempt detail')
    if (acceptedBySession.has(attempt.sessionId)) invalid('fix attempt after acceptance')
    const priorKey = keyBySession.get(attempt.sessionId)
    if (priorKey !== undefined && priorKey !== attempt.deliveryId) invalid('fix delivery key changed within a session')
    if (ACCEPTED_FIX.has(attempt.outcome)) {
      if (acceptedBySession.has(attempt.sessionId)) invalid('duplicate accepted fix')
      acceptedBySession.set(attempt.sessionId, attempt.deliveryId)
      lastAccepted = attempt
    } else {
      keyBySession.set(attempt.sessionId, attempt.deliveryId)
    }
  })
  if (round.fixRequest !== null) {
    const fix = round.fixRequest
    if (!isNonEmptyString(fix.at) || !isNonEmptyString(fix.deliveryId) || !isNonEmptyString(fix.sessionId) || !ACCEPTED_FIX.has(fix.status)) invalid('fix request')
    if (!lineage.has(fix.sessionId)) invalid('fix request session')
    if (!lastAccepted || lastAccepted.deliveryId !== fix.deliveryId || lastAccepted.outcome !== fix.status || lastAccepted.sessionId !== fix.sessionId) invalid('fix request without accepted attempt')
  } else if (lastAccepted !== null) {
    invalid('accepted fix without request')
  }
  validateAutoFix(round.autoFix)
}

function validateAutoFix(autoFix) {
  if (autoFix === undefined || autoFix === null) return
  if (typeof autoFix !== 'object' || Array.isArray(autoFix)) invalid('auto fix record')
  if (!isNonEmptyString(autoFix.deliveryId) || !isNonEmptyString(autoFix.targetSessionId)) invalid('auto fix identity')
  if (!AUTO_FIX_STATUS.has(autoFix.status)) invalid('auto fix status')
  for (const key of ['queuedAt', 'sentAt', 'receivedAt', 'startedAt']) {
    if (autoFix[key] !== null && autoFix[key] !== undefined && !isNonEmptyString(autoFix[key])) invalid(`auto fix ${key}`)
  }
  if (autoFix.receipt !== null && autoFix.receipt !== undefined && !AUTO_FIX_RECEIPTS.has(autoFix.receipt)) invalid('auto fix receipt')
  if (autoFix.reason !== null && autoFix.reason !== undefined && typeof autoFix.reason !== 'string') invalid('auto fix reason')
  if (autoFix.userSeq !== null && autoFix.userSeq !== undefined && !(Number.isSafeInteger(autoFix.userSeq) && autoFix.userSeq > 0)) invalid('auto fix user seq')
  if (autoFix.turn !== null && autoFix.turn !== undefined && typeof autoFix.turn !== 'string' && typeof autoFix.turn !== 'number') invalid('auto fix turn')
  if (autoFix.startEvidence !== null && autoFix.startEvidence !== undefined) {
    const evidence = autoFix.startEvidence
    if (!evidence || typeof evidence !== 'object') invalid('auto fix start evidence')
    if (!Number.isSafeInteger(evidence.seq) || evidence.seq <= 0) invalid('auto fix start seq')
    if (!isNonEmptyString(evidence.type)) invalid('auto fix start type')
    if (evidence.name !== null && evidence.name !== undefined && typeof evidence.name !== 'string') invalid('auto fix start name')
  }
  if (autoFix.status === 'queued' && autoFix.sentAt !== null && autoFix.sentAt !== undefined) invalid('queued auto fix with sent time')
  if (['sent', 'received', 'started'].includes(autoFix.status)) {
    if (!isNonEmptyString(autoFix.sentAt) || !ACCEPTED_FIX.has(autoFix.receipt)) invalid('sent auto fix without accepted receipt')
  }
  if (['received', 'started'].includes(autoFix.status) && !isNonEmptyString(autoFix.receivedAt)) invalid('received auto fix without received time')
  if (autoFix.status === 'started' && (!isNonEmptyString(autoFix.startedAt) || !autoFix.startEvidence)) invalid('started auto fix without evidence')
}

function executorLineupOf(record) {
  return [...executorLineageOf(record)]
}

/** All formal reviewers recorded on this review in handoff order (former -> current). */
export function reviewerLineupOf(record) {
  const lineup = []
  const add = id => { if (isNonEmptyString(id) && !lineup.includes(id)) lineup.push(id) }
  for (const transfer of record?.reviewerTransfers ?? []) {
    add(transfer?.fromSessionId)
    add(transfer?.toSessionId)
  }
  add(record?.reviewer?.sessionId)
  return lineup
}

function validateManualChange(entry) {
  if (!entry || typeof entry !== 'object') invalid('manual change entry')
  if (!isNonEmptyString(entry.id)) invalid('manual change id')
  if (!isNonEmptyString(entry.at)) invalid('manual change at')
  if (!MANUAL_CHANGE_KINDS.includes(entry.kind)) invalid('manual change kind')
  if (!MANUAL_CHANGE_EFFECTS.includes(entry.effect)) invalid('manual change effect')
  if (entry.fromCommit !== null && !isCommit(entry.fromCommit)) invalid('manual change from commit')
  if (entry.toCommit !== null && !isCommit(entry.toCommit)) invalid('manual change to commit')
  if (!isNonEmptyString(entry.branch)) invalid('manual change branch')
  if (!Array.isArray(entry.files) || entry.files.some(item => typeof item !== 'string')) invalid('manual change files')
  if (typeof entry.baseIntact !== 'boolean') invalid('manual change base intact')
  if (entry.upstream !== null) {
    const upstream = entry.upstream
    if (!upstream || !isNonEmptyString(upstream.ref) || !Number.isSafeInteger(upstream.ahead) || upstream.ahead < 0 || !Number.isSafeInteger(upstream.behind) || upstream.behind < 0) invalid('manual change upstream')
    if (upstream.remoteHead !== null && !isCommit(upstream.remoteHead)) invalid('manual change upstream remote head')
    if (typeof upstream.remoteChecked !== 'boolean' || typeof upstream.remoteMoved !== 'boolean') invalid('manual change upstream flags')
  }
  if (entry.scope !== null) {
    const scope = entry.scope
    if (!scope || !Array.isArray(scope.staleTests) || !Array.isArray(scope.touchedFindings) || !Array.isArray(scope.untouchedFindings)) invalid('manual change scope')
  }
  if (!Array.isArray(entry.conflicts) || entry.conflicts.some(item => typeof item !== 'string')) invalid('manual change conflicts')
  if (typeof entry.note !== 'string') invalid('manual change note')
  if (entry.notification !== undefined && entry.notification !== null) {
    const notification = entry.notification
    if (!notification || !['pending', 'delivered', 'failed'].includes(notification.state) || !isNonEmptyString(notification.at)) invalid('manual change notification')
    if (notification.detail !== null && typeof notification.detail !== 'string') invalid('manual change notification detail')
  }
}

function executorLineageOf(record) {
  const lineage = new Set([record.executorSessionId])
  for (const transfer of record.executorTransfers ?? []) { lineage.add(transfer.fromSessionId); lineage.add(transfer.toSessionId) }
  return lineage
}

/** The session that owns the current candidate (the pre-handover executor if unset). */
function candidateOwnerOf(record) {
  return isNonEmptyString(record?.currentCandidate?.ownerSessionId) ? record.currentCandidate.ownerSessionId : record.executorSessionId
}

function validateDocument(document) {
  if (!document || document.version !== 1 || !Array.isArray(document.reviews)) invalid('unsupported format')
  const ids = new Set()
  for (const record of document.reviews) {
    if (!record || !isNonEmptyString(record.id) || ids.has(record.id)) invalid('missing or duplicate id')
    if (!isNonEmptyString(record.spaceId)) invalid('missing space id')
    if (!isNonEmptyString(record.issueKey)) invalid('missing issue key')
    if (!isNonEmptyString(record.repoKey) || !Number.isSafeInteger(record.number) || record.number <= 0) invalid('invalid issue identity')
    if (record.issueKey !== `${record.repoKey}#${record.number}`) invalid('issue key mismatch')
    if (!isNonEmptyString(record.executionId)) invalid('missing execution id')
    if (!isNonEmptyString(record.executorSessionId)) invalid('missing executor session')
    const executorLineage = executorLineageOf(record)
    if (!isNonEmptyString(record.worktreePath) || !isNonEmptyString(record.branch) || !isCommit(record.baseCommit)) invalid('missing candidate scene')
    if (!record.requirements || !isNonEmptyString(record.requirements.source) || !isNonEmptyString(record.requirements.title) || !isNonEmptyString(record.requirements.body)) invalid('requirements')
    if (!record.reviewer || !isNonEmptyString(record.reviewer.sessionId)) invalid('reviewer')
    if (record.reviewer.sessionId === record.executorSessionId) invalid('reviewer equals executor')
    if (record.standalone !== undefined) validateStandaloneReviewSnapshot(record.standalone, { repoKey: record.repoKey })
    if (record.resultDeliveries !== undefined) {
      if (!Array.isArray(record.resultDeliveries)) invalid('result deliveries')
      if (!record.standalone && record.resultDeliveries.length > 0) invalid('result deliveries without standalone')
      const deliveryIds = new Set()
      for (const delivery of record.resultDeliveries) {
        validateStandaloneDelivery(delivery)
        if (deliveryIds.has(delivery.deliveryId)) invalid('duplicate result delivery')
        deliveryIds.add(delivery.deliveryId)
      }
    }
    const reviewerLineup = []
    if (record.reviewerTransfers !== undefined) {
      if (!Array.isArray(record.reviewerTransfers)) invalid('reviewer transfers')
      if (record.reviewerTransfers.length > 0) {
        const first = record.reviewerTransfers[0]
        if (!first || !isNonEmptyString(first.fromSessionId)) invalid('reviewer transfer chain')
        reviewerLineup.push(first.fromSessionId)
        for (const transfer of record.reviewerTransfers) {
          if (!transfer || !isNonEmptyString(transfer.at) || !isNonEmptyString(transfer.fromSessionId) || !isNonEmptyString(transfer.toSessionId)) invalid('reviewer transfer')
          if (transfer.fromSessionId !== reviewerLineup.at(-1) || reviewerLineup.includes(transfer.toSessionId)) invalid('reviewer transfer chain')
          if (!isNonEmptyString(transfer.reason)) invalid('reviewer transfer reason')
          if (transfer.detail !== null && transfer.detail !== undefined && typeof transfer.detail !== 'string') invalid('reviewer transfer detail')
          if (!isCommit(transfer.candidateCommit) || !Number.isSafeInteger(transfer.round) || transfer.round < 1 || transfer.round > MAX_REVIEW_ROUNDS) invalid('reviewer transfer candidate')
          if (transfer.model !== null && transfer.model !== undefined && typeof transfer.model !== 'string') invalid('reviewer transfer model')
          if (transfer.modelSource !== null && transfer.modelSource !== undefined && typeof transfer.modelSource !== 'string') invalid('reviewer transfer model source')
          reviewerLineup.push(transfer.toSessionId)
        }
        if (reviewerLineup.at(-1) !== record.reviewer.sessionId) invalid('active reviewer mismatch')
      } else {
        reviewerLineup.push(record.reviewer.sessionId)
      }
    } else {
      reviewerLineup.push(record.reviewer.sessionId)
    }
    if (record.briefings !== undefined) {
      if (!Array.isArray(record.briefings)) invalid('review briefings')
      for (const briefing of record.briefings) {
        if (!isCommit(briefing?.commit) || !Number.isSafeInteger(briefing.round)
          || !isNonEmptyString(briefing.deliveryId) || !FIX_OUTCOMES.has(briefing.outcome)
          || !reviewerLineup.includes(briefing.sessionId) || !isNonEmptyString(briefing.at)) invalid('review briefing receipt')
      }
    }
    if (!REVIEW_STATUS.has(record.status)) invalid('status')
    if (record.mergeAuthorized !== false) invalid('merge authority must never be granted by review')
    if (!Array.isArray(record.rounds) || record.rounds.length > MAX_REVIEW_ROUNDS) invalid('rounds')
    if (record.executorTransfers !== undefined) {
      if (!Array.isArray(record.executorTransfers)) invalid('executor transfers')
      const lineup = [record.executorTransfers[0]?.fromSessionId ?? record.executorSessionId]
      for (const transfer of record.executorTransfers) {
        if (!transfer || !isNonEmptyString(transfer.at) || !isNonEmptyString(transfer.fromSessionId) || !isNonEmptyString(transfer.toSessionId)) invalid('executor transfer')
        if (transfer.fromSessionId !== lineup.at(-1) || lineup.includes(transfer.toSessionId)) invalid('executor transfer chain')
        if (!isNonEmptyString(transfer.executionId) || !Array.isArray(transfer.lineage) || transfer.lineage.some(item => !isNonEmptyString(item)) || !transfer.lineage.includes(transfer.toSessionId)) invalid('executor transfer evidence')
        lineup.push(transfer.toSessionId)
      }
      if (record.activeExecutorSessionId !== lineup.at(-1) || record.executorSessionId !== lineup.at(-1)) invalid('active executor mismatch')
    } else if (record.activeExecutorSessionId !== undefined && record.activeExecutorSessionId !== record.executorSessionId) {
      invalid('active executor without transfer')
    }
    if (record.manualChanges !== undefined) {
      if (!Array.isArray(record.manualChanges)) invalid('manual changes')
      record.manualChanges.forEach(validateManualChange)
    }
    if (record.reverification !== undefined && record.reverification !== null) {
      const pending = record.reverification
      if (!pending || !isNonEmptyString(pending.at) || !isNonEmptyString(pending.manualChangeId)) invalid('reverification')
      if (!['committed', 'uncommitted', 'remote'].includes(pending.kind)) invalid('reverification kind')
      if (pending.scope !== null && (!pending.scope || !Array.isArray(pending.scope.staleTests) || !Array.isArray(pending.scope.touchedFindings) || !Array.isArray(pending.scope.untouchedFindings))) invalid('reverification scope')
      if (typeof pending.note !== 'string') invalid('reverification note')
    }
    record.rounds.forEach((round, index) => validateRound(round, index, executorLineage))
    const executorLineup = executorLineupOf(record)
    if (reviewerLineup.some(id => executorLineup.includes(id))) invalid('reviewer equals executor')
    for (const round of record.rounds) {
      if (!reviewerLineup.includes(round.reviewerSessionId)) invalid('round reviewer mismatch')
      if (round.fixAttempts.some(attempt => !executorLineup.includes(attempt.sessionId))) invalid('fix attempt outside the registered executor lineup')
      if (round.fixRequest && !executorLineup.includes(round.fixRequest.sessionId)) invalid('fix request outside the registered executor lineup')
      if (round.tests.some(entry => !executorLineup.includes(entry.native.sessionId) || entry.native.cwd !== record.worktreePath)) invalid('test evidence outside the candidate scene')
      if (round.autoFix && !executorLineup.includes(round.autoFix.targetSessionId)) invalid('auto fix outside the registered executor lineup')
    }
    for (let index = 1; index < record.rounds.length; index += 1) {
      if (record.rounds[index - 1].verdict === 'pass') invalid('round after pass')
      if (record.rounds[index].candidateCommit === record.rounds[index - 1].candidateCommit) invalid('unchanged candidate across rounds')
    }
    const last = record.rounds.at(-1) ?? null
    if (!record.currentCandidate || !isCommit(record.currentCandidate.commit) || !isNonEmptyString(record.currentCandidate.submittedAt)) invalid('current candidate')
    if (!Number.isSafeInteger(record.currentCandidate.round) || record.currentCandidate.round < 1 || record.currentCandidate.round > MAX_REVIEW_ROUNDS) invalid('current candidate round')
    if (record.currentCandidate.ownerSessionId !== undefined
      && (!isNonEmptyString(record.currentCandidate.ownerSessionId) || !executorLineup.includes(record.currentCandidate.ownerSessionId))) {
      invalid('current candidate owner outside the registered executor lineup')
    }
    if (record.status === 'in-review') {
      if (record.currentCandidate.round !== record.rounds.length + 1) invalid('in-review candidate round')
      if (last && last.verdict === 'pass') invalid('in-review after pass')
    } else {
      if (last === null) invalid('terminal or fix status without a round')
      if (record.currentCandidate.round !== record.rounds.length) invalid('reviewed candidate round')
    }
    if (record.status === 'passed' && last?.verdict !== 'pass') invalid('passed without a passing round')
    if (record.status === 'fix-requested' && (last.verdict !== 'fail' || record.rounds.length >= MAX_REVIEW_ROUNDS)) invalid('fix requested in the wrong round')
    if (record.status === 'adjudication-required' && (last.verdict !== 'fail' || record.rounds.length < MAX_REVIEW_ROUNDS)) invalid('adjudication before three failed review rounds')
    ids.add(record.id)
  }
  return document
}

function normalizeAxes(axes) {
  const result = {}
  for (const key of REVIEW_AXES) {
    const axis = axes?.[key]
    result[key] = { checked: axis?.checked === true, evidence: typeof axis?.evidence === 'string' ? axis.evidence : '' }
  }
  return result
}

function normalizeFindings(findings, round) {
  if (!Array.isArray(findings)) throw new ReviewStoreError('INVALID_FINDINGS', 'findings 必须是数组。')
  return findings.map((finding, index) => {
    if (!finding || !FINDING_CATEGORIES.includes(finding.category)) {
      throw new ReviewStoreError('INVALID_FINDING', `第 ${index + 1} 条问题缺少有效类别（${FINDING_CATEGORIES.join('/')}）。`)
    }
    if (!isNonEmptyString(finding.summary)) throw new ReviewStoreError('INVALID_FINDING', `第 ${index + 1} 条问题缺少摘要。`)
    if (!isNonEmptyString(finding.evidence)) throw new ReviewStoreError('INVALID_FINDING', `第 ${index + 1} 条问题缺少证据。`)
    return {
      id: isNonEmptyString(finding.id) ? finding.id : `finding-${round}-${index + 1}`,
      category: finding.category,
      summary: finding.summary.trim(),
      evidence: finding.evidence.trim(),
      location: typeof finding.location === 'string' && finding.location.trim() !== '' ? finding.location.trim() : null,
      ...(isNonEmptyString(finding.newEvidence) ? { newEvidence: finding.newEvidence.trim() } : {}),
      ...(isNonEmptyString(finding.priorFindingId) ? { priorFindingId: finding.priorFindingId.trim() } : {}),
    }
  })
}

function normalizeTests(tests) {
  if (!Array.isArray(tests)) throw new ReviewStoreError('INVALID_TESTS', 'tests 必须是数组。')
  return tests.map((entry, index) => {
    if (!entry || !isNonEmptyString(entry.command)) throw new ReviewStoreError('INVALID_TEST', `第 ${index + 1} 条测试缺少命令。`)
    if (!Number.isSafeInteger(entry.exitCode) || entry.exitCode < 0 || entry.exitCode > 255) {
      throw new ReviewStoreError('INVALID_TEST', `第 ${index + 1} 条测试缺少已核对的原生退出码。`)
    }
    if (!entry.native || !isNonEmptyString(entry.native.sessionId) || !Number.isSafeInteger(entry.native.seq) || !isCommit(entry.native.head) || !isNonEmptyString(entry.native.cwd)) {
      throw new ReviewStoreError('INVALID_TEST', `第 ${index + 1} 条测试缺少原生会话（sessionId/seq/head/cwd）证据。`)
    }
    return {
      command: entry.command.trim(),
      exitCode: entry.exitCode,
      summary: typeof entry.summary === 'string' ? entry.summary : null,
      native: { sessionId: entry.native.sessionId, seq: entry.native.seq, head: entry.native.head, cwd: entry.native.cwd },
    }
  })
}

export function openReviewStore(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  let document
  if (fs.existsSync(filePath)) {
    document = validateDocument(JSON.parse(fs.readFileSync(filePath, 'utf8')))
  } else {
    document = { version: 1, reviews: [] }
    persist(document)
  }

  function persist(next) {
    const temp = `${filePath}.${process.pid}.tmp`
    fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, filePath)
  }

  function commit(next) {
    validateDocument(next)
    persist(next)
    document = next
  }

  function byId(id) {
    const record = document.reviews.find(item => item.id === id)
    if (!record) throw new ReviewStoreError('REVIEW_NOT_FOUND', `审查登记不存在：${id}`)
    return record
  }

  return {
    hasSession(sessionId) { return document.reviews.some(item => item.reviewer.sessionId === sessionId) },
    list() {
      return structuredClone(document.reviews)
    },
    getById(id) {
      const record = document.reviews.find(item => item.id === id)
      return record ? structuredClone(record) : undefined
    },
    getByExecution(executionId) {
      const matches = document.reviews.filter(item => item.executionId === executionId)
      return matches.length === 0 ? undefined : structuredClone(matches.at(-1))
    },
    getLatestByIssue(repoKey, number) {
      const matches = document.reviews.filter(item => item.repoKey === repoKey && item.number === number)
      return matches.length === 0 ? undefined : structuredClone(matches.at(-1))
    },
    /**
     * Register one independent review scene before any round is judged. A
     * stopped (adjudication-required) review blocks a fresh start on the same
     * scene: reopening the very same candidate is always refused, and reopening
     * with a different candidate needs a terminal adjudication first. Existing
     * rounds and failing-test history stay untouched.
     */
    start(input) {
      const { space, intake, executionId, executorSessionId, worktreePath, branch, baseCommit, requirements, reviewer, candidateCommit, getAdjudicationByReview, standalone = null } = input
      if (!isNonEmptyString(executorSessionId)) throw new ReviewStoreError('EXECUTOR_REQUIRED', '缺少原执行会话，不能建立独立审查。')
      if (!reviewer || !isNonEmptyString(reviewer.sessionId)) throw new ReviewStoreError('REVIEWER_REQUIRED', '缺少独立审查者会话。')
      if (reviewer.sessionId === executorSessionId) throw new ReviewStoreError('REVIEWER_NOT_INDEPENDENT', '审查者不能是原执行会话。')
      if (!requirements || !isNonEmptyString(requirements.source) || !isNonEmptyString(requirements.title) || !isNonEmptyString(requirements.body)) {
        throw new ReviewStoreError('REQUIREMENTS_REQUIRED', '独立审查必须携带原始需求（来源、标题与正文），不能只凭摘要放行。')
      }
      if (!isCommit(candidateCommit)) throw new ReviewStoreError('CANDIDATE_REQUIRED', '缺少待审候选提交。')
      if (standalone !== null) validateStandaloneReviewSnapshot(standalone, { repoKey: intake.repoKey })
      const existing = document.reviews.find(item => item.executionId === executionId && (item.status === 'in-review' || item.status === 'fix-requested'))
      if (existing) throw new ReviewStoreError('REVIEW_ALREADY_ACTIVE', `执行 ${executionId} 已有进行中的审查 ${existing.id}（${existing.status}）。`)
      const active = document.reviews.find(item => item.issueKey === `${intake.repoKey}#${intake.number}` && (item.status === 'in-review' || item.status === 'fix-requested'))
      if (active) throw new ReviewStoreError('REVIEW_ALREADY_ACTIVE', `工单 ${active.issueKey} 已有进行中的审查 ${active.id}。`)
      const stopped = [...document.reviews].reverse().find(item => item.issueKey === `${intake.repoKey}#${intake.number}` && item.status === 'adjudication-required')
      if (stopped) {
        if (stopped.currentCandidate.commit === candidateCommit) {
          throw new ReviewStoreError('REVIEW_SCENE_REOPEN_BLOCKED', `工单 ${stopped.issueKey} 已有停止在候选 ${candidateCommit} 的审查 ${stopped.id}；同一现场不得换会话重新开审，既有轮次与失败测试历史保留。`)
        }
        const adjudication = typeof getAdjudicationByReview === 'function' ? getAdjudicationByReview(stopped.id) : undefined
        const decided = adjudication && ['concluded', 'returned'].includes(adjudication.status)
        if (!decided) {
          throw new ReviewStoreError('REVIEW_ADJUDICATION_PENDING', `工单 ${stopped.issueKey} 的停止审查 ${stopped.id} 尚无终局裁定${adjudication ? `（裁定 ${adjudication.status}）` : '（未开裁）'}；完成裁定或由用户决定后才能重新开审。`)
        }
      }
      const now = new Date().toISOString()
      const record = {
        id: `review-${randomUUID()}`,
        spaceId: space.id,
        issueKey: `${intake.repoKey}#${intake.number}`,
        repoKey: intake.repoKey,
        number: intake.number,
        executionId,
        executorSessionId,
        worktreePath,
        branch,
        baseCommit,
        requirements: { source: requirements.source, title: requirements.title, body: requirements.body },
        reviewer: { sessionId: reviewer.sessionId, agentId: reviewer.agentId ?? null, model: reviewer.model ?? null },
        status: 'in-review',
        currentCandidate: { commit: candidateCommit, round: 1, submittedAt: now, ownerSessionId: executorSessionId },
        rounds: [],
        manualChanges: [],
        reverification: null,
        mergeAuthorized: false,
        ...(standalone !== null ? { standalone: structuredClone(standalone), resultDeliveries: [] } : {}),
        createdAt: now,
        updatedAt: now,
      }
      const next = structuredClone(document)
      next.reviews.push(record)
      commit(next)
      return structuredClone(record)
    },
    recordBriefing(id, { commit: candidateCommit, round, deliveryId, sessionId, outcome, detail }) {
      const existing = byId(id)
      if (existing.currentCandidate.commit !== candidateCommit || existing.currentCandidate.round !== round) {
        throw new ReviewStoreError('BRIEFING_CANDIDATE_CHANGED', '审查候选已变化，不能登记旧简报回执。')
      }
      const next = structuredClone(document)
      const target = next.reviews.find(item => item.id === id)
      const at = new Date().toISOString()
      const receipt = { commit: candidateCommit, round, deliveryId, sessionId, outcome, detail, at }
      target.briefings = [...(target.briefings ?? []).filter(item => item.deliveryId !== deliveryId), receipt]
      target.updatedAt = at
      commit(next)
      return structuredClone(receipt)
    },
    /** Persist one standalone result-delivery receipt under its stable native request key. */
    recordResultDelivery(id, entry) {
      const existing = byId(id)
      if (!existing.standalone) throw new ReviewStoreError('REVIEW_NOT_STANDALONE', '该审查不是业务仓独立单审查，不能登记独立单结果回传。')
      const now = new Date().toISOString()
      const receipt = validateStandaloneDelivery({
        version: 1,
        ...structuredClone(entry),
        at: typeof entry?.at === 'string' && entry.at !== '' ? entry.at : now,
      })
      const next = structuredClone(document)
      const target = next.reviews.find(item => item.id === id)
      if (!Array.isArray(target.resultDeliveries)) target.resultDeliveries = []
      target.resultDeliveries = [...target.resultDeliveries.filter(item => item.deliveryId !== receipt.deliveryId), receipt]
      target.updatedAt = now
      commit(next)
      return structuredClone(receipt)
    },
    /**
     * Judge one round from the evidence the reviewer supplies. A pass needs every
     * axis accounted for, no findings, and at least one native test run that
     * really exited 0; the third failed repair re-review stops the loop.
     */
    submitRound(id, { reviewerSessionId, axes, findings, tests, skills = [], changedFiles = [], deferResult }) {
      const existing = byId(id)
      if (existing.status !== 'in-review') throw new ReviewStoreError('REVIEW_NOT_IN_REVIEW', `审查 ${id} 当前状态为 ${existing.status}，不能提交新一轮。`)
      if (reviewerSessionId !== existing.reviewer.sessionId) throw new ReviewStoreError('REVIEWER_MISMATCH', `本轮审查者 ${reviewerSessionId} 不是登记的独立审查者 ${existing.reviewer.sessionId}。`)
      const roundNumber = existing.rounds.length + 1
      if (roundNumber > MAX_REVIEW_ROUNDS) throw new ReviewStoreError('REVIEW_ROUNDS_EXHAUSTED', '已达到含初审连续三次正式不通过（初审与两轮修复复审）上限，循环已停止。')
      const normalizedAxes = normalizeAxes(axes)
      const missing = REVIEW_AXES.filter(key => normalizedAxes[key].checked !== true)
      if (missing.length > 0) throw new ReviewStoreError('REVIEW_AXES_INCOMPLETE', `本轮审查未覆盖必需轴：${missing.join(', ')}。`)
      const normalizedFindings = normalizeFindings(findings, roundNumber)
      const normalizedTests = normalizeTests(tests)
      if (!Array.isArray(skills) || skills.some(item => typeof item !== 'string')) throw new ReviewStoreError('INVALID_SKILLS', 'skills 必须是字符串数组（外部技能可选）。')
      const verdict = normalizedFindings.length === 0 && normalizedTests.length > 0 && normalizedTests.every(entry => entry.exitCode === 0) ? 'pass' : 'fail'
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = next.reviews.find(item => item.id === id)
      const round = {
        round: roundNumber,
        candidateCommit: existing.currentCandidate.commit,
        executorSessionId: candidateOwnerOf(existing),
        changedFiles: [...changedFiles],
        reviewedAt: now,
        reviewerSessionId,
        axes: normalizedAxes,
        findings: normalizedFindings,
        tests: normalizedTests,
        skills: [...skills],
        verdict,
        fixAttempts: [],
        fixRequest: null,
      }
      const receipt = deferResult?.()
      if (receipt) return receipt
      target.rounds.push(round)
      target.currentCandidate.round = roundNumber
      target.status = verdict === 'pass' ? 'passed' : (roundNumber >= MAX_REVIEW_ROUNDS ? 'adjudication-required' : 'fix-requested')
      target.updatedAt = now
      commit(next)
      const saved = structuredClone(target)
      return {
        record: saved,
        round: structuredClone(round),
        release: verdict === 'pass',
        mergeAuthorized: false,
        loopStopped: saved.status === 'adjudication-required',
      }
    },
    /**
     * Record one native delivery outcome for the current repair round. Only an
     * accepted/observed receipt settles the request; unknown, rejected or error
     * attempts stay as evidence and never enable re-review.
     */
    recordFixAttempt(id, { deliveryId, sessionId, outcome, detail = null }) {
      const existing = byId(id)
      const round = existing.rounds.at(-1)
      if (!round) throw new ReviewStoreError('REVIEW_ROUND_MISSING', '没有可记录的修复轮次。')
      if (sessionId !== (existing.activeExecutorSessionId ?? existing.executorSessionId)) throw new ReviewStoreError('FIX_NOT_TO_EXECUTOR', `修复只能交回当前执行会话 ${(existing.activeExecutorSessionId ?? existing.executorSessionId)}，实际 ${sessionId}；旧任不能再操作该工单。`)
      if (round.fixRequest !== null && round.fixRequest.sessionId === sessionId) throw new ReviewStoreError('FIX_ALREADY_ACCEPTED', `本轮修复已按 ${round.fixRequest.deliveryId} 交付；同一稳定键不再重送。`)
      if (!isNonEmptyString(deliveryId)) throw new ReviewStoreError('DELIVERY_REQUIRED', '缺少修复投递的稳定键。')
      if (!FIX_OUTCOMES.has(outcome)) throw new ReviewStoreError('INVALID_FIX_OUTCOME', `未知的修复投递结果：${outcome}`)
      if (round.fixAttempts.some(attempt => attempt.deliveryId === deliveryId && attempt.sessionId !== sessionId)) throw new ReviewStoreError('FIX_DELIVERY_KEY_SUPERSEDED', `稳定键 ${deliveryId} 已属于交接前的执行会话，不能复用为现任投递键。`)
      const prior = round.fixAttempts.filter(attempt => attempt.sessionId === sessionId).at(-1)
      if (prior && prior.deliveryId !== deliveryId) throw new ReviewStoreError('FIX_DELIVERY_KEY_MISMATCH', `当前执行会话本轮已使用稳定键 ${prior.deliveryId}，不能改用 ${deliveryId}。`)
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = next.reviews.find(item => item.id === id).rounds.at(-1)
      target.fixAttempts.push({ at: now, deliveryId, sessionId, outcome, detail })
      if (ACCEPTED_FIX.has(outcome)) target.fixRequest = { at: now, deliveryId, sessionId, status: outcome }
      next.reviews.find(item => item.id === id).updatedAt = now
      commit(next)
      return structuredClone(next.reviews.find(item => item.id === id))
    },
    /** Record a formal executor handoff proven by the execution session lineage; only the new executor handles later rounds. */
    recordExecutorTransfer(id, { toSessionId, executionId, lineage, at = new Date().toISOString(), handoverId = null, reason = '', fixDeliveryId = null }) {
      const existing = byId(id)
      const current = existing.activeExecutorSessionId ?? existing.executorSessionId
      if (!isNonEmptyString(toSessionId)) throw new ReviewStoreError('EXECUTOR_REQUIRED', '缺少接任执行会话。')
      if (toSessionId === current) return { record: structuredClone(existing), changed: false }
      if (reviewerLineupOf(existing).includes(toSessionId)) throw new ReviewStoreError('REVIEWER_NOT_INDEPENDENT', '审查者不能作为接任执行者。')
      if (!isNonEmptyString(executionId) || !Array.isArray(lineage) || !lineage.includes(toSessionId) || !lineage.includes(existing.executorSessionId)) {
        throw new ReviewStoreError('EXECUTOR_TRANSFER_UNVERIFIED', '缺少执行会话血缘证据，不能把修复交给未经核实的接任者。')
      }
      if (executionId !== existing.executionId || lineage.at(-1) !== toSessionId || executorLineageOf(existing).has(toSessionId)) {
        throw new ReviewStoreError('EXECUTOR_TRANSFER_UNVERIFIED', '接任链与执行登记不匹配。')
      }
      if (fixDeliveryId !== null && (!handoverId || !isNonEmptyString(fixDeliveryId) || existing.status !== 'fix-requested' || existing.rounds.at(-1)?.verdict !== 'fail')) {
        throw new ReviewStoreError('FIX_TRANSFER_UNVERIFIED', '仅能为待修复审查登记已核实的交接投递。')
      }
      const now = at
      const next = structuredClone(document)
      const target = next.reviews.find(item => item.id === id)
      target.executorTransfers = [...(target.executorTransfers ?? []), { at: now, fromSessionId: current, toSessionId, executionId, lineage: [...lineage], reason: String(reason), ...(handoverId ? { handoverId } : {}) }]
      target.executorSessionId = toSessionId
      target.activeExecutorSessionId = toSessionId
      if (fixDeliveryId !== null) {
        const round = target.rounds.at(-1)
        round.fixAttempts.push({ at, deliveryId: fixDeliveryId, sessionId: toSessionId, outcome: 'accepted', detail: null })
        round.fixRequest = { at, deliveryId: fixDeliveryId, sessionId: toSessionId, status: 'accepted' }
      }
      target.updatedAt = now
      commit(next)
      return { record: structuredClone(target), changed: true }
    },
    /** Record a formal reviewer takeover while keeping the same reviewId, rounds, findings, tests and candidate intact. */
    recordReviewerTransfer(id, { reviewer, reason, detail = null, modelSource = null }) {
      const existing = byId(id)
      if (existing.status !== 'in-review' && existing.status !== 'fix-requested') {
        throw new ReviewStoreError('REVIEWER_REPLACE_NOT_ALLOWED', `审查 ${id} 当前状态为 ${existing.status}，不允许接任审查者。`)
      }
      if (!reviewer || !isNonEmptyString(reviewer.sessionId)) {
        throw new ReviewStoreError('REVIEWER_REQUIRED', '缺少接任审查者会话。')
      }
      const sessionId = reviewer.sessionId.trim()
      if (sessionId === existing.reviewer.sessionId && existing.reviewerTransfers?.at(-1)?.toSessionId === sessionId) {
        return { record: structuredClone(existing), changed: false }
      }
      if (reviewerLineupOf(existing).includes(sessionId)) {
        throw new ReviewStoreError('REVIEWER_NOT_INDEPENDENT', `接任审查者 ${sessionId} 曾任或现任本单审查者，必须排除旧审查者。`)
      }
      if (executorLineupOf(existing).includes(sessionId)) {
        throw new ReviewStoreError('REVIEWER_NOT_INDEPENDENT', `接任审查者 ${sessionId} 是本单历任或现任执行者，不能接任审查。`)
      }
      if (!isNonEmptyString(reason)) {
        throw new ReviewStoreError('REVIEWER_TRANSFER_REASON_REQUIRED', '缺少原审查者失效或不可用的接任原因。')
      }
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = next.reviews.find(item => item.id === id)
      const entry = {
        at: now,
        fromSessionId: target.reviewer.sessionId,
        toSessionId: sessionId,
        reason: reason.trim(),
        detail: typeof detail === 'string' && detail.trim() !== '' ? detail.trim().slice(0, 500) : null,
        round: target.currentCandidate.round,
        candidateCommit: target.currentCandidate.commit,
        model: typeof reviewer.model === 'string' && reviewer.model.trim() !== '' ? reviewer.model.trim() : null,
        modelSource: typeof modelSource === 'string' && modelSource.trim() !== '' ? modelSource.trim() : null,
      }
      target.reviewerTransfers = [...(target.reviewerTransfers ?? []), entry]
      target.reviewer = { sessionId, agentId: reviewer.agentId ?? null, model: entry.model }
      target.updatedAt = now
      commit(next)
      return { record: structuredClone(target), changed: true }
    },
    /** Record the automatic fix intent for one round exactly once. Repeated calls never restart it. */
    beginAutoFix(id, roundNumber, input) {
      const existing = byId(id)
      const round = existing.rounds.find(item => item.round === roundNumber)
      if (!round) throw new ReviewStoreError('REVIEW_ROUND_MISSING', `审查 ${id} 没有第 ${roundNumber} 轮。`)
      if (round.autoFix) return { record: structuredClone(existing), autoFix: structuredClone(round.autoFix), created: false }
      const targetSessionId = isNonEmptyString(input?.targetSessionId) ? input.targetSessionId : (existing.activeExecutorSessionId ?? existing.executorSessionId)
      if (!executorLineupOf(existing).includes(targetSessionId)) throw new ReviewStoreError('FIX_NOT_TO_EXECUTOR', `自动送修目标 ${targetSessionId} 不在已登记的执行会话链中。`)
      const now = new Date().toISOString()
      const autoFix = {
        deliveryId: isNonEmptyString(input?.deliveryId) ? input.deliveryId : `hive-review-fix-${id}-${roundNumber}`,
        targetSessionId,
        status: input?.status ?? 'queued',
        queuedAt: input?.queuedAt ?? now,
        sentAt: null,
        receivedAt: null,
        startedAt: null,
        receipt: null,
        userSeq: null,
        turn: null,
        startEvidence: null,
        reason: typeof input?.reason === 'string' ? input.reason : null,
      }
      const next = structuredClone(document)
      const targetRound = next.reviews.find(item => item.id === id).rounds.find(item => item.round === roundNumber)
      targetRound.autoFix = autoFix
      next.reviews.find(item => item.id === id).updatedAt = now
      commit(next)
      return { record: structuredClone(next.reviews.find(item => item.id === id)), autoFix: structuredClone(autoFix), created: true }
    },
    /** Advance the tracked auto-fix state for one round (delivery receipt, receipt from native log, start of handling). */
    updateAutoFix(id, roundNumber, patch) {
      const existing = byId(id)
      const round = existing.rounds.find(item => item.round === roundNumber)
      if (!round?.autoFix) throw new ReviewStoreError('AUTO_FIX_MISSING', `审查 ${id} 第 ${roundNumber} 轮没有自动送修记录。`)
      const nextAutoFix = { ...round.autoFix }
      for (const key of ['status', 'sentAt', 'receivedAt', 'startedAt', 'receipt', 'userSeq', 'turn', 'startEvidence', 'reason', 'targetSessionId']) {
        if (Object.prototype.hasOwnProperty.call(patch ?? {}, key)) nextAutoFix[key] = patch[key]
      }
      if (nextAutoFix.deliveryId !== round.autoFix.deliveryId) throw new ReviewStoreError('AUTO_FIX_KEY_IMMUTABLE', '自动送修的稳定键不可改变。')
      if (!executorLineupOf(existing).includes(nextAutoFix.targetSessionId)) throw new ReviewStoreError('FIX_NOT_TO_EXECUTOR', `自动送修目标 ${nextAutoFix.targetSessionId} 不在已登记的执行会话链中。`)
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = next.reviews.find(item => item.id === id)
      target.rounds.find(item => item.round === roundNumber).autoFix = nextAutoFix
      target.updatedAt = now
      commit(next)
      return { record: structuredClone(target), autoFix: structuredClone(nextAutoFix) }
    },
    /**
     * Append one manual-change observation to a review record. The entry stays
     * as explainable evidence: pauses, preserved uncommitted work, candidate
     * rebinds and their re-verification scope all remain inspectable.
     */
    recordManualChange(id, entry) {
      const existing = byId(id)
      const now = new Date().toISOString()
      const normalized = {
        id: isNonEmptyString(entry?.id) ? entry.id : `manual-${randomUUID()}`,
        at: now,
        kind: entry.kind,
        effect: entry.effect,
        fromCommit: entry.fromCommit ?? null,
        toCommit: entry.toCommit ?? null,
        branch: typeof entry.branch === 'string' && entry.branch.trim() !== '' ? entry.branch.trim() : existing.branch,
        files: Array.isArray(entry.files) ? entry.files.filter(item => typeof item === 'string') : [],
        baseIntact: entry.baseIntact === true,
        upstream: entry.upstream ?? null,
        scope: entry.scope ?? null,
        conflicts: Array.isArray(entry.conflicts) ? entry.conflicts.filter(item => typeof item === 'string') : [],
        notification: entry.notification ?? null,
        note: typeof entry.note === 'string' ? entry.note : '',
      }
      if (!MANUAL_CHANGE_KINDS.includes(normalized.kind)) throw new ReviewStoreError('INVALID_MANUAL_CHANGE', `未知的人工变更类别：${normalized.kind}`)
      if (!MANUAL_CHANGE_EFFECTS.includes(normalized.effect)) throw new ReviewStoreError('INVALID_MANUAL_CHANGE', `未知的人工变更处置：${normalized.effect}`)
      const next = structuredClone(document)
      const target = next.reviews.find(item => item.id === id)
      if (!Array.isArray(target.manualChanges)) target.manualChanges = []
      target.manualChanges.push(normalized)
      target.updatedAt = now
      commit(next)
      return structuredClone(target)
    },
    /**
     * Rebind the in-review candidate to an acknowledged manual advance. Prior
     * rounds stay as history; the re-verification scope travels in the matching
     * manualChanges entry instead of rewriting old evidence.
     */
    rebindCandidate(id, { candidateCommit }) {
      const existing = byId(id)
      if (existing.status !== 'in-review') throw new ReviewStoreError('REVIEW_NOT_IN_REVIEW', `审查 ${id} 当前状态为 ${existing.status}，不能重绑定候选。`)
      if (!isCommit(candidateCommit)) throw new ReviewStoreError('CANDIDATE_REQUIRED', '缺少重绑定后的候选提交。')
      if (candidateCommit === existing.currentCandidate.commit) throw new ReviewStoreError('CANDIDATE_UNCHANGED', '候选提交未变化，无需重绑定。')
      const acknowledged = (existing.manualChanges ?? []).some(entry => entry.kind === 'committed' && entry.effect === 'rebound' && entry.toCommit === candidateCommit)
      if (!acknowledged) throw new ReviewStoreError('MANUAL_CHANGE_UNACKNOWLEDGED', `候选 ${candidateCommit} 尚未经人工变更确认登记，不能重绑定。`)
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = next.reviews.find(item => item.id === id)
      target.currentCandidate = { commit: candidateCommit, round: target.rounds.length + 1, submittedAt: now, ownerSessionId: target.activeExecutorSessionId ?? target.executorSessionId }
      target.updatedAt = now
      commit(next)
      return structuredClone(target)
    },
    /** Accept a fixed candidate for the next review round; never reuses the previous commit. */
    /**
     * Mark a passed review's candidate as pending reverification after a saved
     * scene change. The old rounds and Git history stay untouched; no new round
     * starts and nothing re-passes automatically.
     */
    markReverification(id, { manualChangeId, kind, scope = null, note = '' }) {
      const existing = byId(id)
      if (existing.status !== 'passed') throw new ReviewStoreError('REVIEW_NOT_PASSED', `审查 ${id} 当前状态为 ${existing.status}，只有已通过的审查才能标记待复验。`)
      if (!isNonEmptyString(manualChangeId)) throw new ReviewStoreError('INVALID_REVERIFICATION', '缺少待复验标记对应的人工变更记录。')
      if (!['committed', 'uncommitted', 'remote'].includes(kind)) throw new ReviewStoreError('INVALID_REVERIFICATION', `未知的待复验类别：${kind}`)
      const linked = (existing.manualChanges ?? []).some(entry => entry.id === manualChangeId)
      if (!linked) throw new ReviewStoreError('INVALID_REVERIFICATION', `人工变更记录 ${manualChangeId} 不属于审查 ${id}。`)
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = next.reviews.find(item => item.id === id)
      target.reverification = { at: now, manualChangeId, kind, scope, note }
      target.updatedAt = now
      commit(next)
      return structuredClone(target)
    },
    /** Clear the pending-reverification marker once the scene matches the record again. */
    clearReverification(id, { manualChangeId } = {}) {
      const existing = byId(id)
      if (!existing.reverification) throw new ReviewStoreError('REVERIFICATION_NOT_PENDING', `审查 ${id} 没有待复验标记。`)
      if (manualChangeId !== undefined && existing.reverification.manualChangeId !== manualChangeId) {
        throw new ReviewStoreError('REVERIFICATION_MISMATCH', `待复验标记属于 ${existing.reverification.manualChangeId}，与 ${manualChangeId} 不一致。`)
      }
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = next.reviews.find(item => item.id === id)
      target.reverification = null
      target.updatedAt = now
      commit(next)
      return structuredClone(target)
    },
    /**
     * Transfer only the executor responsibility of ONE review to the verified new
     * session. The candidate, all rounds and every old test's native source stay
     * untouched; only the current executor and append-only history change.
     */
    transferExecutor(id, { toSessionId, at = new Date().toISOString(), handoverId = null, reason = '', fromSessionId = null, fixDeliveryId = null }) {
      const existing = byId(id)
      if (!isNonEmptyString(toSessionId) || toSessionId === existing.executorSessionId) throw new ReviewStoreError('REVIEW_EXECUTOR_INVALID', '接任执行会话无效或与原执行会话相同。')
      if (fromSessionId !== null && existing.executorSessionId !== fromSessionId) throw new ReviewStoreError('REVIEW_EXECUTOR_MISMATCH', `审查 ${id} 当前执行会话为 ${existing.executorSessionId}，与交接来源 ${fromSessionId} 不一致。`)
      return this.recordExecutorTransfer(id, { toSessionId, at, handoverId, reason, executionId: existing.executionId,
        lineage: [...executorLineageOf(existing), toSessionId], fixDeliveryId,
      }).record
    },
    /** Accept a fixed candidate for the next review round; never reuses the previous commit. */
    beginNextRound(id, { candidateCommit, ownerSessionId = null }) {
      const existing = byId(id)
      if (existing.status !== 'fix-requested') throw new ReviewStoreError('REVIEW_NOT_AWAITING_FIX', `审查 ${id} 当前状态为 ${existing.status}，不能开始下一轮。`)
      const last = existing.rounds.at(-1)
      if (!last?.fixRequest) throw new ReviewStoreError('FIX_NOT_DELIVERED', '修复请求尚未被原生回执确认为已接受，不能复审。')
      if (existing.rounds.length >= MAX_REVIEW_ROUNDS) throw new ReviewStoreError('REVIEW_ROUNDS_EXHAUSTED', '已达到含初审连续三次正式不通过（初审与两轮修复复审）上限，循环已停止。')
      if (!isCommit(candidateCommit)) throw new ReviewStoreError('CANDIDATE_REQUIRED', '缺少新的候选提交。')
      if (candidateCommit === last.candidateCommit) throw new ReviewStoreError('CANDIDATE_UNCHANGED', '候选提交未变化；修复必须产生新的提交。')
      if (existing.rounds.some(item => item.candidateCommit === candidateCommit)) throw new ReviewStoreError('CANDIDATE_REUSED', `候选提交 ${candidateCommit} 已被审查过；复审只认新的当前候选。`)
      const owner = ownerSessionId ?? existing.activeExecutorSessionId ?? existing.executorSessionId
      if (!isNonEmptyString(owner) || !executorLineupOf(existing).includes(owner)) throw new ReviewStoreError('CANDIDATE_OWNER_UNVERIFIED', `候选提交者 ${owner} 不是已登记的执行会话，不能开始复审。`)
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = next.reviews.find(item => item.id === id)
      target.status = 'in-review'
      target.currentCandidate = { commit: candidateCommit, round: target.rounds.length + 1, submittedAt: now, ownerSessionId: owner }
      target.updatedAt = now
      commit(next)
      return structuredClone(target)
    },
  }
}
