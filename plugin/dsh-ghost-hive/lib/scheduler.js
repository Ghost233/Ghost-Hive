// Internal single-Host capacity backfill for Ghost Hive (T20b).
// It is not a daemon and not a cross-process lock: each Host process keeps its
// own reservations, and the durable seat stays in the execution store. The
// caller supplies the one dispatch entry (dispatchIssueExecution) and the
// authorized ready queue is re-read from persisted intake records every tick.
import { collectReadyQueue, partitionReadyQueue, spaceLifecycleHold } from './ready-queue.js'
import { heldFromExecutions, normalizeCapacity, planCapacity } from './capacity.js'
import { modelLimitGateOf, modelLimitEvidenceOf, sharedModelLimitGate, sharedModelLimitStateOf, modelLimitSourceKeyOf } from './model-limits.js'
import { issueBatchStartAuthorization } from './batch-authorization.js'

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
  return Array.isArray(record?.deliveries) && record.deliveries.some(delivery => delivery?.status === 'unknown')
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
  capacity = 10,
  paused = false,
  resourcesOf = () => [],
  resolveSpace = record => ({ id: record.spaceId, name: record.spaceName }),
  spaceLifecycle = () => 'active',
  isCompleted = recordHasObservedDelivery,
  nextDeliveryId = defaultDeliveryId,
  resumeOf = null,
  now = () => Date.now(),
  verifiedProviders = null,
  confirmationOf = null,
  startAuthorizationOf = null,
  isBusinessCandidate = () => true,
  authorizationOf = null,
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

  // Candidate collection shared by reserve() and preview(): the authorized
  // ready queue re-read from persisted intake, minus held/completed/blocked
  // rounds and this process's in-flight dispatches. No side effects except
  // the durable unknown-delivery anti-resend mark (skipped when readOnly).
  function collectCandidates({ readOnly = false } = {}) {
    // R3: paused ticks and previews are pure reads. Nothing in candidate
    // collection (anti-resend marks, wait reconciliation) may persist while the
    // scheduler is paused or when the caller asks for a read-only view.
    const readOnlyMode = readOnly === true || pausedFlag === true
    const records = intakeStore.listTakeovers()
    const byKey = new Map(records.map(record => [record.repoKey + '#' + record.number, record]))
    const candidates = []
    const skipped = []
    for (const entry of partitionReadyQueue(collectReadyQueue(records, { startAuthorizationOf }), { spaceLifecycle }).dispatchable) {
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
              || latest.scope?.state === 'cancelled' || latest.hold?.active === true || latest.queue?.hold) return null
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
            if (ownItem && (ownItem.cancelled === true || ownItem.included === false)) return null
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
      candidates.push({ ...entry, resources: resourcesOf(entry), ...(resumePlan ? { resumePlan } : {}) })
    }
    return { records, byKey, candidates, skipped }
  }

  function reserve() {
    const { byKey, candidates, skipped } = collectCandidates()
    // Occupancy always counts every real held seat plus non-overlapping
    // reservations. Anti-resend (completed/blocked) never returns a seat; only a
    // native release does. Candidates are de-duplicated against these seats by key.
    const held = [...heldFromExecutions(executionStore.list()), ...reservations.values()]
    // Pause only stops NEW grants: the configured limit stays visible in the
    // snapshot and held seats keep running until their own lifecycle releases
    // them. planCapacity(0) therefore grants nothing while paused.
    const plan = planCapacity({ capacity: pausedFlag ? 0 : limit, held, candidates })
    for (const entry of plan.granted) {
      reservations.set(entry.issueKey, { leaseId: 'reservation-' + entry.issueKey, slotId: entry.slot.slotId, issueKey: entry.issueKey, spaceId: entry.spaceId, resources: entry.resources ?? [] })
    }
    return { plan, byKey, skipped: [...skipped, ...plan.skipped] }
  }


  function snapshot() {
    const held = [...heldFromExecutions(executionStore.list()), ...reservations.values()]
    const unique = new Map(held.map(lease => [lease.issueKey, lease]))
    return { capacity: limit, paused: pausedFlag, occupied: unique.size, free: Math.max(0, limit - unique.size), reservations: [...reservations.values()], inFlight: [...inFlight.keys()] }
  }

  /**
   * Reserve and launch synchronously; returns before any dispatch settles.
   * Every post-reservation preparation step is wrapped per item, so a throw in
   * nextDeliveryId/resolveSpace frees only that item's reservation; the narrow
   * cleanup runs only for items that actually entered native dispatch and never
   * releases seats that were already occupied by another process or record.
   */
  function start() {
    const { plan, byKey, skipped: reserveSkipped } = reserve()
    const pending = []
    for (const entry of plan.granted) {
      let record, deliveryId, space
      // A resume candidate brings its own stable delivery key and prompt; every
      // other candidate gets the caller's default key.
      const resumePlan = entry.resumePlan ?? null
      try {
        record = byKey.get(entry.key)
        deliveryId = resumePlan?.deliveryId ?? nextDeliveryId({ entry, record, sequence: sequence++ })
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
          const result = await dispatch({ entry, space, intake: record, slot: entry.slot, deliveryId, resume: resumePlan, instruction: resumePlan?.instruction ?? null })
          return { issueKey: entry.issueKey, deliveryId, ok: true, sessionId: result?.sessionId ?? null, seat: result?.seats?.at(-1)?.status ?? null, prepared: true }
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

  async function tick() {
    const { pending, ...summary } = start()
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
      const held = [...heldFromExecutions(executionStore.list()), ...reservations.values()]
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
