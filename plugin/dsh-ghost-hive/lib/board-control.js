// Ghost Hive board stop/continue controls (T43c · Q27/Q34/Q70/Q113).
//
// The task board is a read-only projection; these two operations are its ONLY
// controls, and both delegate to the native session APIs so the effect matches
// operating inside the native execution session itself. Both are serialized
// per issue over a SHORT [validate → persist → native write] sequence that is
// never held across a model round, so a real user can never deadlock their own
// UI action behind an in-flight round.
//
// Continue — one stable persisted request key per REAL manual gate:
//  - the gate stamp (untilSeq horizon + latch time) identifies one latch; the
//    request id embeds it, so a duplicate click, a retry or a Host restart all
//    reconcile the EXACT persisted key against the native queue and durable
//    log — never a prefix scan of user traffic;
//  - the request is persisted BEFORE the native write, so a crash between the
//    two never produces a second delivery;
//  - nothing is delivered when the gate is not latched, the latch was already
//    consumed, the work order was revoked/held/closed, the registered session
//    fails the native workspace re-verification, the click belongs to an old
//    gate, or the native queue/log is unreadable (留待核实, never re-sent);
//  - an explicit native rejection is reported as NOT continued (the gate stays
//    unconsumed and one retry with a fresh attempt is allowed); an unknown
//    outcome stays 待核实 with no re-send. The standard settle path observes
//    the lift and re-arms exactly one verified resume round.
//
// Stop — intent first, receipt verified, never a blind success:
//  - BEFORE the native cancel, the explicit stop intent is persisted: a
//    durable manual gate in the execution registration itself plus the
//    invalidation of the current board-continue key. This is independent of
//    whether the round settles promptly; actual quiescence is reported
//    separately, on evidence only (标准任务状态 vs 真实停稳);
//  - only THIS registration's old board continue (the exact persisted key)
//    and its old automatic Hive requests are withdrawn, each with a verified
//    receipt (#26 discipline). A claimed (already delivered) board continue
//    cannot be withdrawn: the key stays invalidated so its late turn folds
//    as a stale automatic instruction and can never clear this stop; other
//    users' queued messages are preserved and other sessions untouched;
//  - the CURRENT registration's session is re-verified before any cancel —
//    it may have been re-bound while the call waited in the control-lock
//    queue;
//  - a running round's seat is still only released by the existing settle
//    path with the native barrier (agent idle + subagent tree join), so
//    unsettled subagent work keeps the seat (占位).
import { listedDirectory, syncExecution, readSessionEvents, withdrawQueuedDeliveriesOnHold } from './execution.js'
import { checkSharedWriterHeld } from './worktree.js'

export const BOARD_CONTINUE_PREFIX = 'hive-board-continue:'

// Per-issue serialization for the short control sequence only. Deliberately
// separate from the dispatch/sync chains so a stop never queues behind a long
// dispatch and a continue never queues behind its own model round.
const controlChains = new Map()
export async function withControlLock(key, fn) {
  const previous = controlChains.get(key) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(fn)
  const tail = run.catch(() => {})
  controlChains.set(key, tail)
  tail.finally(() => {
    if (controlChains.get(key) === tail) controlChains.delete(key)
  })
  return run
}

function signalOrTimeout(signal, ms) {
  if (signal) return signal
  return AbortSignal.timeout(ms)
}

function managedRecordOf(executionStore, repoKey, number) {
  const record = executionStore?.getByIssue?.(repoKey, number)
  if (!record) throw new Error('工单 ' + repoKey + '#' + number + ' 没有受管执行登记，看板不创建会话。')
  if (typeof record.sessionId !== 'string' || record.sessionId === '') {
    throw new Error('工单 ' + record.issueKey + ' 没有可找回的原生执行会话，无法从看板停止或继续。')
  }
  return record
}

function turnOpen(events) {
  let open = false
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type === 'turn/start') open = true
    else if (event?.type === 'turn/end') open = false
  }
  return open
}

/** Read-only probe of ONE exact request id in the native queue and durable log. */
async function probeExactRequest({ sessionController, sessionId, requestId, signal }) {
  const [state, events] = await Promise.all([
    typeof sessionController.state === 'function'
      ? sessionController.state({ sessionId }, signal).catch(() => null)
      : Promise.resolve(null),
    readSessionEvents(sessionController, sessionId, signal).catch(() => null),
  ])
  if (state === null && events === null) return { readable: false, queued: false, delivered: false }
  const queued = Array.isArray(state?.queue) && state.queue.some(item => item?.rpcId === requestId)
  const delivered = Array.isArray(events) && events.some(event => event?.type === 'user/message' && event.data?.source?.rpcId === requestId)
  return { readable: state !== null || events !== null, queued, delivered, state, events }
}

/** One durable identity for a latched manual gate (消费地平线 + 落栓时间). */
export function gateStampOf(gate) {
  return String(gate?.untilSeq ?? 'none') + ':' + String(gate?.updatedAt ?? 'unknown')
}

function gateActive(record) {
  return record?.manualGate?.active === true
}

/** Work-order checks shared with the production resume re-verification. */
function assertWorkOrderOpen(intake) {
  if (!intake) throw new Error('接管记录缺失，看板不投递。')
  if (intake.issueState === 'CLOSED') throw new Error('工单已在 GitHub 关闭，看板不投递。')
  if (intake.scope?.state === 'cancelled') throw new Error('工单接管范围已撤销，看板不投递。')
  if (intake.hold?.active === true || intake.queue?.hold) throw new Error('工单已暂缓，看板不投递。')
  if (intake.startIntent?.requested !== true) throw new Error('工单没有正式开工授权，看板不投递。')
}

async function assertSessionVerified({ sessionController, agents, workingDirectory, record, signal }) {
  const listed = await sessionController.list({}, signal)
  const row = (listed?.items ?? []).find(item => item.sessionId === record.sessionId)
  if (!row) throw new Error('原生工作区列表找不到登记会话 ' + record.sessionId + '，看板不投递。')
  if (row.cwd !== undefined && await listedDirectory(row, agents, workingDirectory, sessionController, signal) !== record.worktreePath) {
    throw new Error('登记会话的工作目录与登记工作树不一致（原生核验失败），看板不投递。')
  }
}

/**
 * Native stop from the board with verified receipt. Returns
 * { stopped, status: 'stopped'|'unverifiable', withdrawn, manualGate, seat }.
 */
export async function stopManagedIssue({ executionStore, intakeStore = null, sessionController, agents, workingDirectory, subagents, jobs = null, repoKey, number, signal, quiescenceTimeoutMs = 3_000, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const record = managedRecordOf(executionStore, repoKey, number)
  if (!sessionController || typeof sessionController.cancel !== 'function') {
    throw new Error('原生会话控制器不可用，无法从看板停止。')
  }
  return withControlLock('control:' + record.issueKey, async () => {
    const abort = signalOrTimeout(signal, 20_000)
    // The registration may have been re-bound while this call waited in the
    // control-lock queue: re-verify the CURRENT registration's session before
    // recording any intent or cancelling anything.
    const registered = executionStore.getById(record.id)
    try {
      await assertSessionVerified({ sessionController, agents, workingDirectory, record: registered, signal: abort })
    } catch (error) {
      return { ok: true, stopped: false, status: 'refused', reason: error.message, issueKey: record.issueKey, sessionId: registered.sessionId }
    }

    // 1) Record the explicit stop intent BEFORE any native cancel, independent
    //    of whether the round settles promptly: the durable manual gate plus
    //    the invalidated board-continue key are the safety net. Actual
    //    quiescence is still reported separately, on evidence only.
    const prior = registered.boardContinue ?? null
    let invalidatedKey = null
    executionStore.update(record.id, next => {
      next.boardStop = { at: new Date().toISOString(), status: 'requested' }
      if (!gateActive(next)) {
        next.manualGate = { active: true, reason: 'stopped', untilSeq: next.manualGate?.untilSeq ?? null, updatedAt: new Date().toISOString() }
      }
      if (prior !== null && ['requested', 'delivered', 'unknown'].includes(prior.status)) {
        invalidatedKey = prior.requestId
        next.boardContinueInvalidated = [...new Set([...(next.boardContinueInvalidated ?? []), prior.requestId])]
        next.boardContinue = { ...prior, status: 'superseded-by-stop', updatedAt: new Date().toISOString() }
      }
    })

    const [events, state] = await Promise.all([
      readSessionEvents(sessionController, registered.sessionId, abort).catch(() => null),
      typeof sessionController.state === 'function'
        ? sessionController.state({ sessionId: registered.sessionId }, abort).catch(() => null)
        : Promise.resolve(null),
    ])
    const readable = events !== null && state !== null
    const hadOpenTurn = readable ? (state.running === true || turnOpen(events)) : false

    // 2) Withdraw ONLY this registration's old board continue (exact persisted
    //    key) and its old automatic Hive requests, each with a verified
    //    receipt; other users' queued messages are preserved. A claimed
    //    (already delivered) board continue cannot be withdrawn: the key stays
    //    invalidated and the gate stays latched so its late turn can never
    //    clear this stop (#26 stale-instruction semantics).
    let boardContinueOutcome = prior === null ? null : 'superseded'
    const withdrawn = []
    if (readable && prior !== null && ['requested', 'unknown', 'delivered'].includes(prior.status)) {
      const probe = await probeExactRequest({ sessionController, sessionId: registered.sessionId, requestId: prior.requestId, signal: abort })
      if (probe.readable && probe.queued) {
        const item = (Array.isArray(probe.state?.queue) ? probe.state.queue : []).find(entry => entry?.rpcId === prior.requestId)
        let removed = false
        try {
          const result = await sessionController.updateQueue({ sessionId: registered.sessionId, itemId: item?.id, action: { kind: 'remove' } }, abort)
          removed = result?.accepted === true
        } catch { removed = false }
        if (removed) {
          const after = await probeExactRequest({ sessionController, sessionId: registered.sessionId, requestId: prior.requestId, signal: abort })
          if (after.readable && !after.queued && !after.delivered) {
            boardContinueOutcome = 'withdrawn'
            withdrawn.push(prior.requestId)
            executionStore.update(record.id, next => {
              if (next.boardContinue?.requestId === prior.requestId) next.boardContinue = { ...next.boardContinue, status: 'withdrawn', updatedAt: new Date().toISOString() }
            })
          } else if (after.delivered) {
            boardContinueOutcome = 'claimed'
          }
        }
      } else if (probe.readable && probe.delivered) {
        boardContinueOutcome = 'claimed'
      } else if (probe.readable) {
        boardContinueOutcome = 'unknown'
      }
    }
    if (readable) {
      const current = executionStore.getById(record.id)
      const withdrawal = await withdrawQueuedDeliveriesOnHold({ executionStore, sessionController, record: current, events, signal: abort })
      withdrawn.push(...(withdrawal.withdrawn ?? []))
    }

    // 3) Native cancel with receipt discipline. The intent is already durable:
    //    a receipt failure here is reported as unverified quiescence, never as
    //    a successful round stop.
    let cancelled = false
    let cancelNote = null
    try {
      const receipt = await sessionController.cancel({ sessionId: registered.sessionId }, abort)
      if (receipt && receipt.ok === false) cancelNote = '原生拒绝停止：' + String(receipt.reason ?? JSON.stringify(receipt)).slice(0, 200)
      else cancelled = true
    } catch (error) {
      cancelNote = '原生停止回执异常：' + String(error?.message ?? error).slice(0, 200)
    }

    // 4) Actual quiescence on evidence only, reported separately from the
    //    recorded stop intent (标准任务状态 vs 真实停稳).
    let quiescence = 'settled'
    let quiescenceNote = null
    if (!readable) {
      quiescence = 'unverifiable'
      quiescenceNote = '原生队列或日志不可读，真实停稳留待核实。'
    } else if (hadOpenTurn) {
      const deadline = Date.now() + quiescenceTimeoutMs
      let quiet = false
      while (Date.now() < deadline) {
        const latest = await readSessionEvents(sessionController, registered.sessionId, AbortSignal.timeout(5_000)).catch(() => null)
        if (latest !== null && !turnOpen(latest)) { quiet = true; break }
        await sleep(80)
      }
      if (quiet) quiescence = 'settled'
      else {
        quiescence = cancelled ? 'pending' : 'unverifiable'
        quiescenceNote = cancelled ? '取消已受理，回合真实停稳仍在核实（席位保持占用）。' : (cancelNote ?? '取消未获确认，回合真实停稳留待核实。')
      }
    } else if (!cancelled) {
      quiescence = 'unverifiable'
      quiescenceNote = cancelNote
    }

    // 5) Standard settle path: fold the gate from the native log (late old
    //    board-continue keys fold as stale automatic instructions) and release
    //    the seat only on the native barrier (subagent-tree quiescence 占位).
    const synced = await syncExecution({
      executionStore, executionId: record.id,
      sessionController, agents, subagents, jobs,
      signal,
    })
    return {
      ok: true,
      stopped: true,
      status: 'stopped',
      quiescence,
      quiescenceNote,
      cancelled,
      hadOpenTurn,
      boardContinueOutcome,
      invalidatedKey,
      withdrawn,
      issueKey: record.issueKey,
      sessionId: synced.sessionId,
      seat: synced.seats.at(-1)?.status ?? null,
      releaseReason: synced.seats.at(-1)?.releaseReason ?? null,
      manualGate: synced.manualGate ?? null,
    }
  })
}

const sleepDefault = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Explicit continue from the board: at most ONE native delivery per real
 * manual gate, keyed by a stable persisted request id. See the header for the
 * full discipline. Returns { continued, duplicate?, status, reason? }.
 */
export async function continueManagedIssue({ executionStore, intakeStore = null, worktreeStore = null, sessionController, agents, workingDirectory, subagents, jobs = null, repoKey, number, signal, afterSettled = null, settleTimeoutMs = 90_000, sleep = sleepDefault } = {}) {
  const record = managedRecordOf(executionStore, repoKey, number)
  if (!sessionController || typeof sessionController.prompt !== 'function') {
    throw new Error('原生会话控制器不可用，无法从看板继续。')
  }
  return withControlLock('control:' + record.issueKey, async () => {
    const abort = signalOrTimeout(signal, 20_000)
    const fresh = executionStore.getById(record.id)

    // Gate and work-order validation (serial, before any native write).
    if (!gateActive(fresh)) {
      return { ok: true, continued: false, status: 'not-held', reason: '工单未处于人工停止状态，看板不投递。', issueKey: record.issueKey, sessionId: record.sessionId, manualGate: fresh.manualGate ?? null, seat: fresh.seats.at(-1)?.status ?? null }
    }
    try {
      const intakes = intakeStore?.listTakeovers?.() ?? []
      const intake = intakes.find(item => item.repoKey === repoKey && item.number === number)
      if (intake?.parentKey && intakes.some(r => r.spaceId === intake.spaceId && `${r.repoKey}#${r.number}` === intake.parentKey && r.scope?.state === 'cancelled')) {
        throw new Error('主单已取消，子单不可从原计划继续。')
      }
      assertWorkOrderOpen(intake)
      await assertSessionVerified({ sessionController, agents, workingDirectory, record: fresh, signal: abort })
    } catch (error) {
      return { ok: true, continued: false, status: 'refused', reason: error.message, issueKey: record.issueKey, sessionId: record.sessionId, manualGate: fresh.manualGate ?? null, seat: fresh.seats.at(-1)?.status ?? null }
    }

    // Native state must be readable BEFORE any delivery: an unreadable queue
    // or log means nothing can be verified, so nothing is sent (留待核实).
    const [preEvents, preState] = await Promise.all([
      readSessionEvents(sessionController, fresh.sessionId, abort).catch(() => null),
      typeof sessionController.state === 'function'
        ? sessionController.state({ sessionId: fresh.sessionId }, abort).catch(() => null)
        : Promise.resolve(null),
    ])
    if (preEvents === null || !Array.isArray(preState?.queue)) {
      return { ok: true, continued: false, status: 'unverifiable', reason: '原生队列或日志不可读，未投递，留待核实。', issueKey: record.issueKey, sessionId: record.sessionId, manualGate: fresh.manualGate ?? null, seat: fresh.seats.at(-1)?.status ?? null }
    }
    const writerCheck = checkSharedWriterHeld({ worktreeStore, worktreeId: fresh.worktreeId, issueKey: fresh.issueKey, action: '继续投递' })
    if (!writerCheck.ok) {
      return {
        ok: true,
        continued: false,
        status: 'refused',
        code: writerCheck.code,
        reason: writerCheck.message,
        issueKey: record.issueKey,
        sessionId: record.sessionId,
        manualGate: fresh.manualGate ?? null,
        seat: fresh.seats.at(-1)?.status ?? null,
      }
    }

    const gateStamp = gateStampOf(fresh.manualGate)
    const prior = fresh.boardContinue ?? null

    // Exact persisted-key reconciliation (duplicate click, retry or restart).
    if (prior !== null && prior.gateStamp === gateStamp) {
      if (prior.status === 'requested' || prior.status === 'delivered' || prior.status === 'unknown') {
        const probe = await probeExactRequest({ sessionController, sessionId: fresh.sessionId, requestId: prior.requestId, signal: abort })
        if (!probe.readable) {
          return { ok: true, continued: false, duplicate: true, status: 'unverifiable', reason: '原生队列/日志不可读，既有继续请求留待核实，未重复投递。', issueKey: record.issueKey, sessionId: record.sessionId, requestId: prior.requestId }
        }
        const status = probe.delivered ? 'delivered' : probe.queued ? 'requested' : 'unknown'
        if (status === 'unknown') {
          executionStore.update(record.id, next => { next.boardContinue = { ...prior, status: 'unknown', updatedAt: new Date().toISOString() } })
          return { ok: true, continued: false, duplicate: true, status: 'unknown', reason: '既有继续请求不在队列也不在日志（落地丢回执），留待核实，绝不重发。', issueKey: record.issueKey, sessionId: record.sessionId, requestId: prior.requestId }
        }
        if (status !== prior.status) executionStore.update(record.id, next => { next.boardContinue = { ...prior, status, updatedAt: new Date().toISOString() } })
        return { ok: true, continued: false, duplicate: true, status, reason: status === 'delivered' ? '该门闩的继续已投递，未重复发送。' : '该门闩的继续仍在原生队列，未重复发送。', issueKey: record.issueKey, sessionId: record.sessionId, requestId: prior.requestId }
      }
      if (prior.status === 'settled') {
        return { ok: true, continued: false, duplicate: true, status: 'consumed', reason: '该门闩已被一次继续用掉；再次停止后需要新的明确继续。', issueKey: record.issueKey, sessionId: record.sessionId, requestId: prior.requestId }
      }
      // 'rejected' and 'superseded-by-stop' → fall through: the gate was
      // never consumed by these, so one fresh explicit continue (the real
      // user lifting THIS stop) is allowed with a new attempt key.
    }

    const attempt = prior !== null && prior.gateStamp === gateStamp ? prior.attempt + 1 : 1
    const requestId = BOARD_CONTINUE_PREFIX + record.issueKey + ':' + gateStamp + ':' + attempt

    // Persist BEFORE the native write: a crash here can never double-deliver.
    executionStore.update(record.id, next => {
      next.boardContinue = { gateStamp, requestId, attempt, status: 'requested', at: new Date().toISOString(), updatedAt: new Date().toISOString() }
    })

    let promptAccepted = false
    let promptError = null
    let promptRejected = false
    try {
      const result = await sessionController.prompt({
        requestId,
        sessionId: fresh.sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: '继续' }],
      }, abort)
      promptAccepted = result?.accepted === true
      promptRejected = result?.accepted === false
    } catch (error) {
      promptError = error
    }

    if (promptRejected) {
      executionStore.update(record.id, next => { next.boardContinue = { ...next.boardContinue, status: 'rejected', updatedAt: new Date().toISOString() } })
      return { ok: true, continued: false, status: 'rejected', reason: '原生明确拒绝本次继续，未继续；门闩未被消耗，可再次点击重试。', issueKey: record.issueKey, sessionId: record.sessionId, requestId }
    }

    if (!promptAccepted) {
      // Outcome unknown (error or no receipt): reconcile read-only; never re-send.
      const probe = await probeExactRequest({ sessionController, sessionId: fresh.sessionId, requestId, signal: abort })
      if (probe.readable && probe.queued) {
        startContinueFollower({ executionStore, sessionController, recordId: record.id, sessionId: fresh.sessionId, requestId, settleTimeoutMs, sleep, afterSettled })
        return { ok: true, continued: true, status: 'requested', reason: '继续已入原生队列（回执丢失，已核对）。', issueKey: record.issueKey, sessionId: fresh.sessionId, requestId }
      }
      if (probe.readable && probe.delivered) {
        executionStore.update(record.id, next => { next.boardContinue = { ...next.boardContinue, status: 'delivered', updatedAt: new Date().toISOString() } })
        startContinueFollower({ executionStore, sessionController, recordId: record.id, sessionId: fresh.sessionId, requestId, settleTimeoutMs, sleep, afterSettled })
        return { ok: true, continued: true, status: 'delivered', reason: '继续已投递（回执丢失，已核对）。', issueKey: record.issueKey, sessionId: fresh.sessionId, requestId }
      }
      executionStore.update(record.id, next => { next.boardContinue = { ...next.boardContinue, status: 'unknown', updatedAt: new Date().toISOString() } })
      return { ok: true, continued: false, status: 'unknown', reason: '继续结果不明且无法核对（' + String(promptError?.message ?? '无回执').slice(0, 160) + '），留待核实，绝不自动重发。', issueKey: record.issueKey, sessionId: fresh.sessionId, requestId }
    }

    startContinueFollower({ executionStore, sessionController, recordId: record.id, sessionId: fresh.sessionId, requestId, settleTimeoutMs, sleep, afterSettled })
    const current = executionStore.getById(record.id)
    return {
      ok: true, continued: true, status: 'requested', requestId,
      issueKey: record.issueKey, sessionId: fresh.sessionId,
      seat: current?.seats.at(-1)?.status ?? null,
      manualGate: current?.manualGate ?? null,
    }
  })
}

/**
 * Best-effort follower: observe the exact continue request's round, persist
 * 'settled' once it ended, then hand over to the standard settle path (the
 * production capacity service observes the lift and re-arms one resume round).
 */
function startContinueFollower({ executionStore, sessionController, recordId, sessionId, requestId, settleTimeoutMs, sleep, afterSettled }) {
  ;(async () => {
    const deadline = Date.now() + settleTimeoutMs
    try {
      while (Date.now() < deadline) {
        await sleep(300)
        const latest = await readSessionEvents(sessionController, sessionId, AbortSignal.timeout(5_000)).catch(() => null)
        if (latest === null) continue
        const deliveredIndex = latest.findIndex(event => event?.type === 'user/message' && event.data?.source?.rpcId === requestId)
        if (deliveredIndex < 0) continue
        const ended = latest.slice(deliveredIndex + 1).some(event => event?.type === 'turn/end')
        if (!ended) continue
        executionStore.update(recordId, next => {
          const current = next.boardContinue
          if (current?.requestId === requestId && (current.status === 'requested' || current.status === 'delivered')) {
            next.boardContinue = { ...current, status: 'settled', updatedAt: new Date().toISOString() }
          }
        })
        break
      }
    } catch { /* follower is best-effort; the settle listener owns the lift */ }
    try { if (typeof afterSettled === 'function') await afterSettled() } catch { /* never surface on the UI path */ }
  })()
}
