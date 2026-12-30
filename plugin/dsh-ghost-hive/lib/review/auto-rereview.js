// Automatic repair re-review after the CURRENT executor commits a new candidate (Hive #184 M4 / #207).
//
// The service only advances a real review round when the registered worktree is
// clean, still on the registered branch, based on the previous candidate and at
// a NEW commit. It resolves the current executor through the recorded formal
// handoff lineage, then delivers the repair briefing (change list, commits and
// affected reverification scope) to the original qualified reviewer. The store
// and briefing delivery id make duplicate triggers, duplicate receipts and
// repeated ticks idempotent: the same candidate never creates another round and
// an already settled briefing is never sent twice. At the round cap it stops.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { MAX_REVIEW_ROUNDS, reviewerLineupOf } from '../review-store.js'
import {
  candidateOwnerOf,
  currentExecutorOf,
  readCandidate,
  assertDescendsFromBase,
  assertReviewerIndependent,
  resubmitForReview,
  deliverReviewBriefing,
  reviewBriefingDeliveryId,
  resolveReviewExecutor,
} from '../review.js'
import { probeRequest, executionGate } from '../execution.js'

const execFileAsync = promisify(execFile)

export class ReviewAutoRereviewError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ReviewAutoRereviewError'
    this.code = code
  }
}

const SETTLED_EXECUTION_STATUSES = new Set(['settled', 'prepared'])

/** A fix candidate is only reviewable after the executor round has really stopped. */
function settleGate(execution) {
  if (!execution) return { ok: false, reason: 'executor-not-settled' }
  if (execution.seats?.at(-1)?.status !== 'released') return { ok: false, reason: 'executor-not-settled' }
  if (!SETTLED_EXECUTION_STATUSES.has(execution.status)) return { ok: false, reason: 'executor-not-settled' }
  return { ok: true }
}

/** Flat lineup check plus the Host lineage check shared with startIndependentReview. */
async function reviewerIsQualified({ record, execution, targetSessionId, sessionController }) {
  const reviewer = record?.reviewer?.sessionId
  if (typeof reviewer !== 'string' || reviewer.trim() === '') return { ok: false, reason: 'reviewer-missing' }
  const lineageIds = new Set([
    targetSessionId,
    currentExecutorOf(record),
    record.executorSessionId,
    record.currentCandidate?.ownerSessionId,
    execution?.sessionId,
    execution?.originalSessionId,
    ...(execution?.sessions ?? []).map(entry => entry?.sessionId),
    ...(record.executorTransfers ?? []).flatMap(entry => [entry?.fromSessionId, entry?.toSessionId]),
  ].filter(Boolean))
  if (lineageIds.has(reviewer)) return { ok: false, reason: 'REVIEWER_NOT_INDEPENDENT' }
  // Widen the execution scene with every recorded executor identity so the
  // existing Host lineage check covers both old and current executors.
  const lineageExecution = {
    ...(execution ?? {}),
    worktreePath: execution?.worktreePath ?? record.worktreePath,
    sessions: [...lineageIds].map(sessionId => ({ sessionId })),
  }
  const formerReviewers = reviewerLineupOf(record)
    .filter(id => id !== reviewer)
    .map(sessionId => ({ sessionId, label: '历任审查者' }))
  try {
    // Check every old and current executor identity plus any former reviewers:
    // the active reviewer must stay independent from both ancestors and descendants.
    for (const executorId of lineageIds) {
      await assertReviewerIndependent({
        sessionController,
        executorSessionId: executorId,
        execution: lineageExecution,
        reviewer: { sessionId: reviewer },
        extraParties: formerReviewers,
      })
    }
  } catch (error) {
    return { ok: false, reason: error?.code ?? 'REVIEWER_LINEAGE_UNVERIFIED', detail: String(error?.message ?? error).slice(0, 500) }
  }
  return { ok: true, reviewer }
}

export function createReviewAutoRereview({
  reviewPool = null,
  reviewStore,
  executionStore,
  adjudicationStore = null,
  intakeStore = null,
  nativeServices = () => ({}),
  canAct = () => ({ allowed: true }),
  checkStageReady = null,
  deliver = null,
  exec = execFileAsync,
} = {}) {
  if (!reviewStore || typeof reviewStore.list !== 'function') throw new ReviewAutoRereviewError('REVIEW_STORE_REQUIRED', '自动复审需要审查台账。')
  if (!executionStore || typeof executionStore.getById !== 'function') throw new ReviewAutoRereviewError('EXECUTION_STORE_REQUIRED', '自动复审需要执行登记台账。')

  function authorizedIntake(record) {
    if (!intakeStore || typeof intakeStore.getTakeover !== 'function') return true
    const intake = intakeStore.getTakeover({ repoKey: record.repoKey, number: record.number })
    if (!intake) return 'intake-missing'
    if (intake.spaceId !== record.spaceId) return 'intake-space-mismatch'
    if (intake.startIntent?.requested !== true) return 'unauthorized'
    if (intake.issueState === 'CLOSED' || intake.scope?.state === 'cancelled' || intake.hold?.active === true || intake.queue?.hold) return 'cancelled-or-held'
    return true
  }

  function gate(record) {
    const act = canAct(record.spaceId)
    if (!act?.allowed) return { blocked: true, paused: act?.paused === true, reason: act?.reason ?? 'not-allowed' }
    const authorized = authorizedIntake(record)
    if (authorized !== true) return { blocked: true, paused: false, reason: authorized }
    const blockedByExecution = executionGate(executionStore.getById(record.executionId))
    return blockedByExecution.blocked ? { ...blockedByExecution, skipped: true } : blockedByExecution
  }

  async function sendBriefing(reviewId, { signal } = {}) {
    return deliverReviewBriefing({
      reviewStore, adjudicationStore, reviewId, exec,
      deliver: async args => {
        const current = reviewStore.getById(args.reviewId ?? reviewId)
        const blocked = executionGate(executionStore.getById(current?.executionId))
        if (blocked.blocked) return { sessionId: args.sessionId, outcome: 'rejected', detail: blocked.reason }
        const act = canAct(args.spaceId)
        if (!act?.allowed) return { sessionId: args.sessionId, outcome: 'rejected', detail: act?.reason ?? 'not-allowed' }
        if (typeof deliver === 'function') return deliver(args)
        if (args.previousOutcome === 'unknown') {
          const proof = await probeRequest({ sessionController: nativeServices()?.sessionController, sessionId: args.sessionId, requestId: args.deliveryId, signal: AbortSignal.timeout(10_000) })
          if (proof.inLog || proof.inQueue) return { sessionId: args.sessionId, outcome: 'observed', detail: '原生会话日志已有本次复审简报回执。' }
          return { sessionId: args.sessionId, outcome: 'unknown', detail: '原生会话尚无可验证回执，保留投递记录供后续核对。' }
        }
        const sessionController = nativeServices()?.sessionController
        if (!sessionController || typeof sessionController.prompt !== 'function') return { sessionId: args.sessionId, outcome: 'rejected', detail: 'session-controller-unavailable' }
        try {
          const res = await sessionController.prompt({ requestId: args.deliveryId, sessionId: args.sessionId, mode: 'queue', content: [{ type: 'text', text: args.instruction }] }, signal ?? AbortSignal.timeout(120_000))
          if (res?.accepted === true) return { sessionId: args.sessionId, outcome: 'accepted', detail: null }
          return { sessionId: args.sessionId, outcome: 'rejected', detail: 'native sessionController.prompt returned accepted: false' }
        } catch (error) {
          return { sessionId: args.sessionId, outcome: 'unknown', detail: String(error?.message ?? error).slice(0, 500) }
        }
      },
    })
  }

  async function deliverAdvanced(record, { signal } = {}) {
    const { commit, round } = record.currentCandidate
    const blocked = gate(record)
    if (blocked.blocked) return { reviewId: record.id, outcome: blocked.skipped ? 'skipped' : blocked.paused ? 'paused' : 'refused', round, candidateCommit: commit, reason: blocked.reason }
    const execution = executionStore.getById(record.executionId) ?? null
    const settled = settleGate(execution)
    if (!settled.ok) return { reviewId: record.id, outcome: 'skipped', reason: settled.reason, round, candidateCommit: commit }
    const qualified = await reviewerIsQualified({
      record, execution, targetSessionId: currentExecutorOf(record),
      sessionController: nativeServices()?.sessionController,
    })
    if (!qualified.ok) return { reviewId: record.id, outcome: 'refused', round, candidateCommit: commit, reason: qualified.reason, detail: qualified.detail ?? null }
    let receipt
    try {
      receipt = await sendBriefing(record.id, { signal })
    } catch (error) {
      return { reviewId: record.id, outcome: 'advanced-unsent', advanced: true, round, candidateCommit: commit, reason: error?.code ?? 'briefing-failed', detail: String(error?.message ?? error).slice(0, 500) }
    }
    const confirmed = receipt?.outcome === 'accepted' || receipt?.outcome === 'observed'
    return {
      reviewId: record.id, outcome: confirmed ? 'delivered' : 'briefing-' + receipt?.outcome,
      advanced: false, round, candidateCommit: commit, targetSessionId: record.reviewer.sessionId,
      briefing: receipt, reason: confirmed ? null : 'briefing-' + receipt?.outcome,
    }
  }

  async function attempt(reviewId, { signal, admitted = false, expectedCommit = null } = {}) {
    const record = reviewStore.getById(reviewId)
    if (!record) return { reviewId, outcome: 'skipped', reason: 'review-missing' }
    if (record.status === 'in-review' && record.currentCandidate.round > 1) return deliverAdvanced(record, { signal })
    if (record.status === 'adjudication-required') return { reviewId, outcome: 'stopped', reason: 'adjudication-required', round: record.currentCandidate.round }
    if (record.status !== 'fix-requested') return { reviewId, outcome: 'skipped', reason: 'status-' + record.status, round: record.currentCandidate.round }
    const latest = record.rounds.at(-1)
    if (!latest || latest.verdict !== 'fail') return { reviewId, outcome: 'skipped', reason: 'no-failing-round' }
    if (record.rounds.length >= MAX_REVIEW_ROUNDS) return { reviewId, outcome: 'stopped', reason: 'rounds-exhausted', round: latest.round }
    if (!latest.fixRequest) return { reviewId, outcome: 'skipped', reason: 'fix-not-delivered', round: latest.round }
    const blocked = gate(record)
    if (blocked.blocked) return { reviewId, outcome: blocked.skipped ? 'skipped' : blocked.paused ? 'paused' : 'refused', reason: blocked.reason, round: latest.round }
    const stageGate = typeof checkStageReady === 'function' ? checkStageReady({ issueKey: record.issueKey, spaceId: record.spaceId, stage: 'review' }) : null
    if (stageGate && stageGate.ready === false) return { reviewId, outcome: 'deferred', reason: 'REQUIRED_ACCEPTANCE_PENDING', stageReadiness: stageGate, round: latest.round }

    let candidate
    try {
      candidate = await readCandidate({ exec, worktreePath: record.worktreePath })
    } catch (error) {
      return { reviewId, outcome: 'refused', reason: error?.code ?? 'candidate-unreadable', detail: String(error?.message ?? error).slice(0, 300), round: latest.round }
    }
    if (candidate.dirty !== '') return { reviewId, outcome: 'skipped', reason: 'worktree-dirty', round: latest.round, candidateCommit: candidate.head }
    if (candidate.branch !== record.branch) return { reviewId, outcome: 'refused', reason: 'branch-mismatch', round: latest.round, candidateCommit: candidate.head }
    if (candidate.head === latest.candidateCommit) return { reviewId, outcome: 'skipped', reason: 'no-new-commit', round: latest.round, candidateCommit: candidate.head }
    if (record.rounds.some(item => item.candidateCommit === candidate.head)) return { reviewId, outcome: 'refused', reason: 'candidate-reused', round: latest.round, candidateCommit: candidate.head }
    try {
      await assertDescendsFromBase({ exec, worktreePath: candidate.path, baseCommit: latest.candidateCommit, head: candidate.head })
    } catch (error) {
      const reason = error?.code === 'CANDIDATE_BASE_MISMATCH' ? 'candidate-not-descendant' : (error?.code ?? 'candidate-not-descendant')
      return { reviewId, outcome: 'refused', reason, detail: String(error?.message ?? error).slice(0, 300), round: latest.round, candidateCommit: candidate.head }
    }
    const settledBefore = settleGate(executionStore.getById(record.executionId))
    if (!settledBefore.ok) return { reviewId, outcome: 'skipped', reason: settledBefore.reason, round: latest.round, candidateCommit: candidate.head }

    let resolved
    try {
      resolved = resolveReviewExecutor({ reviewStore, executionStore, record })
    } catch (error) {
      return { reviewId, outcome: 'refused', reason: error?.code ?? 'executor-unverified', detail: String(error?.message ?? error).slice(0, 300), round: latest.round, candidateCommit: candidate.head }
    }
    const qualified = await reviewerIsQualified({
      record: resolved.record, execution: resolved.execution, targetSessionId: resolved.targetSessionId,
      sessionController: nativeServices()?.sessionController,
    })
    if (!qualified.ok) return { reviewId, outcome: 'refused', reason: qualified.reason, detail: qualified.detail ?? null, round: latest.round, candidateCommit: candidate.head }
    const recheck = gate(resolved.record)
    if (recheck.blocked) return { reviewId, outcome: recheck.skipped ? 'skipped' : recheck.paused ? 'paused' : 'refused', reason: recheck.reason, round: latest.round, candidateCommit: candidate.head }
    const stageRecheck = typeof checkStageReady === 'function' ? checkStageReady({ issueKey: resolved.record.issueKey, spaceId: resolved.record.spaceId, stage: 'review' }) : null
    if (stageRecheck && stageRecheck.ready === false) return { reviewId, outcome: 'deferred', reason: 'REQUIRED_ACCEPTANCE_PENDING', stageReadiness: stageRecheck, round: latest.round, candidateCommit: candidate.head }
    const settledAfter = settleGate(executionStore.getById(record.executionId))
    if (!settledAfter.ok) return { reviewId, outcome: 'skipped', reason: settledAfter.reason, round: latest.round, candidateCommit: candidate.head }

    if (expectedCommit && candidate.head !== expectedCommit) return { reviewId, outcome: 'refused', reason: 'candidate-changed' }
    if (reviewPool && !admitted) {
      const { entry } = await reviewPool.submit({
        kind: 're-review', workKey: 'review:' + record.issueKey, spaceId: record.spaceId,
        payload: { reviewId, automaticRepair: true, candidateCommit: candidate.head, round: latest.round },
      })
      return entry.startReceipt?.result ?? { reviewId, outcome: entry.status, reason: entry.error }
    }
    let advanced
    try {
      advanced = await resubmitForReview({
        reviewStore, reviewId: record.id, exec, executionStore, actorSessionId: resolved.targetSessionId,
        requireNewCommitFrom: latest.candidateCommit, rejectCandidateReuse: true,
      })
    } catch (error) {
      const duplicate = ['REVIEW_NOT_AWAITING_FIX', 'CANDIDATE_UNCHANGED', 'CANDIDATE_REUSED'].includes(error?.code)
      return { reviewId, outcome: duplicate ? 'duplicate' : 'refused', reason: error?.code ?? 'resubmit-failed', detail: String(error?.message ?? error).slice(0, 300), round: latest.round, candidateCommit: candidate.head }
    }
    const next = advanced.record
    const nextRound = next.currentCandidate.round
    let receipt
    try {
      receipt = await sendBriefing(next.id, { signal })
    } catch (error) {
      return {
        reviewId: next.id, outcome: 'advanced-unsent', advanced: true, round: nextRound,
        previousCandidate: latest.candidateCommit, candidateCommit: next.currentCandidate.commit,
        targetSessionId: next.reviewer.sessionId, reason: error?.code ?? 'briefing-failed', detail: String(error?.message ?? error).slice(0, 500),
      }
    }
    const confirmed = receipt?.outcome === 'accepted' || receipt?.outcome === 'observed'
    return {
      reviewId: next.id, outcome: confirmed ? 'advanced' : 'advanced-unconfirmed', advanced: true, round: nextRound,
      previousCandidate: latest.candidateCommit, candidateCommit: next.currentCandidate.commit,
      executorSessionId: resolved.targetSessionId, candidateOwner: candidateOwnerOf(next),
      targetSessionId: next.reviewer.sessionId, briefing: receipt,
      reason: confirmed ? null : 'briefing-' + receipt?.outcome,
    }
  }

  /** Drain all reviews waiting for a committed fix or a retried re-review briefing. Repeated calls are idempotent. */
  async function processPending({ reviewId = null, executionId = null, signal } = {}) {
    const records = (reviewId !== null ? [reviewStore.getById(reviewId)].filter(Boolean) : reviewStore.list())
      .filter(item => executionId === null || item.executionId === executionId)
    const results = []
    for (const original of records) {
      if (!(original.status === 'fix-requested' || original.status === 'adjudication-required' || (original.status === 'in-review' && original.currentCandidate.round > 1))) continue
      if (original.status === 'in-review' && original.currentCandidate.round > 1) {
        const deliveryId = reviewBriefingDeliveryId(original.id, original.currentCandidate.round, original.currentCandidate.commit, original.reviewerTransfers?.length ?? 0)
        const previous = original.briefings?.findLast(item => item.deliveryId === deliveryId)
        if (previous?.outcome === 'accepted' || previous?.outcome === 'observed') {
          results.push({ reviewId: original.id, outcome: 'duplicate', reason: 'briefing-settled', round: original.currentCandidate.round, candidateCommit: original.currentCandidate.commit })
          continue
        }
      }
      try {
        results.push(await attempt(original.id, { signal }))
      } catch (error) {
        results.push({ reviewId: original.id, outcome: 'error', reason: error?.code ?? 'unexpected', detail: String(error?.message ?? error).slice(0, 500) })
      }
    }
    const advanced = results.filter(item => item.advanced === true)
    const delivered = results.filter(item => item.outcome === 'advanced' || item.outcome === 'delivered')
    return { checked: results.length, results, advanced, delivered }
  }

  return { attempt, processPending, briefingDeliveryId: reviewBriefingDeliveryId }
}
