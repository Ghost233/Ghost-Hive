// Production supervision loop for Ghost-Hive (T50a).
//
// It owns the same persisted ledger as the T49 supervisor, watches managed
// intake/execution records, and runs active checks on persisted staggered
// five-minute slots (anomalies may preempt, waiting/paused/completed targets
// stop checking). Timers exist only while a managed task exists and are
// cancellable on dispose. A confirmed stall may stop automatic advance while
// the native session and its seat remain intact.
import path from 'node:path'
import { openSupervisorStore, superviseNativeIssue, fallbackTargets, supervisionTargetState, initialStaggerDue, nextStaggerDue, stopAutomaticAdvance, reviewIsActive, analyzeStallConfirmation, noGainRepeats, summarizeSupervisionStatus, explicitSupervisionAnomalies, FALLBACK_INTERVAL_MS } from './supervisor.js'
import { buildManagedSupervisionTarget } from './supervision-session.js'
import { selectFormalRoleTargets } from './supervision-targets.js'
import { noticeMessage } from './reminders.js'
import { readCurrentTurnUserText } from './github-issue.js'

const DEFAULT_DEBOUNCE_MS = 400
export const DEFAULT_SUPERVISION_CONCURRENCY = 1

export function normalizeSupervisionConcurrency(value) {
  const number = Number(value)
  return Number.isSafeInteger(number) && number >= 1 ? number : DEFAULT_SUPERVISION_CONCURRENCY
}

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
  nativeServices = null,
  spaces = null,
  reminders = null,
  config = {},
  supervisionSessions = null,
  diagnosis = null,
  readEvents = null,
  now = Date.now,
  isPaused = null,
  timers = { setTimeout, clearTimeout },
  debounceMs = DEFAULT_DEBOUNCE_MS,
  logger = null,
} = {}) {
  if (typeof stateDir !== 'string' || stateDir === '') throw new Error('dsh-ghost-hive: supervision needs a state directory')
  const store = openSupervisorStore(path.join(stateDir, 'supervision.json'))
  const settings = {
    enabled: config.enabled !== false,
    provider: typeof config.provider === 'string' ? config.provider : '',
    model: typeof config.model === 'string' ? config.model : '',
    timeoutMs: Number.isSafeInteger(config.timeoutMs) && config.timeoutMs > 0 ? config.timeoutMs : undefined,
    fallbackIntervalMs: Number.isSafeInteger(config.fallbackIntervalMs) && config.fallbackIntervalMs > 0 ? config.fallbackIntervalMs : FALLBACK_INTERVAL_MS,
    concurrency: normalizeSupervisionConcurrency(config.concurrency),
  }
  const selection = () => ({ provider: settings.provider, model: settings.model })
  // Active global close: settle open offline interruptions once at startup so reminders never alert for a user-closed state.
  if (settings.enabled === false) store.closeOpenInterruptions()
  let fallbackTimer = null
  let fallbackArmedFor = null
  let debounceTimer = null
  let disposed = false
  let lastSummary = null
  const activeChecks = new Set()

  const overallPaused = () => {
    if (typeof isPaused !== 'function') return false
    try { return isPaused() === true } catch { return true }
  }
  const native = () => (typeof nativeServices === 'function' ? nativeServices() : nativeServices) ?? {}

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
    const primary = space ? (space.homeRepoMode ? space.homeRepo : space.repo) : null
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
      workspaceRegistry: native().workspaceRegistry ?? null,
      supervisorSessionIds: supervisorIds, temporarySessionIds: temporaryIds, sessionRows,
    })
    return selected.targets.map(target => ({
      role: target.role, targetError: target.targetError, targetInput: target.targetError ? { error: target.targetError, target: null } : { error: null, target: target.target },
      record: target.record, intake: target.intake, worktree: null, review: null, disposition: target.disposition, space: target.space, events: [],
    }))
  }
  const listTasks = (options = {}) => [...listExecutorTasks(), ...listRoleTasks(options)]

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
    let sessionRows = []
    const nativeController = native().sessionController
    if (!Array.isArray(options.tasks) && typeof nativeController?.list === 'function') {
      try { const listed = await nativeController.list({}, AbortSignal.timeout(5000)); sessionRows = Array.isArray(listed?.items) ? listed.items : [] } catch { sessionRows = [] }
    }
    const managed = Array.isArray(options.tasks) ? options.tasks : listTasks({ sessionRows })
    if (managed.length === 0) {
      disarmFallback()
      return { origin, managed: 0, due: 0, checked: [], skipped: 'no-managed-tasks' }
    }
    if (overallPaused()) {
      disarmFallback()
      return { origin, managed: managed.length, due: 0, checked: [], skipped: 'overall-paused' }
    }
    const nowMs = Number.isSafeInteger(options.now) ? options.now : now()
    const entries = new Map(store.list().map(entry => [entry.issueKey, entry]))
    const tasks = []
    for (let index = 0; index < managed.length; index += 1) {
      const task = managed[index]
      const { record, intake } = task
      let events = []
      if (typeof readEvents === 'function' && typeof record.sessionId === 'string' && record.sessionId !== '') {
        try { events = await readEvents(record.sessionId) } catch { events = [] }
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
      tasks.push({ ...task, role: task.role ?? 'executor', record, intake, worktree, entry, events, review, space, disposition })
    }
    // Global patrol switch off: never run local periodic patrol, never schedule
    // Sol as a periodic replacement; hand only deterministic clear anomalies
    // directly to independent Sol diagnosis.
    if (settings.enabled === false) {
      const itemByKey = new Map(tasks.map(task => [task.record.issueKey, {
        issueKey: task.record.issueKey, status: 'disabled', reason: 'global-switch-off', native: null,
        findings: [], suggestions: [], alerts: [], diagnosis: null,
      }]))
      const handoffTasks = tasks.filter(task => {
        if (task.role !== 'executor') return false
        const disposition = supervisionTargetState(task)
        return task.entry?.enabled !== false && disposition.checkable && task.space?.lifecycle?.state !== 'paused'
      })
      let cursor = 0
      const handoffOne = async task => {
        const issueKey = task.record.issueKey
        activeChecks.add(issueKey)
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
        } finally {
          activeChecks.delete(issueKey)
        }
      }
      const worker = async () => {
        while (true) {
          const index = cursor
          cursor += 1
          if (index >= handoffTasks.length) return
          await handoffOne(handoffTasks[index])
        }
      }
      await Promise.all(Array.from({ length: Math.min(settings.concurrency, handoffTasks.length) }, () => worker()))
      lastSummary = { origin, at: new Date(nowMs).toISOString(), managed: managed.length, due: handoffTasks.length, checked: tasks.map(task => itemByKey.get(task.record.issueKey)), skipped: 'global-switch-off' }
      return lastSummary
    }
    const periodic = origin !== 'manual'
    const selected = fallbackTargets({
      tasks, now: nowMs,
      intervalMs: periodic ? settings.fallbackIntervalMs : 0,
      inFlight: [...activeChecks],
    })
    const checked = []
    let nextTarget = 0
    async function checkOne(target) {
      let task = tasks.find(item => item.record.issueKey === target.issueKey)
      if (!task || disposed) return null
      if (task.role !== 'executor' && !Array.isArray(options.tasks)) {
        // Event reads and earlier checks may span a role handover or a space pause.
        const current = listRoleTasks({ sessionRows }).find(item => item.record.issueKey === target.issueKey)
        if (!current?.disposition.checkable || current.record.sessionId !== task.record.sessionId
          || current.record.spaceId !== task.record.spaceId) {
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
      const observer = typeof supervisionSessions === 'function' ? supervisionSessions() : supervisionSessions
      const targetInput = task.role === 'executor'
        ? buildManagedSupervisionTarget({ record: task.record, intake: task.intake, worktree: task.worktree, workspaceRegistry: native().workspaceRegistry ?? null })
        : task.targetInput
      const previousSlot = Number.isSafeInteger(task.entry?.nextDueAt)
        ? task.entry.nextDueAt
        : (Number.isFinite(target.dueAt) ? target.dueAt : nowMs)
      const nextDueAt = nextStaggerDue({ dueAt: previousSlot, now: nowMs, intervalMs: settings.fallbackIntervalMs })
      const result = await superviseNativeIssue({
        record: task.record, intake: task.intake, config: settings, store,
        observer, targetInput, supervisionSelection: selection(), events: task.events, tests, managedIssueKeys,
        review: task.role === 'executor' ? task.review : null,
        nextDueAt, scanReasons: target.reasons, now: () => new Date(nowMs).toISOString(),
      })
      const item = {
        issueKey: task.record.issueKey,
        role: task.role ?? 'executor',
        status: result.status,
        reason: result.error?.reason ?? result.error?.code ?? result.reason ?? null,
        native: result.native ?? null,
        advice: typeof result.advice === 'string' ? result.advice.slice(0, 2000) : null,
        triggers: result.triggers ?? [],
        findings: (result.findings ?? []).map(finding => finding.kind),
        suggestions: (result.suggestions ?? []).map(suggestion => suggestion.kind + ':' + suggestion.status),
        alerts: (result.alerts ?? []).map(alert => alert.id),
        interruption: result.interruption?.status ?? null,
        stall: result.stall ? { stage: result.stall.stage, rounds: result.stall.rounds, reviewActive: result.stall.reviewActive } : null,
      }
      // #118: verified deviations go back to the original effective session, or
      // escalate to the independent read-only Sol diagnostician when complex or
      // when correction was ineffective. Only successful observations enter it.
      if (task.role === 'executor' && diagnosis && typeof diagnosis.observeDeviation === 'function' && result.status === 'online') {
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
          const explicit = explicitSupervisionAnomalies({ record: task.record, intake: task.intake, events: task.events, tests })
          if (explicit.length > 0) {
            item.diagnosis = await diagnosis.observeAnomaly({
              task, findings: explicit, targetInput, review: task.review, intake: task.intake, source: 'supervision-offline',
            })
          }
        } catch (error) {
          item.diagnosis = { action: 'none', status: 'error', reason: 'diagnosis-error' }
          logger?.warn?.('dsh-ghost-hive offline anomaly handoff: ' + (error?.stack ?? error))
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
        activeChecks.add(target.issueKey)
        try {
          const item = await checkOne(target)
          if (item !== null) checked.push(item)
        } catch (error) {
          logger?.warn?.('dsh-ghost-hive supervision check: ' + (error?.stack ?? error))
        } finally {
          activeChecks.delete(target.issueKey)
        }
      }
    }
    const workers = Math.min(Math.max(1, settings.concurrency), selected.targets.length)
    await Promise.all(Array.from({ length: workers }, () => worker()))
    checked.sort((left, right) => selected.targets.findIndex(target => target.issueKey === left.issueKey) - selected.targets.findIndex(target => target.issueKey === right.issueKey))
    lastSummary = { origin, at: new Date(nowMs).toISOString(), managed: managed.length, due: selected.due, checked, skipped: selected.skipped }
    if (checked.length > 0 && reminders !== null && typeof reminders.scan === 'function') {
      try { await reminders.scan() } catch (error) { logger?.warn?.('dsh-ghost-hive supervision reminder: ' + (error?.stack ?? error)) }
    }
    armFallback()
    return lastSummary
  }

  function runScan(origin = 'manual', options) {
    // Scans run independently so one slow target never blocks another target's
    // check or re-entry decision; per-target activeChecks prevents overlap.
    return performScan(origin, options)
  }

  // Coalesce store changes: one debounced event scan, one fallback timer, and
  // nothing scheduled at all while no managed task exists.
  function noteChange() {
    if (disposed) return
    if (listTasks().length === 0) { disarmFallback(); return }
    armFallback()
    if (debounceTimer !== null) return
    debounceTimer = timers.setTimeout(() => { debounceTimer = null; runScan('events') }, debounceMs)
    debounceTimer?.unref?.()
  }

  function dispose() {
    disposed = true
    disarmFallback()
    if (debounceTimer !== null) { timers.clearTimeout(debounceTimer); debounceTimer = null }
  }

  return {
    store,
    settings,
    selection,
    scan: (origin, options) => runScan(origin ?? 'manual', options),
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
    // Read-only current status for board, global entry, inbox and onboarding: never polls a model or creates reminders.
    status: () => {
      const managedKeys = listExecutorTasks().map(task => task.record.issueKey)
      return summarizeSupervisionStatus({ hasService: true, enabled: settings.enabled, provider: settings.provider, model: settings.model, entries: store.list(), managedIssueKeys: managedKeys })
    },
    fallbackScheduled: () => fallbackTimer !== null,
  }
}

export default createSupervisionService
