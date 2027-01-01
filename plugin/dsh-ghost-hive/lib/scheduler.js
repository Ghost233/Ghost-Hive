// Internal single-Host capacity backfill for Ghost Hive (T20b).
// It is not a daemon and not a cross-process lock: each Host process keeps its
// own reservations, and the durable seat stays in the execution store. The
// caller supplies the one dispatch entry (dispatchIssueExecution) and the
// authorized ready queue is re-read from persisted intake records every tick.
import { collectReadyQueue, orderReadyQueue, partitionReadyQueue, spaceLifecycleHold, withPriorityClass } from './ready-queue.js'
import fs from 'node:fs'
import path from 'node:path'
import { heldFromExecutions, uniqueHeldLeases, hasUnknownDeliveryReceipt, normalizeCapacity, normalizeReviewCapacity, planCapacity, DEFAULT_CAPACITY, DEFAULT_REVIEW_CAPACITY } from './capacity.js'
import { modelLimitGateOf, modelLimitEvidenceOf, sharedModelLimitGate, sharedModelLimitStateOf, modelLimitSourceKeyOf } from './model-limits.js'
import { issueBatchStartAuthorization } from './batch-authorization.js'
import { isSummaryIntake } from './owner/convert.js'

export class SchedulerError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'SchedulerError'
    this.code = code
  }
}

// accepted/observed prove a round reached the native session; unknown only proves a
// prompt was recorded, so it prevents re-sending but must never mark a round
// finished nor lift a block.
const DELIVERED_DELIVERY = new Set(['accepted', 'observed'])
const RESEND_BLOCKING_DELIVERY = new Set(['accepted', 'observed', 'unknown'])

/** A recorded unknown outcome blocks automatic re-send without counting as done. */
export function recordHasDeliveredDelivery(record) {
  return Array.isArray(record?.deliveries) && record.deliveries.some(delivery => RESEND_BLOCKING_DELIVERY.has(delivery?.status))
}

/** unknown proves a prompt was recorded; it blocks re-send but never lifts a block. */
export function recordHasUnknownDelivery(record) {
  return hasUnknownDeliveryReceipt(record)
}

/** A round that demonstrably reached the native session is finished for automatic backfill. */
export function recordHasObservedDelivery(record) {
  return Array.isArray(record?.deliveries) && record.deliveries.some(delivery => DELIVERED_DELIVERY.has(delivery?.status))
}

// A latest released seat that followed a recorded delivery means the round ran and
// native settle returned the seat. The seat is back in the pool for the next order;
// this issue is not auto-dispatched again (no auto-resume).
export function releasesSeat(record) {
  if (record?.seats?.at(-1)?.status !== 'released') return false
  // A superseded round is not completion: the ticket may run again under the new requirement.
  if (latestRoundSuperseded(record)) return false
  return Array.isArray(record?.deliveries) && record.deliveries.length > 0
}

// rejected proves a prompt was refused; without a recorded delivery there is nothing
// to resume, so automatic re-send is blocked pending an explicit retry policy.
export function latestRoundSuperseded(record) {
  const seat = record?.seats?.at(-1)
  const delivery = (record?.deliveries ?? []).find(item => item.id === seat?.deliveryId) ?? record?.deliveries?.at(-1)
  return Boolean(delivery?.superseded)
}

// rejected proves a prompt was refused; without a recorded delivery there is nothing
// to resume, so automatic re-send is blocked pending an explicit retry policy.
export function hasRejectedDelivery(record) {
  return Array.isArray(record?.deliveries) && record.deliveries.some(delivery => delivery?.status === 'rejected')
}

// Only an undelivered first seat can reuse its provisional request key.
export function pendingFirstPrompt(record) {
  const seat = record?.seats?.at(-1)
  if (!record?.sessionId || record.deliveries?.length !== 0 || record.manualGate?.active || record.autoResendBlocked
    || seat?.status !== 'released' || seat.deliveryId !== null || !seat.evidence?.deliveryId) return null
  if (seat.releaseReason === 'native-session-precheck') return seat
  // v0.3.3 retained just the provisional key on a generic precheck veto.
  if (seat.releaseReason === 'manual-gate-latched-precheck' && Object.keys(seat.evidence).length === 1) return seat
  return null
}

function defaultDeliveryId({ entry, record, sequence }) {
  return 'hive-backfill-' + entry.number + '-' + ((record?.deliveries?.length ?? 0) + 1) + '-' + sequence
}

/**
 * Open one internal backfill entry for this Host.
 *
 * Every tick re-reads persisted intake and execution records, re-checks
 * authorization, excludes completed and in-flight issues, and reserves a seat
 * synchronously before any dispatch awaits. Concurrent ticks therefore cannot
 * both take the last seat.
 *
 * `deps` carries the native wiring so the entry stays production-ready without
 * becoming a daemon: syncExecution supplies the settle evidence and the
 * seat-released signal, and the caller surfaces it (e.g. an internal tool).
 */
export function openCapacityBackfill({
  intakeStore,
  executionStore,
  dispatch,
  deps = null,
  capacity = DEFAULT_CAPACITY,
  paused = false,
  resourcesOf = () => [],
  resourceConflict = null,
  resolveSpace = record => ({ id: record.spaceId, name: record.spaceName }),
  spaceLifecycle = () => 'active',
  isCompleted = recordHasObservedDelivery,
  nextDeliveryId = defaultDeliveryId,
  resumeOf = null,
  answerOf = null,
  now = () => Date.now(),
  verifiedProviders = null,
  confirmationOf = null,
  startAuthorizationOf = null,
  canRetryFetch = null,
  isBusinessCandidate = () => true,
  authorizationOf = null,
  admissionOf = null,
  participationsOf = null,
  isSessionWaiting = null,
  isExcludedSession = null,
  isParticipantHeld = null,
  precheck = null,
} = {}) {
  if (!intakeStore || typeof intakeStore.listTakeovers !== 'function') throw new SchedulerError('INTAKE_STORE_REQUIRED', '补位入口需要接管存储。')
  if (!executionStore || typeof executionStore.list !== 'function' || typeof executionStore.getByIssue !== 'function') throw new SchedulerError('EXECUTION_STORE_REQUIRED', '补位入口需要执行登记存储。')
  if (typeof dispatch !== 'function') throw new SchedulerError('DISPATCH_REQUIRED', '补位入口需要派发函数。')
  let limit = normalizeCapacity(capacity)
  let pausedFlag = paused === true
  const reservations = new Map()
  const inFlight = new Map()
  let sequence = 0

  // Q95 cross-task shared-source gate. The candidate's source identity comes
  // from its own registered evidence (native receipt provider attribution) or,
  // for a task that never ran, from the REGISTERED intake planned model —
  // never from names or body text. Aggregation only happens for the SAME SPACE
  // + a provider the caller verifies against the Host's CURRENT binding; an
  // unverifiable identity never gates other tasks. The skip output is generic
  // (provider route only): no other task's key, title or details leak, and
  // nothing crosses spaces.
  function sharedGateOf(record, execution) {
    const own = execution ? modelLimitEvidenceOf(execution) : null
    const provider = own?.provider
      ?? record?.startIntent?.model?.provider
      ?? record?.takeover?.model?.provider
      ?? null
    if (typeof provider !== 'string' || provider === '') return { gate: null, recoveredAt: null }
    if (typeof verifiedProviders === 'function' && !verifiedProviders(provider)) return { gate: null, recoveredAt: null }
    const records = executionStore.list()
    const gate = sharedModelLimitGate({ records, spaceId: record?.spaceId ?? null, provider, now: now() })
    const sourceState = sharedModelLimitStateOf(records).get(modelLimitSourceKeyOf(record?.spaceId ?? null, provider) ?? '')
    return { gate, recoveredAt: sourceState?.latestCompletion ?? null }
  }

  // #209: an answered inbox item is an explicit wake for ONE current ticket.
  // Its plan is built from the durable answer receipt and checked again before
  // any native write; these candidates come before ordinary work and never
  // include an unanswered ticket or another issue.
  function collectAnswerCandidates({ onlyDecisionId = null } = {}) {
    const candidates = []
    const skipped = []
    const plannedKeys = new Set()
    if (typeof answerOf !== 'function') return { candidates, skipped, plannedKeys }
    const records = intakeStore.listTakeovers()
    const byKey = new Map(records.filter(item => item?.repoKey && Number.isSafeInteger(item.number)).map(item => [item.repoKey + '#' + item.number, item]))
    for (const record of records) {
      if (!record?.repoKey || !Number.isSafeInteger(record.number)) continue
      const key = record.repoKey + '#' + record.number
      const ownerCancelled = Boolean(record.parentKey && byKey.get(record.parentKey)?.scope?.state === 'cancelled')
      const execution = executionStore.getByIssue(record.repoKey, record.number)
      const entry = { key, issueKey: key, spaceId: record.spaceId ?? null, spaceName: record.spaceName ?? null, repoKey: record.repoKey, number: record.number, title: record.title ?? null }
      let plan = null
      try { plan = answerOf(entry, record, execution) } catch { plan = null }
      if (!plan || (plan.action !== 'answer' && plan.action !== 'answer-waiting')) continue
      if (onlyDecisionId !== null && plan.decisionId !== onlyDecisionId) continue
      plannedKeys.add(key)
      if (plan.action === 'answer-waiting') { skipped.push({ key, issueKey: key, reason: plan.reason ?? 'answer-waiting' }); continue }
      if (inFlight.has(key)) { skipped.push({ key, issueKey: key, reason: 'dispatching' }); continue }
      if (record.startIntent?.requested !== true) { skipped.push({ key, issueKey: key, reason: 'unauthorized' }); continue }
      if (record.issueState === 'CLOSED' || record.scope?.state === 'cancelled' || ownerCancelled || isSummaryIntake(record) || record.hold?.active === true || record.queue?.hold) { skipped.push({ key, issueKey: key, reason: 'revoked-or-held' }); continue }
      const lifecycle = typeof spaceLifecycle === 'function' ? (spaceLifecycle(record.spaceId) ?? 'active') : 'active'
      if (lifecycle !== 'active') { skipped.push({ key, issueKey: key, reason: 'space-lifecycle', detail: spaceLifecycleHold(lifecycle) }); continue }
      candidates.push({ ...entry, ...(execution?.sessionId ? { sessionId: execution.sessionId } : {}), manualPriority: 0, unlockCount: 0, resume: true, startRequested: true, authorized: true, ready: true, dispatchable: true, resources: resourcesOf(entry), resumePlan: plan, answerPlan: plan })
    }
    return { candidates, skipped, plannedKeys }
  }

  // Candidate collection shared by reserve() and preview(): the authorized
  // ready queue re-read from persisted intake, minus held/completed/blocked
  // rounds and this process's in-flight dispatches. No side effects except
  // the durable unknown-delivery anti-resend mark (skipped when readOnly).
  function collectCandidates({ readOnly = false, answerOnlyDecisionId = null, answersOnly = false, preparationIssue = null } = {}) {
    // R3: paused ticks and previews are pure reads. Nothing in candidate
    // collection (anti-resend marks, wait reconciliation) may persist while the
    // scheduler is paused or when the caller asks for a read-only view.
    const readOnlyMode = readOnly === true || pausedFlag === true
    const records = intakeStore.listTakeovers()
    const byKey = new Map(records.map(record => [record.repoKey + '#' + record.number, record]))
    const answerSet = collectAnswerCandidates({ onlyDecisionId: answerOnlyDecisionId })
    const plannedAnswerKeys = answerSet.plannedKeys
    const candidates = []
    const executionOf = (repoKey, number) => executionStore.getByIssue(repoKey, number)
    const skipped = [...answerSet.skipped]
    const ordinaryEntries = answerOnlyDecisionId !== null || answersOnly ? [] : partitionReadyQueue(collectReadyQueue(records, { startAuthorizationOf, executionOf, preparationIssue, canRetryFetch }), { spaceLifecycle }).dispatchable
    for (const entry of ordinaryEntries) {
      if (plannedAnswerKeys.has(entry.key)) { skipped.push({ key: entry.key, issueKey: entry.key, reason: 'answer-pending' }); continue }
      const record = byKey.get(entry.key)
      if (!record) { skipped.push({ key: entry.key, issueKey: entry.key, reason: 'no-intake-record' }); continue }
      if (!isBusinessCandidate(record)) continue
      // #145: the optional gate applies only to records backed by a real
      // per-repository handoff plan. Its reader is pure in preview mode; a missing
      // or malformed confirmation fails closed for that scoped record only.
      let hold = null
      if (typeof confirmationOf === 'function') {
        try { hold = confirmationOf({ entry, record, records, executionStore, readOnly: readOnlyMode }) }
        catch (error) { hold = { applicable: true, allowed: false, reason: 'plan-confirmation', state: 'awaiting-verification', detail: String(error?.message ?? error) } }
      }
      const scoped = hold?.applicable === true
      const authorized = scoped ? hold.authorized === true : record.startIntent?.requested === true
      if (!authorized) { skipped.push({ key: entry.key, issueKey: entry.key, reason: 'unauthorized' }); continue }
      if (scoped && hold.allowed !== true) {
        skipped.push({ key: entry.key, issueKey: entry.key, reason: hold.reason ?? 'plan-confirmation', ...(hold.state ? { state: hold.state } : {}), ...(hold.detail ? { detail: hold.detail } : {}) })
        continue
      }
      if (inFlight.has(entry.key)) { skipped.push({ key: entry.key, issueKey: entry.key, reason: 'dispatching' }); continue }
      const execution = executionStore.getByIssue(entry.repoKey, entry.number)
      // #161 owner arrangement seam: only narrow hard holds (summary roll-up,
      // owner sequencing/hold and fresh-work rework throttle). Authorization,
      // native evidence, resume and capacity gates below stay authoritative.
      if (typeof admissionOf === 'function') {
        let admission = null
        try {
          admission = admissionOf({ entry, record, execution })
          if (admission && typeof admission.then === 'function') throw new Error('安排门禁必须同步返回结果')
          if (admission !== null && admission !== undefined && (typeof admission !== 'object' || !admission.reason)) throw new Error('安排门禁返回了无法核实的结果')
        } catch (error) {
          admission = { reason: 'arrangement-unverified', code: 'ARRANGEMENT_ADMISSION_FAILED', detail: `负责人安排门禁无法核实：${error?.message ?? error}；暂不派发（失败关闭）。` }
        }
        if (admission?.reason) {
          skipped.push({ key: entry.key, issueKey: entry.key, reason: admission.reason, ...(admission.code ? { code: admission.code } : {}), ...(admission.detail ? { detail: admission.detail } : {}), ...(admission.waitingFor ? { waitingFor: admission.waitingFor } : {}) })
          continue
        }
      }
      if (execution?.autoResendBlocked === true) { skipped.push({ key: entry.key, issueKey: entry.key, reason: 'blocked' }); continue }
      // unknown proves a prompt was recorded: it blocks re-send (durably) but must
      // never count as completed nor lift a block.
      if (recordHasUnknownDelivery(execution)) {
        // The durable anti-resend mark belongs to the real tick only: a
        // settings-page preview must stay strictly read-only.
        if (!readOnlyMode) {
          try { executionStore.update(execution.id, next => { next.autoResendBlocked = true }) } catch { /* read-only below still blocks this tick */ }
        }
        skipped.push({ key: entry.key, issueKey: entry.key, reason: 'blocked' })
        continue
      }
      // Completion is decided per-seat so anti-resend never returns a seat:
      //  - still-held (accepted/observed/unknown/pending) keeps occupying; not a candidate.
      //  - released after a delivered round returned the seat to the pool: this round
      //    is done, but the freed seat now serves the next waiting order.
      //  - rejected with no recorded delivery is an explicit failed attempt: it blocks
      //    automatic re-send pending an explicit retry decision (no silent loop).
      const latestSeat = execution?.seats?.at(-1)
      if (latestSeat?.status === 'held') { skipped.push({ key: entry.key, issueKey: entry.key, reason: 'held' }); continue }
      let resumePlan = null
      if (releasesSeat(execution)) {
        // T54b: a settled round whose durable evidence shows a model-service
        // failure gates the AUTOMATIC path by error class — backoff /
        // Retry-After / defer, or a stable aggregate skip until a human fixes
        // auth/config. User capacity, provider and cost settings are never
        // touched here; an explicit human dispatch bypasses this gate entirely.
        const source = sharedGateOf(record, execution)
        // The source view is more complete than one record's view (it covers every
        // task of the verified source and knows its recovery), so it decides first.
        if (source.gate !== null) {
          skipped.push({ key: entry.key, issueKey: entry.key, reason: source.gate.reason, detail: source.gate.detail, ...(source.gate.waitUntil ? { waitUntil: source.gate.waitUntil } : {}) })
          continue
        }
        const gate = modelLimitGateOf(execution, { now: now(), recoveredAt: source.recoveredAt })
        if (gate !== null) {
          skipped.push({ key: entry.key, issueKey: entry.key, reason: gate.reason, detail: gate.detail, ...(gate.waitUntil ? { waitUntil: gate.waitUntil } : {}) })
          continue
        }
        // A released round counts as completed by default (T20b). When a resume
        // screener is wired (T21), the settled record is re-examined from trusted
        // evidence: only a resumable plan re-enters the queue as a candidate, and
        // every other outcome keeps its own skip reason so completed /
        // waiting-dependency / waiting-decision / stopped / no-evidence stay
        // distinguishable. A screener throw never blocks the tick.
        let plan = null
        if (typeof resumeOf === 'function') {
          try { plan = resumeOf(entry, record, execution, { readOnly: readOnlyMode }) } catch { plan = null }
        }
        if (plan?.action === 'resume') {
          resumePlan = plan
        } else {
          skipped.push({ key: entry.key, issueKey: entry.key, reason: plan?.state ?? 'completed', ...(plan?.reason ? { detail: plan.reason } : {}) })
          continue
        }
      }
      if (!resumePlan) {
        if (record.startIntent?.revoked || record.cancelled || record.hold?.active || execution?.manualGate?.active) { skipped.push({ key: entry.key, issueKey: entry.key, reason: 'start-held' }); continue }
        if (hasRejectedDelivery(execution)) { skipped.push({ key: entry.key, issueKey: entry.key, reason: 'blocked' }); continue }
        // #104 start authorization: only NEW starts are gated (resume plans never
        // re-enter this branch). The callback is read-only: preview and reservation
        // must neither ask the user nor call the authorization model.
        if (typeof authorizationOf === 'function') {
          const decision = authorizationOf(record)
          if (!decision || decision.effect !== 'allow') {
            const reason = decision?.effect === 'deny' ? 'authorization-denied'
              : decision?.effect === 'confirm' ? 'authorization-confirmation-required' : 'authorization-pending'
            skipped.push({ key: entry.key, issueKey: entry.key, reason, detail: decision?.reason ?? 'not-evaluated' })
            continue
          }
        }
        // Q95: a never-run candidate of an exhausted shared source also waits;
        // an independently verified source proceeds normally. This never overrides
        // the Q91 stops above (auto-resend block, unknown receipts, held seats).
        const sharedNew = sharedGateOf(record, execution).gate
        if (sharedNew !== null) {
          skipped.push({ key: entry.key, issueKey: entry.key, reason: sharedNew.reason, detail: sharedNew.detail, ...(sharedNew.waitUntil ? { waitUntil: sharedNew.waitUntil } : {}) })
          continue
        }
      }
      // A verified in-process proof lets production worktree preparation and
      // resume dispatch re-check a separately authorized batch record without
      // rewriting its persisted intake. It is issued only for this exact candidate
      // object and its recheck reads the current handoff, confirmation and intake state.
      if (!readOnlyMode && scoped && authorized && hold?.allowed === true
        && typeof startAuthorizationOf === 'function' && typeof confirmationOf === 'function') {
        const planId = hold.planId ?? null
        const issueKey = entry.key
        const issued = issueBatchStartAuthorization(record, {
          planId,
          recheck() {
            const freshRecords = intakeStore.listTakeovers()
            const latest = freshRecords.find(item => item.id === record.id && item.spaceId === record.spaceId
              && item.repoKey === record.repoKey && item.number === record.number)
            if (!latest || latest.takeover?.state !== 'taken-over' || latest.issueState === 'CLOSED'
              || latest.scope?.state === 'cancelled' || isSummaryIntake(latest) || latest.hold?.active === true || latest.queue?.hold) return null
            if (latest.parentKey) {
              const owner = freshRecords.find(item => item && (item.repoKey + '#' + item.number) === latest.parentKey && (!item.spaceId || !latest.spaceId || item.spaceId === latest.spaceId))
              if (owner?.scope?.state === 'cancelled') return null
            }
            // Per-ticket handoff authority: a newer, disjoint batch in the same
            // space neither revokes nor replaces this ticket's handoff. A newer
            // batch that DOES include this ticket (same-ticket replacement) and a
            // same-plan re-registration that dropped it both fail the planId/key check.
            const persistedHandoff = typeof intakeStore.getPlanHandoff === 'function'
              ? intakeStore.getPlanHandoff({ spaceId: record.spaceId, issueKey })
              : null
            if (persistedHandoff !== null && persistedHandoff !== undefined) {
              const currentPlanId = persistedHandoff.planId ?? null
              if (planId !== null && currentPlanId !== planId) return null
              if (!Array.isArray(persistedHandoff.issueKeys) || !persistedHandoff.issueKeys.includes(issueKey)) return null
            } else if (planId !== null) return null
            // Actual item revocation/replacement on the ticket's own persisted plan.
            const ownItems = Array.isArray(latest.plan?.items) ? latest.plan.items.filter(item => item?.key === issueKey) : []
            const ownItem = [...ownItems].reverse().find(item => item?.included === true) ?? ownItems.at(-1)
            if ((ownItem && (ownItem.cancelled === true || ownItem.included === false)) || ownItems.at(-1)?.cancelled === true) return null
            if (startAuthorizationOf(latest) !== true) return null
            const freshHold = confirmationOf({ entry, record: latest, records: freshRecords, executionStore, readOnly: false })
            if (freshHold?.applicable !== true || freshHold.allowed !== true || freshHold.authorized !== true) return null
            const currentPlanId = freshHold.planId ?? null
            if (currentPlanId !== planId) return null
            return { ok: true, planId: currentPlanId }
          },
        })
        if (!issued) {
          skipped.push({ key: entry.key, issueKey, reason: 'unauthorized' })
          continue
        }
      }
      // Trusted execution evidence (an actual resumable plan / consumed-free
      // safeWait release) refines the lane before capacity picks candidates.
      const laneEntry = resumePlan
        ? withPriorityClass({
          ...entry,
          resume: true,
          rework: true,
          waitingRelease: entry.waitingRelease === true || Boolean(execution?.safeWait && execution.safeWait.active === false && execution.safeWait.resolvedAt && !execution.safeWait.consumedAt),
        })
        : entry
      const declaredResources = resourcesOf(entry)
      const hostConflict = typeof resourceConflict === 'function'
        ? resourceConflict({ entry, record, execution, resources: declaredResources })
        : null
      if (hostConflict) {
        skipped.push({ key: entry.key, issueKey: entry.key, reason: 'exclusive', detail: '独占资源 ' + hostConflict.resourceId + ' 已被空间 ' + hostConflict.holderSpaceId + '（' + hostConflict.holderIssueKey + '）占用' })
        continue
      }
      candidates.push({ ...laneEntry, resources: declaredResources, ...(resumePlan ? { resumePlan } : {}) })
    }
    // resumePlan enrichment above can move candidates into higher lanes; re-sort
    // with the same ordering function so planCapacity sees true lane precedence.
    return { records, byKey, candidates: [...answerSet.candidates, ...orderReadyQueue(candidates)], skipped }
  }

  function currentHeld() {
    const participations = typeof participationsOf === 'function' ? participationsOf() : []
    return [
      ...heldFromExecutions(executionStore.list(), { participations, isSessionWaiting, isExcludedSession, isParticipantHeld }),
      ...reservations.values(),
    ]
  }

  function reserve(options = {}) {
    const { byKey, candidates, skipped } = collectCandidates(options)
    // Occupancy always counts every real active session seat plus non-overlapping
    // reservations. Anti-resend (completed/blocked) never returns a seat; only a
    // native release or waiting/sleeping state does.
    const held = currentHeld()
    // Pause only stops NEW grants: the configured limit stays visible in the
    // snapshot and held seats keep running until their own lifecycle releases
    // them. planCapacity(0) therefore grants nothing while paused.
    const plan = planCapacity({ capacity: pausedFlag ? 0 : limit, held, candidates })
    // Preserve global ordering and capacity, but reserve only the ticket the user selected.
    if (options.preparationIssue !== undefined) {
      plan.granted = plan.granted.filter(entry => entry.issueKey === options.preparationIssue && !entry.resumePlan)
    }
    for (const entry of plan.granted) {
      reservations.set(entry.issueKey, {
        leaseId: 'reservation-' + entry.issueKey,
        slotId: entry.slot.slotId,
        issueKey: entry.issueKey,
        spaceId: entry.spaceId,
        ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
        resources: entry.resources ?? [],
      })
    }
    return { plan, byKey, skipped: [...skipped, ...plan.skipped] }
  }


  function snapshot() {
    const held = currentHeld()
    const unique = uniqueHeldLeases(held)
    return { capacity: limit, paused: pausedFlag, occupied: unique.size, free: Math.max(0, limit - unique.size), reservations: [...reservations.values()], inFlight: [...inFlight.keys()] }
  }

  /**
   * Reserve and launch synchronously; returns before any dispatch settles.
   * Every post-reservation preparation step is wrapped per item, so a throw in
   * nextDeliveryId/resolveSpace frees only that item's reservation; the narrow
   * cleanup runs only for items that actually entered native dispatch and never
   * releases seats that were already occupied by another process or record.
   */
  function start(options = {}) {
    const { plan, byKey, skipped: reserveSkipped } = reserve(options)
    const pending = []
    for (const entry of plan.granted) {
      let record, deliveryId, space
      // A resume candidate brings its own stable delivery key and prompt; every
      // other candidate gets the caller's default key.
      const resumePlan = entry.resumePlan ?? null
      try {
        record = byKey.get(entry.key)
        const pendingSeat = !resumePlan && pendingFirstPrompt(executionStore.getByIssue(record.repoKey, record.number))
        deliveryId = resumePlan?.deliveryId ?? pendingSeat?.evidence?.deliveryId ?? nextDeliveryId({ entry, record, sequence: sequence++ })
        space = resolveSpace(record)
      } catch (error) {
        reservations.delete(entry.issueKey)
        pending.push(Promise.resolve({ issueKey: entry.issueKey, deliveryId, ok: false, error: String(error?.message ?? error), prepared: false }))
        continue
      }
      const promise = (async () => {
        try {
          // Yield once, then re-read the PERSISTED space lifecycle immediately before
          // native dispatch begins: candidates reserved but not yet delivered are
          // stopped here (pause/archive/unbind included), releasing only this round's
          // reservation. Already-running sessions are untouched and still settle
          // natively.
          await Promise.resolve()
          const lifecycleNow = typeof spaceLifecycle === 'function' ? (spaceLifecycle(entry.spaceId) ?? 'active') : 'active'
          if (lifecycleNow !== 'active') {
            return { issueKey: entry.issueKey, deliveryId, ok: false, error: spaceLifecycleHold(lifecycleNow) ?? '空间生命周期已变更', prepared: false, stopped: 'space-lifecycle' }
          }
          const freshIntakes = intakeStore.listTakeovers()
          const latestIntake = freshIntakes.find(item => item && item.repoKey === entry.repoKey && item.number === entry.number && (!entry.spaceId || !item.spaceId || item.spaceId === entry.spaceId))
          const latestOwner = latestIntake?.parentKey
            ? freshIntakes.find(item => item && (item.repoKey + '#' + item.number) === latestIntake.parentKey && (!item.spaceId || !latestIntake.spaceId || item.spaceId === latestIntake.spaceId))
            : null
          if (latestIntake?.scope?.state === 'cancelled' || latestOwner?.scope?.state === 'cancelled') {
            return { issueKey: entry.issueKey, deliveryId, ok: false, error: '工单范围已取消，取消本轮派发', prepared: false, stopped: 'scope-cancelled' }
          }
          if (entry.resumePlan?.kind === 'answer' && (latestIntake?.issueState === 'CLOSED' || latestIntake?.hold?.active === true || latestIntake?.queue?.hold)) {
            return { issueKey: entry.issueKey, deliveryId, ok: false, error: '工单已关闭或暂缓，本轮未派发', prepared: false, stopped: 'revoked-or-held' }
          }
          const result = await dispatch({ entry, space, intake: record, slot: entry.slot, deliveryId, resume: resumePlan, instruction: resumePlan?.instruction ?? null })
          const deliveries = Array.isArray(result?.deliveries) ? result.deliveries : []
          const deliveryStatus = (deliveries.find(item => item?.id === deliveryId) ?? deliveries.at(-1))?.status ?? null
          return { issueKey: entry.issueKey, deliveryId, ok: true, sessionId: result?.sessionId ?? null, seat: result?.seats?.at(-1)?.status ?? null, deliveryStatus, prepared: true }
        } catch (error) {

          return { issueKey: entry.issueKey, deliveryId, ok: false, error: String(error?.message ?? error), prepared: true }
        } finally {
          reservations.delete(entry.issueKey)
          inFlight.delete(entry.issueKey)
        }
      })()
      inFlight.set(entry.issueKey, promise)
      pending.push(promise)
    }
    return { capacity: limit, paused: pausedFlag, occupied: plan.occupied, free: plan.free, granted: plan.granted.map(entry => entry.issueKey), skipped: reserveSkipped, covered: plan.covered, pending }
  }

  async function tick(options = {}) {
    if (typeof precheck === 'function') {
      await precheck(options)
    }
    const { pending, ...summary } = start(options)
    const results = await Promise.all(pending)
    return { ...summary, results }
  }

  const api = {
    get capacity() { return limit },
    setCapacity(next) { limit = normalizeCapacity(next); return snapshot() },
    get paused() { return pausedFlag },
    setPaused(next) { pausedFlag = next === true; return snapshot() },
    snapshot,
    start,
    tick,
    /**
     * Dry-run plan for observability (settings page): computes what a tick
     * would grant right now WITHOUT writing reservations or dispatching.
     * Repeating previews never change state, so the UI can poll it freely.
     */
    preview() {
      const { candidates, skipped } = collectCandidates({ readOnly: true })
      const held = currentHeld()
      const plan = planCapacity({ capacity: pausedFlag ? 0 : limit, held, candidates })
      return {
        capacity: limit,
        paused: pausedFlag,
        occupied: plan.occupied,
        free: Math.max(0, limit - plan.occupied),
        wouldGrant: plan.granted.map(entry => entry.issueKey),
        waitingForCapacity: plan.skipped.filter(item => item.reason === 'capacity').length,
        ready: candidates.length,
        skipped: [...skipped, ...plan.skipped],
        covered: plan.covered,
      }
    },
  }
  // Optional native settle wiring: syncExecution releases a held seat once the
  // round is provably done; on that transition one backfill tick refills exactly
  // one seat. Exposed for an internal tool; never started automatically.
  if (deps && typeof deps.syncExecution === 'function') {
    api.syncExecution = async (...args) => {
      const executionId = args?.[0]?.executionId
      const before = executionId ? executionStore.getById(executionId) : null
      const synced = await deps.syncExecution(...args)
      const transitioned = before?.seats?.at(-1)?.status === 'held' && synced?.seats?.at(-1)?.status === 'released'
      if (transitioned) api.tick().catch(() => {})
      return synced
    }
  }
  return api
}

// Issue #218: global review/adjudication pool, separate from development.
// A review occupies one slot while it is actually running and waiting for its
// verdict. Adjudication and repair re-reviews outrank new initial reviews at
// equal readiness; space boundaries never create private quotas. Lowering the
// limit is non-preemptive: running work stays until its own settle record.
export const REVIEW_WORK_KINDS = Object.freeze(['adjudication', 're-review', 'initial-review'])
const REVIEW_PRIORITY = Object.freeze({ adjudication: 0, 're-review': 1, 'initial-review': 2 })

export function reviewRank(kind) {
  if (!(kind in REVIEW_PRIORITY)) throw new SchedulerError('REVIEW_KIND_INVALID', '未知审查工作类型：' + String(kind))
  return REVIEW_PRIORITY[kind]
}

export function planReviewAdmission({ capacity = DEFAULT_REVIEW_CAPACITY, held = [], candidates = [], paused = false } = {}) {
  const limit = normalizeReviewCapacity(capacity)
  const active = new Map()
  for (const lease of Array.isArray(held) ? held : []) {
    if (!lease || typeof lease.workKey !== 'string' || lease.workKey === '') continue
    if (lease.status !== undefined && !['running', 'starting', 'held'].includes(lease.status)) continue
    if (!active.has(lease.workKey)) active.set(lease.workKey, lease)
  }
  const eligible = []
  for (let index = 0; index < (Array.isArray(candidates) ? candidates.length : 0); index++) {
    const candidate = candidates[index]
    const workKey = typeof candidate?.workKey === 'string' ? candidate.workKey.trim() : ''
    if (!workKey || !(candidate?.kind in REVIEW_PRIORITY)) continue
    if (candidate.ready !== true) continue
    const rank = reviewRank(candidate.kind)
    if (active.has(workKey)) continue
    const blocked = candidate.authorized === false || candidate.reviewBlocked === true || candidate.deferred === true
    eligible.push({ candidate, workKey, rank, sequence: Number.isFinite(candidate.sequence) ? candidate.sequence : index, index,
      blocked, blockReason: candidate.deferred === true ? (candidate.deferReasonCode ?? 'reviewer-unavailable') : 'not-authorized' })
  }
  // Rank first, then the persisted arrival sequence; Array order is the final
  // deterministic tie-break. Queue positions are recomputed globally each tick.
  eligible.sort((a, b) => a.rank - b.rank || a.sequence - b.sequence || a.index - b.index)
  const free = paused ? 0 : Math.max(0, limit - active.size)
  const granted = []
  const waiting = []
  for (const item of eligible) {
    if (!item.blocked && granted.length < free) granted.push({ ...item.candidate, workKey: item.workKey, pool: 'review', rank: item.rank })
    else waiting.push({ ...item.candidate, workKey: item.workKey, pool: 'review', rank: item.rank, reason: item.blocked ? item.blockReason : paused ? 'paused' : 'capacity' })
  }
  return { pool: 'review', capacity: limit, active: active.size, free: free - granted.length, paused: paused === true, granted, waiting }
}

/**
 * Durable admission/work ledger for the review pool. `start` is the real
 * side-effect boundary: a queued item becomes running (and occupies a slot)
 * only after start resolves successfully. `settle` is the native stop record.
 * Reopening the ledger resumes occupancy from running entries; it never starts
 * queued work automatically.
 */
export function openReviewPool({ filePath = null, capacity = DEFAULT_REVIEW_CAPACITY, start = null, canStart = null } = {}) {
  let document = { version: 1, sequence: 0, capacity: normalizeReviewCapacity(capacity), entries: [], settlements: [] }
  if (filePath && fs.existsSync(filePath)) {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    if (parsed?.version === 1 && Array.isArray(parsed.entries)) document = { ...document, ...parsed, capacity: normalizeReviewCapacity(capacity) }
  }
  function persist() {
    if (!filePath) return
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    const tmp = filePath + '.tmp-' + process.pid
    fs.writeFileSync(tmp, JSON.stringify(document, null, 2) + '\n')
    fs.renameSync(tmp, filePath)
  }
  // Public snapshots must not expose queued requirements/review payloads.
  const publicEntry = ({ payload: _payload, ...entry }) => ({ ...entry })
  const clearDeferral = entry => { delete entry.deferred; delete entry.deferReason; delete entry.deferReasonCode; delete entry.deferDetail }
  let pumping = Promise.resolve()
  function plan() {
    const active = document.entries.filter(entry => entry.status === 'running' || entry.status === 'starting')
    const queued = document.entries.filter(entry => entry.status === 'queued').map(entry => ({
      ...entry,
      authorized: entry.authorized !== false && (typeof canStart === 'function' ? canStart({ ...entry }) === true : true),
    }))
    return planReviewAdmission({ capacity: document.capacity, held: active, candidates: queued, paused: document.paused === true })
  }
  async function runPump(autoOnly = false) {
    const started = []
    while (true) {
      const granted = plan().granted
      if (granted.length === 0) break
      const chosen = granted[0]
      const entry = document.entries.find(item => item.workKey === chosen.workKey && item.status === 'queued')
      if (!entry) break
      // An automatic retry may start auto work only when it is genuinely next
      // in the shared admission order; it never jumps ahead of manual work.
      if (autoOnly && entry.auto !== true) break
      // Reserve synchronously before awaiting the native start so concurrent
      // pump calls cannot grant the same slot twice.
      // Occupancy and the durable start intent are written BEFORE the native
      // side effect. A crash cannot forget a slot or duplicate an ambiguous start.
      entry.status = 'running'
      entry.starting = true
      entry.startedAt = new Date().toISOString()
      delete entry.error
      clearDeferral(entry)
      persist()
      try {
        const result = start ? await start({ ...entry }) : { accepted: true }
        if (result?.deferred === true) {
          // Conditions are not ready yet (no qualified reviewer, unconfirmed
          // receipt, candidate not yet verifiable). Keep the durable pending
          // work queued with its reason instead of burning it as a failed start;
          // the admission plan skips deferred entries until an explicit retry.
          entry.status = 'queued'
          entry.starting = false
          delete entry.startedAt
          delete entry.startReceipt
          entry.deferred = true
          entry.deferReason = typeof result.reason === 'string' && result.reason !== '' ? result.reason : 'review conditions are not ready'
          entry.deferReasonCode = typeof result.reasonCode === 'string' && result.reasonCode !== '' ? result.reasonCode : 'reviewer-unavailable'
          entry.deferDetail = result.detail ?? null
          // A reviewer created for this pending work but not yet enabled is
          // recorded on the durable entry, so a later retry reuses it instead
          // of creating another orphan session.
          if (typeof result.pendingReviewerSessionId === 'string' && result.pendingReviewerSessionId !== '') entry.pendingReviewerSessionId = result.pendingReviewerSessionId
          entry.lastAttemptAt = new Date().toISOString()
        } else if (result?.accepted === false) throw new Error(result.reason || 'start rejected')
        else if (result?.settle === true) {
          entry.starting = false
          entry.status = 'settled'
          entry.outcome = result.outcome || 'settled'
          entry.settledAt = new Date().toISOString()
          document.settlements.push({ workKey: entry.workKey, outcome: entry.outcome, at: entry.settledAt })
          delete entry.startReceipt
          delete entry.pendingReviewerSessionId
        } else {
          entry.starting = false
          entry.startReceipt = result ?? null
          delete entry.pendingReviewerSessionId
          started.push(entry.workKey)
        }
      } catch (error) {
        entry.status = 'start-failed'
        entry.starting = false
        entry.error = String(error?.message ?? error)
      }
      persist()
    }
    return started
  }
  function pump(autoOnly = false) {
    const next = pumping.then(() => runPump(autoOnly), () => runPump(autoOnly))
    pumping = next.catch(() => {})
    return next
  }
  return {
    async submit({ workKey, kind, spaceId = null, ready = true, authorized = true, ...rest } = {}) {
      if (typeof workKey !== 'string' || workKey === '') throw new SchedulerError('WORK_KEY_REQUIRED', '审查工作缺少 workKey。')
      reviewRank(kind)
      const existing = document.entries.find(entry => entry.workKey === workKey && ['queued', 'starting', 'running'].includes(entry.status))
      if (existing) return { entry: publicEntry(existing), duplicate: true, started: [] }
      document.sequence += 1
      const entry = { ...rest, workKey, kind, spaceId, ready, authorized, sequence: document.sequence, status: 'queued', enqueuedAt: new Date().toISOString() }
      document.entries.push(entry)
      persist()
      const started = await pump()
      // Report this submission's own entry. A same-key retry or a new round may
      // share the key with older settled/start-failed history; searching the
      // first array match would return that stale record instead of this one.
      return { entry: publicEntry(entry), duplicate: false, started }
    },
    /**
     * Replace a STILL-QUEUED automatic candidate with a verified newer one. An
     * already running/starting review is never replaced, and manual pool work
     * never enters this path, so old work cannot displace a newer candidate or
     * an active review.
     */
    async replaceQueued({ workKey, kind, spaceId = null, ready = true, authorized = true, replaceIf = null, ...rest } = {}) {
      if (typeof workKey !== 'string' || workKey === '') throw new SchedulerError('WORK_KEY_REQUIRED', '审查工作缺少 workKey。')
      reviewRank(kind)
      const existing = document.entries.find(entry => entry.workKey === workKey && ['queued', 'starting', 'running'].includes(entry.status))
      if (!existing) return this.submit({ workKey, kind, spaceId, ready, authorized, ...rest })
      if (existing.status !== 'queued' || existing.auto !== true || (typeof replaceIf === 'function' && !replaceIf(publicEntry(existing)))) {
        return { entry: publicEntry(existing), duplicate: true, replaced: false, started: [] }
      }
      const sequence = existing.sequence
      const enqueuedAt = existing.enqueuedAt
      const { auto, ...fields } = rest
      if (auto === false) {
        delete existing.auto
        delete existing.executionId
        delete existing.candidate
        delete existing.pendingReviewerSessionId
        delete existing.requeuedAt
      }
      Object.assign(existing, {
        ...fields,
        ...(auto === true ? { auto: true } : {}),
        workKey, kind, spaceId, ready, authorized, sequence, enqueuedAt, status: 'queued', updatedAt: new Date().toISOString(),
      })
      clearDeferral(existing)
      delete existing.lastAttemptAt
      delete existing.startReceipt
      delete existing.error
      persist()
      const started = await pump()
      return { entry: publicEntry(existing), duplicate: false, replaced: true, started }
    },
    /** Clear durable defer markers for queued work before a controlled retry. */
    retryDeferred({ autoOnly = false, spaceId = null, workKey = null, reasonCode = null } = {}) {
      let cleared = 0
      for (const entry of document.entries) {
        if (entry.status !== 'queued' || entry.deferred !== true) continue
        if (autoOnly && entry.auto !== true) continue
        if (spaceId !== null && entry.spaceId !== spaceId) continue
        if (workKey !== null && entry.workKey !== workKey) continue
        if (reasonCode !== null && entry.deferReasonCode !== reasonCode) continue
        clearDeferral(entry)
        cleared += 1
      }
      if (cleared > 0) persist()
      return { cleared }
    },
    /** Persist a concrete reason for queued automatic work that is not yet runnable. */
    deferQueued({ workKey, reasonCode = 'reviewer-unavailable', reason = '审查条件暂未满足；保留待审。', detail = null } = {}) {
      const entry = document.entries.find(item => item.workKey === workKey && item.auto === true && item.status === 'queued')
      if (!entry) return { entry: null, deferred: false }
      entry.deferred = true
      entry.deferReason = typeof reason === 'string' && reason !== '' ? reason : '审查条件暂未满足；保留待审。'
      entry.deferReasonCode = typeof reasonCode === 'string' && reasonCode !== '' ? reasonCode : 'reviewer-unavailable'
      entry.deferDetail = detail
      entry.lastAttemptAt = new Date().toISOString()
      persist()
      return { entry: publicEntry(entry), deferred: true }
    },
    /** Put one auto entry back into the queue after an unconfirmed crash/start; never adds another round. */
    requeueAuto(workKey) {
      const entry = document.entries.find(item => item.workKey === workKey && item.auto === true && ['starting', 'running'].includes(item.status))
      if (!entry) return null
      entry.status = 'queued'
      entry.starting = false
      delete entry.startedAt
      delete entry.startReceipt
      clearDeferral(entry)
      entry.requeuedAt = new Date().toISOString()
      persist()
      return publicEntry(entry)
    },
    async settle(workKey, { outcome = 'settled' } = {}) {
      const entry = document.entries.find(item => item.workKey === workKey && item.status === 'running')
      if (!entry) return { settled: false, started: [] }
      entry.status = 'settled'
      entry.outcome = outcome
      entry.settledAt = new Date().toISOString()
      document.settlements.push({ workKey, outcome, at: entry.settledAt })
      persist()
      const started = await pump()
      return { settled: true, record: publicEntry(entry), started }
    },
    // Boot/settings synchronization changes admission bounds without pumping:
    // queued work survives restart but is only started by an explicit control
    // change, a new submission, or a settle-driven tick.
    configure({ capacity: nextCapacity = document.capacity, paused = document.paused === true } = {}) {
      document.capacity = normalizeReviewCapacity(nextCapacity)
      document.paused = paused === true
      persist()
      return { capacity: document.capacity, paused: document.paused }
    },
    async setCapacity(value) {
      document.capacity = normalizeReviewCapacity(value)
      persist()
      return { capacity: document.capacity, started: await pump() }
    },
    async setPaused(paused) {
      document.paused = paused === true
      persist()
      return { paused: document.paused, started: document.paused ? [] : await pump() }
    },
    async tick({ autoOnly = false } = {}) { return { started: await pump(autoOnly === true) } },
    clearAll() {
      // Clearing Hive data drops queued and in-flight occupancy and its history
      // from BOTH live memory and disk; pool configuration (capacity/pause) is
      // owned by capacity settings and stays intact.
      document = { version: 1, sequence: 0, capacity: document.capacity, paused: document.paused === true, entries: [], settlements: [] }
      persist()
      return this.snapshot()
    },
    snapshot() {
      const planned = plan()
      return {
        capacity: document.capacity,
        paused: document.paused === true,
        occupancy: document.entries.filter(entry => entry.status === 'running' || entry.status === 'starting').length,
        entries: document.entries.map(publicEntry),
        waiting: planned.waiting.map(item => item.workKey),
        waitingDetail: planned.waiting.map(item => ({
          workKey: item.workKey, kind: item.kind ?? null, pool: 'review',
          reasonCode: item.reason === 'capacity' ? 'review-capacity-full' : item.reason === 'paused' ? 'hive-paused' : item.reason,
          reason: item.deferred === true ? (item.deferReason ?? item.deferReasonCode ?? '审查者暂不可用；保留待审。')
            : item.reason === 'capacity' ? '审查名额已满；保留待审，名额释放后接续。'
              : item.reason === 'paused' ? 'Hive 或空间已暂停；保留待审，恢复后接续。'
                : item.reason === 'not-authorized' ? '当前 Hive 或空间不允许开始审查；保留待审。'
                  : '等待审查条件恢复；保留待审。',
          detail: item.deferred === true ? (item.deferDetail ?? null) : null,
          candidateCommit: item.candidate?.commit ?? item.candidateCommit ?? null,
        })),
        settlements: document.settlements.map(item => ({ ...item })),
      }
    },
  }
}
