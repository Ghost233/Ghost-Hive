// #124 Per-repository formal delivery organized by repository owners or the manager.
// Reuses #180 authority checks, #123 merge policy (preset or existing native approval)
// and #182 joint coverage, then #183 settleMainIssue for whole-main acceptance.
//
// Rework (review findings):
// - Sync / incompatibility gates inspect EVERY trusted plan item of the repository.
// - Synchronization satisfaction is NEVER self-attested by tool parameters: only persisted
//   trusted-plan flags, persisted partner delivery receipts, or verified #182 joint evidence count.
// - Repository owners never settle or close the main issue: a satisfied whole scope is only
//   reported read-only as awaiting manager acceptance; only the manager settles/closes.
// - Former owner, policy tightening and paused/disabled space/Hive are re-checked after async
//   verification immediately before every persistent write (approval, merge seal, close seal).
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { ReleaseError } from '../release.js'
import { verifyRepoAcceptance } from '../main-acceptance.js'
import { allSpaceRepos, repositoryKey } from '../multi-repo.js'
import { mainIssueIdentity } from '../worktree.js'
import { authorizeRepoToolCall, OwnerIntegrationAuthorityError } from './owner-authority.js'
import {
  authorizeRepoDeliveryByPreset, buildDeliverySummary,
  deliverApprovedRepo, findMainCandidate,
  settleMainIssue, trustedScopeOf,
} from '../main-settle.js'
import { assessJointForSettlement, evaluateJointCoverage, jointDeliveryBlocker, jointHasUnknownApplicability } from '../joint/evaluate.js'

const execFileAsync = promisify(execFile)

const WAITING_CODES = new Set([
  'JOINT_APPLICABILITY_UNKNOWN', 'JOINT_EVIDENCE_REQUIRED', 'MERGE_POLICY_CONFIRM_REQUIRED',
  'CANDIDATE_NOT_FOUND', 'SYNC_REQUIRED_PENDING', 'INCOMPATIBLE_PENDING', 'PREVIOUS_DELIVERY_UNVERIFIED',
  'DEPENDENCY_UNSATISFIED', 'DEPENDENCY_UNVERIFIED',
])

// Authority/lifecycle refusals are hard stops for the whole call (never silently downgraded to per-repo failed).
const AUTHORITY_STOP_CODES = new Set([
  'CALLER_NOT_AUTHORIZED', 'OWNER_REQUIRED', 'OWNER_IDENTITY_INVALID', 'OWNER_ROLE_INVALID',
  'OWNER_REPO_MISMATCH', 'OWNER_REPO_AMBIGUOUS', 'OWNER_WORKSPACE_MISMATCH',
  'MANAGER_NOT_IDLE', 'MANAGER_STATE_UNKNOWN', 'MANAGER_UNVERIFIED', 'MAIN_SESSION_REQUIRED', 'SESSION_REQUIRED',
  'SPACE_NOT_ACTIVE', 'SPACE_PAUSED', 'SPACE_ARCHIVED', 'HIVE_DISABLED',
])

function errorCode(error) {
  return typeof error?.code === 'string' && error.code.trim() !== '' ? error.code : 'DELIVERY_FAILED'
}

/** Callers may add a synchronization requirement (stricter), never attest that it is satisfied. */
function syncRequiredForCaller({ sync, syncRequired }) {
  const req = syncRequired !== undefined ? syncRequired : (sync && typeof sync === 'object' ? sync.required : undefined)
  return repoKey => {
    if (req === true) return true
    if (Array.isArray(req)) return req.includes(repoKey)
    return false
  }
}

function repoPlanItems(scope, repoKey) {
  return [...scope.items.values()].filter(item => item && item.repoKey === repoKey)
}

function itemSyncRequired(item) {
  if (!item || typeof item !== 'object') return false
  return item.syncRequired === true || item.synchronize === true || item.requiresSync === true || item.sync?.required === true
}

function itemSyncPartners(item) {
  if (!item || typeof item !== 'object') return []
  const raw = [item.syncWith, item.synchronizeWith, item.sync?.with, item.sync?.repos, item.sync?.partners]
  const out = []
  for (const entry of raw) {
    if (typeof entry === 'string' && entry.trim() !== '') out.push(entry.trim())
    else if (Array.isArray(entry)) for (const value of entry) if (typeof value === 'string' && value.trim() !== '') out.push(value.trim())
  }
  return out
}

/** Persisted trusted-plan attestation (written by plan refresh into the intake ledger, never a tool arg). */
function itemSyncPersistedSatisfied(item) {
  return item?.syncSatisfied === true || item?.sync?.satisfied === true || item?.synchronized === true
}

function itemIncompatibleReason(item) {
  if (!item || typeof item !== 'object') return null
  if (item.incompatible === true || item.incompatibility?.blocking === true) {
    return item.incompatibility?.reason ?? item.incompatibleReason ?? '计划或工单声明本仓交付存在未解决的不兼容条件'
  }
  const conflicts = Array.isArray(item.incompatibleWith) ? item.incompatibleWith : []
  if (conflicts.some(entry => typeof entry === 'string' && entry.trim() !== '')) {
    return `仓库候选声明与 ${conflicts.filter(Boolean).join(', ')} 存在未解除的不兼容`
  }
  return null
}

function explicitIncompatibleFor(repoKey, incompatibilities) {
  if (!Array.isArray(incompatibilities)) return null
  for (const entry of incompatibilities) {
    if (typeof entry === 'string' && entry === repoKey) return `调用方声明 ${repoKey} 存在未解决不兼容`
    if (entry && typeof entry === 'object' && entry.repoKey === repoKey) return entry.reason ?? `调用方声明 ${repoKey} 存在未解决不兼容`
  }
  return null
}

/**
 * Verify that a repository's declared synchronization requirement is satisfied by PERSISTED evidence:
 * 1) all requiring trusted plan items carry a persisted syncSatisfied flag, or
 * 2) every declared sync partner repository has a persisted delivered receipt in the main-settle
 *    ledger whose approved candidate matches that partner's current pinned candidate, or
 * 3) a #182 joint agreement applicable to this repository (pre-merge) is verified against this
 *    repository's exact current candidate commit.
 * Tool parameters (syncSatisfied / sync.satisfied) are ignored by design.
 */
async function verifySyncSatisfaction({ repoItems, repoKey, space, main, mainSettleStore, candidateStore, jointSource, planRepoKeys }) {
  const requiring = repoItems.filter(itemSyncRequired)
  const attestationItems = requiring.length > 0 ? requiring : repoItems
  if (attestationItems.length > 0 && attestationItems.every(itemSyncPersistedSatisfied)) {
    return { satisfied: true, evidence: ['trusted-plan:syncSatisfied'] }
  }
  const partnerSources = requiring.length > 0 ? requiring : repoItems
  const partners = [...new Set(partnerSources.flatMap(itemSyncPartners))]
  if (partners.length > 0) {
    const blockers = []
    const evidence = []
    for (const partner of partners) {
      if (partner === repoKey) { blockers.push('同步对象不能是本仓'); continue }
      if (!planRepoKeys.has(partner)) { blockers.push('同步对象 ' + partner + ' 不在主单可信计划范围内，无法核实'); continue }
      const rec = mainSettleStore.getActiveByRepo({ spaceId: space.id, mainKey: main.key, mainNumber: main.number, repoKey: partner })
      if (!rec || rec.status !== 'delivered' || rec.pendingWrite) { blockers.push('同步对象 ' + partner + ' 尚未完成正式交付'); continue }
      let partnerCandidate = null
      try { partnerCandidate = findMainCandidate(candidateStore, space, main.key, main.number, partner) } catch { partnerCandidate = null }
      if (!partnerCandidate || partnerCandidate.status !== 'prepared' || partnerCandidate.headCommit !== rec.approval?.candidateCommit) {
        blockers.push('同步对象 ' + partner + ' 的交付回执未绑定其当前固定候选'); continue
      }
      evidence.push('partner-delivered:' + partner + '@' + rec.approval.candidateCommit)
    }
    if (blockers.length === 0 && evidence.length === partners.length) return { satisfied: true, evidence }
    return { satisfied: false, reason: blockers[0] ?? '同步对象交付证据未满足' }
  }
  if (jointSource) {
    try {
      const candidate = findMainCandidate(candidateStore, space, main.key, main.number, repoKey)
      const joint = await evaluateJointCoverage({
        jointSource, candidateStore, spaceId: space.id, mainKey: main.key, mainNumber: main.number,
        repoKey, headCommit: candidate.headCommit, planRepoKeys,
      })
      const applicable = (joint.expectations ?? []).filter(exp => (exp.repos ?? []).includes(repoKey) && exp.phase !== 'post-delivery')
      if (joint.complete === true && applicable.length > 0 && applicable.every(exp => exp.verified === true)) {
        return { satisfied: true, evidence: applicable.map(exp => 'joint-evidence:' + exp.id) }
      }
      return { satisfied: false, reason: '联验证据尚未满足当前候选（' + (jointDeliveryBlocker(joint) || '缺少适用的合入前联验证据') + '）' }
    } catch (error) {
      return { satisfied: false, reason: '联验证据无法核实：' + String(error?.message ?? error) }
    }
  }
  return { satisfied: false, reason: '缺少可核实的落盘同步证据（可信计划未持久标记已满足、无同步对象交付回执、无绑定当前候选的合入前联验证据）' }
}

function expectedCommitForRepo(repoKey, candidate, candidates) {
  if (typeof candidates?.[repoKey] === 'string') return candidates[repoKey]
  if (candidates && typeof candidates.get === 'function' && typeof candidates.get(repoKey) === 'string') return candidates.get(repoKey)
  return typeof candidate === 'string' && candidate.trim() !== '' ? candidate : null
}

function repoFromReference(space, selector) {
  if (selector === null || selector === undefined || selector === '') return null
  const text = String(selector).trim()
  const short = text.replace(/^https:\/\/github\.com\//i, '').replace(/\.git$/, '')
  const repos = allSpaceRepos(space)
  const matches = repos.filter(binding => {
    const full = repositoryKey(binding)
    const ownerRepo = binding?.remote ? `${binding.remote.owner}/${binding.remote.repo}` : ''
    return full === text || ownerRepo === short || binding.workspaceId === text
  })
  if (matches.length !== 1) {
    throw new OwnerIntegrationAuthorityError('REPOSITORY_NOT_FOUND', `目标仓库 ${selector} 未唯一匹配本空间绑定仓库。`)
  }
  return repositoryKey(matches[0])
}

/** Evaluate cross-repo / external dependency gates from real plan dependency fields. */
function dependencyGate({ planItems, repoKey, space, main, mainSettleStore, deliveredRepoKeys }) {
  const repoItems = [...planItems.values()].filter(item => item.repoKey === repoKey)
  const unmet = []
  const missing = []
  for (const item of repoItems) {
    if (Array.isArray(item.dependenciesMissing) && item.dependenciesMissing.length > 0) {
      missing.push(...item.dependenciesMissing.map(String))
    }
    const deps = Array.isArray(item.dependencies) ? item.dependencies.filter(entry => typeof entry === 'string') : []
    for (const depKey of deps) {
      const depItem = planItems.get(depKey)
      if (depItem && depItem.repoKey !== repoKey) {
        const depRecord = mainSettleStore.getActiveByRepo({ spaceId: space.id, mainKey: main.key, mainNumber: main.number, repoKey: depItem.repoKey })
        const satisfied = depRecord?.status === 'delivered' || deliveredRepoKeys.has(depItem.repoKey)
        if (!satisfied) unmet.push(`${repoKey} 依赖 ${depKey}（${depItem.repoKey}）尚未完成正式交付`)
      }
    }
    const blockers = Array.isArray(item.dependencyBlockers) ? item.dependencyBlockers.map(String).filter(Boolean) : []
    for (const blocker of blockers) {
      const clearedBy = deps.some(depKey => {
        const depItem = planItems.get(depKey)
        if (!depItem || depItem.repoKey === repoKey) return false
        const depRecord = mainSettleStore.getActiveByRepo({ spaceId: space.id, mainKey: main.key, mainNumber: main.number, repoKey: depItem.repoKey })
        const delivered = depRecord?.status === 'delivered' || deliveredRepoKeys.has(depItem.repoKey)
        return delivered && blocker.includes(depKey)
      })
      if (!clearedBy) unmet.push(blocker.slice(0, 200))
    }
  }
  if (missing.length > 0) return { code: 'DEPENDENCY_UNVERIFIED', reason: `依赖列表不完整或不可核实（${missing[0]}），先核实依赖，不盲目交付。` }
  if (unmet.length > 0) return { code: 'DEPENDENCY_UNSATISFIED', reason: unmet[0] }
  return null
}

/**
 * Organize per-repository formal delivery for one trusted main issue.
 * - repo-owner caller: only its own bound repo, only while manager is idle, never across repos,
 *   and NEVER settles/closes the main issue (only reports read-only handoff to manager acceptance).
 * - manager caller: any repo in the trusted plan scope (or all scope repos when repo omitted);
 *   only the manager verifies and settles/closes the main issue once every gate passes.
 * Every repo is re-checked individually across ALL its trusted plan items for authority, candidate pin,
 * sync/incompatibility, dependency, joint evidence and #123 merge policy. Already-delivered repos
 * are proved read-only and never replayed. Authority, policy revision and space/Hive lifecycle are
 * re-verified after async work immediately before each persistent write.
 */
export async function organizeRepoFormalDelivery({
  space, intake, intakeStore, candidateStore, reviewStore = null, mainSettleStore, mergeAdapter, issueAdapter,
  exec = execFileAsync, agent, workspaceRegistry, sessionController, signal = undefined,
  authorizationStore = null, authorizeMergeModel = null, policyIssueKey = null, jointSource = null,
  repairStore = null,
  repo = null, candidate = null, candidates = null,
  sync = null, syncRequired = undefined, incompatibilities = null,
  reloadSpace = null, assertActive = null,
  beforeMerge = null, beforeClose = null, afterDelivered = null,
  releaseDeployStore = null, policyStore = null, issueReader = null,
}) {
  if (!space || !intake) throw new ReleaseError('ISSUE_MISMATCH', '缺少空间或主单接管登记。')
  const trusted = intakeStore.getTakeover({ repoKey: intake.repoKey, number: intake.number })
  if (!trusted || trusted.takeover?.state !== 'taken-over') throw new ReleaseError('TRUSTED_INTAKE_REQUIRED', '接管台账中没有该主单的有效接管登记，零写。')
  const main = mainIssueIdentity(intake)
  const initialScope = trustedScopeOf(trusted)
  const callerId = agent?.id ?? agent?.session?.id ?? ''
  const ownedBinding = allSpaceRepos(space).find(binding => binding?.owner?.sessionId === callerId && callerId !== '') ?? null

  const requestedRepoKey = repoFromReference(space, repo)
  let initialAuthority
  if (ownedBinding) {
    const ownerRepoKey = repositoryKey(ownedBinding)
    initialAuthority = await authorizeRepoToolCall({
      space, intake, agent, workspaceRegistry, sessionController, intakeStore,
      expectedRepoKey: requestedRepoKey ?? ownerRepoKey, signal,
    })
    if (initialAuthority.kind === 'repo-owner' && initialAuthority.repoKey !== ownerRepoKey) {
      throw new OwnerIntegrationAuthorityError('OWNER_REPO_MISMATCH', '负责人只能交付本仓。')
    }
  } else {
    initialAuthority = await authorizeRepoToolCall({
      space, intake, agent, workspaceRegistry, sessionController, intakeStore,
      expectedRepoKey: null, signal,
    })
  }

  const targetRepoKeys = initialAuthority.kind === 'repo-owner'
    ? [initialAuthority.repoKey]
    : (requestedRepoKey ? [requestedRepoKey] : [...initialScope.repoKeys])

  if (requestedRepoKey && !initialScope.repoKeys.has(requestedRepoKey)) {
    throw new ReleaseError('REPO_OUT_OF_SCOPE', `仓库 ${requestedRepoKey} 不在主单 ${main.key}#${main.number} 当前可信计划执行范围内，零写。`)
  }

  // Write-time re-verification (after async verification, immediately before any persistent write):
  // re-check Hive/space lifecycle (pause/archive/disable), fresh space state and current authority
  // (former owner or replaced manager are refused). Uses the latest store snapshot via reloadSpace.
  const preWriteAuthority = async (phase, repoKey) => {
    if (typeof assertActive === 'function') await assertActive(phase)
    const freshSpace = typeof reloadSpace === 'function' ? reloadSpace(space.id) : space
    if (!freshSpace) throw new OwnerIntegrationAuthorityError('SPACE_NOT_ACTIVE', '写前复核：空间登记已不存在或已停用，拒绝写入。')
    const current = await authorizeRepoToolCall({
      space: freshSpace, intake, agent, workspaceRegistry, sessionController, intakeStore,
      expectedRepoKey: initialAuthority.kind === 'repo-owner' ? repoKey : null, signal,
    })
    if (typeof assertActive === 'function') await assertActive(phase)
    const latestSpace = typeof reloadSpace === 'function' ? reloadSpace(space.id) : freshSpace
    if (!latestSpace || JSON.stringify(latestSpace) !== JSON.stringify(freshSpace)) {
      throw new OwnerIntegrationAuthorityError('CALLER_NOT_AUTHORIZED', '核实主管状态期间空间登记发生变化，本次写入已停止。')
    }
    if (initialAuthority.kind === 'repo-owner' && (current.kind !== 'repo-owner' || current.repoKey !== repoKey)) {
      throw new OwnerIntegrationAuthorityError('OWNER_REPO_MISMATCH', '写前复核：调用会话已不是 ' + repoKey + ' 的现任负责人，拒绝写入。')
    }
    if (initialAuthority.kind === 'manager' && current.kind !== 'manager') {
      throw new OwnerIntegrationAuthorityError('CALLER_NOT_AUTHORIZED', '写前复核：调用会话已不是当前登记主管，拒绝写入。')
    }
    return current
  }

  const callerSyncRequired = syncRequiredForCaller({ sync, syncRequired })
  const receiptMap = new Map()
  const deliveredRepoKeys = new Set()
  // #216: archive every real delivered result independently. A receipt failure is
  // surfaced on that repository and never rolls back, replaces, or repeats the merge.
  const annotateArchive = async result => {
    if (typeof afterDelivered !== 'function') return result
    try {
      const annotated = await afterDelivered(result)
      return annotated?.archive ? { ...result, archive: annotated.archive } : result
    } catch (error) {
      return { ...result, archive: { ready: false, status: 'failed', errorCode: String(error?.code ?? 'ARCHIVE_WRITE_FAILED'), gap: '动作回执存档失败，真实交付事实保留，待补写；不重放合入。' } }
    }
  }
  const archiveFields = annotated => annotated?.archive ? { archive: annotated.archive, archivePending: annotated.archive.ready !== true } : {}

  const processRepo = async repoKey => {
    const pin = expectedCommitForRepo(repoKey, candidate, candidates)
    let repoGateEvidence = {}
    const emit = entry => {
      receiptMap.set(repoKey, { repoKey, delivered: false, reused: false, ...repoGateEvidence, ...entry })
    }

    // Per-repository fresh authority verification (re-reads manager idle state and current role).
    try {
      await authorizeRepoToolCall({
        space, intake, agent, workspaceRegistry, sessionController, intakeStore,
        expectedRepoKey: initialAuthority.kind === 'repo-owner' ? repoKey : null, signal,
      })
    } catch (error) {
      if (initialAuthority.kind === 'repo-owner' && error instanceof OwnerIntegrationAuthorityError) throw error
      emit({ status: 'rejected', code: errorCode(error), reason: String(error?.message ?? error) })
      return
    }

    const trustedNow = intakeStore.getTakeover({ repoKey: intake.repoKey, number: intake.number })
    const scopeNow = trustedScopeOf(trustedNow)
    if (!scopeNow.repoKeys.has(repoKey)) {
      emit({ status: 'rejected', code: 'REPO_OUT_OF_SCOPE', reason: `仓库 ${repoKey} 已不在主单当前可信计划执行范围内。` })
      return
    }
    // ALL trusted plan items of this repository are authoritative (never just the first one).
    const repoItems = repoPlanItems(scopeNow, repoKey)
    if (repoItems.length === 0) {
      emit({ status: 'rejected', code: 'REPO_OUT_OF_SCOPE', reason: `仓库 ${repoKey} 没有可信计划项。` })
      return
    }

    // Dependency gate (cross-repo dependencies inside the plan resolve across passes).
    const depBlocker = dependencyGate({ planItems: scopeNow.items, repoKey, space, main, mainSettleStore, deliveredRepoKeys })
    if (depBlocker) {
      emit({ status: 'waiting', code: depBlocker.code, reason: depBlocker.reason })
      return
    }

    // Read-only incompatibility and sync gates over ALL same-repo trusted plan items
    // run before requirement rejection on not-yet-delivered repos (zero approval, zero write),
    // so declared waits remain visible even when an extra waiting item lacks a takeover body.
    const existingPre = mainSettleStore.getActiveByRepo({ spaceId: space.id, mainKey: main.key, mainNumber: main.number, repoKey })
    const alreadyDeliveredPre = Boolean(existingPre?.status === 'delivered' && !existingPre.pendingWrite)
    if (!alreadyDeliveredPre) {
      const incompatReasons = repoItems.map(itemIncompatibleReason).filter(Boolean)
      const explicitIncompat = explicitIncompatibleFor(repoKey, incompatibilities)
      const incompatReason = explicitIncompat ?? (incompatReasons.length > 0 ? incompatReasons.join('；') : null)
      if (incompatReason) {
        emit({ status: 'waiting', code: 'INCOMPATIBLE_PENDING', reason: `${incompatReason}；本仓等待，不阻塞兼容仓。` })
        return
      }
      const requiresSync = callerSyncRequired(repoKey) || repoItems.some(itemSyncRequired)
      if (requiresSync) {
        const verdict = await verifySyncSatisfaction({
          repoItems, repoKey, space, main, mainSettleStore, candidateStore, jointSource, planRepoKeys: scopeNow.repoKeys,
        })
        if (!verdict.satisfied) {
          emit({
            status: 'waiting', code: 'SYNC_REQUIRED_PENDING',
            reason: `Issue/可信计划要求 ${repoKey} 同步交付，但落盘证据未证明同步已满足（${verdict.reason}）；调用参数不能自证同步已满足；本仓等待，其他可独立交付的仓先行。`,
          })
          return
        }
        repoGateEvidence = { syncEvidence: verdict.evidence }
      }
    }

    // #183: report-only and PR-only repositories are delivered by their own evidence
    // (posted report receipt / live verified PR). They never gain a formal merge,
    // publish or deploy condition; formal-merge repositories additionally verify
    // every publish/deploy requirement before being accepted as delivered.
    const acceptanceInput = {
      space, trusted: trustedNow, repoKey, mainKey: main.key, intakeStore, candidateStore,
      mainSettleStore, releaseDeployStore, policyStore, issueReader, issueAdapter,
      mergeAdapter,
    }
    const initialAcceptance = await verifyRepoAcceptance(acceptanceInput)
    const deliverableKind = initialAcceptance.requirements?.deliverable ?? null
    const acceptanceCode = reason => String(reason ?? 'delivery-pending').replace(/[^A-Za-z0-9]+/g, '_').toUpperCase()
    // Original text missing/truncated, remote identity mismatch or unclear obligations
    // never fall into default merge: zero approval, zero merge, zero write.
    if (initialAcceptance.requirements?.unreadable || initialAcceptance.requirements?.invalid
      || ['requirement-unreadable', 'requirement-invalid', 'requirement-ambiguous'].includes(String(initialAcceptance.reason ?? ''))) {
      emit({ status: 'rejected', code: acceptanceCode(initialAcceptance.reason ?? 'requirement-unreadable'), delivered: false, candidateCommit: null, deliveryKind: null, reason: initialAcceptance.detail ?? '原单要求或身份无法核实；零批准、零合入、零写。', acceptance: initialAcceptance })
      return
    }
    if (deliverableKind === 'report' || deliverableKind === 'pr') {
      if (initialAcceptance.status !== 'delivered') {
        emit({ status: 'waiting', code: acceptanceCode(initialAcceptance.reason ?? (deliverableKind + '-pending')), reason: initialAcceptance.detail ?? String(initialAcceptance.reason ?? ''), candidateCommit: initialAcceptance.commit ?? null, deliveryKind: deliverableKind, acceptance: initialAcceptance })
        return
      }
      emit({
        status: 'delivered', code: deliverableKind === 'report' ? 'REPORT_DELIVERED' : 'PR_DELIVERED', delivered: true, reused: true,
        candidateCommit: initialAcceptance.commit ?? null, deliveryKind: deliverableKind,
        prNumber: initialAcceptance.prNumber ?? null, deliveryId: initialAcceptance.deliveryId ?? null, mergeCommit: null,
        reason: deliverableKind === 'report' ? '原单要求的调研报告已发布并核实回执（无需代码合入、发布或部署）。' : '原单仅要求 PR；真实 PR 已按固定候选/目标/递交分支读回核实（不追加正式合入、发布或部署条件）。',
        acceptance: initialAcceptance,
      })
      deliveredRepoKeys.add(repoKey)
      return
    }

    let candidateRecord = null
    try {
      candidateRecord = findMainCandidate(candidateStore, space, main.key, main.number, repoKey)
    } catch (error) {
      emit({ status: 'waiting', code: errorCode(error), reason: String(error?.message ?? error) })
      return
    }
    if (pin && candidateRecord.headCommit !== pin) {
      emit({
        status: 'rejected', code: 'CANDIDATE_MOVED_SINCE_APPROVAL',
        reason: `指定/旧候选 ${pin} 已不是 ${repoKey} 当前候选 ${candidateRecord.headCommit}；拒绝旧候选，零写入。`,
        candidateCommit: candidateRecord.headCommit,
      })
      return
    }

    // Already-delivered repository: normally prove read-only and never replay. #215 exception: ONLY when
    // this repo has an active post-delivery repair whose passed re-review produced a changed source
    // candidate, the current prepared final candidate is a NEW PR (old merged PR retained), and a fresh
    // authorization/policy evaluation succeeds below, this repo alone may be delivered again.
    const existing = mainSettleStore.getActiveByRepo({ spaceId: space.id, mainKey: main.key, mainNumber: main.number, repoKey })
    let repairRedelivery = null
    if (existing?.status === 'delivered' && !existing.pendingWrite && repairStore && typeof repairStore.list === 'function') {
      const deliveredOld = mainSettleStore.getById?.(existing.id) ?? existing
      if (candidateRecord?.status === 'prepared' && candidateRecord.headCommit !== existing.approval?.candidateCommit
        && candidateRecord.pr?.number && candidateRecord.pr.number !== existing.pr?.number) {
        for (const repair of repairStore.list()) {
          if (repair.spaceId !== space.id || repair.mainKey !== main.key || repair.mainNumber !== main.number || repair.repoKey !== repoKey) continue
          if (repair.status !== 'review-passed') continue
          const reviewedCommit = repair.candidate?.commit ?? null
          if (!reviewedCommit || reviewedCommit === repair.original?.candidateCommit) continue
          const source = (candidateRecord.sources ?? []).find(item => item.candidateCommit === reviewedCommit && (repair.review?.reviewId ? item.reviewId === repair.review.reviewId : false))
          if (!source) continue
          const sourceReview = reviewStore?.getById?.(source.reviewId) ?? null
          if (!sourceReview || sourceReview.status !== 'passed' || sourceReview.currentCandidate?.commit !== reviewedCommit) continue
          if (repair.review?.reviewId && sourceReview.id !== repair.review.reviewId) continue
          repairRedelivery = { repair, sourceReview, oldDeliveryId: existing.id, oldPrNumber: existing.pr?.number ?? null }
          break
        }
      }
    }
    if (existing?.status === 'delivered' && !existing.pendingWrite && !repairRedelivery) {
      try {
        const result = await deliverApprovedRepo({
          space, intake, intakeStore, repoKey, candidateStore, reviewStore, mainSettleStore,
          mergeAdapter, issueAdapter, exec, jointSource: null,
        })
        if (result.proof?.proved !== true) {
          emit({ status: 'held', code: result.proof?.reason ?? 'MERGE_UNCONFIRMED', reused: true, deliveryId: existing.id, reason: '保留既有交付回执，当前合入状态尚未核实，未重放。' })
          return
        }
        const record = result.record ?? existing
        const annotated = await annotateArchive({ ...result, record })
        const acceptance = await verifyRepoAcceptance({ ...acceptanceInput, trusted: intakeStore.getTakeover({ repoKey: intake.repoKey, number: intake.number }) ?? trustedNow })
        if (acceptance.status !== 'delivered') {
          emit({
            status: 'held', code: acceptanceCode(acceptance.reason), reused: true, delivered: true,
            candidateCommit: record.approval?.candidateCommit ?? record.delivery?.head,
            deliveryId: record.id, mergeCommit: record.delivery?.headAfter ?? record.delivery?.head ?? null, deliveryKind: 'merge',
            reason: (annotated.archivePending ? '本仓已成功交付且不重放；必要动作回执尚未存档。' : '本仓正式合入已确认；') + (acceptance.detail ?? String(acceptance.reason ?? '整体验收尚待核实。')),
            acceptance, ...archiveFields(annotated),
          })
          deliveredRepoKeys.add(repoKey)
          return
        }
        emit({
          status: 'delivered', code: 'ALREADY_DELIVERED', reused: true, delivered: true,
          candidateCommit: record.approval?.candidateCommit ?? record.delivery?.head,
          deliveryId: record.id, mergeCommit: record.delivery?.headAfter ?? record.delivery?.head ?? null, deliveryKind: 'merge',
          reason: annotated.archivePending ? '本仓已成功交付且不重放；必要动作回执尚未存档，待补写后再交付验收。' : '本仓已成功交付；只读核实合入事实，不重放。',
          acceptance, ...archiveFields(annotated),
        })
        deliveredRepoKeys.add(repoKey)
      } catch (error) {
        const code = errorCode(error)
        if (AUTHORITY_STOP_CODES.has(code)) throw error
        if (code === 'MAIN_ALREADY_CLOSED') {
          emit({
            status: 'delivered', code: 'ALREADY_DELIVERED', reused: true, delivered: true,
            candidateCommit: existing.approval?.candidateCommit ?? null, deliveryId: existing.id,
            mergeCommit: existing.delivery?.headAfter ?? existing.delivery?.head ?? null, prNumber: existing.pr?.number ?? null,
            reason: '主单已关闭，本仓既有交付回执保持不变，未重放。',
          })
          deliveredRepoKeys.add(repoKey)
        } else {
          emit({ status: 'held', code, reason: String(error?.message ?? error) })
        }
      }
      return
    }

    // #182 joint gate for this repo: pre-merge/unknown applicability block, post-delivery does not block delivery.
    if (jointSource) {
      try {
        const joint = await evaluateJointCoverage({
          jointSource, candidateStore, spaceId: space.id, mainKey: main.key, mainNumber: main.number,
          repoKey, headCommit: candidateRecord.headCommit, planRepoKeys: scopeNow.repoKeys,
        })
        if (joint.complete !== true) {
          emit({
            status: 'waiting',
            code: jointHasUnknownApplicability(joint) ? 'JOINT_APPLICABILITY_UNKNOWN' : 'JOINT_EVIDENCE_REQUIRED',
            reason: '联验证据门禁未通过（' + (jointDeliveryBlocker(joint) || '待补齐本仓联验证据') + '）。',
            candidateCommit: candidateRecord.headCommit,
          })
          return
        }
      } catch (error) {
        const code = errorCode(error)
        if (AUTHORITY_STOP_CODES.has(code)) throw error
        emit({ status: 'held', code, reason: String(error?.message ?? error) })
        return
      }
    }



    // Authorization: reuse matching native-user-turn approval, otherwise authorize via #123 preset policy.
    // Preset-policy approvals always re-run current #123 policy on the current candidate; the authority
    // and policy revision are re-checked again after async evaluation, right before the approval write.
    try {
      const nativeReusable = existing && existing.status === 'approved' && !existing.pendingWrite
        && existing.approval?.source?.kind === 'native-user-turn'
        && existing.candidateId === candidateRecord.id && existing.approval?.candidateCommit === candidateRecord.headCommit
        && existing.approval?.targetBranch === candidateRecord.targetBranch
      if (!nativeReusable) {
        await authorizeRepoDeliveryByPreset({
          space, intake, intakeStore, repoKey, candidateCommit: candidateRecord.headCommit,
          candidateStore, reviewStore, mainSettleStore, mergeAdapter,
          authorizationStore, authorizeMergeModel,
          policyIssueKey: policyIssueKey ?? (main.key + '#' + main.number),
          jointSource, exec,
          assertPreWrite: () => preWriteAuthority('approve', repoKey),
        })
      }
    } catch (error) {
      const code = errorCode(error)
      if (existing && existing.status === 'approved' && (code === 'MERGE_FORBIDDEN_BY_POLICY' || code === 'MERGE_POLICY_CONFIRM_REQUIRED')) {
        mainSettleStore.hold(existing.id, { code, detail: String(error?.message ?? error).slice(0, 500) })
      }
      if (AUTHORITY_STOP_CODES.has(code)) throw error
      const resolvedStatus = ['JOINT_APPLICABILITY_UNKNOWN', 'JOINT_EVIDENCE_REQUIRED', 'MERGE_POLICY_CONFIRM_REQUIRED', 'CANDIDATE_NOT_FOUND'].includes(code) ? 'waiting' : 'held'
      emit({ status: resolvedStatus, code, reason: String(error?.message ?? error), candidateCommit: candidateRecord.headCommit })
      return
    }

    try {
      const result = await deliverApprovedRepo({
        space, intake, intakeStore, repoKey, candidateStore, reviewStore, mainSettleStore,
        mergeAdapter, issueAdapter, exec, jointSource,
        authorizationStore, authorizeMergeModel,
        policyIssueKey: policyIssueKey ?? (main.key + '#' + main.number),
        assertPreWrite: async ({ phase, candidateCommit }) => {
          try {
            await preWriteAuthority(phase, repoKey)
          } catch (error) {
            if (phase === 'merge-seal' && error?.code === 'MANAGER_NOT_IDLE') {
              throw new OwnerIntegrationAuthorityError(error.code, error.message +
                ` ${repoKey} 候选 ${candidateCommit} 已有批准记录，本次未发起合入。主管空闲后，请用同一主单、仓库和候选重新调用 hive_organize_repo_delivery，届时会重新核验权限和候选。`)
            }
            throw error
          }
        },
        beforeMerge,
      })
      const record = result.record
      if (result.delivered) {
        const annotated = await annotateArchive(result)
        const acceptance = await verifyRepoAcceptance({ ...acceptanceInput, trusted: intakeStore.getTakeover({ repoKey: intake.repoKey, number: intake.number }) ?? trustedNow })
        if (acceptance.status !== 'delivered') {
          emit({
            status: 'held', code: acceptanceCode(acceptance.reason), delivered: true, reused: Boolean(result.reused),
            candidateCommit: record.approval.candidateCommit, deliveryId: record.id, prNumber: record.pr?.number ?? null,
            mergeCommit: record.delivery?.headAfter ?? record.delivery?.head ?? null, deliveryKind: 'merge',
            reason: (annotated.archivePending ? '真实合入已确认，未重放；必要动作回执尚未存档。' : '真实合入已确认；') + (acceptance.detail ?? String(acceptance.reason ?? '整体验收尚待核实。')),
            acceptance, ...archiveFields(annotated),
          })
          deliveredRepoKeys.add(repoKey)
        } else emit({
          status: 'delivered', code: result.reused ? 'ALREADY_DELIVERED' : 'DELIVERED',
          delivered: true, reused: Boolean(result.reused), repairRedelivery: Boolean(repairRedelivery),
          previousDeliveryId: repairRedelivery?.oldDeliveryId ?? null, previousPrNumber: repairRedelivery?.oldPrNumber ?? null,
          candidateCommit: record.approval.candidateCommit, deliveryId: record.id, prNumber: record.pr?.number ?? null,
          mergeCommit: record.delivery?.headAfter ?? record.delivery?.head ?? null, deliveryKind: 'merge',
          reason: annotated.archivePending ? '真实合入已确认，未重放；必要动作回执尚未存档，待补写后再交付验收。' : (result.reused ? '已合入，读回核实回执，未重放。' : '合入并读回证明通过。'),
          acceptance, ...archiveFields(annotated),
        })
        deliveredRepoKeys.add(repoKey)
      } else {
        emit({
          status: result.held ? 'held' : 'waiting', code: result.reason ?? record.holdReason?.code ?? 'DELIVERY_HELD',
          reason: record.holdReason?.detail ?? '本仓合入未确认，保留待核实，零重发。',
          candidateCommit: record.approval.candidateCommit, deliveryId: record.id,
        })
      }
    } catch (error) {
      const code = errorCode(error)
      if (AUTHORITY_STOP_CODES.has(code)) throw error
      if ((code === 'MERGE_FORBIDDEN_BY_POLICY' || code === 'MERGE_POLICY_CONFIRM_REQUIRED') && existing?.status === 'approved' && !repairRedelivery) {
        mainSettleStore.hold(existing.id, { code, detail: String(error?.message ?? error).slice(0, 500) })
      }
      emit({
        status: WAITING_CODES.has(code) || code === 'MERGE_FORBIDDEN_BY_POLICY' || code === 'MERGE_POLICY_CONFIRM_REQUIRED' ? 'held' : 'failed',
        code, reason: String(error?.message ?? error), candidateCommit: candidateRecord.headCommit,
      })
    }
  }

  // Multi-pass over retriable waits: independent repos go first; once a sync partner or
  // dependency repo delivers in pass k, dependent repos are attempted in pass k+1.
  let pending = [...targetRepoKeys]
  const maxPasses = Math.max(1, targetRepoKeys.length + 1)
  for (let pass = 0; pass < maxPasses && pending.length > 0; pass += 1) {
    const beforeDelivered = deliveredRepoKeys.size
    const nextPending = []
    for (const repoKey of pending) {
      await processRepo(repoKey)
      const outcome = receiptMap.get(repoKey)
      if (outcome?.status === 'waiting' && (outcome.code === 'DEPENDENCY_UNSATISFIED' || outcome.code === 'SYNC_REQUIRED_PENDING')) nextPending.push(repoKey)
    }
    pending = nextPending
    if (deliveredRepoKeys.size === beforeDelivered) break
  }

  // Whole-main settlement/acceptance is MANAGER-only: a repository owner never settles or closes the
  // main issue; when the whole scope + joint gates look satisfied it only reports a read-only
  // handoff (awaitingManagerAcceptance) for the manager to verify and accept.
  let awaitingManagerAcceptance = false
  let settlement = { settled: false, closed: false, remaining: [...initialScope.repoKeys], remainingReasons: {}, summary: null }
  let settleError = null
  if (initialAuthority.kind === 'manager') {
    try {
      await preWriteAuthority('settle-pre', null)
      settlement = await settleMainIssue({
        space, intake, intakeStore, candidateStore, mainSettleStore, mergeAdapter, issueAdapter,
        exec, jointSource, repairStore, releaseDeployStore, policyStore, issueReader,
        assertPreWrite: () => preWriteAuthority('close-main-seal', null),
        beforeClose,
      })
    } catch (error) {
      const code = errorCode(error)
      if (AUTHORITY_STOP_CODES.has(code)) throw error
      settleError = { code, reason: String(error?.message ?? error) }
      try {
        const prior = mainSettleStore.getSummary?.({ spaceId: space.id, mainKey: main.key, mainNumber: main.number })
        if (prior?.status === 'settled' && (prior.remaining ?? []).length === 0 && prior.mainClose) {
          settlement = { settled: true, closed: true, reused: true, remaining: [], remainingReasons: {}, summary: prior }
        } else {
          settlement.summary = buildDeliverySummary({ space, intake, trusted: intakeStore.getTakeover({ repoKey: intake.repoKey, number: intake.number }), candidateStore, mainSettleStore })
          settlement.remaining = settlement.summary.remaining
        }
      } catch { /* summary best effort */ }
    }
  } else {
    // Owner read-only handoff summary: never persists a settled summary and never closes the main issue.
    const trustedAfter = intakeStore.getTakeover({ repoKey: intake.repoKey, number: intake.number })
    const scopeAfter = trustedScopeOf(trustedAfter)
    const acceptanceByRepo = new Map()
    for (const repoKey of scopeAfter.repoKeys) {
      try {
        acceptanceByRepo.set(repoKey, await verifyRepoAcceptance({ space, trusted: trustedAfter, repoKey, mainKey: main.key, intakeStore, candidateStore, mainSettleStore, releaseDeployStore, policyStore, issueReader, issueAdapter, mergeAdapter }))
      } catch (error) {
        acceptanceByRepo.set(repoKey, { status: 'pending', repoKey, reason: error?.code ?? 'acceptance-unreadable', detail: String(error?.message ?? error) })
      }
    }
    const readSummary = buildDeliverySummary({ space, intake, trusted: trustedAfter, candidateStore, mainSettleStore, persist: false, acceptanceByRepo })
    const remainingSet = new Set(readSummary.remaining ?? [])
    const remainingReasonsOut = {}
    for (const row of readSummary.repos ?? []) {
      if (row.status !== 'delivered' && !remainingReasonsOut[row.repoKey]) remainingReasonsOut[row.repoKey] = row.status ?? 'not-delivered'
    }
    if (jointSource && scopeAfter.repoKeys.size > 0) {
      const expectedCommits = new Map()
      for (const [repoKey, acceptance] of acceptanceByRepo) {
        if (acceptance?.status === 'delivered' && acceptance.commit) expectedCommits.set(repoKey, acceptance.commit)
      }
      try {
        const assessment = await assessJointForSettlement({
          jointSource, spaceId: space.id, mainKey: main.key, mainNumber: main.number,
          planRepoKeys: scopeAfter.repoKeys, expectedCommits,
        })
        for (const [repoKey, reason] of assessment.reasons.entries()) {
          if (!remainingReasonsOut[repoKey]) remainingReasonsOut[repoKey] = reason
          if (!remainingSet.has(repoKey)) remainingSet.add(repoKey)
        }
      } catch (error) {
        for (const repoKey of scopeAfter.repoKeys) {
          if (!remainingSet.has(repoKey)) remainingSet.add(repoKey)
          if (!remainingReasonsOut[repoKey]) remainingReasonsOut[repoKey] = 'joint-assessment-unreadable'
        }
      }
    }
    settlement = {
      settled: false, closed: false, ownerReadOnly: true,
      remaining: [...remainingSet], remainingReasons: remainingReasonsOut, summary: readSummary,
    }
    const everyDelivered = (readSummary.remaining ?? []).length === 0 && (readSummary.repos ?? []).length > 0
    const mainClosedNow = Boolean(trustedAfter.issueState === 'CLOSED' || readSummary.mainClose)
    awaitingManagerAcceptance = everyDelivered && remainingSet.size === 0 && scopeAfter.repoKeys.size > 0 && !mainClosedNow
  }

  const remaining = Array.isArray(settlement.remaining) ? settlement.remaining : []
  const remainingReasons = settlement.remainingReasons ?? {}
  const postDeliveryPending = Object.values(remainingReasons).some(code => code === 'joint-post-delivery-pending')
  const deliveredCount = perRepoDeliveredCount(receiptMap)
  const summary = settlement.summary ?? mainSettleStore.getSummary({ spaceId: space.id, mainKey: main.key, mainNumber: main.number }) ?? null
  const mainClosed = Boolean(settlement.closed || summary?.mainClose)
  const managerAcceptanceReady = Boolean(initialAuthority.kind === 'manager' && settlement.settled && mainClosed)
  const perRepo = targetRepoKeys.map(repoKey => receiptMap.get(repoKey)).filter(Boolean)
  const everyRepoDelivered = [...initialScope.repoKeys].every(key => deliveredRepoKeys.has(key) || mainSettleStore.getActiveByRepo({ spaceId: space.id, mainKey: main.key, mainNumber: main.number, repoKey: key })?.status === 'delivered')
  const anyDelivered = deliveredCount > 0 || (summary?.repos ?? []).some(row => row?.status === 'delivered')
  let overallStatus
  if (initialAuthority.kind === 'repo-owner') {
    if (mainClosed) overallStatus = 'manager-acceptance'
    else if (awaitingManagerAcceptance) overallStatus = 'awaiting-manager-acceptance'
    else if (postDeliveryPending && everyRepoDelivered) overallStatus = 'pending-joint'
    else overallStatus = anyDelivered ? 'partial' : 'pending'
  } else {
    overallStatus = managerAcceptanceReady ? 'manager-acceptance'
      : (postDeliveryPending && everyRepoDelivered ? 'pending-joint' : (deliveredCount > 0 ? 'partial' : 'pending'))
  }
  const receipts = Object.fromEntries(perRepo.map(entry => [entry.repoKey, entry]))
  const archivePending = perRepo.some(entry => entry.delivered === true && entry.archive && entry.archive.ready !== true)
  if (archivePending) overallStatus = 'archive-pending'
  const acceptanceReady = managerAcceptanceReady && !archivePending
  const awaitingAcceptance = awaitingManagerAcceptance && !archivePending

  return {
    kind: initialAuthority.kind,
    main: { key: main.key, number: main.number },
    requestedRepo: requestedRepoKey,
    perRepo,
    receipts,
    overallStatus,
    managerAcceptanceReady: acceptanceReady,
    awaitingManagerAcceptance: awaitingAcceptance,
    archivePending,
    postDeliveryPending,
    settled: Boolean(settlement.settled),
    closed: mainClosed,
    remaining,
    remainingReasons,
    summary,
    settleError,
    handoff: initialAuthority.kind === 'repo-owner' ? { to: 'manager', awaitingManagerAcceptance: awaitingAcceptance, mainClosed, ...(archivePending ? { archivePending: true } : {}) } : null,
  }
}

function perRepoDeliveredCount(receiptMap) {
  return [...receiptMap.values()].filter(item => item.delivered).length
}
