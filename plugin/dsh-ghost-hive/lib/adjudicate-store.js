import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { reviewerLineupOf } from './review-store.js'

export class AdjudicationStoreError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'AdjudicationStoreError'
    this.code = code
  }
}

/**
 * Q23–Q30 (#271): after three consecutive formal review failures (initial
 * review + two repair re-reviews) stop the loop, an independent read-only
 * adjudicator rules per item on established / requiredInIssue / blocking and
 * classifies misjudgment, missed fix, infeasible plan, requirement ambiguity,
 * resource wait or undecidable.
 */
export const ADJUDICATION_CONCLUSIONS = Object.freeze([
  'misjudged',
  'missed-fix',
  'infeasible',
  'ambiguous',
  'resource-wait',
  'undecidable',
])

export const ADJUDICATION_STATUS = Object.freeze([
  'in-progress',
  'concluded',
  'returned',
  'escalated',
  'waiting',
  'undecidable',
])

const STATUS_FOR_CONCLUSION = Object.freeze({
  misjudged: 'concluded',
  'missed-fix': 'returned',
  infeasible: 'escalated',
  ambiguous: 'escalated',
  'resource-wait': 'waiting',
  undecidable: 'undecidable',
})

const RETURN_OUTCOMES = new Set(['pending', 'accepted', 'observed', 'rejected', 'unknown', 'error'])
const ACCEPTED_RETURN = new Set(['accepted', 'observed'])
const HANDOFF_STATUS = new Set(['delivered', 'pending'])
const BRIEFING_OUTCOMES = new Set(['accepted', 'observed', 'rejected', 'unknown', 'error'])
const ACCEPTED_BRIEFING = new Set(['accepted', 'observed'])

function validateTrigger(trigger) {
  if (trigger === undefined) return
  if (!trigger || typeof trigger !== 'object') invalid('trigger')
  if (trigger.kind !== 'review-rounds-exhausted') invalid('trigger kind')
  if (!Number.isSafeInteger(trigger.failedRounds) || trigger.failedRounds < 1) invalid('trigger failed rounds')
  if (!isNonEmptyString(trigger.candidateCommit)) invalid('trigger candidate')
  if (!isNonEmptyString(trigger.lastRoundAt)) invalid('trigger time')
}

function validateBriefings(record) {
  if (record.briefings === undefined) return
  if (!Array.isArray(record.briefings)) invalid('briefings')
  let acceptedIndex = -1
  record.briefings.forEach((briefing, index) => {
    if (!briefing || !isNonEmptyString(briefing.at) || !isNonEmptyString(briefing.deliveryId)
      || briefing.sessionId !== record.adjudicator.sessionId || !BRIEFING_OUTCOMES.has(briefing.outcome)) invalid('briefing receipt')
    if (briefing.detail !== null && typeof briefing.detail !== 'string') invalid('briefing detail')
    if (ACCEPTED_BRIEFING.has(briefing.outcome)) {
      if (acceptedIndex >= 0) invalid('duplicate accepted briefing')
      acceptedIndex = index
    }
  })
  if (acceptedIndex >= 0 && acceptedIndex !== record.briefings.length - 1) invalid('briefing after acceptance')
  if (new Set(record.briefings.map(item => item.deliveryId)).size > 1) invalid('briefing delivery key changed')
}

function validateHandoff(record) {
  if (record.handoff === null) return
  if (!record.handoff || typeof record.handoff !== 'object') invalid('handoff')
  const handoff = record.handoff
  if (!HANDOFF_STATUS.has(handoff.status)) invalid('handoff status')
  if (handoff.role !== 'repo-owner' && handoff.role !== 'coordinator') invalid('handoff role')
  if (!isNonEmptyString(handoff.at)) invalid('handoff at')
  if (handoff.status === 'delivered') {
    if (!isNonEmptyString(handoff.sessionId)) invalid('delivered handoff without a session')
    if (handoff.reason !== null) invalid('delivered handoff with a pending reason')
  } else {
    if (!isNonEmptyString(handoff.reason)) invalid('pending handoff without a reason')
  }
}

function invalid(reason) {
  throw new Error(`dsh-ghost-hive: invalid adjudication store (${reason})`)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function validateItems(items) {
  if (!Array.isArray(items)) invalid('items')
  for (const item of items) {
    if (!item || !Number.isSafeInteger(item.round) || item.round < 1) invalid('item round')
    if (item.findingId !== null && typeof item.findingId !== 'string') invalid('item finding id')
    if (!isNonEmptyString(item.summary)) invalid('item summary')
    if (!isNonEmptyString(item.basis)) invalid('item basis')
    for (const key of ['established', 'requiredInIssue', 'blocking']) {
      if (item[key] !== undefined && typeof item[key] !== 'boolean') invalid(`item ${key}`)
    }
    if (item.established === false && item.blocking === true) invalid('item non-established blocking')
    if (item.requiredInIssue === false && item.blocking === true) invalid('item non-required blocking')
  }
}

function validateReturnAttempts(record) {
  if (!Array.isArray(record.returnAttempts)) invalid('return attempts')
  const keys = new Set()
  let acceptedIndex = -1
  record.returnAttempts.forEach((attempt, index) => {
    if (!attempt || !isNonEmptyString(attempt.at) || !isNonEmptyString(attempt.deliveryId) || !RETURN_OUTCOMES.has(attempt.outcome)) invalid('return attempt')
    if (attempt.sessionId !== record.executorSessionId) invalid('return attempt outside the original executor')
    if (attempt.detail !== null && typeof attempt.detail !== 'string') invalid('return attempt detail')
    keys.add(attempt.deliveryId)
    if (ACCEPTED_RETURN.has(attempt.outcome)) {
      if (acceptedIndex >= 0) invalid('duplicate accepted return')
      acceptedIndex = index
    }
  })
  if (record.status === 'in-progress' && keys.size > 1) invalid('return delivery key changed within an adjudication')
  if (acceptedIndex >= 0 && acceptedIndex !== record.returnAttempts.length - 1) invalid('return attempt after acceptance')
  if (record.delivery !== null) {
    const last = record.returnAttempts.at(-1)
    if (!last || last.deliveryId !== record.delivery.deliveryId || last.outcome !== record.delivery.outcome || last.sessionId !== record.delivery.sessionId) invalid('delivery without accepted attempt')
  }
}

function validateDocument(document) {
  if (!document || document.version !== 1 || !Array.isArray(document.adjudications)) invalid('unsupported format')
  const ids = new Set()
  for (const record of document.adjudications) {
    if (!record || !isNonEmptyString(record.id) || ids.has(record.id)) invalid('missing or duplicate id')
    if (!isNonEmptyString(record.spaceId)) invalid('missing space id')
    if (!isNonEmptyString(record.issueKey)) invalid('missing issue key')
    if (!isNonEmptyString(record.repoKey) || !Number.isSafeInteger(record.number) || record.number <= 0) invalid('invalid issue identity')
    if (record.issueKey !== `${record.repoKey}#${record.number}`) invalid('issue key mismatch')
    if (!isNonEmptyString(record.reviewId)) invalid('missing review id')
    if (!isNonEmptyString(record.executionId)) invalid('missing execution id')
    if (!isNonEmptyString(record.executorSessionId)) invalid('missing executor session')
    if (!isNonEmptyString(record.reviewerSessionId)) invalid('missing reviewer session')
    if (!record.adjudicator || !isNonEmptyString(record.adjudicator.sessionId)) invalid('adjudicator')
    if (record.adjudicator.sessionId === record.executorSessionId || record.adjudicator.sessionId === record.reviewerSessionId) invalid('adjudicator equals a party')
    if (!ADJUDICATION_STATUS.includes(record.status)) invalid('status')
    if (record.conclusion !== null && !ADJUDICATION_CONCLUSIONS.includes(record.conclusion)) invalid('conclusion')
    if (record.releaseAuthorized !== false) invalid('release must never be granted by adjudication')
    if (record.mergeAuthorized !== false) invalid('merge authority must never be granted by adjudication')
    validateTrigger(record.trigger)
    validateBriefings(record)
    validateItems(record.items)
    validateReturnAttempts(record)
    if (typeof record.evidence !== 'string') invalid('evidence')
    if (record.status === 'in-progress') {
      if (record.conclusion !== null) invalid('in-progress with a conclusion')
      if (record.items.length !== 0) invalid('in-progress with items')
      if (record.evidence.trim() !== '') invalid('in-progress with evidence')
      if (record.delivery !== null) invalid('in-progress with a delivery')
      if (record.routedTo !== null) invalid('in-progress with routing')
      if (record.handoff !== null) invalid('in-progress with a handoff')
    } else {
      if (record.conclusion === null) invalid('terminal without a conclusion')
      if (STATUS_FOR_CONCLUSION[record.conclusion] !== record.status) invalid('status does not match the conclusion')
      if (record.items.length === 0) invalid('terminal without items')
      if (record.evidence.trim() === '') invalid('terminal without evidence')
      if (record.conclusion === 'missed-fix') {
        if (!record.delivery || !isNonEmptyString(record.delivery.deliveryId) || record.delivery.sessionId !== record.executorSessionId || !ACCEPTED_RETURN.has(record.delivery.outcome) || !isNonEmptyString(record.delivery.at)) invalid('return delivery')
      } else if (record.delivery !== null) {
        invalid('delivery on a non-return conclusion')
      }
      if (record.conclusion === 'infeasible') {
        if (!record.routedTo || record.routedTo.role !== 'repo-owner' || !isNonEmptyString(record.routedTo.id)) invalid('owner routing')
        if (!record.handoff || record.handoff.role !== 'repo-owner') invalid('owner handoff')
      } else if (record.conclusion === 'ambiguous') {
        if (!record.routedTo || record.routedTo.role !== 'coordinator') invalid('coordinator routing')
        if (!record.handoff || record.handoff.role !== 'coordinator') invalid('coordinator handoff')
      } else if (record.routedTo !== null || record.handoff !== null) {
        invalid('routing or handoff on a non-escalation conclusion')
      }
      validateHandoff(record)
    }
    ids.add(record.id)
  }
  return document
}

export function openAdjudicationStore(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  let document
  if (fs.existsSync(filePath)) {
    document = validateDocument(JSON.parse(fs.readFileSync(filePath, 'utf8')))
  } else {
    document = { version: 1, adjudications: [] }
    persist(document)
  }

  function persist(next) {
    const temp = `${filePath}.${process.pid}.tmp`
    fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, filePath)
  }

  function commit(next) {
    validateDocument(next)
    persist(next)
    document = next
  }

  function byId(id) {
    const record = document.adjudications.find(item => item.id === id)
    if (!record) throw new AdjudicationStoreError('ADJUDICATION_NOT_FOUND', `裁定登记不存在：${id}`)
    return record
  }

  function normalizeItems(items) {
    if (!Array.isArray(items) || items.length === 0) throw new AdjudicationStoreError('INVALID_ITEMS', '裁定必须携带至少一条对照审查台账的证据项。')
    return items.map((item, index) => {
      if (!item || !Number.isSafeInteger(item.round) || item.round < 1) throw new AdjudicationStoreError('INVALID_ITEM', `第 ${index + 1} 条证据项缺少有效轮次。`)
      if (!isNonEmptyString(item.summary)) throw new AdjudicationStoreError('INVALID_ITEM', `第 ${index + 1} 条证据项缺少摘要。`)
      if (!isNonEmptyString(item.basis)) throw new AdjudicationStoreError('INVALID_ITEM', `第 ${index + 1} 条证据项缺少裁定依据。`)
      const ruling = {}
      for (const key of ['established', 'requiredInIssue', 'blocking']) {
        if (item[key] !== undefined) {
          if (typeof item[key] !== 'boolean') throw new AdjudicationStoreError('INVALID_ITEM', `第 ${index + 1} 条证据项的 ${key} 必须是布尔值。`)
          ruling[key] = item[key]
        }
      }
      if (ruling.established === false && ruling.blocking === true) {
        throw new AdjudicationStoreError('INVALID_ITEM', `第 ${index + 1} 条证据项判定不成立时不得标记为阻塞。`)
      }
      if (ruling.requiredInIssue === false && ruling.blocking === true) {
        throw new AdjudicationStoreError('INVALID_ITEM', `第 ${index + 1} 条证据项判定非本单必修时不得标记为阻塞。`)
      }
      return {
        round: item.round,
        findingId: typeof item.findingId === 'string' && item.findingId.trim() !== '' ? item.findingId.trim() : null,
        summary: item.summary.trim(),
        basis: item.basis.trim(),
        ...ruling,
      }
    })
  }

  return {
    hasSession(sessionId) { return document.adjudications.some(item => item.adjudicator.sessionId === sessionId) },
    list() {
      return structuredClone(document.adjudications)
    },
    getById(id) {
      const record = document.adjudications.find(item => item.id === id)
      return record ? structuredClone(record) : undefined
    },
    getByReview(reviewId) {
      const matches = document.adjudications.filter(item => item.reviewId === reviewId)
      return matches.length === 0 ? undefined : structuredClone(matches.at(-1))
    },
    /** Open one adjudication for a stopped review; the caller proves lineage. */
    start({ space, review, adjudicator, trigger = null }) {
      if (!space || !isNonEmptyString(space.id)) throw new AdjudicationStoreError('SPACE_REQUIRED', '缺少空间。')
      if (!review || !isNonEmptyString(review.id)) throw new AdjudicationStoreError('REVIEW_REQUIRED', '缺少审查登记。')
      if (review.spaceId !== space.id) throw new AdjudicationStoreError('SPACE_MISMATCH', '审查登记不属于该空间。')
      if (review.status !== 'adjudication-required') throw new AdjudicationStoreError('ADJUDICATION_NOT_REQUIRED', `审查状态为 ${review.status}，只有含初审连续三次正式不通过（初审与两轮修复复审）、循环停止后才能裁定。`)
      if (!adjudicator || !isNonEmptyString(adjudicator.sessionId)) throw new AdjudicationStoreError('ADJUDICATOR_REQUIRED', '必须指定独立裁定者会话。')
      if (adjudicator.sessionId === review.executorSessionId || reviewerLineupOf(review).includes(adjudicator.sessionId)) {
        throw new AdjudicationStoreError('ADJUDICATOR_NOT_INDEPENDENT', '裁定者不能是原执行会话或任何历任/现任审查会话。')
      }
      const active = document.adjudications.find(item => item.reviewId === review.id && item.status === 'in-progress')
      if (active) throw new AdjudicationStoreError('ADJUDICATION_ALREADY_ACTIVE', `审查 ${review.id} 已有进行中的裁定 ${active.id}。`)
      const decided = document.adjudications.find(item => item.reviewId === review.id && item.status !== 'in-progress' && item.status !== 'undecidable')
      if (decided) throw new AdjudicationStoreError('ADJUDICATION_ALREADY_CONCLUDED', `审查 ${review.id} 已有终局裁定 ${decided.id}（${decided.conclusion}），不得重复裁定或重置。`)
      const now = new Date().toISOString()
      validateTrigger(trigger ?? undefined)
      const record = {
        id: `adjudication-${randomUUID()}`,
        spaceId: space.id,
        issueKey: review.issueKey,
        repoKey: review.repoKey,
        number: review.number,
        reviewId: review.id,
        executionId: review.executionId,
        executorSessionId: review.executorSessionId,
        reviewerSessionId: review.reviewer.sessionId,
        adjudicator: { sessionId: adjudicator.sessionId, agentId: adjudicator.agentId ?? null, model: adjudicator.model ?? null },
        status: 'in-progress',
        conclusion: null,
        items: [],
        evidence: '',
        returnAttempts: [],
        delivery: null,
        routedTo: null,
        handoff: null,
        ...(trigger ? { trigger: structuredClone(trigger) } : {}),
        briefings: [],
        releaseAuthorized: false,
        mergeAuthorized: false,
        createdAt: now,
        updatedAt: now,
      }
      const next = structuredClone(document)
      next.adjudications.push(record)
      commit(next)
      return structuredClone(record)
    },
    /**
     * Record one native briefing outcome for the registered adjudicator. Only
     * accepted/observed settles delivery; unknown, rejected and error attempts
     * stay as evidence so the same stable key can be probed or retried without
     * creating another adjudicator or starting a second adjudication.
     */
    recordBriefing(id, { deliveryId, sessionId, outcome, detail = null }) {
      const existing = byId(id)
      if (existing.status !== 'in-progress') throw new AdjudicationStoreError('ADJUDICATION_NOT_IN_PROGRESS', `裁定 ${id} 当前状态为 ${existing.status}，不能登记仲裁简报回执。`)
      if (sessionId !== existing.adjudicator.sessionId) throw new AdjudicationStoreError('BRIEFING_NOT_TO_ADJUDICATOR', `仲裁简报只能交给登记的独立仲裁者 ${existing.adjudicator.sessionId}，实际 ${sessionId}。`)
      if (!isNonEmptyString(deliveryId)) throw new AdjudicationStoreError('DELIVERY_REQUIRED', '缺仲裁简报投递的稳定键。')
      if (!BRIEFING_OUTCOMES.has(outcome)) throw new AdjudicationStoreError('INVALID_BRIEFING_OUTCOME', `未知的仲裁简报投递结果：${outcome}`)
      const prior = existing.briefings?.at(-1)
      if (prior?.deliveryId && prior.deliveryId !== deliveryId) throw new AdjudicationStoreError('BRIEFING_DELIVERY_KEY_MISMATCH', `本次裁定已使用稳定键 ${prior.deliveryId}，不能改用 ${deliveryId}。`)
      if (prior && ACCEPTED_BRIEFING.has(prior.outcome)) throw new AdjudicationStoreError('BRIEFING_ALREADY_ACCEPTED', `仲裁简报已按 ${prior.deliveryId} 被原生回执接受；同一稳定键不再重送。`)
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = next.adjudications.find(item => item.id === id)
      if (!Array.isArray(target.briefings)) target.briefings = []
      target.briefings.push({ at: now, deliveryId, sessionId, outcome, detail })
      target.updatedAt = now
      commit(next)
      return structuredClone(next.adjudications.find(item => item.id === id))
    },
    /** Record one native return-delivery outcome; only accepted/observed can settle, and the stable key never changes. */
    recordReturnAttempt(id, { deliveryId, sessionId, outcome, detail = null }) {
      const existing = byId(id)
      if (existing.status !== 'in-progress') throw new AdjudicationStoreError('ADJUDICATION_NOT_IN_PROGRESS', `裁定 ${id} 当前状态为 ${existing.status}，不能记录退回投递。`)
      if (sessionId !== existing.executorSessionId) throw new AdjudicationStoreError('RETURN_NOT_TO_EXECUTOR', `退回只能交回原执行会话 ${existing.executorSessionId}，实际 ${sessionId}。`)
      if (!isNonEmptyString(deliveryId)) throw new AdjudicationStoreError('DELIVERY_REQUIRED', '缺少退回投递的稳定键。')
      if (!RETURN_OUTCOMES.has(outcome)) throw new AdjudicationStoreError('INVALID_RETURN_OUTCOME', `未知的退回投递结果：${outcome}`)
      const prior = existing.returnAttempts.at(-1)
      if (prior && prior.deliveryId !== deliveryId) throw new AdjudicationStoreError('RETURN_DELIVERY_KEY_MISMATCH', `本次裁定已使用稳定键 ${prior.deliveryId}，不能改用 ${deliveryId}。`)
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = next.adjudications.find(item => item.id === id)
      target.returnAttempts.push({ at: now, deliveryId, sessionId, outcome, detail })
      target.updatedAt = now
      commit(next)
      return structuredClone(next.adjudications.find(item => item.id === id))
    },
    /** Conclude one adjudication with evidence; the status is derived from the conclusion and never releases or merges. */
    submitConclusion(id, { conclusion, items, evidence, delivery = null, routedTo = null, handoff = null }) {
      const existing = byId(id)
      if (existing.status !== 'in-progress') throw new AdjudicationStoreError('ADJUDICATION_NOT_IN_PROGRESS', `裁定 ${id} 当前状态为 ${existing.status}，不能提交结论。`)
      if (!ADJUDICATION_CONCLUSIONS.includes(conclusion)) throw new AdjudicationStoreError('INVALID_CONCLUSION', `未知裁定结论：${conclusion}`)
      const normalizedItems = normalizeItems(items)
      if (!isNonEmptyString(evidence)) throw new AdjudicationStoreError('EVIDENCE_REQUIRED', '裁定必须携带证据；无法裁定时应以 undecidable 结论交用户。')
      if (conclusion === 'missed-fix') {
        if (!delivery || !isNonEmptyString(delivery.deliveryId) || delivery.sessionId !== existing.executorSessionId || !ACCEPTED_RETURN.has(delivery.outcome)) {
          throw new AdjudicationStoreError('RETURN_NOT_DELIVERED', '漏修退回必须已被原执行会话的原生回执确认接受。')
        }
        const last = existing.returnAttempts.at(-1)
        if (!last || last.deliveryId !== delivery.deliveryId || last.outcome !== delivery.outcome || last.sessionId !== delivery.sessionId) {
          throw new AdjudicationStoreError('RETURN_NOT_DELIVERED', '漏修退回缺少与原生回执一致的最后投递记录。')
        }
      } else if (delivery !== null) {
        throw new AdjudicationStoreError('DELIVERY_NOT_ALLOWED', `结论 ${conclusion} 不交回原执行会话。`)
      }
      if (conclusion === 'infeasible') {
        if (!routedTo || routedTo.role !== 'repo-owner' || !isNonEmptyString(routedTo.id)) throw new AdjudicationStoreError('OWNER_REQUIRED', '方案不可行必须交给对应仓库负责人。')
      } else if (conclusion === 'ambiguous') {
        if (!routedTo || routedTo.role !== 'coordinator') throw new AdjudicationStoreError('COORDINATOR_REQUIRED', '需求歧义必须交总管请用户决定。')
      } else if (routedTo !== null || handoff !== null) {
        throw new AdjudicationStoreError('ROUTING_NOT_ALLOWED', `结论 ${conclusion} 不做上交路由或交接。`)
      }
      if (conclusion === 'infeasible' || conclusion === 'ambiguous') {
        const role = conclusion === 'infeasible' ? 'repo-owner' : 'coordinator'
        if (!handoff || handoff.role !== role || !HANDOFF_STATUS.has(handoff?.status)) {
          throw new AdjudicationStoreError('HANDOFF_REQUIRED', `结论 ${conclusion} 必须通过已登记目标完成正式内部交接。`)
        }
        if (handoff.status === 'delivered' && !isNonEmptyString(handoff.sessionId)) {
          throw new AdjudicationStoreError('HANDOFF_NOT_DELIVERED', '已通知必须有目标会话回执；无法定位或无回执时保留待交。')
        }
        if (handoff.status === 'pending' && !isNonEmptyString(handoff.reason)) {
          throw new AdjudicationStoreError('HANDOFF_REASON_REQUIRED', '待交必须记录原因，不得虚报已通知。')
        }
      } else if (handoff !== null) {
        throw new AdjudicationStoreError('HANDOFF_NOT_ALLOWED', `结论 ${conclusion} 不做内部交接。`)
      }
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = next.adjudications.find(item => item.id === id)
      target.status = STATUS_FOR_CONCLUSION[conclusion]
      target.conclusion = conclusion
      target.items = normalizedItems
      target.evidence = evidence.trim()
      target.delivery = delivery ? { deliveryId: delivery.deliveryId, sessionId: delivery.sessionId, outcome: delivery.outcome, at: delivery.at ?? now } : null
      target.routedTo = routedTo ? structuredClone(routedTo) : null
      target.handoff = handoff ? structuredClone({ sessionId: null, reason: null, ...handoff }) : null
      target.updatedAt = now
      commit(next)
      return structuredClone(next.adjudications.find(item => item.id === id))
    },
  }
}
