// Production supervision loop for Ghost-Hive (T50a).
//
// It owns the same persisted ledger as the T49 supervisor, watches managed
// intake/execution records, and runs active checks on persisted staggered
// five-minute slots (anomalies may preempt, waiting/paused/completed targets
// stop checking). Timers exist only while a managed task exists and are
// cancellable on dispose. A confirmed stall may stop automatic advance while
// the native session and its seat remain intact.
import path from 'node:path'
import { serviceSelection } from './model-settings.js'
import { execFile } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { isDeepStrictEqual, promisify } from 'node:util'
import { inspectWorktree } from './reuse/executor-reuse.js'
import { testCommandDigest } from './review.js'
import { openSupervisorStore, superviseNativeIssue, fallbackTargets, supervisionTargetState, initialStaggerDue, nextStaggerDue, stopAutomaticAdvance, reviewIsActive, analyzeStallConfirmation, noGainRepeats, summarizeSupervisionStatus, explicitSupervisionAnomalies, FALLBACK_INTERVAL_MS } from './supervisor.js'
import { buildManagedSupervisionTarget } from './supervision-session.js'
import { openInspectionHistoryStore } from './inspection-history.js'
import { MAX_SUPERVISED_TEST_RUNS, selectFormalRoleTargets } from './supervision-targets.js'
import { noticeMessage } from './reminders.js'
import { readCurrentTurnUserText } from './github-issue.js'
import { withOwningPlan, parseAcceptanceItems, planManualGate, summarizeUserTurns, boardContinueAutomaticIds } from './resume-guidance.js'
import { spaceLifecycleOf } from './store.js'
import { readHead } from './async-git.js'
import { readHandoffProgress, planHandoffRecall, recallResolved, shouldResolveRecallState } from './supervision/handoff.js'
import { openFollowupVerificationStore, planFollowupVerification, classifyFollowupVerification, summarizeFollowupVerification, findingSummaries } from './supervision/followup.js'
import { PLAN_WAIT_KIND } from './supervision/plan-continuation.js'
import { isSummaryIntake } from './owner/convert.js'

const execGit = promisify(execFile)

// Only reference command text already present in this issue. Never include
// arbitrary command arguments or tool output in another role's prompt.
function markedCommandRange(task, run) {
  const sameSession = event => event.sessionId == null || event.sessionId === run.sessionId
  const call = task.events.find(e => e.seq === run.callSeq && e.type === 'tool/call' && sameSession(e))?.data
  if (call?.name !== 'bash' || !run.rootCallId || call.callId !== run.rootCallId) return
  const result = task.events.find(e => e.seq > run.callSeq && e.type === 'tool/result' && sameSession(e)
    && e.data?.message?.toolCallId === run.rootCallId)?.data
  if (!result || result.turn !== call.turn || result.step !== call.step || result.message.isError !== false) return
  const source = result.message.source
  if (source && (source.kind !== 'tool' || source.callId !== run.rootCallId)) return
  let args = call.arguments
  if (typeof args === 'string') { try { args = JSON.parse(args) } catch { return } }
  if (args?.run_in_background || typeof args?.command !== 'string') return
  const command = args.command.trimEnd().match(/^# \[HIVE-TEST\]\r?\n([^\r\n]+)$/u)?.[1]
  const body = task.intake.bodyExcerpt?.trim()
  if (!command || !body || task.intake.bodyTruncated || testCommandDigest(args.command) !== run.commandDigest) return
  const start = body.indexOf(command)
  if (start >= 0) return [start, start + command.length]
}

function isCanonicalDirectory(dir) {
  try { return !!dir && realpathSync(dir) === dir } catch { return false }
}

async function testSnapshot(target, tasks, worktreeStore, readEvents, scanned) {
  const tests = target?.evidenceContext?.tests
  if (!tests?.length || !target.requirement?.complete) return
  const snapshot = []
  const sessions = new Map()
  for (const test of tests) {
    const task = tasks.find(t => t.role === 'executor' && t.record.issueKey === test.issueKey && t.record.spaceId === target.evidenceContext.spaceId)
    const entry = { ...test }
    snapshot.push(entry)
    if (!task || task.intake.spaceId !== task.record.spaceId) continue
    const { record } = task
    const worktree = worktreeStore?.getByIssue?.(record.repoKey, record.number)
    const run = record.testRuns?.find(r => r.sessionId === record.sessionId && r.cwd === record.worktreePath && r.branch === test.branch
      && r.head === test.head && r.callSeq === test.callSeq && r.exitCode === test.exitCode)
    if (!run || worktree?.spaceId !== record.spaceId || worktree.repoKey !== record.repoKey || worktree.number !== record.number || worktree.branch !== test.branch
      || worktree.path !== record.worktreePath || !isCanonicalDirectory(worktree.path)) continue
    const prior = scanned.find(t => t.role === 'executor' && t.record.id === record.id && t.record.spaceId === record.spaceId
      && t.record.sessionId === record.sessionId && t.eventsReadable)
    let range = prior && markedCommandRange({ intake: task.intake, events: prior.events }, run)
    if (!range) {
      if (!sessions.has(record.sessionId)) {
        let events
        try { events = await readEvents?.(record.sessionId) } catch { /* no command proof */ }
        sessions.set(record.sessionId, Array.isArray(events) ? events : [])
      }
      range = markedCommandRange({ intake: task.intake, events: sessions.get(record.sessionId) }, run)
    }
    if (range) {
      entry.markedCommandRange = range
      const body = task.intake.bodyExcerpt.trim()
      const text = target.requirement.text
      const offset = text.indexOf(body)
      if (offset >= 0 && offset === text.lastIndexOf(body)) entry.bodyRange = [offset, offset + body.length]
    }
    const checked = await inspectWorktree({ worktreePath: worktree.path, branch: test.branch, candidate: test.head,
      exec: (cwd, args) => execGit('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'status.showUntrackedFiles=all', ...args],
        { cwd, timeout: 5000 }) })
    if (checked.ok) entry.cleanAtScan = true
  }
  return snapshot
}

const DEFAULT_DEBOUNCE_MS = 400
export const DEFAULT_SUPERVISION_CONCURRENCY = 1

export function normalizeSupervisionConcurrency(value) {
  const number = Number(value)
  return Number.isSafeInteger(number) && number >= 1 ? number : DEFAULT_SUPERVISION_CONCURRENCY
}
const OFFLINE_BLOCKING = new Set(['offline', 'waiting-remote', 'user-decision', 'reconciled-wait'])

/**
 * Unified production supervision model configuration (T60c).
 * Both shapes are accepted: flat supervisor* fields and config.supervision.*.
 * Conflict priority: an explicitly present flat field (!== undefined) always
 * wins over its config.supervision counterpart; nested fields fill the rest.
 */
export function resolveSupervisionConfig(config = {}) {
  const nested = config && typeof config.supervision === 'object' && config.supervision !== null ? config.supervision : {}
  const pick = (flat, nest) => flat !== undefined ? flat : nest
  const str = value => typeof value === 'string' ? value : ''
  const timeoutRaw = pick(config?.supervisorTimeoutMs, nested.timeoutMs)
  const fallbackRaw = pick(config?.supervisorFallbackMs, nested.fallbackIntervalMs)
  const concurrencyRaw = pick(config?.supervisorConcurrency, nested.concurrency)
  return {
    enabled: pick(config?.supervisorEnabled, nested.enabled) !== false,
    provider: str(pick(config?.supervisorProvider, nested.provider)),
    model: str(pick(config?.supervisorModel, nested.model)),
    timeoutMs: Number.isSafeInteger(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : undefined,
    fallbackIntervalMs: Number.isSafeInteger(fallbackRaw) && fallbackRaw > 0 ? fallbackRaw : undefined,
    concurrency: normalizeSupervisionConcurrency(concurrencyRaw),
  }
}

export function createSupervisionService({
  stateDir,
  intakeStore = null,
  executionStore = null,
  worktreeStore = null,
  reviewStore = null,
  adjudicationStore = null,
  consult = null,
  arrangementStore = null,
  offlineStore = null,
  nativeServices = null,
  spaces = null,
  reminders = null,
  lifecycleGate = null,
  config = {},
  supervisionSessions = null,
  diagnosis = null,
  readEvents = null,
  readIssuePlan = null,
  participationStore = null,
  requestHandoffRecall = null,
  now = Date.now,
  isPaused = null,
  timers = { setTimeout, clearTimeout },
  debounceMs = DEFAULT_DEBOUNCE_MS,
  logger = null,
} = {}) {
  if (typeof stateDir !== 'string' || stateDir === '') throw new Error('dsh-ghost-hive: supervision needs a state directory')
  const store = openSupervisorStore(path.join(stateDir, 'supervision.json'))
  // #120: bounded per-space inspection history. The native session itself is
  // owned by the Host and is never shortened or deleted by this ledger.
  const inspectionHistory = openInspectionHistoryStore(path.join(stateDir, 'inspection-history.json'))
  const followupStore = openFollowupVerificationStore(path.join(stateDir, 'supervision-followups.json'))
  const activeParticipationOf = issueKey => {
    if (typeof participationStore?.getIssue !== 'function' || !issueKey) return null
    const entry = participationStore.getIssue(issueKey)
    if (!entry || !Array.isArray(entry.assignments)) return null
    return entry.assignments.some(item => item && item.status !== 'cancelled') ? entry : null
  }
  const settings = {
    enabled: config.enabled !== false,
    ...serviceSelection(config),
    timeoutMs: Number.isSafeInteger(config.timeoutMs) && config.timeoutMs > 0 ? config.timeoutMs : undefined,
    fallbackIntervalMs: Number.isSafeInteger(config.fallbackIntervalMs) && config.fallbackIntervalMs > 0 ? config.fallbackIntervalMs : FALLBACK_INTERVAL_MS,
    concurrency: normalizeSupervisionConcurrency(config.concurrency),
  }
  const selection = () => serviceSelection(settings)
  const setSelection = next => {
    delete settings.reasoningEffort
    Object.assign(settings, serviceSelection(next))
    return selection()
  }
  // Active global close: settle open offline interruptions once at startup so reminders never alert for a user-closed state.
  if (settings.enabled === false) store.closeOpenInterruptions()
  let fallbackTimer = null
  let fallbackArmedFor = null
  let debounceTimer = null
  let disposed = false
  let lastSummary = null
  const activeChecks = new Set()
  const shutdown = new AbortController()
  // #121: one global slot pool shared by every overlapping scan (periodic,
  // immediate, event). A reserved target holds its activeChecks entry until
  // its slot finishes, so neither a second scan nor a queued worker can enter
  // the same target twice or exceed the configured concurrency.
  const checkSlots = { running: 0, waiters: [] }
  function makeRelease() {
    let released = false
    return () => {
      if (released) return
      released = true
      const next = checkSlots.waiters.shift()
      if (next) next(makeRelease())
      else checkSlots.running = Math.max(0, checkSlots.running - 1)
    }
  }
  function acquireCheckSlot() {
    const limit = Math.max(1, settings.concurrency)
    if (checkSlots.running < limit) {
      checkSlots.running += 1
      return Promise.resolve(makeRelease())
    }
    return new Promise(resolve => checkSlots.waiters.push(resolve))
  }

  const overallPaused = () => {
    if (typeof isPaused !== 'function') return false
    try { return isPaused() === true } catch { return true }
  }
  const native = () => (typeof nativeServices === 'function' ? nativeServices() : nativeServices) ?? {}

  function offlineBlockedOf(record) {
    const episode = offlineStore?.getByIssue?.(record.repoKey, record.number) ?? null
    return episode !== null && OFFLINE_BLOCKING.has(episode.state)
  }

  async function readNativeFacts(sessionId) {
    const controller = native().sessionController
    if (!controller || typeof controller.state !== 'function' || typeof sessionId !== 'string' || sessionId === '') return { readable: false }
    try {
      const state = await controller.state({ sessionId }, AbortSignal.timeout(5000))
      return {
        readable: true,
        running: state?.running === true,
        pendingInput: Array.isArray(state?.pendingInput) ? state.pendingInput.map(item => String(item)) : [],
        queueLength: Array.isArray(state?.queue) ? state.queue.length : 0,
      }
    } catch { return { readable: false } }
  }

  // Only the bounded native test list may advance. Rebuild the expected window
  // so edits to previous receipts or any other target field still veto a refresh.
  function canRefreshExecutor(previous, fresh, delivery) {
    if (!fresh) return false
    if (isDeepStrictEqual(previous, fresh)) return true
    const progress = previous.evidenceContext.progress
    if (delivery?.status !== 'accepted' || delivery.sessionId !== previous.sessionId
      || !Number.isSafeInteger(delivery.userSeq) || delivery.endSeq != null) return false
    const tests = fresh.evidenceContext.progress.tests
    const last = progress.tests.at(-1)
    // With no earlier receipt, the first native run anchors the commit for this batch.
    const head = last ? last.head : tests[0]?.head
    if (!head || (last && !Number.isSafeInteger(last.callSeq))) return false
    const start = last ? tests.findIndex(test => test.callSeq === last.callSeq) + 1 : 0
    if ((last && start === 0) || start === tests.length) return false
    let seq = Math.max(last?.callSeq ?? 0, delivery.userSeq)
    const added = tests.slice(start)
    for (const test of added) {
      if (test.head !== head || !Number.isSafeInteger(test.callSeq) || test.callSeq <= seq) return false
      seq = test.callSeq
    }
    const expected = structuredClone(previous)
    expected.evidenceContext.progress.tests = [...progress.tests, ...added].slice(-MAX_SUPERVISED_TEST_RUNS)
    return isDeepStrictEqual(expected, fresh)
  }

  function sameExecutionRound(a, b) {
    return a && b && a.id === b.id && a.sessionId === b.sessionId
      && a.seats?.at(-1)?.id === b.seats?.at(-1)?.id && a.seats?.at(-1)?.status === b.seats?.at(-1)?.status
      && a.deliveries?.at(-1)?.id === b.deliveries?.at(-1)?.id && a.deliveries?.at(-1)?.endSeq === b.deliveries?.at(-1)?.endSeq
  }

  // Deterministic omission-handoff reconciliation (#198). It only records a
  // durable recall marker (or resolves an existing one); the capacity service
  // owns seat acquisition and the actual delivery to the current executor.
  async function reconcileHandoffRecall(task, nowMs) {
    const record = task.record
    const intake = task.intake
    if (!record || !intake || !executionStore || typeof executionStore.update !== 'function' || typeof executionStore.getById !== 'function') return null
    // Automatic recall is itself an automatic action: respect the persisted Hive
    // disable/stop gate and the target space's lifecycle before any side effect.
    const blocked = () => {
      if (disposed || overallPaused() || store.get(record.issueKey)?.enabled === false || lifecycleGate && typeof lifecycleGate.canAct === 'function' && lifecycleGate.canAct() !== true) {
        return { issueKey: record.issueKey, action: 'skip', state: 'hive-disabled', category: 'real-wait', suppressed: false, reason: 'Hive 生命周期闸门未开放（已停用或暂停），不登记或触发找回' }
      }
      const targetSpace = typeof spaces?.getSpace === 'function' ? spaces.getSpace(intake.spaceId ?? record.spaceId) : null
      if (typeof spaces?.getSpace === 'function' && (!targetSpace || spaceLifecycleOf(targetSpace) !== 'active')) {
        const lifecycleState = targetSpace ? spaceLifecycleOf(targetSpace) : 'removed'
        return { issueKey: record.issueKey, action: 'skip', state: 'space-' + lifecycleState, category: 'real-wait', suppressed: false, reason: '目标空间' + lifecycleState + '，不自动找回执行者' }
      }
      return null
    }
    const initialHold = blocked()
    if (initialHold) return initialHold
    if (isSummaryIntake(intake) || Boolean(record?.convertedToSummary)) {
      return { issueKey: record.issueKey, action: 'skip', state: 'summary-only', category: 'real-wait', suppressed: false, reason: '工单已转为纯汇总，不再找回或唤醒原执行者' }
    }
    const markerBefore = record.handoffRecall ?? null
    const activeParticipation = activeParticipationOf(record.issueKey)
    const hasPlanContext = task.issuePlan !== undefined || record.safeWait?.kind === PLAN_WAIT_KIND || Boolean(record.planContinuation) || Boolean(activeParticipation)
    if (markerBefore === null && !hasPlanContext) {
      if (intake.bodyTruncated === true) return null
      const items = parseAcceptanceItems(intake.bodyExcerpt ?? '')
      if (items.length === 0 || items.every(item => item.done)) return null
    }
    const latest = executionStore.getById(record.id) ?? record
    const markerNow = latest.handoffRecall ?? null
    if (latest.sessionId !== record.sessionId) return { issueKey: latest.issueKey, action: 'skip', state: 'stale', category: 'unknown', suppressed: true, reason: '执行会话在扫描期间已变化' }
    if (Date.parse(markerNow?.requestedAt) > nowMs || JSON.stringify(markerBefore) !== JSON.stringify(markerNow)
      || !sameExecutionRound(record, latest)) return null
    // Recompute the manual stop/read-only questioning gate from the live native
    // events as well as the persisted snapshot. A gate that has not been written
    // yet still suppresses the recall; here it is deliberately NOT persisted so
    // supervision scanning remains side-effect free for user-held work.
    const liveEvents = Array.isArray(task.events) ? task.events : []
    const persistedGate = latest.manualGate ?? null
    const freshGate = planManualGate({ gate: persistedGate, turns: summarizeUserTurns(liveEvents, (latest.deliveries ?? []).map(delivery => delivery.id), { includeOpen: true, extraAutomaticIds: boardContinueAutomaticIds(latest), humanEvents: native().userEvents?.(liveEvents, latest.sessionId, latest.spaceId) }) })
    const liveManualGate = freshGate.gate ?? persistedGate
    if (liveManualGate && liveManualGate.active === true) {
      const label = liveManualGate.reason === 'questioning' ? '用户连续只读提问' : '人工停止/暂停'
      return { issueKey: latest.issueKey, action: 'skip', state: 'stopped', category: 'real-wait', suppressed: false, reason: label + '门保持有效，不自动找回执行者', manualGate: liveManualGate }
    }
    const nativeFacts = await readNativeFacts(latest.sessionId)
    const changed = blocked()
    if (changed) return changed
    let issuePlan = task.issuePlan
    if (issuePlan === undefined && typeof readIssuePlan === 'function'
      && latest.seats?.at(-1)?.status === 'released'
      && latest.deliveries?.at(-1)?.endKind === 'completed') {
      try {
        issuePlan = await readIssuePlan({ ...task, record: latest, intake })
      } catch (error) {
        issuePlan = { status: 'unreadable', reason: String(error?.message ?? error).slice(0, 160), comment: null, plan: null }
      }
      const changedAfterPlan = blocked()
      if (changedAfterPlan) return changedAfterPlan
    }
    const reviewNow = () => reviewStore?.getLatestByIssue?.(latest.repoKey, latest.number) ?? task.review ?? null
    const review = reviewNow()
    const headCommit = await readHead(latest.worktreePath)
    const handoffProgress = await readHandoffProgress(latest, review, headCommit)
    const held = blocked()
    if (held) return held
    if (!isDeepStrictEqual(review, reviewNow())) return null
    const refreshed = executionStore.getById(record.id)
    if (!sameExecutionRound(refreshed, latest) || JSON.stringify(refreshed.handoffRecall ?? null) !== JSON.stringify(markerNow)) return null
    const evidence = {
      body: intake.bodyTruncated === true ? undefined : (intake.bodyExcerpt ?? ''),
      issueState: intake.issueState ?? null,
      events: liveEvents,
      eventsReadable: task.eventsReadable === true,
      headCommit, handoffProgress,
      manualGate: liveManualGate ?? null,
      nativeUnreadable: !nativeFacts.readable,
      nativeRunning: nativeFacts.running === true,
      queueLength: nativeFacts.queueLength ?? 0,
      pendingInput: nativeFacts.pendingInput ?? [],
      offlineBlocked: offlineBlockedOf(latest),
      ...(issuePlan !== undefined ? { issuePlan } : {}),
      ...(activeParticipation ? { participation: activeParticipation } : {}),
    }
    const decision = planHandoffRecall({ record: latest, intake: withOwningPlan(intake, intakeStore), review, evidence, now: nowMs })
    const issueKey = latest.issueKey
    const followupPlan = planFollowupVerification({ record: latest, marker: markerNow, decision, now: nowMs })
    let followup = null
    if (followupPlan.action === 'verify') {
      const ensured = followupStore.ensure(followupPlan.request, new Date(nowMs).toISOString())
      followup = ensured.record
      const dueForRetry = followup.status === 'pending-retry' && Number.isSafeInteger(task.entry?.nextDueAt) && task.entry.nextDueAt <= nowMs
      // Only the first unverified observation preempts its slot. A failed
      // observation retries on the target's normal staggered slot.
      task.followupPending = followup.status === 'requested' || dueForRetry
      if (task.followupPending) task.followupId = followup.id
    }
    if (decision.action === 'request-requeue') {
      const proposal = decision.proposal
      let applied = false
      try {
        executionStore.update(latest.id, next => {
          if (next.sessionId !== latest.sessionId) return
          if (next.seats?.at(-1)?.status !== 'released') return
          if ((next.deliveries?.at(-1)?.id ?? null) !== (latest.deliveries?.at(-1)?.id ?? null)) return
          if (JSON.stringify(next.handoffRecall ?? null) !== JSON.stringify(markerBefore)) return
          const previous = next.handoffRecall
          if (previous?.status === 'resolved' && previous.deliveryId && previous.deliveredAt && previous.attempts >= 1) {
            const settled = next.deliveries?.find(item => item?.id === previous.deliveryId && item.sessionId === previous.targetSessionId && !item.superseded)
            if (settled) {
              settled.handoffRecallProof = {
                deliveryId: previous.deliveryId, issueKey: next.issueKey,
                status: previous.status, kind: previous.kind, requestedBy: previous.requestedBy,
                targetSessionId: previous.targetSessionId, attempts: previous.attempts,
                requestedAt: previous.requestedAt, deliveredAt: previous.deliveredAt,
                resolvedAt: previous.resolvedAt, resolvedReason: previous.resolvedReason,
              }
            }
          }
          next.handoffRecall = proposal
          applied = true
        })
      } catch (error) {
        logger?.warn?.('dsh-ghost-hive handoff recall request: ' + (error?.stack ?? error))
        return { issueKey, action: 'error', state: 'store-error', category: decision.category, suppressed: false, reason: String(error?.message ?? error).slice(0, 300) }
      }
      if (!applied) return { issueKey, action: 'skip', state: 'stale', category: decision.category, suppressed: true, reason: '执行现场在扫描期间发生变化，未登记找回请求' }
      let callback = 'no-callback'
      if (typeof requestHandoffRecall === 'function') {
        callback = 'queued'
        try { await requestHandoffRecall({ issueKey, spaceId: intake.spaceId ?? latest.spaceId, marker: proposal, record: executionStore.getById(latest.id) ?? latest, intake }) }
        catch (error) { callback = 'callback-failed'; logger?.warn?.('dsh-ghost-hive handoff recall callback: ' + (error?.stack ?? error)) }
      }
      return { issueKey, action: 'requested', state: decision.state, category: decision.category, deliveryId: proposal.deliveryId, targetSessionId: proposal.targetSessionId, callback, suppressed: false }
    }
    if (decision.action === 'resume') {
      let callback = 'no-callback'
      if (typeof requestHandoffRecall === 'function') {
        callback = 'queued'
        try { await requestHandoffRecall({ issueKey, spaceId: intake.spaceId ?? latest.spaceId, marker: decision.marker, record: latest, intake }) }
        catch (error) { callback = 'callback-failed'; logger?.warn?.('dsh-ghost-hive handoff recall callback: ' + (error?.stack ?? error)) }
      }
      return { issueKey, action: 'queued', state: decision.state, category: decision.category, deliveryId: decision.deliveryId, targetSessionId: decision.targetSessionId, callback, suppressed: false }
    }
    if (markerNow && (markerNow.status === 'requested' || markerNow.status === 'delivered') && shouldResolveRecallState(decision.state)) {
      let applied = false
      try {
        executionStore.update(latest.id, next => {
          if (JSON.stringify(next.handoffRecall ?? null) !== JSON.stringify(markerNow)) return
          next.handoffRecall = recallResolved({ marker: next.handoffRecall, reason: decision.state + ': ' + decision.reason, at: new Date(nowMs).toISOString() })
          applied = true
        })
      } catch (error) { logger?.warn?.('dsh-ghost-hive handoff recall resolve: ' + (error?.stack ?? error)) }
      if (applied && decision.state !== 'plan-step-ready') return { issueKey, action: 'resolved', state: decision.state, category: decision.category, deliveryId: markerNow.deliveryId ?? null, reason: decision.reason, suppressed: false }
    }
    if (decision.state === 'plan-step-ready' && decision.planContinuation) {
      let callback = 'no-callback'
      if (typeof requestHandoffRecall === 'function') {
        callback = 'queued'
        try { await requestHandoffRecall({ issueKey, spaceId: intake.spaceId ?? latest.spaceId, planContinuation: decision.planContinuation, record: executionStore.getById(latest.id) ?? latest, intake }) }
        catch (error) { callback = 'callback-failed'; logger?.warn?.('dsh-ghost-hive plan continuation wake: ' + (error?.stack ?? error)) }
      }
      return { issueKey, action: 'queued', state: decision.state, category: decision.category, deliveryId: decision.planContinuation.deliveryId, targetSessionId: decision.planContinuation.sessionId, callback, suppressed: false, reason: decision.reason }
    }
    return { issueKey, action: decision.suppressed === true ? 'suppressed' : 'skip', state: decision.state, category: decision.category, deliveryId: decision.deliveryId ?? markerNow?.deliveryId ?? null, suppressed: decision.suppressed === true, reason: decision.reason, ...(followup ? { followup: summarizeFollowupVerification(followup) } : {}) }
  }

  async function resolveAgent(sessionId) {
    const services = native()
    const agents = services.agents
    if (agents && typeof agents.get === 'function') {
      const live = agents.get(sessionId)
      if (live !== undefined && live !== null) return live
    }
    const controller = services.sessionController
    if (controller && typeof controller.resolveAgent === 'function') {
      const found = await controller.resolveAgent(sessionId)
      if (found !== null && typeof found === 'object' && 'error' in found) throw found.error
      if (found?.agent !== undefined) return found.agent
    }
    return null
  }

  // Non-waking native correction: Agent.inject only, never sessionController.prompt.
  async function deliverStallCorrection(task, message) {
    const at = new Date(now()).toISOString()
    const sessionId = task.record?.sessionId ?? task.record?.sessions?.at(-1)?.sessionId ?? null
    if (!sessionId) return { status: 'unavailable', error: 'no managed execution session', at }
    try {
      const agent = await resolveAgent(sessionId)
      if (!agent || typeof agent.inject !== 'function') return { status: 'unavailable', error: 'managed session has no live agent', sessionId, at }
      if (typeof agent.status === 'string' && agent.status !== 'idle') return { status: 'pending', error: 'agent is mid-turn; correction deferred', sessionId, at }
      const { repoKey, number, issueKey } = task.record
      if (reviewIsActive(reviewStore?.getLatestByIssue?.(repoKey, number)) || executionStore.getByIssue(repoKey, number)?.sessionId !== sessionId) {
        return { status: 'pending', error: 'correction awaits a current execution session outside independent review', sessionId, at }
      }
      store.markCorrectionDelivery(issueKey, { status: 'sending', sessionId, at })
      agent.inject(noticeMessage([{ type: 'text', text: message }], { kind: 'hive-stall-correction', form: 'notice', summary: '无收益重复纠偏' }))
      return { status: 'delivered', sessionId, at }
    } catch (error) {
      return { status: 'unavailable', error: String(error?.message ?? error).slice(0, 500), sessionId, at }
    }
  }

  // The confirmer must be a real native owner/independent session whose CURRENT
  // user turn explicitly authorizes the stop. Model text and old samples never do.
  async function verifyStallConfirmer({ issueKey, by, userInstruction, executorSessionId }) {
    const services = native()
    const controller = services.sessionController
    if (!controller || typeof controller.list !== 'function') throw new Error('dsh-ghost-hive: native session list unavailable; confirmer cannot be verified.')
    const listed = await controller.list({}, AbortSignal.timeout(30_000))
    const rows = Array.isArray(listed?.items) ? listed.items : []
    const byId = new Map(rows.map(row => [row.sessionId, row]))
    if (!byId.has(by)) throw new Error('dsh-ghost-hive: confirmer session ' + by + ' is not in the native session list.')
    if (by === executorSessionId) throw new Error('dsh-ghost-hive: the executor cannot confirm its own stall.')
    const lineageOf = start => {
      const seen = new Set()
      let cursor = start
      while (cursor && !seen.has(cursor) && seen.size < 64) {
        seen.add(cursor)
        const parent = byId.get(cursor)?.parentSessionId ?? null
        if (parent !== null && !byId.has(parent)) throw new Error('dsh-ghost-hive: lineage incomplete at ' + parent + '.')
        cursor = parent
      }
      return seen
    }
    if (executorSessionId) {
      if (lineageOf(by).has(executorSessionId)) throw new Error('dsh-ghost-hive: confirmer is in the executor lineage.')
      if (lineageOf(executorSessionId).has(by)) throw new Error('dsh-ghost-hive: confirmer is an ancestor of the executor.')
    }
    const intake = intakeStore.listTakeovers().find(item => item.repoKey + '#' + item.number === issueKey) ?? null
    if (!intake) throw new Error('dsh-ghost-hive: no managed intake for ' + issueKey + '.')
    const ownerSessionId = typeof intake.mainSessionId === 'string' && intake.mainSessionId !== '' ? intake.mainSessionId : null
    const isOwner = ownerSessionId !== null && by === ownerSessionId
    const registry = services.workspaceRegistry
    const space = spaces?.getSpace?.(intake.spaceId) ?? null
    const primary = space ? (space.multiRepoMode ? space.coordinationRepo : space.repo) : null
    const workspace = primary?.workspaceId ? registry?.list?.().find(item => item.id === primary.workspaceId) : null
    if (!isOwner || !workspace?.sessionIds?.includes(by)) {
      throw new Error('dsh-ghost-hive: 当前确认者必须是仍绑定在协调工作区的已登记总管。')
    }
    const agent = await resolveAgent(by)
    const currentText = await readCurrentTurnUserText(agent, { requireOpen: true })
    const instruction = typeof userInstruction === 'string' ? userInstruction.trim() : ''
    if (instruction === '' || currentText.trim() !== instruction) throw new Error('dsh-ghost-hive: the instruction is not the current real user turn of ' + by + '.')
    const decision = analyzeStallConfirmation(currentText, issueKey)
    if (!decision.authorized) throw new Error('dsh-ghost-hive: user instruction is not an explicit stop confirmation (' + decision.reason + ').')
    return { by, role: 'owner' }
  }

  const listExecutorTasks = () => {
    const intakes = typeof intakeStore?.listTakeovers === 'function' ? intakeStore.listTakeovers() : []
    const executions = typeof executionStore?.list === 'function' ? executionStore.list() : []
    const byKey = new Map(executions.map(record => [String(record.issueKey), record]))
    return intakes
      .map(intake => ({ role: 'executor', intake, record: byKey.get(intake.repoKey + '#' + intake.number) ?? null }))
      .filter(task => task.record !== null)
  }

  // Formal non-execution roles (#116): review, space-manager, repo-owner and
  // arbitration are selected from persisted Hive registrations. Subagents,
  // temporary diagnosticians, supervisors themselves and ordinary sessions
  // are never enumerated as separate targets.
  function listRoleTasks({ sessionRows = [] } = {}) {
    const spaceList = typeof spaces?.listSpaces === 'function' ? spaces.listSpaces({ includeArchived: true }) : []
    if (!Array.isArray(spaceList) || spaceList.length === 0) return []
    const observer = typeof supervisionSessions === 'function' ? supervisionSessions() : supervisionSessions
    let supervisorIds = []
    try {
      const loaded = observer?.store?.load?.() ?? null
      if (loaded && typeof loaded === 'object') {
        supervisorIds = [...Object.values(loaded.relations ?? {}), ...(Array.isArray(loaded.retired) ? loaded.retired : [])]
          .map(item => item?.sessionId ?? item?.supervisorSessionId).filter(id => typeof id === 'string' && id !== '')
      }
    } catch { supervisorIds = [] }
    let temporaryIds = []
    try { if (typeof diagnosis?.temporarySessionIds === 'function') temporaryIds = diagnosis.temporarySessionIds() } catch { temporaryIds = [] }
    const intakes = typeof intakeStore?.listTakeovers === 'function' ? intakeStore.listTakeovers() : []
    const executions = typeof executionStore?.list === 'function' ? executionStore.list() : []
    const reviews = typeof reviewStore?.list === 'function' ? reviewStore.list() : []
    const adjudications = typeof adjudicationStore?.list === 'function' ? adjudicationStore.list() : []
    const selected = selectFormalRoleTargets({
      spaces: spaceList, intakes, executions, reviews, adjudications,
      pendingConsults: consult?.pendingOwnerConsults?.() ?? [],
      arrangements: arrangementStore?.list?.() ?? [],
      workspaceRegistry: native().workspaceRegistry ?? null,
      supervisorSessionIds: supervisorIds, temporarySessionIds: temporaryIds, sessionRows,
    })
    return selected.targets.map(target => ({
      role: target.role, targetError: target.targetError, targetInput: target.targetError ? { error: target.targetError, target: null } : { error: null, target: target.target },
      record: target.record, intake: target.intake, worktree: null, review: null, disposition: target.disposition, space: target.space,
    }))
  }
  const listTasks = (options = {}) => [...listExecutorTasks(), ...listRoleTasks(options)]

  // #121 per-target control snapshot. It only reads the supervision ledger and
  // managed-task registrations; it never calls a model, writes execution state
  // or changes a development session.
  function targetControlOf(task, entry) {
    const record = task.record
    const intake = task.intake ?? null
    const spaceId = intake?.spaceId ?? record.spaceId ?? null
    const space = typeof spaceId === 'string' && spaceId !== '' ? (spaces?.getSpace?.(spaceId) ?? null) : null
    const disposition = task.disposition ?? supervisionTargetState({ record, intake, space })
    const configured = settings.provider !== '' && settings.model !== ''
    const enabled = entry ? entry.enabled !== false : true
    const paused = !enabled || entry?.status === 'disabled'
    const isOverallPaused = overallPaused()
    return {
      issueKey: record.issueKey,
      role: task.role ?? 'executor',
      spaceId,
      title: typeof intake?.title === 'string' && intake.title !== '' ? intake.title : null,
      paused,
      enabled,
      inFlight: activeChecks.has(record.issueKey),
      checkable: !paused && settings.enabled !== false && configured && !isOverallPaused && disposition.checkable,
      state: paused ? 'paused' : disposition.state,
      reason: paused ? 'paused' : (settings.enabled === false ? 'global-switch-off' : (!configured ? 'not-configured' : (isOverallPaused ? 'overall-paused' : disposition.reason))),
      status: entry?.status ?? 'waiting',
      lastCheckedAt: entry?.lastCheckedAt ?? null,
      ...(entry?.lastQueuedSkip && entry.lastQueuedSkip.spaceId === spaceId && entry.lastQueuedSkip.sessionId === record.sessionId
        ? { lastQueuedSkip: entry.lastQueuedSkip } : {}),
      nextDueAt: entry?.nextDueAt ?? null,
      targetSessionId: typeof record.sessionId === 'string' && record.sessionId !== '' ? record.sessionId : null,
    }
  }
  function listTargetControls({ allowedSpaceIds = null } = {}) {
    const allowed = Array.isArray(allowedSpaceIds) ? new Set(allowedSpaceIds) : null
    const entries = new Map(store.list().map(entry => [entry.issueKey, entry]))
    const controls = []
    for (const task of listTasks()) {
      const record = task.record
      if (!record || typeof record.issueKey !== 'string') continue
      const spaceId = task.intake?.spaceId ?? record.spaceId ?? null
      if (allowed !== null && !allowed.has(spaceId)) continue
      controls.push(targetControlOf(task, entries.get(record.issueKey) ?? null))
    }
    return controls
  }
  function findManagedTask(issueKey) {
    return listTasks().find(task => task.record?.issueKey === issueKey) ?? null
  }
  /**
   * Pause or resume patrol for exactly one managed target. Only the
   * supervision ledger changes: development seats, execution records and
   * other targets are untouched. Resume keeps the watermark and the target's
   * existing supervision relation so the same supervisor session is reused.
   */
  function setTargetPaused(issueKey, paused) {
    if (typeof issueKey !== 'string' || issueKey.trim() === '') {
      const error = new Error('dsh-ghost-hive: a managed issue key is required')
      error.code = 'target-not-found'
      throw error
    }
    if (typeof paused !== 'boolean') {
      const error = new Error('dsh-ghost-hive: paused must be a boolean')
      error.code = 'invalid-input'
      throw error
    }
    const task = findManagedTask(issueKey)
    if (!task) {
      const error = new Error('dsh-ghost-hive: no managed patrol target for ' + issueKey)
      error.code = 'target-not-found'
      throw error
    }
    const entry = store.setEnabled(issueKey, !paused)
    if (!paused) {
      const nowMs = now()
      if (entry.nextDueAt === null || entry.nextDueAt === undefined || entry.nextDueAt < nowMs) store.setNextDueAt(issueKey, nowMs)
    }
    // Re-arm from persisted state so pausing one target never delays or stops
    // another target's staggered slot.
    disarmFallback()
    armFallback()
    return targetControlOf(task, store.get(issueKey) ?? null)
  }
  /** Run one immediate check for exactly one enabled target through the shared slot pool. */
  async function checkTargetNow(issueKey, options = {}) {
    if (typeof issueKey !== 'string' || issueKey.trim() === '') {
      const error = new Error('dsh-ghost-hive: a managed issue key is required')
      error.code = 'target-not-found'
      throw error
    }
    if (!findManagedTask(issueKey)) {
      const error = new Error('dsh-ghost-hive: no managed patrol target for ' + issueKey)
      error.code = 'target-not-found'
      throw error
    }
    const scanOptions = { issueKeys: [issueKey], force: true, immediate: true }
    if (Number.isSafeInteger(options.now)) scanOptions.now = options.now
    return runScan('manual', scanOptions)
  }

  // Arm for the earliest staggered active slot instead of blindly sleeping a
  // full period: two active targets at 0/half phases must actually be checked
  // at half-period intervals. Disabled/global-off/waiting/paused/completed and
  // in-flight targets do not pull the timer earlier (avoids busy re-entry).
  function fallbackDelay() {
    let delay = settings.fallbackIntervalMs
    if (settings.enabled === false) return delay
    const nowMs = now()
    const entries = new Map(store.list().map(entry => [entry.issueKey, entry]))
    for (const task of listTasks()) {
      const { record, intake } = task
      const issueKey = record.issueKey
      const entry = entries.get(issueKey) ?? null
      if (entry?.enabled === false || entry?.status === 'disabled') continue
      if (activeChecks.has(issueKey)) continue
      const spaceId = intake?.spaceId ?? record.spaceId
      const space = typeof spaceId === 'string' && spaceId !== '' ? (spaces?.getSpace?.(spaceId) ?? null) : null
      if (!(task.disposition ?? supervisionTargetState({ record, intake, space })).checkable) continue
      if (Number.isSafeInteger(entry?.nextDueAt) && entry.nextDueAt >= 0) delay = Math.min(delay, Math.max(0, entry.nextDueAt - nowMs))
    }
    return Math.max(1000, delay)
  }
  function armFallback() {
    if (disposed) return
    if (settings.enabled === false || overallPaused()) { disarmFallback(); return }
    if (listTasks().length === 0) return
    const delay = fallbackDelay()
    const armedFor = now() + delay
    if (fallbackTimer !== null) {
      if (fallbackArmedFor !== null && fallbackArmedFor <= armedFor) return
      timers.clearTimeout(fallbackTimer)
      fallbackTimer = null
    }
    fallbackTimer = timers.setTimeout(() => {
      fallbackTimer = null
      fallbackArmedFor = null
      runScan('fallback').finally(armFallback)
    }, delay)
    fallbackArmedFor = armedFor
    fallbackTimer?.unref?.()
  }
  function disarmFallback() {
    if (fallbackTimer === null) return
    timers.clearTimeout(fallbackTimer)
    fallbackTimer = null
    fallbackArmedFor = null
  }

  async function performScan(origin, options = {}) {
    if (disposed) return { origin, managed: 0, due: 0, checked: [], skipped: 'disposed' }
    const scanStartedAt = Date.now()
    const recoverDiagnosis = async attemptedSinceMs => {
      if (!diagnosis || typeof diagnosis.recoverPending !== 'function' || disposed) return null
      try {
        return await diagnosis.recoverPending(attemptedSinceMs === null ? {} : { attemptedSince: attemptedSinceMs })
      } catch (error) {
        logger?.warn?.('dsh-ghost-hive diagnosis recovery: ' + (error?.stack ?? error))
        return null
      }
    }
    let sessionRows = []
    const nativeController = native().sessionController
    if (!Array.isArray(options.tasks) && typeof nativeController?.list === 'function') {
      try { const listed = await nativeController.list({}, AbortSignal.timeout(5000)); sessionRows = Array.isArray(listed?.items) ? listed.items : [] } catch { sessionRows = [] }
    }
    const allManaged = Array.isArray(options.tasks) ? options.tasks : listTasks({ sessionRows })
    // An immediate check narrows the same managed-task pipeline to one target;
    // it still goes through disable/wait/completion disposition and the shared
    // in-flight reservation and concurrency slots below.
    const managed = Array.isArray(options.issueKeys) && options.issueKeys.length > 0
      ? allManaged.filter(task => options.issueKeys.includes(task.record.issueKey))
      : allManaged
    if (managed.length === 0 && allManaged.length > 0 && origin === 'events') {
      return { origin, managed: 0, due: 0, checked: [], skipped: 'no-matching-tasks' }
    }
    if (managed.length === 0) {
      if (!options.immediate) disarmFallback()
      if (!options.immediate) await recoverDiagnosis(null)
      return { origin, managed: 0, due: 0, checked: [], skipped: 'no-managed-tasks' }
    }
    if (overallPaused()) {
      disarmFallback()
      return { origin, managed: managed.length, due: 0, checked: [], skipped: 'overall-paused' }
    }
    const nowMs = Number.isSafeInteger(options.now) ? options.now : now()
    if (options.immediate === true && settings.enabled === false) {
      return { origin, at: new Date(nowMs).toISOString(), managed: managed.length, due: 0, checked: [], skipped: managed.map(task => ({ issueKey: task.record.issueKey, reason: 'global-switch-off' })) }
    }
    const entries = new Map(store.list().map(entry => [entry.issueKey, entry]))
    const tasks = []
    for (let index = 0; index < managed.length; index += 1) {
      const task = managed[index]
      const { record, intake } = task
      const { events: injectedEvents, eventsReadable: injectedReadable } = task
      let events = Array.isArray(injectedEvents) ? injectedEvents : []
      let eventsReadable = Array.isArray(injectedEvents) ? injectedReadable !== false : false
      if (!Array.isArray(injectedEvents) && typeof readEvents === 'function' && typeof record.sessionId === 'string' && record.sessionId !== '') {
        try { events = await readEvents(record.sessionId); eventsReadable = Array.isArray(events); if (!eventsReadable) events = [] } catch { events = []; eventsReadable = false }
      }
      const review = task.review !== undefined ? task.review : (reviewStore?.getLatestByIssue?.(record.repoKey, record.number) ?? null)
      const worktree = task.worktree !== undefined ? task.worktree : (worktreeStore?.getByIssue?.(record.repoKey, record.number) ?? null)
      const spaceId = intake?.spaceId ?? record.spaceId
      const space = typeof spaceId === 'string' && spaceId !== '' ? (spaces?.getSpace?.(spaceId) ?? null) : null
      let entry = entries.get(record.issueKey) ?? null
      const disposition = task.disposition ?? supervisionTargetState({ record, intake, space })
      // Give every checkable target a stable phase in its first scan; persist it
      // before running so restarts and overlapping scans use the same slot.
      if (disposition.checkable && entry === null) {
        const nextDueAt = initialStaggerDue({ now: nowMs, index, count: managed.length, intervalMs: settings.fallbackIntervalMs })
        entry = store.ensure(record.issueKey, { enabled: true, nextDueAt })
        entries.set(record.issueKey, entry)
      } else if (disposition.checkable && entry !== null && (entry.nextDueAt === undefined || entry.nextDueAt === null)) {
        entry = store.setNextDueAt(record.issueKey, initialStaggerDue({ now: nowMs, index, count: managed.length, intervalMs: settings.fallbackIntervalMs }))
        entries.set(record.issueKey, entry)
      }
      if (disposition.checkable && entry !== null && typeof record.sessionId === 'string' && record.sessionId !== '' && entry.targetSessionId !== record.sessionId) {
        entry = store.setTargetSessionId(record.issueKey, record.sessionId)
        entries.set(record.issueKey, entry)
      }
      tasks.push({ ...task, role: task.role ?? 'executor', record, intake, worktree, entry, events, eventsReadable, review, space, disposition })
    }
    function recordSkip(task, reason, deliveryId = task.record.deliveries?.at(-1)?.id ?? null) {
      const { record } = task
      if (disposed || !record.sessionId) return
      try {
        store.recordQueuedSkip(record.issueKey, { reason, origin, selectedAt, at: new Date(now()).toISOString(),
          spaceId: task.intake?.spaceId ?? record.spaceId, sessionId: record.sessionId,
          deliveryId })
      } catch (error) { logger?.warn?.('dsh-ghost-hive queued skip: ' + error.message) }
    }
    function currentExecutorFor(task, queued = false) {
      const skip = (reason, deliveryId) => { if (queued) recordSkip(task, reason, deliveryId); return null }
      if (disposed || overallPaused()) return skip('paused')
      if (store.get(task.record.issueKey)?.enabled === false) return skip('disabled')
      if (Array.isArray(options.tasks)) return task
      const current = listExecutorTasks().find(item => item.record.issueKey === task.record.issueKey)
      // A queued check owns the events of one delivery, even when the next one reuses the session.
      if (!current || current.record.spaceId !== task.record.spaceId || current.intake.spaceId !== task.intake.spaceId) return skip('target-changed')
      if (!sameExecutionRound(current.record, task.record)) {
        const seat = task.record.seats?.at(-1)
        const latest = current.record.seats?.at(-1)
        const released = current.record.id === task.record.id && current.record.sessionId === task.record.sessionId
          && seat?.id && seat.id === latest?.id && seat.status === 'held' && latest.status === 'released'
        if (!released) return skip('round-changed')
        // A CI seat can be selected before its own delivery is registered.
        const delivery = current.record.deliveries?.find(d => d.id === latest.deliveryId && d.sessionId === task.record.sessionId)
        return skip('seat-released', delivery?.id ?? null)
      }
      const space = spaces?.getSpace?.(current.intake.spaceId) ?? null
      if (typeof spaces?.getSpace === 'function' && !space) return skip('target-changed')
      const disposition = supervisionTargetState({ ...current, space })
      const followup = task.followupId && current.record.status === 'settled' && disposition.state === 'completed'
        && current.intake.issueState !== 'CLOSED' && current.record.handoffRecall?.deliveryId === task.record.handoffRecall?.deliveryId
      if (!disposition.checkable && !followup) return skip(disposition.reason)
      const { repoKey, number } = current.record
      const worktree = worktreeStore?.getByIssue?.(repoKey, number) ?? null
      const review = reviewStore?.getLatestByIssue?.(repoKey, number) ?? null
      return { ...task, ...current, space, disposition, worktree, review }
    }
    const recalls = []
    for (const task of options.immediate ? [] : tasks) {
      if (task.role !== 'executor' || task.entry?.enabled === false || overallPaused()) continue
      try {
        const recall = await reconcileHandoffRecall(task, nowMs)
        if (recall !== null) recalls.push(recall)
      } catch (error) { logger?.warn?.('dsh-ghost-hive handoff reconcile: ' + (error?.stack ?? error)) }
    }
    const selectedAt = new Date(now()).toISOString()
    // Global patrol switch off: never run local periodic patrol, never schedule
    // Sol as a periodic replacement; hand only deterministic clear anomalies
    // directly to independent Sol diagnosis.
    if (settings.enabled === false) {
      const itemByKey = new Map(tasks.map(task => [task.record.issueKey, {
        issueKey: task.record.issueKey, status: 'disabled', reason: 'global-switch-off', native: null,
        findings: [], suggestions: [], alerts: [], diagnosis: null,
      }]))
      const handoffTasks = []
      for (const task of tasks) {
        if (task.role !== 'executor') continue
        const disposition = supervisionTargetState(task)
        if (!(task.entry?.enabled !== false && disposition.checkable && task.space?.lifecycle?.state !== 'paused')) continue
        if (activeChecks.has(task.record.issueKey)) continue
        activeChecks.add(task.record.issueKey)
        handoffTasks.push(task)
      }
      let cursor = 0
      const handoffOne = async task => {
        const issueKey = task.record.issueKey
        try {
          const tests = task.worktree?.initialization
            ? [{ name: 'worktree-initialization', outcome: task.worktree.initialization.status }]
            : []
          const explicit = explicitSupervisionAnomalies({ record: task.record, intake: task.intake, events: task.events, tests })
          itemByKey.get(issueKey).findings = explicit.map(item => item.kind)
          if (explicit.length > 0 && diagnosis && typeof diagnosis.observeAnomaly === 'function') {
            const targetInput = buildManagedSupervisionTarget({
              record: task.record, intake: task.intake, worktree: task.worktree,
              workspaceRegistry: native().workspaceRegistry ?? null,
            })
            try {
              itemByKey.get(issueKey).diagnosis = await diagnosis.observeAnomaly({
                task, findings: explicit, targetInput, review: task.review, intake: task.intake, source: 'supervision-disabled',
              })
            } catch (error) {
              itemByKey.get(issueKey).diagnosis = { action: 'none', status: 'error', reason: 'diagnosis-error' }
              logger?.warn?.('dsh-ghost-hive direct anomaly handoff: ' + (error?.stack ?? error))
            }
          }
        } finally { /* reservation is released by the worker after the slot returns */ }
      }
      const worker = async () => {
        while (true) {
          const index = cursor
          cursor += 1
          if (index >= handoffTasks.length) return
          const task = handoffTasks[index]
          const releaseSlot = await acquireCheckSlot()
          try {
            const live = currentExecutorFor(task, true)
            if (live) await handoffOne(live)
          } finally {
            releaseSlot()
            activeChecks.delete(task.record.issueKey)
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(settings.concurrency, handoffTasks.length) }, () => worker()))
      const summary = { origin, at: new Date(nowMs).toISOString(), recalls, managed: managed.length, due: handoffTasks.length, checked: tasks.map(task => itemByKey.get(task.record.issueKey)), skipped: 'global-switch-off' }
      await recoverDiagnosis(scanStartedAt)
      lastSummary = summary
      return summary
    }
    const periodic = origin !== 'manual'
    const selected = fallbackTargets({
      tasks, now: nowMs,
      intervalMs: periodic ? settings.fallbackIntervalMs : 0,
      inFlight: [...activeChecks],
      force: options.force === true,
    })
    // Reserve every selected target synchronously before the first await.
    // Two overlapping scans therefore cannot both select the same target.
    const reserved = []
    for (const target of selected.targets) {
      if (activeChecks.has(target.issueKey)) {
        selected.skipped.push({ issueKey: target.issueKey, reason: 'in-flight' })
        continue
      }
      activeChecks.add(target.issueKey)
      reserved.push(target)
    }
    selected.targets = reserved
    selected.due = reserved.length
    const checked = []
    const followupVerifications = []
    let nextTarget = 0
    async function checkOne(target) {
      let task = tasks.find(item => item.record.issueKey === target.issueKey)
      if (!task || disposed) return null
      if (overallPaused()) { recordSkip(task, 'paused'); return null }
      if (task.role === 'executor') {
        task = currentExecutorFor(task, true)
        if (!task) { selected.skipped.push({ issueKey: target.issueKey, reason: 'target-changed' }); return null }
      }
      if (task.role !== 'executor' && !Array.isArray(options.tasks)) {
        // A queued owner can gain new test receipts while earlier roles are inspected.
        const currentRole = () => {
          if (disposed || overallPaused() || store.get(target.issueKey)?.enabled === false) return null
          const row = listRoleTasks({ sessionRows }).find(item => item.record.issueKey === target.issueKey)
          return row?.disposition.checkable && row.record.sessionId === task.record.sessionId
            && row.record.spaceId === task.record.spaceId ? row : null
        }
        let current = currentRole()
        // A handoff can change the requirement's execution stage during Git reads.
        // Retry once from fresh bindings. Never attach stale proof to a moving target.
        for (let attempt = 0; task.role === 'repo-owner' && attempt < 2; attempt++) {
          const original = current?.targetInput?.target
          if (!original?.evidenceContext?.tests?.length || !original.requirement?.complete) break
          const snapshot = await testSnapshot(original, listExecutorTasks(), worktreeStore, readEvents, tasks)
          current = currentRole()
          if (!isDeepStrictEqual(original, current?.targetInput?.target)) continue
          current.targetInput.target.evidenceContext.tests = snapshot
          break
        }
        if (!current) {
          recordSkip(task, 'target-changed')
          selected.skipped.push({ issueKey: target.issueKey, reason: 'target-changed' })
          return null
        }
        task = { ...task, ...current, events: task.events }
      }
      const spaceId = task.intake?.spaceId ?? task.record.spaceId
      const managedIssueKeys = typeof spaceId === 'string' && spaceId !== ''
        ? managed.filter(item => (item.role ?? 'executor') === 'executor' && (item.intake?.spaceId ?? item.record.spaceId) === spaceId).map(item => item.record.issueKey)
        : []
      const tests = task.worktree?.initialization
        ? [{ name: 'worktree-initialization', outcome: task.worktree.initialization.status }]
        : []
      const executorTarget = current => buildManagedSupervisionTarget({ record: current.record, intake: current.intake,
        worktree: current.worktree, workspaceRegistry: native().workspaceRegistry ?? null })
      let targetInput = task.role === 'executor' ? executorTarget(task) : task.targetInput
      const observer = typeof supervisionSessions === 'function' ? supervisionSessions() : supervisionSessions
      // One patrol and one stall assessment. The native ledger keeps both turns,
      // but only the fresh observation can supply a verdict after an append.
      const refreshable = periodic && !options.immediate && !task.followupPending && !reviewIsActive(task.review)
      const patrolObserver = task.role !== 'executor' || typeof observer?.observe !== 'function' ? observer : { async observe(bound, limits) {
        const deadline = Date.now() + limits.timeoutMs
        async function observeExecutor(current, input, retry = false) {
          const latest = input.evidenceContext.progress.tests.at(-1)
          let target = input
          if (latest?.head && input.requirement.complete && Array.isArray(current.record.testRuns)) {
            const test = { issueKey: input.id, branch: current.record.branch, ...latest }
            const evidenceContext = { ...input.evidenceContext, spaceId, tests: [test] }
            const tests = await testSnapshot({ ...input, evidenceContext }, [current], worktreeStore, readEvents, tasks)
            const live = currentExecutorFor(current)
            if (!live || !isDeepStrictEqual({ ...executorTarget(live).target, spaceId }, input)) {
              return { status: 'unverified', reason: 'target-changed' }
            }
            if (tests[0].cleanAtScan || tests[0].markedCommandRange) {
              target = { ...input, evidenceContext: { ...input.evidenceContext, tests } }
            }
          }
          const timeoutMs = deadline - Date.now()
          if (timeoutMs <= 0 || limits.signal.aborted) return { status: 'unavailable', reason: 'supervisor-turn-timeout' }
          const result = await observer.observe(target, { ...limits, timeoutMs })
          if (!refreshable || result?.compression?.compacted !== true || result.pathViolation) return result
          const advanced = result.status === 'unverified' && result.reason === 'target-history-advanced-during-compaction'
          const stable = result.targetUnchangedDuringCompaction === true && ['aligned', 'deviation', 'unreadable'].includes(result.status)
          if (!advanced && !stable) return result
          const live = currentExecutorFor(current)
          if (!live || reviewIsActive(live.review)) return result
          const fresh = executorTarget(live)
          if (!fresh.target) {
            return advanced ? result : { ...result, status: 'unverified', reason: 'supervisor-context-changed-deferred' }
          }
          // Tests may land after prompt selection but before both compaction snapshots.
          // Defer when any non-test target field changes so a stale verdict cannot pass through.
          const next = { ...fresh.target, spaceId }
          if (!advanced && isDeepStrictEqual(input, next)) return result
          const withoutTests = value => ({
            ...value,
            evidenceContext: { ...value.evidenceContext, progress: { ...value.evidenceContext.progress, tests: null } },
          })
          if (!isDeepStrictEqual(withoutTests(input), withoutTests(next))) {
            return advanced ? result : { ...result, status: 'unverified', reason: 'supervisor-context-changed-deferred' }
          }
          if (retry || limits.signal.aborted || Date.now() >= deadline
            || !canRefreshExecutor(input, next, live.record.deliveries?.at(-1))) {
            return advanced ? result : { ...result, status: 'unverified', reason: 'target-tests-changed' }
          }
          targetInput = { ...fresh, target: next }
          return observeExecutor(live, next, true)
        }
        return observeExecutor(task, bound)
      } }
      const previousSlot = Number.isSafeInteger(task.entry?.nextDueAt)
        ? task.entry.nextDueAt
        : (Number.isFinite(target.dueAt) ? target.dueAt : nowMs)
      const nextDueAt = nextStaggerDue({ dueAt: previousSlot, now: nowMs, intervalMs: settings.fallbackIntervalMs })
      const result = await superviseNativeIssue({
        record: task.record, intake: task.intake, config: settings, store, periodic, signal: shutdown.signal,
        observer: patrolObserver, targetInput: targetInput?.target ? { ...targetInput, target: { ...targetInput.target, spaceId } } : targetInput, supervisionSelection: selection(), events: task.events, tests, managedIssueKeys,
        review: task.role === 'executor' ? task.review : null,
        nextDueAt, scanReasons: target.reasons, now: () => new Date(nowMs).toISOString(),
      })
      const item = {
        issueKey: task.record.issueKey,
        spaceId: task.intake?.spaceId ?? task.record.spaceId ?? null,
        role: task.role ?? 'executor',
        status: result.status,
        at: result.checkedAt ?? new Date(nowMs).toISOString(),
        reason: result.error?.reason ?? result.error?.code ?? result.reason ?? null,
        native: result.native ?? null,
        advice: typeof result.advice === 'string' ? result.advice.slice(0, 2000) : null,
        adviceFull: typeof result.advice === 'string' ? result.advice.slice(0, 4000) : null,
        error: result.error ? { code: result.error.code ?? null, message: String(result.error.message ?? '').slice(0, 500) } : null,
        changes: Array.isArray(result.changes) ? result.changes.slice(0, 24) : [],
        selection: result.service ?? null,
        triggers: result.triggers ?? [],
        findings: (result.findings ?? []).map(finding => finding.kind),
        suggestions: (result.suggestions ?? []).map(suggestion => suggestion.kind + ':' + suggestion.status),
        alerts: (result.alerts ?? []).map(alert => alert.id),
        interruption: result.interruption?.status ?? null,
        stall: result.stall ? { stage: result.stall.stage, rounds: result.stall.rounds, reviewActive: result.stall.reviewActive } : null,
      }
      // The model can finish after a new delivery, seat release or review start.
      // Preserve the observation without acting on a superseded execution round.
      if (task.role === 'executor' && result.status === 'online') {
        const current = currentExecutorFor(task)
        if (!current) {
          item.diagnosis = { action: 'none', status: 'withheld', reason: 'target-changed' }
          return item
        }
        if (reviewIsActive(current.review)) {
          item.diagnosis = { action: 'none', status: 'withheld', reason: 'independent-review-active' }
          return item
        }
        task = current
      }
      // #118: verified deviations go back to the original effective session, or
      // escalate to the independent read-only Sol diagnostician when complex or
      // when correction was ineffective. Only successful observations enter it.
      if (task.role === 'executor' && task.followupPending !== true && diagnosis && typeof diagnosis.observeDeviation === 'function' && result.status === 'online') {
        try {
          item.diagnosis = await diagnosis.observeDeviation({ task, result, targetInput, review: task.review, intake: task.intake })
        } catch (error) {
          item.diagnosis = { action: 'none', status: 'error', reason: 'diagnosis-error' }
          logger?.warn?.('dsh-ghost-hive deviation diagnosis: ' + (error?.stack ?? error))
        }
      } else if (task.role === 'executor' && diagnosis && typeof diagnosis.observeAnomaly === 'function' && result.status === 'unavailable' && !overallPaused()) {
        // Local patrol offline/unavailable: no local periodic conclusion and no
        // Sol takeover of routine patrol; only deterministic clear anomalies go
        // directly to independent Sol. Deduplication is persisted by diagnosis.
        try {
          // Native supervision may span a seat release or a later round. Never
          // diagnose the next delivery from events collected for its predecessor.
          const current = currentExecutorFor(task)
          const explicit = current ? explicitSupervisionAnomalies({ record: current.record, intake: current.intake, events: task.events, tests }) : []
          if (explicit.length > 0) {
            const freshTarget = buildManagedSupervisionTarget({ record: current.record, intake: current.intake, worktree: current.worktree, workspaceRegistry: native().workspaceRegistry ?? null })
            item.diagnosis = await diagnosis.observeAnomaly({
              task: current, findings: explicit, targetInput: freshTarget, review: current.review, intake: current.intake, source: 'supervision-offline',
            })
          }
        } catch (error) {
          item.diagnosis = { action: 'none', status: 'error', reason: 'diagnosis-error' }
          logger?.warn?.('dsh-ghost-hive offline anomaly handoff: ' + (error?.stack ?? error))
        }
      }
      // #214: after the one delivered handoff recall made no progress, only a
      // grounded supervision observation settles this episode. Ordinary
      // omission returns through the existing correction route to the current
      // executor; complex repeated no-progress uses the existing independent
      // Sol diagnosis route. The durable episode is updated once either way.
      if (task.role === 'executor' && task.followupPending === true) {
        const pending = followupStore.get(task.followupId)
        if (pending) {
          // Only a native deviation enters the existing diagnosis service. One
          // finding stays an ordinary correction to the original executor;
          // complex or repeated no-progress findings become independent Sol.
          if (result.status === 'online' && result.native?.status === 'deviation' && diagnosis && typeof diagnosis.observeDeviation === 'function') {
            try {
              item.diagnosis = await diagnosis.observeDeviation({ task, result, targetInput, review: task.review, intake: task.intake })
            } catch (error) {
              item.diagnosis = { action: 'none', status: 'error', reason: 'diagnosis-error' }
              logger?.warn?.('dsh-ghost-hive follow-up diagnosis: ' + (error?.stack ?? error))
            }
          }
          const classified = classifyFollowupVerification({ result, native: result.native ?? null, diagnosis: item.diagnosis ?? null })
          const at = result.checkedAt ?? new Date(nowMs).toISOString()
          let saved = null
          if (classified.status === 'verified') {
            saved = followupStore.update(pending.id, next => {
              next.status = 'verified'
              next.disposition = classified.disposition
              next.route = classified.route
              next.verifiedAt = at
              next.pendingReason = null
              next.supervisor = {
                at, sessionId: result.native?.sessionId ?? null, verdict: result.native?.status ?? null,
                findings: findingSummaries(result.native), evidence: result.native?.evidence ?? null,
                targetPath: targetInput?.target?.path ?? null, selection: result.service ?? null,
              }
            }, at)
          } else {
            saved = followupStore.update(pending.id, next => {
              next.status = 'pending-retry'
              next.pendingReason = classified.reason
              next.lastAttemptAt = at
            }, at)
          }
          if (saved) {
            item.followupVerification = summarizeFollowupVerification(saved)
            if (saved.status === 'verified') followupVerifications.push(item.followupVerification)
          }
        }
      }
      // Only a confirmed stall outside an independent review stops automatic
      // re-send. The running session and turn are never cancelled.
      if (task.role === 'executor' && result.stall?.stopped === true && result.stall.reviewActive !== true && task.record?.id
        && !reviewIsActive(reviewStore?.getLatestByIssue?.(task.record.repoKey, task.record.number))) {
        try {
          const latest = executionStore.getById(task.record.id) ?? task.record
          if (latest.sessionId !== task.record.sessionId || latest.deliveries.at(-1)?.id !== task.record.deliveries.at(-1)?.id) return null
          item.autoAdvanceStop = stopAutomaticAdvance({ executionStore, record: latest, at: result.checkedAt ?? new Date(nowMs).toISOString(), by: result.stall.analysis?.by ?? 'independent-analysis' })
          if (item.autoAdvanceStop?.stopped) store.markAutoAdvanceStopped(task.record.issueKey, { at: result.checkedAt ?? new Date(nowMs).toISOString(), executionId: item.autoAdvanceStop.executionId })
        } catch (error) { logger?.warn?.('dsh-ghost-hive stall stop: ' + (error?.stack ?? error)) }
      }
      const savedCorrection = store.get(task.record.issueKey)?.stall?.correction ?? null
      const correctionPending = savedCorrection !== null && (savedCorrection.delivery == null || savedCorrection.delivery.status === 'pending')
      if (task.role === 'executor' && result.status !== 'disabled' && correctionPending && result.stall?.reviewActive !== true) {
        const delivery = await deliverStallCorrection(task, savedCorrection.message)
        item.correctionDelivery = delivery
        try { store.markCorrectionDelivery(task.record.issueKey, delivery) } catch (error) { logger?.warn?.('dsh-ghost-hive stall correction: ' + (error?.stack ?? error)) }
      }
      return item
    }
    async function worker() {
      while (true) {
        const index = nextTarget
        nextTarget += 1
        if (index >= selected.targets.length) return
        const target = selected.targets[index]
        // Wait for one global slot before entering the target. The reservation
        // stays held while queued, so a periodic scan cannot pick it up again.
        const releaseSlot = await acquireCheckSlot()
        try {
          if (disposed) { selected.skipped.push({ issueKey: target.issueKey, reason: 'disposed' }); continue }
          const latestEntry = store.get(target.issueKey)
          if (latestEntry?.enabled === false || latestEntry?.status === 'disabled') {
            recordSkip(tasks.find(task => task.record.issueKey === target.issueKey), 'disabled')
            selected.skipped.push({ issueKey: target.issueKey, reason: 'disabled' })
            continue
          }
          const item = await checkOne(target)
          if (item !== null) checked.push(item)
        } catch (error) {
          logger?.warn?.('dsh-ghost-hive supervision check: ' + (error?.stack ?? error))
        } finally {
          releaseSlot()
          activeChecks.delete(target.issueKey)
        }
      }
    }
    const workers = Math.min(Math.max(1, settings.concurrency), selected.targets.length)
    await Promise.all(Array.from({ length: workers }, () => worker()))
    checked.sort((left, right) => selected.targets.findIndex(target => target.issueKey === left.issueKey) - selected.targets.findIndex(target => target.issueKey === right.issueKey))
    // Persist every completed patrol outcome in the bounded cross-space ledger.
    // A ledger write failure must never turn a completed patrol into a failure.
    if (checked.length > 0) {
      try { inspectionHistory.appendMany(checked) } catch (error) { logger?.warn?.('dsh-ghost-hive inspection history: ' + (error?.stack ?? error)) }
    }
    const summary = { origin, at: new Date(nowMs).toISOString(), managed: managed.length, due: selected.due, checked, skipped: selected.skipped, recalls, followups: followupVerifications }
    if (!options.immediate && checked.length > 0 && reminders !== null && typeof reminders.scan === 'function') {
      try { await reminders.scan() } catch (error) { logger?.warn?.('dsh-ghost-hive supervision reminder: ' + (error?.stack ?? error)) }
    }
    if (!options.immediate) await recoverDiagnosis(scanStartedAt)
    armFallback()
    lastSummary = summary
    return summary
  }

  function runScan(origin = 'manual', options) {
    // Scans run independently so one slow target never blocks another target's
    // check or re-entry decision; per-target activeChecks prevents overlap.
    return performScan(origin, options)
  }

  // Coalesce store changes: one debounced event scan, one fallback timer, and
  // nothing scheduled at all while no managed task exists.
  const changedKeys = new Set()
  let scanAll = false
  function noteChange(issueKey) {
    if (disposed) return
    if (typeof issueKey === 'string' && issueKey) changedKeys.add(issueKey)
    else scanAll = true
    if (debounceTimer !== null) return
    if (listTasks().length === 0) {
      changedKeys.clear()
      scanAll = false
      disarmFallback()
      return
    }
    armFallback()
    debounceTimer = timers.setTimeout(() => {
      debounceTimer = null
      const issueKeys = scanAll ? undefined : [...changedKeys]
      scanAll = false
      changedKeys.clear()
      runScan('events', { issueKeys }).catch(error => logger?.warn?.('dsh-ghost-hive supervision: ' + error.message))
    }, debounceMs)
    debounceTimer?.unref?.()
  }

  function dispose() {
    disposed = true
    shutdown.abort()
    disarmFallback()
    if (debounceTimer !== null) { timers.clearTimeout(debounceTimer); debounceTimer = null }
    for (const waiter of checkSlots.waiters.splice(0)) waiter(() => {})
  }

  return {
    store,
    inspectionHistory,
    settings,
    selection,
    setSelection,
    scan: (origin, options) => runScan(origin ?? 'manual', options),
    inspectionTargets: (options = {}) => ({
      targets: listTargetControls(options),
      settings: { enabled: settings.enabled !== false, configured: settings.provider !== '' && settings.model !== '', provider: settings.provider, model: settings.model, overallPaused: overallPaused(), concurrency: settings.concurrency, intervalMs: settings.fallbackIntervalMs },
    }),
    setTargetPaused,
    checkTargetNow,
    /** The registered manager confirms the reviewed stall in the current user turn. */
    confirmStall: async ({ issueKey, verdict, by, evidence, userInstruction, at, executorSessionId = null }) => {
      const split = issueKey.lastIndexOf('#')
      const repoKey = split > 0 ? issueKey.slice(0, split) : ''
      const number = split > 0 ? Number(issueKey.slice(split + 1)) : NaN
      const review = split > 0 ? reviewStore?.getLatestByIssue?.(repoKey, number) ?? null : null
      if (reviewIsActive(review)) throw new Error('dsh-ghost-hive: an active independent review owns this issue; supervision only reports.')
      const execution = Number.isSafeInteger(number) ? executionStore?.getByIssue?.(repoKey, number) ?? null : null
      const executor = execution?.sessionId ?? null
      if (executorSessionId && executorSessionId !== executor) throw new Error('dsh-ghost-hive: execution session does not match the current registration.')
      await verifyStallConfirmer({ issueKey, by, userInstruction, executorSessionId: executor })
      const latest = executionStore.getByIssue(repoKey, number)
      const stall = store.get(issueKey)?.stall
      if (reviewIsActive(reviewStore?.getLatestByIssue?.(repoKey, number))) throw new Error('dsh-ghost-hive: an active independent review owns this issue; supervision only reports.')
      const repeat = noGainRepeats({ record: latest })
      if (!executor || !latest || latest.sessionId !== executor || latest.deliveries.at(-1)?.id !== execution.deliveries.at(-1)?.id
        || repeat.firstDeliveryId !== stall?.repeatKey || repeat.rounds !== stall?.rounds || !['analyze', 'await-confirmation'].includes(stall?.stage)) {
        throw new Error('dsh-ghost-hive: 当前停滞证据已变化或尚未进入独立分析，请重新核对。')
      }
      return store.confirmStallAnalysis(issueKey, { verdict, by, evidence, at: at ?? new Date(now()).toISOString(), executorSessionId: executor })
    },
    noteChange,
    dispose,
    summary: () => lastSummary,
    entries: () => store.list(),
    inspectionSessionIds: (spaceIds = null) => {
      const observer = typeof supervisionSessions === 'function' ? supervisionSessions() : supervisionSessions
      try {
        const loaded = observer?.store?.load?.() ?? null
        if (!loaded || typeof loaded !== 'object') return []
        return [...Object.values(loaded.relations ?? {}), ...(Array.isArray(loaded.retired) ? loaded.retired : [])]
          .filter(item => !spaceIds || spaceIds.includes(item.spaceId))
          .map(item => item?.sessionId ?? item?.supervisorSessionId ?? null).filter(id => typeof id === 'string' && id !== '')
      } catch { return [] }
    },
    followups: () => followupStore.list(),
    // Read-only current status for board, global entry, inbox and onboarding: never polls a model or creates reminders.
    status: () => {
      const managedKeys = listExecutorTasks().map(task => task.record.issueKey)
      const summary = summarizeSupervisionStatus({ hasService: true, enabled: settings.enabled, provider: settings.provider, model: settings.model, entries: store.list(), managedIssueKeys: managedKeys })
      if (diagnosis && typeof diagnosis.outage === 'function') {
        try { summary.diagnosisOutage = diagnosis.outage() } catch { summary.diagnosisOutage = null }
      }
      return summary
    },
    fallbackScheduled: () => fallbackTimer !== null,
  }
}

export default createSupervisionService
