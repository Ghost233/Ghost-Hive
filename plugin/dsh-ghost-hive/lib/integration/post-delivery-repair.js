import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { orderReadyQueue, withPriorityClass } from '../ready-queue.js'
import { listedDirectory, deliverReviewFix, executionGate } from '../execution.js'
import { planCapacity, heldFromExecutions, DEFAULT_CAPACITY } from '../capacity.js'
import { verifyStartAuthorization } from '../batch-authorization.js'
import { resolveStartPolicy } from '../authorization/start-policy.js'

export class PostDeliveryRepairError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'PostDeliveryRepairError'
    this.code = code
  }
}

const COMMIT_RE = /^[0-9a-f]{40,64}$/
const TERMINAL = new Set(['verified', 'cancelled'])
const isText = value => typeof value === 'string' && value.trim() !== ''
const clone = value => structuredClone(value)
function assertCommit(value, label) {
  if (!COMMIT_RE.test(String(value ?? ''))) throw new PostDeliveryRepairError('INVALID_COMMIT', label + '必须是完整提交 SHA。')
}
function failedEvidence(evidence) {
  if (!evidence || !isText(evidence.id) || !isText(evidence.repoKey)) throw new PostDeliveryRepairError('INVALID_EVIDENCE', '联验失败证据缺少 id 或责任仓。')
  if (!Number.isSafeInteger(evidence.exitCode) || evidence.exitCode === 0) throw new PostDeliveryRepairError('NOT_FAILED_EVIDENCE', '只有非零退出的交付后联验证据才能打开增量修复。')
  if (evidence.commit !== null && evidence.commit !== undefined) assertCommit(evidence.commit, '失败证据 commit ')
}

function receiptEventId(record) {
  const receipts = Array.isArray(record.receipts) ? record.receipts : []
  const last = [...receipts].reverse().find(item => item?.state === 'confirmed' && item?.phase === 'merge')
  return last?.eventId ?? null
}
function deliverySummary(record) {
  return {
    id: record.id, repoKey: record.repoKey, status: record.status, candidateId: record.candidateId,
    candidateCommit: record.approval?.candidateCommit ?? null,
    deliveredCommit: record.delivery?.headAfter ?? null,
    deliveredBase: record.delivery?.headBefore ?? null,
    deliveredAt: record.delivery?.deliveredAt ?? null,
    prNumber: record.delivery?.prNumber ?? record.pr?.number ?? null,
    prUrl: record.delivery?.prUrl ?? record.pr?.url ?? null,
    receiptCount: Array.isArray(record.receipts) ? record.receipts.length : 0,
    receiptEventId: receiptEventId(record),
  }
}

/** Open ONE incremental repair from a real post-delivery failure. Read-only on original delivery and every unaffected repo ledger. */
export function openPostDeliveryRepair({
  repairStore, mainSettleStore, jointSource, executionStore, candidateStore = null, evidence, main,
  openedBySessionId = null, at = new Date().toISOString(), availability = {},
}) {
  if (!repairStore || !mainSettleStore || !jointSource || !executionStore) throw new PostDeliveryRepairError('DEPENDENCY_REQUIRED', '打开增量修复需要 repairStore/mainSettleStore/jointSource/executionStore。')
  failedEvidence(evidence)
  if (!main || !isText(main.spaceId) || !isText(main.mainKey) || !Number.isSafeInteger(main.mainNumber)) throw new PostDeliveryRepairError('MAIN_REQUIRED', '增量修复需要明确空间与主单。')
  const { spaceId, mainKey, mainNumber } = main
  const agreements = jointSource.listAgreements({ spaceId, mainKey, mainNumber })
  const agreement = agreements.find(item => item.id === evidence.agreementId)
  if (!agreement) throw new PostDeliveryRepairError('AGREEMENT_NOT_FOUND', '失败证据绑定不到当前有效的联验约定。')
  if (agreement.phase !== 'post-delivery') throw new PostDeliveryRepairError('NOT_POST_DELIVERY', '只有交付后联验（post-delivery）失败才进入后置增量修复。')
  if (!Array.isArray(agreement.repos) || !agreement.repos.includes(evidence.repoKey)) throw new PostDeliveryRepairError('RESPONSIBLE_REPO_NOT_IN_AGREEMENT', '失败仓不属于该联验约定。')
  const existing = repairStore.getActiveByRepo({ spaceId, mainKey, mainNumber, jointId: agreement.jointId, repoKey: evidence.repoKey })
  if (existing) return { repair: existing, reused: true, changed: false }
  const originalRecord = mainSettleStore.getActiveByRepo({ spaceId, mainKey, mainNumber, repoKey: evidence.repoKey })
  if (!originalRecord || originalRecord.status !== 'delivered') throw new PostDeliveryRepairError('ORIGINAL_DELIVERY_NOT_FOUND', '责任仓没有已确认交付的活跃记录，不能打开后置增量修复。')
  if (originalRecord.approval?.candidateCommit !== evidence.commit) throw new PostDeliveryRepairError('FAILURE_COMMIT_MISMATCH', '失败证据提交与责任仓已交付候选不一致，需先核实版本归属。')
  const candidateRecord = candidateStore?.list ? candidateStore.list().find(item => item.id === originalRecord.candidateId) : null
  const candidateSource = candidateRecord?.sources?.find(item => item.repoKey === evidence.repoKey) ?? candidateRecord?.sources?.find(item => (item.issueKey ?? '').startsWith(evidence.repoKey + '#'))
  const executionId = candidateSource?.executionId ?? null
  const execution = executionId ? executionStore.list().find(item => item.id === executionId) : null
  if (!execution) throw new PostDeliveryRepairError('RESPONSIBLE_EXECUTION_NOT_FOUND', '最终候选找不到责任仓对应的原执行登记，不能定位原执行者。')
  const originalExecutor = execution.sessionId
  if (!isText(originalExecutor)) throw new PostDeliveryRepairError('RESPONSIBLE_EXECUTOR_NOT_FOUND', '责任仓执行登记没有当前有效执行者。')
  const allDeliveries = mainSettleStore.listByMain(spaceId, mainKey, mainNumber)
  const unaffected = allDeliveries.filter(item => item.repoKey !== evidence.repoKey && ['approved', 'delivered'].includes(item.status)).map(item => ({ ...deliverySummary(item), snapshot: clone(item) }))
  const originalSnapshot = clone(originalRecord)
  const repairId = 'pd-repair-' + randomUUID()
  const busy = availability.originalBusy === true
  const record = {
    id: repairId, spaceId, mainKey, mainNumber,
    jointId: agreement.jointId, agreementId: agreement.id,
    repoKey: evidence.repoKey,
    status: 'repairing',
    openedBySessionId,
    openedAt: at, updatedAt: at,
    scenario: { jointId: agreement.jointId, agreementId: agreement.id, secondPhase: agreement.phase, summary: agreement.summary, repos: [...agreement.repos], phase: agreement.phase },
    failure: { id: evidence.id, evidenceId: evidence.id, agreementId: evidence.agreementId, repoKey: evidence.repoKey, commit: evidence.commit ?? null, command: evidence.command ?? null, exitCode: evidence.exitCode, summary: evidence.summary ?? null, path: evidence.path ?? null, at: evidence.at ?? at },
    originalSnapshot,
    original: deliverySummary(originalRecord),
    unaffected,
    responsibility: { repoKey: evidence.repoKey, executionId: execution.id, candidateId: originalRecord.candidateId, deliveredCommit: originalRecord.delivery?.headAfter ?? null, deliveredCandidateCommit: originalRecord.approval.candidateCommit, originalExecutorSessionId: originalExecutor, deliveryId: originalRecord.id },
    continuity: { mode: busy ? 'queued-original' : 'original-executor', assigneeSessionId: originalExecutor, originalExecutorSessionId: originalExecutor, originalBusy: busy, urgency: availability.urgency === 'urgent' ? 'urgent' : 'normal', queue: null, transfers: [] },
    candidate: null,
    review: null,
    verification: null,
    queue: null,
    history: [{ at, type: 'opened', detail: '交付后联验失败，定向回到责任仓 ' + evidence.repoKey + '；原交付回执保留、不回滚，未受影响仓不重做。', evidenceId: evidence.id }],
  }
  repairStore.create(record)
  if (busy) {
    const scheduled = scheduleRepairContinuation({ repairStore, executionStore, mainSettleStore, repairId, otherEntries: availability.otherQueueEntries ?? [], urgency: availability.urgency, at })
    return { repair: scheduled.repair, reused: false, changed: true, queue: scheduled.queue }
  }
  return { repair: record, reused: false, changed: true, queue: null }
}

function deliveredRepoKeys(mainSettleStore, repair) {
  return new Set(mainSettleStore.listByMain(repair.spaceId, repair.mainKey, repair.mainNumber)
    .filter(item => item.status === 'delivered' && item.repoKey !== repair.repoKey)
    .map(item => item.repoKey))
}
function isCompletedEntry(entry, delivered, repair) {
  if (!entry || typeof entry !== 'object') return false
  if (entry.repairId === repair.id && (entry.completed === true || entry.status === 'verified')) return true
  if (entry.delivered === true || entry.success === true || entry.status === 'delivered' || entry.deliveryStatus === 'delivered' || entry.deliveryState === 'delivered') return true
  if (entry.delivery?.status === 'delivered' || entry.delivery?.confirmed === true) return true
  if (entry.repoKey && delivered.has(entry.repoKey) && entry.kind !== 'post-delivery-repair') return true
  return false
}

/** Pure reorder of released capacity: successful deliveries are omitted, never executed twice. */
export function reorderReleasedCapacity({ entries = [], repair, repairId, repoKey, urgency = 'normal' } = {}) {
  const delivered = new Set((entries ?? []).filter(item => item?.delivery?.status === 'delivered' || item?.delivered === true || item?.status === 'delivered').map(item => item.repoKey).filter(Boolean))
  const skippedDelivered = []
  const active = []
  const seen = new Set()
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (isCompletedEntry(entry, delivered, { id: repairId, repoKey })) { skippedDelivered.push(clone(entry)); continue }
    const key = entry?.repairId ? 'repair:' + entry.repairId : (entry?.key ?? JSON.stringify(entry))
    if (seen.has(key)) continue
    seen.add(key)
    active.push(clone(entry))
  }
  if (!active.some(entry => entry?.repairId === repairId || entry?.key === 'post-delivery-repair:' + repairId)) {
    const base = { key: 'post-delivery-repair:' + repairId, kind: 'post-delivery-repair', repairId, repoKey, ready: true, rework: true, blockingDelivery: true, manualPriority: urgency === 'urgent' ? 1 : 0, resumeRequired: false, singleExecution: true, label: '交付后联验失败增量修复 ' + repoKey }
    active.push(withPriorityClass(base))
  }
  const ordered = orderReadyQueue(active)
  const position = ordered.findIndex(entry => entry.repairId === repairId || entry.key === 'post-delivery-repair:' + repairId) + 1
  return { ordered, position, skippedDelivered }
}

/** Original executor busy: queue a continuation with urgency; other released slots are re-ordered, successful deliveries are skipped. */
export function scheduleRepairContinuation({ repairStore, executionStore, mainSettleStore, repairId, otherEntries = [], urgency = 'normal', at = new Date().toISOString() }) {
  const repair = repairStore.getById(repairId)
  if (!repair) throw new PostDeliveryRepairError('REPAIR_NOT_FOUND', '增量修复记录不存在：' + repairId)
  if (TERMINAL.has(repair.status)) return { repair, queue: repair.queue, changed: false }
  const effectiveUrgency = urgency === 'urgent' || repair.continuity?.urgency === 'urgent' ? 'urgent' : 'normal'
  const queue = reorderReleasedCapacity({ entries: [...(repair.queue?.entries ?? []), ...(Array.isArray(otherEntries) ? otherEntries : [])], repairId, repoKey: repair.repoKey, urgency: effectiveUrgency })
  const nextQueue = { urgency: effectiveUrgency, entries: queue.ordered, position: queue.position, entryKey: 'post-delivery-repair:' + repairId, skippedDelivered: queue.skippedDelivered, reorderedAt: at }
  const updated = repairStore.update(repairId, target => {
    target.continuity.mode = 'queued-original'
    target.continuity.originalBusy = true
    target.continuity.urgency = effectiveUrgency
    target.queue = clone(nextQueue)
    target.continuity.queue = { position: queue.position, entryKey: nextQueue.entryKey, urgency: effectiveUrgency }
    target.status = 'queued-continuation'
    target.history.push({ at, type: 'queued-continuation', detail: '原执行者忙：按' + (effectiveUrgency === 'urgent' ? '紧急' : '阻碍整体交付的返修') + '顺位排队接续，已释放名额重排；成功交付项跳过 ' + queue.skippedDelivered.length + ' 项。', position: queue.position })
  })
  return { repair: updated, queue: nextQueue, changed: true }
}

function activeReviewForExecution(reviewStore, executionId, repoKey, number) {
  if (!reviewStore?.list) return null
  return reviewStore.list().find(item => item.executionId === executionId && ['in-review', 'fix-requested'].includes(item.status)) ?? null
}

/** Formal transfer after a verified handover; execution and active review move together, repair keeps append-only history. */
export function transferPostDeliveryRepair({ repairStore, executionStore, reviewStore = null, repairId, toSessionId, handover, reason = '', at = new Date().toISOString() }) {
  const repair = repairStore.getById(repairId)
  if (!repair) throw new PostDeliveryRepairError('REPAIR_NOT_FOUND', '增量修复记录不存在：' + repairId)
  if (TERMINAL.has(repair.status)) throw new PostDeliveryRepairError('REPAIR_TERMINAL', '已核实或已取消的增量修复不能转交。')
  if (!isText(toSessionId)) throw new PostDeliveryRepairError('TARGET_REQUIRED', '正式转交必须给出接任执行会话。')
  if (!handover || !['owner-transfer', 'user-designated'].includes(handover.kind) || !isText(handover.id) || !isText(handover.deliveryId)
    || handover.delivery?.outcome !== 'accepted' || !handover.delivery?.sessionId || handover.delivery.sessionId !== toSessionId
    || handover.toSessionId !== toSessionId || typeof handover.fromSessionId !== 'string' || handover.fromSessionId === '') throw new PostDeliveryRepairError('TRANSFER_UNVERIFIED', '只有已核实并落定原生接受回执的正式交接（owner-transfer/user-designated）可转交修复，普通协助不改归属。')
  const execution = executionStore.list().find(item => item.id === repair.responsibility.executionId)
  if (!execution) throw new PostDeliveryRepairError('RESPONSIBLE_EXECUTION_NOT_FOUND', '执行登记不存在。')
  if (handover.fromSessionId !== execution.sessionId) throw new PostDeliveryRepairError('TRANSFER_SOURCE_MISMATCH', '正式交接的来源会话不是责任工单当前执行者，拒绝按旧交接转交修复。')
  if (execution.sessionId === toSessionId) {
    if (repair.continuity.assigneeSessionId === toSessionId && repair.continuity.mode === 'transferred') return { repair, changed: false }
    throw new PostDeliveryRepairError('TRANSFER_TARGET_USED', '目标会话已在原执行位置，不能重复接任。')
  }
  const review = activeReviewForExecution(reviewStore, execution.id)
  if (review && review.executorSessionId !== execution.sessionId) throw new PostDeliveryRepairError('TRANSFER_REVIEW_DRIFT', '活跃审查执行者与执行登记不一致，拒绝转交。')
  if (review && Array.isArray(review.executorTransfers) && review.executorTransfers.some(t => t.toSessionId === toSessionId)) throw new PostDeliveryRepairError('TRANSFER_TARGET_USED', '目标会话已在该审查接任历史中。')
  const fromSessionId = execution.sessionId
  const acceptedHandover = { ...handover, reason: typeof handover.reason === 'string' && handover.reason !== '' ? handover.reason : String(reason || '交付后联验失败增量修复正式转交') }
  const updatedExecution = executionStore.transferExecutor({ id: execution.id, fromSessionId, toSessionId, handover: acceptedHandover, workspaceId: handover.workspaceId ?? null, at })
  let transferredReview = null
  if (review) transferredReview = reviewStore.transferExecutor(review.id, { fromSessionId: review.executorSessionId, toSessionId, handoverId: handover.id, reason: reason || '交付后联验失败增量修复正式转交', at })
  const updated = repairStore.update(repairId, target => {
    target.continuity.mode = 'transferred'
    target.continuity.assigneeSessionId = toSessionId
    target.continuity.originalBusy = false
    target.continuity.queue = null
    target.queue = null
    target.continuity.transfers.push({ at, handoverId: handover.id, deliveryId: handover.deliveryId, kind: handover.kind, fromSessionId, toSessionId, reason: String(reason ?? ''), reviewId: transferredReview?.id ?? null })
    target.status = 'repairing'
    target.history.push({ at, type: 'transferred', detail: '原执行者忙，经已核实正式交接 ' + handover.id + ' 转交 ' + toSessionId + ' 接续原修复现场。', fromSessionId, toSessionId })
  })
  return { repair: updated, execution: updatedExecution, review: transferredReview, changed: true }
}

function currentAssignee(review) {
  return review.activeExecutorSessionId ?? review.executorSessionId
}

/** Bind the fixing candidate's real independent review. Rejects stale candidates, reused original SHA, and transposed ownership. */
export function bindRepairReview({ repairStore, reviewStore, repairId, reviewId, candidateCommit, at = new Date().toISOString() }) {
  const repair = repairStore.getById(repairId)
  if (!repair) throw new PostDeliveryRepairError('REPAIR_NOT_FOUND', '增量修复记录不存在：' + repairId)
  if (TERMINAL.has(repair.status)) throw new PostDeliveryRepairError('REPAIR_TERMINAL', '增量修复已终结，不能绑定新复审。')
  assertCommit(candidateCommit, '修复候选 ')
  if (candidateCommit === repair.original.candidateCommit || candidateCommit === repair.original.deliveredCommit) throw new PostDeliveryRepairError('CANDIDATE_UNCHANGED', '增量修复必须产生不同于原交付的新候选。')
  const review = reviewStore.getById(reviewId)
  if (!review) throw new PostDeliveryRepairError('REVIEW_NOT_FOUND', '复审记录不存在：' + reviewId)
  if (review.currentCandidate?.commit !== candidateCommit) throw new PostDeliveryRepairError('REVIEW_CANDIDATE_MISMATCH', '审查当前候选与修复候选不一致。')
  if (!['in-review', 'passed'].includes(review.status)) throw new PostDeliveryRepairError('REVIEW_NOT_ACTIVE', '复审当前状态不是进行中或已通过。')
  const assignee = repair.continuity.assigneeSessionId
  if (currentAssignee(review) !== assignee) throw new PostDeliveryRepairError('REVIEW_OWNER_MISMATCH', '复审执行者不是当前修复责任人。')
  const owner = review.currentCandidate.ownerSessionId ?? currentAssignee(review)
  if (owner !== assignee) throw new PostDeliveryRepairError('CANDIDATE_OWNER_UNVERIFIED', '修复候选提交者不是当前修复责任人。')
  if (repair.candidate?.commit === candidateCommit && repair.candidate?.reviewId === reviewId && repair.review?.reviewId === reviewId) return { repair, changed: false }
  const updated = repairStore.update(repairId, target => {
    target.candidate = { commit: candidateCommit, ownerSessionId: owner, reviewId, boundAt: at }
    target.review = { reviewId, status: review.status, candidateCommit, round: review.currentCandidate.round }
    target.status = review.status === 'passed' ? 'review-passed' : 'reviewing'
    target.history.push({ at, type: 'candidate-bound', detail: '修复候选 ' + candidateCommit.slice(0, 12) + ' 已绑定独立复审 ' + reviewId + '（当前第 ' + review.currentCandidate.round + ' 轮）。', candidateCommit, reviewId })
  })
  return { repair: updated, changed: true }
}

/** Pure verification against real stores; never trusts caller assertions about review pass or evidence. */
export function assessPostDeliveryRepair({ repairStore, reviewStore, mainSettleStore, jointSource, candidateStore = null, repairId, managerSessionId = null, resolveManager = null }) {
  const repair = repairStore.getById(repairId)
  if (!repair) return { ok: false, code: 'REPAIR_NOT_FOUND', detail: '增量修复记录不存在。' }
  if (repair.status === 'verified') return { ok: true, code: 'VERIFIED', repair }
  if (repair.status === 'cancelled') return { ok: false, code: 'REPAIRED_CANCELLED', detail: '增量修复已取消。' }
  // Keep the opener as history. The live authority is the manager of this space.
  const manager = resolveManager ? resolveManager(repair.spaceId) : repair.openedBySessionId
  if (managerSessionId !== null && (!isText(manager) || managerSessionId !== manager)) return { ok: false, code: 'MANAGER_MISMATCH', detail: '只有登记的空间主管可以核对本次修复的新证据。' }
  const candidate = repair.candidate
  if (!candidate) return { ok: false, code: 'CANDIDATE_NOT_BOUND', detail: '增量修复尚未绑定新候选和复审。' }
  const assignee = repair.continuity.assigneeSessionId
  const review = reviewStore?.getById(candidate.reviewId)
  if (!review) return { ok: false, code: 'REVIEW_NOT_FOUND', detail: '绑定的复审记录不存在。' }
  if (review.status !== 'passed') return { ok: false, code: 'REVIEW_NOT_PASSED', detail: '复审尚未通过（当前 ' + review.status + '）。' }
  if (review.currentCandidate?.commit !== candidate.commit) return { ok: false, code: 'REVIEW_CANDIDATE_MISMATCH', detail: '复审当前候选已变化，不是修复候选。' }
  if (currentAssignee(review) !== assignee) return { ok: false, code: 'REVIEW_OWNER_MISMATCH', detail: '复审执行者不是当前修复责任人。' }
  if (review.reverification) return { ok: false, code: 'REVIEW_REVERIFICATION_PENDING', detail: '复审通过后现场又发生变更，待复验。' }
  const lastRound = Array.isArray(review.rounds) ? review.rounds.at(-1) : null
  if (!lastRound || lastRound.verdict !== 'pass' || lastRound.candidateCommit !== candidate.commit || lastRound.round !== review.currentCandidate.round) return { ok: false, code: 'REVIEW_ROUND_MISMATCH', detail: '最后一轮通过证据不对应绑定候选。' }
  const tests = Array.isArray(lastRound.tests) ? lastRound.tests : []
  if (tests.length === 0 || tests.some(item => item.exitCode !== 0)) return { ok: false, code: 'REVIEW_TESTS_NOT_GREEN', detail: '复审没有真实通过的新测试记录。' }
  const activeDelivery = mainSettleStore.getActiveByRepo({ spaceId: repair.spaceId, mainKey: repair.mainKey, mainNumber: repair.mainNumber, repoKey: repair.repoKey })
  if (!activeDelivery) return { ok: false, code: 'REPAIR_DELIVERY_NOT_FOUND', detail: '责任仓没有新的交付登记。' }
  if (activeDelivery.id === repair.original.id) return { ok: false, code: 'REPAIR_DELIVERY_NOT_NEW', detail: '责任仓仍是原交付登记，增量修复尚未交付。' }
  if (activeDelivery.status !== 'delivered') return { ok: false, code: 'REPAIR_DELIVERY_NOT_CONFIRMED', detail: '修复交付尚未取得已确认回执。' }
  if (activeDelivery.delivery?.headAfter === repair.original.deliveredCommit) return { ok: false, code: 'REPAIR_DELIVERY_UNCHANGED', detail: '新交付正式版本与原版本相同，不构成增量修复。' }
  // Version chain: review passed on the source execution candidate (repair.candidate.commit), which must be
  // present in the NEW final candidate's published sources; the formal delivery approves that final
  // candidate's fixed headCommit, and post-delivery joint evidence must bind that delivered candidate.
  let deliveryCandidateCommit = activeDelivery.approval?.candidateCommit ?? null
  let finalCandidate = null
  if (candidateStore && typeof candidateStore.list === 'function') {
    finalCandidate = candidateStore.list().find(item => item.id === activeDelivery.candidateId) ?? null
    if (!finalCandidate) return { ok: false, code: 'REPAIR_FINAL_CANDIDATE_NOT_FOUND', detail: '新交付登记的最终候选不存在，不能核对版本链。' }
    if (finalCandidate.status !== 'prepared') return { ok: false, code: 'REPAIR_FINAL_CANDIDATE_NOT_USABLE', detail: '新交付最终候选状态为 ' + finalCandidate.status + '，尚未就绪。' }
    if (finalCandidate.headCommit !== deliveryCandidateCommit) return { ok: false, code: 'REPAIR_DELIVERY_CANDIDATE_MISMATCH', detail: '新交付批准的固定候选与最终候选当前 headCommit 不一致。' }
    if (finalCandidate.pr?.number !== activeDelivery.pr?.number) return { ok: false, code: 'REPAIR_DELIVERY_PR_MISMATCH', detail: '新交付登记的 PR 与最终候选 PR 不一致；旧 PR 不得冒充新交付。' }
    const reviewIssue = review.issueKey ?? null
    const source = (finalCandidate.sources ?? []).find(item => item.candidateCommit === candidate.commit && item.issueKey === reviewIssue && (item.reviewId === undefined || item.reviewId === review.id))
    if (!source) return { ok: false, code: 'REPAIR_SOURCE_VERSION_MISMATCH', detail: '最终候选来源中没有与复审通过候选同提交同审查的修复源，不能把旧源混入新交付。' }
  } else if (deliveryCandidateCommit !== candidate.commit) {
    return { ok: false, code: 'REPAIR_DELIVERY_CANDIDATE_MISMATCH', detail: '新交付批准的候选与复审通过的修复候选不一致。' }
  }
  const evidence = jointSource.listEvidence({ spaceId: repair.spaceId, mainKey: repair.mainKey, mainNumber: repair.mainNumber, agreementId: repair.agreementId })
    .filter(item => item.repoKey === repair.repoKey && item.commit === deliveryCandidateCommit)
  const latest = evidence.at(-1)
  if (!latest) return { ok: false, code: 'REPAIR_EVIDENCE_MISSING', detail: '修复候选尚无绑定新交付候选的交付后联验证据。' }
  if (latest.exitCode !== 0) return { ok: false, code: 'REPAIR_EVIDENCE_FAILED', detail: '修复候选最新的联验证据仍失败（退出码 ' + latest.exitCode + '）。' }
  if (latest.id === repair.failure.evidenceId) return { ok: false, code: 'REPAIR_EVIDENCE_STALE', detail: '不能把原始失败回执当作修复通过证据。' }
  const settlement = jointSource.listAgreements({ spaceId: repair.spaceId, mainKey: repair.mainKey, mainNumber: repair.mainNumber })
    .find(item => item.id === repair.agreementId && item.active === true)
  if (!settlement) return { ok: false, code: 'REPAIR_AGREEMENT_INACTIVE', detail: '联验约定已取消或失效。' }
  return { ok: true, code: 'READY_TO_VERIFY', repair, review, round: lastRound, delivery: activeDelivery, evidence: latest, deliveryCandidateCommit, finalCandidate }
}

/** Manager checks version-bound review, new confirmed delivery and post-delivery passing evidence; marks repair verified only then. */
export function verifyPostDeliveryRepair({ repairStore, reviewStore, mainSettleStore, jointSource, candidateStore = null, repairId, managerSessionId, resolveManager = null, note = '', at = new Date().toISOString() }) {
  if (!isText(managerSessionId)) throw new PostDeliveryRepairError('MANAGER_REQUIRED', '主管核对新证据必须带真实主管会话身份。')
  const assessed = assessPostDeliveryRepair({ repairStore, reviewStore, mainSettleStore, jointSource, candidateStore, repairId, managerSessionId, resolveManager })
  if (!assessed.ok) throw new PostDeliveryRepairError(assessed.code, assessed.detail)
  if (assessed.repair.status === 'verified') return { repair: assessed.repair, changed: false }
  const { repair, review, round, delivery, evidence, deliveryCandidateCommit, finalCandidate } = assessed
  const verification = {
    verifiedBy: managerSessionId, verifiedAt: at, note: String(note ?? '').slice(0, 1000),
    candidateCommit: repair.candidate.commit,
    reviewCandidateCommit: repair.candidate.commit,
    deliveryCandidateCommit,
    finalCandidateId: finalCandidate?.id ?? delivery.candidateId,
    review: { reviewId: review.id, round: round.round, verdict: round.verdict, candidateCommit: round.candidateCommit, tests: clone(round.tests) },
    delivery: { id: delivery.id, previousDeliveryId: repair.original.id, candidateId: delivery.candidateId, candidateCommit: delivery.approval.candidateCommit, deliveredCommit: delivery.delivery.headAfter, deliveredAt: delivery.delivery.deliveredAt, prNumber: delivery.delivery.prNumber, receiptEventId: receiptEventId(delivery) },
    evidence: { id: evidence.id, agreementId: evidence.agreementId, jointId: evidence.jointId, repoKey: evidence.repoKey, commit: evidence.commit, exitCode: evidence.exitCode, command: evidence.command, at: evidence.at, summary: evidence.summary },
    unaffectedRepos: repair.unaffected.map(item => ({ repoKey: item.repoKey, deliveryId: item.id, deliveredCommit: item.deliveredCommit })),
  }
  const updated = repairStore.update(repairId, target => {
    target.status = 'verified'
    target.review = { ...target.review, status: 'passed', candidateCommit: target.candidate.commit, verifiedRound: round.round }
    target.delivery = verification.delivery
    target.evidence = verification.evidence
    target.verification = verification
    target.queue = null
    target.continuity.queue = null
    target.history.push({ at, type: 'verified', detail: '主管核对通过：修复候选、复审通过轮次、新交付候选与交付后联验通过证据版本一致。原回执保留，未受影响仓未重做。', by: managerSessionId })
  })
  return { repair: updated, changed: true }
}

/** Read-only gate for settlement: any non-terminal repair keeps the main issue open. */
export function listPendingPostDeliveryRepairs(repairStore, main) {
  if (!repairStore || typeof repairStore.listByMain !== 'function') return []
  return repairStore.listByMain(main.spaceId, main.mainKey, main.mainNumber).filter(item => !TERMINAL.has(item.status)).map(item => ({ repairId: item.id, repoKey: item.repoKey, status: item.status, jointId: item.jointId }))
}


function repairDeliveryId(repair, sessionId) {
  return 'hive-post-delivery-repair-' + repair.id + '-' + sessionId
}

/** Build the repair instruction actually delivered to the responsible CURRENT executor. */
export function buildPostDeliveryRepairInstruction(repair, execution) {
  const original = repair.original ?? {}
  const failure = repair.failure ?? {}
  const lines = [
    '[HIVE-POST-DELIVERY-REPAIR issue=' + execution.issueKey + ' repair=' + repair.id + ' joint=' + repair.jointId + ' repo=' + repair.repoKey
      + ' base=' + original.candidateCommit + ' delivered=' + original.deliveredCommit + ']',
    '交付后跨仓联验失败，现定向回到本责任仓做增量修复；只改失效契约对应的责任范围。',
    '失败证据：' + (failure.evidenceId ?? 'unknown') + ' · 命令 ' + (failure.command ?? 'unknown') + ' · 退出码 ' + failure.exitCode + ' · 提交 ' + (failure.commit ?? 'unknown') + (failure.summary ? ' · ' + failure.summary : ''),
    '版本基线：原交付登记 ' + original.id + '，批准候选 ' + original.candidateCommit + '，正式版本 ' + original.deliveredCommit + '；修复必须产生新的候选提交，不能复用旧成功交付。',
    '边界：原交付回执仍可查，不默认回滚；未受影响仓不重做，已成功交付不重复执行。完成修复后在原分支提交新候选并运行原生测试，再进入独立复审。',
    '当前修复责任人：' + repair.continuity.assigneeSessionId + (repair.continuity.mode === 'transferred' ? '（经正式交接接任）' : '（原执行者）') + '；联验场景 ' + repair.jointId + '（' + repair.agreementId + '）。',
  ]
  return lines.join('\n')
}

/**
 * Real production dispatch for one repair: inspect the native session, queue when busy/inactive/revoked,
 * otherwise acquire a fresh seat on the same execution and deliver through the same native delivery
 * primitive as review fixes. Only an accepted native receipt advances to repair-sent; no blind resend.
 */
function sameDirectory(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || !left || !right) return false
  try { return fs.realpathSync(left) === fs.realpathSync(right) } catch { return path.resolve(left) === path.resolve(right) }
}

function blockRepairDispatch(repairStore, repairId, reason, at, sessionId) {
  const updated = repairStore.update(repairId, target => {
    target.status = 'dispatch-blocked'
    target.dispatch = { outcome: 'blocked', reason, at, deliveryId: null, sessionId }
    const last = target.history.at(-1)
    if (!last || last.type !== 'dispatch-blocked' || last.reason !== reason) target.history.push({ at, type: 'dispatch-blocked', reason, detail: '增量修复派发被门禁拒绝（' + reason + '）；未发送，条件恢复后可自动接续。' })
  })
  return { repair: updated, dispatched: false, changed: true, blocked: true, reason }
}

function queueRepairWait(repairStore, repair, { reason, outcome = 'waiting-capacity', at, sessionId, detail = null }) {
  if (repair.status === 'queued-continuation' && repair.dispatch?.reason === reason && repair.dispatch?.outcome === outcome) {
    return { repair, dispatched: false, changed: false, queued: true, reason }
  }
  const urgency = repair.continuity?.urgency === 'urgent' ? 'urgent' : 'normal'
  const reordered = reorderReleasedCapacity({ entries: repair.queue?.entries ?? [], repairId: repair.id, repoKey: repair.repoKey, urgency })
  const nextQueue = { urgency, entries: reordered.ordered, position: reordered.position, entryKey: 'post-delivery-repair:' + repair.id, skippedDelivered: reordered.skippedDelivered, reorderedAt: at }
  const updated = repairStore.update(repair.id, target => {
    target.status = 'queued-continuation'
    target.queue = clone(nextQueue)
    target.continuity.queue = { position: nextQueue.position, entryKey: nextQueue.entryKey, urgency }
    target.dispatch = { outcome, reason, at, deliveryId: null, sessionId }
    target.history.push({ at, type: 'dispatch-deferred', reason, detail: detail ?? ('增量修复排队等待（' + reason + '）；未登记伪造席位、未发送。'), position: nextQueue.position })
  })
  return { repair: updated, dispatched: false, changed: true, queued: true, reason }
}

/** Real latest-intake authorization, start-forbid policy and worktree/session path verification (read-only). */
async function verifyRepairTargetAuthorizationAndPath({ repair, execution, assignee, executionStore, intakeStore, worktreeStore, startAuthorizationStore, sessionController, agents, workingDirectory, signal, verifiedRepairClose }) {
  const worktreePath = execution.worktreePath
  if (!isText(worktreePath) || typeof sessionController?.list !== 'function') return { ok: false, kind: 'queued', reason: 'session-path-unreadable' }
  if (typeof verifiedRepairClose !== 'function' || !await verifiedRepairClose(execution, repair).catch(() => false)) {
    return { ok: false, kind: 'blocked', reason: 'repair-close-unverified' }
  }
  let listed = null
  try { listed = await sessionController.list({}, signal ?? undefined) } catch (error) { return { ok: false, kind: 'queued', reason: 'session-path-unreadable', detail: '无法回读会话 cwd（' + String(error?.message ?? error).slice(0, 160) + '）。' } }
  const row = (listed?.items ?? []).find(item => item.sessionId === assignee) ?? null
  if (!row) return { ok: false, kind: 'queued', reason: 'session-ownership-unverified', detail: '原生会话列表中找不到修复目标会话。' }
  if (!sameDirectory(await listedDirectory(row, agents, workingDirectory, sessionController, signal), worktreePath)) {
    return { ok: false, kind: 'queued', reason: 'session-path-mismatch', detail: '会话当前目录与登记工作树不一致（会话可能已切换其他工单现场）；拒绝复用。' }
  }
  if (!intakeStore?.getTakeover || !worktreeStore?.getByIssue || !startAuthorizationStore?.policy) {
    return { ok: false, kind: 'blocked', reason: 'repair-authority-unreadable' }
  }
  const latestIntake = intakeStore.getTakeover({ repoKey: execution.repoKey, number: execution.number })
  if (!latestIntake || (latestIntake.spaceId && latestIntake.spaceId !== repair.spaceId)) return { ok: false, kind: 'blocked', reason: 'intake-missing', detail: '最新工单接管登记不存在或空间不一致。' }
  const authz = verifyStartAuthorization({ space: { id: repair.spaceId }, intake: latestIntake, intakeStore })
  if (!authz.ok) return { ok: false, kind: 'blocked', reason: authz.reason ?? 'start-unauthorized', detail: authz.message ?? '开工授权校验未通过。' }
  if (latestIntake.scope?.state === 'cancelled') return { ok: false, kind: 'blocked', reason: 'intake-cancelled-or-closed', detail: '执行范围已取消。' }
  if (latestIntake.hold?.active || latestIntake.queue?.hold || latestIntake.startIntent?.revoked) return { ok: false, kind: 'blocked', reason: 'intake-held' }
  let forbidden = false
  try { forbidden = resolveStartPolicy(startAuthorizationStore.policy(), { spaceId: repair.spaceId, repoKey: execution.repoKey, issueKey: execution.issueKey }).forbidden === true } catch { forbidden = true }
  if (forbidden) return { ok: false, kind: 'blocked', reason: 'start-forbidden' }
  const wt = worktreeStore.getByIssue(execution.repoKey, execution.number)
  if (!wt || !isText(wt.path)) return { ok: false, kind: 'queued', reason: 'worktree-unverified', detail: '工作树登记表中找不到该工单的工作树记录。' }
  if (!sameDirectory(wt.path, worktreePath)) return { ok: false, kind: 'queued', reason: 'worktree-path-mismatch', detail: '登记工作树与执行工作树不一致。' }
  if (executionStore && typeof executionStore.list === 'function' && executionStore.list().some(other => other.id !== execution.id && other.sessionId === assignee && other.seats?.at(-1)?.status === 'held')) {
    return { ok: false, kind: 'queued', reason: 'session-assigned-elsewhere', detail: '该会话当前仍绑定其他工单执行登记的持有席位。' }
  }
  return { ok: true, intake: latestIntake, worktreePath }
}

/**
 * Dispatch one repair through real capacity planning, latest intake authorization and path checks.
 * Only planCapacity-granted slots are passed to acquireSeat (with latest intake); a full pool queues
 * without acquiring a fabricated seat or sending. Only an accepted/observed native receipt advances.
 */
export async function dispatchPostDeliveryRepair({
  agents, workingDirectory,
  repairStore, executionStore, sessionController, repairId, signal = null, at = new Date().toISOString(),
  canAct = null, urgency = null, intakeStore = null, worktreeStore = null, startAuthorizationStore = null,
  capacityBackfill = null, capacityPaused = null, capacityLimit = null, verifiedRepairClose = null,
}) {
  const repair = repairStore.getById(repairId)
  if (!repair) throw new PostDeliveryRepairError('REPAIR_NOT_FOUND', '增量修复记录不存在：' + repairId)
  if (TERMINAL.has(repair.status)) return { repair, dispatched: false, changed: false, terminal: true }
  if (repair.dispatch?.outcome === 'accepted' || repair.dispatch?.outcome === 'observed') return { repair, dispatched: false, changed: false, duplicate: true }
  if (repair.dispatch?.outcome === 'rejected' || repair.dispatch?.outcome === 'unknown') return { repair, dispatched: false, changed: false, stopped: true, reason: 'dispatch-' + repair.dispatch.outcome }
  if (typeof canAct === 'function') {
    const gate = await canAct()
    if (!gate?.allowed) return blockRepairDispatch(repairStore, repairId, gate?.reason ?? 'not-allowed', at, repair.continuity.assigneeSessionId)
  }
  const execution = executionStore.getById(repair.responsibility.executionId)
  if (!execution) throw new PostDeliveryRepairError('RESPONSIBLE_EXECUTION_NOT_FOUND', '责任执行登记不存在，不能派发修复。')
  const assignee = repair.continuity.assigneeSessionId
  if (!isText(assignee) || execution.sessionId !== assignee) {
    const updated = repairStore.update(repairId, target => {
      target.status = 'queued-continuation'
      target.dispatch = { outcome: 'waiting-executor-match', reason: 'executor-changed', at, deliveryId: null, sessionId: assignee }
      if (target.history.at(-1)?.reason !== 'executor-changed') target.history.push({ at, type: 'dispatch-deferred', reason: 'executor-changed', detail: '修复责任人与执行登记当前会话不一致；未发送，待正式同步后再派发。' })
    })
    return { repair: updated, dispatched: false, changed: true, queued: true, reason: 'executor-changed' }
  }
  const deliveryId = repairDeliveryId(repair, assignee)
  if (Array.isArray(execution.deliveries) && execution.deliveries.some(item => item.id === deliveryId)) {
    const existing = execution.deliveries.find(item => item.id === deliveryId)
    if (existing.status === 'accepted' || existing.status === 'observed') {
      const updated = repairStore.update(repairId, target => {
        if (target.status !== 'repair-sent') target.status = 'repair-sent'
        target.dispatch = { deliveryId, requestId: deliveryId, sessionId: assignee, outcome: existing.status === 'observed' ? 'observed' : 'accepted', sentAt: existing.acceptedAt ?? at, receipt: 'native', duplicate: true }
        if (!target.history.some(entry => entry.type === 'dispatched' && entry.deliveryId === deliveryId)) target.history.push({ at, type: 'dispatched', deliveryId, sessionId: assignee, detail: '原生回执已确认先前修复投递 ' + deliveryId + '，不再重发。' })
      })
      return { repair: updated, dispatched: false, changed: false, duplicate: true, deliveryId }
    }
    return { repair, dispatched: false, changed: false, stopped: true, reason: 'delivery-' + existing.status }
  }
  const targetCheck = await verifyRepairTargetAuthorizationAndPath({ repair, execution, assignee, executionStore, intakeStore, worktreeStore, startAuthorizationStore, sessionController, agents, workingDirectory, signal, verifiedRepairClose })
  if (!targetCheck.ok && targetCheck.kind === 'blocked') return blockRepairDispatch(repairStore, repairId, targetCheck.reason, at, assignee)
  if (!targetCheck.ok) return queueRepairWait(repairStore, repair, { reason: targetCheck.reason, outcome: 'waiting-path-or-session', at, sessionId: assignee, detail: targetCheck.detail })

  // Native busy/inactive check: unknown state also queues and never sends blindly.
  let state = null
  try {
    if (!sessionController || typeof sessionController.state !== 'function') throw new Error('sessionController unavailable')
    state = await sessionController.state({ sessionId: assignee }, signal ?? AbortSignal.timeout(30_000))
  } catch (error) {
    if (repair.status !== 'queued-continuation' || repair.dispatch?.reason !== 'native-state-unreadable') scheduleRepairContinuation({ repairStore, executionStore, mainSettleStore: { listByMain: () => [] }, repairId, urgency: urgency ?? repair.continuity.urgency, at })
    return queueRepairWait(repairStore, repairStore.getById(repairId), { reason: 'native-state-unreadable', outcome: 'waiting-native-state', at, sessionId: assignee, detail: '无法读取原执行会话原生状态；按忙时排队，不发送。' })
  }
  const busy = state?.running === true || (Array.isArray(state?.queue) && state.queue.length > 0)
  const inactive = state?.active === false
  if (busy || inactive) {
    const busyReason = busy ? 'executor-busy' : 'executor-inactive'
    const currentRepair = repairStore.getById(repairId)
    if (currentRepair.status !== 'queued-continuation' || currentRepair.continuity?.mode !== 'queued-original' || currentRepair.dispatch?.reason !== busyReason) {
      scheduleRepairContinuation({ repairStore, executionStore, mainSettleStore: { listByMain: () => [] }, repairId, urgency: urgency ?? currentRepair.continuity.urgency, at })
      const updated = repairStore.update(repairId, target => {
        target.dispatch = { outcome: busy ? 'waiting-executor-busy' : 'waiting-executor-inactive', reason: busyReason, at, deliveryId: null, sessionId: assignee }
        target.history.push({ at, type: 'dispatch-deferred', reason: busyReason, detail: busy ? '原执行者忙：按紧急/返修顺位排队接续，未发送重复指令。' : '原执行会话当前不可用：保留待派发，未发送。' })
      })
      return { repair: updated, dispatched: false, changed: true, queued: true, reason: busyReason }
    }
    return { repair: currentRepair, dispatched: false, changed: false, queued: true, reason: busyReason }
  }
  const blockedGate = executionGate(execution)
  if (blockedGate.blocked && blockedGate.reason !== 'auto-resend-blocked') return blockRepairDispatch(repairStore, repairId, blockedGate.reason, at, assignee)

  // Real capacity plan against persisted held seats + scheduler reservations; never fabricate resources: [].
  const backfillSnap = typeof capacityBackfill?.snapshot === 'function' ? capacityBackfill.snapshot() : null
  const held = [...heldFromExecutions(executionStore.list()), ...(Array.isArray(backfillSnap?.reservations) ? backfillSnap.reservations : [])]
  const pausedNow = (typeof capacityPaused === 'function' ? capacityPaused() === true : capacityPaused === true) || backfillSnap?.paused === true
  const limit = pausedNow ? 0 : (Number.isSafeInteger(backfillSnap?.capacity) ? backfillSnap.capacity : (Number.isSafeInteger(capacityLimit) ? capacityLimit : DEFAULT_CAPACITY))
  const repairSlotId = 'post-delivery-repair:' + repair.id + ':' + assignee
  const repairResources = ['worktree:' + path.resolve(targetCheck.worktreePath)]
  const latestSeat = execution.seats?.at(-1)
  let acquiredSeat = false
  if (latestSeat?.status === 'held') {
    if (latestSeat.deliveryId !== null && latestSeat.deliveryId !== undefined) {
      return queueRepairWait(repairStore, repair, { reason: 'seat-busy', outcome: 'waiting-seat', at, sessionId: assignee, detail: '原执行席位仍绑定其它投递 ' + latestSeat.deliveryId + '；排队等待，未发送。' })
    }
    if (latestSeat.slotId !== repairSlotId) {
      return queueRepairWait(repairStore, repair, { reason: 'seat-held-other', outcome: 'waiting-seat', at, sessionId: assignee, detail: '执行登记已持有其他名额 ' + latestSeat.slotId + '；排队等待其释放。' })
    }
  } else {
    const plan = planCapacity({
      capacity: limit,
      held,
      candidates: [{ key: execution.issueKey, issueKey: execution.issueKey, spaceId: repair.spaceId, slotId: repairSlotId, resources: repairResources, ready: true, dispatchable: true, authorized: true, startRequested: true }],
    })
    const granted = plan.granted.find(item => item.issueKey === execution.issueKey) ?? null
    if (!granted) {
      const skipReason = plan.skipped.find(item => item.issueKey === execution.issueKey)?.reason ?? 'capacity'
      return queueRepairWait(repairStore, repair, { reason: skipReason === 'exclusive' ? 'resource-conflict' : skipReason, outcome: 'waiting-capacity', at, sessionId: assignee, detail: '真实容量/资源计划未授予修复席位（' + skipReason + '，free=' + plan.free + '）；不登记伪造席位、不发送。' })
    }
    try {
      executionStore.acquireSeat({
        space: { id: repair.spaceId },
        intake: targetCheck.intake ?? { repoKey: execution.repoKey, number: execution.number },
        slot: granted.slot,
      })
      acquiredSeat = true
    } catch (error) {
      return queueRepairWait(repairStore, repair, { reason: error?.code ?? 'seat-unavailable', outcome: 'waiting-seat', at, sessionId: assignee, detail: '真实席位登记暂不可取得（' + (error?.code ?? error?.message ?? error) + '）；排队等待，未发送。' })
    }
  }
  const freshExecution = executionStore.getById(execution.id)
  const instruction = buildPostDeliveryRepairInstruction(repair, freshExecution)
  try {
    const result = await deliverReviewFix({
      executionStore, executionId: execution.id, deliveryId, sessionId: assignee, instruction,
      sessionController, signal: signal ?? AbortSignal.timeout(120_000), allowAutoResendBlocked: true,
      beforeWrite: async () => {
        const currentRepair = repairStore.getById(repairId)
        if (!currentRepair || TERMINAL.has(currentRepair.status)) return { proceed: false, reason: 'repair-terminal' }
        const currentExecution = executionStore.getById(execution.id)
        if (!currentExecution || currentExecution.sessionId !== assignee) return { proceed: false, reason: 'executor-changed' }
        const currentGate = executionGate(currentExecution)
        if (currentGate.blocked && currentGate.reason !== 'auto-resend-blocked') return { proceed: false, reason: currentGate.reason }
        const nowTarget = await verifyRepairTargetAuthorizationAndPath({ repair: currentRepair, execution: currentExecution, assignee, executionStore, intakeStore, worktreeStore, startAuthorizationStore, sessionController, agents, workingDirectory, signal, verifiedRepairClose })
        if (!nowTarget.ok) return { proceed: false, reason: nowTarget.reason }
        if (typeof canAct === 'function' && !(await canAct())?.allowed) return { proceed: false, reason: 'not-allowed' }
        if (capacityBackfill?.snapshot().paused || TERMINAL.has(repairStore.getById(repairId)?.status)) return { proceed: false, reason: 'repair-inactive' }
        return { proceed: true }
      },
    })
    const outcome = result.outcome
    if (outcome === 'accepted' || outcome === 'observed') {
      const updated = repairStore.update(repairId, target => {
        target.status = 'repair-sent'
        target.dispatch = { deliveryId, requestId: deliveryId, sessionId: assignee, outcome: outcome === 'observed' ? 'observed' : 'accepted', sentAt: at, receipt: 'native', probe: result.probe ?? null }
        if (!target.history.some(entry => entry.type === 'dispatched' && entry.deliveryId === deliveryId)) target.history.push({ at, type: 'dispatched', deliveryId, sessionId: assignee, detail: '定向增量修复已通过原生 prompt 实际送达 ' + assignee + '（请求 ' + deliveryId + '，原生回执 ' + outcome + '）。' })
      })
      return { repair: updated, dispatched: true, changed: true, deliveryId, outcome, execution: result.record }
    }
    if (outcome === 'rejected') {
      try {
        const cur = executionStore.getById(execution.id)
        if (cur.seats.at(-1)?.status === 'held' && (cur.seats.at(-1)?.deliveryId === deliveryId || cur.seats.at(-1)?.deliveryId === null)) executionStore.releaseSeat(execution.id, { reason: 'post-delivery-repair-rejected', evidence: { deliveryId } })
      } catch { /* keep original rejection evidence */ }
    }
    const updated = repairStore.update(repairId, target => {
      target.status = outcome === 'rejected' ? 'dispatch-rejected' : 'dispatch-unknown'
      target.dispatch = { deliveryId, requestId: deliveryId, sessionId: assignee, outcome, sentAt: at, receipt: outcome, probe: result.probe ?? null }
      target.history.push({ at, type: 'dispatch-' + outcome, deliveryId, sessionId: assignee, detail: '原生投递结果为 ' + outcome + '；不盲重发，保留真实回执待核对。' })
    })
    return { repair: updated, dispatched: false, changed: true, deliveryId, outcome, rejected: outcome === 'rejected', unknown: outcome === 'unknown' }
  } catch (error) {
    if (acquiredSeat) {
      try {
        const cur = executionStore.getById(execution.id)
        if (cur.seats.at(-1)?.status === 'held' && (cur.seats.at(-1)?.deliveryId === null || cur.seats.at(-1)?.deliveryId === deliveryId)) executionStore.releaseSeat(execution.id, { reason: 'post-delivery-repair-not-sent', evidence: { reason: error?.reason ?? error?.code ?? String(error?.message ?? error) } })
      } catch { /* no seat left behind */ }
    }
    const reason = error?.blocked?.reason ?? error?.code ?? 'dispatch-failed'
    const updated = repairStore.update(repairId, target => {
      target.status = 'queued-continuation'
      target.dispatch = { deliveryId, requestId: deliveryId, sessionId: assignee, outcome: 'not-sent', reason, at, receipt: null }
      target.history.push({ at, type: 'dispatch-deferred', deliveryId, sessionId: assignee, reason, detail: '修复投递未发出（' + reason + '）；未确认落地，保留排队，不盲重发。' })
    })
    return { repair: updated, dispatched: false, changed: true, queued: true, reason }
  }
}

/**
 * Capacity backfill queue for incremental post-delivery repairs, driven by capacity-service's real
 * tick/settle observers. Uses the same real dispatch function and stores; never manually re-records
 * failures or bypasses capacity/auth/path checks. Serialized per instance so each repair sends at most once.
 */
export function createPostDeliveryRepairBackfill({
  repairStore, executionStore, intakeStore = null, worktreeStore = null, startAuthorizationStore = null,
  sessionController = null, nativeServices = null, workingDirectory = null, capacityBackfill = null, paused = null, canAct = null, verifiedRepairClose = null,
  onDelivered = null, onTrackSession = null, now = () => new Date().toISOString(),
} = {}) {
  let chain = Promise.resolve()
  const resolveController = () => (typeof sessionController === 'function' ? sessionController() : sessionController) ?? (typeof nativeServices === 'function' ? nativeServices()?.sessionController : null) ?? null
  async function drainOnce({ repairId = null } = {}) {
    if (!repairStore || typeof repairStore.list !== 'function') return { skipped: true, results: [] }
    const candidates = repairStore.list().filter(item => !TERMINAL.has(item.status)
      && !['repair-sent', 'dispatch-rejected', 'dispatch-unknown'].includes(item.status)
      && !['accepted', 'observed', 'rejected', 'unknown'].includes(item.dispatch?.outcome)
      && (repairId === null || item.id === repairId))
    candidates.sort((a, b) => {
      const au = a.continuity?.urgency === 'urgent' ? 0 : 1
      const bu = b.continuity?.urgency === 'urgent' ? 0 : 1
      if (au !== bu) return au - bu
      const ap = a.queue?.position ?? 999
      const bp = b.queue?.position ?? 999
      if (ap !== bp) return ap - bp
      return String(a.openedAt ?? '').localeCompare(String(b.openedAt ?? ''))
    })
    const results = []
    for (const candidate of candidates) {
      if (typeof canAct === 'function') {
        let gate = null
        try { gate = canAct(candidate.spaceId) } catch { gate = { allowed: false } }
        if (!gate?.allowed) continue
      }
      const assignee = candidate.continuity?.assigneeSessionId
      if (typeof onTrackSession === 'function' && isText(assignee)) onTrackSession(assignee)
      try {
        const res = await dispatchPostDeliveryRepair({
          repairStore, executionStore, sessionController: resolveController(), agents: nativeServices?.()?.agents, workingDirectory,
          intakeStore, worktreeStore, startAuthorizationStore, capacityBackfill, verifiedRepairClose, capacityPaused: paused,
          repairId: candidate.id, at: now(),
          canAct: typeof canAct === 'function' ? () => canAct(candidate.spaceId) : null,
        })
        if (res.dispatched && typeof onDelivered === 'function') onDelivered({ sessionId: assignee, repair: res.repair, deliveryId: res.deliveryId ?? null })
        results.push({ repairId: candidate.id, dispatched: res.dispatched === true, queued: res.queued === true, blocked: res.blocked === true, status: res.repair?.status ?? null, reason: res.reason ?? null })
      } catch (error) {
        results.push({ repairId: candidate.id, dispatched: false, error: error?.code ?? String(error?.message ?? error) })
      }
    }
    return { skipped: false, results }
  }
  function processQueue(options = {}) {
    const next = chain.then(() => drainOnce(options), () => drainOnce(options))
    chain = next.catch(() => {})
    return next
  }
  return { processQueue, drain: processQueue }
}
/** Sync already-performed real hive_handover_issue receipt into active repairs; no second transfer is attempted. */
export function syncPostDeliveryRepairsAfterHandover({ repairStore, execution, handover, reviewIds = [], at = new Date().toISOString() }) {
  if (!repairStore || !execution || !handover) return []
  const active = repairStore.list().filter(item => item.responsibility?.executionId === execution.id && !TERMINAL.has(item.status))
  const moved = []
  for (const repair of active) {
    if (repair.continuity.assigneeSessionId === handover.toSessionId && repair.continuity.mode === 'transferred' && repair.continuity.transfers.some(entry => entry.handoverId === handover.id)) { moved.push(repair); continue }
    const updated = repairStore.update(repair.id, target => {
      const from = target.continuity.assigneeSessionId
      target.continuity.mode = 'transferred'
      target.continuity.assigneeSessionId = handover.toSessionId
      target.continuity.originalBusy = false
      target.continuity.queue = null
      target.queue = null
      if (target.status === 'queued-continuation') target.status = 'repairing'
      target.continuity.transfers.push({ at, handoverId: handover.id, deliveryId: handover.deliveryId, kind: handover.kind, fromSessionId: from, toSessionId: handover.toSessionId, reason: String(handover.reason ?? ''), reviewId: reviewIds.at(-1) ?? null })
      target.history.push({ at, type: 'transferred', detail: '原执行者忙：经已核实原生回执的正式交接 ' + handover.id + ' 由 ' + from + ' 转交 ' + handover.toSessionId + ' 接续修复。', handoverId: handover.id, deliveryId: handover.deliveryId })
    })
    moved.push(updated)
  }
  return moved
}

/** Production hook after a real review round submit: bind the repair candidate/review automatically. */
export function syncPostDeliveryRepairReviews({ repairStore, reviewStore, executionId, reviewId, at = new Date().toISOString() }) {
  if (!repairStore || !reviewStore) return []
  const review = reviewStore.getById(reviewId)
  if (!review || !['in-review', 'passed'].includes(review.status)) return []
  const active = repairStore.list().filter(item => item.responsibility?.executionId === executionId && !TERMINAL.has(item.status))
  const out = []
  for (const repair of active) {
    const commit = review.currentCandidate?.commit
    if (!commit || commit === repair.original.candidateCommit || commit === repair.original.deliveredCommit) continue
    try {
      const result = bindRepairReview({ repairStore, reviewStore, repairId: repair.id, reviewId, candidateCommit: commit, at })
      out.push({ repairId: repair.id, reviewId, candidateCommit: commit, changed: result.changed, status: result.repair.status })
    } catch (error) {
      out.push({ repairId: repair.id, reviewId, candidateCommit: commit, error: error?.code ?? 'BIND_FAILED', detail: String(error?.message ?? error).slice(0, 300) })
    }
  }
  return out
}

export function snapshotUnaffectedDeliveries(repairStore, main) {
  const repairs = repairStore.listByMain(main.spaceId, main.mainKey, main.mainNumber)
  const seen = new Map()
  for (const repair of repairs) for (const item of repair.unaffected ?? []) if (!seen.has(item.id)) seen.set(item.id, item)
  return [...seen.values()]
}
