// #108: safe stop of in-flight managed executions after authorization tightening.
// Scope is the execution lifecycle only (started native sessions/deliveries and
// their held seats). It reuses the existing #104/#106 authorization evaluation,
// records durable stop intent first, verifies native receipts before claiming
// 'stopped', and never force-cancels a running native turn or rolls back work.
import { readSessionEvents, summarizeDelivery, summarizeTurns, withdrawQueuedDeliveriesOnHold, syncExecution } from '../execution.js'

const OPEN_DELIVERY = new Set(['requested', 'accepted', 'observed', 'unknown'])

/** A record with a held seat or an open delivery is still in-flight. */
export function isInFlightExecution(record) {
  if (!record || typeof record !== 'object') return false
  const deliveries = Array.isArray(record.deliveries) ? record.deliveries : []
  const openDelivery = deliveries.some(delivery => OPEN_DELIVERY.has(delivery?.status) && delivery?.endSeq === null)
  const heldSeat = record.seats?.at?.(-1)?.status === 'held'
  if (!openDelivery && !heldSeat) return false
  return (typeof record.sessionId === 'string' && record.sessionId !== '') || deliveries.length > 0
}

/**
 * Identity of one in-flight target epoch: native session, latest seat and its
 * bound delivery, plus the exact delivery-id set present at snapshot time.
 * Mutable progress (status, userSeq, endSeq, seat held->released) is deliberately
 * NOT part of identity so a running round can still prove its safe-point stop.
 */
function targetIdentityOf(record, { targetDeliveryIds = null } = {}) {
  const seat = record?.seats?.at?.(-1) ?? null
  const ids = (record?.deliveries ?? []).map(delivery => delivery.id).sort()
  return {
    sessionId: record?.sessionId ?? null,
    seatId: seat?.id ?? null,
    seatDeliveryId: seat?.deliveryId ?? null,
    hasSeatDelivery: true,
    deliveryIds: ids,
    targetDeliveryIds: Array.isArray(targetDeliveryIds) ? [...targetDeliveryIds] : (record?.deliveries ?? [])
      .filter(delivery => delivery.status !== 'rejected' && delivery.sessionId === record.sessionId
        && (seat?.deliveryId ? delivery.id === seat.deliveryId : delivery.endSeq == null))
      .map(delivery => delivery.id),
  }
}

function targetIdentityFromStop(record, stop) {
  const base = targetIdentityOf(record, { targetDeliveryIds: stop?.targetDeliveryIds })
  return {
    ...base,
    sessionId: stop?.targetSessionId !== undefined ? stop.targetSessionId : base.sessionId,
    seatId: stop?.targetSeatId !== undefined ? stop.targetSeatId : base.seatId,
    seatDeliveryId: stop?.targetSeatDeliveryId !== undefined ? stop.targetSeatDeliveryId : base.seatDeliveryId,
    hasSeatDelivery: stop?.targetSeatDeliveryId !== undefined,
    deliveryIds: Array.isArray(stop?.targetDeliverySet) ? [...stop.targetDeliverySet] : base.deliveryIds,
  }
}

function sameTarget(record, target) {
  if (!record || !target) return false
  if ((record.sessionId ?? null) !== target.sessionId) return false
  const seat = record.seats?.at?.(-1) ?? null
  if ((seat?.id ?? null) !== target.seatId) return false
  if (target.hasSeatDelivery && (seat?.deliveryId ?? null) !== target.seatDeliveryId) return false
  if (Array.isArray(target.deliveryIds)) {
    const ids = (record.deliveries ?? []).map(delivery => delivery.id).sort()
    if (ids.length !== target.deliveryIds.length || ids.some((id, index) => id !== target.deliveryIds[index])) return false
  }
  for (const id of target.targetDeliveryIds ?? []) {
    const delivery = (record.deliveries ?? []).find(item => item.id === id)
    if (delivery && delivery.sessionId !== undefined && delivery.sessionId !== target.sessionId) return false
  }
  return true
}

/** Whether an active authorization stop blocks automatic resume/new work for this execution. */
export function authorizationStopBlocks(record) {
  return record?.authorizationStop?.active === true
}

function latestBasis(authorization, issueKey) {
  const rows = typeof authorization?.history === 'function' ? authorization.history(200) : []
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (rows[index]?.issueKey === issueKey) return rows[index]
  }
  return null
}

/**
 * Pure decision: does the latest policy verdict actually tighten the basis under
 * which this in-flight start was admitted?
 * - allow: no stop;
 * - a still-pending confirmation for a start the user already confirmed and for
 *   which no denial applies: keep running (unrelated policy revisions must not
 *   turn a consumed manual approval into a stop);
 * - anything else (explicit denial, narrowed mode, allowlist miss after an
 *   allowlist hit, model denial, revoked source/scope...): stop safely.
 */
export function evaluateTightening({ verdict, intake = null, basis = null } = {}) {
  if (verdict?.effect === 'allow') return { tightened: false, reason: 'still-allowed', effect: 'allow' }
  if (!intake) return { tightened: true, reason: 'intake-missing', effect: verdict?.effect ?? 'deny' }
  if (verdict?.effect === 'confirm' && basis?.decision?.reason === 'user-confirmed') {
    return { tightened: false, reason: 'prior-manual-confirmation-retained', effect: 'confirm' }
  }
  return { tightened: true, reason: verdict?.reason ?? 'not-allowed', effect: verdict?.effect ?? 'deny' }
}

function summarizeVerdict(verdict) {
  if (!verdict || typeof verdict !== 'object') return null
  return {
    effect: verdict.effect ?? null,
    reason: verdict.reason ?? null,
    mode: verdict.mode ?? null,
    modeSource: verdict.modeSource ?? null,
    modeSourceRule: verdict.modeSourceRule ?? null,
    forbiddenSourceRule: verdict.forbiddenSourceRule ?? null,
    policyRevision: Number.isSafeInteger(verdict.policyRevision) ? verdict.policyRevision : null,
  }
}

function observationSummary(obs) {
  return {
    readable: obs.readable === true,
    eventsReadable: obs.eventsReadable === true,
    stateReadable: obs.stateReadable === true,
    running: obs.running ?? null,
    turnOpen: obs.turnOpen ?? null,
    lastStart: obs.lastStart ?? null,
    lastEnd: obs.lastEnd ?? null,
    queueDeliveryIds: Array.isArray(obs.queueDeliveryIds) ? [...obs.queueDeliveryIds] : null,
    openDeliveries: Array.isArray(obs.openDeliveries) ? [...obs.openDeliveries] : null,
    endedDeliveries: Array.isArray(obs.endedDeliveries) ? obs.endedDeliveries.map(item => ({ ...item })) : null,
    observedAt: obs.observedAt ?? null,
    error: obs.error ?? null,
    stateError: obs.stateError ?? null,
    eventsError: obs.eventsError ?? null,
  }
}

function withdrawalSummary(withdrawal) {
  if (!withdrawal || typeof withdrawal !== 'object') return null
  return {
    withdrawn: Array.isArray(withdrawal.withdrawn) ? [...withdrawal.withdrawn] : [],
    failures: Array.isArray(withdrawal.failures) ? withdrawal.failures.map(item => ({ ...item })) : [],
    unverifiable: Array.isArray(withdrawal.unverifiable) ? [...withdrawal.unverifiable] : [],
    unavailable: withdrawal.unavailable === true,
    stateError: withdrawal.stateError === true,
    error: withdrawal.error ?? null,
    at: withdrawal.at ?? null,
  }
}

function isWithdrawalUnsettled(withdrawal) {
  if (!withdrawal) return false
  return withdrawal.unavailable === true || withdrawal.stateError === true || Boolean(withdrawal.error)
    || (withdrawal.failures?.length ?? 0) > 0 || (withdrawal.unverifiable?.length ?? 0) > 0
}

export function createInFlightAuthorizationStop({
  executionStore,
  intakeStore,
  authorization,
  nativeServices = () => ({}),
  now = () => Date.now(),
  signal = () => AbortSignal.timeout(8_000),
} = {}) {
  if (!executionStore || typeof executionStore.list !== 'function' || typeof executionStore.getById !== 'function') {
    throw new Error('在途安全停止需要执行登记存储。')
  }
  if (!intakeStore || typeof intakeStore.listTakeovers !== 'function') {
    throw new Error('在途安全停止需要接管存储以复用授权评估。')
  }
  if (!authorization || typeof authorization.recheck !== 'function') {
    throw new Error('在途安全停止需要既有开工授权评估。')
  }
  const nowIso = () => new Date(typeof now === 'function' ? now() : Date.now()).toISOString()
  let chain = Promise.resolve()
  const enqueue = fn => {
    const run = chain.then(fn, fn)
    chain = run.then(() => {}, () => {})
    return run
  }
  const native = () => { try { return nativeServices() ?? {} } catch { return {} } }

  async function readNative(record, abort) {
    const n = native()
    const controller = n.sessionController ?? null
    if (!record.sessionId) return { readable: false, eventsReadable: false, stateReadable: false, events: null, state: null, error: 'session-missing' }
    if (!controller || typeof controller.events !== 'function' || typeof controller.state !== 'function') {
      return { readable: false, eventsReadable: false, stateReadable: false, events: null, state: null, error: 'native-session-controller-unavailable' }
    }
    const [eventsResult, stateResult] = await Promise.allSettled([
      readSessionEvents(controller, record.sessionId, abort),
      controller.state({ sessionId: record.sessionId }, abort),
    ])
    const events = eventsResult.status === 'fulfilled' && Array.isArray(eventsResult.value) ? eventsResult.value : null
    const state = stateResult.status === 'fulfilled' && stateResult.value && typeof stateResult.value === 'object' ? stateResult.value : null
    const eventsError = eventsResult.status === 'rejected' ? String(eventsResult.reason?.message ?? eventsResult.reason) : null
    const stateError = stateResult.status === 'rejected' ? String(stateResult.reason?.message ?? stateResult.reason) : null
    return {
      readable: events !== null && state !== null,
      eventsReadable: events !== null, stateReadable: state !== null,
      events, state, eventsError, stateError,
      error: eventsError ?? stateError ?? null,
    }
  }

  function observe(record, read) {
    const events = read.events
    const state = read.state
    const deliveries = Array.isArray(record.deliveries) ? record.deliveries : []
    const turns = events !== null ? summarizeTurns(events) : null
    const endedDeliveries = []
    const openDeliveries = []
    let openStartedDelivery = false
    if (events !== null) {
      for (const delivery of deliveries) {
        const observed = summarizeDelivery(events, delivery.id)
        if (!observed) continue
        if (observed.endSeq !== null) endedDeliveries.push({ id: delivery.id, userSeq: observed.userSeq, turn: observed.turn, endSeq: observed.endSeq, endKind: observed.endKind })
        else {
          openDeliveries.push(delivery.id)
          if (observed.userSeq !== null) openStartedDelivery = true
        }
      }
    }
    const queue = Array.isArray(state?.queue) ? state.queue : null
    const queueDeliveryIds = queue === null ? null : queue.map(item => item?.rpcId).filter(id => deliveries.some(delivery => delivery.id === id))
    const running = state !== null && typeof state.running === 'boolean' ? state.running : null
    const turnOpen = turns !== null ? turns.open === true : null
    const activeCallObserved = running === true || turnOpen === true || openStartedDelivery
    const quiet = read.readable === true && running === false && turns?.open === false
      && queueDeliveryIds !== null && queueDeliveryIds.length === 0
      && openDeliveries.length === 0
    return {
      readable: read.readable === true,
      eventsReadable: read.eventsReadable === true,
      stateReadable: read.stateReadable === true,
      running, turnOpen,
      lastStart: turns?.lastStart ?? null,
      lastEnd: turns?.lastEnd ? { seq: turns.lastEnd.seq, turn: turns.lastEnd.turn ?? null, kind: turns.lastEnd.reason?.kind ?? null } : null,
      queueDeliveryIds, openDeliveries, endedDeliveries,
      activeCallObserved, quiet,
      observedAt: nowIso(),
      error: read.error ?? null,
      stateError: read.stateError ?? null,
      eventsError: read.eventsError ?? null,
    }
  }

  function isActiveForTarget(record, target) {
    return Boolean(record?.authorizationStop?.active === true && record.authorizationStop.stopped !== true && sameTarget(record, target))
  }

  function updateForTarget(executionId, target, mutate) {
    return executionStore.update(executionId, next => {
      if (!isActiveForTarget(next, target)) return
      mutate(next, next.authorizationStop)
    })
  }

  function markUnverifiable(executionId, target, read) {
    const at = nowIso()
    return updateForTarget(executionId, target, (next, stop) => {
      const obs = {
        readable: false, eventsReadable: read.eventsReadable, stateReadable: read.stateReadable,
        running: null, turnOpen: null, lastStart: null, lastEnd: null,
        queueDeliveryIds: null, openDeliveries: null, endedDeliveries: null,
        observedAt: at, error: read.error ?? 'native-receipts-unreadable',
        stateError: read.stateError ?? null, eventsError: read.eventsError ?? null,
      }
      stop.lastObservation = observationSummary(obs)
      stop.phase = 'unverifiable'
      stop.stopped = false
      stop.stoppedAt = null
      stop.safePoint = null
      stop.nativeReceipt = null
      stop.note = '原生执行回执不可读，未确认停稳，不报告已停；现场保留，待回执恢复后核实。'
    })
  }

  /**
   * Run existing withdrawal logic only for the snapshotted target session and
   * delivery ids. Both native queue writes and store writes re-verify target
   * identity synchronously before touching either boundary.
   */
  async function withdrawForTarget(record, target, readEvents, abort) {
    const n = native()
    const controller = n.sessionController
    if (!controller) return null
    const guardedController = {
      state: async (query, sig) => {
        if (query?.sessionId !== target.sessionId || !isActiveForTarget(executionStore.getById(record.id), target)) {
          throw new Error('authorization-stop-target-changed')
        }
        return controller.state(query, sig)
      },
      updateQueue: async (params, sig) => {
        if (params?.sessionId !== target.sessionId || !isActiveForTarget(executionStore.getById(record.id), target)) {
          return { accepted: false, reason: 'authorization-stop-target-changed' }
        }
        return controller.updateQueue(params, sig)
      },
      events: (query, sig) => controller.events(query, sig),
    }
    const guardedStore = {
      update: (id, mutate) => executionStore.update(id, next => {
        if (!isActiveForTarget(next, target)) return
        mutate(next)
      }),
    }
    const snapshot = {
      ...record,
      sessionId: target.sessionId,
      deliveries: (record.deliveries ?? []).filter(delivery => target.targetDeliveryIds.includes(delivery.id)),
    }
    return withdrawQueuedDeliveriesOnHold({ executionStore: guardedStore, sessionController: guardedController, record: snapshot, events: readEvents, signal: abort })
  }

  async function convergeInternal(executionId, { synced = false } = {}) {
    let record = executionStore.getById(executionId)
    if (!record?.authorizationStop?.active || record.authorizationStop.stopped === true) return record
    const target = targetIdentityFromStop(record, record.authorizationStop)
    if (!sameTarget(record, target)) return record
    const abort = signal()
    const n = native()
    let read = await readNative({ ...record, sessionId: target.sessionId }, abort)
    record = executionStore.getById(executionId)
    if (!isActiveForTarget(record, target)) return record
    if (!read.readable) {
      const partial = observe(record, read)
      if (partial.activeCallObserved) updateForTarget(executionId, target, (next, stop) => { stop.runningObserved = true })
      markUnverifiable(executionId, target, read)
      return executionStore.getById(executionId)
    }
    const beforeObs = observe(record, read)
    let withdrawal = null
    try {
      withdrawal = await withdrawForTarget(record, target, read.events, abort)
      if (withdrawal) withdrawal = { ...withdrawal, at: nowIso() }
    } catch (error) {
      withdrawal = { withdrawn: [], failures: [], unverifiable: [], error: String(error?.message ?? error) }
    }
    record = executionStore.getById(executionId)
    if (!isActiveForTarget(record, target)) return record
    if (!synced) {
      try {
        await syncExecution({
          executionStore, executionId, sessionController: n.sessionController,
          agents: n.agents ?? null, subagents: n.subagents ?? null, jobs: n.jobs ?? null, signal: abort,
        })
      } catch { /* sync failure is surfaced below: no quiet/released proof => not stopped */ }
      record = executionStore.getById(executionId)
      if (!isActiveForTarget(record, target)) return record
    }
    const afterRead = await readNative({ ...record, sessionId: target.sessionId }, abort)
    record = executionStore.getById(executionId)
    if (!isActiveForTarget(record, target)) return record
    if (!afterRead.readable) {
      // Preserve what the stop attempt did (withdrawal receipt) but never claim quiet.
      const partialAfter = observe(record, afterRead)
      if (partialAfter.activeCallObserved || beforeObs.activeCallObserved) updateForTarget(executionId, target, (next, stop) => { stop.runningObserved = true })
      updateForTarget(executionId, target, (next, stop) => {
        stop.withdrawal = withdrawalSummary(withdrawal)
        stop.lastObservation = observationSummary(beforeObs)
        stop.phase = 'unverifiable'
        stop.stopped = false
        stop.stoppedAt = null
        stop.safePoint = null
        stop.nativeReceipt = null
      })
      return executionStore.getById(executionId)
    }
    const obs = observe(record, afterRead)
    const seat = record.seats?.at(-1) ?? null
    const released = seat?.status === 'released'
    const verified = obs.quiet === true && released && !isWithdrawalUnsettled(withdrawal) && record.sessionMissing !== true
    const runningObserved = Boolean(record.authorizationStop.runningObserved || beforeObs.activeCallObserved || obs.activeCallObserved)
    const at = nowIso()
    updateForTarget(executionId, target, (next, stop) => {
      stop.withdrawal = withdrawalSummary(withdrawal)
      stop.lastObservation = observationSummary(obs)
      stop.runningObserved = runningObserved
      if (verified) {
        const hadOpenCall = runningObserved === true
        const withdrawnIds = Array.isArray(withdrawal?.withdrawn) ? withdrawal.withdrawn : []
        stop.stopped = true
        stop.stoppedAt = at
        stop.phase = hadOpenCall ? 'stopped-safe-point' : 'stopped-immediate'
        stop.safePoint = hadOpenCall ? 'turn-end' : (withdrawnIds.length > 0 ? 'withdrawn-before-start' : 'already-quiet')
        stop.nativeReceipt = {
          sessionId: target.sessionId,
          observedAt: at,
          running: obs.running,
          turnOpen: obs.turnOpen,
          lastStart: obs.lastStart,
          lastEnd: obs.lastEnd,
          endedDeliveries: obs.endedDeliveries,
          withdrawn: withdrawnIds,
          queueDeliveryIds: obs.queueDeliveryIds,
          seatStatus: seat?.status ?? null,
          releaseReason: seat?.releaseReason ?? null,
          observation: observationSummary(obs),
        }
        stop.note = hadOpenCall
          ? '授权已收紧；原生回合在安全结束点停稳，已完成成果保留，不自动续做。'
          : '授权已收紧；未开始的受限投递已即时安全停止，已完成成果保留，不自动续做。'
      } else {
        stop.stopped = false
        stop.stoppedAt = null
        stop.safePoint = null
        stop.nativeReceipt = null
        const activeNative = obs.running === true || obs.turnOpen === true || (obs.openDeliveries?.length ?? 0) > 0
        if (activeNative) {
          stop.phase = 'draining'
          stop.note = '授权已收紧；当前原生调用尚不能安全中断，保留现场，将在下一个安全位置停止，不启动后续受限动作。'
        } else if (isWithdrawalUnsettled(withdrawal)) {
          stop.phase = 'stopping'
          stop.note = '授权已收紧；投递撤回尚未取得原生核实回执，未报告已停，保留现场待核实。'
        } else {
          stop.phase = 'stopping'
          stop.note = released ? '授权已收紧；停稳证据尚未齐全，未报告已停。' : '授权已收紧；原生会话已无运行回合，等待原生停稳屏障与席位释放回执，未报告已停。'
        }
      }
    })
    return executionStore.getById(executionId)
  }

  async function requestStops() {
    return enqueue(async () => {
      const intakes = intakeStore.listTakeovers()
      const byKey = new Map(intakes.map(record => [`${record.repoKey}#${record.number}`, record]))
      const executions = executionStore.list()
      const results = []
      for (const record of executions) {
        const issueKey = record.issueKey
        if (record.authorizationStop?.active === true) {
          if (record.authorizationStop.stopped === true) { results.push({ issueKey, alreadyStopped: true, phase: record.authorizationStop.phase }); continue }
          const after = await convergeInternal(record.id)
          results.push({ issueKey, alreadyStopping: true, stopped: after?.authorizationStop?.stopped ?? false, phase: after?.authorizationStop?.phase ?? null })
          continue
        }
        if (!isInFlightExecution(record)) continue
        const intake = byKey.get(issueKey) ?? null
        let verdict
        if (!intake) verdict = { effect: 'deny', reason: 'intake-missing', policyRevision: null }
        else {
          try { verdict = await authorization.recheck(intake) }
          catch (error) { verdict = { effect: 'deny', reason: 'authorization-recheck-error:' + String(error?.message ?? error).slice(0, 120), policyRevision: null } }
        }
        const basis = latestBasis(authorization, issueKey)
        const decision = evaluateTightening({ verdict, intake, basis })
        if (!decision.tightened) {
          results.push({ issueKey, tightened: false, reason: decision.reason, effect: verdict?.effect ?? null })
          continue
        }
        // recheck crossed an await: re-verify that this exact session, held seat and
        // delivery set is still the in-flight round that was evaluated. A completed
        // or replaced round never inherits this tightening verdict.
        const initialTarget = targetIdentityOf(record)
        const current = executionStore.getById(record.id)
        if (!current || current.authorizationStop?.active === true || !isInFlightExecution(current) || !sameTarget(current, initialTarget)) {
          results.push({ issueKey, tightened: false, reason: 'target-changed-during-recheck', effect: verdict?.effect ?? null })
          continue
        }
        const at = nowIso()
        let recorded = false
        executionStore.update(record.id, next => {
          if (next.authorizationStop?.active === true || !isInFlightExecution(next) || !sameTarget(next, initialTarget)) return
          recorded = true
          next.autoResendBlocked = true
          next.autoResendBlockedAt = at
          next.authorizationStop = {
            active: true,
            requestedAt: at,
            policyRevision: Number.isSafeInteger(verdict?.policyRevision) ? verdict.policyRevision : null,
            authorization: summarizeVerdict(verdict),
            basis: basis ? { reason: basis.decision?.reason ?? null, mode: basis.decision?.mode ?? null, policyRevision: basis.decision?.policyRevision ?? null, at: basis.at ?? null } : null,
            phase: 'requested',
            stopped: false,
            stoppedAt: null,
            safePoint: null,
            targetSessionId: initialTarget.sessionId,
            targetSeatId: initialTarget.seatId,
            targetSeatDeliveryId: initialTarget.seatDeliveryId,
            targetDeliverySet: [...initialTarget.deliveryIds],
            targetDeliveryIds: [...initialTarget.targetDeliveryIds],
            runningObserved: false,
            withdrawal: null,
            lastObservation: null,
            nativeReceipt: null,
            note: '授权已收紧：已记录停止意图，等待核实原生回执；不强制中断，不回滚已完成成果。',
          }
        })
        if (!recorded) {
          results.push({ issueKey, tightened: false, reason: 'target-changed-during-recheck', effect: verdict?.effect ?? null })
          continue
        }
        const after = await convergeInternal(record.id)
        results.push({ issueKey, tightened: true, reason: decision.reason, stopped: after?.authorizationStop?.stopped ?? false, phase: after?.authorizationStop?.phase ?? null })
      }
      return { checked: executions.length, results }
    })
  }

  async function reconcileAfterSync(recordOrKey) {
    const id = typeof recordOrKey === 'string' ? recordOrKey : recordOrKey?.id
    if (!id) return null
    return enqueue(() => convergeInternal(id, { synced: true }))
  }

  async function reconcile(issueKey, number) {
    let id = null
    if (typeof issueKey === 'string' && Number.isSafeInteger(number)) id = executionStore.getByIssue?.(issueKey, number)?.id ?? null
    else if (typeof issueKey === 'string') id = executionStore.list().find(record => record.issueKey === issueKey)?.id ?? null
    else if (issueKey && typeof issueKey === 'object') id = issueKey.id ?? null
    if (!id) return null
    return enqueue(() => convergeInternal(id))
  }

  async function reconcileActive() {
    return enqueue(async () => {
      const out = []
      for (const record of executionStore.list()) {
        if (record.authorizationStop?.active !== true || record.authorizationStop.stopped === true) continue
        out.push(await convergeInternal(record.id))
      }
      return out
    })
  }

  function status() {
    return executionStore.list()
      .filter(record => record.authorizationStop?.active === true)
      .map(record => ({ issueKey: record.issueKey, ...structuredClone(record.authorizationStop) }))
  }

  return { requestStops, reconcile, reconcileAfterSync, reconcileActive, status }
}
