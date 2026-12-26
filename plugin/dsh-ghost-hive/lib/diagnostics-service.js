// Remote facade for the Ghost Hive diagnostics settings section (T58a / #80;
// T58b / #81 adds the per-error 重查/重试 entries, hardened after review). The
// diagnostics snapshot and BOTH T58b entries are strictly read-only. 重查
// re-runs the formal recovery field classification against real native inputs
// without backfilling, cancelling or releasing anything. 重试 never dispatches
// from the page: retryPlan verifies the exact failure identity + version the
// user saw against the fresh trusted projection, confirms the formal recovery
// window, resolves the space's verified manager session (#55 claim discipline)
// and returns a pre-filled narrow instruction that the Web client appends to
// the manager session's UNSENT draft. The real user sends it in their own turn
// and the existing formal tool re-verifies everything under lock. Guessed keys,
// stale page buttons, tampered requests and cross-space targets fail closed
// with zero deliveries. All page-facing results are whitelist projections.
import fs from 'node:fs'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { collectDiagnostics } from './diagnostics.js'
import { collectMessageFlow } from './diagnostics/message-flow.js'
import { parseErrorKey, recheckDiagnosticError, planRetryHandoff } from './recheck.js'
import { collectApprovalStats } from './approval-stats.js'

const SERVICE_KEY = 'hiveDiagnostics'
export const HIVE_DIAGNOSTICS_NAMESPACE = 'hive'

const RECHECK_TIMEOUT_MS = 90_000

function messageOf(error) { return String(error?.message ?? error).slice(0, 300) }

export class HiveDiagnosticsService extends TypertRemoteService {
  constructor(ctx, { store, executionStore, worktreeStore, supervisionPath = null, capacityService = null, nativeServices, intakeStore = null, workspaceRegistry = null, mainSettlesPath = null, candidateStore = null, mergeAdapterFactory = null, issueAdapterFactory = null, stateDir = null, reminders = null, consult = null, exchange = null, reviewStore = null, conflictStore = null }) {
    super(ctx, SERVICE_KEY, { namespace: HIVE_DIAGNOSTICS_NAMESPACE })
    this.store = store
    this.executionStore = executionStore
    this.worktreeStore = worktreeStore
    this.supervisionPath = supervisionPath
    this.capacityService = capacityService
    this.nativeServices = nativeServices
    this.intakeStore = intakeStore
    this.workspaceRegistry = workspaceRegistry
    this.mainSettlesPath = mainSettlesPath
    this.candidateStore = candidateStore
    this.mergeAdapterFactory = mergeAdapterFactory
    this.issueAdapterFactory = issueAdapterFactory
    this.stateDir = stateDir
    this.reminders = reminders
    this.consult = consult
    this.exchange = exchange
    this.reviewStore = reviewStore
    this.conflictStore = conflictStore
  }

  nativeSessionServices() {
    const services = this.nativeServices()
    if (!services?.sessionController) throw new Error('原生会话服务不可用，无法核对。')
    return services
  }

  /** Fresh supervision entries (read-only, never creates the file). */
  readSupervisionEntries() {
    if (!this.supervisionPath) return null
    try {
      return fs.existsSync(this.supervisionPath) ? (JSON.parse(fs.readFileSync(this.supervisionPath, 'utf8')).issues ?? []) : []
    } catch { return null }
  }

  /** Read main-settles.json strictly read-only (never creates or writes the file). */
  readMainSettles() {
    if (!this.mainSettlesPath) return null
    try {
      if (!fs.existsSync(this.mainSettlesPath)) return { version: 1, deliveries: [], summaries: [] }
      const parsed = JSON.parse(fs.readFileSync(this.mainSettlesPath, 'utf8'))
      if (!parsed || !Array.isArray(parsed.deliveries) || !Array.isArray(parsed.summaries)) return null
      return parsed
    } catch { return null }
  }

  mainSettleAdapters() {
    return {
      mergeAdapter: typeof this.mergeAdapterFactory === 'function' ? this.mergeAdapterFactory() : null,
      issueAdapter: typeof this.issueAdapterFactory === 'function' ? this.issueAdapterFactory() : null,
    }
  }

  /** One bounded, already-redacted snapshot of every Hive capability. Read-only. */
  async diagnostics() {
    const sourceErrors = []
    const read = (source, fn, fallback) => {
      try { return fn() } catch (error) { sourceErrors.push({ source, message: messageOf(error) }); return fallback }
    }
    const spaces = read('spaces', () => this.store.listSpaces(), [])
    const executions = read('executions', () => this.executionStore.list(), [])
    const worktrees = read('worktrees', () => this.worktreeStore.list(), [])
    const supervision = this.supervisionPath
      ? read('supervision', () => (fs.existsSync(this.supervisionPath) ? (JSON.parse(fs.readFileSync(this.supervisionPath, 'utf8')).issues ?? []) : []), [])
      : []
    if (!this.supervisionPath) sourceErrors.push({ source: 'supervision', message: '监督记录未接入' })

    const native = { available: false, rows: [], error: null }
    const services = this.nativeServices()
    const controller = services?.sessionController
    if (controller && typeof controller.list === 'function') {
      native.available = true
      try {
        const listed = await controller.list({}, AbortSignal.timeout(5000))
        if (!Array.isArray(listed?.items)) throw new Error('Invalid native session list')
        native.rows = listed.items.map(row => ({ sessionId: row?.sessionId, running: row?.running }))
      } catch (error) { native.error = messageOf(error) }
    } else {
      native.error = '原生会话服务不可用'
    }

    const capacity = this.capacityService
      ? { available: true, limit: Number.isSafeInteger(this.capacityService.backfill?.capacity) ? this.capacityService.backfill.capacity : null, snapshot: null, error: null }
      : { available: false, limit: null, snapshot: null, error: '容量服务未接入' }

    return collectDiagnostics({
      now: new Date().toISOString(),
      spaces, executions, worktrees, supervision, native, capacity, sourceErrors,
      ...(this.mainSettlesPath ? { mainSettles: this.readMainSettles() ?? { version: 1, deliveries: [], summaries: [] } } : {}),
    })
  }

  /**
   * Read-only projection of message receipts in spaces the viewer currently
   * belongs to. No native prompt/inject is invoked and no ledger is written.
   * A guessed or revoked session yields the same empty, closed result.
   */
  async messageFlow(viewerSessionId) {
    const read = (fn, fallback = []) => { try { return fn() ?? fallback } catch { return fallback } }
    const spaces = read(() => this.store.listSpaces({ includeArchived: true }))
    const executions = read(() => this.executionStore.list())
    const workspaces = read(() => this.workspaceRegistry?.list?.())
    const reviews = read(() => this.reviewStore?.list?.())
    const conflicts = read(() => this.conflictStore?.list?.())
    const reminders = read(() => this.reminders?.ledger?.())
    let consultNotices = []
    if (this.stateDir) {
      try {
        const file = JSON.parse(fs.readFileSync(this.stateDir + '/consults.json', 'utf8'))
        consultNotices = file && typeof file.notices === 'object' && file.notices !== null && !Array.isArray(file.notices) ? Object.values(file.notices) : []
      } catch { /* absent or unreadable ledger: no notices, never create it */ }
    }
    return collectMessageFlow({
      now: new Date().toISOString(), viewerSessionId, spaces, executions, workspaces,
      reminders, consult: this.consult, exchange: this.exchange, reviews, conflicts, consultNotices,
      workspaceRegistry: this.workspaceRegistry,
    })
  }

  async recheck(key, fingerprint, deliveryId) {
    const parsed = parseErrorKey(key)
    if (!parsed) throw new Error('无法识别的诊断错误键；请在设置页对具体错误项操作。')
    const services = this.nativeSessionServices()
    return recheckDiagnosticError({
      key,
      kind: parsed.kind,
      issueKey: parsed.issueKey,
      deliveryId: typeof deliveryId === 'string' ? deliveryId : null,
      fingerprint: typeof fingerprint === 'string' ? fingerprint : null,
      executionStore: this.executionStore,
      worktreeStore: this.worktreeStore,
      readSupervision: () => this.readSupervisionEntries(),
      store: this.store,
      intakeStore: this.intakeStore,
      candidateStore: this.candidateStore,
      readMainSettles: () => this.readMainSettles(),
      ...this.mainSettleAdapters(),
      sessionController: services.sessionController,
      signal: AbortSignal.timeout(RECHECK_TIMEOUT_MS),
    })
  }

  /** Recent command/approval statistics, strictly read-only from native session logs. */
  async approvalStats(options, signal) {
    const input = options && typeof options === 'object' && !Array.isArray(options) ? options : {}
    const added = input.added === undefined || input.added === null ? undefined : input.added
    if (added !== undefined && !Array.isArray(added)) throw new TypeError('approval stats added must be an array of command keys')
    const services = this.nativeServices()
    if (!services?.sessionController) throw new Error('原生会话服务不可用，无法读取审批统计。')
    return collectApprovalStats({
      sessionController: services.sessionController,
      signal,
      ...(input.window !== undefined ? { window: input.window } : {}),
      ...(input.sort !== undefined ? { sort: input.sort } : {}),
      ...(added !== undefined ? { added: added.filter(item => typeof item === 'string').slice(0, 500) } : {}),
    })
  }

  async retryPlan(key, fingerprint, deliveryId) {
    const parsed = parseErrorKey(key)
    if (!parsed) throw new Error('无法识别的诊断错误键；请在设置页对具体错误项操作。')
    const services = this.nativeSessionServices()
    return planRetryHandoff({
      key,
      kind: parsed.kind,
      issueKey: parsed.issueKey,
      deliveryId: typeof deliveryId === 'string' ? deliveryId : null,
      fingerprint: typeof fingerprint === 'string' ? fingerprint : null,
      executionStore: this.executionStore,
      worktreeStore: this.worktreeStore,
      readSupervision: () => this.readSupervisionEntries(),
      store: this.store,
      intakeStore: this.intakeStore,
      sessionController: services.sessionController,
      workspaceRegistry: this.workspaceRegistry,
      candidateStore: this.candidateStore,
      readMainSettles: () => this.readMainSettles(),
      ...this.mainSettleAdapters(),
      signal: AbortSignal.timeout(RECHECK_TIMEOUT_MS),
    })
  }
}

export function registerHiveDiagnosticsRemote(ctx, deps) {
  return new HiveDiagnosticsService(ctx, deps)
}

const REMOTE_EXPORTS = ['diagnostics', 'messageFlow', 'recheck', 'retryPlan', 'approvalStats']
for (const method of REMOTE_EXPORTS) {
  Remote({ name: method })(HiveDiagnosticsService.prototype[method], {
    name: method,
    private: false,
    static: false,
    addInitializer(initializer) { initializer.call(Object.create(HiveDiagnosticsService.prototype)) },
  })
}
