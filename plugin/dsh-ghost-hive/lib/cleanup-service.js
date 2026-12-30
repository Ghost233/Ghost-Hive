// Post-delivery cleanup orchestration with independent authorization (#126).
// - previewMain is strictly read-only: safety plan + idle session candidates + policy preview + digest.
// - executeMain re-plans immediately before acting, evaluates the 'cleanup' action
//   independently of merge/start, records an independent receipt, and refuses with
//   zero deletions / zero native archives when effect !== 'allow'.
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { cleanupDeliveryCurrent, planDeliveredCleanup, planIdleWorktreeCleanup, reclaimDeliveredResources, summarizeCleanupPlan } from './cleanup.js'
import { resolveActionPolicy } from './authorization/start-policy.js'
import { evaluateCleanupPolicy } from './authorization/cleanup-policy.js'
import { planSessionArchives, archivePlannedSessions, DEFAULT_SESSION_IDLE_MS } from './cleanup-session-archive.js'

const execFileAsync = promisify(execFile)

export function cleanupPlanDigest(plan, sessionPlan) {
  const payload = {
    mode: plan.mode ?? 'delivered',
    spaceId: plan.spaceId, mainKey: plan.mainKey, mainNumber: plan.mainNumber, planFingerprint: plan.planFingerprint ?? null,
    deliverySummaryId: plan.delivery?.summaryId ?? null,
    resources: [...plan.resources].map(r => ({
      id: r.id, kind: r.kind, branch: r.branch ?? null, path: r.path ?? null, action: r.action,
      targetCommit: r.targetCommit ?? null, deliveredCommit: r.deliveredCommit ?? null,
      sharedGroup: r.sharedGroup ? { key: r.sharedGroup.key ?? null, memberIds: [...(r.sharedGroup.memberIds ?? [])].sort() } : null,
      reasons: (r.reasons ?? []).map(reason => reason.code).sort(),
    })).sort((a, b) => String(a.id).localeCompare(String(b.id))),
    sessions: [...(sessionPlan?.candidates ?? []), ...(sessionPlan?.excluded ?? [])].map(c => ({ sessionId: c.sessionId, archivable: (sessionPlan?.candidates ?? []).includes(c), roles: c.roles }))
      .sort((a, b) => a.sessionId.localeCompare(b.sessionId)),
  }
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

export function createCleanupService(options = {}) {
  const {
    stores, cleanupStore = null, intakeStore, authorizationStore, grantStore,
    workspaceRegistry, agents = null, getAgent = null, readEvents = null, sessionRecovery = null,
    authorizeModel = null, canActInSpace = () => true, keepSessionIds = [],
  } = options
  const exec = options.exec ?? execFileAsync
  const now = options.now ?? (() => Date.now())
  const idleMs = Number.isFinite(options.idleMs) && options.idleMs >= 0 ? options.idleMs : DEFAULT_SESSION_IDLE_MS
  if (!authorizationStore) throw new Error('cleanup service requires authorizationStore')

  const sessionPlanOptions = (spaceId, scopeIssueKeys) => ({
    spaceId, scopeIssueKeys,
    executionStore: stores.executionStore ?? null,
    reviewStore: stores.reviewStore ?? null,
    adjudicationStore: stores.adjudicationStore ?? null,
    participationStore: stores.participationStore ?? null,
    exclusiveResourceStore: stores.exclusiveResourceStore ?? null,
    workspaceRegistry, getAgent: getAgent ?? (agents && typeof agents.get === 'function' ? sessionId => agents.get(sessionId) : null), readEvents, now, idleMs, keepSessionIds,
  })

  async function runPreview({ space, intake, scope = undefined, mode = 'delivered' }) {
    const planner = mode === 'idle' ? planIdleWorktreeCleanup : planDeliveredCleanup
    const plan = await planner({ ...stores, space, intake, ...(scope !== undefined ? { scope } : {}), exec, sessionRecovery })
    const scopeIssueKeys = (plan.scope ?? []).map(item => item.repoKey + '#' + item.number)
    const sessionPlan = mode === 'idle'
      ? { candidates: [], excluded: [] }
      : await planSessionArchives(sessionPlanOptions(space.id, scopeIssueKeys))
    const planDigest = cleanupPlanDigest(plan, sessionPlan)
    const decision = await evaluateCleanupPolicy({
      store: authorizationStore, grantStore,
      repoKey: plan.mainKey, issueKey: plan.mainKey + '#' + plan.mainNumber, spaceId: space.id,
      planDigest, authorizeModel: null, now,
    })
    const authorizationSummary = {
      effect: decision.effect, reason: decision.reason, mode: decision.mode,
      modeSource: decision.modeSource, modeSourceRule: decision.modeSourceRule,
      forbidden: decision.forbidden, forbiddenSourceRule: decision.forbiddenSourceRule,
      policyRevision: decision.policyRevision,
    }
    const sessionSummary = { archivable: sessionPlan.candidates.map(c => c.sessionId), preserved: sessionPlan.excluded.map(c => c.sessionId), candidates: sessionPlan.candidates, excluded: sessionPlan.excluded }
    const issueKey = plan.mainKey + '#' + plan.mainNumber
    const receipts = grantStore?.listReceipts ? grantStore.listReceipts({ limit: 10, issueKey }) : []
    const summary = { ...summarizeCleanupPlan(plan), planDigest, authorization: authorizationSummary, sessions: sessionSummary, receipts }
    return { plan, sessionPlan, planDigest, decision, authorizationSummary, sessionSummary, summary }
  }

  async function runExecute({ space, intake, scope = undefined, mode = 'delivered', agent = null, trigger = 'manual' }) {
    const spaceActive = canActInSpace(space.id)
    const preview = await runPreview({ space, intake, scope, mode })
    const target = { repoKey: preview.plan.mainKey, issueKey: `${preview.plan.mainKey}#${preview.plan.mainNumber}`, spaceId: space.id }
    const policyStillValid = () => {
      try {
        if (!canActInSpace(space.id)) return false
        if (authorizationStore.revision() !== decision.policyRevision) return false
        if (!cleanupDeliveryCurrent(preview.plan, { stores, space: options.getSpace ? options.getSpace(space.id) : space, intakeStore })) return false
        return !resolveActionPolicy(authorizationStore.policy(), target, 'cleanup').forbidden
      } catch { return false }
    }
    const eligible = mode === 'idle'
      ? (preview.plan.delivery.settled || preview.plan.reclaimable.length > 0)
      : preview.plan.delivery.settled
    let decision = spaceActive && eligible
      ? await evaluateCleanupPolicy({
          store: authorizationStore, grantStore,
          repoKey: target.repoKey, issueKey: target.issueKey, spaceId: space.id, planDigest: preview.planDigest,
          authorizeModel, now,
          evidence: { mode, trigger, sessionId: agent?.session?.id ?? null, mainRef: target.issueKey, deliverySettled: preview.plan.delivery.settled, reclaimableIds: preview.plan.reclaimable, archivableSessionIds: preview.sessionSummary.archivable },
        })
      : { ...preview.decision, effect: 'deny', reason: spaceActive ? (mode === 'idle' ? 'idle-reclaim-unverified' : 'delivery-unverified') : 'space-inactive' }

    if (decision.effect === 'allow' && (!policyStillValid() || (decision.grant && !grantStore?.consumeGrant?.(decision.grant.id)))) {
      decision = { ...decision, effect: 'deny', reason: 'cleanup-authorization-changed' }
    }
    const receiptBase = {
      action: 'cleanup', phase: 'decision', issueKey: target.issueKey, repoKey: target.repoKey, spaceId: space.id,
      planDigest: preview.planDigest, effect: decision.effect, reason: decision.reason, mode: decision.mode,
      policyRevision: decision.policyRevision, trigger, sessionId: agent?.session?.id ?? null, grantId: decision.grant?.id ?? null,
    }
    const decisionReceipt = grantStore?.recordReceipt ? grantStore.recordReceipt(receiptBase) : null

    if (decision.effect !== 'allow') {
      return {
        status: 'not-authorized', decision, decisionReceipt, planDigest: preview.planDigest, roundId: null,
        reclaimed: [], preserved: preview.plan.resources.filter(r => r.action !== 'absent').map(r => r.id),
        absent: preview.plan.resources.filter(r => r.action === 'absent').map(r => r.id),
        resources: preview.plan.resources,
        sessions: { archived: [], preserved: [...preview.sessionSummary.archivable, ...preview.sessionSummary.preserved] },
      }
    }

    const result = await reclaimDeliveredResources(preview.plan, {
      exec, cleanupStore, stores, space, intakeStore, sessionRecovery,
      canReclaim: () => policyStillValid(),
    })
    let sessionResult = { archived: [], preserved: preview.sessionSummary.archivable.map(sessionId => ({ sessionId })) }
    if (mode !== 'idle' && workspaceRegistry && typeof workspaceRegistry.archiveSession === 'function') {
      try {
        sessionResult = await archivePlannedSessions({
          ...sessionPlanOptions(space.id, preview.plan.scope.map(item => item.repoKey + '#' + item.number)),
          plan: preview.sessionPlan,
          canArchive: () => policyStillValid(),
        })
      } catch (error) {
        sessionResult = { archived: [], preserved: preview.sessionSummary.archivable.map(sessionId => ({ sessionId, error: String(error?.message ?? error) })) }
      }
    }
    const archivedSessionIds = sessionResult.archived.map(item => item.sessionId ?? item)

    const outcomeReceipt = grantStore?.recordReceipt ? grantStore.recordReceipt({
      ...receiptBase, phase: 'outcome',
      result: { status: result.status, reclaimed: result.reclaimed.length, preserved: result.preserved.length, archivedSessions: archivedSessionIds.length },
    }) : null
    return {
      status: result.status, decision, decisionReceipt, outcomeReceipt, planDigest: preview.planDigest, roundId: result.round?.id ?? null,
      reclaimed: result.reclaimed.map(r => r.id), preserved: result.preserved.map(r => r.id), absent: result.absent.map(r => r.id),
      resources: result.resources, sessions: { archived: archivedSessionIds, preserved: sessionResult.preserved.map(item => item.sessionId ?? item) },
    }
  }

  function previewMain({ space, intake }) {
    return runPreview({ space, intake, mode: 'delivered' })
  }

  function executeMain({ space, intake, agent = null, trigger = 'manual' }) {
    return runExecute({ space, intake, mode: 'delivered', agent, trigger })
  }

  function previewIdle({ space, intake, scope = undefined }) {
    return runPreview({ space, intake, scope, mode: 'idle' })
  }

  function executeIdle({ space, intake, scope = undefined, agent = null, trigger = 'manual' }) {
    return runExecute({ space, intake, scope, mode: 'idle', agent, trigger })
  }

  const inFlight = new Map()
  async function afterSettlement({ space, intake, settlement }) {
    if (!cleanupStore || !settlement?.settled || !canActInSpace(space.id)) return null
    const key = JSON.stringify([space.id, intake.repoKey, intake.number])
    if (!inFlight.has(key)) {
      const run = executeMain({ space, intake, agent: null, trigger: 'settlement' }).finally(() => inFlight.delete(key))
      inFlight.set(key, run)
    }
    const result = await inFlight.get(key)
    if (result.status === 'not-authorized') {
      return {
        id: null, status: 'unauthorized', reclaimed: 0, preserved: result.preserved.length,
        detail: '清理未获独立授权（' + result.decision.reason + '），已保留全部现场；可在授权后通过 /hive-cleanup-auth execute 执行。',
        authorization: { effect: result.decision.effect, reason: result.decision.reason, mode: result.decision.mode },
      }
    }
    return {
      id: result.roundId, status: result.status, reclaimed: result.reclaimed.length, preserved: result.preserved.length,
      detail: null,
      authorization: { effect: result.decision.effect, reason: result.decision.reason, mode: result.decision.mode },
      sessions: result.sessions,
    }
  }

  return { previewMain, executeMain, previewIdle, executeIdle, afterSettlement }
}
