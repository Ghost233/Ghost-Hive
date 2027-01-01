// Every plugin load closes management before services start. Native sessions
// continue independently. Rebuild the window from durable records even if
// the previous process never ran cleanup. Only a human can resume management.
import fs from 'node:fs'
import path from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import { testCommandDigest } from './review.js'

/** The authenticated settings panel sends only a decision and the snapshot it displayed. */
export function createSchedulingControl({ lifecycle, queue, pause, reconcile, preflight, receive, afterResume }) {
  // Only the result service may register receipts before normal scheduling opens.
  // Timers, capacity ticks and unrelated tool calls retain the closed global gate.
  const receiving = new AsyncLocalStorage()
  let pending = null
  const resultGate = {
    canAct: () => receiving.getStore()?.() ?? lifecycle.canAct(),
    isManuallyPaused: () => !receiving.getStore() && lifecycle.isManuallyPaused(),
    requireCurrentLoad() {
      lifecycle.requireCurrentLoad()
      if (receiving.getStore()?.() === false) throw new LifecycleError('WINDOW_CHANGED', '恢复窗口已失效。')
    },
  }
  async function resume(verdict, note) {
    const initial = lifecycle.snapshot()
    if (pending || initial.phase !== 'awaiting-manual-resume' || initial.generation !== verdict.generation
      || initial.disabledAt !== verdict.disabledAt || verdict.kind !== 'continue') {
      throw new LifecycleError('WINDOW_CHANGED', '恢复已在进行或窗口已变化。')
    }
    const current = () => {
      if (pending !== current || !lifecycle.isCurrentLoad()) return false
      const state = lifecycle.snapshot()
      return state.phase === initial.phase && state.generation === initial.generation
        && state.reconciliations.length === initial.reconciliations.length
    }
    pending = current
    try {
      const preview = await preflight?.()
      if (!current()) throw new LifecycleError('WINDOW_CHANGED', '预核对期间恢复窗口已变化。')
      const results = await receiving.run(current, () => receive?.(preview, current))
      if (!current()) throw new LifecycleError('WINDOW_CHANGED', '登记结果期间恢复窗口已变化。')
      manualResumeWithAuthorization({ lifecycle, verdict, note })
      await afterResume(results)
    } finally {
      if (pending === current) pending = null
    }
  }
  function status() {
    const state = lifecycle.snapshot()
    const report = state.phase === 'awaiting-manual-resume' ? state.reconciliations.at(-1) : null
    const pending = queue()
    const unverified = new Set(report?.unverified)
    const entries = (report?.entries ?? []).map(({ issueKey, nativeStatus, nativePendingInput }) => ({
      issueKey, nativeStatus: nativePendingInput?.length ? 'waiting-input' : nativeStatus, unverified: unverified.has(issueKey),
    }))
    return {
      reason: state.window?.reason ?? null,
      phase: state.phase, generation: state.generation, disabledAt: state.disabledAt,
      checkedAt: report?.at ?? null, checks: state.reconciliations.length,
      ready: pending.dispatchable.length, waiting: pending.waitingAuthorization.length, held: pending.held.length,
      checked: report?.entries?.length ?? 0, running: report?.stillRunning?.length ?? 0,
      entries, queued: entries.filter(entry => entry.nativeStatus === 'queued').length,
      changed: report?.changedArtifacts?.length ?? 0, unverified: report?.unverified?.length ?? 0,
    }
  }
  async function change(action, expected, confirmed) {
    const current = status()
    if (['generation', 'phase', 'disabledAt', 'checkedAt', 'checks'].some(key => current[key] !== expected?.[key])) {
      throw new LifecycleError('WINDOW_CHANGED', '调度状态已改变，请刷新后重新确认。')
    }
    if (action === 'reconcile' && current.phase !== 'active') {
      await reconcile()
    } else if (action === 'pause' && (current.phase === 'active' || pending) && confirmed === true) {
      await pause(Boolean(pending))
      pending = null
    } else if (action === 'resume' && current.checkedAt && confirmed === true) {
      await resume({ kind: 'continue', generation: current.generation, disabledAt: current.disabledAt }, '在 Hive 全局设置中确认恢复')
    } else {
      throw new LifecycleError('CONFIRMATION_REQUIRED', '请先核对当前状态并确认操作。')
    }
    return status()
  }
  return { status, change, resume, resultGate }
}

export class LifecycleError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'LifecycleError'
    this.code = code
  }
}

const VERSION = 1
const PHASES = new Set(['active', 'disabled', 'awaiting-manual-resume'])

function nowIso() { return new Date().toISOString() }
function isNonEmptyString(value) { return typeof value === 'string' && value !== '' }
function clone(value) { return value === undefined ? undefined : structuredClone(value) }

function emptyState() {
  return {
    version: VERSION,
    phase: 'active',
    generation: 0,
    disabledAt: null,
    reenabledAt: null,
    window: null,
    reconciliations: [],
    manualResume: null,
    blocked: {},
    history: [],
  }
}

function validate(state) {
  if (state === null || typeof state !== 'object' || Array.isArray(state)) throw new LifecycleError('CORRUPT', '生命周期登记必须是对象')
  if (state.version !== VERSION) throw new LifecycleError('CORRUPT', '不支持的生命周期登记版本：' + String(state.version))
  if (!PHASES.has(state.phase)) throw new LifecycleError('CORRUPT', '未知生命周期阶段：' + String(state.phase))
  if (!Number.isSafeInteger(state.generation) || state.generation < 0) throw new LifecycleError('CORRUPT', '生命周期代数无效')
  if (!Array.isArray(state.reconciliations)) throw new LifecycleError('CORRUPT', '核对记录必须是数组')
  if (state.phase !== 'active' && (state.window === null || typeof state.window !== 'object')) throw new LifecycleError('CORRUPT', '停用期间缺少现场登记')
  if (state.window !== null && !Array.isArray(state.window.inFlight)) throw new LifecycleError('CORRUPT', '在途清单必须是数组')
  return state
}

function readState(filePath) {
  if (!fs.existsSync(filePath)) return emptyState()
  let parsed
  try { parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) } catch (error) { throw new LifecycleError('CORRUPT', '生命周期登记无法解析：' + String(error?.message ?? error)) }
  return validate(parsed)
}

function mtimeOf(filePath) {
  try {
    const stat = fs.statSync(filePath)
    return stat.ino + ':' + stat.mtimeMs
  } catch { return null }
}

/**
 * Open (or create) the persisted lifecycle record. The same file may be opened
 * by more than one plugin instance (Hive and a probe during a bundle toggle), so
 * every read refreshes from disk when the file changed underneath.
 * @param filePath Absolute path of lifecycle.json under the Hive state directory.
 */
export function openLifecycleGate(filePath, { now = nowIso, startup = false } = {}) {
  if (!isNonEmptyString(filePath)) throw new LifecycleError('PATH_REQUIRED', '生命周期登记需要文件路径')
  let state = readState(filePath)
  let lastMtime = mtimeOf(filePath)

  function refresh() {
    const current = mtimeOf(filePath)
    if (startup && current === null) ownedGeneration = null
    if (current !== null && current !== lastMtime) { state = readState(filePath); lastMtime = current }
  }
  function persist() {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    const temp = filePath + '.' + process.pid + '.tmp'
    fs.writeFileSync(temp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, filePath)
    lastMtime = mtimeOf(filePath)
    ownedGeneration = state.generation
  }

  // A reader opened outside activation follows the persisted gate. A plugin
  // instance owns only the generation it opened (or advanced itself).
  let ownedGeneration = state.generation
  function isCurrentLoad() {
    if (ownedGeneration === null) return false
    refresh()
    return !startup || (lastMtime !== null && ownedGeneration === state.generation)
  }
  function requireCurrentLoad() {
    if (!isCurrentLoad()) throw new LifecycleError('WINDOW_CHANGED', 'Hive 已重新加载，请使用当前实例。')
  }
  function closeWindow(reason, inFlight, settings) {
    state.generation += 1
    state.phase = 'disabled'
    state.disabledAt = now()
    state.reenabledAt = null
    state.manualResume = null
    state.window = { reason, disabledAt: state.disabledAt, inFlight: clone(inFlight), settings: clone(settings) }
    state.history.push({ generation: state.generation, event: 'disabled', at: state.disabledAt, reason, inFlight: inFlight.length })
    persist()
  }
  const gate = {
    filePath,
    isCurrentLoad,
    requireCurrentLoad,
    dispose() { ownedGeneration = null },
    isManuallyPaused() { return isCurrentLoad() && state.phase !== 'active' && state.window?.reason === 'settings' },
    snapshot() { refresh(); return clone(state) },
    /** The single gate every automatic entry point consults. */
    canAct() { return isCurrentLoad() && state.phase === 'active' },
    phase() { refresh(); return state.phase },
    /** Count a refused automatic action for the evidence trail. */
    recordBlocked(action) {
      requireCurrentLoad()
      const key = isNonEmptyString(action) ? action : 'unknown'
      state.blocked[key] = (state.blocked[key] ?? 0) + 1
      persist()
      return state.blocked[key]
    },
    beginDisable({ reason = 'plugin-disposed', inFlight = [], settings = null, cancelResume = false } = {}) {
      requireCurrentLoad()
      if (state.phase === 'active' || (state.phase === 'awaiting-manual-resume' && cancelResume)) closeWindow(reason, inFlight, settings)
      return clone(state)
    },
    // Commit the closed gate before waiting for Git. A reload or reconciliation
    // during capture must never inherit late observations from an older window.
    async captureBaseline({ inFlight, settings, cancelResume, headCommit, remoteBaseline }) {
      const closed = gate.beginDisable({ reason: 'settings', inFlight, settings, cancelResume })
      for (const entry of closed.window.inFlight) {
        if (!entry.worktreePath) continue
        entry.headCommit = await headCommit(entry.worktreePath)
        entry.remoteTracking = await remoteBaseline(entry, entry.worktreePath)
      }
      requireCurrentLoad()
      if (state.phase !== 'disabled' || state.generation !== closed.generation) return
      state.window.inFlight = closed.window.inFlight
      persist()
    },
    /** Record reconciliation results; never opens the gate. */
    recordReconciliation({ report, settings = null, generation } = {}) {
      requireCurrentLoad()
      if (generation !== undefined && state.generation !== generation) throw new LifecycleError('WINDOW_CHANGED', '停用窗口已变化，请重新核对。')
      if (state.phase === 'active') throw new LifecycleError('NOT_DISABLED', '没有停用窗口可核对')
      const at = now()
      state.phase = 'awaiting-manual-resume'
      state.reenabledAt = at
      state.reconciliations.push({ at, settings: clone(settings), ...clone(report) })
      state.history.push({ generation: state.generation, event: 'reconciled', at, entries: report?.entries?.length ?? 0 })
      persist()
      return clone(state)
    },
    /** Explicit human resume. Refuses before a reconciliation exists. */
    manualResume({ note = null } = {}) {
      requireCurrentLoad()
      if (state.phase === 'active') return clone(state)
      if (state.phase !== 'awaiting-manual-resume' || state.reconciliations.length === 0) {
        throw new LifecycleError('RECONCILE_REQUIRED', '重新启用前必须先核对停用期间的现场与成果')
      }
      const at = now()
      state.phase = 'active'
      state.manualResume = { at, note: note === null ? null : String(note).slice(0, 500), generation: state.generation }
      state.history.push({ generation: state.generation, event: 'manual-resume', at })
      persist()
      return clone(state)
    },

    /**
     * Discard the previous window and receipts while retaining a closed gate.
     * Start a fresh, empty window so earlier reconciliation and authorization
     * cannot be replayed against the cleared registry.
     */
    clearHistory() {
      requireCurrentLoad()
      const wasClosed = state.phase !== 'active'
      const generation = state.generation + 1
      state = { ...emptyState(), generation }
      if (wasClosed) {
        state.phase = 'disabled'
        state.disabledAt = now()
        state.window = { reason: 'data-cleared', disabledAt: state.disabledAt, inFlight: [], settings: null }
      }
      persist()
      return clone(state)
    },
  }
  if (startup) {
    const previous = state.phase === 'active' ? null : state.window
    closeWindow('plugin-loaded', previous?.inFlight ?? [], previous?.settings ?? null)
  }
  return gate
}

/** Bounded digest of the persisted Hive tables, used to spot binding changes across a disable window. */
export function settingsDigest({ store, intakeStore, executionStore } = {}) {
  const ids = (list, pick) => (typeof list === 'function' ? list() : []).map(pick).filter(Boolean).sort()
  const spaceIds = ids(() => store?.listSpaces?.() ?? [], space => space?.id)
  const intakeKeys = ids(() => intakeStore?.listTakeovers?.() ?? [], record => record?.repoKey && record?.number ? record.repoKey + '#' + record.number : null)
  const executionKeys = ids(() => executionStore?.list?.() ?? [], record => record?.issueKey)
  return { spaceIds, intakeKeys, executionKeys }
}

/** Differences between two settings digests (added/removed entries per table). */
export function diffSettings(before, after) {
  const diff = {}
  for (const key of ['spaceIds', 'intakeKeys', 'executionKeys']) {
    const a = new Set(before?.[key] ?? [])
    const b = new Set(after?.[key] ?? [])
    diff[key] = { added: [...b].filter(item => !a.has(item)), removed: [...a].filter(item => !b.has(item)) }
  }
  return diff
}

function deliveriesOf(record) {
  return (record?.deliveries ?? []).map(delivery => ({ id: delivery?.id ?? null, status: delivery?.status ?? null, endKind: delivery?.endKind ?? null }))
}

/**
 * Synchronously describe work that is still in flight at disable time.
 * `headCommit(worktreePath)` and `remoteBaseline(worktreePath)` are injected so
 * the module stays free of Git; a null baseline is later reported as unverified,
 * never as zero changes.
 */
export function describeInFlight({ executionStore, intakeStore, headCommit = () => null, remoteBaseline = null, includeOpen = false } = {}) {
  const intakes = typeof intakeStore?.listTakeovers === 'function' ? intakeStore.listTakeovers() : []
  const records = typeof executionStore?.list === 'function' ? executionStore.list() : []
  const entries = []
  for (const record of records) {
    const seat = record?.seats?.at(-1) ?? null
    const deliveries = deliveriesOf(record)
    const openDeliveries = deliveries.filter(delivery => ['pending', 'requested', 'accepted', 'unknown'].includes(delivery.status) && !delivery.endKind)
    const intake = intakes.find(item => item?.repoKey === record.repoKey && item?.number === record.number) ?? null
    if (seat?.status !== 'held' && openDeliveries.length === 0 && !(includeOpen && intake?.issueState?.toUpperCase() === 'OPEN')) continue
    let remoteTracking = null
    if (remoteBaseline !== null && record.worktreePath) {
      try { remoteTracking = remoteBaseline(record, record.worktreePath) } catch (error) { remoteTracking = { refs: null, error: String(error?.message ?? error).slice(0, 300) } }
    }
    entries.push({
      issueKey: record.issueKey ?? null,
      spaceId: record.spaceId ?? null,
      title: intake?.title ?? record.title ?? null,
      sessionId: record.sessionId ?? null,
      worktreePath: record.worktreePath ?? null,
      branch: record.branch ?? null,
      headCommit: record.worktreePath ? headCommit(record.worktreePath) : null,
      remoteTracking,
      seat: seat === null ? null : { slotId: seat.slotId ?? null, status: seat.status ?? null },
      deliveries,
      intake: intake === null ? null : { issueState: intake.issueState ?? null, startRequested: intake.startIntent?.requested === true, queueHold: intake.queue?.hold ?? null, hold: intake.hold?.active === true },
    })
  }
  return entries
}

/** Normalize local remote-tracking and ls-remote ref names to one comparable form. */
export function normalizeRemoteRefs(refs) {
  const out = {}
  for (const [ref, sha] of Object.entries(refs ?? {})) {
    const key = String(ref).replace(/^refs\/remotes\/[^/]+\//, 'heads/').replace(/^refs\//, '')
    out[key] = sha
  }
  return out
}

/**
 * Select the ONE tracking ref that corresponds to the bound branch. Other
 * branches and HEAD are context only and are never diffed. A missing or
 * ambiguous mapping is unknown, not a deletion.
 */
export function selectRemoteBaseline(remoteTracking) {
  const refs = remoteTracking?.refs ?? null
  if (refs === null) return { known: false, reason: remoteTracking?.error ?? 'no-baseline', ref: null, sha: null }
  const branch = typeof remoteTracking?.branch === 'string' && remoteTracking.branch !== '' ? remoteTracking.branch : null
  if (branch === null) return { known: false, reason: 'no-bound-branch', ref: null, sha: null }
  const remoteName = typeof remoteTracking?.remote === 'string' && remoteTracking.remote !== '' ? remoteTracking.remote : null
  let candidates = Object.entries(refs).filter(([ref]) => ref.startsWith('refs/remotes/') && ref.endsWith('/' + branch))
  if (remoteName !== null) candidates = candidates.filter(([ref]) => ref.startsWith('refs/remotes/' + remoteName + '/'))
  if (candidates.length === 0) return { known: false, reason: 'no-tracking-ref', ref: null, sha: null }
  const shas = new Set(candidates.map(([, sha]) => sha))
  if (shas.size > 1) return { known: false, reason: 'ambiguous-tracking-ref', ref: null, sha: null }
  return { known: true, reason: null, ref: 'heads/' + branch, sha: candidates[0][1] }
}

/**
 * Compare the recorded baseline with one read of the SAME bound remote branch.
 * Unreadable, missing-baseline, ambiguous mapping or a changed binding is
 * reported as unverified - never as unchanged, stopped or deleted.
 */
export function compareRemoteVersion({ baseline, read } = {}) {
  const selected = selectRemoteBaseline(baseline)
  const base = { baselineKnown: selected.known, ref: selected.ref, before: selected.sha, after: null, changed: [], bindingChanged: false, reason: selected.reason, error: null, url: baseline?.url ?? null }
  if (read?.error) return { ...base, status: 'unverified', error: read.error }
  if (!selected.known) return { ...base, status: 'unverified' }
  if (baseline?.url && read?.url && baseline.url !== read.url) return { ...base, status: 'unverified', bindingChanged: true, reason: 'bound-remote-changed' }
  if (baseline?.branch && read?.branch && baseline.branch !== read.branch) return { ...base, status: 'unverified', bindingChanged: true, reason: 'bound-branch-changed' }
  const after = normalizeRemoteRefs(read?.refs)[selected.ref] ?? null
  const changed = selected.sha === after ? [] : [{ ref: selected.ref, before: selected.sha, after }]
  return { ...base, status: changed.length > 0 ? 'changed' : 'unchanged', after, changed, url: read?.url ?? baseline?.url ?? null }
}

/** Compare two remote ref maps; added and removed refs both count as change. */
export function diffRemoteRefs(before, after) {
  const a = before ?? {}
  const b = after ?? {}
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  return [...keys].filter(key => a[key] !== b[key]).sort().map(ref => ({ ref, before: a[ref] ?? null, after: b[ref] ?? null }))
}

const GLOBAL_CONTINUE = [
  /^\s*(?:请)?(?:继续|恢复)\s*(?:Hive|蜂巢|调度|派单)(?:的)?\s*(?:运行|调度|工作|派单)?\s*[!！。.~～]*\s*$/i,
  /^\s*(?:hive|ghost hive)\s*[:：,]?\s*(?:resume|continue|re-?enable)\s*[!！。.~～]*\s*$/i,
  /^\s*(?:resume|continue|re-?enable)\s+(?:the\s+)?(?:hive|ghost hive)\s*[!！。.~～]*\s*$/i,
]

/**
 * Narrow parser for a GLOBAL Hive continue. Only a direct, current-turn human
 * command counts: questions, reported speech, conditions and negations never
 * authorize. It says nothing about per-issue recovery, which keeps #27's own
 * single-issue authorization.
 */
export function analyzeGlobalContinueInstruction(text) {
  const raw = typeof text === 'string' ? text.trim() : ''
  if (raw === '') return { kind: 'not-direct', reason: '当回合没有真实用户消息' }
  if (/[？?]/.test(raw) || /(吗|呢)\s*$/.test(raw)) return { kind: 'discussion', reason: '提问不构成继续授权' }
  if (/(他说|她说|他们说|请问|你觉得|你认为|建议|要不要|是否应该|是否可以|听说|如果|假如|假设)/.test(raw)) return { kind: 'discussion', reason: '转述、征询或条件不构成继续授权' }
  if (/(?:不要|别|不用|不必|先别|暂不|拒绝|取消|不继续|不恢复)/.test(raw)) return { kind: 'negated', reason: '指令包含否定子句' }
  if (!GLOBAL_CONTINUE.some(pattern => pattern.test(raw))) return { kind: 'not-direct', reason: '需要明确的 Hive 全局继续指令（例如「继续 Hive 调度」或「resume hive」）' }
  return { kind: 'continue' }
}

/**
 * The identity contract for a GLOBAL action: a main session (never a subagent)
 * that is already recorded as a space manager. A dedicated operations account
 * or entry would be a different contract; this branch has none, so the minimal
 * native implementation is the registered main session.
 */
export function authorizeGlobalOperator({ agent, intakeStore, assertMainSession = null, isCurrentManager = null }) {
  if (typeof assertMainSession === 'function') assertMainSession(agent)
  const sessionId = agent?.session?.id
  if (!isNonEmptyString(sessionId)) throw new LifecycleError('MAIN_SESSION_REQUIRED', '请在原生主会话中操作。')
  const authorized = isCurrentManager ? isCurrentManager(sessionId)
    : intakeStore?.listTakeovers?.().some(record => record?.mainSessionId === sessionId)
  if (!authorized) throw new LifecycleError('MAIN_SESSION_REQUIRED', 'Hive 全局继续指令只能从已登记的总管主会话下达。')
  return { sessionId }
}

/**
 * Bind a parsed continue to the window that is currently awaiting a human.
 * The returned verdict carries the generation and disable time; resuming later
 * re-checks them so an authorization can never apply to a different window.
 */
export function bindResumeAuthorization({ lifecycle, userText }) {
  const verdict = analyzeGlobalContinueInstruction(userText)
  if (verdict.kind !== 'continue') return verdict
  const current = lifecycle.snapshot()
  if (current.phase === 'active') return { kind: 'not-disabled', reason: 'Hive 未处于停用/待继续状态' }
  if (current.phase !== 'awaiting-manual-resume' || (current.reconciliations ?? []).length === 0) return { kind: 'reconcile-required', reason: '先核对停用期间的现场与成果' }
  return { kind: 'continue', generation: current.generation, disabledAt: current.disabledAt }
}

/** Re-check window binding, then open the gate. Refuses stale or forged verdicts. */
export function manualResumeWithAuthorization({ lifecycle, verdict, note = null }) {
  if (verdict?.kind !== 'continue') throw new LifecycleError('AUTHORIZATION_REQUIRED', '需要当回合明确的 Hive 全局继续指令')
  const current = lifecycle.snapshot()
  if (current.phase !== 'awaiting-manual-resume') throw new LifecycleError('NOT_AWAITING', '当前不处于待人工继续状态')
  if (current.generation !== verdict.generation || current.disabledAt !== verdict.disabledAt) throw new LifecycleError('WINDOW_CHANGED', '停用窗口在授权后已变化，请重新核对并重新下达继续指令')
  return lifecycle.manualResume({ note })
}

// Only the live observer can establish a clean candidate before and after a test.
// A native Bash receipt alone proves an outcome, never the version it ran on.
function startupTests(record, session) {
  const runs = (record?.testRuns ?? []).filter(run => run.sessionId === record.sessionId)
  const tests = new Map(runs.map(run => [run.callSeq + ':' + run.commandDigest, {
    nativeSeq: run.callSeq, commandDigest: run.commandDigest, head: run.head, exitCode: run.exitCode, status: 'unverified',
  }]))
  const deliveries = new Set((record?.deliveries ?? []).filter(d => d.sessionId === record.sessionId && d.status !== 'rejected').map(d => d.id))
  const tree = session?.worktree
  function matchesWorktree(cwd) {
    if (typeof cwd !== 'string' || !record.worktreePath) return false
    try { return fs.realpathSync(path.resolve(record.worktreePath, cwd)) === tree?.toplevel } catch { return false }
  }
  function bashExitCode(content, meta) {
    if (meta?.kind != null && meta.kind !== 'foreground') return null
    if (meta?.signal || meta?.aborted || meta?.timedOut || meta?.stopped || meta?.jobId) return null
    if (meta?.cwd != null && (typeof meta.cwd !== 'string' || !path.isAbsolute(meta.cwd) || !matchesWorktree(meta.cwd))) return null
    const last = Array.isArray(content) ? content.at(-1) : null
    if (last?.type !== 'text' || typeof last.text !== 'string' || !last.text.trim()) return null
    // DSH can append a nonzero exit footer after a stop or timeout marker.
    if (/^started background job /u.test(last.text)
      || /^\[(?:still running after |timed out after |stopped: |killed by signal: |sandbox: )/mu.test(last.text)) return null
    const code = last.text.match(/(?:^|\n)\[exit code: (\d{1,3})\]\s*$/u)?.[1]
    if (code != null) return Number(code) <= 255 ? Number(code) : null
    // Native foreground Bash omits the footer on success. Require its Host cwd.
    if (!meta?.cwd || meta.exitCode !== undefined || /^\[exit code:/mu.test(last.text)) return null
    return 0
  }
  let turn = null
  let assigned = false
  const calls = new Map()
  const results = new Map()
  const roots = new Map()
  const bindingCounts = new Map()
  // A repeated ID, even after a plausible result, cannot identify one invocation.
  const seen = new Set()
  const seenResults = new Set()
  const ambiguous = new Set()
  for (const { type, data, sessionId } of session?.events ?? []) {
    if (sessionId != null && sessionId !== record.sessionId) continue
    const isResult = type === 'tool/result' || type === 'tool/ptc-dispatch'
    if (!isResult && type !== 'tool/call' && type !== 'tool/ptc-dispatch-start') continue
    const id = type === 'tool/call' ? data?.callId : type === 'tool/result' ? data?.message?.toolCallId : data?.subCallId
    if (!id) continue
    const ids = isResult ? seenResults : seen
    if (ids.has(id)) ambiguous.add(id)
    ids.add(id)
  }
  for (const { type, seq, sessionId, data } of session?.events ?? []) {
    if (!data || !Number.isSafeInteger(seq) || (sessionId != null && sessionId !== record.sessionId)) continue
    if (type === 'turn/start' || type === 'turn/end') {
      roots.clear()
      assigned = false
      turn = type === 'turn/start' ? data.turn : null
    }
    if (type === 'user/message') {
      const source = data.source
      if (source?.rpcId == null && ['runtime-context', 'skill-catalog', 'time-context'].includes(source?.kind)) continue
      roots.clear()
      assigned = source?.kind === 'user' && source.rpcId != null && deliveries.has(source.rpcId)
    }
    if (!assigned || !Number.isSafeInteger(turn)) continue
    const nested = type === 'tool/ptc-dispatch-start' || type === 'tool/ptc-dispatch'
    const id = nested ? data.subCallId : type === 'tool/result' ? data.message?.toolCallId : data.callId
    if (!id || ambiguous.has(id)) continue
    const root = nested ? roots.get(data.rootCallId) : null
    if (nested) {
      // PTC events omit turn/step. They must be inside this run_code call.
      if (!root || root.seq >= seq || data.parentCallId !== data.rootCallId
        || (data.turn != null && data.turn !== turn) || (data.step != null && data.step !== root.step)) continue
    } else {
      if (data.turn !== turn || !Number.isSafeInteger(data.step)) continue
      if (type === 'tool/call' && data.name === 'run_code' && !data.host) roots.set(id, { seq, step: data.step })
      if (type === 'tool/result') roots.delete(id)
    }
    if (type === 'tool/result' || type === 'tool/ptc-dispatch') {
      results.set(id, { seq, data, nested })
    } else if ((type === 'tool/call' || nested) && data.name === 'bash' && !data.host) {
      let args = data.arguments
      if (typeof args === 'string') { try { args = JSON.parse(args) } catch { continue } }
      if (typeof args?.command !== 'string' || args.run_in_background || args.sandbox_permissions) continue
      if (!args.description?.startsWith?.('[HIVE-TEST] ') && !/^# \[HIVE-TEST\]\r?\n/u.test(args.command)) continue
      const commandDigest = testCommandDigest(args.command)
      if (args.workdir !== undefined && !matchesWorktree(args.workdir)) continue
      const rootSeq = nested ? root.seq : seq
      const key = rootSeq + ':' + commandDigest
      bindingCounts.set(key, (bindingCounts.get(key) ?? 0) + 1)
      calls.set(id, { seq, data, nested, commandDigest, rootSeq, key })
    }
  }
  for (const [id, call] of calls) {
    const { seq, data, nested, commandDigest, rootSeq, key } = call
    const result = results.get(id)
    const end = result?.data
    const message = nested ? end : end?.message
    const paired = result?.seq > seq && result.nested === nested
      && !end.error && message?.isError === false && (nested
        ? end.rootCallId === data.rootCallId && end.name === 'bash'
          && end.arguments != null && Object.keys(end.arguments).length === Object.keys(data.arguments).length
          && Object.entries(data.arguments).every(([key, value]) => end.arguments[key] === value)
        : data.turn === end.turn && data.step === end.step && message.role === 'tool' && message.source?.kind === 'tool' && message.source.callId === id
          && [end.name, message.toolName, message.name].every(name => name == null || name === 'bash'))
    const exitCode = paired ? bashExitCode(message.content, end.meta) : null
    // One run_code event can contain multiple identical Bash calls. The live
    // observer only binds the root, so never assign one proof to both calls.
    const matches = runs.filter(r => r.callSeq === rootSeq && r.rootCallId === (nested ? data.rootCallId : id) && r.commandDigest === commandDigest)
    const run = matches.length === 1 && bindingCounts.get(key) === 1 ? matches[0] : null
    if (matches.length && !run) tests.delete(key)
    const verified = run && run.exitCode === exitCode && tree?.readable && tree.dirtyPaths === 0 && run.head === tree.head
      && run.branch === tree.branch && run.branch === record.branch && run.cwd === tree.toplevel
    tests.set(run ? key : seq + ':' + commandDigest, { nativeSeq: seq, commandDigest, head: run?.head ?? null, exitCode: exitCode ?? run?.exitCode ?? null,
      status: verified ? 'verified' : 'unverified' })
  }
  return [...tests.values()]
}

/**
 * Reconcile the disable window against the current world. Read-only: it reads
 * the persisted ledger, native session state, Git facts and (when injected)
 * the real remote version, and returns a report for `recordReconciliation`.
 * Unreadable or missing-baseline evidence is reported as unverified, never as
 * 'stopped' or 'zero changes'.
 */
export async function reconcileDisableWindow({ window, executionStore, intakeStore, nativeState = null, remoteBaseline = null, headCommit = () => null, countCommits = () => null, remoteState = null, issueState = null, pullRequests = null, settings = null, now = nowIso } = {}) {
  if (window === null || typeof window !== 'object') throw new LifecycleError('NOT_DISABLED', '没有停用窗口可核对')
  const intakes = typeof intakeStore?.listTakeovers === 'function' ? intakeStore.listTakeovers() : []
  const entries = []
  const work = new Map((window.inFlight ?? []).map(entry => [entry.issueKey, entry]))
  if (window.reason === 'plugin-loaded') {
    for (const entry of describeInFlight({ executionStore, intakeStore, includeOpen: true })) {
      if (work.get(entry.issueKey)?.sessionId !== entry.sessionId) {
        if (remoteBaseline && entry.worktreePath) {
          const [repoKey, number] = entry.issueKey.split('#')
          try { entry.remoteTracking = await remoteBaseline(executionStore.getByIssue(repoKey, Number(number)), entry.worktreePath) }
          catch (error) { entry.remoteTracking = { refs: null, error: String(error?.message ?? error).slice(0, 300) } }
        }
        work.set(entry.issueKey, entry)
      }
    }
  }
  for (const before of work.values()) {
    const [repoKey, numberText] = String(before.issueKey ?? '').split('#')
    const number = Number.parseInt(numberText, 10)
    const record = isNonEmptyString(repoKey) && Number.isSafeInteger(number) && typeof executionStore?.getByIssue === 'function' ? executionStore.getByIssue(repoKey, number) : null
    const intake = intakes.find(item => item?.repoKey === record?.repoKey && item?.number === record?.number) ?? null
    let session = null
    if (nativeState !== null && before.sessionId) {
      try { session = await nativeState(before.sessionId, record) } catch (error) { session = { error: String(error?.message ?? error).slice(0, 300) } }
    }
    const headAfter = session?.worktree?.head ?? (record?.worktreePath ? await headCommit(record.worktreePath) : null)
    const newCommits = !before.headCommit || !headAfter ? null
      : before.headCommit === headAfter ? 0 : await countCommits(before.headCommit, headAfter, record.worktreePath)
    const deliveriesAfter = deliveriesOf(record)
    const newDeliveries = deliveriesAfter.filter(delivery => !before.deliveries.some(old => old.id === delivery.id))
    let issue = { state: intake?.issueState ?? null, source: 'intake-store', status: intake?.issueState ? 'persisted' : 'unverified', error: null }
    if (issueState !== null) {
      try {
        const read = await issueState({ entry: before, record, intake })
        issue = read?.state ? { state: read.state, source: read.source ?? 'remote', status: 'verified', error: null } : { state: null, source: read?.source ?? 'remote', status: 'unverified', error: read?.error ?? '未返回工单状态' }
      } catch (error) { issue = { state: null, source: 'remote', status: 'unverified', error: String(error?.message ?? error).slice(0, 300) } }
    }
    let remote = { status: remoteState === null ? 'not-checked' : 'unverified', baselineKnown: false, ref: null, before: null, after: null, changed: [], bindingChanged: false, reason: null, error: before.remoteTracking?.error ?? null, url: null }
    if (remoteState !== null) {
      try {
        const read = await remoteState({ entry: before, record, baseline: before.remoteTracking ?? null })
        remote = compareRemoteVersion({ baseline: before.remoteTracking ?? null, read })
      } catch (error) { remote = { ...remote, status: 'unverified', error: String(error?.message ?? error).slice(0, 300) } }
    }
    let prs = []
    if (pullRequests && record && intake) {
      try { prs = await pullRequests(record, intake) } catch { prs = null }
    }
    let nativeStatus = 'unverified'
    if (session && !session.error) {
      if (session.running === true) nativeStatus = 'running'
      else if (Object.values(session.receipts ?? {}).some(receipt => receipt.inQueue)) nativeStatus = 'queued'
      else if (session.listed === true) nativeStatus = 'idle'
    }
    entries.push({
      issueKey: before.issueKey,
      sessionId: before.sessionId,
      listed: session?.listed ?? null,
      nativeRunning: nativeStatus === 'unverified' ? null : nativeStatus === 'running',
      nativeStatus,
      pullRequests: prs,
      receipts: session?.receipts ?? {},
      worktree: session?.worktree ?? null,
      tests: startupTests(record, session),
      nativePendingInput: session?.pendingInput ?? null,
      sessionError: session?.error ?? null,
      seatBefore: before.seat?.status ?? null,
      seatAfter: record?.seats?.at(-1)?.status ?? null,
      headBefore: before.headCommit,
      headAfter,
      newCommits,
      newDeliveries,
      issueStateBefore: before.intake?.issueState ?? null,
      issueStateAfter: issue.state,
      issueStateStatus: issue.status,
      issueStateSource: issue.source,
      issueStateError: issue.error,
      remote,
      startRequested: intake?.startIntent?.requested === true,
      queueHold: intake?.queue?.hold ?? null,
      decision: ['running', 'queued'].includes(nativeStatus) ? 'observe_inflight_no_restart' : nativeStatus === 'idle' ? 'await_manual_resume' : 'unverified_keep_closed',
    })
  }
  const changedArtifacts = entries.filter(entry => entry.newCommits > 0 || entry.newDeliveries.length > 0 || entry.remote.status === 'changed' || (entry.issueStateBefore !== null && entry.issueStateAfter !== null && entry.issueStateBefore !== entry.issueStateAfter)).map(entry => entry.issueKey)
  const unverified = entries.filter(entry => entry.tests.some(test => test.status === 'unverified') || entry.worktree?.readable === false || entry.pullRequests === null || entry.nativeStatus === 'unverified' || entry.issueStateStatus === 'unverified' || entry.remote.status === 'unverified').map(entry => entry.issueKey)
  return {
    at: now(),
    entries,
    changedArtifacts,
    unverified,
    stillRunning: entries.filter(entry => entry.nativeRunning).map(entry => entry.issueKey),
    settings,
  }
}
