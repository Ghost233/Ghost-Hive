// Automatic review-fix return (Hive #184 M4 / #135).
//
// A reviewer only submits the failing verdict; this service resolves the
// CURRENT valid executor from the execution record (including a formal
// handoff), queues the round when development capacity is unavailable, and
// sends one stable native delivery when a seat is available. Each review round
// keeps its own autoFix ledger: queued -> sent / received (native user/message) ->
// started (first assistant/tool event after receipt). Repeated requests for the
// same round never start a second delivery; paused, exhausted, rejected or
// unknown receipt states are never blindly pushed again.
import { buildFixInstruction, resolveReviewExecutor } from '../review.js'
import { readSessionEvents, summarizeDelivery, deliverReviewFix, executionGate } from '../execution.js'

export class ReviewAutoFixError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ReviewAutoFixError'
    this.code = code
  }
}

function errorOf(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

const HANDLING_EVENT_TYPES = new Set(['assistant/message', 'tool/call', 'turn/start'])

function eventTime(event, now) {
  if (typeof event?.time === 'string' && event.time !== '') return event.time
  return now()
}

export function reviewAutoFixDeliveryId(reviewId, roundNumber) {
  return 'hive-review-fix-' + reviewId + '-' + roundNumber
}

export function createReviewAutoFix({
  reviewStore,
  executionStore,
  intakeStore = null,
  nativeServices = () => ({}),
  canAct = () => ({ allowed: true }),
  capacity = () => ({ allowed: true }),
  acquireSeat = null,
  onDelivered = null,
  sessionReuse = null,
  now = () => new Date().toISOString(),
} = {}) {
  if (!reviewStore || typeof reviewStore.list !== 'function') throw new ReviewAutoFixError('REVIEW_STORE_REQUIRED', '自动送修需要审查台账。')
  if (!executionStore || typeof executionStore.getById !== 'function') throw new ReviewAutoFixError('EXECUTION_STORE_REQUIRED', '自动送修需要执行登记台账。')

  /** Resolve the CURRENT executor from execution lineage; record one formal handoff when it changed. */
  function resolveTarget(record) {
    return resolveReviewExecutor({ reviewStore, executionStore, record })
  }

  function authorizedIntake(record) {
    if (!intakeStore || typeof intakeStore.getTakeover !== 'function') return true
    const intake = intakeStore.getTakeover({ repoKey: record.repoKey, number: record.number })
    if (!intake) return 'intake-missing'
    if (intake.spaceId !== record.spaceId) return 'intake-space-mismatch'
    if (intake.startIntent?.requested !== true) return 'unauthorized'
    if (intake.issueState === 'CLOSED' || intake.scope?.state === 'cancelled' || intake.hold?.active === true || intake.queue?.hold) return 'cancelled-or-held'
    return true
  }

  function latestRound(record, roundNumber) {
    return record.rounds.find(item => item.round === roundNumber) ?? null
  }

  function patchAutoFix(reviewId, roundNumber, patch) {
    return reviewStore.updateAutoFix(reviewId, roundNumber, patch).autoFix
  }

  function releaseAcquiredSeat(executionId, deliveryId, reason, evidence = null) {
    try {
      const current = executionStore.getById(executionId)
      const seat = current?.seats?.at(-1)
      if (seat?.status !== 'held') return
      if (seat.deliveryId !== null && seat.deliveryId !== deliveryId) return
      executionStore.releaseSeat(executionId, { reason, evidence })
    } catch { /* the seat may already have been settled/released */ }
  }

  /** One queued round attempts exactly one seat acquisition and at most one native delivery. */
  async function attempt(reviewId, roundNumber, { signal } = {}) {
    let record = reviewStore.getById(reviewId)
    if (!record) return { reviewId, round: roundNumber, skipped: true, reason: 'review-missing' }
    let round = latestRound(record, roundNumber)
    if (!round?.autoFix) return { reviewId, round: roundNumber, skipped: true, reason: 'no-auto-fix' }
    if (round.autoFix.status !== 'queued') return { reviewId, round: roundNumber, skipped: true, sent: false, status: round.autoFix.status, autoFix: round.autoFix }
    const { deliveryId } = round.autoFix

    const act = canAct(record.spaceId)
    if (!act?.allowed) {
      const paused = act?.paused === true
      const autoFix = patchAutoFix(reviewId, roundNumber, paused ? { reason: act.reason ?? 'paused' } : { status: 'stopped', reason: act.reason ?? 'not-allowed' })
      return { reviewId, round: roundNumber, queued: paused, stopped: !paused, sent: false, reason: autoFix.reason, autoFix }
    }
    const authorized = authorizedIntake(record)
    if (authorized !== true) {
      const autoFix = patchAutoFix(reviewId, roundNumber, { status: 'stopped', reason: authorized })
      return { reviewId, round: roundNumber, stopped: true, sent: false, reason: authorized, autoFix }
    }

    let resolved
    try {
      resolved = resolveTarget(record)
    } catch (error) {
      const autoFix = patchAutoFix(reviewId, roundNumber, { status: 'stopped', reason: error.code ?? 'executor-unverified' })
      return { reviewId, round: roundNumber, stopped: true, sent: false, reason: autoFix.reason, autoFix }
    }
    record = resolved.record
    round = latestRound(record, roundNumber)
    let targetSessionId = resolved.targetSessionId
    if (round.autoFix.targetSessionId !== targetSessionId) {
      patchAutoFix(reviewId, roundNumber, { targetSessionId })
      round = latestRound(reviewStore.getById(reviewId), roundNumber)
    }
    let execution = resolved.execution
    const gate = executionGate(execution)
    if (gate.blocked) {
      const autoFix = patchAutoFix(reviewId, roundNumber, { status: 'stopped', reason: gate.reason })
      return { reviewId, round: roundNumber, stopped: true, sent: false, reason: gate.reason, autoFix }
    }
    const heldSeat = execution.seats.at(-1)
    if (heldSeat?.status === 'held') {
      if (heldSeat.deliveryId === deliveryId) {
        return { reviewId, round: roundNumber, skipped: true, sent: false, reason: 'delivery-already-bound', autoFix: round.autoFix }
      }
      const autoFix = patchAutoFix(reviewId, roundNumber, { reason: 'seat-held' })
      return { reviewId, round: roundNumber, queued: true, reason: 'seat-held', sent: false, autoFix }
    }
    if (heldSeat?.status !== 'released') {
      const autoFix = patchAutoFix(reviewId, roundNumber, { reason: 'seat-not-released' })
      return { reviewId, round: roundNumber, queued: true, reason: 'seat-not-released', sent: false, autoFix }
    }

    const room = capacity(record)
    if (!room?.allowed) {
      const autoFix = patchAutoFix(reviewId, roundNumber, { reason: room.reason ?? 'capacity' })
      return { reviewId, round: roundNumber, queued: true, reason: autoFix.reason, sent: false, autoFix }
    }
    // #224 before taking A's repair seat, ensure the shared native session is
    // either already back in A or waiting for B's safe handoff. Unsafe scenes
    // open a suitable new session for A while B's result stays untouched.
    let repairReuseVerify = null
    let acquired = null
    if (typeof sessionReuse === 'function') {
      let plan
      try {
        // prepareRepairReuse acquires A's seat inside its per-session mutex for
        // continue/switch paths; fallback (new session) still acquires below.
        plan = await sessionReuse({
          review: record, round, targetSessionId, execution: executionStore.getById(record.executionId), deliveryId,
          acquireSeat: typeof acquireSeat === 'function'
            ? () => acquireSeat({ review: record, round, execution: executionStore.getById(record.executionId), targetSessionId, deliveryId })
            : null,
        })
      } catch (error) {
        const reason = 'session-reuse-failed:' + String(error?.code ?? error?.message ?? error).slice(0, 180)
        const autoFix = patchAutoFix(reviewId, roundNumber, { reason })
        return { reviewId, round: roundNumber, queued: true, reason, sent: false, autoFix }
      }
      if (plan?.acquired?.granted) acquired = plan.acquired
      if (plan?.action === 'wait') {
        if (acquired) releaseAcquiredSeat(record.executionId, deliveryId, 'review-fix-session-unavailable', { deliveryId, reason: plan.reason ?? null })
        const reason = plan.reason ?? 'session-busy'
        const stopped = plan.denied === true && plan.retryable !== true && plan.paused !== true
        const autoFix = patchAutoFix(reviewId, roundNumber, stopped ? { status: 'stopped', reason } : { reason })
        return { reviewId, round: roundNumber, queued: !stopped, stopped, reason, sent: false, autoFix }
      }
      if (plan?.action === 'fallback') {
        try {
          const refreshed = resolveTarget(reviewStore.getById(reviewId))
          record = refreshed.record
          round = latestRound(record, roundNumber)
          targetSessionId = refreshed.targetSessionId
          execution = refreshed.execution
          patchAutoFix(reviewId, roundNumber, { targetSessionId })
        } catch (error) {
          if (acquired) releaseAcquiredSeat(record.executionId, deliveryId, 'review-fix-fallback-unverified', { deliveryId })
          const reason = error.code ?? 'session-fallback-unverified'
          const autoFix = patchAutoFix(reviewId, roundNumber, { status: 'stopped', reason })
          return { reviewId, round: roundNumber, stopped: true, reason, sent: false, autoFix }
        }
      } else if (plan?.action === 'continue' || plan?.action === 'switched') {
        if (typeof plan.verify === 'function') repairReuseVerify = plan.verify
        if (plan.sessionId !== targetSessionId) {
          if (acquired) releaseAcquiredSeat(record.executionId, deliveryId, 'review-fix-target-mismatch', { deliveryId })
          const autoFix = patchAutoFix(reviewId, roundNumber, { status: 'stopped', reason: 'session-reuse-target-mismatch' })
          return { reviewId, round: roundNumber, stopped: true, reason: 'session-reuse-target-mismatch', sent: false, autoFix }
        }
      }
    }
    if (!acquired) {
      if (typeof acquireSeat !== 'function') {
        const autoFix = patchAutoFix(reviewId, roundNumber, { status: 'stopped', reason: 'seat-acquisition-unavailable' })
        return { reviewId, round: roundNumber, stopped: true, reason: autoFix.reason, sent: false, autoFix }
      }
      try {
        acquired = await acquireSeat({ review: record, round, execution: executionStore.getById(record.executionId) ?? execution, targetSessionId, deliveryId })
      } catch (error) {
        const autoFix = patchAutoFix(reviewId, roundNumber, { status: 'stopped', reason: error.code ?? 'seat-acquisition-failed' })
        return { reviewId, round: roundNumber, stopped: true, reason: autoFix.reason, sent: false, autoFix }
      }
      if (!acquired?.granted) {
        const paused = acquired?.paused === true
        const retryable = paused || acquired?.retryable === true
        const autoFix = patchAutoFix(reviewId, roundNumber, retryable ? { reason: acquired.reason ?? 'paused' } : { status: 'stopped', reason: acquired?.reason ?? 'seat-denied' })
        return { reviewId, round: roundNumber, queued: retryable, stopped: !retryable, reason: autoFix.reason, sent: false, autoFix }
      }
    }

    let seatAcquired = true
    try {
      record = reviewStore.getById(reviewId)
      round = latestRound(record, roundNumber)
      targetSessionId = round.autoFix.targetSessionId
      const instruction = buildFixInstruction(record, round, { execution: executionStore.getById(record.executionId) })
      const sessionController = nativeServices()?.sessionController
      if (!sessionController || typeof sessionController.prompt !== 'function') throw errorOf('SESSION_CONTROLLER_UNAVAILABLE', '原生会话服务不可用，未发送修复。')
      const actual = await deliverReviewFix({
        executionStore,
        executionId: record.executionId,
        deliveryId,
        sessionId: targetSessionId,
        instruction,
        sessionController,
        signal: signal ?? AbortSignal.timeout(120_000),
        beforeWrite: async () => {
          if (repairReuseVerify && !(await repairReuseVerify())) return { proceed: false, reason: 'session-reuse-unsafe', paused: false }
          const nowAct = canAct(record.spaceId)
          if (!nowAct?.allowed) return { proceed: false, reason: nowAct?.reason ?? 'not-allowed', paused: nowAct?.paused === true }
          const authorizedNow = authorizedIntake(reviewStore.getById(reviewId))
          if (authorizedNow !== true) return { proceed: false, reason: authorizedNow, paused: false }
          const currentExecution = executionStore.getById(record.executionId)
          if (!currentExecution || currentExecution.sessionId !== targetSessionId) return { proceed: false, reason: 'executor-changed', paused: false }
          return { proceed: true }
        },
      })
      const outcome = actual.outcome
      if (outcome === 'accepted' || outcome === 'observed') {
        reviewStore.recordFixAttempt(reviewId, { deliveryId, sessionId: targetSessionId, outcome: outcome === 'observed' ? 'observed' : 'accepted' })
        const autoFix = patchAutoFix(reviewId, roundNumber, { status: 'sent', receipt: outcome === 'observed' ? 'observed' : 'accepted', sentAt: now(), reason: null })
        if (typeof onDelivered === 'function') {
          try { await onDelivered({ sessionId: targetSessionId, executionId: record.executionId, reviewId, round: roundNumber, repoKey: record.repoKey, number: record.number }) } catch { /* settle listener is best-effort */ }
        }
        const synced = await sync({ reviewId, signal }).catch(() => null)
        return { reviewId, round: roundNumber, sent: true, autoFix: synced?.autoFixes?.find(item => item.round === roundNumber)?.autoFix ?? autoFix, outcome }
      }
      const detail = actual.record.deliveries.find(item => item.id === deliveryId)?.error ?? null
      const attemptedAt = now()
      if (outcome === 'unknown') {
        reviewStore.recordFixAttempt(reviewId, { deliveryId, sessionId: targetSessionId, outcome: 'unknown', detail: typeof detail === 'string' ? detail.slice(0, 1000) : null })
        const autoFix = patchAutoFix(reviewId, roundNumber, { status: 'unknown', receipt: 'unknown', sentAt: attemptedAt, reason: 'delivery-unknown' })
        seatAcquired = false // unknown keeps the held seat for verification, exactly like normal dispatch
        // Register the session with the capacity settle observer even though receipt is
        // unknown. This only watches native events for later reconcile; it NEVER resends.
        if (typeof onDelivered === 'function') {
          try { await onDelivered({ sessionId: targetSessionId, executionId: record.executionId, reviewId, round: roundNumber, repoKey: record.repoKey, number: record.number, receipt: 'unknown' }) } catch { /* settle listener is best-effort */ }
        }
        return { reviewId, round: roundNumber, sent: false, unknown: true, reason: 'delivery-unknown', autoFix }
      }
      reviewStore.recordFixAttempt(reviewId, { deliveryId, sessionId: targetSessionId, outcome: 'rejected', detail: typeof detail === 'string' ? detail.slice(0, 1000) : null })
      const autoFix = patchAutoFix(reviewId, roundNumber, { status: 'rejected', receipt: 'rejected', sentAt: attemptedAt, reason: 'delivery-rejected' })
      releaseAcquiredSeat(record.executionId, deliveryId, 'review-fix-rejected', { deliveryId })
      seatAcquired = false
      return { reviewId, round: roundNumber, sent: false, rejected: true, reason: 'delivery-rejected', autoFix }
    } catch (error) {
      const blocked = error?.code === 'REVIEW_FIX_BLOCKED' ? (error.blocked ?? {}) : null
      if (seatAcquired) releaseAcquiredSeat(record.executionId, deliveryId, 'review-fix-precheck-cancelled', { deliveryId, reason: error?.code ?? String(error?.message ?? error).slice(0, 200) })
      const rawReason = blocked?.reason ?? error?.code ?? 'delivery-failed'
      const reason = rawReason === 'EXECUTOR_CHANGED' ? 'executor-changed' : rawReason
      // These pre-write verdicts prove that no delivery was appended or sent.
      // A late handoff or an invalidated reuse check must not stop the round
      // forever: release the unbound seat and leave it queued so the next drain
      // re-resolves the current executor, permissions, capacity and reuse again.
      const unsentRace = blocked
        ? blocked.reason === 'executor-changed' || blocked.reason === 'session-reuse-unsafe'
        : error?.code === 'EXECUTOR_CHANGED' || error?.code === 'REVIEW_FIX_STATE_CHANGED'
      const retryable = unsentRace || blocked?.paused === true
      let autoFix
      try {
        autoFix = patchAutoFix(reviewId, roundNumber, retryable ? { reason } : { status: 'stopped', reason })
      } catch {
        const current = reviewStore.getById(reviewId)
        autoFix = latestRound(current, roundNumber)?.autoFix ?? null
      }
      return { reviewId, round: roundNumber, sent: false, queued: retryable, stopped: !retryable, reason, autoFix }
    }
  }

  /** Triggered once after a failing review round; the same round is never started twice. */
  async function trigger({ reviewId, roundNumber = null, signal } = {}) {
    const record = reviewStore.getById(reviewId)
    if (!record) throw new ReviewAutoFixError('REVIEW_NOT_FOUND', '审查登记不存在：' + reviewId)
    const latest = record.rounds.at(-1)
    if (!latest) throw new ReviewAutoFixError('REVIEW_ROUND_MISSING', '没有已登记的审查轮次。')
    if (roundNumber !== null && roundNumber !== latest.round) return { triggered: false, stale: true, reason: 'not-latest-round', record }
    const round = latest
    if (round.autoFix) return { triggered: false, duplicate: true, sent: false, autoFix: round.autoFix, record }
    const deliveryId = reviewAutoFixDeliveryId(record.id, round.round)
    if (round.fixRequest) {
      return { triggered: false, duplicate: true, sent: false, fixRequest: round.fixRequest, autoFix: round.autoFix ?? null, record }
    }
    if (record.status !== 'fix-requested' || round.verdict !== 'fail') {
      const targetSessionId = record.activeExecutorSessionId ?? record.executorSessionId
      const started = reviewStore.beginAutoFix(record.id, round.round, { deliveryId, targetSessionId, status: 'stopped', reason: record.status === 'adjudication-required' ? 'rounds-exhausted' : 'status-' + record.status })
      return { triggered: false, stopped: true, sent: false, reason: started.autoFix.reason, autoFix: started.autoFix, record: started.record }
    }
    // Resolve/record a formal handoff BEFORE creating the round's auto-fix target.
    let resolved
    try {
      resolved = resolveTarget(record)
    } catch (error) {
      const targetSessionId = record.activeExecutorSessionId ?? record.executorSessionId
      const started = reviewStore.beginAutoFix(record.id, round.round, { deliveryId, targetSessionId, status: 'stopped', reason: error.code ?? 'executor-unverified' })
      return { triggered: false, stopped: true, sent: false, reason: started.autoFix.reason, autoFix: started.autoFix, record: started.record }
    }
    const started = reviewStore.beginAutoFix(resolved.record.id, round.round, { deliveryId, targetSessionId: resolved.targetSessionId, status: 'queued', queuedAt: now() })
    if (!started.created) return { triggered: false, duplicate: true, sent: false, autoFix: started.autoFix, record: started.record }
    const result = await attempt(record.id, round.round, { signal })
    const final = reviewStore.getById(record.id)
    return { triggered: true, ...result, record: final }
  }

  /** Drain queued rounds in queue order. Capacity is re-checked per round; one free seat serves one round. */
  async function processQueue({ signal } = {}) {
    const queued = []
    for (const record of reviewStore.list()) {
      for (const round of record.rounds) {
        if (round.autoFix?.status === 'queued') queued.push({ reviewId: record.id, round: round.round, queuedAt: round.autoFix.queuedAt ?? '' })
      }
    }
    queued.sort((left, right) => left.queuedAt.localeCompare(right.queuedAt) || left.reviewId.localeCompare(right.reviewId) || left.round - right.round)
    const results = []
    for (const item of queued) {
      const result = await attempt(item.reviewId, item.round, { signal })
      results.push(result)
    }
    return { processed: queued.length, results }
  }

  /** Reconcile sent/unknown rounds with the native log: receipt evidence, then start-of-handling evidence. */
  async function sync({ reviewId = null, executionId = null, signal } = {}) {
    const records = reviewId !== null ? [reviewStore.getById(reviewId)].filter(Boolean) : reviewStore.list()
    const autoFixes = []
    for (const original of records) {
      if (executionId !== null && original.executionId !== executionId) continue
      for (const originalRound of original.rounds) {
        const af = originalRound.autoFix
        if (!af || !['sent', 'unknown', 'received', 'started'].includes(af.status)) continue
        const sessionController = nativeServices()?.sessionController
        if (!sessionController || typeof sessionController.events !== 'function') continue
        let events
        try {
          events = await readSessionEvents(sessionController, af.targetSessionId, signal ?? AbortSignal.timeout(15_000))
        } catch { continue }
        const delivery = summarizeDelivery(events, af.deliveryId)
        if (!delivery) continue
        let current = reviewStore.getById(original.id)
        let round = latestRound(current, originalRound.round)
        const patch = {}
        if (!round.autoFix.receivedAt) {
          const userEvent = events.find(event => event.seq === delivery.userSeq)
          patch.receivedAt = eventTime(userEvent, now)
          patch.userSeq = delivery.userSeq
          patch.turn = delivery.turn
          patch.receipt = round.autoFix.receipt === 'accepted' || round.autoFix.receipt === 'observed' ? round.autoFix.receipt : 'observed'
          patch.reason = null
        }
        if (!round.autoFix.startedAt) {
          const handling = events.find(event => event.seq > delivery.userSeq && HANDLING_EVENT_TYPES.has(event.type))
          if (handling) {
            patch.startedAt = eventTime(handling, now)
            patch.startEvidence = { seq: handling.seq, type: handling.type, ...(handling.type === 'tool/call' && typeof handling.data?.name === 'string' ? { name: handling.data.name } : {}) }
          }
        }
        if (!round.fixRequest) {
          try { reviewStore.recordFixAttempt(current.id, { deliveryId: af.deliveryId, sessionId: round.autoFix.targetSessionId, outcome: 'observed' }) } catch { /* keep evidence update below */ }
          current = reviewStore.getById(original.id)
          round = latestRound(current, originalRound.round)
        }
        const status = round.autoFix.status === 'started' || round.autoFix.startedAt ? 'started' : (patch.startedAt ? 'started' : 'received')
        if (status === 'started' && !round.autoFix.receivedAt && !patch.receivedAt) patch.receivedAt = eventTime(events.find(event => event.seq === delivery.userSeq), now)
        patch.status = status
        const updated = reviewStore.updateAutoFix(current.id, originalRound.round, patch).autoFix
        autoFixes.push({ reviewId: current.id, round: originalRound.round, autoFix: updated })
      }
    }
    return { autoFixes }
  }

  return { trigger, attempt, processQueue, sync, resolveTarget, deliveryId: reviewAutoFixDeliveryId }
}
