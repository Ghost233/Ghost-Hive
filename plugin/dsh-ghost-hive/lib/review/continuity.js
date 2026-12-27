import { createHash } from 'node:crypto'

/**
 * #220: one qualified reviewer session may review different issues in
 * sequence, but every issue is a separate context. A prior review's briefing,
 * findings, approval and test runs never satisfy the current review. This
 * module is deliberately read-only over review records: the existing review
 * store remains the source of truth for rounds and immutable evidence.
 */
export class ReviewContinuityError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ReviewContinuityError'
    this.code = code
  }
}

function requirementDigest(requirements) {
  const value = { source: requirements.source, title: requirements.title, body: requirements.body }
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function priorRecordsForReviewer(reviewStore, reviewerSessionId, currentReviewId, { spaceId = null, visibleReviewIds = null } = {}) {
  // Review registrations are append-only in the persisted store. Their array
  // order is the trusted creation sequence; createdAt is display metadata and
  // random ids are not chronological. Records after the current one are never
  // prior history, even when a caller reads an older result later.
  const records = reviewStore.list()
  const currentIndex = records.findIndex(record => record.id === currentReviewId)
  if (currentIndex < 0) throw new ReviewContinuityError('REVIEW_NOT_FOUND', `审查登记不存在：${currentReviewId}`)
  const visible = visibleReviewIds === null || visibleReviewIds === undefined ? null : new Set(visibleReviewIds)
  return records.slice(0, currentIndex).filter(record =>
    record.reviewer.sessionId === reviewerSessionId
    && (spaceId === null || record.spaceId === spaceId)
    && (visible === null || visible.has(record.id)),
  )
}

/** Reviews already performed by this reviewer session, excluding the current record. */
export function priorReviewsForReviewer(reviewStore, reviewerSessionId, currentReviewId, options = {}) {
  return priorRecordsForReviewer(reviewStore, reviewerSessionId, currentReviewId, options)
    .map(record => ({ reviewId: record.id, issueKey: record.issueKey, candidateCommit: record.currentCandidate.commit, status: record.status }))
}

/** Describe continuous reuse without merging any prior review's contents. */
export function reviewerContinuity(reviewStore, record, { visibleReviewIds = null } = {}) {
  const prior = priorReviewsForReviewer(reviewStore, record.reviewer.sessionId, record.id, {
    spaceId: record.spaceId,
    visibleReviewIds,
  })
  return {
    sessionId: record.reviewer.sessionId,
    currentReviewId: record.id,
    reused: prior.length > 0,
    priorReviewIds: prior.map(item => item.reviewId),
    priorIssueKeys: [...new Set(prior.map(item => item.issueKey))],
    priorStatuses: prior.map(item => ({ reviewId: item.reviewId, status: item.status })),
  }
}

/**
 * The per-review boundary that travels with the briefing. It names only the
 * current registration and explicitly fences prior work in the same session.
 */
export function reviewContextBoundary(record) {
  return [
    `[HIVE-REVIEW-CONTEXT review=${record.id} issue=${record.issueKey} executor=${record.executorSessionId} candidate=${record.currentCandidate.commit} round=${record.currentCandidate.round}]`,
    '上下文边界：仅本登记绑定的原始需求、当前候选、当前原执行会话的原生测试证据和本登记结论有效。',
    '若本会话此前审查过其他工单或其他候选，其意见、通过结论、失败轮次与测试证据均不得带入、继承或合并；此前通过不表示本工单通过。',
    '请重新对照下列当前原始需求与当前候选独立核对，提交时使用本登记 reviewId；不得以其他审查的结果、批准或测试代替本轮依据。',
  ]
}

function currentBriefing(record) {
  return [...(record.briefings ?? [])].reverse().find(item =>
    item.commit === record.currentCandidate.commit
    && item.round === record.currentCandidate.round
    && item.sessionId === record.reviewer.sessionId
    && (item.outcome === 'accepted' || item.outcome === 'observed'))
}

/**
 * A reviewer that is being reused must receive this review's own candidate-
 * and round-bound briefing before its verdict is accepted. On the first use of
 * a fresh reviewer there is no earlier context to fence; existing first-review
 * callers stay compatible. For a reused reviewer a receipt from another review
 * is never consulted, so a missing/stale current briefing fails closed.
 */
export function assertReviewContextBound({ reviewStore, record, reviewerSessionId = record.reviewer.sessionId }) {
  // Continuous reuse across different issues is the context boundary here.
  // A single issue still has its own historic multi-round/reopen flow, where
  // current-candidate binding is checked by the existing review ledger.
  // Security checks retain the complete real participation history of this
  // native session, across spaces and regardless of read authorization. Never
  // filter this gate by the readback's caller-visible scope.
  const prior = priorReviewsForReviewer(reviewStore, record.reviewer.sessionId, record.id)
    .filter(item => item.issueKey !== record.issueKey)
  if (prior.length === 0) {
    return { required: false, bound: null, reused: false, priorReviewIds: [] }
  }
  if (reviewerSessionId !== record.reviewer.sessionId) {
    throw new ReviewContinuityError('REVIEWER_MISMATCH', `提交者 ${reviewerSessionId} 不是本登记审查者 ${record.reviewer.sessionId}。`)
  }
  const receipt = currentBriefing(record)
  if (!receipt) {
    throw new ReviewContinuityError(
      'REVIEW_CONTEXT_UNBOUND',
      `审查会话 ${record.reviewer.sessionId} 已审查过其他工单；本登记 ${record.id} 尚未收到当前候选 ${record.currentCandidate.commit} 第 ${record.currentCandidate.round} 轮的独立简报，不能沿用其他工单的上下文或回执提交。`,
    )
  }
  return {
    required: true,
    recovered: false,
    reused: true,
    priorReviewIds: prior.map(item => item.reviewId),
    bound: { reviewId: record.id, issueKey: record.issueKey, candidateCommit: receipt.commit, round: receipt.round, deliveryId: receipt.deliveryId, outcome: receipt.outcome },
  }
}

/**
 * A queued receipt is not a consumed context. A reused reviewer may submit
 * only after this review's current briefing appears as a native user message
 * in that reviewer session. This prevents an older turn (for example A) from
 * submitting B while B's fresh briefing is still waiting in the inbox.
 */
export function assertNativeReviewContextBound({ reviewStore, record, reviewerSessionId = record.reviewer.sessionId, events = [] }) {
  const checked = assertReviewContextBound({ reviewStore, record, reviewerSessionId })
  if (!checked.required) return { ...checked, nativeEventConfirmed: false, nativeSeq: null }
  const receipt = currentBriefing(record)
  const delivered = [...events].find(event => event.type === 'user/message' && event.data?.source?.rpcId === receipt.deliveryId)
  if (!delivered) {
    throw new ReviewContinuityError(
      'REVIEW_CONTEXT_UNCONSUMED',
      `本登记 ${record.id} 的简报回执 ${receipt.deliveryId} 尚未进入审查会话 ${record.reviewer.sessionId} 的原生用户消息；不能沿用上一个工单或上一轮的上下文提交。`,
    )
  }
  return { ...checked, nativeEventConfirmed: true, nativeSeq: delivered.seq }
}

/** Read back exactly one review result, never a merged or latest-global view. */
export function readReviewOutcome(reviewStore, { reviewId = null, repoKey = null, number = null } = {}) {
  let record
  if (typeof reviewId === 'string' && reviewId.trim() !== '') {
    record = reviewStore.getById(reviewId.trim())
    if (!record) throw new ReviewContinuityError('REVIEW_NOT_FOUND', `审查登记不存在：${reviewId}`)
    if (repoKey !== null && number !== null && (record.repoKey !== repoKey || record.number !== number)) {
      throw new ReviewContinuityError('REVIEW_ISSUE_MISMATCH', `审查 ${record.id} 属于 ${record.issueKey}，不属于请求的 ${repoKey}#${number}；未混用其他审查结果。`)
    }
  } else {
    if (typeof repoKey !== 'string' || repoKey === '' || !Number.isSafeInteger(number) || number <= 0) {
      throw new ReviewContinuityError('REVIEW_SELECTOR_REQUIRED', '读回审查结果必须指定 reviewId 或具体工单。')
    }
    record = reviewStore.getLatestByIssue(repoKey, number)
    if (!record) throw new ReviewContinuityError('REVIEW_NOT_FOUND', `工单 ${repoKey}#${number} 尚无审查登记。`)
  }
  const last = record.rounds.at(-1) ?? null
  return {
    reviewId: record.id,
    issueKey: record.issueKey,
    spaceId: record.spaceId,
    executionId: record.executionId,
    executorSessionId: record.executorSessionId,
    reviewer: structuredClone(record.reviewer),
    reviewerSessionId: record.reviewer.sessionId,
    status: record.status,
    verdict: last?.verdict ?? null,
    currentCandidate: structuredClone(record.currentCandidate),
    requirements: { ...record.requirements, digest: requirementDigest(record.requirements) },
    worktreePath: record.worktreePath,
    branch: record.branch,
    baseCommit: record.baseCommit,
    rounds: structuredClone(record.rounds),
    briefings: structuredClone(record.briefings ?? []),
    mergeAuthorized: false,
    updatedAt: record.updatedAt,
  }
}
