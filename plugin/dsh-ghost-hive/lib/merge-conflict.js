// Ghost Hive iteration merge-conflict routing and resubmission gating (T34 / #43, Q49–50).
// Internal interface — no new model-visible tools: conflicts are recorded while the
// protected merge refuses, the routing decision names the actor sessions, and the
// existing merge path gates re-entry. Ordinary conflicts go to the later-merging
// issue's ORIGINAL executor session (which edits only its own worktree scene);
// repository design/contract surfaces go to that repository's owner; cross-repo
// interfaces coordinate the associated bound repositories' owners (trusted
// association = bindings of the same space); product / beyond-authorization
// changes only mark the affected merge pending-decision and modify nothing.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import { allSpaceRepos, repositoryKey } from './multi-repo.js'
import { probeRequest, readSessionEvents } from './execution.js'
import { runIsolatedReviewTest } from './review/isolated-rerun.js'

const execFileAsync = promisify(execFile)
const COMMAND_DIGEST_REF_RE = /^sha256:([0-9a-f]{64})$/
const SAFE_ERROR_CODE_RE = /^[A-Z0-9_]+$/

function formatRerunFailure(error) {
  const code = error?.code
  if (typeof code === 'number' && Number.isInteger(code)) return `退出码 ${code}`
  if (typeof code === 'string' && SAFE_ERROR_CODE_RE.test(code)) return `错误码 ${code}`
  return '异常'
}

export class MergeConflictError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'MergeConflictError'
    this.code = code
  }
}

function clip(text, limit = 400) {
  const value = String(text ?? '')
  return value.length <= limit ? value : `${value.slice(0, limit)}…`
}

function ownerRef(repo) {
  return {
    id: repo?.owner?.id ?? '',
    displayName: repo?.owner?.displayName ?? '',
    sessionId: repo?.owner?.sessionId ?? null,
  }
}

/** The ONE current real executor session of an execution record — ordinary conflicts are
 *  delivered only there, never broadcast to the original session or the whole lineage. */
function currentExecutorSession(execution) {
  return typeof execution?.sessionId === 'string' && execution.sessionId !== '' ? execution.sessionId : null
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

const PROPOSAL_KINDS = new Set(['ordinary', 'repo-design', 'cross-repo', 'product'])

/**
 * Decide who resolves a recorded integration-merge conflict.
 * proposal.kind:
 *  - ordinary:   default for same-repo overlap; target = the later issue's executor session lineage.
 *  - repo-design: a repository design/contract surface is contested; target = that repo's owner.
 *  - cross-repo: a cross-repo interface is contested; targets = owners of the associated bound
 *    repos named in proposal.associatedRepoKeys (trusted association = same-space bindings).
 *  - product:    product-level or beyond-authorization change; no session target, the merge stays
 *    pending-decision until the user decides; nothing is modified automatically.
 */
export function classifyMergeConflictRoute({ space, intake, execution, priorMerged, conflictedFiles, proposal }) {
  const kind = proposal?.kind ?? 'ordinary'
  if (!PROPOSAL_KINDS.has(kind)) {
    throw new MergeConflictError('ROUTE_KIND_INVALID', `未知冲突路由类别 ${kind}；只接受 ordinary/repo-design/cross-repo/product。`)
  }
  const repos = allSpaceRepos(space ?? {})
  const ownRepo = repos.find(repo => repositoryKey(repo) === intake?.repoKey)
  const reason = isNonEmptyString(proposal?.reason) ? proposal.reason.trim() : ''
  const overlap = (priorMerged ?? []).map(previous => ({
    mergeId: previous.id,
    issueKey: previous.issueKey,
    repoKey: previous.repoKey,
    files: (previous.checks?.affectedFiles ?? []).filter(file => conflictedFiles.includes(file)),
  })).filter(entry => entry.files.length > 0)

  if (kind === 'product') {
    if (reason === '') throw new MergeConflictError('ROUTE_REASON_REQUIRED', '产品/超授权冲突必须写明待决原因，不能只标待决。')
    return {
      status: 'pending-decision',
      route: { kind: 'user-decision', targetSessionIds: [], targetRepoKeys: [], decidedBy: null, reason },
      overlap,
      associatedOwners: [],
    }
  }

  if (kind === 'ordinary') {
    const session = currentExecutorSession(execution)
    if (session === null) {
      throw new MergeConflictError('EXECUTOR_UNKNOWN', `工单 ${intake?.issueKey ?? '?'} 没有登记当前执行会话，无法把普通冲突交回原执行者。`)
    }
    const overlapNote = overlap.length > 0 ? `与已合入 ${overlap.map(entry => entry.issueKey).join('、')} 的重叠文件：${[...new Set(overlap.flatMap(entry => entry.files))].join(', ')}` : '无可定位的重叠合入记录，按实际试合并冲突处理'
    return {
      status: 'routed',
      route: { kind: 'ordinary', targetSessionIds: [session], targetRepoKeys: [intake.repoKey], decidedBy: null, reason: reason === '' ? `普通冲突：${overlapNote}；由后合入工单当前执行会话只改本工单现场解决。` : reason },
      overlap,
      associatedOwners: [],
    }
  }

  // repo-design and cross-repo both route through repository owners.
  if (!ownRepo) {
    throw new MergeConflictError('REPO_NOT_BOUND', `空间「${space?.name ?? space?.id}」未绑定工单仓库 ${intake?.repoKey}；无法定位负责人。`)
  }
  if (kind === 'repo-design') {
    if (reason === '') throw new MergeConflictError('ROUTE_REASON_REQUIRED', '仓内设计/契约冲突必须写明涉及的模块或契约。')
    return {
      status: 'awaiting-owner',
      route: { kind: 'repo-owner', targetSessionIds: ownerRef(ownRepo).sessionId ? [ownerRef(ownRepo).sessionId] : [], targetRepoKeys: [intake.repoKey], decidedBy: null, reason },
      overlap,
      associatedOwners: [],
    }
  }

  // cross-repo: every associated repo must be EXPLICITLY named and bound in THIS space (trusted
  // association). A missing association is pending verification with the contested repo's own
  // owner only — never a broadcast to every bound repository.
  if (!Array.isArray(proposal?.associatedRepoKeys) || proposal.associatedRepoKeys.length === 0) {
    if (reason === '') throw new MergeConflictError('ROUTE_REASON_REQUIRED', '跨仓接口冲突必须写明接口与受影响面。')
    const own = ownerRef(ownRepo)
    return {
      status: 'awaiting-owner',
      route: {
        kind: 'cross-repo',
        targetSessionIds: own.sessionId ? [own.sessionId] : [],
        targetRepoKeys: [intake.repoKey],
        decidedBy: null,
        reason: `${reason}；跨仓关联未显式登记，先交本仓负责人，关联仓库待核实，不广播。`,
      },
      overlap,
      associatedOwners: [],
    }
  }
  const associated = []
  for (const key of proposal.associatedRepoKeys) {
    const repo = repos.find(item => repositoryKey(item) === key)
    if (!repo) {
      throw new MergeConflictError('ASSOCIATION_UNTRUSTED', `关联仓库 ${key} 未绑定在本空间内；跨仓接口只按可信关联（同空间显式登记）协调，不联络未知仓库。`)
    }
    if (repositoryKey(repo) !== intake.repoKey) associated.push(repo)
  }
  const targets = [...new Set([ownerRef(ownRepo), ...associated.map(ownerRef)].filter(ref => ref.sessionId))].map(ref => ref.sessionId)
  if (reason === '') throw new MergeConflictError('ROUTE_REASON_REQUIRED', '跨仓接口冲突必须写明接口与受影响面。')
  return {
    status: 'awaiting-owner',
    route: { kind: 'cross-repo', targetSessionIds: targets, targetRepoKeys: [intake.repoKey, ...associated.map(repositoryKey)], decidedBy: null, reason },
    overlap,
    associatedOwners: associated.map(ownerRef),
  }
}

/**
 * Record one refused merge attempt as a conflict with its routing decision and the
 * original event receipts (PR receipt + merge-attempt error). Idempotent per
 * (executionPr, candidate): a second refusal returns the existing open record.
 */
export function recordMergeConflict({
  conflictStore, space, intake, execution, iteration, prRecord, priorMerged, conflictedFiles,
  source, attemptError = null, proposal = null, actorSessionId = null, now = new Date().toISOString(),
}) {
  if (!conflictStore || typeof conflictStore.register !== 'function') {
    throw new MergeConflictError('CONFLICT_STORE_REQUIRED', '缺少合入冲突登记存储。')
  }
  if (!Array.isArray(conflictedFiles) || conflictedFiles.length === 0) {
    throw new MergeConflictError('CONFLICT_FILES_REQUIRED', '记录合入冲突需要真实试合并给出的冲突文件列表。')
  }
  if (!prRecord?.pr || !iteration) {
    throw new MergeConflictError('EVIDENCE_GAP', '记录合入冲突需要已核验的 PR 回执与迭代登记；证据不全不登记。')
  }
  const decision = classifyMergeConflictRoute({ space, intake, execution, priorMerged, conflictedFiles, proposal })
  const repos = allSpaceRepos(space ?? {})
  const ownRepo = repos.find(repo => repositoryKey(repo) === intake.repoKey)
  const result = conflictStore.register({
    spaceId: space.id,
    issueKey: intake.issueKey ?? `${intake.repoKey}#${intake.number}`,
    repoKey: intake.repoKey,
    iterationId: iteration.id,
    executionPrId: prRecord.id,
    executionId: execution?.id ?? '',
    mainSessionId: intake.mainSessionId ?? null,
    executorSessionId: currentExecutorSession(execution),
    candidateCommit: prRecord.candidateCommit,
    status: decision.status,
    route: { ...decision.route, decidedBy: actorSessionId ?? decision.route.decidedBy },
    conflict: { files: [...conflictedFiles], overlap: decision.overlap, source, at: now },
    receipts: {
      pr: { number: prRecord.pr.number, url: prRecord.pr.url },
      attempt: attemptError ? { code: attemptError.code ?? 'UNKNOWN', message: clip(attemptError.message ?? attemptError, 500), at: now } : null,
    },
    ownership: { repoOwner: ownerRef(ownRepo), associatedOwners: decision.associatedOwners },
    resolution: null,
    decisions: [{ at: now, by: actorSessionId ?? 'system', action: `route:${decision.route.kind}`, note: decision.route.reason }],
    createdAt: now,
    updatedAt: now,
  })
  return result
}


/**
 * Trusted decision entry. Who may decide is fixed by registered relations, never by model
 * parameters or arbitrary ids:
 *  - 'user-decision' only from the coordination main session (the current native user turn of
 *    the space manager); required before a pending-decision (product) conflict may resolve.
 *  - 'owner-decision' only from a session named in the record's route targets (registered
 *    repository owners, typically via the #31 consult/reply chain).
 * Anything else is refused and nothing is recorded.
 */
/**
 * Validate trusted native evidence for a decision. The internal entry accepts truly trusted
 * events only — never model free parameters. Evidence is produced by the native layer (#19
 * session-event reading): the CURRENT native user turn for user-decisions, and the native
 * owner reply matching THIS notice (persistent delivery key with a receipt) for
 * owner-decisions. Every evidence must confirm the complete conflict id, an explicit
 * action and the actual scope.
 */
function validateDecisionEvidence({ record, action, bySessionId, evidence }) {
  if (!evidence || typeof evidence !== 'object') {
    throw new MergeConflictError('DECISION_EVIDENCE_REQUIRED', '决定必须携带可信原生事件证据（当前用户回合或对应通知的负责人回执）；仅模型参数不解除待决。')
  }
  const type = action === 'user-decision' ? 'native-user-turn' : 'native-owner-reply'
  if (evidence.type !== type || typeof evidence.sessionId !== 'string' || evidence.sessionId === '') {
    throw new MergeConflictError('DECISION_EVIDENCE_INVALID', `证据类型必须为 ${type} 且来自已登记原生会话。`)
  }
  if (evidence.sessionId !== bySessionId) {
    throw new MergeConflictError('DECISION_EVIDENCE_INVALID', '证据会话与决定登记人不一致。')
  }
  if (typeof evidence.seq !== 'number' || typeof evidence.at !== 'string' || evidence.at === '') {
    throw new MergeConflictError('DECISION_EVIDENCE_INVALID', '证据必须携带原生事件序号与时间（真实读回，不是构造参数）。')
  }
  const confirms = evidence.confirms ?? null
  if (!confirms || confirms.conflictId !== record.id || typeof confirms.action !== 'string' || confirms.action.trim() === ''
    || typeof confirms.scope !== 'string' || confirms.scope.trim() === '') {
    throw new MergeConflictError('DECISION_EVIDENCE_INVALID', `证据必须确认完整冲突 ID ${record.id}、明确动作与实际范围。`)
  }
  if (action === 'owner-decision') {
    // The reply must correspond to THIS notice: its persistent delivery key must exist with a
    // trusted receipt. Missing delivery (or no association) never completes on its own.
    const deliveries = Array.isArray(record.deliveries) ? record.deliveries : []
    const matched = deliveries.find(entry => entry.key === evidence.noticeKey && entry.receipt && entry.status === 'sent')
    if (!matched || matched.sessionId !== evidence.sessionId) {
      throw new MergeConflictError('DECISION_EVIDENCE_INVALID', '负责人回执必须对应本次已实际投递且被接受的通知（持久键匹配）；无可信关联不擅自完成。')
    }
  }
  return {
    seq: evidence.seq,
    at: evidence.at,
    confirms: { conflictId: confirms.conflictId, action: confirms.action, scope: confirms.scope },
    ...(action === 'owner-decision' ? { noticeKey: evidence.noticeKey } : {}),
  }
}

export function decideMergeConflict({ conflictStore, conflictId, bySessionId, action, note, evidence = null, now = new Date().toISOString() }) {
  if (!conflictStore || typeof conflictStore.findById !== 'function') {
    throw new MergeConflictError('CONFLICT_STORE_REQUIRED', '缺少合入冲突登记存储。')
  }
  const record = conflictStore.findById(conflictId)
  if (!record) throw new MergeConflictError('CONFLICT_NOT_FOUND', `合入冲突登记不存在：${conflictId}`)
  if (typeof bySessionId !== 'string' || bySessionId === '') {
    throw new MergeConflictError('DECISION_SOURCE_UNKNOWN', '决定必须来自已登记的原生会话；模型参数或任意 ID 不替代批准。')
  }
  const noteText = String(note ?? '').trim()
  if (noteText === '') throw new MergeConflictError('DECISION_NOTE_REQUIRED', '决定必须写明冲突/范围裁定内容。')
  if (action !== 'user-decision' && action !== 'owner-decision') {
    throw new MergeConflictError('DECISION_ACTION_INVALID', `未知决定动作 ${action}。`)
  }
  const mainSessionId = record.mainSessionId ?? null
  const isMain = mainSessionId !== null && bySessionId === mainSessionId
  const isTarget = record.route.targetSessionIds.includes(bySessionId)
  if (action === 'user-decision' && !isMain) {
    throw new MergeConflictError('DECISION_UNTRUSTED', `产品待决只接受当前协调原生用户（主会话 ${mainSessionId ?? '未登记'}）的明确裁定；${bySessionId} 无权决定。`)
  }
  if (action === 'owner-decision' && !isTarget) {
    throw new MergeConflictError('DECISION_UNTRUSTED', `负责人裁定只接受路由目标会话（${record.route.targetSessionIds.join(', ') || '无'}）；${bySessionId} 不在其中。`)
  }
  const proof = validateDecisionEvidence({ record, action, bySessionId, evidence })
  return conflictStore.update(record.id, next => {
    next.decisions.push({ at: now, by: bySessionId, action, note: noteText, evidence: proof })
  })
}

/**
 * Record a validated resolution. Actor rules: an ordinary-route resolution must come from the
 * execution's CURRENT executor session (only that scene may be solved); owner/cross-repo routes
 * are recorded by the coordination main session after the registered decisions exist.
 * The caller must have obtained `verification` from assertOrdinaryResolution on the real trial
 * merge — target tip, preserved prior merges and prior reruns are stored verbatim.
 */
export function resolveMergeConflict({ conflictStore, conflictId, bySessionId, verification, note = '', now = new Date().toISOString() }) {
  if (!conflictStore || typeof conflictStore.findById !== 'function') {
    throw new MergeConflictError('CONFLICT_STORE_REQUIRED', '缺少合入冲突登记存储。')
  }
  const record = conflictStore.findById(conflictId)
  if (!record) throw new MergeConflictError('CONFLICT_NOT_FOUND', `合入冲突登记不存在：${conflictId}`)
  if (record.status === 'closed') {
    throw new MergeConflictError('CONFLICT_ALREADY_RESOLVED', `冲突 ${conflictId} 已归档（closed），不再登记解决。`)
  }
  // A resolved record may be re-resolved only with fresh real verification (e.g. the target tip
  // advanced after the first resolution): the new evidence replaces the stale one.
  const reResolve = record.status === 'resolved'
  const mainSessionId = record.mainSessionId ?? null
  const isMain = mainSessionId !== null && bySessionId === mainSessionId
  if (record.route.kind === 'ordinary') {
    if (bySessionId !== record.executorSessionId) {
      throw new MergeConflictError('RESOLUTION_ACTOR_INVALID', `普通冲突的解决只能由当前执行会话 ${record.executorSessionId} 登记；${bySessionId} 无权。`)
    }
  } else if (!isMain) {
    throw new MergeConflictError('RESOLUTION_ACTOR_INVALID', `该路由的解决由协调主会话登记（${mainSessionId ?? '未登记'}）；${bySessionId} 无权。`)
  }
  const needsUserDecision = record.route.kind === 'user-decision'
  const hasUserDecision = record.decisions.some(entry => entry.action === 'user-decision')
  if (needsUserDecision && !hasUserDecision) {
    throw new MergeConflictError('DECISION_MISSING', '产品待决冲突必须先由协调原生用户裁定，才能登记解决。')
  }
  if (record.route.kind === 'repo-owner' || record.route.kind === 'cross-repo') {
    const ownerBindings = [record.ownership.repoOwner, ...record.ownership.associatedOwners]
    if ((record.route.kind === 'cross-repo' && record.route.targetRepoKeys.length < 2)
      || ownerBindings.some(owner => !owner.sessionId || !record.route.targetSessionIds.includes(owner.sessionId))) {
      throw new MergeConflictError('DECISION_MISSING', '需要先核实关联仓库及每个仓库的原生负责人会话。')
    }
    // Every requested owner must reply (each receipt is kept in decisions); a cross-repo
    // conflict never completes on one owner's word while another requested repo is silent.
    const missingOwners = record.route.targetSessionIds.filter(sessionId => !record.decisions.some(entry => entry.action === 'owner-decision' && entry.by === sessionId))
    if (missingOwners.length > 0) {
      throw new MergeConflictError('DECISION_MISSING', `负责人路由冲突必须先有各被要求负责人的原生裁定；缺少：${missingOwners.join(', ')}。`)
    }
  }
  if (!verification || verification.ok !== true || !/^[0-9a-f]{40,64}$/.test(verification.commit ?? '')) {
    throw new MergeConflictError('VERIFICATION_REQUIRED', '登记解决必须携带真实试合并核验结果（assertOrdinaryResolution）。')
  }
  return conflictStore.update(record.id, next => {
    next.status = 'resolved'
    next.resolution = {
      commit: verification.commit,
      worktreePath: verification.worktreePath,
      bySessionId,
      preservedPrior: verification.preservedPrior ?? [],
      priorRerun: verification.priorRerun ?? [],
      trialMerge: verification.trialMerge,
      at: now,
      note: String(note ?? ''),
    }
    next.decisions.push({ at: now, by: bySessionId, action: reResolve ? 're-resolve' : 'resolve', note: String(note ?? '') })
  })
}
// In-flight delivery guard: one (conflict, target) sends at most once per process, even
// when deliveries race; late callers await the first attempt and see the dedup result.
const inflightDeliveries = new Map()

/**
 * Deliver conflict notices to the registered route targets through the injected native
 * dispatch (real host: the sessionController inbox with a fixed requestId, #31 acceptance
 * semantics; fixtures: loopback). The target+request are PERSISTED BEFORE any attempt;
 * the fixed requestId is the persistent key `hive:conflict-notice:<id>:<session>`. A
 * trusted receipt must be a structured acceptance ({ accepted: true, ... }) — any truthy
 * value is NOT enough. On dispatch failure the entry stays pending and a read-only probe
 * may confirm delivery afterwards; without a trusted receipt nothing is reported sent.
 */
export async function deliverConflictNotices({ conflictStore, conflictId, dispatch, probe = null, now = new Date().toISOString() }) {
  const record = conflictStore.findById(conflictId)
  if (!record) throw new MergeConflictError('CONFLICT_NOT_FOUND', `合入冲突登记不存在：${conflictId}`)
  const results = []
  for (const sessionId of record.route.targetSessionIds) {
    const key = `hive:conflict-notice:${record.id}:${sessionId}`
    const request = {
      requestId: key,
      conflictId: record.id,
      issueKey: record.issueKey,
      repoKey: record.repoKey,
      candidateCommit: record.candidateCommit,
      files: record.conflict.files,
      reason: record.route.reason,
    }
    const inflightKey = `${record.id}\u0000${sessionId}`
    if (inflightDeliveries.has(inflightKey)) { results.push({ sessionId, key, status: 'inflight', deduplicated: true }); continue }
    const run = (async () => {
      // 0) Already delivered (trusted receipt on file): never restage, never resend.
      const prior = conflictStore.findById(record.id)
      const priorEntry = (Array.isArray(prior.deliveries) ? prior.deliveries : []).find(item => item.key === key)
      if (priorEntry?.receipt && priorEntry.status === 'sent') {
        return { sessionId, key, status: 'sent', receipt: priorEntry.receipt, deduplicated: true }
      }
      const maySend = typeof dispatch === 'function' && (priorEntry?.attempts ?? 0) === 0
      // Persist a send attempt before passing control to the native inbox. A crash or
      // lost reply leaves an attempt that can only be checked through the read-only probe.
      const staged = conflictStore.update(record.id, next => {
        const deliveries = Array.isArray(next.deliveries) ? next.deliveries : []
        const index = deliveries.findIndex(item => item.key === key)
        const entry = index >= 0 ? deliveries[index] : { key, sessionId }
        entry.request = request
        entry.attempts = (entry.attempts ?? 0) + Number(maySend)
        entry.status = 'pending'
        if (maySend) entry.lastAttemptAt = now
        if (index >= 0) deliveries[index] = entry; else deliveries.push(entry)
        next.deliveries = deliveries
      })
      const existing = (Array.isArray(staged.deliveries) ? staged.deliveries : []).find(item => item.key === key)
      if (existing?.receipt && existing.status === 'sent') {
        return { sessionId, key, status: 'sent', receipt: existing.receipt, deduplicated: true }
      }
      let receipt = null
      if (maySend) {
        try {
          const candidate = await dispatch(sessionId, request)
          if (candidate && candidate.accepted === true) receipt = candidate
        } catch { /* a lost reply does not prove the inbox never accepted it */ }
      }
      if (!receipt && (existing?.attempts ?? 0) > 0 && typeof probe === 'function') {
        try {
          const seen = await probe(sessionId, request)
          if (seen?.accepted === true && seen.requestId === key) receipt = { ...seen, confirmedByProbe: true }
        } catch { /* probe is best-effort read-only */ }
      }
      const done = conflictStore.update(record.id, next => {
        const deliveries = Array.isArray(next.deliveries) ? next.deliveries : []
        const entry = deliveries.find(item => item.key === key)
        if (entry) {
          entry.status = receipt ? 'sent' : 'pending'
          entry.receipt = receipt ?? null
          entry.sentAt = receipt ? now : entry.sentAt
        }
        next.deliveries = deliveries
      })
      const finalEntry = (Array.isArray(done.deliveries) ? done.deliveries : []).find(item => item.key === key)
      return { sessionId, key, status: finalEntry?.status ?? 'pending', receipt: finalEntry?.receipt ?? null, deduplicated: false }
    })()
    inflightDeliveries.set(inflightKey, run)
    try { results.push(await run) } finally { inflightDeliveries.delete(inflightKey) }
  }
  return { record: conflictStore.findById(record.id), results }
}

/**
 * Trusted calling wrapper for production: binds the ledger with the NATIVE session controller
 * once so the merge refusal path (mergeExecutionPr with service.conflictStore), the notice
 * outbox, the trusted decision entry and the resolution entry share one wiring.
 *  - sessionController: the Host's real controller. Default dispatch = native
 *    prompt({requestId, sessionId, mode: 'queue'}); default probe = execution.js
 *    probeRequest (exact requestId in the durable log or the live queue).
 *  - readNativeEvents: optional event reader override (real Host default uses
 *    execution.js readSessionEvents over sessionController.events).
 *  - decide(input): the service itself reads the session's native events and validates the
 *    unique explicit conflict id / action / scope from them. Callers may NOT pass
 *    `evidence` — it is rejected (the evidence is built here from real events).
 */
export function createMergeConflictService({ conflictStore, sessionController = null, dispatch = null, probe = null, readNativeEvents = null, now = () => new Date() }) {
  if (!conflictStore || typeof conflictStore.findById !== 'function') {
    throw new MergeConflictError('CONFLICT_STORE_REQUIRED', '缺少合入冲突登记存储。')
  }
  const nativeDispatch = async (sessionId, request) => {
    const result = await sessionController.prompt({
      requestId: request.requestId,
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: `[HIVE-CONFLICT ${request.requestId}] 工单 ${request.issueKey} 合入冲突（${request.files.join(', ')}）：${request.reason}` }],
    }, AbortSignal.timeout(30_000))
    if (result?.accepted === true) return { accepted: true, at: now().toISOString(), requestId: request.requestId }
    return { accepted: false, at: now().toISOString(), requestId: request.requestId }
  }
  const nativeProbe = async (sessionId, request) => {
    const seen = await probeRequest({ sessionController, sessionId, requestId: request.requestId, signal: AbortSignal.timeout(30_000) })
    return seen && (seen.inLog === true || seen.inQueue === true)
      ? { accepted: true, at: now().toISOString(), requestId: request.requestId, inLog: seen.inLog, inQueue: seen.inQueue }
      : null
  }
  const useDispatch = dispatch ?? (sessionController ? nativeDispatch : null)
  const useProbe = probe ?? (sessionController ? nativeProbe : null)
  const readEvents = async sessionId => {
    if (typeof readNativeEvents === 'function') return readNativeEvents(sessionId)
    if (!sessionController) return []
    return readSessionEvents(sessionController, sessionId, AbortSignal.timeout(30_000))
  }
  return {
    conflictStore,
    gate: input => resubmissionGate({ ...input, conflictStore }),
    deliver: input => deliverConflictNotices({ ...input, conflictStore, dispatch: useDispatch, probe: useProbe }),
    async decide(input) {
      const { conflictId, bySessionId, action, evidence: forbidden } = input;
      if (forbidden !== undefined) {
        throw new MergeConflictError('DECISION_EVIDENCE_FORBIDDEN', '调用方不得提供 evidence：决定证据由服务从原生会话事件读取并验证。');
      }
      const record = conflictStore.findById(conflictId);
      if (!record) throw new MergeConflictError('CONFLICT_NOT_FOUND', `合入冲突登记不存在：${conflictId}`);
      if (action !== 'user-decision' && action !== 'owner-decision') {
        throw new MergeConflictError('DECISION_ACTION_INVALID', `未知决定动作 ${action}。`);
      }
      // Role gate FIRST (cheap, authoritative): unauthorized sessions are refused before any
      // native-event reading, so untrusted probes never even touch the event log.
      const mainOk = record.mainSessionId !== null && record.mainSessionId !== undefined && bySessionId === record.mainSessionId;
      const targetOk = record.route.targetSessionIds.includes(bySessionId);
      if (action === 'user-decision' && !mainOk) {
        throw new MergeConflictError('DECISION_UNTRUSTED', `产品待决只接受当前协调原生用户（主会话 ${record.mainSessionId ?? '未登记'}）的明确裁定；${bySessionId} 无权决定。`);
      }
      if (action === 'owner-decision' && !targetOk) {
        throw new MergeConflictError('DECISION_UNTRUSTED', `负责人裁定只接受路由目标会话（${record.route.targetSessionIds.join(', ') || '无'}）；${bySessionId} 不在其中。`);
      }
      const evidence = await deriveNativeDecisionEvidence({ record, action, bySessionId, readEvents });
      return decideMergeConflict({ conflictStore, conflictId, bySessionId, action, note: evidence.confirms.scope, evidence });
    },
    resolve: input => resolveMergeConflict({ ...input, conflictStore }),
    readNativeEvents: readEvents,
  }
}

const CONFLICT_ID_RE = /merge-conflict-[0-9a-f-]{8,}/gi
const USER_DECISION_RE = /^对冲突\s+(merge-conflict-[0-9a-f-]+)\s+裁定[：:]\s*同意继续(解决|并入)[。；;]\s*范围[：:]\s*([^\n。；;]+)[。]?$/i
const OWNER_REPLY_RE = /^对冲突\s+(merge-conflict-[0-9a-f-]+)\s+回执[：:]\s*同意[^\n。；;]+[。；;]\s*范围[：:]\s*([^\n。；;]+)[。]?$/i

function eventText(event) {
  const content = event?.data?.content ?? event?.data?.message?.content ?? null;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(part => (typeof part === 'string' ? part : part?.type === 'text' ? part.text : '')).join('');
}

function noticeRpcIds(event) {
  const ids = [];
  if (typeof event?.data?.source?.rpcId === 'string') ids.push(event.data.source.rpcId);
  if (Array.isArray(event?.data?.inserted)) for (const item of event.data.inserted) if (typeof item?.source?.rpcId === 'string') ids.push(item.source.rpcId);
  return ids;
}

/**
 * Derive trusted decision evidence from the session's native events (never from caller input):
 *  - user-decision: the CURRENT native user turn (last user/message that is a real user prompt,
 *    not one of our own conflict notices) must name EXACTLY ONE conflict id — this record's —
 *    plus an explicit action and an actual scope. Ambiguous, missing or multiple ids refuse.
 *  - owner-decision: the owner session's log must contain the delivered notice (same
 *    persistent requestId) followed by a reply that names this conflict id, action and scope.
 */
async function deriveNativeDecisionEvidence({ record, action, bySessionId, readEvents }) {
  const events = await readEvents(bySessionId);
  if (action === 'user-decision') {
    const turn = events.findLast(event => event.type === 'user/message' && event.data?.source?.kind === 'user');
    if (!turn) throw new MergeConflictError('DECISION_EVIDENCE_REQUIRED', '当前原生会话没有用户回合，不能登记用户裁定。');
    if (turn.data?.role !== 'user' || turn.data?.source?.kind !== 'user' || noticeRpcIds(turn).some(id => id.startsWith('hive:'))) {
      throw new MergeConflictError('DECISION_EVIDENCE_INVALID', '最新输入没有明确的原生用户来源，不能登记裁定。');
    }
    const text = eventText(turn).trim();
    const match = USER_DECISION_RE.exec(text);
    const ids = [...new Set((text.match(CONFLICT_ID_RE) ?? []).map(id => id.toLowerCase()))];
    if (!match || ids.length !== 1 || match[1].toLowerCase() !== record.id.toLowerCase() || !match[3].trim()) {
      throw new MergeConflictError('DECISION_EVIDENCE_INVALID', `请在当前用户回合明确写出「对冲突 ${record.id} 裁定：同意继续解决。范围：…」。`);
    }
    return { type: 'native-user-turn', sessionId: bySessionId, seq: turn.seq, at: decisionEventTime(turn), confirms: { conflictId: record.id, action: '同意继续' + match[2], scope: match[3].trim() } };
  }
  // owner-decision: bind to a notice that was really delivered to THIS session.
  const deliveries = (Array.isArray(record.deliveries) ? record.deliveries : []).filter(entry => entry.sessionId === bySessionId && entry.status === 'sent' && entry.receipt);
  for (const delivery of deliveries) {
    const noticeIndex = events.findIndex(event => event.type === 'user/message' && noticeRpcIds(event).includes(delivery.key));
    if (noticeIndex < 0) continue;
    const nextPrompt = events.findIndex((event, index) => index > noticeIndex
      && event.type === 'user/message' && event.data?.source?.kind === 'user');
    const answer = events.slice(noticeIndex + 1, nextPrompt < 0 ? undefined : nextPrompt)
      .findLast(event => event.type === 'assistant/message');
    const match = OWNER_REPLY_RE.exec(eventText(answer).trim());
    if (!match || match[1].toLowerCase() !== record.id.toLowerCase() || !match[2].trim()) continue;
    return { type: 'native-owner-reply', sessionId: bySessionId, seq: answer.seq, at: decisionEventTime(answer), noticeKey: delivery.key, confirms: { conflictId: record.id, action: '同意', scope: match[2].trim() } };
  }
  throw new MergeConflictError('DECISION_EVIDENCE_INVALID', '没有找到与该负责人会话已实际收到通知对应的原生应答（持久键绑定）；无可信关联不擅自完成。');
}

function decisionEventTime(event) {
  const at = new Date(event.time);
  if (event.time == null || !Number.isFinite(at.getTime())) {
    throw new MergeConflictError('DECISION_EVIDENCE_INVALID', '原生决定事件缺少有效发生时间。');
  }
  return at.toISOString();
}
async function git(exec, cwd, args) {
  try {
    const result = await exec('git', ['-C', cwd, ...args], { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 })
    return { ok: true, code: 0, stdout: String(result?.stdout ?? '').trim(), stderr: String(result?.stderr ?? '') }
  } catch (error) {
    return {
      ok: false,
      code: typeof error?.code === 'number' ? error.code : null,
      stdout: String(error?.stdout ?? '').trim(),
      stderr: String(error?.stderr ?? error?.message ?? ''),
    }
  }
}

async function gitOrThrow(exec, cwd, args, code, message) {
  const result = await git(exec, cwd, args)
  if (!result.ok) {
    throw new MergeConflictError(code, `${message}（git 退出码 ${result.code ?? '异常'}：${clip(result.stderr, 200)}）`)
  }
  return result.stdout
}

async function isAncestor(exec, repo, ancestor, descendant) {
  const result = await git(exec, repo, ['merge-base', '--is-ancestor', ancestor, descendant])
  if (result.ok) return true
  if (result.code === 1) return false
  throw new MergeConflictError('SCENE_UNREADABLE', `无法核对 ${ancestor} 是否为 ${descendant} 的祖先（git 退出码 ${result.code}）。`)
}

/**
 * Validate an ordinary-conflict resolution produced by the later issue's executor:
 *  - actor is one of the recorded executor session lineage (checked by the caller too);
 *  - the resolution commit sits on top of the refused candidate in the LATER issue's own
 *    worktree/branch — only that scene may change;
 *  - every prior merged candidate is still an ancestor of the current integration tip and
 *    its non-overlapping changes are byte-identical in the re-trialled tree (prior work is
 *    preserved, never overwritten);
 *  - the re-trial of (current tip + resolution commit) merges cleanly.
 */
export async function assertOrdinaryResolution({
  exec = execFileAsync, execution, conflictRecord, priorMerged, newCandidateCommit, tipSha,
  integrationBranch = null, changedFilesOf = null, priorTests = [], signal = undefined,
}) {
  const worktreePath = execution?.worktreePath
  if (!worktreePath) throw new MergeConflictError('SCENE_MISSING', '执行登记缺少工作树现场，无法核对解决提交。')
  if (!/^[0-9a-f]{40,64}$/.test(newCandidateCommit ?? '')) throw new MergeConflictError('RESOLUTION_SHA_INVALID', '解决提交必须是完整 SHA。')
  const scene = { path: worktreePath, branch: execution.branch }
  const head = await gitOrThrow(exec, scene.path, ['rev-parse', 'HEAD'], 'SCENE_UNREADABLE', '无法读取执行工作树 HEAD')
  if (head !== newCandidateCommit) {
    throw new MergeConflictError('RESOLUTION_NOT_HEAD', `工作树当前 HEAD ${head} 与声明的解决提交 ${newCandidateCommit} 不一致；解决必须落在后合入工单自己的现场。`)
  }
  const branch = await git(exec, scene.path, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  if (!branch.ok || branch.stdout !== scene.branch) {
    throw new MergeConflictError('RESOLUTION_SCENE_MISMATCH', `解决提交位于分支 ${branch.ok ? branch.stdout : 'detached'}，与登记执行分支 ${scene.branch} 不一致；只改后单现场的要求被破坏。`)
  }
  if (!(await isAncestor(exec, scene.path, conflictRecord.candidateCommit, newCandidateCommit))) {
    throw new MergeConflictError('RESOLUTION_BASE_INVALID', `解决提交 ${newCandidateCommit} 不以原候选 ${conflictRecord.candidateCommit} 为祖先；后单自己的成果必须保留。`)
  }
  if (!(await isAncestor(exec, scene.path, execution.baseCommit, newCandidateCommit))) {
    throw new MergeConflictError('RESOLUTION_BASE_INVALID', `解决提交 ${newCandidateCommit} 不以执行登记起点 ${execution.baseCommit} 为祖先。`)
  }

  const candidateChanged = typeof changedFilesOf === 'function' ? await changedFilesOf(newCandidateCommit) : null

  // Re-trial on the real current integration tip (borrowed repository via the caller's adapter
  // is NOT enough here: preservation must be proven against the real merge result).
  const trialDir = await fsMkdtemp()
  try {
    await gitOrThrow(exec, scene.path, ['clone', '--shared', '.', trialDir], 'TRIAL_FAILED', '无法建立试合并检出')
    if (integrationBranch) {
      // Fetch through the worktree's origin; the injected exec (real host or fixture) is
      // responsible for routing it to the verified read address.
      await gitOrThrow(exec, trialDir, ['fetch', '--no-tags', 'origin', integrationBranch], 'TRIAL_FAILED', '试合并检出无法取回集成分支')
      const fetched = await gitOrThrow(exec, trialDir, ['rev-parse', 'FETCH_HEAD'], 'TRIAL_FAILED', '无法读回取回的集成分支 tip')
      if (fetched !== tipSha) {
        throw new MergeConflictError('TIP_DIVERGED', `试合并取回的集成分支 tip ${fetched} 与登记的 ${tipSha} 不一致；停止登记解决。`)
      }
    } else if (!(await git(exec, trialDir, ['cat-file', '-e', `${tipSha}^{commit}`])).ok) {
      throw new MergeConflictError('TIP_UNKNOWN', `试合并检出找不到集成分支 tip ${tipSha}。`)
    }
    await gitOrThrow(exec, trialDir, ['checkout', '-b', 'conflict-trial', tipSha], 'TRIAL_FAILED', `试合并检出无法定位集成分支 tip ${tipSha}`)
    const merge = await git(exec, trialDir, ['merge', '--no-ff', '--no-commit', newCandidateCommit])
    if (!merge.ok) {
      throw new MergeConflictError('RESOLUTION_STILL_CONFLICTED', `解决提交 ${newCandidateCommit} 与当前 tip ${tipSha} 仍冲突：${clip(merge.stderr, 200)}`)
    }
    await gitOrThrow(exec, trialDir, ['-c', 'user.name=Ghost Hive Trial', '-c', 'user.email=hive-trial@localhost', 'commit', '-m', `trial merge of ${newCandidateCommit}`], 'TRIAL_FAILED', '试合并无法提交')
    const trialTree = await gitOrThrow(exec, trialDir, ['rev-parse', 'HEAD'], 'TRIAL_FAILED', '无法读取试合并结果')

    // Two preservation proofs against the REAL re-trial result:
    //  1. every previously merged commit stays an ancestor of the trial tree (history intact);
    //  2. the merge may only change files this candidate legitimately owns — everything else
    //     must stay byte-identical to the current integration tip (intermediate merges are
    //     prior work too, so we compare against the tip, not against each prior merge).
    const changedOutput = await gitOrThrow(exec, trialDir, ['diff', '--name-only', tipSha, trialTree], 'TRIAL_FAILED', '无法核对试合并相对 tip 的改动')
    const changedByMerge = changedOutput === '' ? [] : changedOutput.split('\n').filter(Boolean)
    const allowed = new Set([...(candidateChanged ?? []), ...conflictRecord.conflict.files])
    const unexpected = changedByMerge.filter(file => !allowed.has(file))
    if (unexpected.length > 0) {
      throw new MergeConflictError('PRIOR_WORK_MODIFIED', `解决提交使集成分支上本工单以外的文件发生变化：${unexpected.join(', ')}；只允许改动本工单自己的文件与争议文件。`)
    }
    const preservedPrior = []
    for (const previous of priorMerged ?? []) {
      if (!(await isAncestor(exec, trialDir, previous.merge.commit, trialTree))) {
        throw new MergeConflictError('PRIOR_WORK_LOST', `已合入候选 ${previous.issueKey}（${previous.merge.commit}）不在试合并结果的历史中；前序成果必须保留。`)
      }
      preservedPrior.push({ mergeId: previous.id, issueKey: previous.issueKey, commit: previous.merge.commit })
    }
    // Affected re-verification of prior work (#43 验收：不覆盖前序成果，受影响项复验): every
    // recorded verification command of a previously merged candidate is re-run on the resolved
    // trial tree; a resolution that drops prior work fails here with the real exit code.
    for (const entry of priorTests) {
      const rawCommand = typeof entry?.command === 'string' ? entry.command : String(entry?.command ?? '')
      const command = rawCommand.trim()
      if (/^sha256:/i.test(command)) {
        const ref = COMMAND_DIGEST_REF_RE.test(command) ? command : 'sha256:（格式无效）'
        throw new MergeConflictError('PRIOR_TEST_UNRESOLVED', `前序成果复验无法执行：${entry?.issueKey ?? '未知工单'} 仅登记摘要标识 ${ref}，冲突复验无绑定原生命令数据，拒绝交给隔离复跑执行。`)
      }
    }
    const priorRerun = []
    for (const entry of priorTests) {
      const rawCommand = typeof entry?.command === 'string' ? entry.command : String(entry?.command ?? '')
      const command = rawCommand.trim()
      if (command === '') continue
      try {
        const run = await runIsolatedReviewTest(rawCommand, { cwd: trialDir, signal })
        priorRerun.push({ issueKey: entry.issueKey, command, exitCode: typeof run?.code === 'number' ? run.code : 0 })
      } catch (error) {
        throw new MergeConflictError('PRIOR_RERUN_FAILED', `前序成果复验失败：${entry.issueKey} 的已登记验证在解决后的试合并树上${formatRerunFailure(error)}；解决提交覆盖了前序成果，拒绝登记。`)
      }
    }
    return { ok: true, trialTree, preservedPrior, priorRerun }
  } finally {
    await fsRm(trialDir)
  }
}

async function fsMkdtemp() {
  let root = null
  try {
    const tmpRoot = fs.realpathSync(os.tmpdir())
    root = fs.mkdtempSync(path.join(tmpRoot, 'ghost-hive-conflict-trial-'))
    const realRoot = fs.realpathSync(root)
    const stat = fs.lstatSync(realRoot)
    if (realRoot !== root || stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new MergeConflictError('TRIAL_FAILED', '无法建立隔离的物理临时目录；拒绝复跑。')
    }
    return realRoot
  } catch (error) {
    if (root) {
      try { fs.rmSync(root, { recursive: true, force: true }) } catch {}
    }
    if (error instanceof MergeConflictError) throw error
    throw new MergeConflictError('TRIAL_FAILED', '无法建立隔离的物理临时目录；拒绝复跑。')
  }
}
async function fsRm(dir) { fs.rmSync(dir, { recursive: true, force: true }) }

/**
 * Re-queue gate for a resolved conflict: the new candidate enters the existing merge path only
 * when (a) its conflict record is resolved with exactly this commit, and (b) the independent
 * review's passing verdict covers the SAME SHA. Old failures and missing evidence never queue.
 */
export function resubmissionGate({ conflictStore, review, executionPrId, executionId = null, candidateCommit, currentTip = null }) {
  // Controlled persistent read of the chain's LATEST conflict record — resolved-but-not-merged
  // still gates; only closed (archived after the resolved candidate really landed) releases.
  const latest = executionId !== null && conflictStore?.findLatestByExecution
    ? conflictStore.findLatestByExecution(executionId)
    : conflictStore?.findOpenByExecutionPr?.(executionPrId)
  if (latest && latest.status !== 'closed') {
    if (latest.status === 'pending-decision') {
      return { queued: false, reason: `合入待决：${latest.route.reason}；仅协调原生用户裁定后可继续，不做任何修改。` }
    }
    if (latest.status === 'routed' || latest.status === 'awaiting-owner') {
      return { queued: false, reason: `冲突登记 ${latest.id} 尚未解决（${latest.status}）；复验证据不足不入队。` }
    }
    // status === 'resolved': the re-entering candidate must BE the reverified resolution.
    if (latest.resolution?.commit !== candidateCommit) {
      return { queued: false, reason: `执行链存在已解决的冲突 ${latest.id}（解决 SHA ${latest.resolution?.commit}）；候选 ${candidateCommit} 没有对应的已核验解决证据，零写入不入队。` }
    }
    if (currentTip !== null && latest.resolution?.trialMerge?.tip && latest.resolution.trialMerge.tip !== currentTip) {
      return { queued: false, reason: `登记的解决证据相对旧 tip ${latest.resolution.trialMerge.tip}，当前目标 tip 已前进到 ${currentTip}；按新 tip 重新核验解决与前序证据后才可入队。` }
    }
  }
  if (!review || review.status !== 'passed') {
    return { queued: false, reason: `独立审查状态为 ${review?.status ?? '无登记'}；未通过不入队。` }
  }
  if (review.reverification) {
    return { queued: false, reason: '审查存在待复验标记；旧证据不入队。' }
  }
  const round = review.rounds?.at(-1)
  if (!round || round.verdict !== 'pass' || round.candidateCommit !== candidateCommit) {
    return { queued: false, reason: `审查最后一轮（${round?.candidateCommit ?? '无'}）未覆盖本候选 ${candidateCommit} 的同 SHA 通过结论；审查不对应不入队。` }
  }
  return { queued: true, reason: latest ? '冲突已按同 SHA 解决、目标未前进并通过审查，可回受保护合并队列。' : '无冲突登记，正常入队。' }
}

export default { classifyMergeConflictRoute, recordMergeConflict, assertOrdinaryResolution, resubmissionGate }
