// Internal single-Host capacity service (T20b). Deliberately NOT a registered,
// model-visible Tool: it is built by the production plugin's apply() and also
// directly by trusted Host fixtures, via this factory. No background daemon, no
// auto-resume on restart, and only explicitly-authorized ready orders dispatch.
//
// Settle-driven backfill lives here, not in test probes: only sessions the trusted
// capacity entry started THIS run are subscribed, so nothing is woken on
// init/restart. When the native barrier provably releases a held seat, exactly one
// waiting order is backfilled.
import { execFileSync } from 'node:child_process'
import { reconcileIssueExecution, recoverIssueExecution } from './recovery.js'
import { dispatchIssueExecution, executionGate, syncExecution, readSessionEvents, summarizeTurns, summarizeDelivery } from './execution.js'
import { prepareRepairReuse } from './reuse/executor-reuse.js'
import { openCapacityBackfill } from './scheduler.js'
import { evaluateOwnerArrangement, arrangementHoldOfEntry } from './owner/arrangement.js'
import { openCapacitySettings } from './capacity-settings.js'
import { heldFromExecutions, planCapacity, DEFAULT_CAPACITY } from './capacity.js'
import { spaceLifecycleOf } from './lifecycle.js'
import { parseAcceptanceItems, withOwningPlan, planResume, resumeDispatchMetadata, planManualGate, summarizeUserTurns, boardContinueAutomaticIds, dependencyPlanStateOf, dependencyWaitStampOf, sameDependencyWaitPlan } from './resume-guidance.js'
import { readGitHubIssue, readGitHubSubIssuesPage } from './github-issue.js'
import { managerOrderPassed } from './intake.js'
import { hasUsableCompletedDelivery, recheckCompletedDependents, resumePendingExpansion } from './intake.js'
import { createReviewAutoFix } from './review/auto-fix.js'
import { createPostDeliveryRepairBackfill } from './integration/post-delivery-repair.js'
import { createReviewAutoRereview } from './review/auto-rereview.js'
import { planHandoffRecall, recallDelivered, recallBlocked, recallResolved, shouldResolveRecallState, HANDOFF_RECALL_KIND } from './supervision/handoff.js'
import { beginOfflineWork, reconcileReconnect, reconcileOutcome, readWorktreeFacts, receiptsFromExecution, isGithubUnavailable } from './offline.js'
import { readyQueueSources } from './ready-queue.js'
import { confirmationHoldOfRecord } from './coordinate.js'
import { verifyStartAuthorization, reissueBatchStartAuthorization } from './batch-authorization.js'
import { createInFlightAuthorizationStop, authorizationStopBlocks } from './start/in-flight-stop.js'
import { createMessageChannel } from './messages/channel.js'
import { resolveStandaloneBinding, assertStandaloneScene, assertStandaloneSceneSync } from './standalone/scene.js'

export function nativeDispatchBlock(state) {
  if (!state || typeof state.running !== 'boolean' || !Array.isArray(state.queue)) return 'session-unrecoverable'
  if (state.running) return 'session-active'
  if (state.pendingInput?.length) return 'waiting-decision'
  if (state.queue.length) return 'execution-queued'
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
export function createCapacityGate({ settings, executionStore }) {
  return async function capacityGate(record) {
    if (settings.paused()) {
      return { proceed: false, reason: 'paused-after-reserve', evidence: { paused: true, seatId: record?.seats?.at(-1)?.id ?? null } }
    }
    const limit = settings.effectiveCapacity()
    const held = heldFromExecutions(executionStore.list()).length
    if (held > limit) {
      return { proceed: false, reason: 'capacity-reduced-after-reserve', evidence: { held, limit, seatId: record?.seats?.at(-1)?.id ?? null } }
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

  const nativeServices = deps.nativeServices ?? (() => ({ sessionController: ctx.get('sessionController'), agents: ctx.get('agents'), subagents: ctx.get('subagents'), jobs: ctx.get('jobs') }))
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
  const capacityGate = settings ? createCapacityGate({ settings, executionStore }) : null
  const offlineStore = config.offlineStore ?? deps.offlineStore ?? null
  const arrangementStore = config.capacityArrangementStore ?? deps.arrangementStore ?? deps.ownerArrangementStore ?? null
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
  function startStopReason(intake, verifiedRepair = false) {
    if (!intake) return 'intake-missing'
    if (intake.standalone?.initiatedBy?.kind === 'space-manager' && !['accepted', 'observed'].includes(intake.standalone.ownerHandoff?.outcome)) return 'waiting-for-owner-receipt'
    if (intake.queue?.after && !orderPassed(intake)) return 'waiting-for-predecessor'
    if (intake.startIntent?.requested !== true) {
      try { if (!startAuthorizationOf(intake)) return 'no-start-intent' } catch { return 'batch-unverified' }
    }
    if (!verifiedRepair && intake.issueState === 'CLOSED') return 'issue-closed'
    if (intake.scope?.state === 'cancelled') return 'scope-cancelled'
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
  function headCommitOf(worktreePath) {
    if (typeof worktreePath !== 'string' || worktreePath === '') return null
    try {
      const head = execFileSync('git', ['-C', worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
      return head === '' ? null : head
    } catch { return null }
  }
  const resumeScreenEvidenceOf = typeof config.capacityResumeScreenEvidence === 'function' ? config.capacityResumeScreenEvidence : () => null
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
  const reviewOfIssue = (repoKey, number) => reviewStore?.getLatestByIssue?.(repoKey, number) ?? null
  const sameWaitContext = (wait, record) => wait.sessionId === record.sessionId
    && wait.worktreePath === record.worktreePath
    && wait.branch === record.branch
  const latestDeliveredRound = record => [...(record?.deliveries ?? [])].reverse()
    .find(delivery => delivery?.status === 'observed' || delivery?.status === 'accepted') ?? null


  function trackDependencyWait(record, intakeRecord, { readOnly = false } = {}) {
    if (!record?.id || typeof executionStore.update !== 'function') return record
    // #226: an unconsumed diagnosis wait has its own lifecycle (recovery/pause/cancel
    // in diagnosis.js); dependency tracking must never overwrite or clear it.
    if (record.safeWait?.kind === 'diagnosis' && !record.safeWait.consumedAt) return record
    // A read-only screen (preview / settings / paused / disabled) computes the
    // same next wait state on a private copy and never touches the store or disk.
    const commit = mutate => readOnly
      ? (() => { const draft = structuredClone(record); mutate(draft); return draft })()
      : executionStore.update(record.id, mutate)
    const effective = withOwningPlan(intakeRecord, intakeStore)
    const gateActive = record.manualGate?.active === true
    const revoked = effective?.scope?.state === 'cancelled' || effective?.issueState === 'CLOSED'
      || effective?.hold?.active === true || Boolean(effective?.queue?.hold)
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
    if (intakeRecord?.standalone) {
      // Synchronous pre-screen: reserve nothing unless the business workspace,
      // bound remote and registered worktree still verify for this standalone issue.
      try {
        const space = resolveSpaceOption(intakeRecord)
        assertStandaloneSceneSync({ space, intake: intakeRecord, execution: executionRecord, workspaceRegistry: getSvc('workspaceRegistry'), env: process.env })
      } catch (error) {
        return { action: 'skip', state: 'standalone-scene-invalid', reason: String(error?.message ?? error).slice(0, 300) }
      }
    }
    const effectiveIntake = withOwningPlan(intakeRecord, intakeStore)
    const evidence = {
      ...(resumeScreenEvidenceOf(entry, intakeRecord, executionRecord) ?? { headCommit: headCommitOf(executionRecord.worktreePath) }),
    }
    const head = headCommitOf(executionRecord.worktreePath)
    const ci = ciEvidenceFor(intakeRecord, executionRecord, head)
    if (ci) evidence.ci = ci
    const followup = followUpEvidenceFor(intakeRecord, executionRecord, head, ci)
    if (followup) evidence.followup = followup
    const record = trackDependencyWait(executionRecord, effectiveIntake, { readOnly: readOnly === true })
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
    const evidence = { headCommit: headCommitOf(record.worktreePath) }
    const n = nativeServices()
    if (!record.sessionId || !n.sessionController || typeof n.sessionController.state !== 'function') {
      throw new Error('原生会话状态不可读，续做等待')
    }
    const state = await n.sessionController.state({ sessionId: record.sessionId }, AbortSignal.timeout(5000))
    if (Array.isArray(state?.pendingInput) && state.pendingInput.length > 0) evidence.pendingInput = state.pendingInput
    evidence.nativeRunning = state?.running === true
    evidence.queueLength = Array.isArray(state?.queue) ? state.queue.length : 0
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
    if (standalone && Array.isArray(state?.queue) && state.queue.length > 0) throw skipResume('execution-queued', '原执行会话仍有 ' + state.queue.length + ' 条排队请求')
    const listed = await n.sessionController.list({}, AbortSignal.timeout(5000))
    const row = (listed?.items ?? []).find(item => item.sessionId === record.sessionId)
    if (!row) throw skipResume('session-unrecoverable', '原生列表找不到原执行会话')
    if (row.cwd !== undefined && row.cwd !== record.worktreePath) throw skipResume('workspace-mismatch', '会话工作目录与登记工作树不一致')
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
        throw error
      }
      const fresh = freshIntakeOf(intake)
      const stopped = startStopReason(fresh)
      if (stopped) {
        const error = new Error('工单已停止或撤销，不能开始：' + stopped)
        error.code = 'START_AUTHORIZATION_BLOCKED'
        throw error
      }
      const pausedSpace = pausedSpaceReason(fresh.spaceId)
      if (pausedSpace) {
        const error = new Error(pausedSpace + '，取消本轮新开工')
        error.code = 'START_AUTHORIZATION_BLOCKED'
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
        error.authorization = startVerdict ?? null
        throw error
      }
    }
    const skipBefore = !resume && typeof intakeStore?.getActiveConfirmationSkip === 'function'
      ? intakeStore.getActiveConfirmationSkip({ spaceId: intake.spaceId, issueKey: `${intake.repoKey}#${intake.number}` })
      : null
    let checkedHead, checkedEvent, checkedReview
    const recall = resume?.kind === HANDOFF_RECALL_KIND || entry?.resumePlan?.kind === HANDOFF_RECALL_KIND
    if (resume) {
      const record = executionStore.getByIssue(intake.repoKey, intake.number)
      if (!record) throw skipResume('missing', '执行登记不存在')
      if (authorizationStopBlocks(record)) throw skipResume('authorization-stopped', '授权收紧已停止该在途动作，不自动续做')
      if (record.seats.at(-1)?.status !== 'released') throw skipResume('seat-reacquired', '席位已被重新占用，跳过本轮续做')
      if (intake?.queue?.hold) {
        if (recall) resolveRecallMarker(record.id, 'revoked-or-held')
        throw skipResume('revoked-or-held', '工单已暂缓或范围已撤销：' + String(intake.queue.hold))
      }
      if (intake?.standalone) space = await assertStandaloneResumeScene(intake, record)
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
      if ((ciEvidenceOf || followUpEvidenceOf) && evidence && typeof evidence === 'object') {
        const freshHead = headCommitOf(record.worktreePath) ?? evidence.headCommit ?? null
        const ci = ciEvidenceFor(intake, record, freshHead)
        if (ci) evidence = { ...evidence, ci }
        const followup = followUpEvidenceFor(intake, record, freshHead, ci)
        if (followup) evidence = { ...evidence, followup }
      }
      // The prompt, stable key and fingerprint all come from the FRESH decision.
      const currentIntake = intakeStore.listTakeovers().find(item => item.spaceId === intake.spaceId
        && item.repoKey === intake.repoKey && item.number === intake.number)
      if (!currentIntake || currentIntake.issueState === 'CLOSED'
        || currentIntake.scope?.state === 'cancelled' || currentIntake.hold?.active === true || currentIntake.queue?.hold) {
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
        if (!freshReview && waitingForFirstReview(record, headCommitOf(record.worktreePath), baseDecision)) {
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
      let state
      try { state = await latest.sessionController.state({ sessionId: freshRecord.sessionId }, AbortSignal.timeout(5000)) }
      catch { return { proceed: false, reason: '投递前原生会话状态不可读，保持等待' } }
      const blocked = nativeDispatchBlock(state)
      if (blocked) return { proceed: false, reason: blocked }
      if (!resume) return { proceed: true }
      const turns = summarizeUserTurns(events, freshRecord.deliveries.map(delivery => delivery.id), { includeOpen: true, extraAutomaticIds: boardContinueAutomaticIds(freshRecord), humanEvents: latest.userEvents?.(events, freshRecord.sessionId, freshRecord.spaceId) })
      const plan = planManualGate({ gate: freshRecord.manualGate ?? null, turns })
      if (plan.changed && plan.gate) executionStore.update(freshRecord.id, next => { next.manualGate = plan.gate })
      const gate = plan.gate ?? freshRecord.manualGate
      if (gate?.active === true) return { proceed: false, reason: '人工门闩在复核期间落下：' + (gate.reason ?? 'stopped'), evidence: { manualGate: gate } }
      const openUserTurn = turns.find(turn => turn.endKind === null && turn.kind === 'user' && turn.userSeq !== null && !turn.hive)
      if (openUserTurn) return { proceed: false, reason: '实时人工回合进行中，不抢占', evidence: { openTurnSeq: openUserTurn.seq } }
      const current = freshIntakeOf(intake)
      const review = reviewOfIssue(intake.repoKey, intake.number)
      if (!current || current.id !== intake.id || startStopReason(current) || current.startIntent?.revoked || current.queue?.ready === false
        || authorizationStopBlocks(freshRecord) || freshRecord.registeredWait?.active
        || !gateOpen() || pausedSpaceReason(intake.spaceId)
        || events.at(-1)?.seq !== checkedEvent || summarizeTurns(events).open
        || (checkedHead && headCommitOf(freshRecord.worktreePath) !== checkedHead)
        || review?.id !== checkedReview?.id || review?.status !== checkedReview?.status
        || review?.currentCandidate?.commit !== checkedReview?.currentCandidate?.commit) {
        return { proceed: false, reason: '复核期间工单、会话或候选已变化，取消本轮续做' }
      }
      if (!recall && deps.pendingFirstReview && waitingForFirstReview(freshRecord, headCommitOf(freshRecord.worktreePath), decision)) {
        return { proceed: false, reason: '当前候选已进入独立首审，取消普通续做' }
      }
      // CI waits are checked after the native log read (another await crossed):
      // a rerun success or a newer candidate between screening and write cancels
      // this round without consuming its wake identity. Waiting items remain
      // queued and are never dispatched merely because capacity became free.
      if (resume && decision?.ci?.state === 'investigate') {
        const head = headCommitOf(freshRecord.worktreePath)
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
        const freshHead = headCommitOf(freshRecord.worktreePath)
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
        if (current?.queue?.ready === false || current?.queue?.hold || current?.hold?.active === true) return { allowed: false, reason: 'not-ready' }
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
      deliveryId, instruction: instruction ?? '', env: process.env,
      // 自动续做只认原会话：#22 的每工单锁内会继续核对，丢失或变更不另开。
      originalSessionId: resume ? executionStore.getByIssue(intake.repoKey, intake.number)?.sessionId ?? null : null,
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
        if (!current?.standalone || !execution?.branch || !execution.worktreePath || !gateOpen() || disposed || settings?.paused()) return false
        try {
          assertStandaloneSceneSync({ space: resolveSpaceOption(current), intake: current, execution, workspaceRegistry: getSvc('workspaceRegistry') })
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
      } else if (current && delivery && (delivery.status === 'accepted' || delivery.status === 'observed')) {
        executionStore.update(current.id, next => {
          next.resume = resumeDispatchMetadata({
            classification: decision,
            deliveryId,
            attempts: Number.isSafeInteger(current.resume?.attempts) ? current.resume.attempts : 0,
          })
          // #199: one cleared safe wait is consumed by exactly this resume dispatch.
          // Consume even while the resumed round is still running, so a later normal
          // settle can never make the same cleared wait prompt again.
          if (next.safeWait?.resolvedAt && !next.safeWait.consumedAt) {
            next.safeWait.active = false
            next.safeWait.consumedAt = new Date().toISOString()
            next.safeWait.consumedDeliveryId = deliveryId
          }
          if (next.handoffRecall && ['requested', 'delivered'].includes(next.handoffRecall.status)) {
            const resolved = recallResolved({ marker: next.handoffRecall, reason: 'progress-resumed', at: new Date().toISOString() })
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
    intakeStore, isBusinessCandidate,
    executionStore, resourcesOf: sources.resourcesOf,
    capacity: Number.isSafeInteger(config.capacity) ? config.capacity : DEFAULT_CAPACITY,
    paused: settings ? settings.paused() : false,
    resolveSpace: resolveSpaceOption,
    // A space without any record keeps legacy queue semantics; an existing
    // paused/archived record holds its entries, and a removed (unbound) space is
    // explicitly marked as history and never scheduled again.
    spaceLifecycle: resolveSpaceLifecycle,
    resumeOf: typeof config.capacityResumeOverride === 'function' ? config.capacityResumeOverride : screenResume,
    answerOf: typeof config.capacityAnswerOverride === 'function' ? config.capacityAnswerOverride : (answerContinuation ? (entry, intake, execution) => answerContinuation.planFor({ entry, intake, execution }) : null),
    dispatch: typeof config.capacityDispatchOverride === 'function' ? config.capacityDispatchOverride : dispatchDefault,
    verifiedProviders: providerVerifier,
    confirmationOf,
    startAuthorizationOf,
    authorizationOf: startAuthorization ? (record => startAuthorization.peek(record)) : null,
    // #161: summary tickets never execute; owner-sequenced/fresh work may wait
    // behind real results or a repo rework backlog without touching resume seats.
    admissionOf: typeof config.capacityAdmissionOverride === 'function'
      ? config.capacityAdmissionOverride
      : ({ entry, record, execution }) => {
          if (!arrangementStore) return null
          try {
            const arrangement = typeof arrangementStore.findByTicket === 'function' ? arrangementStore.findByTicket(entry.key) : null
            if (!arrangement) return null
            if (arrangement.spaceId !== record.spaceId) return { reason: 'arrangement-unverified', code: 'ARRANGEMENT_ADMISSION_FAILED', detail: '负责人安排与工单所属空间不一致，暂不派发（失败关闭）。' }
            const evaluated = evaluateOwnerArrangement({ arrangement, intakeStore, executionStore, reworkStore, now: new Date().toISOString() })
            return arrangementHoldOfEntry(evaluated, entry, execution)
          } catch (error) {
            return { reason: 'arrangement-unverified', code: 'ARRANGEMENT_ADMISSION_FAILED', detail: `负责人安排门禁无法核实：${error?.message ?? error}；暂不派发（失败关闭）。` }
          }
        },
  }) : null
  if (!capacityBackfill) return { capacityBackfill: null, capacityService: null }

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
  let listenerInstalled = false
  let syncing = false
  let disposed = false
  let startupPromise = null
  let startRefreshInFlight = null
  let authorizationNudgeTimer = null
  let authorizationStopTimer = null
  let expansionTimer = null
  let expansionRunning = false
  let expansionWakePending = false
  let expansionBackoff = expansionRetryBase
  const retryTimers = new Set()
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
        if (current?.plan?.expansionCheckpoint?.runId !== record.plan?.expansionCheckpoint?.runId) continue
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
      if (latest && intakeNow) trackDependencyWait(latest, intakeNow)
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
    if (released && hasUsableCompletedDelivery(executionStore.getByIssue(repoKey, issueNumber))) {
      await recheckDependents([`${repoKey}#${issueNumber}`])
    }
    if (startAuthorization && gateOpen() && !disposed && !settings?.paused()) await preflightStartAuthorization()
    // #135: a queued review fix has priority for the newly freed seat and is
    // sent at most once; only afterward does new-issue backfill see free seats.
    if (reviewAutoFix) await reviewAutoFix.processQueue().catch(() => {})
    if (postDeliveryRepairBackfill) await postDeliveryRepairBackfill.processQueue().catch(() => {})
    const after = runTick()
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
  function isManagedRecord(record) {
    return (record.sessions ?? []).some(entry => sessionManaged(entry.sessionId))
  }
  // Sync every managed record (not just the one that fired) so the native barrier,
  // which settles slightly after turn/end, is reliably observed. A short delayed
  // retry catches the join after the last event of a round without any daemon.
  // Coalesce activity that arrives during a scan. The captured state may predate
  // the final turn/end even after the delayed retry has fired.
  let syncPending = false
  function syncAllManaged() {
    if (disposed || !gateOpen()) return
    if (syncing) { syncPending = true; return }
    syncPending = false
    syncing = true
    ;(async () => {
      try {
        for (const record of executionStore.list()) {
          if (record.sessionId && isManagedRecord(record)) await syncManagedIssue(record.repoKey, record.number)
        }
      } finally {
        syncing = false
        if (syncPending) syncAllManaged()
      }
    })().catch(() => {})
  }
  function settleManaged(sessionId) {
    if (disposed || !gateOpen()) { if (!gateOpen()) block('capacity-settle'); return }
    if (!sessionManaged(sessionId)) return
    syncAllManaged()
    const timer = setTimeout(() => { retryTimers.delete(timer); syncAllManaged() }, 400)
    retryTimers.add(timer)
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
        if (!item?.ok || typeof item.sessionId !== 'string') return
        // An explicitly rejected/unknown delivery was never admitted: clearing
        // its seat is not evidence of a completed round and must not trigger an
        // immediate automatic retry loop while the session is unavailable.
        if (item.deliveryStatus === 'rejected' || item.deliveryStatus === 'unknown') return
        // A fast round may already have settled before dispatch returns its session ID.
        if (item.seat === 'released') {
          const record = executionStore.list().find(entry => `${entry.repoKey}#${entry.number}` === item.issueKey)
          if (!disposed && gateOpen() && hasUsableCompletedDelivery(record)) await recheckDependents([item.issueKey])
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
      capacity: snap.capacity, held: [...heldFromExecutions(executionStore.list()), ...snap.reservations],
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
    ? createReviewAutoRereview({ reviewPool, reviewStore, executionStore, intakeStore, nativeServices, canAct: reviewCanAct })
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

  async function recoverMissingSession(record) {
    const intake = freshIntakeOf(record)
    const delivery = record.deliveries.at(-1)
    if (!intake || !delivery || delivery.sessionId !== record.sessionId || !['observed', 'accepted'].includes(delivery.status)
      || delivery.endKind || delivery.id !== record.seats.at(-1).deliveryId) return
    const head = headCommitOf(record.worktreePath)
    const allowed = () => {
      const current = executionStore.getById(record.id)
      const fresh = freshIntakeOf(record)
      return current && fresh && fresh.id === intake.id && current.spaceId === fresh.spaceId
        && gateOpen() && !disposed && !settings?.paused() && recordSpaceActive(record.spaceId)
        && !startStopReason(fresh) && !fresh.startIntent?.revoked && fresh.queue?.ready !== false
        && !executionGate(current).blocked && !current.registeredWait?.active && !authorizationStopBlocks(current)
        && fresh.bodyExcerpt === intake.bodyExcerpt && head && headCommitOf(current.worktreePath) === head
        && !reviewOfIssue(record.repoKey, record.number) && !waitingForFirstReview(current, head)
    }
    if (!allowed()) return
    const issue = await readResumeIssue(resolveSpaceOption(intake), intake, record)
    if (issue.state !== 'OPEN' || issue.bodyExcerpt !== intake.bodyExcerpt || !allowed()) return
    const remaining = parseAcceptanceItems(issue.bodyExcerpt).filter(item => !item.done)
    if (!remaining.length) return
    const dispatch = async options => {
      const outcome = await messageChannel.sendFormalDispatch({
        eventId: `formal-resume:${record.issueKey}:${options.deliveryId}`, messageId: options.deliveryId,
        issueKey: record.issueKey, spaceId: record.spaceId, resume: true, admit: allowed,
      }, () => dispatchIssueExecution({ ...options,
        modelForRole: deps.modelForRole && (({ role }) => deps.modelForRole({ role, spaceId: record.spaceId, repoKey: record.repoKey })),
      }))
      if (outcome.skipped) throw skipResume('session-unrecoverable', outcome.reason)
      return outcome.record
    }
    await recoverIssueExecution({
      ...nativeServices(), repoKey: record.repoKey, number: record.number, action: 'reopen',
      executionStore, intakeStore, worktreeStore: deps.worktreeStore, iterationStore: deps.iterationStore,
      workspaceRegistry: getSvc('workspaceRegistry'), resolveSpace: () => resolveSpaceOption(intake),
      managed: { id: record.id, sessionId: record.sessionId, deliveryId: delivery.id, allowed, dispatch,
        instruction: '原会话已丢失。保留工作树已有改动和验证成果，核对后只补齐剩余验收：\n' + remaining.map(item => item.text).join('\n') },
      onReconciled: id => managedSessions.add(id),
    })
  }

  const capacityService = {
    backfill: capacityBackfill,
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
      if (reviewAutoFix || reviewAutoRereview) return drainReviewQueue().then(() => runTick())
      return runTick()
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
          await drainReviewQueue()
          if (disposed) return { skipped: [{ reason: 'disposed' }], results: [] }
          if (!settings?.paused?.()) await continueExpansions()
          if (disposed) return { skipped: [{ reason: 'disposed' }], results: [] }
          const { pending, ...summary } = runTick()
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
              number: record.number, cancelOpenTurn: false })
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
      // Only yield for an already-recorded stop; ordinary authorization ticks keep
      // their original synchronous reservation order.
      if (stopController && stopController.status().some(stop => stop.stopped !== true)) {
        try { await stopController.requestStops() } catch { /* never claim a stop without receipts */ }
      }
      if (gateOpen() && !disposed && !settings?.paused()) await recoverHeldExecutions()
      if (gateOpen() && !disposed && !settings?.paused?.()) await continueExpansions()
      // Explicit tick is also the post-restart recovery entry: persisted usable
      // completions re-check only their planned dependents before backfill.
      if (gateOpen() && !disposed && !settings?.paused()) await recheckDependents()
      if (startAuthorization) await preflightStartAuthorization()
      await drainReviewQueue()
      const { pending, ...summary } = runTick()
      const results = await Promise.all(pending)
      // A fast-released round can schedule a revision refresh from noteStarted;
      // let it quiesce so a caller's following tick sees settled decisions.
      await settleAuthorizationRefresh()
      return { ...summary, results }
    },
    /** #209: targeted answer continuation; never grants an unrelated waiting ticket. */
    async continueAnswer(decisionId) {
      if (typeof decisionId !== 'string' || decisionId === '') return { granted: [], results: [], handled: false }
      if (!gateOpen()) { block('capacity-answer'); return { granted: [], results: [], skipped: [{ reason: 'hive-disabled' }], handled: true } }
      const { pending, ...summary } = capacityBackfill.start({ answerOnlyDecisionId: decisionId })
      noteStarted(pending)
      const results = await Promise.all(pending)
      return { ...summary, results, handled: true }
    },
    /** Called by the real store mutation hooks after a committed intake write. */
    notifyIntakeMutation() {
      if (disposed || !gateOpen() || expansionRunning) return
      if (intakeStore.listTakeovers().some(record => record?.plan?.expansionCheckpoint?.phase === 'running')) return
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
        const { pending, ...summary } = runTick()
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
        const { pending, ...summary } = runTick()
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
      if (!disposed && gateOpen() && !settings.paused()) await recheckDependents()
      await drainReviewQueue()
      if (gateOpen() && !disposed && !settings?.paused?.()) await continueExpansions()
      // Resume backfills immediately, but only up to the configured limit:
      // planCapacity grants nothing while occupancy is at or above the cap.
      if (startAuthorization) await preflightStartAuthorization()
      const { pending, ...summary } = runTick()
      const results = await Promise.all(pending)
      if (reviewPool) {
        reviewPool.retryDeferred?.({ autoOnly: true })
        await reviewPool.tick()
      }
      return settingsSnapshot({ granted: summary.granted, results })
    },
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
      if (authorizationNudgeTimer !== null) clearTimeout(authorizationNudgeTimer)
      authorizationNudgeTimer = null
      if (authorizationStopTimer !== null) clearTimeout(authorizationStopTimer)
      authorizationStopTimer = null
      if (ownsMessageChannel) messageChannel.dispose?.()
    }, 'dsh-ghost-hive.capacity-settle-timer')
  }
  return { capacityBackfill, capacityService }
}
