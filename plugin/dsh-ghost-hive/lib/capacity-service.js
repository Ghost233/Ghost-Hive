// Internal single-Host capacity service (T20b). Deliberately NOT a registered,
// model-visible Tool: it is built by the production plugin's apply() and also
// directly by trusted Host fixtures, via this factory. No background daemon, no
// auto-resume on restart, and only explicitly-authorized ready orders dispatch.
//
// Settle-driven backfill lives here, not in test probes: only sessions the trusted
// capacity entry started THIS run are subscribed, so nothing is woken on
// init/restart. When the native barrier provably releases a held seat, exactly one
// waiting order is backfilled.
import { readHead, readCommitProgress } from './async-git.js'
import { createPrecheckCache, precheckKeyOf, DEFAULT_PRECHECK_RECONCILE_MS } from './precheck-cache.js'
import { reconcileIssueExecution, recoverIssueExecution } from './recovery.js'
import { listedDirectory, dispatchIssueExecution, executionGate, syncExecution, readSessionEvents, summarizeTurns, summarizeDelivery } from './execution.js'
import { prepareRepairReuse } from './reuse/executor-reuse.js'
import { preparationFailure } from './events.js'
import { openCapacityBackfill, pendingFirstPrompt, recordHasUnknownDelivery, releasesSeat } from './scheduler.js'
import { evaluateOwnerArrangement, arrangementHoldOfEntry, findConflictingSharedPartWriters, findMatchingCoordinationSyncHold } from './owner/arrangement.js'
import { resolveMatchSets } from './owner/repo-issues.js'
import { isSummaryIntake } from './owner/convert.js'
import { isNoWorktreeMode, WorktreePreparationError } from './worktree.js'
import { openCapacitySettings } from './capacity-settings.js'
import { heldFromExecutions, uniqueHeldLeases, planCapacity, DEFAULT_CAPACITY } from './capacity.js'
import { spaceLifecycleOf } from './lifecycle.js'
import { parseAcceptanceItems, withOwningPlan, planResume, resumeDispatchMetadata, planManualGate, summarizeUserTurns, boardContinueAutomaticIds, dependencyPlanStateOf, dependencyWaitStampOf, sameDependencyWaitPlan } from './resume-guidance.js'
import { readGitHubIssue, readGitHubSubIssuesPage } from './github-issue.js'
import { managerOrderPassed } from './intake.js'
import { hasUsableCompletedDelivery, recheckCompletedDependents, resumePendingExpansion } from './intake.js'
import { createReviewAutoFix } from './review/auto-fix.js'
import { createPostDeliveryRepairBackfill } from './integration/post-delivery-repair.js'
import { createReviewAutoRereview } from './review/auto-rereview.js'
import { planHandoffRecall, readHandoffProgress, recallDelivered, recallBlocked, recallResolved, shouldResolveRecallState, HANDOFF_RECALL_KIND } from './supervision/handoff.js'
import { evaluateIssuePlanContinuation, isPlanWaitConditionChanged, mergePlanContinuationReceipt, PLAN_WAIT_KIND } from './supervision/plan-continuation.js'
import { ExclusiveResourceError, RESOURCE_WAIT_KIND, hasParticipantResourceHold, hasUnknownResourceWakeReceipt, normalizeResourceId, normalizeResourceIds } from './exclusive-resources.js'
import { reconcileExclusiveResourceHolds } from './exclusive-resource-recovery.js'
import { findRequestEvidence } from './routing/index.js'
import { beginOfflineWork, reconcileReconnect, reconcileOutcome, readWorktreeFacts, receiptsFromExecution, isGithubUnavailable } from './offline.js'
import { readyQueueSources } from './ready-queue.js'
import { confirmationHoldOfRecord } from './coordinate.js'
import { verifyStartAuthorization, reissueBatchStartAuthorization } from './batch-authorization.js'
import { createInFlightAuthorizationStop, authorizationStopBlocks } from './start/in-flight-stop.js'
import { createMessageChannel } from './messages/channel.js'
import { resolveStandaloneBinding, assertStandaloneScene } from './standalone/scene.js'
import { assertTargetMatches, isNoWorktreeExecution, normalizeVerificationTarget, resolveNoWorktreeWorkspace } from './no-worktree.js'
import { verifyCandidateStateForRecovery } from './candidate-artifact.js'
import { nativeWorkQueue } from './reuse/executor-reuse.js'
import { createManagerDispatchFollowup } from './manager-dispatch-followup.js'

export function nativeDispatchBlock(state) {
  if (!state || typeof state.running !== 'boolean' || !Array.isArray(state.queue)) return 'session-unrecoverable'
  if (state.running) return 'session-active'
  if (state.pendingInput?.length) return 'waiting-decision'
  if (nativeWorkQueue(state.queue).length) return 'execution-queued'
  return null
}

/**
 * T44b pre-prompt capacity gate (reuses the accepted #22/T26 beforePrompt
 * contract): the scheduler reserves seats synchronously, but every
 * preparation step afterwards crosses awaits (evidence read, worktree
 * preparation, session recovery). This gate re-checks the LATEST pause and
 * effective limit immediately before the native prompt write. A round paused
 * or shrunk out of its seat after reserving is cancelled there:
 * dispatchIssueExecution releases exactly this round's held seat (never an
 * already-accepted session's) and the prompt is never written.
 */
export function createCapacityGate({ settings, executionStore, participationsOf = null, isSessionWaiting = null, isExcludedSession = null, isParticipantHeld = null }) {
  return async function capacityGate(record) {
    if (settings.paused()) {
      return { proceed: false, reason: 'paused-after-reserve', evidence: { paused: true, seatId: record?.seats?.at(-1)?.id ?? null } }
    }
    const limit = settings.effectiveCapacity()
    const participations = typeof participationsOf === 'function' ? participationsOf() : []
    const leases = heldFromExecutions(executionStore.list(), { participations, isSessionWaiting, isExcludedSession, isParticipantHeld })
    const held = leases.length
    const sessionId = typeof record?.sessionId === 'string' && record.sessionId.trim() !== '' ? record.sessionId.trim() : null
    const issueKey = typeof record?.issueKey === 'string' && record.issueKey.trim() !== '' ? record.issueKey.trim() : null
    const alreadyCounted = leases.some(lease => (sessionId && lease.sessionId === sessionId) || (!sessionId && issueKey && lease.issueKey === issueKey))
    const projected = alreadyCounted ? held : held + 1
    if (projected > limit) {
      return { proceed: false, reason: 'capacity-reduced-after-reserve', evidence: { held, projected, limit, seatId: record?.seats?.at(-1)?.id ?? null } }
    }
    return { proceed: true }
  }
}

/**
 * Compose the #22 beforePrompt chain for one dispatch round. The manual gate
 * (resume rounds only) runs FIRST because its freshest-log read crosses
 * awaits; the T44b capacity gate runs LAST so a pause or shrink landing
 * during that async read still stops the write with the newest capacity
 * state. A manual veto short-circuits; the capacity verdict always reflects
 * the latest settings. Without a settings store the manual behavior is
 * unchanged (#56) and regular dispatch keeps its plain pre-prompt checks.
 */
export function composeCapacityBeforePrompt({ capacityGate, manualBeforePrompt }) {
  if (typeof capacityGate !== 'function') return manualBeforePrompt ?? null
  return async function capacityAwareBeforePrompt(freshRecord) {
    if (typeof manualBeforePrompt === 'function') {
      const verdict = await manualBeforePrompt(freshRecord)
      if (verdict && verdict.proceed === false) return verdict
    }
    return capacityGate(freshRecord)
  }
}

/**
 * Build the capacity backfill + internal service.
 *
 * @param ctx Cordis context (uses ctx.get/ctx.on lazily; no inject required).
 * @param deps.nativeServices () => { sessionController, agents, subagents, jobs }
 * @param deps.store openHiveStore (for the default resolver's persisted bindings).
 * @param deps.executionStore shared execution seat store.
 * @param deps.worktreeStore worktree registrations for the default dispatcher.
 * @param deps.modelForRole optional ({ role, spaceId, repoKey }) => resolveRole result;
 *               production wiring passes the plugin model-settings store so capacity
 *               dispatch applies the same role defaults as tool-driven dispatch.
 * @param config capacity, capacityIntakeStore, capacityResolveSpace,
 * @param config capacity, capacitySettings (opened settings store) or
 *               capacitySettingsPath (persisted default capacity JSON),
 *               capacityIntakeStore, capacityResolveSpace,
 *               capacityDispatchOverride, capacityExecutionStore.
 */
export function createCapacityService(ctx, deps, config = {}) {
  const getSvc = name => (typeof ctx.get === 'function' ? ctx.get(name) : ctx[name])
  const hasNative = typeof ctx.get === 'function' && Boolean(ctx.get('sessionController') && ctx.get('agents') && ctx.get('subagents'))

  // Capacity settings (T44b): one persistent default plus a per-run temporary
  // override and pause flag. Without a settings store the backfill keeps its
  // plain configured limit and the control entry points stay unavailable.
  const settings = config.capacitySettings ?? (typeof config.capacitySettingsPath === 'string' && config.capacitySettingsPath.trim() !== ''
    ? openCapacitySettings({ filePath: config.capacitySettingsPath, capacity: config.capacity })
    : null)

  // Default production resolver: rebuild a full, really-bound space for one intake
  // record from the persisted space + repository tables. prepareIssueWorktree needs
  // the real repo binding (workspacePath/remote/devBranch); on no-space or repo
  // mismatch it throws, and the backfill's per-item cleanup skips and frees only
  // that item. A caller may still override via config.capacityResolveSpace.
  const defaultResolveSpace = (record) => {
    const { allSpaceRepos, repositoryKey } = deps.multiRepo
    const space = deps.store.getSpace(record.spaceId)
    if (!space) throw new Error(`空间不存在：${record.spaceId}`)
    if (record.standalone) {
      // #138: standalone continuation always binds to its business repo, never
      // the coordination coordinationRepo; active/owner/workspace are rechecked here too.
      const binding = resolveStandaloneBinding(space, record, getSvc('workspaceRegistry'))
      return { ...space, repo: binding.repo }
    }
    const repo = allSpaceRepos(space).find(candidate => repositoryKey(candidate) === record.repoKey)
    if (!repo) throw new Error(`空间「${space.name}」未绑定工单仓库 ${record.repoKey}。`)
    if (space.multiRepoMode && (repo === space.coordinationRepo || repo.owner === null)) {
      const error = new Error(`协调仓 ${repo.displayName ?? repo.repoName} 不承担业务开发，不能调度历史工单 ${record.repoKey}#${record.number}。`)
      error.code = 'COORDINATION_REPO_NOT_BUSINESS'
      throw error
    }
    return { ...space, repo }
  }
  const resolveSpaceOption = typeof config.capacityResolveSpace === 'function' ? config.capacityResolveSpace : defaultResolveSpace
  const boundRepoOf = (space, intake) => {
    if (intake?.standalone) return resolveStandaloneBinding(space, intake, getSvc('workspaceRegistry')).repo
    return space?.repo ?? space?.coordinationRepo ?? null
  }
  const assertStandaloneResumeScene = async (intake, record) => {
    try {
      const space = resolveSpaceOption(intake)
      await assertStandaloneScene({ space, intake, execution: record, workspaceRegistry: getSvc('workspaceRegistry'), env: process.env })
      return space
    } catch (error) {
      throw skipResume('standalone-scene-invalid', String(error?.message ?? error).slice(0, 300))
    }
  }

  const intakeStore = config.capacityIntakeStore ?? deps.intakeStore
  const sources = readyQueueSources(deps.store, intakeStore)
  const { isBusinessCandidate, handoffOf } = sources

  const nativeServices = deps.nativeServices ?? (() => ({ sessionController: getSvc('sessionController'), agents: getSvc('agents'), subagents: getSvc('subagents'), jobs: getSvc('jobs') }))
  const executionStore = config.capacityExecutionStore ?? deps.executionStore
  // #144 built-in formal-dispatch message channel: present without any user
  // automation rule; uses the execution delivery ledger as the only receipt.
  const ownsMessageChannel = typeof config.messageChannel?.sendFormalDispatch !== 'function'
  const messageChannel = ownsMessageChannel ? createMessageChannel({ executionStore }) : config.messageChannel
  const capacityConsult = config.capacityConsult ?? config.consult ?? deps.consult ?? null
  const startAuthorizationOf = typeof config.capacityStartAuthorizationOverride === 'function'
    ? config.capacityStartAuthorizationOverride : sources.startAuthorizationOf
  const confirmationOf = typeof config.capacityConfirmationOverride === 'function'
    ? config.capacityConfirmationOverride
    : capacityConsult && typeof capacityConsult.getStatus === 'function'
        ? ({ record, records }) => {
          let consultStatus = null
          let handoff = null
          try { consultStatus = capacityConsult.getStatus(record.spaceId) } catch { /* scoped gate fails closed below */ }
          try {
            handoff = handoffOf(record)
          } catch (error) {
            return { applicable: true, allowed: false, authorized: false, reason: 'plan-confirmation', state: 'awaiting-verification', detail: String(error?.message ?? error) }
          }
          let confirmationSkip = null
          try {
            confirmationSkip = typeof intakeStore?.getActiveConfirmationSkip === 'function'
              ? intakeStore.getActiveConfirmationSkip({ spaceId: record.spaceId, issueKey: `${record.repoKey}#${record.number}` })
              : null
          } catch (error) {
            return { applicable: true, allowed: false, authorized: false, reason: 'plan-confirmation', state: 'awaiting-verification', detail: String(error?.message ?? error) }
          }
          return confirmationHoldOfRecord({ record, handoff, consultStatus, mainSessionId: record.mainSessionId ?? null, confirmationSkip })
        }
      : null
  const reviewStore = config.capacityReviewStore ?? deps.reviewStore ?? null
  const adjudicationStore = config.capacityAdjudicationStore ?? config.adjudicateStore ?? deps.adjudicationStore ?? deps.adjudicateStore ?? null
  const participationStore = config.capacityParticipationStore ?? deps.participationStore ?? null
  const exclusiveResourceStore = config.exclusiveResourceStore ?? deps.exclusiveResourceStore ?? null
  const sessionsService = config.sessions ?? deps.sessions ?? null
  const participationsOf = () => (typeof participationStore?.listIssues === 'function' ? participationStore.listIssues() : [])
  const isSessionWaiting = (sessionId, record, issueKey) => {
    if (hasUnknownResourceWakeReceipt(record)) return false
    let resources = []
    try {
      resources = exclusiveResourceStore?.listActive?.() ?? []
    } catch {
      return false
    }
    const ownResources = resources.filter(entry => entry.sessionId === sessionId)
    if (ownResources.some(entry => entry.status === 'held')) return false
    if (ownResources.some(entry => entry.status === 'waiting' && entry.issueKey === issueKey
      && (record.assignmentId ? entry.assignmentId === record.assignmentId : entry.ownerKind !== 'participant'))) return true
    const svc = sessionsService ?? getSvc('sessions')
    const live = typeof svc?.get === 'function' ? svc.get(sessionId) : null
    if (!live || typeof live !== 'object') return false
    if (live.running === true) return false
    return live.archived === true || live.closed === true || live.sleeping === true || live.dormant === true
      || live.status === 'sleeping' || live.status === 'dormant' || live.status === 'waiting'
  }
  const isExcludedSession = (sessionId) =>
    reviewStore?.hasSession?.(sessionId) === true || adjudicationStore?.hasSession?.(sessionId) === true
  const isParticipantHeld = (assignment, issueRecord) =>
    hasParticipantResourceHold(assignment, {
      exclusiveResourceStore,
      issueKey: issueRecord?.issueKey ?? null,
      spaceId: issueRecord?.spaceId ?? null,
    })
  const currentHeldLeases = (reservations = []) => [
    ...heldFromExecutions(executionStore.list(), { participations: participationsOf(), isSessionWaiting, isExcludedSession, isParticipantHeld }),
    ...(Array.isArray(reservations) ? reservations : []),
  ]
  const capacityGate = settings ? createCapacityGate({ settings, executionStore, participationsOf, isSessionWaiting, isExcludedSession, isParticipantHeld }) : null
  const offlineStore = config.offlineStore ?? deps.offlineStore ?? null
  const arrangementStore = config.capacityArrangementStore ?? deps.arrangementStore ?? deps.ownerArrangementStore ?? null
  const workRecordStore = deps.workRecordStore ?? null
  const issueCoordination = deps.issueCoordination ?? null
  const listSpaces = typeof deps.listSpaces === 'function' ? deps.listSpaces : null

  function arrangedSharedDeliveryOf(intake, spaceId, execution = null) {
    const noWorktree = isNoWorktreeMode(intake)
      || (intake?.worktreeMode !== 'worktree' && execution?.worktreeMode === 'no-worktree')
    if (!arrangementStore || typeof arrangementStore.findByTicket !== 'function') {
      return { ticket: null, sharedDelivery: null, noWorktree }
    }
    const issueKey = `${intake.repoKey}#${intake.number}`
    const arrangement = arrangementStore.findByTicket(issueKey)
    if (!arrangement || arrangement.spaceId !== spaceId || arrangement.repoKey !== intake.repoKey) {
      return { ticket: null, sharedDelivery: null, noWorktree }
    }
    const ticket = arrangement.tickets?.find(item => item.key === issueKey) ?? null
    return {
      ticket,
      sharedDelivery: ticket?.sharedDelivery ?? null,
      noWorktree: noWorktree || ticket?.noWorktree === true,
    }
  }

  function sharedWriterHoldOf({ entry, record, arranged }) {
    if (arranged.sharedDelivery && arranged.noWorktree) {
      return {
        reason: 'shared-worktree-noworktree-conflict',
        code: 'SHARED_WORKTREE_NOWORKTREE_CONFLICT',
        detail: 'noWorktree 模式与共享工作树互斥，暂不派发。',
      }
    }
    const shared = arranged.sharedDelivery
    if (!shared || shared.mode !== 'serial') return null
    const worktreeStore = deps.worktreeStore
    if (!worktreeStore || typeof worktreeStore.getWriter !== 'function') return null
    const spaceId = record.spaceId
    const target = shared.fromIssue !== undefined && shared.fromIssue !== null
      ? worktreeStore.getByIssue?.(record.repoKey, shared.fromIssue) ?? null
      : (shared.key && typeof worktreeStore.listByDelivery === 'function'
        ? worktreeStore.listByDelivery(spaceId, shared.key).find(item => item.repoKey === record.repoKey) ?? null
        : null)
    if (!target) {
      if (shared.fromIssue !== undefined && shared.fromIssue !== null && entry.number !== shared.fromIssue) {
        return {
          reason: 'waiting-shared-target',
          code: 'SHARED_WORKTREE_TARGET_MISSING',
          detail: `等待共享来源工单 ${record.repoKey}#${shared.fromIssue} 创建工作树后串行接续。`,
        }
      }
      return null
    }
    const writer = worktreeStore.getWriter(target.id)
    if (writer && writer.issueKey !== entry.key) {
      return {
        reason: 'shared-worktree-writer-busy',
        code: 'SHARED_WORKTREE_WRITER_CONFLICT',
        detail: `共享工作树当前由 ${writer.issueKey} 持有写入锁，等待释放后串行接续。`,
      }
    }
    return null
  }
  const reworkStore = config.capacityReworkStore ?? deps.reworkStore ?? null
  const readIssue = typeof config.capacityReadIssue === 'function' ? config.capacityReadIssue : readGitHubIssue
  const expansionReadIssue = config.capacityExpansionReadIssue ?? config.capacityReadIssue ?? readGitHubIssue
  const expansionReadPage = config.capacityExpansionReadPage ?? config.capacityReadSubIssuesPage
    ?? (expansionReadIssue === readGitHubIssue ? readGitHubSubIssuesPage : null)
  const expansionNow = typeof config.capacityNow === 'function' ? config.capacityNow : () => new Date()
  const expansionRetryBase = Number.isFinite(config.capacityExpansionRetryMs) && config.capacityExpansionRetryMs >= 0
    ? config.capacityExpansionRetryMs : 50
  // T57a disable gate: one closed gate stops dispatch, resume, settle sync and
  // supervision without touching the native sessions already running.
  const lifecycleGate = config?.lifecycleGate ?? null
  const gateOpen = () => lifecycleGate === null || typeof lifecycleGate.canAct !== 'function' || lifecycleGate.canAct()
  const block = action => { try { lifecycleGate?.recordBlocked?.(action) } catch { /* evidence trail only */ } }
  // #104 optional start-authorization layer (wired by the production entry).
  // Absent in legacy fixtures => dispatch behavior is unchanged. It gates NEW
  // starts only; automatic resume rounds keep their original authorization.
  const startAuthorization = config.startAuthorization ?? null
  const managerHandoverStore = deps.managerHandoverStore ?? config.managerHandoverStore ?? null
  const recoverManagerOwnership = typeof config.recoverManagerOwnership === 'function' ? config.recoverManagerOwnership : null
  const dispatchFailureMeta = new Map()
  // Resolve the CURRENT persisted space lifecycle on demand so start preparation
  // and the scheduler share the same fresh pause/archive/unbind view.
  const resolveSpaceLifecycle = typeof config.capacitySpaceLifecycle === 'function'
    ? config.capacitySpaceLifecycle
    : (typeof deps.store?.getSpace === 'function'
      ? (spaceId => {
          const space = deps.store.getSpace(spaceId)
          if (space) return spaceLifecycleOf(space)
          return typeof deps.store.isRemovedSpace === 'function' && deps.store.isRemovedSpace(spaceId) ? 'unbound' : null
        })
      : () => null)
  // #107: read a fresh persisted intake record instead of trusting the object
  // captured before async preparation. Any read failure fails closed for a new start.
  function freshIntakeOf(intake) {
    try {
      if (!intake || !intakeStore || typeof intakeStore.listTakeovers !== 'function') return null
      return intakeStore.listTakeovers().find(item => item && item.repoKey === intake.repoKey
        && item.number === intake.number && (item.spaceId ?? null) === (intake.spaceId ?? null)) ?? null
    } catch { return null }
  }
  const orderPassed = intake => managerOrderPassed(intake, { intakeStore, reviewStore, executionStore })
  function isOwnerScopeCancelled(intake) {
    if (!intake?.parentKey || typeof intakeStore?.listTakeovers !== 'function') return false
    return intakeStore.listTakeovers().some(item => item
      && (item.repoKey + '#' + item.number) === intake.parentKey
      && (item.spaceId ?? null) === (intake.spaceId ?? null)
      && item.scope?.state === 'cancelled')
  }
  function startStopReason(intake, verifiedRepair = false) {
    if (!intake) return 'intake-missing'
    if (intake.scope?.state === 'cancelled' || isOwnerScopeCancelled(intake)) return 'scope-cancelled'
    if (intake.standalone?.initiatedBy?.kind === 'space-manager' && !['accepted', 'observed'].includes(intake.standalone.ownerHandoff?.outcome)) return 'waiting-for-owner-receipt'
    if (intake.queue?.after && !orderPassed(intake)) return 'waiting-for-predecessor'
    if (intake.startIntent?.requested !== true) {
      try { if (!startAuthorizationOf(intake)) return 'no-start-intent' } catch { return 'batch-unverified' }
    }
    if (!verifiedRepair && intake.issueState === 'CLOSED') return 'issue-closed'
    if (isSummaryIntake(intake)) return 'summary-only'
    if (intake.hold?.active === true || intake.queue?.hold) return 'start-held'
    return null
  }
  function pausedSpaceReason(spaceId) {
    const state = typeof resolveSpaceLifecycle === 'function' ? resolveSpaceLifecycle(spaceId) : null
    if (state === 'active') return null
    return '空间已暂停或不可用（' + String(state ?? 'unknown') + '）'
  }

  // Completion-driven local replan: refresh only already planned dependents of
  // upstream issues with a really finished successful current round. A released
  // seat, rejected/aborted round or failed read is never delivery evidence, and a
  // per-plan failure is contained so unrelated ready work keeps its own path.
  async function recheckDependents(completedKeys = null) {
    try {
      intakeStore?.refreshManagerOrder?.(orderPassed)
      return await recheckCompletedDependents({
        listSpaces: () => typeof deps.store?.listSpaces === 'function' ? deps.store.listSpaces() : [],
        intakeStore, executionStore, completedKeys, readIssue,
      })
    } catch (error) {
      return { checked: [], replans: [], errors: [{ message: error?.message ?? String(error) }] }
    }
  }
  // #108 in-flight safe stop: reuses the same authorization evaluation when the
  // user tightens policy, without rewriting the pending ready queue.
  const stopController = startAuthorization
    ? createInFlightAuthorizationStop({ executionStore, intakeStore, authorization: startAuthorization, nativeServices, signal: () => AbortSignal.timeout(8_000) })
    : null
  const answerContinuation = config.answerContinuation ?? null

  // T21 resume-from-evidence (deterministic, model-free, supervision-off identical):
  // the sync screener re-examines every settled round inside reserve(); before any
  // resume prompt is dispatched, the default dispatcher re-verifies against the
  // CURRENT registered scope, the live native session and freshly read evidence,
  // and builds the prompt + stable key from that fresh decision. Blocked reads
  // wait (skip) instead of falling back to stale snapshots that could mask a
  // closed/changed issue. The prompt only ever goes back to the ORIGINAL session;
  // an unrecoverable original session is never replaced here (that is #27).
  const resumeScreenEvidenceOf = typeof config.capacityResumeScreenEvidence === 'function' ? config.capacityResumeScreenEvidence : () => null
  let capacityBackfillRef = null
  let disposed = false
  let precheckTickScheduled = false
  let activeTickCount = 0
  let deferredPrecheck = false
  const isPausedFlag = () => Boolean(settings?.paused?.() || capacityBackfillRef?.paused)
  function baselineHeadOf(record) {
    const storedHead = typeof record?.resume?.headCommit === 'string' && record.resume.headCommit !== '' ? record.resume.headCommit : null
    if (storedHead) return storedHead
    return typeof record?.baseCommit === 'string' && record.baseCommit !== '' ? record.baseCommit : null
  }
  function standaloneBindingMeta(intakeRecord) {
    if (!intakeRecord?.standalone) return null
    try {
      const space = resolveSpaceOption(intakeRecord)
      const binding = resolveStandaloneBinding(space, intakeRecord, getSvc('workspaceRegistry'))
      return {
        ok: true,
        repoPath: binding.repo.workspacePath ?? null,
        remoteName: binding.remoteName ?? null,
        remoteHost: binding.repo.remote?.host ?? null,
        remoteOwner: binding.repo.remote?.owner ?? null,
        remoteRepo: binding.repo.remote?.repo ?? null,
        workspaceId: binding.repo.workspaceId ?? null,
        ownerId: binding.meta.ownerId ?? null,
        ownerSessionId: binding.meta.ownerSessionId ?? null,
      }
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error).slice(0, 300) }
    }
  }
  function precheckItemFor(intakeRecord, executionRecord, entry = null) {
    if (!intakeRecord || !executionRecord) return null
    const spaceId = intakeRecord.spaceId ?? executionRecord.spaceId ?? null
    const repoKey = intakeRecord.repoKey ?? executionRecord.repoKey ?? null
    const number = intakeRecord.number ?? executionRecord.number
    if (!repoKey || !Number.isSafeInteger(number)) return null
    const review = reviewOfIssue(repoKey, number)
    const delivery = latestDeliveredRound(executionRecord)
    const baselineHead = baselineHeadOf(executionRecord)
    const binding = standaloneBindingMeta(intakeRecord)
    const fingerprint = JSON.stringify({
      spaceId,
      repoKey,
      number,
      executionId: executionRecord.id ?? null,
      sessionId: executionRecord.sessionId ?? null,
      worktreePath: executionRecord.worktreePath ?? null,
      branch: executionRecord.branch ?? null,
      deliveryId: delivery?.id ?? null,
      baseCommit: executionRecord.baseCommit ?? null,
      resumeHead: executionRecord.resume?.headCommit ?? null,
      reviewId: review?.id ?? null,
      reviewStatus: review?.status ?? null,
      reviewCommit: review?.currentCandidate?.commit ?? null,
      recallStatus: executionRecord.handoffRecall?.status ?? null,
      recallDeliveryId: executionRecord.handoffRecall?.deliveryId ?? null,
      recallHead: executionRecord.handoffRecall?.headCommit ?? null,
      standalone: Boolean(intakeRecord.standalone),
      binding,
    })
    return {
      spaceId,
      repoKey,
      number,
      entry: entry ?? { key: repoKey + '#' + number, issueKey: repoKey + '#' + number, spaceId, spaceName: intakeRecord.spaceName ?? null, repoKey, number, title: intakeRecord.title ?? null },
      intake: intakeRecord,
      execution: executionRecord,
      review,
      worktreePath: executionRecord.worktreePath ?? null,
      baselineHead,
      fingerprint,
    }
  }
  function isPrecheckEligible(intakeRecord, executionRecord) {
    if (!intakeRecord?.repoKey || !Number.isSafeInteger(intakeRecord.number)) return false
    if (intakeRecord.issueState === 'CLOSED' || intakeRecord.scope?.state === 'cancelled' || isSummaryIntake(intakeRecord)) return false
    if (intakeRecord.hold?.active === true || intakeRecord.queue?.hold) return false
    if (!recordSpaceActive(intakeRecord.spaceId)) return false
    if (!executionRecord || executionRecord.autoResendBlocked === true) return false
    if (recordHasUnknownDelivery(executionRecord)) return false
    return releasesSeat(executionRecord)
  }
  function listPrecheckItems() {
    let intakes = []
    try { intakes = intakeStore.listTakeovers() } catch { return [] }
    const items = []
    for (const intakeRecord of intakes) {
      if (!intakeRecord?.repoKey || !Number.isSafeInteger(intakeRecord.number)) continue
      const executionRecord = executionStore.getByIssue(intakeRecord.repoKey, intakeRecord.number)
      if (!isPrecheckEligible(intakeRecord, executionRecord)) continue
      const item = precheckItemFor(intakeRecord, executionRecord)
      if (item) items.push(item)
    }
    return items
  }
  function lookupPrecheckItem(repoKey, number, spaceId = null, { requireEligible = true } = {}) {
    let intakes = []
    try { intakes = intakeStore.listTakeovers() } catch { return null }
    const intakeRecord = intakes.find(item => item && item.repoKey === repoKey && item.number === number
      && (spaceId === null || spaceId === undefined || spaceId === '' || (item.spaceId ?? null) === spaceId)) ?? null
    if (!intakeRecord) return null
    const executionRecord = executionStore.getByIssue(repoKey, number)
    if (!executionRecord) return null
    if (requireEligible && !isPrecheckEligible(intakeRecord, executionRecord)) return null
    return precheckItemFor(intakeRecord, executionRecord)
  }
  function readInjectedScreenEvidence(entry, intakeRecord, executionRecord) {
    try {
      const value = resumeScreenEvidenceOf(entry, intakeRecord, executionRecord)
      if (!value || typeof value !== 'object' || typeof value.then === 'function') return null
      return value
    } catch { return null }
  }
  async function loadPrecheckItem(item) {
    let standalone = null
    if (item.intake?.standalone) {
      try {
        const space = resolveSpaceOption(item.intake)
        await assertStandaloneScene({ space, intake: item.intake, execution: item.execution, workspaceRegistry: getSvc('workspaceRegistry'), env: process.env })
        standalone = { ok: true, code: null, error: null }
      } catch (error) {
        standalone = { ok: false, code: error?.code ?? 'STANDALONE_SCENE_INVALID', error: String(error?.message ?? error).slice(0, 300) }
      }
    }
    const injected = readInjectedScreenEvidence(item.entry, item.intake, item.execution)
    const headCommit = injected && 'headCommit' in injected
      ? (typeof injected.headCommit === 'string' && injected.headCommit !== '' ? injected.headCommit : null)
      : await readHead(item.worktreePath)
    const commitProgress = injected && typeof injected.commitProgress === 'string'
      ? injected.commitProgress
      : await readCommitProgress({ worktreePath: item.worktreePath, from: item.baselineHead, to: headCommit })
    const handoffProgress = await readHandoffProgress(item.execution, item.review, headCommit, { from: item.baselineHead, to: headCommit, progress: commitProgress })
    return {
      headCommit,
      commitProgress,
      progressFrom: item.baselineHead,
      progressTo: headCommit,
      handoffProgress,
      standalone,
    }
  }
  function schedulePrecheckTick() {
    if (disposed || precheckTickScheduled || !gateOpen() || isPausedFlag()) return
    if (activeTickCount > 0) { deferredPrecheck = true; return }
    precheckTickScheduled = true
    queueMicrotask(() => {
      precheckTickScheduled = false
      if (disposed || !gateOpen() || isPausedFlag()) return
      if (activeTickCount > 0) { deferredPrecheck = true; return }
      runTick()
    })
  }
  const reconcileIntervalMs = Number.isFinite(config.precheckReconcileMs)
    ? config.precheckReconcileMs
    : DEFAULT_PRECHECK_RECONCILE_MS
  const precheckCache = createPrecheckCache({
    load: loadPrecheckItem,
    listItems: listPrecheckItems,
    lookupItem: lookupPrecheckItem,
    isPaused: isPausedFlag,
    canRun: () => !disposed && gateOpen(),
    onChange: () => { schedulePrecheckTick() },
    reconcileIntervalMs,
  })
  async function precheckCandidates({ onlyDirty = true, force = false } = {}) {
    if (disposed || !gateOpen() || isPausedFlag()) return []
    const items = listPrecheckItems()
    if (items.length === 0) return []
    return precheckCache.ensureAll(items, { onlyDirty: force ? false : onlyDirty, force })
  }
  async function precheckIssue(executionRecord, intakeRecord, { force = true } = {}) {
    if (disposed || !gateOpen() || isPausedFlag()) return null
    const item = precheckItemFor(intakeRecord, executionRecord)
    if (!item) return null
    return precheckCache.ensure(item, { force })
  }
  // M4 #155: current-candidate CI evidence is derived from the durable CI
  // ledger, never from caller-supplied flags on the queue entry.
  const ciEvidenceOf = typeof config.capacityCiEvidence === 'function' ? config.capacityCiEvidence : null
  function ciEvidenceFor(intakeRecord, executionRecord, currentHead = undefined) {
    if (!ciEvidenceOf) return null
    try { return ciEvidenceOf(intakeRecord, executionRecord, currentHead) ?? null } catch { return null }
  }
  // #171: executor-scheduled one-shot follow-up evidence, re-read from the
  // durable follow-up ledger and the current CI facts on every screen/precheck.
  const followUpEvidenceOf = typeof config.capacityFollowUpEvidence === 'function' ? config.capacityFollowUpEvidence : null
  function followUpEvidenceFor(intakeRecord, executionRecord, currentHead = undefined, ci = null) {
    if (!followUpEvidenceOf) return null
    try { return followUpEvidenceOf(intakeRecord, executionRecord, currentHead, ci) ?? null } catch { return null }
  }
  // #253: read-only #250 unique issue plan snapshots keyed by execution ID.
  // Durable hibernation (safeWait.kind='plan') and dispatch receipts
  // (planContinuation / deliveries) live in executionStore across restarts.
  const planSnapshots = new Map()
  const explicitReadIssuePlan = typeof config.capacityReadIssuePlan === 'function'
  const readIssuePlanOf = explicitReadIssuePlan ? config.capacityReadIssuePlan : (typeof deps.readIssuePlan === 'function' ? deps.readIssuePlan : null)
  function activeParticipationOf(issueKey) {
    if (typeof participationStore?.getIssue !== 'function' || !issueKey) return null
    const entry = participationStore.getIssue(issueKey)
    if (!entry || !Array.isArray(entry.assignments)) return null
    return entry.assignments.some(item => item && item.status !== 'cancelled') ? entry : null
  }
  async function readIssuePlanFor(space, intakeRecord, executionRecord) {
    if (!readIssuePlanOf) return null
    const snapshot = await readIssuePlanOf(space, intakeRecord, executionRecord)
    if (executionRecord?.id && snapshot) planSnapshots.set(executionRecord.id, snapshot)
    return snapshot ?? null
  }
  const reviewOfIssue = (repoKey, number) => reviewStore?.getLatestByIssue?.(repoKey, number) ?? null
  const sameWaitContext = (wait, record) => wait.sessionId === record.sessionId
    && wait.worktreePath === record.worktreePath
    && wait.branch === record.branch
  const latestDeliveredRound = record => [...(record?.deliveries ?? [])].reverse()
    .find(delivery => delivery?.status === 'observed' || delivery?.status === 'accepted') ?? null


  function trackPlanWait(record, intakeRecord, issuePlan, { readOnly = false, headCommit = undefined } = {}) {
    if (!record?.id || typeof executionStore.update !== 'function') return record
    if (record.safeWait && record.safeWait.kind !== PLAN_WAIT_KIND && !record.safeWait.consumedAt) return record
    const commit = mutate => readOnly
      ? (() => { const draft = structuredClone(record); mutate(draft); return draft })()
      : executionStore.update(record.id, mutate)
    const effective = withOwningPlan(intakeRecord, intakeStore)
    const gateActive = record.manualGate?.active === true
    const revoked = effective?.scope?.state === 'cancelled' || effective?.issueState === 'CLOSED'
      || isSummaryIntake(effective) || Boolean(record?.convertedToSummary)
      || effective?.hold?.active === true || Boolean(effective?.queue?.hold)
    const wait = record.safeWait?.kind === PLAN_WAIT_KIND ? record.safeWait : null
    if ((gateActive || revoked) && wait && !wait.consumedAt) {
      return commit(next => { next.safeWait = null })
    }
    if (gateActive || revoked || !issuePlan || issuePlan.status === 'none') return record
    const round = latestDeliveredRound(record)
    const settledRound = round?.endKind === 'completed' && record.seats?.at(-1)?.status === 'released'
    if (!settledRound) return record
    const participation = activeParticipationOf(record.issueKey)
    const resolvedHead = headCommit !== undefined
      ? headCommit
      : (precheckCache.get(precheckItemFor(intakeRecord, record))?.headCommit ?? null)
    const evaluation = evaluateIssuePlanContinuation({
      issuePlan, record, intake: effective, evidence: { headCommit: resolvedHead, ...(participation ? { participation } : {}) },
    })
    if (!evaluation.handled) return record
    const nowIso = new Date().toISOString()
    if (evaluation.state === 'completed' && wait && !wait.consumedAt) {
      return commit(next => {
        next.safeWait = { ...next.safeWait, active: false, resolvedAt: next.safeWait.resolvedAt ?? nowIso, consumedAt: nowIso, resolvedReason: 'plan-completed' }
      })
    }
    if (evaluation.action === 'wait' && evaluation.safeWaitProposal) {
      const proposal = evaluation.safeWaitProposal
      const sameWait = wait && !wait.consumedAt && wait.active === true && sameWaitContext(wait, record)
      if (sameWait) {
        const unchanged = wait.planDigest === proposal.planDigest
          && JSON.stringify(wait.blockers ?? []) === JSON.stringify(proposal.blockers ?? [])
        if (unchanged) return record
        return commit(next => {
          next.safeWait = {
            ...next.safeWait,
            planDigest: proposal.planDigest,
            commentUrl: proposal.commentUrl,
            blockers: proposal.blockers,
            blockedStepIds: proposal.blockedStepIds,
            waitingStepIds: proposal.waitingStepIds,
            inProgressStepIds: proposal.inProgressStepIds,
          }
        })
      }
      if (!wait || Boolean(wait.consumedAt) || (wait.active === false && wait.resolvedAt && !wait.consumedAt)) {
        return commit(next => { next.safeWait = proposal })
      }
      return record
    }
    if (wait && !wait.consumedAt && wait.active === true && isPlanWaitConditionChanged(wait, evaluation)) {
      return commit(next => {
        next.safeWait = {
          ...next.safeWait,
          active: false,
          resolvedAt: nowIso,
          resolvedPlanDigest: evaluation.planDigest,
          resolvedStepIds: evaluation.runnableSteps.map(step => step.id),
        }
      })
    }
    return record
  }

  function trackDependencyWait(record, intakeRecord, { readOnly = false } = {}) {
    if (!record?.id || typeof executionStore.update !== 'function') return record
    // #226 / #253 / #267: an unconsumed diagnosis, plan or resource wait has its own lifecycle;
    // dependency tracking must never overwrite or clear it.
    if ((record.safeWait?.kind === 'diagnosis' || record.safeWait?.kind === PLAN_WAIT_KIND || record.safeWait?.kind === RESOURCE_WAIT_KIND) && !record.safeWait.consumedAt) return record
    // A read-only screen (preview / settings / paused / disabled) computes the
    // same next wait state on a private copy and never touches the store or disk.
    const commit = mutate => readOnly
      ? (() => { const draft = structuredClone(record); mutate(draft); return draft })()
      : executionStore.update(record.id, mutate)
    const effective = withOwningPlan(intakeRecord, intakeStore)
    const gateActive = record.manualGate?.active === true
    const revoked = effective?.scope?.state === 'cancelled' || effective?.issueState === 'CLOSED'
      || isSummaryIntake(effective) || effective?.hold?.active === true || Boolean(effective?.queue?.hold)
    const wait = record.safeWait?.kind === 'dependency' ? record.safeWait : null
    if ((gateActive || revoked) && wait && !wait.consumedAt) {
      // #199: manual stop / cancel / closed scope always wins; a wait that was
      // already cleared must not auto-resume after a later explicit continue.
      return commit(next => { next.safeWait = null })
    }
    if (gateActive || revoked) return record
    const state = dependencyPlanStateOf(effective)
    const blockers = state.blockers
    const stamp = state.known ? dependencyWaitStampOf(effective) : null
    const round = latestDeliveredRound(record)
    const settledRound = round?.endKind === 'completed' && record.seats?.at(-1)?.status === 'released'
    const contextSame = Boolean(wait) && sameWaitContext(wait, record)
    const waitPlanValid = Boolean(wait?.plan && stamp && sameDependencyWaitPlan(wait.plan, stamp))
    const activeSameWait = wait?.active === true && !wait.consumedAt && contextSame && waitPlanValid
    const canStartWait = stamp !== null && (!wait || Boolean(wait.consumedAt) || (wait.active !== true && contextSame && waitPlanValid))
    if (settledRound && blockers.length > 0 && activeSameWait) {
      if (JSON.stringify(wait.blockers ?? []) !== JSON.stringify(blockers)) {
        record = commit(next => { next.safeWait.blockers = blockers })
      }
    } else if (settledRound && blockers.length > 0 && canStartWait) {
      record = commit(next => {
        next.safeWait = {
          active: true, kind: 'dependency', blockers, since: new Date().toISOString(),
          seatId: record.seats.at(-1)?.id ?? null, sessionId: record.sessionId,
          worktreePath: record.worktreePath, branch: record.branch,
          plan: stamp, resolvedAt: null, consumedAt: null,
        }
      })
    } else if (settledRound && blockers.length === 0 && activeSameWait) {
      // The same plan condition is verifiably ready now: mark this exact wait cleared.
      record = commit(next => {
        next.safeWait.active = false
        next.safeWait.resolvedAt = new Date().toISOString()
      })
    }
    return record
  }

  // Only a confirmed management resume can admit a host-interrupted round.
  const interrupted = new Map()
  function matchesInterruption(record, events) {
    const delivery = record.deliveries.at(-1)
    const receipt = summarizeDelivery(events, delivery.id)
    return delivery.sessionId === record.sessionId && receipt?.endKind === 'interrupted'
      && events.some(event => event.seq === receipt.userSeq && event.data?.source?.rpcId === delivery.id)
      && receipt.turn != null && receipt.userSeq === delivery.userSeq && receipt.endSeq === delivery.endSeq
      && !events.some(event => event.seq > receipt.endSeq && ['turn/start', 'user/message'].includes(event.type))
  }

  // A passing review has already consumed this exact commit. Keep independent
  // wake reasons (new checks, cleared dependencies, CI and follow-ups) intact.
  function planProgress(record, intake, evidence, review) {
    const reviewed = review?.status === 'passed' && review.executionId === record.id && evidence.headCommit
      && review.currentCandidate?.commit === evidence.headCommit
    const delivery = latestDeliveredRound(record)
    if (delivery?.endKind === 'interrupted' && !reviewed && interrupted.get(record.id) === delivery.id) {
      evidence = { ...evidence, interruptedDeliveryId: delivery.id }
    }
    return planResume({ record, intake, evidence: reviewed ? { ...evidence, commitProgress: 'same' } : evidence })
  }

  function waitingForFirstReview(record, head, decision) {
    return decision?.ci?.state !== 'investigate' && decision?.followup?.state !== 'ready'
      && deps.pendingFirstReview?.(record, head) === true
  }

  function screenResume(entry, intakeRecord, executionRecord, { readOnly = false } = {}) {
    const effectiveIntake = withOwningPlan(intakeRecord, intakeStore)
    if (intakeRecord?.scope?.state === 'cancelled' || effectiveIntake?.scope?.state === 'cancelled' || isOwnerScopeCancelled(intakeRecord)) {
      trackDependencyWait(executionRecord, effectiveIntake, { readOnly: readOnly === true })
      return { action: 'skip', state: 'scope-cancelled', reason: '工单范围已取消，不再唤醒原执行者' }
    }
    if (isSummaryIntake(intakeRecord)) {
      return { action: 'skip', state: 'summary-only', reason: '工单已转为纯汇总，不再唤醒原执行者' }
    }
    const precheckItem = precheckItemFor(intakeRecord, executionRecord, entry)
    const cached = precheckItem ? precheckCache.get(precheckItem) : null
    if (intakeRecord?.standalone) {
      // Pure synchronous static binding check (zero Git); actual Git scene verification
      // runs asynchronously in precheckCache and again fresh inside dispatchDefault.
      try {
        const space = resolveSpaceOption(intakeRecord)
        resolveStandaloneBinding(space, intakeRecord, getSvc('workspaceRegistry'))
      } catch (error) {
        return { action: 'skip', state: 'standalone-scene-invalid', reason: String(error?.message ?? error).slice(0, 300) }
      }
      if (!cached || !cached.standalone) {
        return { action: 'skip', state: 'standalone-scene-pending', reason: '独立单现场正在异步核实，待校验完成后参与调度' }
      }
      if (cached.standalone.ok !== true) {
        return { action: 'skip', state: 'standalone-scene-invalid', reason: cached.standalone.error ?? '独立单现场校验未通过' }
      }
    }
    const injected = readInjectedScreenEvidence(entry, intakeRecord, executionRecord)
    if (!injected && !cached) {
      return { action: 'skip', state: 'precheck-pending', reason: '候选提交与现场证据正在异步预检，待校验完成后参与调度' }
    }
    const head = injected && 'headCommit' in injected
      ? (typeof injected.headCommit === 'string' && injected.headCommit !== '' ? injected.headCommit : null)
      : (cached?.headCommit ?? null)
    const matchedCommitProgress = injected && typeof injected.commitProgress === 'string'
      ? injected.commitProgress
      : (cached && precheckItem && cached.progressFrom === precheckItem.baselineHead && cached.progressTo === head
        ? cached.commitProgress
        : 'unknown')
    const matchedHandoffProgress = injected && 'handoffProgress' in injected
      ? injected.handoffProgress
      : (cached && cached.handoffProgress && cached.progressTo === head
        ? cached.handoffProgress
        : null)
    const evidence = {
      ...(injected ?? { headCommit: head }),
      headCommit: head,
      commitProgress: matchedCommitProgress,
      handoffProgress: matchedHandoffProgress,
    }
    const ci = ciEvidenceFor(intakeRecord, executionRecord, head)
    if (ci) evidence.ci = ci
    const followup = followUpEvidenceFor(intakeRecord, executionRecord, head, ci)
    if (followup) evidence.followup = followup
    const issuePlan = planSnapshots.get(executionRecord.id)
    if (issuePlan) evidence.issuePlan = issuePlan
    let record = trackDependencyWait(executionRecord, effectiveIntake, { readOnly: readOnly === true })
    if (issuePlan && issuePlan.status !== 'none') {
      record = trackPlanWait(record, effectiveIntake, issuePlan, { readOnly: readOnly === true, headCommit: head })
    }
    const review = reviewOfIssue(intakeRecord.repoKey, intakeRecord.number)
    const base = planProgress(record, effectiveIntake, evidence, review)
    // While an independent review or a requested fix owns the issue, the generic
    // resume lane never wakes the executor on its own: only the supervised
    // handoff recall (durable request marker + fresh verification below) can.
    const reviewActive = review !== null && (review.status === 'in-review' || review.status === 'fix-requested')
    if (base.action === 'resume' && !reviewActive) {
      if (!review && waitingForFirstReview(record, head, base)) {
        return { action: 'skip', state: 'review-pending', reason: '候选正在核验或等候独立首审，暂不重复续做' }
      }
      return base
    }
    if (base.action !== 'resume' && base.state !== 'no-evidence') return base
    // A handoff-omission recall is only dispatched when the supervision loop has
    // already recorded a durable request marker for this exact fingerprint. The
    // screener alone never invents a new recall (keeps supervision-off behavior).
    const recall = planHandoffRecall({ record, intake: effectiveIntake, review, evidence })
    if (recall.action === 'resume') return recall
    return { ...recall, action: 'skip' }
  }
  const resumeOf = typeof config.capacityResumeOverride === 'function' ? config.capacityResumeOverride : screenResume

  // Default fresh-evidence reader for the resume final verify. It only returns
  // when the evidence is complete and unambiguous: the native session state is
  // readable and the issue re-read succeeds with a full body. Any failure throws
  // so the caller waits instead of guessing from a stale snapshot.
  async function readResumeIssue(space, intake, record) {
    const repo = boundRepoOf(space, intake)
    const issue = await readIssue({
      repoPath: repo?.workspacePath ?? record.worktreePath,
      originUrl: repo?.remote?.url ?? null,
      ref: { host: intake.host, owner: intake.owner, repo: intake.repo, number: intake.number, repoKey: intake.repoKey, url: intake.url, key: intake.repoKey + '#' + intake.number },
      env: process.env,
    })
    if (issue.bodyTruncated === true) throw new Error('工单正文读取不完整，续做等待')
    return issue
  }

  async function defaultResumeEvidence(space, intake, record) {
    const evidence = { headCommit: await readHead(record.worktreePath) }
    const n = nativeServices()
    if (!record.sessionId || !n.sessionController || typeof n.sessionController.state !== 'function') {
      throw new Error('原生会话状态不可读，续做等待')
    }
    const state = await n.sessionController.state({ sessionId: record.sessionId }, AbortSignal.timeout(5000))
    if (Array.isArray(state?.pendingInput) && state.pendingInput.length > 0) evidence.pendingInput = state.pendingInput
    evidence.nativeRunning = state?.running === true
    evidence.queueLength = nativeWorkQueue(state?.queue).length
    try {
      evidence.events = await readSessionEvents(n.sessionController, record.sessionId, AbortSignal.timeout(5000))
      evidence.eventsReadable = true
    } catch {
      evidence.events = []
      evidence.eventsReadable = false
    }
    const issue = await readResumeIssue(space, intake, record)
    evidence.issueState = issue.state
    evidence.body = issue.bodyExcerpt
    return evidence
  }
  const resumeEvidenceOf = typeof config.capacityResumeEvidence === 'function' ? config.capacityResumeEvidence : defaultResumeEvidence

  function skipResume(state, reason) {
    const error = new Error('resume-screen-changed:' + state + (reason ? '：' + reason : ''))
    error.code = 'RESUME_SKIP'
    return error
  }

  function resolveRecallMarker(recordId, reason) {
    try {
      const latest = executionStore.getById?.(recordId)
      if (!latest?.handoffRecall || !['requested', 'delivered'].includes(latest.handoffRecall.status)) return
      executionStore.update(recordId, next => {
        if (next.handoffRecall && ['requested', 'delivered'].includes(next.handoffRecall.status)) {
          next.handoffRecall = recallResolved({ marker: next.handoffRecall, reason, at: new Date().toISOString() })
        }
      })
    } catch { /* marker resolution is best effort; the supervision loop also resolves it */ }
  }

  // T54a: reconnect facts shared by the auto-resume gate and the manual entry.
  // Strictly read-only: bound repo identity, requirement digest, local commits
  // and saved receipts; never resends, never auto-advances.
  async function reconnectEpisode(episode) {
    const intake = intakeStore.listTakeovers().find(item => item.repoKey === episode.repoKey && item.number === episode.number) ?? null
    const execution = executionStore.getByIssue(episode.repoKey, episode.number)
    let remote
    try {
      const space = intake ? defaultResolveSpace(intake) : null
      const bound = boundRepoOf(space, intake)
      const [host, owner, repoName] = episode.repoKey.split('/')
      const issue = await readIssue({
        repoPath: bound?.workspacePath ?? execution?.worktreePath,
        originUrl: bound?.remote?.url ?? null,
        ref: { host, owner, repo: repoName, number: episode.number, repoKey: episode.repoKey, url: episode.url ?? `https://${episode.repoKey}/issues/${episode.number}`, key: episode.issueKey },
        env: process.env,
      })
      remote = { available: true, issue }
    } catch (error) {
      if (!isGithubUnavailable(error)) throw error
      remote = { available: false, error: String(error?.message ?? error) }
    }
    const local = execution?.worktreePath ? await readWorktreeFacts({ worktreePath: execution.worktreePath }) : { available: false }
    const report = reconcileReconnect({ episode, remote, local, intake, receipts: receiptsFromExecution(execution) })
    offlineStore.recordReconnect(episode.id, report)
    return { ...report, outcome: reconcileOutcome(report) }
  }

  // T54a: an unreachable GitHub is a wait, never a failure that discards local
  // work. Only an already-authorized, context-complete task is registered; the
  // episode keeps the saved requirement, authorization, worktree and receipts
  // for a later read-only reconnect reconciliation (never auto-advanced).
  async function recordOfflineEpisode({ intake, error }) {
    if (!offlineStore || !intake) return null
    const execution = executionStore.getByIssue(intake.repoKey, intake.number)
    if (!execution) return null
    let worktree = null
    if (execution.worktreePath) {
      worktree = await readWorktreeFacts({ worktreePath: execution.worktreePath }).catch(() => null)
    }
    try {
      return beginOfflineWork({
        store: offlineStore,
        intake,
        execution,
        worktree,
        receipts: receiptsFromExecution(execution),
        reason: 'github-unavailable: ' + String(error?.message ?? error).slice(0, 200),
      })
    } catch { return null }
  }

  // Pre-dispatch invariants for a resume round: the original session must be
  // natively recoverable and still bound to the recorded worktree. Any failure
  // skips this round (the reservation is freed by the caller's per-item cleanup);
  // notably a missing session NEVER falls through to dispatchIssueExecution's
  // 'unrecoverable' new-session path — explicit user recovery belongs to #27.
  async function assertOriginalSessionRecoverable(record, intake) {
    const n = nativeServices()
    const standalone = Boolean(intake?.standalone)
    if (!record.sessionId || !n.sessionController) throw skipResume('session-unrecoverable', '原执行会话不可找回，不另开新会话，等待用户恢复（#27）')
    if (standalone) {
      if (record.manualGate?.active === true) throw skipResume('manual-held', '人工停止门闩保持中，不自动续做')
      const unsettled = (record.deliveries ?? []).filter(delivery => delivery.status === 'requested' || delivery.status === 'unknown'
        || (delivery.status !== 'rejected' && !delivery.endKind && (delivery.endSeq === null || delivery.endSeq === undefined)))
      if (unsettled.length > 0) throw skipResume('execution-unsettled', '原执行仍有未闭合投递：' + unsettled.map(item => item.id).join(', '))
    }
    let state = null
    try {
      state = await n.sessionController.state({ sessionId: record.sessionId }, AbortSignal.timeout(5000))
    } catch (error) {
      throw skipResume('session-unrecoverable', '原执行会话状态不可读：' + String(error?.message ?? error).slice(0, 200))
    }
    if (state?.running) throw skipResume('session-active', '原执行会话仍在运行')
    if (standalone && Array.isArray(state?.pendingInput) && state.pendingInput.length > 0) throw skipResume('waiting-decision', '原执行仍在等待回答：' + state.pendingInput.join(','))
    if (standalone && nativeWorkQueue(state?.queue).length) throw skipResume('execution-queued', '原执行会话仍有 ' + nativeWorkQueue(state.queue).length + ' 条排队请求')
    const listed = await n.sessionController.list({}, AbortSignal.timeout(5000))
    const row = (listed?.items ?? []).find(item => item.sessionId === record.sessionId)
    if (!row) throw skipResume('session-unrecoverable', '原生列表找不到原执行会话')
    if (isNoWorktreeExecution(record)) {
      let expectedDir = null
      try {
        const space = resolveSpaceOption(intake)
        expectedDir = resolveNoWorktreeWorkspace({ space, intake, workspaceRegistry: getSvc('workspaceRegistry') }).workspacePath
      } catch (error) {
        throw skipResume('workspace-mismatch', '无工作树会话绑定工作区不可核实：' + String(error?.message ?? error).slice(0, 200))
      }
      if (row.cwd !== undefined && row.cwd !== expectedDir) throw skipResume('workspace-mismatch', '无工作树会话工作目录与绑定工作区不一致')
    } else if (row.cwd !== undefined && await listedDirectory(row, n.agents, getSvc('workingDirectory'), n.sessionController, AbortSignal.timeout(5000)) !== record.worktreePath) {
      throw skipResume('workspace-mismatch', '会话工作目录与登记工作树不一致')
    }
  }

  async function dispatchDefault({ entry, space, intake, slot, deliveryId, resume, instruction }) {
    if (resume && !gateOpen()) throw skipResume('hive-disabled', 'Hive 已停用，等待人工继续')
    const n = nativeServices()
    // #209: an inbox answer resuming real development uses the granted slot to
    // steer ONLY the original pending request, never a new generic prompt.
    if (resume && resume.kind === 'answer') {
      if (!answerContinuation || typeof answerContinuation.dispatchAnswerPlan !== 'function') throw skipResume('answer-unavailable', '答复接续服务未接入，保留队列')
      return answerContinuation.dispatchAnswerPlan({ space, intake, slot, plan: resume, executionStore, intakeStore, nativeServices: n })
    }
    let decision = null
    // Refuse a stale/denied NEW start before any worktree or seat side effect.
    let startVerdict = null
    const stillAllowed = !resume && startAuthorization ? () => {
      const current = freshIntakeOf(intake)
      if (startStopReason(current) || pausedSpaceReason(current.spaceId) || !gateOpen() || disposed || settings?.paused()) return false
      const decision = startAuthorization.peek(current)
      return decision?.effect === 'allow' && decision.policyRevision === startVerdict.policyRevision
        && decision.sourceFingerprint === startVerdict.sourceFingerprint
    } : null
    if (!resume && startAuthorization) {
      if (!gateOpen()) {
        const error = new Error('Hive 已停用，取消本轮新开工')
        error.code = 'START_AUTHORIZATION_BLOCKED'
        error.reason = 'hive-disabled'
        throw error
      }
      const fresh = freshIntakeOf(intake)
      const stopped = startStopReason(fresh)
      if (stopped) {
        const error = new Error('工单已停止或撤销，不能开始：' + stopped)
        error.code = 'START_AUTHORIZATION_BLOCKED'
        error.reason = stopped
        throw error
      }
      const pausedSpace = pausedSpaceReason(fresh.spaceId)
      if (pausedSpace) {
        const error = new Error(pausedSpace + '，取消本轮新开工')
        error.code = 'START_AUTHORIZATION_BLOCKED'
        error.reason = 'space-paused'
        throw error
      }
      if (fresh.id !== intake.id) throw new Error('原工单接管登记已失效。')
      const original = verifyStartAuthorization({ space, intake, intakeStore })
      if (!original.ok || (original.kind === 'batch' && !reissueBatchStartAuthorization(intake, fresh))) {
        throw new Error(original.message ?? '批次授权已失效。')
      }
      intake = fresh
      startVerdict = await startAuthorization.recheck(intake)
      if (!startVerdict || startVerdict.effect !== 'allow') {
        const error = new Error('开工授权未放行：' + String(startVerdict?.reason ?? 'not-evaluated'))
        error.code = 'START_AUTHORIZATION_BLOCKED'
        error.reason = startVerdict?.reason ?? 'not-evaluated'
        error.authorization = startVerdict ?? null
        throw error
      }
    }
    const prior = !resume && executionStore.getByIssue(intake.repoKey, intake.number)
    const pendingSeat = pendingFirstPrompt(prior)
    if (pendingSeat) {
      const state = await n.sessionController.state({ sessionId: prior.sessionId }, AbortSignal.timeout(5000)).catch(() => null)
      const blocked = nativeDispatchBlock(state)
      if (blocked) throw skipResume(blocked, '原会话暂不可投递，等待复查')
    }
    const skipBefore = !resume && typeof intakeStore?.getActiveConfirmationSkip === 'function'
      ? intakeStore.getActiveConfirmationSkip({ spaceId: intake.spaceId, issueKey: `${intake.repoKey}#${intake.number}` })
      : null
    let checkedHead, checkedEvent, checkedReview
    let dispatchSceneToken = null
    const recall = resume?.kind === HANDOFF_RECALL_KIND || entry?.resumePlan?.kind === HANDOFF_RECALL_KIND
    if (resume) {
      let record = executionStore.getByIssue(intake.repoKey, intake.number)
      if (!record) throw skipResume('missing', '执行登记不存在')
      if (authorizationStopBlocks(record)) throw skipResume('authorization-stopped', '授权收紧已停止该在途动作，不自动续做')
      if (record.seats.at(-1)?.status !== 'released') throw skipResume('seat-reacquired', '席位已被重新占用，跳过本轮续做')
      if (intake?.queue?.hold) {
        if (recall) resolveRecallMarker(record.id, 'revoked-or-held')
        throw skipResume('revoked-or-held', '工单已暂缓或范围已撤销：' + String(intake.queue.hold))
      }
      if (intake?.standalone) {
        space = await assertStandaloneResumeScene(intake, record)
        const sceneKey = precheckKeyOf({ spaceId: intake.spaceId ?? record.spaceId, repoKey: intake.repoKey, number: intake.number })
        dispatchSceneToken = {
          key: sceneKey,
          version: precheckCache.versionOf(sceneKey),
          worktreePath: record.worktreePath ?? null,
          branch: record.branch ?? null,
        }
      }
      await assertOriginalSessionRecoverable(record, intake)
      // T22 最终复核：投递前用最新原生日志重算人工门。门闩（人工停止/连续
      // 只读提问）在准备期间落下时取消本轮续做；读取受阻同样等待，绝不凭
      // 旧门状态投递。
      const freshEvents = await readSessionEvents(n.sessionController, record.sessionId, AbortSignal.timeout(5000)).catch(() => null)
      if (freshEvents === null) throw skipResume('evidence-unreadable', '投递前原生日志不可读，人工门无法复核，等待')
      if (intake?.standalone && summarizeTurns(freshEvents).open === true) throw skipResume('round-open', '原执行日志仍有未闭合回合，取消本轮续做')
      const freshGate = planManualGate({ gate: record.manualGate ?? null, turns: summarizeUserTurns(freshEvents, record.deliveries.map(delivery => delivery.id), { extraAutomaticIds: boardContinueAutomaticIds(record), humanEvents: n.userEvents?.(freshEvents, record.sessionId, record.spaceId) }) })
      if (freshGate.changed && freshGate.gate) executionStore.update(record.id, next => { next.manualGate = freshGate.gate })
      if ((freshGate.gate ?? record.manualGate)?.active === true) {
        if (recall) resolveRecallMarker(record.id, 'manual-held')
        throw skipResume('manual-held', '人工停止/只读提问门闩保持中，取消本轮续做')
      }

      // Offline gate: after an offline episode, a live evidence read alone is
      // not enough to trust GitHub again. Reconcile the saved requirement,
      // authorization, commits and receipts first; any change or unknown keeps
      // this round waiting. Local work itself is never interrupted.
      const episode = offlineStore?.getByIssue(intake.repoKey, intake.number) ?? null
      if (episode && episode.state !== 'reconciled-ready') {
        const outcome = (await reconnectEpisode(episode)).outcome
        if (outcome.blocked) {
          if (recall) resolveRecallMarker(record.id, outcome.state === 'offline' ? 'offline-wait' : 'reconnect-pending')
          throw skipResume(outcome.state === 'offline' ? 'offline' : 'reconnect-pending', outcome.note)
        }
      }
      let evidence = null
      try {
        evidence = await resumeEvidenceOf(space, intake, record)
      } catch (error) {
        if (error?.code === 'RESUME_SKIP') throw error
        if (isGithubUnavailable(error)) await recordOfflineEpisode({ intake, error })
        throw skipResume('evidence-unreadable', '复核证据读取受阻，不知道则等待：' + String(error?.message ?? error).slice(0, 200))
      }
      const freshWorktreeHead = await readHead(record.worktreePath)
      if ((ciEvidenceOf || followUpEvidenceOf) && evidence && typeof evidence === 'object') {
        const freshHead = freshWorktreeHead ?? evidence.headCommit ?? null
        const ci = ciEvidenceFor(intake, record, freshHead)
        if (ci) evidence = { ...evidence, ci }
        const followup = followUpEvidenceFor(intake, record, freshHead, ci)
        if (followup) evidence = { ...evidence, followup }
      }
      const activeParticipation = activeParticipationOf(record.issueKey)
      const needsFreshPlan = readIssuePlanOf && (
        planSnapshots.has(record.id)
        || record.safeWait?.kind === PLAN_WAIT_KIND
        || Boolean(record.planContinuation)
        || Boolean(entry?.resumePlan?.planContinuation)
        || Boolean(activeParticipation)
      )
      if (needsFreshPlan) {
        let freshPlan
        try {
          freshPlan = await readIssuePlanFor(space, intake, record)
        } catch (error) {
          throw skipResume('plan-unreadable', '复核唯一计划评论失败，保持等待：' + String(error?.message ?? error).slice(0, 200))
        }
        if (entry?.resumePlan?.planContinuation && freshPlan?.status !== 'unique') {
          throw skipResume('plan-changed', '复核时未确认唯一计划评论，保持等待')
        }
        if (freshPlan) evidence = { ...evidence, issuePlan: freshPlan, ...(activeParticipation ? { participation: activeParticipation } : {}) }
      }
      if (typeof issueCoordination?.recheckBeforeAction === 'function') {
        const expectedDigest = entry?.resumePlan?.planDigest ?? record?.planContinuation?.planDigest ?? null
        const coordCheck = issueCoordination.recheckBeforeAction({ spaceId: space.id, issueKey: record.issueKey, expectedPlanDigest: expectedDigest })
        if (coordCheck.missedCount > 0) issueCoordination.retry?.().catch?.(() => {})
        if (coordCheck.stale === true) {
          throw skipResume('plan-changed', '协同重查发现分工或计划已更新，请先按链接只读重读最新计划后再续做：' + (coordCheck.latestCommentUrl ?? coordCheck.issueKey))
        }
      }
      // The prompt, stable key and fingerprint all come from the FRESH decision.
      const currentIntake = intakeStore.listTakeovers().find(item => item.spaceId === intake.spaceId
        && item.repoKey === intake.repoKey && item.number === intake.number)
      if (!currentIntake || currentIntake.issueState === 'CLOSED'
        || currentIntake.scope?.state === 'cancelled' || isSummaryIntake(currentIntake) || currentIntake.hold?.active === true || currentIntake.queue?.hold) {
        if (recall) resolveRecallMarker(record.id, 'revoked-or-held')
        throw skipResume('revoked-or-held', '复核期间工单已撤销、关闭、暂缓或失去开工授权')
      }
      // Never downgrade a stale batch proof to an ordinary intent on refresh.
      const original = verifyStartAuthorization({ space, intake, intakeStore })
      if (!original.ok || currentIntake.id !== intake.id
        || (original.kind === 'batch' && !reissueBatchStartAuthorization(intake, currentIntake))
        || !verifyStartAuthorization({ space, intake: currentIntake, intakeStore }).ok) {
        throw skipResume('revoked-or-held', '复核期间工单已撤销、关闭、暂缓或失去开工授权')
      }
      intake = currentIntake
      const resumeIntake = withOwningPlan(currentIntake, intakeStore)
      const freshReview = reviewOfIssue(intake.repoKey, intake.number)
      checkedHead = evidence.headCommit
      checkedEvent = (evidence.events ?? freshEvents).at(-1)?.seq
      checkedReview = freshReview
      if (latestDeliveredRound(record)?.endKind === 'interrupted'
        && (!matchesInterruption(record, evidence.events ?? freshEvents) || !evidence.headCommit || evidence.eventsReadable === false
          || evidence.issueState !== 'OPEN' || currentIntake.startIntent?.revoked)) {
        throw skipResume('unverified-interruption', '中断回合、授权或候选已变化，等待核实')
      }
      if (evidence?.issuePlan && evidence.issuePlan.status !== 'none') {
        if (!gateOpen() || disposed || settings?.paused()) throw skipResume('hive-disabled', '复核期间管理已暂停，取消本轮续做')
        record = trackPlanWait(record, resumeIntake, evidence.issuePlan, { readOnly: false, headCommit: checkedHead ?? freshWorktreeHead ?? null })
      }
      // Force fresh async commit ancestry & handoff progress before any dispatch decision.
      const freshCommitProgress = typeof evidence?.commitProgress === 'string'
        ? evidence.commitProgress
        : await readCommitProgress({ worktreePath: record.worktreePath, from: baselineHeadOf(record), to: checkedHead ?? null })
      const freshHandoffProgress = await readHandoffProgress(record, freshReview, checkedHead ?? null, { from: baselineHeadOf(record), to: checkedHead ?? null, progress: freshCommitProgress })
      evidence = { ...evidence, commitProgress: freshCommitProgress, handoffProgress: freshHandoffProgress }
      const baseDecision = planProgress(record, resumeIntake, evidence, freshReview)
      if (recall) {
        const recallDecision = planHandoffRecall({ record, intake: resumeIntake, review: freshReview, evidence })
        if (baseDecision.action === 'resume' && !recallDecision.reviewFixGap) {
          resolveRecallMarker(record.id, 'progress-detected')
          throw skipResume('progress-detected', '复核发现新的可信进展，改由常规续做队列处理')
        }
        if (['completed', 'waiting-dependency', 'stopped'].includes(baseDecision.state)) {
          resolveRecallMarker(record.id, baseDecision.state)
          throw skipResume(baseDecision.state, baseDecision.reason)
        }
        const marker = record.handoffRecall ?? null
        if (recallDecision.action !== 'resume') {
          if (marker && ['requested', 'delivered'].includes(marker.status) && shouldResolveRecallState(recallDecision.state)) {
            resolveRecallMarker(record.id, recallDecision.state)
          }
          throw skipResume(recallDecision.state, recallDecision.reason)
        }
        decision = recallDecision
        deliveryId = decision.deliveryId
        instruction = decision.instruction
      } else {
        if (!freshReview && waitingForFirstReview(record, checkedHead ?? freshWorktreeHead ?? await readHead(record.worktreePath), baseDecision)) {
          throw skipResume('review-pending', '当前候选正在核验或等候首审，取消普通续做')
        }
        if (freshReview && (freshReview.status === 'in-review' || freshReview.status === 'fix-requested')) {
          throw skipResume('review-active', '独立审查/返修进行中，仅经监督找回标记放行，常规续做不唤醒原执行者')
        }
        decision = baseDecision
        if (decision.action !== 'resume') throw skipResume(decision.state, decision.reason)
        deliveryId = decision.deliveryId
        instruction = decision.instruction
      }
      // 最终异步读取后再检查已保存授权与停止：登记或范围在复核期间被更改
      // （席位被占、会话变更、暂缓/撤销）时绝不投递指令。
      const recheck = executionStore.getByIssue(intake.repoKey, intake.number)
      if (!recheck || recheck.seats.at(-1)?.status !== 'released' || recheck.sessionId !== record.sessionId) {
        throw skipResume('round-invalidated', '复核期间执行登记被更改，取消本轮续做')
      }
      if (recall && (!recheck.handoffRecall || recheck.handoffRecall.status !== 'requested'
        || recheck.handoffRecall.deliveryId !== deliveryId || recheck.handoffRecall.targetSessionId !== record.sessionId
        || recheck.handoffRecall.fingerprint !== decision.fingerprint)) {
        throw skipResume('round-invalidated', '找回请求在复核期间被更改或已解析，取消本轮找回')
      }
    }
    // T22 投递前最后一道竞争闸（在 #25 每工单锁内、原生 prompt 写入前执行）：
    // 用最新原生日志重算人工门，并识别进行中的实时人工回合；门闩落下或
    // 用户正在驾驶时取消本轮——本调度占有的席位随即释放，已运行的原生
    // 会话不被抢停。
    const manualBeforePrompt = async (freshRecord) => {
      if (!freshRecord) return { proceed: false, reason: '执行登记缺失' }
      const latest = nativeServices()
      const events = resume ? await readSessionEvents(latest.sessionController, freshRecord.sessionId, AbortSignal.timeout(5000)).catch(() => null) : []
      if (events === null) return { proceed: false, reason: '投递前原生日志不可读，保持等待' }
      if (pendingSeat && freshRecord.manualGate?.active) return { proceed: false, reason: 'manual-held' }
      let state
      try { state = await latest.sessionController.state({ sessionId: freshRecord.sessionId }, AbortSignal.timeout(5000)) }
      catch { state = null }
      const blocked = nativeDispatchBlock(state)
      if (blocked) return { proceed: false, reason: blocked, releaseReason: 'native-session-precheck' }
      if (!resume) return { proceed: true }
      const turns = summarizeUserTurns(events, freshRecord.deliveries.map(delivery => delivery.id), { includeOpen: true, extraAutomaticIds: boardContinueAutomaticIds(freshRecord), humanEvents: latest.userEvents?.(events, freshRecord.sessionId, freshRecord.spaceId) })
      const plan = planManualGate({ gate: freshRecord.manualGate ?? null, turns })
      if (plan.changed && plan.gate) executionStore.update(freshRecord.id, next => { next.manualGate = plan.gate })
      const gate = plan.gate ?? freshRecord.manualGate
      if (gate?.active === true) return { proceed: false, reason: '人工门闩在复核期间落下：' + (gate.reason ?? 'stopped'), evidence: { manualGate: gate } }
      const openUserTurn = turns.find(turn => turn.endKind === null && turn.kind === 'user' && turn.userSeq !== null && !turn.hive)
      if (openUserTurn) return { proceed: false, reason: '实时人工回合进行中，不抢占', evidence: { openTurnSeq: openUserTurn.seq } }
      const preCheckIntake = freshIntakeOf(intake)
      if (preCheckIntake?.standalone) {
        try {
          await assertStandaloneScene({ space: resolveSpaceOption(preCheckIntake), intake: preCheckIntake, execution: freshRecord, workspaceRegistry: getSvc('workspaceRegistry'), env: process.env })
        } catch (error) {
          return { proceed: false, reason: '独立单现场在投递前复核失败：' + String(error?.message ?? error).slice(0, 200) }
        }
      }
      const freshHeadBeforePrompt = await readHead(freshRecord.worktreePath)
      // Re-read intake, execution record, review and gates AFTER the async Git awaits above.
      const current = freshIntakeOf(intake)
      const latestRecord = executionStore.getById?.(freshRecord.id) ?? freshRecord
      const review = reviewOfIssue(intake.repoKey, intake.number)
      if (!current || current.id !== intake.id || startStopReason(current) || current.startIntent?.revoked || current.queue?.ready === false
        || authorizationStopBlocks(latestRecord) || latestRecord.registeredWait?.active || latestRecord.safeWait?.active === true
        || latestRecord.manualGate?.active === true || latestRecord.sessionId !== freshRecord.sessionId
        || !gateOpen() || disposed || settings?.paused() || pausedSpaceReason(intake.spaceId)
        || events.at(-1)?.seq !== checkedEvent || summarizeTurns(events).open
        || (checkedHead && freshHeadBeforePrompt !== checkedHead)
        || review?.id !== checkedReview?.id || review?.status !== checkedReview?.status
        || review?.currentCandidate?.commit !== checkedReview?.currentCandidate?.commit) {
        return { proceed: false, reason: '复核期间工单、会话或候选已变化，取消本轮续做' }
      }
      if (decision?.resourceWait) {
        const request = exclusiveResourceStore?.getRequest(decision.resourceWait.requestId)
        if (request?.status !== 'held' || request.sessionId !== freshRecord.sessionId
          || request.issueKey !== freshRecord.issueKey || request.spaceId !== freshRecord.spaceId
          || !checkResourceOwnerAndAuth(request, { requireCapacity: false }).allowed) {
          return { proceed: false, reason: '资源分配或工单授权已变化，取消本轮续做' }
        }
      }
      if (!recall && deps.pendingFirstReview && waitingForFirstReview(freshRecord, freshHeadBeforePrompt, decision)) {
        return { proceed: false, reason: '当前候选已进入独立首审，取消普通续做' }
      }
      // CI waits are checked after the native log read (another await crossed):
      // a rerun success or a newer candidate between screening and write cancels
      // this round without consuming its wake identity. Waiting items remain
      // queued and are never dispatched merely because capacity became free.
      if (resume && decision?.ci?.state === 'investigate') {
        const head = freshHeadBeforePrompt
        const freshCi = head && ciEvidenceFor(intake, freshRecord, head)
        if (!freshCi || freshCi.state !== 'investigate' || freshCi.wakeKey !== decision.ci.wakeKey) {
          return {
            proceed: false,
            releaseReason: 'ci-wait-invalidated-precheck',
            reason: '当前候选 CI 等待在复核期间已变化，本次不唤醒',
            evidence: { ci: freshCi },
          }
        }
      }
      if (resume && decision?.followup?.state === 'ready') {
        const freshHead = freshHeadBeforePrompt
        const freshCi = ciEvidenceFor(intake, freshRecord, freshHead)
        const freshFollowUp = followUpEvidenceFor(intake, freshRecord, freshHead, freshCi)
        if (!freshHead || !freshFollowUp || freshFollowUp.state !== 'ready'
          || freshFollowUp.followupId !== decision.followup.followupId
          || freshFollowUp.deliveryId !== decision.deliveryId) {
          return {
            proceed: false,
            releaseReason: 'followup-invalidated-precheck',
            reason: '一次性跟进在复核期间已变化或已推进，本次不重复唤醒',
            evidence: { followUp: freshFollowUp, ci: freshCi },
          }
        }
      }
      return { proceed: true }
    }
    // T44b: the SAME capacity gate guards regular and resume dispatch on the
    // #22 beforePrompt chain (see composeCapacityBeforePrompt): manual first,
    // capacity last, so the newest capacity state always wins the write. A
    // veto releases only this round's undelivered seat (idempotent
    // releaseSeat) and never preempts an already-accepted native session.
    const beforePrompt = composeCapacityBeforePrompt({ capacityGate, manualBeforePrompt })
    // #104 final race-window check: re-evaluate the LATEST effective policy and
    // native source immediately before the native prompt write. A denial or new
    // pending question releases only this round's not-yet-delivered seat.
    const startAwareBeforePrompt = !resume && startAuthorization ? async (freshRecord) => {
      // #107: verify stop conditions and authority again on the fresh persisted
      // state right before the write. Re-read them after the async authorization
      // check too, so a pause/space stop during that await still wins.
      const preStop = startStopReason(freshIntakeOf(intake))
      if (preStop) return { proceed: false, reason: '工单在准备期间已停止：' + preStop, evidence: { stopReason: preStop } }
      const preSpace = pausedSpaceReason(intake.spaceId)
      if (preSpace) return { proceed: false, reason: preSpace, evidence: { spacePaused: true } }
      if (!gateOpen()) return { proceed: false, reason: 'Hive 已停用，取消本轮新开工', evidence: { lifecycleGate: 'closed' } }
      const fresh = freshIntakeOf(intake)
      if (!fresh) return { proceed: false, reason: '工单在准备期间已移除，取消本轮新开工', evidence: { stopReason: 'intake-missing' } }
      const latest = await startAuthorization.recheck(fresh)
      if (!latest || latest.effect !== 'allow') {
        if (deliveryId) {
          dispatchFailureMeta.set(deliveryId, {
            ...(dispatchFailureMeta.get(deliveryId) ?? {}),
            spaceId: fresh.spaceId ?? space?.id ?? null,
            vetoAuthorization: latest ?? null,
          })
        }
        return { proceed: false, reason: '开工授权复核未通过：' + String(latest?.reason ?? 'not-evaluated'), evidence: { authorization: latest ?? null } }
      }
      const postStop = startStopReason(freshIntakeOf(fresh))
      if (postStop) return { proceed: false, reason: '工单在授权复核期间已停止：' + postStop, evidence: { stopReason: postStop } }
      const postSpace = pausedSpaceReason(fresh.spaceId)
      if (postSpace) return { proceed: false, reason: postSpace, evidence: { spacePaused: true } }
      if (!gateOpen()) return { proceed: false, reason: 'Hive 已停用，取消本轮新开工', evidence: { lifecycleGate: 'closed' } }
      if (typeof beforePrompt === 'function') {
        const prior = await beforePrompt(freshRecord)
        if (prior && prior.proceed === false) return prior
      }
      if (!gateOpen()) return { proceed: false, reason: 'Hive 已停用，取消本轮新开工', evidence: { lifecycleGate: 'closed' } }
      startVerdict = latest
      return { proceed: true }
    } : beforePrompt
    // Every formal dispatch, new or resumed, crosses the same built-in message
    // channel. The stable event id coalesces duplicate triggers; the existing
    // delivery key remains the native request id and receipt. Authorization,
    // readiness, pause and lifecycle are re-checked immediately before sending.
    const issueKey = `${intake.repoKey}#${intake.number}`
    const priorExecution = executionStore.getByIssue(intake.repoKey, intake.number) ?? null
    const arranged = arrangedSharedDeliveryOf(intake, intake.spaceId ?? space.id, priorExecution)
    if (arranged.sharedDelivery && arranged.noWorktree) {
      throw new WorktreePreparationError('SHARED_WORKTREE_NOWORKTREE_CONFLICT', 'noWorktree 模式与共享工作树互斥，不能同时启用。')
    }
    const priorRound = (executionStore.getByIssue(intake.repoKey, intake.number)?.deliveries?.length ?? 0) + 1
    const eventId = resume
      ? `formal-resume:${issueKey}:${deliveryId ?? decision?.deliveryId ?? ''}`
      : `formal-dispatch:${issueKey}:start:${priorRound}`
    const channelOutcome = await messageChannel.sendFormalDispatch({
      eventId,
      messageId: deliveryId ?? executionStore.getByIssue(intake.repoKey, intake.number)?.dispatchId ?? '',
      issueKey,
      spaceId: intake.spaceId ?? space.id,
      resume: resume === true,
      admit: () => {
        if (!gateOpen()) return { allowed: false, reason: 'hive-disabled' }
        if (settings?.paused()) return { allowed: false, reason: 'capacity-paused' }
        const spaceState = typeof resolveSpaceLifecycle === 'function' ? resolveSpaceLifecycle(intake.spaceId) : null
        if (spaceState !== null && spaceState !== undefined && spaceState !== 'active' && spaceState !== 'remove-requested') return { allowed: false, reason: 'space-' + spaceState }
        const fresh = freshIntakeOf(intake)
        if (!fresh && startAuthorization) return { allowed: false, reason: resume ? 'not-ready' : 'unauthorized' }
        const current = fresh ?? intake
        if (isSummaryIntake(current) || current?.scope?.state === 'cancelled' || isOwnerScopeCancelled(current) || current?.queue?.ready === false || current?.queue?.hold || current?.hold?.active === true) return { allowed: false, reason: 'not-ready' }
        if (!resume && startAuthorization) {
          const decision = startAuthorization.peek(current)
          if (!decision || decision.effect !== 'allow') return { allowed: false, reason: 'unauthorized' }
        }
        return { allowed: true }
      },
    }, () => dispatchIssueExecution({
      space, intake, slot, intakeStore, worktreeStore: deps.worktreeStore, iterationStore: deps.iterationStore ?? null, executionStore,
      requirement: entry?.iterationKey ? { iterationKey: entry.iterationKey, revision: Number.isSafeInteger(entry.requirementRevision) ? entry.requirementRevision : 1 } : null,
      sessionController: n.sessionController, userEvents: n.userEvents, workspaceRegistry: getSvc('workspaceRegistry'),
      agents: n.agents, subagents: n.subagents, jobs: n.jobs ?? null,
      liveSessions: deps.liveSessions ?? getSvc('sessions') ?? null,
      setPermission: typeof deps.setPermission === 'function'
        ? deps.setPermission
        : (typeof getSvc('permissionPresets')?.set === 'function' ? (live, preset) => getSvc('permissionPresets').set(live, preset) : null),
      worktreeMode: intake.worktreeMode ?? null,
      workKind: intake.workKind ?? null,
      verificationTarget: intake.verificationTarget ?? null,
      stateDir: deps.stateDir ?? null,
      outputRoot: deps.candidateOutputRoot ?? null,
      artifactRoots: deps.artifactRoots ?? null,
      verifySignature: deps.verifyCandidateSignature ?? null,
      verifiedArtifactReceipts: deps.verifiedArtifactReceipts ?? null,
      workRecordStore,
      arrangementStore,
      issueCoordination,
      listSpaces,
      expectedPlanDigest: entry?.resumePlan?.planDigest ?? priorExecution?.planContinuation?.planDigest ?? null,
      deliveryId, instruction: instruction ?? '', env: process.env,
      sharedDelivery: arranged.sharedDelivery,
      noWorktree: arranged.noWorktree ? true : null,
      // 自动续做只认原会话：#22 的每工单锁内会继续核对，丢失或变更不另开。
      originalSessionId: resume ? executionStore.getByIssue(intake.repoKey, intake.number)?.sessionId ?? null : pendingSeat ? prior.sessionId : null,
      // #224 on-the-fly reuse of a settled native session from the same space/repo.
      workingDirectory: typeof ctx.get === 'function' ? ctx.get('workingDirectory') : ctx.workingDirectory,
      reviewStore,
      modelForRole: typeof deps.modelForRole === 'function'
        ? ({ role }) => deps.modelForRole({ role, spaceId: intake.spaceId ?? null, repoKey: intake.repoKey ?? null })
        : null,
      beforePrompt: startAwareBeforePrompt,
      stillAllowed: resume && intake.standalone ? () => {
        const current = freshIntakeOf(intake)
        const execution = executionStore.getByIssue(intake.repoKey, intake.number)
        const noWt = isNoWorktreeExecution(execution)
        if (!current?.standalone || (!noWt && (!execution?.branch || !execution.worktreePath)) || !gateOpen() || disposed || settings?.paused()) return false
        if (dispatchSceneToken) {
          if ((execution?.worktreePath ?? null) !== dispatchSceneToken.worktreePath || (execution?.branch ?? null) !== dispatchSceneToken.branch) return false
          if (precheckCache.versionOf(dispatchSceneToken.key) !== dispatchSceneToken.version) return false
        }
        try {
          resolveStandaloneBinding(resolveSpaceOption(current), current, getSvc('workspaceRegistry'))
          return true
        } catch { return false }
      } : stillAllowed,
      // Production role-model resolution comes from the same model-settings store the
      // hive_list_models / hive_configure_model tools expose; failures must fail the
      // dispatch (seat held) instead of silently keeping the Host default.
    }))
    if (channelOutcome?.skipped === true) {
      const error = new Error('正式派单消息通道未放行：' + String(channelOutcome.reason ?? 'not-admitted'))
      error.code = 'MESSAGE_CHANNEL_SKIPPED'
      error.reason = channelOutcome.reason ?? 'not-admitted'
      throw error
    }
    const record = channelOutcome.record
    if (resume && decision) {
      const current = executionStore.getByIssue(intake.repoKey, intake.number)
      const delivery = current?.deliveries.find(item => item.id === deliveryId)
      if (current && delivery && recall) {
        if (delivery.status === 'accepted' || delivery.status === 'observed') {
          executionStore.update(current.id, next => {
            if (next.handoffRecall && next.handoffRecall.status === 'requested' && next.handoffRecall.deliveryId === deliveryId) {
              next.handoffRecall = recallDelivered({ marker: next.handoffRecall, decision, at: new Date().toISOString() })
            }
          })
        } else if (delivery.status === 'rejected' || delivery.status === 'unknown') {
          executionStore.update(current.id, next => {
            if (next.handoffRecall && next.handoffRecall.status === 'requested' && next.handoffRecall.deliveryId === deliveryId) {
              next.handoffRecall = recallBlocked({ marker: next.handoffRecall, reason: delivery.status })
            }
          })
        }
      } else if (current && delivery && decision?.planContinuation && (delivery.status === 'rejected' || delivery.status === 'unknown')) {
        const at = new Date().toISOString()
        executionStore.update(current.id, next => {
          const item = next.deliveries.find(entry => entry.id === deliveryId)
          if (item) {
            item.planDigest = decision.planContinuation.planDigest
            item.planStepIds = [...decision.planContinuation.stepIds]
          }
          next.planContinuation = mergePlanContinuationReceipt(next.planContinuation, {
            planContinuation: decision.planContinuation, status: 'blocked', at,
          })
        })
      } else if (current && delivery && (delivery.status === 'accepted' || delivery.status === 'observed')) {
        const at = new Date().toISOString()
        executionStore.update(current.id, next => {
          next.resume = resumeDispatchMetadata({
            classification: decision,
            deliveryId,
            attempts: Number.isSafeInteger(current.resume?.attempts) ? current.resume.attempts : 0,
            at,
          })
          if (decision.planContinuation) {
            const item = next.deliveries.find(entry => entry.id === deliveryId)
            if (item) {
              item.planDigest = decision.planContinuation.planDigest
              item.planStepIds = [...decision.planContinuation.stepIds]
            }
            next.planContinuation = mergePlanContinuationReceipt(next.planContinuation, {
              planContinuation: decision.planContinuation, status: 'delivered', at,
            })
          }
          // #199: one cleared safe wait is consumed by exactly this resume dispatch.
          // Consume even while the resumed round is still running, so a later normal
          // settle can never make the same cleared wait prompt again.
          if (next.safeWait?.resolvedAt && !next.safeWait.consumedAt) {
            next.safeWait.active = false
            next.safeWait.consumedAt = at
            next.safeWait.consumedDeliveryId = deliveryId
          }
          if (next.handoffRecall && ['requested', 'delivered'].includes(next.handoffRecall.status)) {
            const resolved = recallResolved({ marker: next.handoffRecall, reason: 'progress-resumed', at })
            // The regular resume was justified by NEW progress; pin that fingerprint on the
            // resolved marker so the following no-progress round is suppressed once, not recalled again.
            if (typeof decision?.fingerprint === 'string') resolved.fingerprint = decision.fingerprint
            next.handoffRecall = resolved
          }
        })
        if (typeof config.capacityOnResumeDelivered === 'function') {
          try { config.capacityOnResumeDelivered({ intake, record: current, delivery, decision, deliveryId }) } catch { /* delivery evidence already durable */ }
        }
        if (typeof config.capacityOnResumed === 'function') {
          try {
            await config.capacityOnResumed({ record: executionStore.getByIssue(intake.repoKey, intake.number) ?? current, decision, deliveryId })
          } catch { /* bookkeeping never undoes an already-delivered prompt */ }
        }
      }
    }
    if (!resume && startAuthorization && startVerdict && record) {
      try { await startAuthorization.commitStarted(intake, startVerdict) } catch (error) {
        try { getSvc('logger')?.warn?.(`dsh-ghost-hive: start authorization evidence not saved: ${String(error?.message ?? error)}`) } catch { /* logger optional */ }
      }
    }
    // #146: a confirmation skip is single-use — consume it only after this exact
    // round's native prompt was really accepted/observed, recording the bound
    // execution session and worktree. A veto, throw or rejected prompt keeps it unused.
    if (!resume && skipBefore && record && typeof intakeStore?.consumeConfirmationSkip === 'function') {
      try {
        const current = executionStore.getByIssue(intake.repoKey, intake.number)
        const delivery = current?.deliveries?.find(item => item.id === deliveryId)
        if (current && delivery && (delivery.status === 'accepted' || delivery.status === 'observed')) {
          intakeStore.consumeConfirmationSkip({
            spaceId: intake.spaceId, issueKey: `${intake.repoKey}#${intake.number}`, skipId: skipBefore.id,
            executionId: current.id, sessionId: current.sessionId ?? record.sessionId ?? null,
            worktreePath: current.worktreePath ?? record.worktreePath ?? null, deliveryId: delivery.id,
          })
        }
      } catch (error) {
        try { getSvc('logger')?.warn?.(`dsh-ghost-hive: confirmation skip consumption failed: ${String(error?.message ?? error)}`) } catch { /* logger optional */ }
      }
    }
    if (deliveryId) dispatchFailureMeta.delete(deliveryId)
    return record
  }

  // Q95 provider verification: cross-task shared-source gating only aggregates
  // provider identities that the Host's CURRENT binding proves to be one
  // configured route (one subscription). Without the llm service the verifier
  // fails closed and no cross-task aggregation happens.
  const providerVerifier = typeof config.capacityProviderVerifier === 'function'
    ? config.capacityProviderVerifier
    : (providerId) => {
        try {
          const llm = getSvc('llm')
          if (!llm || typeof llm.listProviders !== 'function') return false
          return llm.listProviders().some(entry => entry?.id === providerId)
        } catch {
          return false
        }
      }
  const capacityBackfill = (hasNative || typeof config.capacityDispatchOverride === 'function') ? openCapacityBackfill({
    intakeStore, isBusinessCandidate, canRetryFetch: deps.ownerAsync?.canRetryFetch,
    executionStore, resourcesOf: sources.resourcesOf,
    resourceConflict: exclusiveResourceStore
      ? ({ entry, execution, resources }) => {
          const unwrap = raw => {
            if (typeof raw !== 'string' || !raw.startsWith('[')) return raw
            try {
              const parsed = JSON.parse(raw)
              if (Array.isArray(parsed) && parsed.length === 2 && parsed[0] === entry.spaceId && typeof parsed[1] === 'string') return parsed[1]
            } catch { /* keep literal */ }
            return raw
          }
          const combined = [
            ...(Array.isArray(resources) ? resources.map(unwrap) : []),
            ...(execution?.safeWait?.kind === RESOURCE_WAIT_KIND && execution.safeWait.active === true ? (execution.safeWait.resourceIds ?? []) : []),
          ]
          return exclusiveResourceStore.conflictForCandidate({
            spaceId: entry.spaceId,
            issueKey: entry.key,
            sessionId: execution?.sessionId ?? null,
            resources: combined,
          })
        }
      : null,
    capacity: Number.isSafeInteger(config.capacity) ? config.capacity : DEFAULT_CAPACITY,
    paused: settings ? settings.paused() : false,
    resolveSpace: resolveSpaceOption,
    // A space without any record keeps legacy queue semantics; an existing
    // paused/archived record holds its entries, and a removed (unbound) space is
    // explicitly marked as history and never scheduled again.
    spaceLifecycle: resolveSpaceLifecycle,
    resumeOf,
    answerOf: typeof config.capacityAnswerOverride === 'function' ? config.capacityAnswerOverride : (answerContinuation ? (entry, intake, execution) => answerContinuation.planFor({ entry, intake, execution }) : null),
    dispatch: typeof config.capacityDispatchOverride === 'function' ? config.capacityDispatchOverride : args => dispatchDefault(args).catch(error => {
      if (args?.deliveryId) {
        const prior = dispatchFailureMeta.get(args.deliveryId) ?? {}
        const existingExec = executionStore?.getByIssue?.(args.intake.repoKey, args.intake.number) ?? null
        const pendingSeat = pendingFirstPrompt(existingExec)
        if (pendingSeat && pendingSeat.evidence.deliveryId === args.deliveryId && !args.resume
          && ['MANUAL_HELD_CANCELLED', 'RESUME_SKIP', 'ORIGINAL_EXECUTION_QUEUED', 'ORIGINAL_EXECUTION_ACTIVE', 'ORIGINAL_EXECUTION_PENDING', 'ORIGINAL_EXECUTION_UNVERIFIED', 'ORIGINAL_EXECUTION_ROUND_OPEN'].includes(error?.code)) {
          waitForFirstPrompt(args.intake, existingExec, pendingSeat)
        }
        dispatchFailureMeta.set(args.deliveryId, {
          ...prior,
          spaceId: args.intake?.spaceId ?? args.space?.id ?? prior.spaceId ?? null,
          code: error?.code ?? prior.code ?? null,
          reason: error?.reason ?? error?.authorization?.reason ?? prior.reason ?? null,
          authorization: error?.authorization ?? prior.authorization ?? null,
          attemptRound: Array.isArray(existingExec?.deliveries) ? existingExec.deliveries.length : 0,
          error: String(error?.message ?? error),
        })
      }
      throw error
    }),
    verifiedProviders: providerVerifier,
    confirmationOf,
    startAuthorizationOf,
    participationsOf,
    isSessionWaiting,
    isExcludedSession,
    isParticipantHeld,
    precheck: () => precheckCandidates({ onlyDirty: true }),
    authorizationOf: startAuthorization ? (record => startAuthorization.peek(record)) : null,
    // #161: summary tickets never execute; owner-sequenced/fresh work may wait
    // behind real results or a repo rework backlog without touching resume seats.
    admissionOf: typeof config.capacityAdmissionOverride === 'function'
      ? config.capacityAdmissionOverride
      : ({ entry, record, execution }) => {
          if (!arrangementStore) return null
          try {
            const spaces = typeof deps.store?.listSpaces === 'function' ? (deps.store.listSpaces({ includeArchived: true }) ?? []) : []
            const worktrees = typeof deps.worktreeStore?.list === 'function' ? (deps.worktreeStore.list() ?? []) : []
            const matchSets = resolveMatchSets({ repoKey: record.repoKey, spaces, worktrees })
            const repoKeys = [...matchSets.repoKeys]
            if (typeof arrangementStore.listCoordinationSyncHolds === 'function') {
              const syncHold = findMatchingCoordinationSyncHold(arrangementStore.listCoordinationSyncHolds(), { repoKey: record.repoKey, repoKeys, ticketKey: entry.key })
              if (syncHold) {
                return {
                  reason: 'coordination-sync-incomplete',
                  code: 'COORDINATION_SYNC_INCOMPLETE',
                  detail: `共享部分（${(syncHold.parts ?? []).join('、') || '未知'}）多单计划同步部分成功（失败：${syncHold.failedTicket ?? '未知'}），重查完成前禁止按矛盾分工发放写权。`,
                }
              }
            }
            if (typeof arrangementStore.list === 'function') {
              const conflicts = findConflictingSharedPartWriters(arrangementStore.list(), { repoKey: record.repoKey, repoKeys, ticketKey: entry.key })
              if (conflicts.length > 0) {
                const first = conflicts[0]
                return {
                  reason: 'shared-part-writer-conflict',
                  code: 'SHARED_PART_WRITER_CONFLICT',
                  detail: `共享部分 ${first.part} 存在冲突的多个修改方（${first.writers.join('、')}），暂不派发（失败关闭）。`,
                }
              }
            }
            const arrangement = typeof arrangementStore.findByTicket === 'function' ? arrangementStore.findByTicket(entry.key) : null
            if (!arrangement) return null
            if (arrangement.spaceId !== record.spaceId) return { reason: 'arrangement-unverified', code: 'ARRANGEMENT_ADMISSION_FAILED', detail: '负责人安排与工单所属空间不一致，暂不派发（失败关闭）。' }
            const evaluated = evaluateOwnerArrangement({ arrangement, intakeStore, executionStore, reworkStore, now: new Date().toISOString() })
            const hold = arrangementHoldOfEntry(evaluated, entry, execution)
            if (hold) return hold
            const arranged = arrangedSharedDeliveryOf(record, record.spaceId, execution)
            return sharedWriterHoldOf({ entry, record, arranged })
          } catch (error) {
            return { reason: 'arrangement-unverified', code: 'ARRANGEMENT_ADMISSION_FAILED', detail: `负责人安排门禁无法核实：${error?.message ?? error}；暂不派发（失败关闭）。` }
          }
        },
  }) : null
  if (!capacityBackfill) {
    precheckCache.dispose()
    return { capacityBackfill: null, capacityService: null }
  }
  capacityBackfillRef = capacityBackfill

  if (settings) capacityBackfill.setCapacity(settings.configuredCapacity())
  const reviewPool = config.reviewPool ?? deps?.reviewPool ?? null
  if (reviewPool && settings) {
    reviewPool.configure({ capacity: settings.configuredReviewCapacity(), paused: settings.paused() })
  }

  // Settings -> backfill wiring. Boot only moves the limit/pause markers and
  // never dispatches (no auto-resume on restart); control changes may tick.
  function pushSettingsToBackfill() {
    capacityBackfill.setCapacity(settings.configuredCapacity())
    capacityBackfill.setPaused(settings.paused())
    if (reviewPool) {
      reviewPool.configure({ capacity: settings.configuredReviewCapacity(), paused: settings.paused() })
    }
  }
  function settingsSnapshot(extra = {}) {
    const snap = capacityBackfill.snapshot()
    const review = reviewPool ? reviewPool.snapshot() : null
    const reviewOccupied = review ? review.occupancy : 0
    const base = settings.snapshot()
    const reviewEffective = settings.effectiveReviewCapacity()
    return { ...base, occupied: snap.occupied, free: snap.free, reservations: snap.reservations, inFlight: snap.inFlight,
      review: review ? { ...base.pools.review, capacity: reviewEffective, configuredCapacity: settings.configuredReviewCapacity(), paused: settings.paused(), occupied: reviewOccupied, free: Math.max(0, reviewEffective - reviewOccupied), waiting: [...review.waiting], waitingDetail: review.waitingDetail ?? [], entries: review.entries, settlements: review.settlements } : null,
      ...extra }
  }

  async function settleAuthorizationRefresh() {
    while (startRefreshInFlight) {
      const current = startRefreshInFlight
      try { await current } catch { /* refresh failures leave decisions pending */ }
      if (startRefreshInFlight === current) break
    }
  }
  async function preflightStartAuthorization() {
    if (!startAuthorization || disposed || !gateOpen()) return null
    try {
      const records = intakeStore.listTakeovers().filter(record => recordSpaceActive(record.spaceId))
      return await startAuthorization.preflight(records, { mayCallModel: () => !settings?.paused() && gateOpen() && !disposed })
    } catch (error) {
      try { getSvc('logger')?.warn?.(`dsh-ghost-hive: start authorization preflight failed: ${String(error?.message ?? error)}`) } catch { /* optional */ }
      return null
    }
  }

  const managedSessions = new Set()
  const dispatchFollowup = createManagerDispatchFollowup({
    store: deps.store ?? null,
    intakeStore,
    executionStore,
    managerHandoverStore,
    recoverManagerOwnership,
    getSvc,
    nativeServices,
    gateOpen,
    isPaused: () => Boolean(settings?.paused() || capacityBackfill.paused),
    recordSpaceActive,
    logger: getSvc('logger'),
  })
  let listenerInstalled = false
  let syncing = false
  let startupPromise = null
  let startRefreshInFlight = null
  let authorizationNudgeTimer = null
  let authorizationStopTimer = null
  let expansionTimer = null
  let expansionRunning = false
  let expansionWakePending = false
  let expansionBackoff = expansionRetryBase
  const retryTimers = new Set()
  // Wait without taking seats. Re-enter normal admission only after the original
  // session clears. A new seat, stop, or a plugin teardown invalidates this wait.
  const waitingFirst = new Set()
  function waitForFirstPrompt(intake, record, seat, delay = 1000) {
    if (disposed || !gateOpen() || waitingFirst.has(seat.id)) return
    waitingFirst.add(seat.id)
    const timer = setTimeout(async () => {
      retryTimers.delete(timer)
      const eligible = () => {
        if (disposed || !gateOpen() || settings?.paused() || capacityBackfill.paused) return false
        const current = freshIntakeOf(intake)
        const live = executionStore.getById(record.id)
        return current && current.id === intake.id && !startStopReason(current) && !pausedSpaceReason(current.spaceId)
          && !current.startIntent?.revoked && !current.cancelled && current.queue?.ready !== false
          && live?.sessionId === record.sessionId && pendingFirstPrompt(live)?.id === seat.id
      }
      let retry = false
      try {
        if (!eligible()) return
        const state = await nativeServices().sessionController.state({ sessionId: record.sessionId }, AbortSignal.timeout(5000)).catch(() => null)
        if (!eligible()) return
        if (nativeDispatchBlock(state)) { retry = true; return }
        const events = await readSessionEvents(nativeServices().sessionController, record.sessionId, AbortSignal.timeout(5000)).catch(() => null)
        if (!eligible()) return
        if (!events || summarizeTurns(events).open) { retry = true; return }
        runTick()
      } catch (error) { getSvc('logger')?.warn?.('Hive 首次投递复查失败：' + String(error?.code ?? 'unknown')) }
      finally {
        waitingFirst.delete(seat.id)
        if (retry) waitForFirstPrompt(intake, record, seat, Math.min(30000, delay * 2))
      }
    }, delay)
    retryTimers.add(timer)
    timer.unref?.()
  }

  // Reserve+launch synchronously and register every session this run starts, so a
  // settle-triggered backfill also manages the sessions it just dispatched (the
  // chain keeps going). Used by both the public entry points and the settle path.
  function runTick() {
    if (!gateOpen()) {
      block('capacity-tick')
      const current = capacityBackfill.snapshot()
      // A closed lifecycle gate still explains each ready issue read-only, and the
      // gate itself stays a first-class reason: one keyless entry alone hid why
      // nothing was dispatched (manual stop, blocked round, missing authorization).
      // preview() writes no reservation and dispatches nothing.
      let perIssue = []
      try { perIssue = capacityBackfill.preview().skipped } catch { perIssue = [] }
      const skipped = [{ reason: 'hive-disabled' }, ...perIssue]
      return { capacity: current.capacity, occupied: current.occupied, free: current.free, granted: [], skipped, pending: [] }
    }
    const { pending, ...summary } = capacityBackfill.start()
    noteStarted(pending)
    if (!settings?.paused() && !capacityBackfill.paused && gateOpen() && !disposed) {
      dispatchFollowup.processSkipped(summary.skipped)
      const needsPrecheck = (summary.skipped ?? [])
        .filter(item => item && (item.reason === 'precheck-pending' || item.reason === 'standalone-scene-pending'))
        .map(item => {
          const key = typeof item.key === 'string' ? item.key : ''
          const hash = key.lastIndexOf('#')
          if (hash <= 0) return null
          const repoKey = key.slice(0, hash)
          const number = Number(key.slice(hash + 1))
          return Number.isSafeInteger(number) ? lookupPrecheckItem(repoKey, number, item.spaceId ?? null) : null
        })
        .filter(Boolean)
      if (needsPrecheck.length > 0) precheckCache.schedule(needsPrecheck, { onlyDirty: true })
    }
    if (startAuthorization && summary.skipped?.some(item => item.reason === 'authorization-pending' && item.detail === 'not-evaluated')) {
      // Warm decisions for a new candidate/source/policy revision outside the
      // synchronous reservation path. Settings preview never reaches here.
      if (!startRefreshInFlight && !disposed) {
        startRefreshInFlight = Promise.resolve().then(async () => {
          const outcome = await preflightStartAuthorization()
          startRefreshInFlight = null
          if (outcome?.changed && !disposed && gateOpen()) {
            runTick()
          }
        }).catch(() => { startRefreshInFlight = null })
      }
    }
    return { ...summary, pending }
  }
  function isStartSourceSession(sessionId) {
    if (!startAuthorization || typeof sessionId !== 'string' || sessionId === '') return false
    try {
      return intakeStore.listTakeovers().some(record => {
        if (record.startIntent?.requested === true && record.startIntent.sessionId === sessionId) return true
        const handoff = handoffOf(record)
        return handoff?.mainSessionId === sessionId && handoff.plan?.dispatch?.started === true
      })
    } catch { return false }
  }
  // Event-driven authorization nudge: a finished real user turn (bound start
  // source) or an explicit user policy/confirmation command asks the ONE
  // production capacity path to re-evaluate and refill at most until the
  // current authorization outcome is satisfied. No test tick is involved.
  async function runStartAuthorizationNudge() {
    if (!startAuthorization || disposed || !gateOpen()) return null
    await preflightStartAuthorization()
    if (disposed || !gateOpen()) return null
    return runTick()
  }
  async function runStartAuthorizationStop({ refill = false } = {}) {
    if (!stopController || disposed) return null
    const report = await stopController.requestStops()
    if (refill && !disposed && gateOpen()) {
      const { pending } = runTick()
      noteStarted(pending)
    }
    return report
  }
  function scheduleStartAuthorizationStop() {
    if (!stopController || disposed || authorizationStopTimer !== null) return false
    authorizationStopTimer = setTimeout(() => {
      authorizationStopTimer = null
      runStartAuthorizationStop({ refill: true }).catch(() => {})
    }, 0)
    authorizationStopTimer.unref?.()
    return true
  }
  function scheduleStartAuthorizationNudge() {
    if (!startAuthorization || disposed || authorizationNudgeTimer !== null) return false
    authorizationNudgeTimer = setTimeout(() => {
      authorizationNudgeTimer = null
      runStartAuthorizationNudge().catch(() => {})
    }, 0)
    authorizationNudgeTimer.unref?.()
    return true
  }
  function pendingExpansions() {
    return intakeStore.listTakeovers().filter(record => {
      if (record?.scope?.state === 'cancelled') return false
      const checkpoint = record?.plan?.expansionCheckpoint
      if (!checkpoint || checkpoint.version !== 1 || checkpoint.exhausted === true || checkpoint.phase === 'settled') return false
      if (record.spaceId && !recordSpaceActive(record.spaceId)) return false
      return true
    })
  }
  function clearExpansionTimer() {
    if (expansionTimer !== null) clearTimeout(expansionTimer)
    expansionTimer = null
  }
  function scheduleExpansion(delay = expansionBackoff) {
    if (disposed || expansionTimer !== null) return
    expansionTimer = setTimeout(() => {
      expansionTimer = null
      continueExpansions().catch(() => {})
    }, Math.max(0, delay))
    expansionTimer.unref?.()
  }
  // Automatic, internal recovery for persisted expansion checkpoints. It never
  // creates a user turn, invokes a model, or overrides scope/lifecycle/authorization.
  async function continueExpansions() {
    if (disposed || !gateOpen() || expansionRunning) {
      if (expansionRunning) { expansionWakePending = true; return { skipped: 'busy' } }
      return { skipped: disposed ? 'disposed' : 'closed' }
    }
    const records = pendingExpansions()
    if (records.length === 0) return { continued: [] }
    expansionRunning = true
    const continued = []
    try {
      for (const record of records) {
        if (disposed || !gateOpen()) break
        if (settings?.paused?.()) break
        if (record.spaceId && !recordSpaceActive(record.spaceId)) continue
        // Re-read the checkpoint identity immediately before resuming: a scope
        // adjustment, cancellation or newer takeover must win over old work.
        const current = intakeStore.getTakeover({ repoKey: record.repoKey, number: record.number })
        if (!current || current.scope?.state === 'cancelled' || current?.plan?.expansionCheckpoint?.runId !== record.plan?.expansionCheckpoint?.runId) continue
        const result = await resumePendingExpansion({
          intakeStore, listSpaces: () => typeof deps.store?.listSpaces === 'function' ? deps.store.listSpaces() : [],
          rootRecord: current, readIssue: expansionReadIssue, readSubIssuesPage: expansionReadPage,
          policyStore: deps.startAuthorizationStore, authorizeModel: deps.takeoverAuthorizationModel,
          deliveryReuse: deps.deliveryReuse,
          canExpand: id => !disposed && gateOpen() && !settings?.paused?.() && recordSpaceActive(id),
          now: expansionNow(), expansionRetries: 0,
        })
        if (!result.found) continue
        continued.push({ key: current.repoKey + '#' + current.number, exhausted: result.exhausted, paused: result.paused })
        // Every committed batch makes confirmed independent leaves dispatchable.
        if (result.committed && gateOpen() && !disposed && !settings?.paused?.()) runTick()
      }
      const waiting = pendingExpansions()
      if (waiting.length > 0 && gateOpen() && !disposed && !settings?.paused?.()) {
        scheduleExpansion(expansionBackoff)
        expansionBackoff = Math.min(Math.max(expansionBackoff, 25) * 2, 30_000)
      } else expansionBackoff = expansionRetryBase
      return { continued }
    } finally {
      expansionRunning = false
      if (expansionWakePending) {
        expansionWakePending = false
        scheduleExpansion(0)
      }
    }
  }
  async function syncManagedIssue(repoKey, issueNumber) {
    if (!gateOpen()) { block('capacity-sync'); return { released: false, lifted: false, blocked: true } }
    const record = executionStore.getByIssue(repoKey, issueNumber)
    if (!record) return { released: false }
    const n = nativeServices()
    const synced = await syncExecution({
      executionStore, executionId: record.id, sessionController: n.sessionController, userEvents: n.userEvents,
      agents: n.agents, subagents: n.subagents, jobs: n.jobs,
    })
    if (stopController) {
      try { await stopController.reconcileAfterSync(synced) } catch { /* evidence wait: never claim stopped */ }
    }
    // #135: reconcile per-round review fix evidence (received / started) from
    // the same native log even before the seat releases.
    if (reviewAutoFix) await reviewAutoFix.sync({ executionId: record.id }).catch(() => {})
    // #207: once the current executor committed a clean, forward fix candidate,
    // advance its real re-review round and brief the qualified reviewer once.
    if (reviewAutoRereview) await reviewAutoRereview.processPending({ executionId: record.id }).catch(() => {})
    const released = record.seats.at(-1)?.status === 'held' && synced?.seats?.at(-1)?.status === 'released'
    if (released) {
      // Register a real dependency wait at the exact settle transition, even when
      // the refreshed plan already moved this leaf out of the ready queue.
      const latest = executionStore.getByIssue(repoKey, issueNumber)
      const intakeNow = intakeStore.listTakeovers().find(item => item.spaceId === latest?.spaceId && item.repoKey === latest?.repoKey && item.number === latest?.number)
      if (latest && intakeNow) {
        trackDependencyWait(latest, intakeNow)
        if (readIssuePlanOf && gateOpen() && !disposed && !settings?.paused() && recordSpaceActive(latest.spaceId)) {
          await refreshPlanFor(executionStore.getById(latest.id) ?? latest, intakeNow).catch(() => {})
        }
      }
    }
    // T22: a manual-gate lift (explicit user continue consumed) re-arms exactly
    // one resume attempt even when no seat transition happened this sync.
    const gateBefore = record.manualGate ?? null
    const gateAfter = executionStore.getByIssue(repoKey, issueNumber)?.manualGate ?? null
    const horizonOf = gate => Number.isSafeInteger(gate?.untilSeq) ? gate.untilSeq : -1
    const lifted = gateAfter !== null && gateAfter.active !== true
      && (gateBefore?.active === true || horizonOf(gateAfter) > horizonOf(gateBefore))
    if (!released && !lifted) return { released: false, lifted: false }
    // Re-check before the backfill tick so a newly verified dependent competes in
    // normal queue order for the freed seat. Seat release alone never qualifies.
    if (released && intakeStore?.getTakeover?.({ repoKey, number: issueNumber })?.scope?.state !== 'cancelled' && hasUsableCompletedDelivery(executionStore.getByIssue(repoKey, issueNumber))) {
      await recheckDependents([`${repoKey}#${issueNumber}`])
    }
    {
      const latestExec = executionStore.getByIssue(repoKey, issueNumber)
      const latestIntake = freshIntakeOf(latestExec)
      if (latestExec && latestIntake) {
        precheckCache.invalidateIssue(repoKey, issueNumber, { spaceId: latestExec.spaceId, reason: 'settle-transition', refresh: false })
        await precheckIssue(latestExec, latestIntake, { force: true })
      }
    }
    if (activeTickCount > 0) {
      return { released, lifted, deferred: true, granted: [], occupied: null, results: [] }
    }
    if (startAuthorization && gateOpen() && !disposed && !settings?.paused()) await preflightStartAuthorization()
    // #135: a queued review fix has priority for the newly freed seat and is
    // sent at most once; only afterward does new-issue backfill see free seats.
    if (reviewAutoFix) await reviewAutoFix.processQueue().catch(() => {})
    if (postDeliveryRepairBackfill) await postDeliveryRepairBackfill.processQueue().catch(() => {})
    const resBackfill = grantEligibleResourceWaiters()
    const after = runTick()
    await wakePendingResourceParticipants(resBackfill.granted)
    const results = await Promise.all(after.pending)
    return { released, lifted, granted: after.granted ?? [], occupied: after.occupied ?? null, results }
  }
  // Explicit tick also closes the restart gap: rounds whose completion event was
  // emitted while this Host was away are verified from the native log before any
  // backfill. A failed read leaves that record untouched and never blocks others.
  function recordSpaceActive(spaceId) {
    if (typeof deps.store?.getSpace !== 'function') return true
    const space = deps.store.getSpace(spaceId)
    return Boolean(space) && spaceLifecycleOf(space) === 'active'
  }
  async function refreshPlanFor(record, intake) {
    if (!readIssuePlanOf || !record?.id || !intake) return null
    if (isSummaryIntake(intake) || Boolean(record?.convertedToSummary)) return null
    if (!gateOpen() || disposed || settings?.paused() || !recordSpaceActive(record.spaceId)) return null
    const space = resolveSpaceOption(intake)
    const snapshot = await readIssuePlanFor(space, intake, record)
    if (!snapshot || !gateOpen() || disposed || settings?.paused() || !recordSpaceActive(record.spaceId)) return snapshot
    const latest = executionStore.getById(record.id)
    if (latest && snapshot.status !== 'none') {
      const freshHead = await readHead(latest.worktreePath)
      trackPlanWait(latest, intake, snapshot, { readOnly: false, headCommit: freshHead })
    }
    return snapshot
  }
  async function refreshPlanSnapshots() {
    if (!readIssuePlanOf || !gateOpen() || disposed || settings?.paused()) return
    const allIntakes = intakeStore.listTakeovers()
    for (const record of executionStore.list()) {
      if (!gateOpen() || disposed || settings?.paused()) return
      if (!record?.id || !recordSpaceActive(record.spaceId)) continue
      if (record.seats?.at(-1)?.status !== 'released') continue
      if (latestDeliveredRound(record)?.endKind !== 'completed') continue
      if (record.autoResendBlocked === true) continue
      const tracked = record.safeWait?.kind === PLAN_WAIT_KIND || Boolean(record.planContinuation) || planSnapshots.has(record.id) || Boolean(activeParticipationOf(record.issueKey))
      if (!explicitReadIssuePlan && !tracked) continue
      const intake = allIntakes.find(item => item.spaceId === record.spaceId && item.repoKey === record.repoKey && item.number === record.number)
      if (!intake) continue
      const wait = record.safeWait?.kind === PLAN_WAIT_KIND && !record.safeWait.consumedAt ? record.safeWait : null
      if ((record.manualGate?.active === true || intake.issueState === 'CLOSED' || intake.scope?.state === 'cancelled' || isSummaryIntake(intake) || Boolean(record?.convertedToSummary) || intake.hold?.active === true || intake.queue?.hold)) {
        if (wait) trackPlanWait(record, intake, null, { readOnly: false })
        continue
      }
      await refreshPlanFor(record, intake).catch(() => {})
    }
  }
  async function recoverHeldExecutions() {
    for (const record of executionStore.list()) {
      if (!record.sessionId || record.seats.at(-1)?.status !== 'held') continue
      // Paused, archived or unbound spaces stay frozen during recovery.
      if (!recordSpaceActive(record.spaceId)) continue
      try {
        await syncManagedIssue(record.repoKey, record.number)
      } catch {
        // Unknown evidence keeps the seat and dependent waiting for the next check.
      }
    }
  }
  const sessionManaged = sessionId => typeof sessionId === 'string' && managedSessions.has(sessionId)
  // Preserve events received while native settlement is in flight. An old session
  // can still signal the join of a transferred round, so match its lineage too.
  const pendingSessions = new Set()
  const settleRetries = new Map()
  function syncPendingSessions() {
    if (syncing || disposed || !gateOpen() || pendingSessions.size === 0) return
    syncing = true
    queueMicrotask(async () => {
      try {
        const batch = new Set(pendingSessions)
        pendingSessions.clear()
        for (const record of executionStore.list()) {
          if (disposed || !gateOpen()) break
          if (!record.sessionId || (!batch.has(record.sessionId) && !record.sessions?.some(entry => batch.has(entry.sessionId)))) continue
          await syncManagedIssue(record.repoKey, record.number)
        }
      } catch (error) {
        getSvc('logger')?.warn?.('dsh-ghost-hive settle: ' + (error?.code ?? 'unavailable'))
      } finally {
        syncing = false
        syncPendingSessions()
      }
    })
  }
  function settleManaged(sessionId) {
    if (disposed || !sessionManaged(sessionId) || !gateOpen()) return
    pendingSessions.add(sessionId)
    syncPendingSessions()
    // One trailing check per session covers the native barrier after turn/end.
    clearTimeout(settleRetries.get(sessionId))
    const timer = setTimeout(() => {
      settleRetries.delete(sessionId)
      if (disposed || !gateOpen()) return
      pendingSessions.add(sessionId)
      syncPendingSessions()
    }, 400)
    settleRetries.set(sessionId, timer)
    timer.unref?.()
  }
  function installSettleListener() {
    if (listenerInstalled || !hasNative || typeof ctx.on !== 'function') return
    listenerInstalled = true
    try { getSvc('logger')?.info?.(`dsh-ghost-hive: capacity settle listener installed for ${managedSessions.size} managed session(s)`) } catch { /* logger optional */ }
    // Settle-relevant activity for managed sessions: session events, agent status,
    // subagent-tree joins and api-session running transitions all feed the same
    // native-barrier sync. Only sessions started this run are ever subscribed.
    ctx.on('session/event', (session, event) => {
      settleManaged(session?.id)
      if (event?.type === 'turn/end' && event.data?.reason?.kind === 'completed' && isStartSourceSession(session?.id)) scheduleStartAuthorizationNudge()
    })
    ctx.on('agent/status', payload => settleManaged(payload?.agent?.id))
    ctx.on('subagent/end', info => { settleManaged(info?.parentSessionId); settleManaged(info?.id) })
    ctx.on('api-session/status', sessionId => settleManaged(sessionId))
  }
  function noteStarted(pending) {
    for (const promise of pending) {
      promise.then(async item => {
        const meta = item?.deliveryId ? (dispatchFailureMeta.get(item.deliveryId) ?? null) : null
        if (item?.deliveryId) dispatchFailureMeta.delete(item.deliveryId)
        dispatchFollowup.processResult(item, meta)
        if (!item?.ok || typeof item.sessionId !== 'string') return
        // A refused or uncertain delivery must not trigger another immediate attempt.
        if (item.deliveryStatus === 'rejected' || item.deliveryStatus === 'unknown') return
        // A fast round may already have settled before dispatch returns its session ID.
        if (item.seat === 'released') {
          const record = executionStore.list().find(entry => `${entry.repoKey}#${entry.number}` === item.issueKey)
          if (!disposed && gateOpen() && record && intakeStore?.getTakeover?.({ repoKey: record.repoKey, number: record.number })?.scope?.state !== 'cancelled' && hasUsableCompletedDelivery(record)) await recheckDependents([item.issueKey])
          runTick()
          return
        }
        managedSessions.add(item.sessionId)
        if (hasNative) settleManaged(item.sessionId)
      }).catch(() => {})
    }
  }
  // #135 automatic review-fix queue: one shared instance uses this service's
  // capacity accounting, lifecycle gate and managed-session settle observer.
  const reviewCanAct = spaceId => {
    if (!gateOpen()) return { allowed: false, paused: true, reason: 'hive-disabled' }
    if (settings?.paused()) return { allowed: false, paused: true, reason: 'capacity-paused' }
    const state = resolveSpaceLifecycle(spaceId)
    if (state !== null && state !== undefined && state !== 'active' && state !== 'remove-requested') return { allowed: false, paused: true, reason: 'space-' + state }
    return { allowed: true }
  }
  // The review service checks authorization before admission. Re-plan just
  // before acquisition too: session switching can yield to another dispatch.
  function reviewFixRoom(review) {
    const snap = capacityBackfill.snapshot()
    if (snap.paused || settings?.paused()) return { allowed: false, reason: 'capacity-paused' }
    if (snap.free <= 0) return { allowed: false, reason: 'capacity' }
    const plan = planCapacity({
      capacity: snap.capacity, held: currentHeldLeases(snap.reservations),
      candidates: [{ issueKey: review.issueKey, spaceId: review.spaceId, ready: true, dispatchable: true, resources: sources.resourcesOf(review) }],
    })
    if (plan.granted.length) return { allowed: true, slot: plan.granted[0].slot }
    return { allowed: false, reason: plan.skipped[0]?.reason === 'exclusive' ? 'resource-conflict' : 'capacity' }
  }
  const reviewAutoFix = reviewStore && typeof reviewStore.list === 'function'
    ? createReviewAutoFix({
        reviewStore,
        executionStore,
        intakeStore,
        nativeServices,
        canAct: reviewCanAct,
        capacity: reviewFixRoom,
        acquireSeat: ({ review, round }) => {
          if (!gateOpen()) return { granted: false, reason: 'hive-disabled', paused: true }
          if (settings?.paused()) return { granted: false, reason: 'capacity-paused', paused: true }
          const state = resolveSpaceLifecycle(review.spaceId)
          if (state !== null && state !== undefined && state !== 'active' && state !== 'remove-requested') return { granted: false, reason: 'space-' + state, paused: false }
          const room = reviewFixRoom(review)
          if (!room.allowed) return { granted: false, reason: room.reason, retryable: true }
          try {
            const acquired = executionStore.acquireSeat({
              space: { id: review.spaceId },
              intake: { repoKey: review.repoKey, number: review.number },
              slot: { ...room.slot, slotId: 'review-fix-' + review.id + '-' + round.round },
            })
            return { granted: true, seatId: acquired.seat?.id ?? null }
          } catch (error) {
            if (error?.code === 'SEAT_CONFLICT') return { granted: false, reason: 'seat-held', retryable: true }
            return { granted: false, reason: error?.code ?? 'seat-acquisition-failed' }
          }
        },
        onDelivered: ({ sessionId }) => {
          if (typeof sessionId !== 'string' || sessionId === '') return
          managedSessions.add(sessionId)
          if (hasNative) settleManaged(sessionId)
        },
        // #224 repair returns to A's branch in the shared session only after B's
        // safe handoff; otherwise a new session is opened for A.
        sessionReuse: ({ review, targetSessionId, execution, acquireSeat }) => prepareRepairReuse({
          review, reviewStore, executionId: execution.id, executionStore, sessionController: nativeServices()?.sessionController,
          workspaceRegistry: getSvc('workspaceRegistry'), agents: nativeServices()?.agents,
          workingDirectory: typeof ctx.get === 'function' ? ctx.get('workingDirectory') : ctx.workingDirectory,
          acquireSeat,
        }),
      })
    : null
  // #207 automatic re-review: same lifecycle gate and settle observation as the
  // automatic fix return; no seat is consumed for a reviewer briefing.
  const reviewAutoRereview = reviewStore && typeof reviewStore.list === 'function'
    ? createReviewAutoRereview({ reviewPool, reviewStore, executionStore, adjudicationStore, intakeStore, nativeServices, canAct: reviewCanAct, checkStageReady: config.reviewStageGate ?? null })
    : null
  // #215 incremental post-delivery repair backfill: same real capacity snapshot/plan, lifecycle
  // gate and settle observation. Queued repairs resume automatically when capacity frees or start
  // authorization is restored; never re-record failures or bypass planCapacity/intake/path gates.
  const postDeliveryRepairBackfill = deps.postDeliveryRepairStore && typeof deps.postDeliveryRepairStore.list === 'function'
    ? createPostDeliveryRepairBackfill({
        repairStore: deps.postDeliveryRepairStore,
        verifiedRepairClose: deps.verifiedRepairClose,
        executionStore,
        intakeStore,
        worktreeStore: deps.worktreeStore ?? null,
        startAuthorizationStore: deps.startAuthorizationStore ?? config.startAuthorizationStore ?? null,
        nativeServices,
        workingDirectory: getSvc('workingDirectory'),
        capacityBackfill,
        paused: () => settings?.paused() === true,
        canAct: reviewCanAct,
        onTrackSession: sessionId => { managedSessions.add(sessionId) },
        onDelivered: ({ sessionId }) => {
          if (typeof sessionId !== 'string' || sessionId === '') return
          managedSessions.add(sessionId)
          if (hasNative) settleManaged(sessionId)
        },
      })
    : null
  async function drainReviewQueue() {
    if (disposed || !gateOpen() || settings?.paused()) return
    if (reviewAutoFix) await reviewAutoFix.processQueue().catch(() => {})
    if (postDeliveryRepairBackfill) await postDeliveryRepairBackfill.processQueue().catch(() => {})
    if (reviewAutoRereview && !disposed && gateOpen() && !settings?.paused()) await reviewAutoRereview.processPending().catch(() => {})
  }

  function verifyNoWorktreeContext(record, intake) {
    try {
      const space = resolveSpaceOption(intake)
      if (!space || space.id !== record.spaceId || space.id !== intake.spaceId) return null
      if (!isNoWorktreeExecution(record)) return null
      if (intake.worktreeMode && intake.worktreeMode !== 'no-worktree') return null
      if (record.worktreeId !== null || record.worktreePath !== null || record.branch !== null || record.baseCommit !== null) return null
      const workspace = resolveNoWorktreeWorkspace({ space, intake, workspaceRegistry: getSvc('workspaceRegistry') })
      const recordedWsId = record.sessions?.at(-1)?.workspaceId ?? null
      if (recordedWsId && recordedWsId !== workspace.workspaceId) return null
      const execTarget = record.verificationTarget == null ? null : normalizeVerificationTarget(record.verificationTarget)
      const intakeTarget = intake.verificationTarget == null ? null : normalizeVerificationTarget(intake.verificationTarget)
      if (execTarget && intakeTarget) {
        assertTargetMatches(execTarget, intakeTarget)
        if (execTarget.environment !== null && intakeTarget.environment !== null
          && JSON.stringify(execTarget.environment) !== JSON.stringify(intakeTarget.environment)) return null
      }
      const candidateState = verifyCandidateStateForRecovery({
        record,
        intake,
        space,
        executionStore,
        stateDir: deps.stateDir ?? null,
        outputRoot: deps.candidateOutputRoot ?? null,
        repoWorkspacePath: workspace.workspacePath,
        artifactRoots: deps.artifactRoots ?? null,
        verifySignature: deps.verifyCandidateSignature ?? null,
        verifiedArtifactReceipts: deps.verifiedArtifactReceipts ?? null,
        execTarget,
        intakeTarget,
      })
      const auth = verifyStartAuthorization({ space, intake, intakeStore })
      if (!auth.ok) return null
      return {
        spaceId: space.id,
        workspaceId: workspace.workspaceId,
        workspacePath: workspace.workspacePath,
        workKind: record.workKind ?? null,
        targetKey: JSON.stringify(execTarget),
        intakeTargetKey: JSON.stringify(intakeTarget),
        candidateKey: candidateState?.candidateKey ?? null,
        candidateDigest: candidateState?.artifactDigest ?? null,
        candidateSignatureStatus: candidateState?.signatureStatus ?? null,
        candidateReuse: candidateState?.reuse ?? null,
        authKind: auth.kind,
        planId: auth.planId ?? null,
      }
    } catch {
      return null
    }
  }

  async function recoverMissingSession(record) {
    const intake = freshIntakeOf(record)
    const delivery = record.deliveries.at(-1)
    if (!intake || !delivery || delivery.sessionId !== record.sessionId || !['observed', 'accepted'].includes(delivery.status)
      || delivery.endKind || delivery.id !== record.seats.at(-1).deliveryId) return
    if (record.worktreeMode === 'no-worktree' && !isNoWorktreeExecution(record)) return
    const isNoWt = isNoWorktreeExecution(record)
    const initialNoWt = isNoWt ? verifyNoWorktreeContext(record, intake) : null
    if (isNoWt && !initialNoWt) return
    const head = isNoWt ? null : await readHead(record.worktreePath)
    const allowed = () => {
      const current = executionStore.getById(record.id)
      const fresh = freshIntakeOf(record)
      const baseAllowed = current && fresh && fresh.id === intake.id && current.spaceId === fresh.spaceId && current.spaceId === record.spaceId
        && gateOpen() && !disposed && !settings?.paused() && recordSpaceActive(record.spaceId)
        && !startStopReason(fresh) && !fresh.startIntent?.revoked && fresh.queue?.ready !== false
        && !executionGate(current).blocked && !current.registeredWait?.active && !authorizationStopBlocks(current)
        && fresh.bodyExcerpt === intake.bodyExcerpt
        && !reviewOfIssue(record.repoKey, record.number) && !waitingForFirstReview(current, head)
      if (!baseAllowed) return false
      if (isNoWt) {
        const liveNoWt = verifyNoWorktreeContext(current, fresh)
        return Boolean(liveNoWt
          && liveNoWt.spaceId === initialNoWt.spaceId
          && liveNoWt.workspaceId === initialNoWt.workspaceId
          && liveNoWt.workspacePath === initialNoWt.workspacePath
          && liveNoWt.workKind === initialNoWt.workKind
          && liveNoWt.targetKey === initialNoWt.targetKey
          && liveNoWt.intakeTargetKey === initialNoWt.intakeTargetKey
          && liveNoWt.candidateKey === initialNoWt.candidateKey
          && liveNoWt.candidateDigest === initialNoWt.candidateDigest
          && liveNoWt.candidateSignatureStatus === initialNoWt.candidateSignatureStatus
          && liveNoWt.candidateReuse === initialNoWt.candidateReuse
          && liveNoWt.authKind === initialNoWt.authKind
          && liveNoWt.planId === initialNoWt.planId)
      }
      return Boolean(head && current.worktreePath === record.worktreePath)
    }
    if (!allowed()) return
    const issue = await readResumeIssue(resolveSpaceOption(intake), intake, record)
    if (issue.state !== 'OPEN' || issue.bodyExcerpt !== intake.bodyExcerpt || !allowed()) return
    if (!isNoWt && await readHead(executionStore.getById(record.id)?.worktreePath) !== head) return
    const remaining = parseAcceptanceItems(issue.bodyExcerpt).filter(item => !item.done)
    if (!remaining.length) return
    await recoverIssueExecution({
      ...nativeServices(), repoKey: record.repoKey, number: record.number, action: 'reopen',
      executionStore, intakeStore, worktreeStore: deps.worktreeStore, iterationStore: deps.iterationStore,
      stateDir: deps.stateDir ?? null,
      outputRoot: deps.candidateOutputRoot ?? null,
      artifactRoots: deps.artifactRoots ?? null,
      verifySignature: deps.verifyCandidateSignature ?? null,
      verifiedArtifactReceipts: deps.verifiedArtifactReceipts ?? null,
      liveSessions: deps.liveSessions ?? getSvc('sessions') ?? null,
      permissionPresets: getSvc('permissionPresets') ?? null,
      setPermission: typeof deps.setPermission === 'function' ? deps.setPermission : null,
      workspaceRegistry: getSvc('workspaceRegistry'), resolveSpace: () => resolveSpaceOption(intake),
      messageChannel,
      modelForRole: deps.modelForRole && (({ role }) => deps.modelForRole({ role, spaceId: record.spaceId, repoKey: record.repoKey })),
      managed: { id: record.id, sessionId: record.sessionId, deliveryId: delivery.id, allowed,
        instruction: (isNoWt
          ? '原无工作树只读会话已丢失。请在绑定工作区只读核对已有现场与受验对象，仅补齐剩余验收：\n'
          : '原会话已丢失。保留工作树已有改动和验证成果，核对后只补齐剩余验收：\n') + remaining.map(item => item.text).join('\n') },
      onReconciled: id => managedSessions.add(id),
    })
  }

  // #267 host-wide cross-space exclusive resource coordination bound to real
  // production capacity, lifecycle, pause, authorization and owner gates.
  const resourceWakesInFlight = new Set()

  function findExecutionForResource(entry) {
    if (!entry?.issueKey || !entry?.sessionId || entry.ownerKind === 'participant') return null
    return executionStore.list().find(item => item.spaceId === entry.spaceId && item.issueKey === entry.issueKey && item.sessionId === entry.sessionId) ?? null
  }

  function findParticipantForResource(entry) {
    if (!entry?.issueKey || !entry?.sessionId || entry.ownerKind === 'execution') return null
    if (typeof participationStore?.getIssue !== 'function') return null
    const issue = participationStore.getIssue(entry.issueKey)
    if (!issue || issue.spaceId !== entry.spaceId || !Array.isArray(issue.assignments)) return null
    const matches = issue.assignments.filter(item =>
      item?.kind === 'participant'
      && item.sessionId === entry.sessionId
      && (!entry.assignmentId || item.assignmentId === entry.assignmentId))
    if (matches.length === 0) return null
    const assignment = matches.find(item => item.status === 'assigned')
      ?? matches.find(item => item.status !== 'cancelled')
      ?? matches[0]
    return { issue, assignment }
  }

  function checkResourceOwnerAndAuth(entry, { requireCapacity = true, batch = null } = {}) {
    if (disposed || !gateOpen()) return { allowed: false, reason: 'hive-disabled', blocking: true }
    if (settings?.paused() || capacityBackfill.paused) return { allowed: false, reason: 'paused', blocking: true }
    const space = typeof deps.store?.getSpace === 'function' ? deps.store.getSpace(entry.spaceId) : undefined
    if (space === null) return { allowed: false, reason: 'space-missing', blocking: false }
    const lifecycle = typeof resolveSpaceLifecycle === 'function' ? resolveSpaceLifecycle(entry.spaceId) : null
    if (lifecycle !== 'active') {
      return { allowed: false, reason: lifecycle ? 'space-' + lifecycle : 'space-unavailable', blocking: false }
    }
    const allIntakes = intakeStore.listTakeovers()
    const intake = allIntakes.find(item => item
      && item.spaceId === entry.spaceId
      && (item.repoKey + '#' + item.number) === entry.issueKey) ?? null
    if (!intake) return { allowed: false, reason: 'intake-missing', blocking: false }
    if (intake.takeover?.state && intake.takeover.state !== 'taken-over') {
      return { allowed: false, reason: 'intake-not-active', blocking: false }
    }
    const stop = startStopReason(intake)
    if (stop) return { allowed: false, reason: stop, blocking: false }
    if (intake.startIntent?.revoked === true) return { allowed: false, reason: 'authorization-revoked', blocking: false }
    if (typeof confirmationOf === 'function') {
      let hold = null
      try {
        hold = confirmationOf({
          entry: { key: entry.issueKey, spaceId: entry.spaceId, repoKey: intake.repoKey, number: intake.number },
          record: intake,
          records: allIntakes,
          executionStore,
          readOnly: true,
        })
      } catch {
        return { allowed: false, reason: 'plan-confirmation', blocking: false }
      }
      if (hold?.applicable === true && (hold.authorized !== true || hold.allowed !== true)) {
        return { allowed: false, reason: hold.reason ?? 'plan-confirmation', blocking: false }
      }
    }

    const execForIssue = executionStore.getByIssue(intake.repoKey, intake.number) ?? null
    if (execForIssue && execForIssue.spaceId !== entry.spaceId) {
      return { allowed: false, reason: 'space-mismatch', blocking: false }
    }

    let ownerKind = entry.ownerKind ?? null
    let partMatch = null
    if (!ownerKind) {
      if (findExecutionForResource(entry)) ownerKind = 'execution'
      else {
        partMatch = findParticipantForResource(entry)
        if (partMatch) ownerKind = 'participant'
        else if (execForIssue && execForIssue.sessionId !== entry.sessionId) return { allowed: false, reason: 'owner-changed', blocking: false }
        else return { allowed: false, reason: 'owner-missing', blocking: false }
      }
    }
    if (execForIssue?.boardStop?.status === 'requested') return { allowed: false, reason: 'board-stopped', blocking: false }
    if (execForIssue && authorizationStopBlocks(execForIssue)) return { allowed: false, reason: 'authorization-stopped', blocking: false }
    if (ownerKind === 'execution') {
      if (!execForIssue) return { allowed: false, reason: 'owner-missing', blocking: false }
      if (execForIssue.sessionId !== entry.sessionId) return { allowed: false, reason: 'owner-changed', blocking: false }
      if (execForIssue.manualGate?.active === true) return { allowed: false, reason: 'manual-held', blocking: false }
      if (execForIssue.autoResendBlocked === true) return { allowed: false, reason: 'blocked', blocking: false }
    } else {
      partMatch ??= findParticipantForResource(entry)
      if (!partMatch) return { allowed: false, reason: 'participant-missing', blocking: false }
      if (partMatch.assignment.status === 'cancelled') return { allowed: false, reason: 'participant-cancelled', blocking: false }
      if (partMatch.assignment.status !== 'assigned') return { allowed: false, reason: 'participant-unavailable', blocking: false }
      if (isExcludedSession(entry.sessionId)) return { allowed: false, reason: 'role-conflict', blocking: false }
      const svc = sessionsService ?? getSvc('sessions')
      const live = typeof svc?.get === 'function' ? svc.get(entry.sessionId) : null
      if (live && (live.archived === true || live.closed === true)) {
        return { allowed: false, reason: 'participant-session-unavailable', blocking: false }
      }
    }

    if (startAuthorization) {
      const alreadyStarted = Boolean(execForIssue?.deliveries?.some(d => d?.status === 'accepted' || d?.status === 'observed'))
        || Boolean(partMatch?.assignment?.delivery?.status === 'delivered')
      const decision = startAuthorization.peek(intake)
      if (decision?.effect === 'deny' || decision?.effect === 'confirm') {
        return { allowed: false, reason: decision.effect === 'deny' ? 'authorization-denied' : 'authorization-confirmation-required', blocking: false }
      }
      if (!alreadyStarted && decision?.effect !== 'allow') {
        return { allowed: false, reason: 'authorization-pending', blocking: false }
      }
    }

    if (!requireCapacity) return { allowed: true, ownerKind }

    // A settled executor needs a viable continuation before backfill may hold
    // any member of its request. Screen the same wait transition on a copy.
    if (batch && ownerKind === 'execution' && execForIssue.seats.at(-1)?.status === 'released') {
      const safeWait = resolvedExecutionResourceWait(execForIssue.safeWait, entry, new Date().toISOString())
      if (!safeWait || !releasesSeat(execForIssue) || recordHasUnknownDelivery(execForIssue)) {
        return { allowed: false, reason: 'resource-resume-unverified', blocking: false }
      }
      const candidate = { key: entry.issueKey, spaceId: entry.spaceId, repoKey: intake.repoKey, number: intake.number }
      let plan
      try {
        plan = resumeOf(candidate, intake, { ...execForIssue, safeWait }, { readOnly: true })
      } catch {
        return { allowed: false, reason: 'resource-resume-unverified', blocking: false }
      }
      if (plan?.action !== 'resume') {
        return { allowed: false, reason: plan?.state ?? 'resource-resume-unverified', blocking: false }
      }
    }

    const reservedNewSessions = batch?.reservedNewSessions ?? null
    const alreadyReservedInBatch = Boolean(reservedNewSessions?.has(entry.sessionId))
    const plannedCount = alreadyReservedInBatch ? 0 : (reservedNewSessions?.size ?? 0)
    const slotCheck = capacityService.checkSessionSlot({
      sessionId: entry.sessionId,
      issueKey: entry.issueKey,
      kind: 'participant',
      plannedCount,
    })
    if (!slotCheck.allowed) {
      return { allowed: false, reason: slotCheck.reason ?? 'waiting-capacity', blocking: true }
    }
    return { allowed: true, shared: alreadyReservedInBatch || slotCheck.shared === true, ownerKind }
  }

  function canGrantResourceWaiter(entry, batch = null) {
    return checkResourceOwnerAndAuth(entry, { requireCapacity: true, batch })
  }

  function markResourceWait(entry) {
    if (!entry?.requestId) return
    if (exclusiveResourceStore && !exclusiveResourceStore.isSessionWaitingOnly(entry.sessionId)) return
    const record = findExecutionForResource(entry)
    if (record && typeof executionStore.update === 'function') {
      if (record.safeWait && record.safeWait.kind !== RESOURCE_WAIT_KIND && !record.safeWait.consumedAt) return
      executionStore.update(record.id, next => {
        next.safeWait = {
          active: true,
          kind: RESOURCE_WAIT_KIND,
          requestId: entry.requestId,
          resourceIds: [...entry.resourceIds],
          condition: '等待独占资源 ' + entry.resourceIds.join(', '),
          sessionId: entry.sessionId,
          worktreePath: next.worktreePath ?? null,
          branch: next.branch ?? null,
          since: entry.enqueuedAt,
          resolvedAt: null,
          consumedAt: null,
        }
      })
      return
    }
    const partMatch = findParticipantForResource(entry)
    if (partMatch && typeof participationStore?.saveIssue === 'function') {
      const { issue, assignment } = partMatch
      assignment.waitState = 'waiting'
      assignment.resourceWait = {
        active: true,
        kind: RESOURCE_WAIT_KIND,
        requestId: entry.requestId,
        resourceIds: [...entry.resourceIds],
        condition: '等待独占资源 ' + entry.resourceIds.join(', '),
        sessionId: entry.sessionId,
        assignmentId: assignment.assignmentId,
        since: entry.enqueuedAt,
        resolvedAt: null,
        consumedAt: null,
      }
      issue.updatedAt = new Date().toISOString()
      participationStore.saveIssue(issue)
    }
  }

  function resolvedExecutionResourceWait(wait, entry, at, cancelled = false) {
    if (wait?.kind !== RESOURCE_WAIT_KIND) return null
    if (wait.requestId !== entry.requestId && (cancelled || wait.active !== true)) return null
    return {
      ...wait,
      ...(cancelled ? {} : { requestId: entry.requestId, resourceIds: [...entry.resourceIds], condition: '等待独占资源 ' + entry.resourceIds.join(', ') }),
      active: false,
      resolvedAt: cancelled ? null : at,
      consumedAt: cancelled ? at : null,
      ...(cancelled ? { cancelledAt: at } : {}),
    }
  }

  function resolveResourceWait(entry, { cancelled = false } = {}) {
    if (!entry?.requestId) return
    const at = new Date().toISOString()
    const record = findExecutionForResource(entry)
    if (record && typeof executionStore.update === 'function') {
      const safeWait = resolvedExecutionResourceWait(record.safeWait, entry, at, cancelled)
      if (safeWait) executionStore.update(record.id, next => { next.safeWait = safeWait })
      return
    }
    const partMatch = findParticipantForResource(entry)
    if (partMatch && typeof participationStore?.saveIssue === 'function') {
      const { issue, assignment } = partMatch
      if (cancelled) {
        if (!exclusiveResourceStore?.isSessionWaitingOnly?.(entry.sessionId)) delete assignment.waitState
        if (assignment.resourceWait?.requestId === entry.requestId) {
          assignment.resourceWait = { ...assignment.resourceWait, active: false, resolvedAt: null, consumedAt: at, cancelledAt: at }
        }
      } else {
        delete assignment.waitState
        assignment.resourceWait = {
          ...(assignment.resourceWait?.requestId === entry.requestId ? assignment.resourceWait : {
            kind: RESOURCE_WAIT_KIND,
            requestId: entry.requestId,
            resourceIds: [...entry.resourceIds],
            condition: '等待独占资源 ' + entry.resourceIds.join(', '),
            sessionId: entry.sessionId,
            assignmentId: assignment.assignmentId,
            since: entry.enqueuedAt,
          }),
          active: false,
          resolvedAt: at,
          consumedAt: null,
        }
      }
      issue.updatedAt = at
      participationStore.saveIssue(issue)
    }
  }

  function probeResourceWakeReceipt(sessionId, requestId) {
    return findRequestEvidence({
      liveSession: (sessionsService ?? getSvc('sessions'))?.get?.(sessionId),
      sessionController: nativeServices()?.sessionController,
      sessionId, requestId, signal: AbortSignal.timeout(5000),
    })
  }

  function saveParticipantWakeReceipt(entry, wakeRequestId, receipt, { consume = false } = {}) {
    if (typeof participationStore?.saveIssue !== 'function') return
    const partMatch = findParticipantForResource(entry)
    if (!partMatch) return
    const { issue, assignment } = partMatch
    if (!assignment.resourceWakeReceipts || typeof assignment.resourceWakeReceipts !== 'object') {
      assignment.resourceWakeReceipts = {}
    }
    assignment.resourceWakeReceipts[wakeRequestId] = receipt
    if (consume && assignment.resourceWait?.requestId === entry.requestId) {
      assignment.resourceWait = {
        ...assignment.resourceWait,
        active: false,
        consumedAt: receipt.deliveredAt ?? new Date().toISOString(),
        consumedDeliveryId: wakeRequestId,
      }
    }
    issue.updatedAt = new Date().toISOString()
    participationStore.saveIssue(issue)
  }

  async function wakeParticipantForResource(entry) {
    const partMatch = findParticipantForResource(entry)
    if (!partMatch) return { ok: false, skipped: true, reason: 'not-participant' }
    const wakeRequestId = 'hive-resource-' + entry.requestId
    if (resourceWakesInFlight.has(wakeRequestId)) {
      return { ok: true, duplicate: true, status: 'in-flight', requestId: wakeRequestId, sessionId: entry.sessionId }
    }
    const existing = partMatch.assignment.resourceWakeReceipts?.[wakeRequestId] ?? null
    if (existing?.status === 'delivered') {
      if (partMatch.assignment.resourceWait?.requestId === entry.requestId && !partMatch.assignment.resourceWait.consumedAt) {
        saveParticipantWakeReceipt(entry, wakeRequestId, existing, { consume: true })
      }
      return { ok: true, duplicate: true, status: 'delivered', requestId: wakeRequestId, sessionId: entry.sessionId }
    }
    if (existing?.status === 'requested' || existing?.status === 'unknown') {
      const probed = await probeResourceWakeReceipt(entry.sessionId, wakeRequestId)
      if (probed.found) {
        const at = new Date().toISOString()
        saveParticipantWakeReceipt(entry, wakeRequestId, {
          ...existing,
          status: 'delivered',
          deliveredAt: at,
          confirmedBy: probed.source,
          userSeq: probed.userSeq,
          error: null,
        }, { consume: true })
        return { ok: true, duplicate: true, status: 'delivered', confirmedBy: probed.source, requestId: wakeRequestId, sessionId: entry.sessionId }
      }
      return { ok: false, duplicate: true, status: existing.status, requestId: wakeRequestId, sessionId: entry.sessionId }
    }
    if (existing?.status === 'rejected') {
      return { ok: false, duplicate: true, status: 'rejected', requestId: wakeRequestId, sessionId: entry.sessionId }
    }
    if (partMatch.assignment.resourceWait?.requestId === entry.requestId && partMatch.assignment.resourceWait?.consumedAt) {
      return { ok: true, duplicate: true, status: 'delivered', requestId: wakeRequestId, sessionId: entry.sessionId }
    }

    const heldNow = exclusiveResourceStore?.getRequest?.(entry.requestId) ?? null
    if (!heldNow || heldNow.status !== 'held' || heldNow.spaceId !== entry.spaceId || heldNow.issueKey !== entry.issueKey || heldNow.sessionId !== entry.sessionId) {
      return { ok: false, skipped: true, reason: 'resource-no-longer-held', requestId: wakeRequestId, sessionId: entry.sessionId }
    }
    const gate = checkResourceOwnerAndAuth(heldNow, { requireCapacity: false })
    if (!gate.allowed) {
      return { ok: false, skipped: true, reason: gate.reason, requestId: wakeRequestId, sessionId: entry.sessionId }
    }
    const slot = capacityService.checkSessionSlot({ sessionId: entry.sessionId, issueKey: entry.issueKey })
    if (!slot.allowed || slot.occupied > slot.limit) {
      return { ok: false, skipped: true, reason: slot.reason ?? 'waiting-capacity', requestId: wakeRequestId, sessionId: entry.sessionId }
    }
    const n = nativeServices()
    if (typeof n?.sessionController?.prompt !== 'function') {
      return { ok: false, skipped: true, reason: 'prompt-unavailable', requestId: wakeRequestId, sessionId: entry.sessionId }
    }

    const requestedAt = new Date().toISOString()
    const baseReceipt = {
      requestId: wakeRequestId,
      resourceRequestId: heldNow.requestId,
      resourceIds: [...heldNow.resourceIds],
      status: 'requested',
      requestedAt,
      deliveredAt: null,
      confirmedBy: null,
      userSeq: null,
      error: null,
    }
    resourceWakesInFlight.add(wakeRequestId)
    try {
      saveParticipantWakeReceipt(heldNow, wakeRequestId, baseReceipt)
      const release = JSON.stringify({ action: 'release', requestId: heldNow.requestId })
      const text = '[ghost-hive-resource-wake] 独占资源已就绪：' + heldNow.resourceIds.join(', ')
        + '（工单 ' + heldNow.issueKey + '，参与分配 ' + partMatch.assignment.assignmentId
        + '）。请保留应用数据并完成本人负责的验证步骤，完成后调用 hive_exclusive_resource(' + release + ') 归还。'
      let response
      let error = null
      try {
        response = await n.sessionController.prompt(
          { requestId: wakeRequestId, sessionId: heldNow.sessionId, mode: 'queue', content: [{ type: 'text', text }] },
          AbortSignal.timeout(5000),
        )
      } catch (failure) {
        error = String(failure?.message ?? failure).slice(0, 300)
      }
      const evidence = response?.accepted === undefined ? await probeResourceWakeReceipt(heldNow.sessionId, wakeRequestId) : null
      const delivered = response?.accepted === true || evidence?.found === true
      const status = delivered ? 'delivered' : response?.accepted === false ? 'rejected' : 'unknown'
      const receipt = { ...baseReceipt, status,
        deliveredAt: delivered ? new Date().toISOString() : null,
        confirmedBy: response?.accepted === true ? 'prompt-accepted' : evidence?.source ?? null,
        userSeq: response?.userSeq ?? evidence?.userSeq ?? null,
        error: delivered ? null : error ?? '原生唤醒未确认：' + status,
      }
      saveParticipantWakeReceipt(heldNow, wakeRequestId, receipt, { consume: delivered })
      return { ok: delivered, duplicate: false, status, requestId: wakeRequestId, sessionId: heldNow.sessionId }
    } finally {
      resourceWakesInFlight.delete(wakeRequestId)
    }
  }

  async function wakePendingResourceParticipants(grantedEntries = []) {
    if (!exclusiveResourceStore || !participationStore) return []
    const byRequestId = new Map()
    for (const entry of Array.isArray(grantedEntries) ? grantedEntries : []) {
      if (!entry?.requestId) continue
      if (entry.ownerKind === 'participant' || (entry.ownerKind !== 'execution' && !findExecutionForResource(entry) && findParticipantForResource(entry))) {
        byRequestId.set(entry.requestId, entry)
      }
    }
    for (const entry of exclusiveResourceStore.listActive()) {
      if (entry.status !== 'held' || byRequestId.has(entry.requestId)) continue
      const partMatch = findParticipantForResource(entry)
      if (!partMatch) continue
      const wait = partMatch.assignment.resourceWait
      if (wait?.requestId === entry.requestId && wait.resolvedAt && !wait.consumedAt) {
        byRequestId.set(entry.requestId, entry)
      }
    }
    const outcomes = []
    for (const entry of byRequestId.values()) {
      if (disposed || !gateOpen() || settings?.paused() || capacityBackfill.paused) break
      outcomes.push({ ...await wakeParticipantForResource(entry), spaceId: entry.spaceId })
    }
    return outcomes
  }

  function grantEligibleResourceWaiters() {
    if (!exclusiveResourceStore) return { granted: [], skipped: [] }
    if (disposed || !gateOpen() || settings?.paused() || capacityBackfill.paused) {
      return { granted: [], skipped: [{ reason: disposed || !gateOpen() ? 'hive-disabled' : 'paused' }] }
    }
    const result = exclusiveResourceStore.backfill({ canGrant: canGrantResourceWaiter })
    for (const granted of result.granted) resolveResourceWait(granted)
    return result
  }

  async function runResourceBackfill() {
    await precheckCandidates({ onlyDirty: true })
    const result = grantEligibleResourceWaiters()
    let participantWakes = []
    let wake = null
    if (gateOpen() && !disposed && !settings?.paused() && !capacityBackfill.paused) {
      const tick = result.granted.length > 0 ? runTick() : null
      participantWakes = await wakePendingResourceParticipants(result.granted)
      if (tick) {
        const { pending, ...summary } = tick
        wake = { ...summary, results: await Promise.all(pending) }
      }
    }
    return { ...result, participantWakes, wake }
  }

  async function reconcileHeldResources({ resourceId = null, resourceIds = null, requestId = null, spaceId = null, backfill = true, confirmManualEnded = false, confirmedBy = null } = {}) {
    if (!exclusiveResourceStore) return { checked: 0, reclaimed: [], kept: [], blocked: [], backfilled: [], skipped: [] }
    if (disposed || !gateOpen()) {
      return { checked: 0, reclaimed: [], kept: [], blocked: [], backfilled: [], skipped: [{ reason: 'hive-disabled' }] }
    }
    const pausedBefore = Boolean(settings?.paused() || capacityBackfill.paused)
    if (!backfill && pausedBefore) {
      return { checked: 0, reclaimed: [], kept: [], blocked: [], backfilled: [], skipped: [{ reason: 'paused' }] }
    }
    const hasSingle = resourceId !== null && resourceId !== undefined && String(resourceId).trim() !== ''
    const hasGroup = resourceIds !== undefined && resourceIds !== null
    if (hasSingle && hasGroup) {
      throw new ExclusiveResourceError('RESOURCE_ID_INVALID', '请勿同时提供 resourceId 和 resourceIds。')
    }
    const normId = hasSingle ? normalizeResourceId(resourceId) : null
    const normIds = hasGroup ? normalizeResourceIds(resourceIds) : null
    const hasHeld = exclusiveResourceStore.listActive().some(entry => entry.status === 'held')
    const mustValidateConfirm = confirmManualEnded === true
    if (!hasHeld && !backfill && !mustValidateConfirm) return { checked: 0, reclaimed: [], kept: [], blocked: [], backfilled: [], skipped: [] }
    const canCommit = () => !disposed && gateOpen() && (backfill ? true : !settings?.paused() && !capacityBackfill.paused)
    const report = (hasHeld || mustValidateConfirm) ? await reconcileExclusiveResourceHolds({
      store: exclusiveResourceStore,
      native: nativeServices(),
      resourceId: normId,
      resourceIds: normIds,
      requestId: typeof requestId === 'string' && requestId.trim() !== '' ? requestId.trim() : null,
      spaceId: typeof spaceId === 'string' && spaceId.trim() !== '' ? spaceId.trim() : null,
      confirmManualEnded: confirmManualEnded === true,
      confirmedBy: typeof confirmedBy === 'string' && confirmedBy.trim() !== '' ? confirmedBy.trim() : null,
      canCommit,
      onReclaimed: entry => resolveResourceWait(entry, { cancelled: true }),
    }) : { checked: 0, reclaimed: [], kept: [], blocked: [] }
    if (!backfill) {
      return { ...report, backfilled: [], skipped: [] }
    }
    const pausedAfter = Boolean(settings?.paused() || capacityBackfill.paused)
    if (pausedAfter || disposed || !gateOpen()) {
      return { ...report, backfilled: [], skipped: [{ reason: pausedAfter ? 'paused' : 'hive-disabled' }] }
    }
    const bf = await runResourceBackfill()
    return {
      ...report,
      backfilled: bf.granted,
      skipped: bf.skipped,
      ...(bf.participantWakes?.length ? { participantWakes: bf.participantWakes } : {}),
      ...(bf.wake ? { wake: bf.wake } : {}),
    }
  }

  const capacityService = {
    backfill: capacityBackfill,
    isPaused() {
      return isPausedFlag()
    },
    invalidateIssue(repoKey, issueNumber, opts) {
      return precheckCache.invalidateIssue(repoKey, issueNumber, opts)
    },
    invalidateSpace(spaceId, opts) {
      return precheckCache.invalidateSpace(spaceId, opts)
    },
    invalidateAll(opts) {
      return precheckCache.invalidateAll(opts)
    },
    precheckCandidates(opts) {
      return precheckCandidates(opts)
    },
    onRepositoryReady(spaceId, repoKey) {
      if (disposed || !gateOpen() || settings?.paused() || capacityBackfill.paused) return
      for (const record of intakeStore.listTakeovers()) {
        if (record.spaceId !== spaceId || record.repoKey !== repoKey) continue
        const failure = preparationFailure(record, executionStore.getByIssue(repoKey, record.number))
        if (failure && deps.ownerAsync?.canRetryFetch(record, failure)) return scheduleStartAuthorizationNudge()
      }
    },
    async retryPreparation(issueKey) {
      if (!issueKey || disposed || !gateOpen() || settings?.paused() || capacityBackfill.paused) return 'paused'
      const { pending } = capacityBackfill.start({ preparationIssue: issueKey })
      if (!pending.length) return 'held'
      noteStarted(pending)
      const [result] = await Promise.all(pending)
      if (result.ok && result.sessionId && ['accepted', 'observed'].includes(result.deliveryStatus)) return 'sent'
      return 'unconfirmed'
    },
    canContinueHandover(record, verifiedRepair = false) {
      if (disposed || !gateOpen() || settings.paused() || startStopReason(record, verifiedRepair) || record.startIntent?.revoked) return false
      if (!handoffOf(record)) return record.startIntent?.requested === true
      const check = confirmationOf?.({ record, records: intakeStore.listTakeovers() })
      return startAuthorizationOf(record) && check?.allowed === true && check.authorized === true
    },
    messageChannel,
    reviewAutoFix,
    reviewAutoRereview,
    postDeliveryRepairBackfill,
    // Called only by the user-owned /hive-start-auth command handler. Never a model-visible tool.
    notifyStartAuthorizationChanged() {
      const stopScheduled = scheduleStartAuthorizationStop()
      const nudgeScheduled = scheduleStartAuthorizationNudge()
      return stopScheduled || nudgeScheduled
    },
    start() {
      if (!gateOpen() || isPausedFlag() || disposed) return runTick()
      // Explicit starts can follow external commits without a watcher (embedded hosts).
      const start = () => precheckCandidates({ force: true }).then(() => runTick())
      return reviewAutoFix || reviewAutoRereview ? drainReviewQueue().then(start) : start()
    },
    /** One-shot restart recovery for the production entry: verify missed
     * completions and refill only active, already-authorized ready work. It is
     * never a resume command, periodic poll or a way to lift a stopped gate. */
    recoverOnStartup() {
      if (startupPromise) return startupPromise
      if (disposed) return Promise.resolve({ skipped: [{ reason: 'disposed' }], results: [] })
      if (!gateOpen()) {
        block('capacity-startup')
        startupPromise = Promise.resolve({ skipped: [{ reason: 'hive-disabled' }], results: [] })
        return startupPromise
      }
      startupPromise = (async () => {
        try {
          if (disposed || !gateOpen()) return { skipped: [{ reason: disposed ? 'disposed' : 'hive-disabled' }], results: [] }
          // First verify completions whose seats were already released before the
          // restart; then sync held rounds, each of which rechecks only when it
          // turns out to have a usable completion. Avoid a redundant second pass.
          if (!settings?.paused()) await recheckDependents()
          if (disposed || !gateOpen()) return { skipped: [{ reason: disposed ? 'disposed' : 'hive-disabled' }], results: [] }
          if (!settings?.paused()) await recoverHeldExecutions()
          if (!settings?.paused() && exclusiveResourceStore) await reconcileHeldResources({ backfill: false })
          await drainReviewQueue()
          if (disposed) return { skipped: [{ reason: 'disposed' }], results: [] }
          if (!settings?.paused?.()) await continueExpansions()
          if (disposed) return { skipped: [{ reason: 'disposed' }], results: [] }
          await precheckCandidates({ onlyDirty: true })
          const resBackfill = grantEligibleResourceWaiters()
          const { pending, ...summary } = runTick()
          await wakePendingResourceParticipants(resBackfill.granted)
          const results = await Promise.all(pending)
          return { ...summary, results }
        } catch (error) {
          return { skipped: [], results: [], error: error?.message ?? String(error) }
        }
      })()
      return startupPromise
    },
    async resumeManaged(recoverMissing = deps.recoverMissing ?? recoverMissingSession, collectEvidence) {
      const active = () => gateOpen() && !disposed && !settings?.paused()
      if (!active()) return
      interrupted.clear()
      for (let record of executionStore.list()) {
        if (!active()) return
        try {
          if (!record.sessionId || !recordSpaceActive(record.spaceId)) continue
          const held = record.seats.at(-1)?.status === 'held'
          if (collectEvidence) {
            try {
              await collectEvidence(record, live => {
                const intake = freshIntakeOf(live)
                return active() && recordSpaceActive(live.spaceId) && !startStopReason(intake)
                  && !intake.startIntent?.revoked && !authorizationStopBlocks(live) && !live.manualGate?.active
                  && !live.registeredWait?.active && live.boardStop?.status !== 'requested'
              }, async sessionId => !nativeDispatchBlock(await nativeServices().sessionController.state(
                { sessionId }, AbortSignal.timeout(5000))))
            } catch { /* Evidence gaps never block independent reconciliation. */ }
          }
          if (!held && latestDeliveredRound(record)?.endKind !== 'interrupted') continue
          const native = nativeServices()
          if (held) {
            if (!active()) return
            managedSessions.add(record.sessionId)
            const result = await reconcileIssueExecution({ ...native, executionStore, repoKey: record.repoKey,
              number: record.number, cancelOpenTurn: false, workspaceRegistry: getSvc('workspaceRegistry'), intakeStore, resolveSpace: resolveSpaceOption })
            record = result.record
            if (result.classification.state === 'session-unrecoverable' && result.session.listReadable && !result.session.row && active()) {
              const intake = freshIntakeOf(record)
              if (!startStopReason(intake) && !intake.startIntent?.revoked && !authorizationStopBlocks(record)
                && !record.registeredWait?.active && recordSpaceActive(record.spaceId)) await recoverMissing?.(record)
            }
            if (result.syncError || record.seats.at(-1)?.status !== 'released') continue
          }
          const delivery = record.deliveries.at(-1)
          if (delivery?.endKind !== 'interrupted' || delivery.id !== record.seats.at(-1)?.deliveryId || authorizationStopBlocks(record)) continue
          const signal = AbortSignal.timeout(5000)
          const events = await readSessionEvents(native.sessionController, record.sessionId, signal, { strict: true })
          const state = await native.sessionController.state({ sessionId: record.sessionId }, signal)
          if (nativeDispatchBlock(state) || !matchesInterruption(record, events) || !active()) continue
          const current = executionStore.getByIssue(record.repoKey, record.number)
          const intake = freshIntakeOf(current)
          if (current?.id !== record.id || current.sessionId !== record.sessionId || current.seats.at(-1)?.status !== 'released'
            || current.deliveries.at(-1)?.id !== delivery.id || startStopReason(intake) || intake.startIntent?.revoked
            || !recordSpaceActive(current.spaceId) || authorizationStopBlocks(current)) continue
          // Older builds folded an interrupted Hive turn into a manual stop. Replay the
          // complete native history only for a gate written after this exact turn.
          const gate = current.manualGate
          if (gate?.active) {
            if (current.boardStop || gate.reason !== 'stopped' || !(Date.parse(gate.updatedAt) >= Date.parse(delivery.endedAt))) continue
            const turns = summarizeUserTurns(events, current.deliveries.map(item => item.id), {
              extraAutomaticIds: boardContinueAutomaticIds(current), humanEvents: native.userEvents?.(events, current.sessionId, current.spaceId),
            })
            const replay = planManualGate({ turns }).gate
            if (replay?.active !== false || turns.at(-1)?.userSeq !== delivery.userSeq || replay.untilSeq !== gate.untilSeq) continue
            executionStore.update(current.id, next => { next.manualGate = replay })
          }
          interrupted.set(record.id, delivery.id)
        } catch { /* Unverifiable work stays local to this issue. */ }
      }
      if (active()) return capacityService.tick()
    },
    async tick() {
      activeTickCount += 1
      try {
        // Only yield for an already-recorded stop; ordinary authorization ticks keep
        // their original synchronous reservation order.
        if (stopController && stopController.status().some(stop => stop.stopped !== true)) {
          try { await stopController.requestStops() } catch { /* never claim a stop without receipts */ }
        }
        if (gateOpen() && !disposed && !settings?.paused()) await recoverHeldExecutions()
        if (gateOpen() && !disposed && !settings?.paused() && exclusiveResourceStore) await reconcileHeldResources({ backfill: false })
        if (gateOpen() && !disposed && !settings?.paused?.()) await continueExpansions()
        // Explicit tick is also the post-restart recovery entry: persisted usable
        // completions re-check only their planned dependents before backfill.
        if (gateOpen() && !disposed && !settings?.paused()) await recheckDependents()
        if (gateOpen() && !disposed && !settings?.paused() && readIssuePlanOf) await refreshPlanSnapshots()
        if (startAuthorization) await preflightStartAuthorization()
        await drainReviewQueue()
        await precheckCandidates({ onlyDirty: true })
        const resBackfill = grantEligibleResourceWaiters()
        const { pending, ...summary } = runTick()
        await wakePendingResourceParticipants(resBackfill.granted)
        const results = await Promise.all(pending)
        // A fast-released round can schedule a revision refresh from noteStarted;
        // let it quiesce so a caller's following tick sees settled decisions.
        await settleAuthorizationRefresh()
        return { ...summary, results }
      } finally {
        activeTickCount -= 1
        if (!activeTickCount && deferredPrecheck) { deferredPrecheck = false; schedulePrecheckTick() }
      }
    },
    /** #209: targeted answer continuation; never grants an unrelated waiting ticket. */
    async continueAnswer(decisionId) {
      if (typeof decisionId !== 'string' || decisionId === '') return { granted: [], results: [], handled: false }
      if (!gateOpen()) { block('capacity-answer'); return { granted: [], results: [], skipped: [{ reason: 'hive-disabled' }], handled: true } }
      const { pending, ...summary } = capacityBackfill.start({ answerOnlyDecisionId: decisionId })
      noteStarted(pending)
      if (!settings?.paused() && !capacityBackfill.paused && gateOpen() && !disposed) {
        dispatchFollowup.processSkipped(summary.skipped)
      }
      const results = await Promise.all(pending)
      return { ...summary, results, handled: true }
    },
    /** Called by the real store mutation hooks after a committed intake write. */
    notifyIntakeMutation(target = null) {
      if (disposed || !gateOpen() || expansionRunning) return
      if (intakeStore.listTakeovers().some(record => record?.plan?.expansionCheckpoint?.phase === 'running')) return
      // A confirmation changes eligibility, not Git facts for unrelated work.
      for (const item of Array.isArray(target) ? target : [target]) {
        if (!item?.repoKey || !Number.isSafeInteger(item.number)) continue
        precheckCache.invalidateIssue(item.repoKey, item.number, { spaceId: item.spaceId ?? null, reason: 'intake-mutation', refresh: false })
      }
      queueMicrotask(() => {
        if (disposed || !gateOpen()) return
        if (settings?.paused?.()) return
        if (pendingExpansions().length > 0) scheduleExpansion(expansionBackoff)
        // Refill from the last committed checkpoint even while later batches wait.
        runTick()
      })
    },
    async syncIssue(repoKey, issueNumber) {
      const outcome = await syncManagedIssue(repoKey, issueNumber)
      if (outcome.released) {
        const record = executionStore.getByIssue(repoKey, issueNumber)
        if (record?.sessionId) managedSessions.add(record.sessionId)
      }
      return outcome
    },
    async refreshIssuePlan(repoKey, issueNumber) {
      if (!readIssuePlanOf || !gateOpen() || disposed || settings?.paused()) return null
      const record = executionStore.getByIssue(repoKey, issueNumber)
      if (!record) return null
      const intake = intakeStore.listTakeovers().find(item => item.spaceId === record.spaceId && item.repoKey === record.repoKey && item.number === record.number)
      if (!intake) return null
      return refreshPlanFor(record, intake)
    },
    // Exposed for tests/observability: which native sessions this run is managing.
    managedSessions,
    authorizationStops() { return stopController ? stopController.status() : [] },
    async reconcileAuthorizationStops() { return stopController ? stopController.requestStops() : null },
    // T44b capacity controls (settings store wired only in the production
    // entry). Raising the available limit or resuming fills empty seats on the
    // spot; lowering, pausing or clearing an override never dispatches and
    // never interrupts the seats already held.
    settings() {
      if (!settings) return null
      // Waiting/backfill evidence for the settings page (Q72): a dry plan
      // over the shared authorized ready queue — no reservations, no dispatch.
      let queue = null
      try { queue = capacityBackfill.preview() } catch { queue = null }
      return settingsSnapshot({ queue })
    },
    async setDefaultCapacity(value) {
      if (!settings) throw new Error('容量设置未接入。')
      const before = settings.configuredCapacity()
      settings.setDefaultCapacity(value)
      pushSettingsToBackfill()
      const after = settings.configuredCapacity()
      if (!settings.paused() && after > before) {
        await drainReviewQueue()
        if (startAuthorization) await preflightStartAuthorization()
        await precheckCandidates({ onlyDirty: true })
        const resBackfill = grantEligibleResourceWaiters()
        const { pending, ...summary } = runTick()
        await wakePendingResourceParticipants(resBackfill.granted)
        const results = await Promise.all(pending)
        return settingsSnapshot({ granted: summary.granted, results })
      }
      return settingsSnapshot()
    },
    async setOverrideCapacity(value) {
      if (!settings) throw new Error('容量设置未接入。')
      const before = settings.configuredCapacity()
      settings.setOverrideCapacity(value)
      pushSettingsToBackfill()
      const after = settings.configuredCapacity()
      if (!settings.paused() && after > before) {
        await drainReviewQueue()
        if (startAuthorization) await preflightStartAuthorization()
        await precheckCandidates({ onlyDirty: true })
        const resBackfill = grantEligibleResourceWaiters()
        const { pending, ...summary } = runTick()
        await wakePendingResourceParticipants(resBackfill.granted)
        const results = await Promise.all(pending)
        return settingsSnapshot({ granted: summary.granted, results })
      }
      return settingsSnapshot()
    },
    async setDefaultReviewCapacity(value) {
      if (!settings || !reviewPool) throw new Error('审查容量设置未接入。')
      settings.setDefaultReviewCapacity(value)
      pushSettingsToBackfill()
      reviewPool.retryDeferred?.({ autoOnly: true })
      const result = await reviewPool.tick()
      return settingsSnapshot({ reviewStarted: result.started })
    },
    async setReviewOverrideCapacity(value) {
      if (!settings || !reviewPool) throw new Error('审查容量设置未接入。')
      settings.setReviewOverrideCapacity(value)
      pushSettingsToBackfill()
      reviewPool.retryDeferred?.({ autoOnly: true })
      const result = await reviewPool.tick()
      return settingsSnapshot({ reviewStarted: result.started })
    },
    pause() {
      if (!settings) throw new Error('容量设置未接入。')
      settings.setPaused(true)
      clearExpansionTimer()
      pushSettingsToBackfill()
      return settingsSnapshot()
    },
    async resume() {
      if (!settings) throw new Error('容量设置未接入。')
      // Idempotent: a stale button click or duplicate request must not run a
      // new tick while the entry is already active.
      if (!settings.paused()) return settingsSnapshot()
      settings.setPaused(false)
      pushSettingsToBackfill()
      // Reconcile completions missed while restart recovery was paused.
      if (!disposed && gateOpen()) await recoverHeldExecutions()
      if (!disposed && gateOpen() && !settings.paused() && exclusiveResourceStore) await reconcileHeldResources({ backfill: false })
      if (!disposed && gateOpen() && !settings.paused()) await recheckDependents()
      if (!disposed && gateOpen() && !settings.paused() && readIssuePlanOf) await refreshPlanSnapshots()
      await drainReviewQueue()
      if (gateOpen() && !disposed && !settings?.paused?.()) await continueExpansions()
      // Resume backfills immediately, but only up to the configured limit:
      // planCapacity grants nothing while occupancy is at or above the cap.
      if (startAuthorization) await preflightStartAuthorization()
      await precheckCandidates({ force: true })
      const resBackfill = grantEligibleResourceWaiters()
      const { pending, ...summary } = runTick()
      await wakePendingResourceParticipants(resBackfill.granted)
      const results = await Promise.all(pending)
      if (reviewPool) {
        reviewPool.retryDeferred?.({ autoOnly: true })
        await reviewPool.tick()
      }
      return settingsSnapshot({ granted: summary.granted, results })
    },
    hasActiveExecutionSlot(record) {
      if (!record || record.seats?.at(-1)?.status !== 'held') return false
      return heldFromExecutions([record], { participations: [], isSessionWaiting, isExcludedSession }).length > 0
    },
    checkSessionSlot({ sessionId = null, kind = 'participant', leadSessionId = null, summaryOwnerSessionId = null, issueKey = null, slot = null, plannedCount = 0 } = {}) {
      if (!gateOpen() || settings?.paused() || capacityBackfill.paused) {
        return { allowed: false, reason: 'paused', message: 'Hive 调度已暂停，暂不派发参与会话。' }
      }
      const snap = capacityBackfill.snapshot()
      const reservations = (slot?.status === 'granted' && issueKey && slot.issueKey === issueKey)
        ? snap.reservations.filter(item => item?.issueKey !== issueKey)
        : snap.reservations
      const unique = uniqueHeldLeases(currentHeldLeases(reservations))
      const occupied = unique.size
      const limit = settings ? settings.effectiveCapacity() : capacityBackfill.capacity
      if (kind === 'temporary_helper') {
        const ownerId = summaryOwnerSessionId || leadSessionId || null
        const ownerLease = ownerId ? unique.get('session:' + ownerId) : null
        // Temporary helpers do not acquire their own seat or enter prompt delivery;
        // they require a real active execution/participant seat held by their owner.
        if (ownerLease && (ownerLease.kind === 'execution' || ownerLease.kind === 'participant')) {
          return { allowed: true, shared: true, ownerSessionId: ownerId, occupied, limit }
        }
        return {
          allowed: false,
          reason: 'waiting-capacity',
          message: '临时代理所属主责会话无真实活跃执行席位（当前 ' + occupied + '/' + limit + '），拒绝凭空位放行。',
          occupied,
          limit,
        }
      }
      if (sessionId && isExcludedSession(sessionId)) {
        return { allowed: true, shared: true, occupied, limit }
      }
      if (sessionId && unique.has('session:' + sessionId)) {
        return { allowed: true, shared: true, occupied, limit }
      }
      const extra = Number.isSafeInteger(plannedCount) && plannedCount > 0 ? plannedCount : 0
      if (occupied + extra >= limit) {
        return {
          allowed: false,
          reason: 'waiting-capacity',
          message: '活跃执行会话名额已满（' + (occupied + extra) + '/' + limit + '），暂不派发新参与会话。',
          occupied,
          limit,
        }
      }
      return { allowed: true, shared: false, occupied, limit }
    },
    notifyParticipationMutation() {
      if (disposed || !gateOpen() || settings?.paused() || capacityBackfill.paused) return null
      const resBackfill = grantEligibleResourceWaiters()
      if (resBackfill.granted.length > 0) wakePendingResourceParticipants(resBackfill.granted).catch(() => {})
      return runTick()
    },
    resources: exclusiveResourceStore ? {
      request(args = {}) {
        const result = exclusiveResourceStore.request({
          ...args,
          canGrantNow: candidate => canGrantResourceWaiter(candidate),
        })
        if (result.status === 'waiting') markResourceWait(result.entry)
        return result
      },
      query(args = {}) {
        return exclusiveResourceStore.query(args)
      },
      hold(args = {}) {
        return exclusiveResourceStore.hold(args)
      },
      unhold(args = {}) {
        return exclusiveResourceStore.unhold(args)
      },
      reconcile(args = {}) {
        return reconcileHeldResources(args)
      },
      async release(args = {}) {
        const released = exclusiveResourceStore.release(args)
        if (!released.released) return { ...released, backfilled: [], skipped: [] }
        resolveResourceWait(released.entry, { cancelled: true })
        if (released.cancelledWait) return { ...released, backfilled: [], skipped: [] }
        const bf = await runResourceBackfill()
        return {
          ...released,
          backfilled: bf.granted,
          skipped: bf.skipped,
          ...(bf.participantWakes?.length ? { participantWakes: bf.participantWakes } : {}),
          ...(bf.wake ? { wake: bf.wake } : {}),
        }
      },
      backfill: runResourceBackfill,
    } : null,
  }
  // Install the settle listener eagerly so no session that starts settling in the
  // same tick is missed; it only ever acts on managedSessions (this run), so on
  // restart with an empty set nothing fires and no old task is woken.
  installSettleListener()
  // Durable stop intent survives a Host restart: re-verify native receipts for
  // already-stopping executions and subscribe their sessions for settle events.
  if (stopController) {
    const durableStops = executionStore.list().filter(record => record.authorizationStop?.active === true && record.authorizationStop.stopped !== true)
    for (const record of durableStops) {
      if (typeof record.sessionId === 'string' && record.sessionId !== '') managedSessions.add(record.sessionId)
    }
    if (durableStops.length > 0 && !disposed) {
      const timer = setTimeout(() => {
        retryTimers.delete(timer)
        if (!disposed) stopController.reconcileActive().catch(() => {})
      }, 0)
      retryTimers.add(timer)
      timer.unref?.()
    }
  }

  // T54a manual reconnect entry (internal, no model-visible tool): read-only
  // reconciliation against the saved requirement, authorization, commits and
  // receipts. It never resends a succeeded action and never advances on its own.
  capacityService.isExcludedSession = isExcludedSession
  capacityService.offline = offlineStore ? {
    store: offlineStore,
    status(repoKey, number) { return offlineStore.getByIssue(repoKey, number) },
    async reconnect(repoKey, number) {
      const episode = offlineStore.getByIssue(repoKey, number)
      if (!episode) return { state: 'none', reason: '没有该工单的离线登记。' }
      return reconnectEpisode(episode)
    },
  } : null
  // Cancel the delayed settle retry with the plugin fiber so a disable cannot
  // leave a timer that dispatches after disposal.
  if (ctx && typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      disposed = true
      clearExpansionTimer()
      for (const timer of retryTimers) clearTimeout(timer)
      retryTimers.clear()
      for (const timer of settleRetries.values()) clearTimeout(timer)
      settleRetries.clear()
      pendingSessions.clear()
      if (authorizationNudgeTimer !== null) clearTimeout(authorizationNudgeTimer)
      authorizationNudgeTimer = null
      if (authorizationStopTimer !== null) clearTimeout(authorizationStopTimer)
      authorizationStopTimer = null
      precheckCache.dispose()
      dispatchFollowup.dispose()
      dispatchFailureMeta.clear()
      if (ownsMessageChannel) messageChannel.dispose?.()
    }, 'dsh-ghost-hive.capacity-settle-timer')
  }
  return { capacityBackfill, capacityService }
}
