// Step-driven continuation, deduplication, pure-wait hibernation and condition-change
// re-entry for #250 unique issue plans (#253). Reuses computeReadySteps from #250
// read-only; never modifies plan comments, session dispatch or permissions.
import crypto from 'node:crypto'
import { computeReadySteps, PLAN_STATES } from '../work-record/plan.js'
import { isSummaryIntake } from '../owner/convert.js'

export const PLAN_WAIT_KIND = 'plan'
const PLAN_CONTINUATION_PREFIX = 'hive-plan-'

const ACTIVE_REVIEW_STATES = new Set(['in-review', 'fix-requested'])
const IN_FLIGHT_DELIVERY_STATUSES = new Set(['queued', 'accepted'])
const SETTLED_DELIVERY_STATUSES = new Set(['accepted', 'observed'])

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function activeParticipationByStep(participation) {
  const byStep = new Map()
  if (!Array.isArray(participation?.assignments)) return byStep
  for (const assignment of participation.assignments) {
    if (!assignment || assignment.status === 'cancelled') continue
    if (!Array.isArray(assignment.stepIds)) continue
    const base = nonEmpty(assignment.label) ? assignment.label.trim() : (nonEmpty(assignment.assignmentId) ? assignment.assignmentId.trim() : 'participant')
    const ownerLabel = assignment.kind === 'temporary_helper'
      ? base + '（临时协助·主责汇总）'
      : base + '（参与）'
    for (const rawId of assignment.stepIds) {
      if (nonEmpty(rawId) && !byStep.has(rawId.trim())) {
        byStep.set(rawId.trim(), { ...assignment, ownerLabel })
      }
    }
  }
  return byStep
}

function latestRound(record) {
  return Array.isArray(record?.deliveries) && record.deliveries.length > 0 ? record.deliveries.at(-1) : null
}

/** Flatten a tree-shaped #250 plan into ordered arrays and an id lookup map. */
function collectPlanSteps(plan) {
  const leaves = []
  const byId = new Map()
  const walk = nodes => {
    for (const node of nodes ?? []) {
      byId.set(node.id, node)
      if (Array.isArray(node.children) && node.children.length > 0) walk(node.children)
      else leaves.push(node)
    }
  }
  walk(plan?.steps)
  return { leaves, byId }
}

/** Deterministic delivery key scoped to issue, executor session, plan digest and step IDs. */
export function planStepDeliveryId({ issueNumber, sessionId, planDigest, stepIds }) {
  const sorted = [...(stepIds ?? [])].sort()
  const hash = crypto.createHash('sha256')
    .update(String(sessionId ?? '') + '|' + String(planDigest ?? '') + '|' + sorted.join(','))
    .digest('hex')
    .slice(0, 12)
  return PLAN_CONTINUATION_PREFIX + String(issueNumber ?? 0) + '-' + hash
}

function blockerTextOf(step, byId) {
  if (step.status === 'blocked') {
    return step.id + ' [' + (PLAN_STATES.blocked ?? '阻塞') + ']' + (nonEmpty(step.blocker) ? '：' + step.blocker : '：' + step.title)
  }
  const unmet = (step.dependsOn ?? []).filter(depId => byId.get(depId)?.status !== 'completed')
  return step.id + ' 等待前置：' + (unmet.length > 0 ? unmet.join(', ') : '未满足')
}

function hasStepReceipt(stepId, { record, currentSessionId, planDigest, previouslyBlockedIds }) {
  const wasBlocked = previouslyBlockedIds.has(stepId)
  const deliveries = Array.isArray(record?.deliveries) ? record.deliveries : []
  for (const delivery of deliveries) {
    if (!Array.isArray(delivery?.planStepIds) || !delivery.planStepIds.includes(stepId)) continue
    if (delivery.sessionId && currentSessionId && delivery.sessionId !== currentSessionId) continue
    if (delivery.status === 'unknown' || delivery.status === 'rejected' || IN_FLIGHT_DELIVERY_STATUSES.has(delivery.status)) {
      return true
    }
    if (delivery.status === 'observed' && delivery.planDigest === planDigest) {
      return true
    }
    if (!wasBlocked && delivery.status === 'observed') {
      return true
    }
  }
  const entry = record?.planContinuation?.dispatchedSteps?.[stepId]
  if (entry && (!entry.sessionId || entry.sessionId === currentSessionId)) {
    if (entry.status === 'blocked' || entry.planDigest === planDigest) return true
    if (!wasBlocked && entry.status === 'delivered') return true
  }
  return false
}

function buildPlanContinuationPrompt({
  record,
  intake = null,
  commentUrl = null,
  planDigest = null,
  runnableSteps = [],
  blockedSteps = [],
  waitingSteps = [],
  ownedByOtherSteps = [],
  inProgressSteps = [],
  deliveryId,
}) {
  const lines = [
    '[HIVE-PLAN-CONTINUE issue=' + record.issueKey + ' delivery=' + deliveryId + ' worktree=' + (record.worktreePath ?? '') + ' branch=' + (record.branch ?? '') + ']',
    '原任务：' + (intake?.title ?? record.issueKey),
    '计划来源：' + (commentUrl ?? '唯一计划评论') + (planDigest ? '（摘要 ' + planDigest.slice(0, 12) + '）' : ''),
    '',
    '本轮可执行步骤（仅推进下列已就绪且未指派他人的独立步骤）：',
    ...runnableSteps.map(step => '- ' + step.id + ' ' + step.title + (step.dependsOn?.length ? '（前置已完成：' + step.dependsOn.join(', ') + '）' : '')),
  ]
  const skipLines = [
    ...ownedByOtherSteps.map(step => '- ' + step.id + ' [已有负责：' + step.owner + '] ' + step.title + '（禁止重派或覆盖）'),
    ...inProgressSteps.map(step => '- ' + step.id + ' [进行中' + (step.owner ? '：' + step.owner : '') + '] ' + step.title + '（禁止重派）'),
    ...blockedSteps.map(step => '- ' + step.id + ' [阻塞] ' + step.title + (step.blocker ? ' · 阻塞：' + step.blocker : '')),
    ...waitingSteps.map(step => '- ' + step.id + ' [待前置] ' + step.title + (step.dependsOn?.length ? ' · 依赖：' + step.dependsOn.join(', ') : '')),
  ]
  if (skipLines.length > 0) {
    lines.push('', '保持现状（勿触碰、勿重派）：', ...skipLines)
  }
  lines.push(
    '',
    '要求：完成上述可执行步骤后更新同一条计划评论（仅完成项打勾）；若当前步骤也受阻，登记真实等待并说明解除条件。本消息不授予新权限，不修改原需求、暂停限制或工作树归属。',
  )
  return lines.join('\n')
}

/**
 * Evaluate whether a managed execution with a #250 unique issue plan should:
 * - continue independent runnable step(s) (action: 'resume'),
 * - hibernate in pure wait when only blocked/waiting steps remain (action: 'wait'),
 * - or stay skipped without waking (action: 'skip').
 */
export function evaluateIssuePlanContinuation({
  issuePlan = null,
  record = null,
  intake = null,
  evidence = {},
  selfOwners = null,
  participation = null,
  now = Date.now(),
} = {}) {
  const empty = (extra = {}) => ({
    handled: false,
    category: 'none',
    state: 'no-plan',
    action: 'skip',
    reason: '未提供唯一计划评论',
    planDigest: null,
    commentUrl: null,
    readySteps: [],
    runnableSteps: [],
    ownedByOtherSteps: [],
    alreadyDispatchedSteps: [],
    blockedSteps: [],
    waitingSteps: [],
    inProgressSteps: [],
    failedSteps: [],
    cancelledSteps: [],
    splitSteps: [],
    blockers: [],
    deliveryId: null,
    instruction: null,
    planContinuation: null,
    safeWaitProposal: null,
    ...extra,
  })

  if (!issuePlan || issuePlan.status === 'none') return empty()
  if (issuePlan.status === 'unreadable') {
    return empty({
      handled: true,
      category: 'unknown',
      state: 'plan-unreadable',
      reason: '唯一计划评论读取失败，保持等待：' + String(issuePlan.reason ?? 'unknown').slice(0, 160),
    })
  }
  if (issuePlan.status === 'ambiguous') {
    return empty({
      handled: true,
      category: 'real-wait',
      state: 'plan-ambiguous',
      reason: String(issuePlan.reason ?? '计划评论不唯一，须先核对归属，不自动唤醒'),
    })
  }
  const plan = issuePlan.plan
  const planDigest = nonEmpty(plan?.digest) ? plan.digest : (nonEmpty(issuePlan.comment?.digest) ? issuePlan.comment.digest : null)
  const commentUrl = nonEmpty(issuePlan.comment?.url) ? issuePlan.comment.url : null
  if (issuePlan.status !== 'unique' || !plan || plan.valid !== true) {
    const mismatchCount = Array.isArray(plan?.checkboxMismatches) ? plan.checkboxMismatches.length : 0
    return empty({
      handled: true,
      category: 'real-wait',
      state: 'plan-invalid',
      planDigest,
      commentUrl,
      reason: mismatchCount > 0
        ? '计划评论存在 ' + mismatchCount + ' 处勾选与状态不一致，未勾选本身不触发唤醒，待核对'
        : '计划评论结构无效，不自动唤醒',
    })
  }

  const issueState = evidence.issueState ?? issuePlan.issueState ?? intake?.issueState ?? null
  const { leaves, byId } = collectPlanSteps(plan)
  const readySteps = computeReadySteps(plan)
  const blockedSteps = leaves.filter(step => step.status === 'blocked')
  const inProgressSteps = leaves.filter(step => step.status === 'in_progress')
  const failedSteps = leaves.filter(step => step.status === 'failed')
  const cancelledSteps = leaves.filter(step => step.status === 'cancelled')
  const splitSteps = leaves.filter(step => step.status === 'split')
  const readyIds = new Set(readySteps.map(step => step.id))
  const waitingSteps = leaves.filter(step => step.status === 'pending' && !readyIds.has(step.id))
  const effectiveLeaves = leaves.filter(step => step.status !== 'cancelled')
  const blockers = [
    ...blockedSteps.map(step => blockerTextOf(step, byId)),
    ...waitingSteps.map(step => blockerTextOf(step, byId)),
  ]

  const base = {
    handled: true,
    planDigest,
    commentUrl,
    readySteps,
    blockedSteps,
    waitingSteps,
    inProgressSteps,
    failedSteps,
    cancelledSteps,
    splitSteps,
    blockers,
  }
  const finish = (category, state, action, reason, extra = {}) => empty({
    ...base, category, state, action, reason, ...extra,
  })

  if (issueState === 'CLOSED' || issuePlan.issueState === 'CLOSED') {
    return finish('completed', 'completed', 'skip', '工单已在 GitHub 关闭')
  }
  if (isSummaryIntake(intake) || Boolean(record?.convertedToSummary)) {
    return finish('real-wait', 'summary-only', 'skip', '工单已转为纯汇总，不再唤醒原执行者')
  }
  if (effectiveLeaves.length > 0 && effectiveLeaves.every(step => step.status === 'completed')) {
    return finish('completed', 'completed', 'skip', '计划中所有有效步骤均已完成')
  }

  const gate = evidence.manualGate ?? record?.manualGate ?? null
  if (gate && gate.active === true) {
    const label = gate.reason === 'questioning' ? '用户连续只读提问' : '人工停止/用户暂停'
    return finish('real-wait', 'stopped', 'skip', label + '保持有效，不自动唤醒')
  }
  if (intake?.hold?.active === true || intake?.queue?.hold) {
    return finish('real-wait', 'stopped', 'skip', '工单已暂缓：' + String(intake.hold?.reason ?? intake.queue?.hold).slice(0, 120))
  }
  if (intake?.scope?.state === 'cancelled' || intake?.scope?.cancelled === true) {
    return finish('real-wait', 'stopped', 'skip', '工单范围已撤销，保持停止')
  }

  const currentSessionId = nonEmpty(record?.sessionId) ? record.sessionId : null
  if (!currentSessionId) {
    return finish('real-wait', 'waiting-decision', 'skip', '缺少当前有效执行会话，保持待决')
  }
  if (evidence.ownershipTransferred === true || record?.ownership?.transferred === true) {
    return finish('transferred', 'transferred', 'skip', '工单已转交其他执行者，不向旧执行者重派')
  }
  const lastRound = latestRound(record)
  const roundSessionId = nonEmpty(lastRound?.sessionId) ? lastRound.sessionId : null
  if (roundSessionId !== null && roundSessionId !== currentSessionId) {
    return finish('transferred', 'transferred', 'skip', '上一轮属于旧执行会话 ' + roundSessionId + '，不向旧执行者重派')
  }
  if (evidence.reviewActive === true || (evidence.review && ACTIVE_REVIEW_STATES.has(evidence.review.status))) {
    return finish('real-wait', 'review-active', 'skip', '独立审查/返修进行中，由审查流程负责')
  }

  const seat = record?.seats?.at(-1) ?? null
  if (!seat || seat.status !== 'released') {
    return finish('in-progress', 'in-progress', 'skip', seat ? '最新席位仍占用（' + seat.status + '），不重派' : '尚未登记释放席位')
  }
  const deliveries = Array.isArray(record?.deliveries) ? record.deliveries : []
  if (lastRound?.status === 'unknown' || deliveries.some(item => item?.status === 'unknown')) {
    return finish('real-wait', 'waiting-verification', 'skip', '存在投递回执未知的轮次，先核实回执，禁止重派')
  }
  if (record?.autoResendBlocked === true || lastRound?.status === 'rejected') {
    return finish('real-wait', 'blocked', 'skip', '上一轮投递被拒绝或已阻断自动重发')
  }
  if (!lastRound) {
    return finish('unknown', 'waiting-decision', 'skip', '尚未找到已交付轮次，保持待决')
  }
  if (!SETTLED_DELIVERY_STATUSES.has(lastRound.status)) {
    return finish('in-progress', 'in-progress', 'skip', '上一轮状态尚未停稳（' + String(lastRound.status ?? '未知') + '）')
  }
  if (lastRound.endKind !== 'completed') {
    return finish('real-wait', 'incomplete-round', 'skip', '上一轮未以 completed 结束（' + String(lastRound.endKind ?? '未知') + '）')
  }
  if (evidence.nativeUnreadable === true) {
    return finish('unknown', 'waiting-decision', 'skip', '原生会话状态不可读，保持等待')
  }
  if (evidence.nativeRunning === true || (Number.isSafeInteger(evidence.queueLength) && evidence.queueLength > 0)) {
    return finish('in-progress', 'in-progress', 'skip', '原生会话仍在运行或排队，不重派')
  }
  if (Array.isArray(evidence.pendingInput) && evidence.pendingInput.length > 0) {
    return finish('real-wait', 'waiting-answer', 'skip', '会话待用户答复：' + evidence.pendingInput.map(String).join(',').slice(0, 200))
  }
  const registeredWait = record?.registeredWait ?? record?.externalWait ?? evidence.registeredWait ?? null
  if (registeredWait && registeredWait.active === true) {
    return finish('real-wait', 'waiting-external', 'skip', '已登记真实等待：' + String(registeredWait.condition ?? registeredWait.reason ?? '外部条件').slice(0, 200))
  }
  const externalWait = evidence.externalWait ?? null
  if (externalWait && externalWait.active === true) {
    return finish('real-wait', 'waiting-external', 'skip', '真实等待条件尚未解除：' + String(externalWait.condition ?? externalWait.reason ?? '外部结果').slice(0, 200))
  }
  if (evidence.offlineBlocked === true) {
    return finish('real-wait', 'waiting-remote', 'skip', 'GitHub/远端离线等待重连')
  }

  const allowedOwners = new Set([currentSessionId])
  if (Array.isArray(selfOwners)) {
    for (const owner of selfOwners) {
      if (nonEmpty(owner)) allowedOwners.add(owner.trim())
    }
  }
  const previouslyBlockedIds = new Set(
    record?.safeWait?.kind === PLAN_WAIT_KIND && Array.isArray(record.safeWait.blockedStepIds)
      ? record.safeWait.blockedStepIds
      : [],
  )
  const participationMap = activeParticipationByStep(participation ?? evidence.participation ?? null)
  const ownedByOtherSteps = []
  const alreadyDispatchedSteps = []
  const runnableSteps = []
  for (const step of readySteps) {
    const assigned = participationMap.get(step.id) ?? null
    if (assigned) {
      ownedByOtherSteps.push(nonEmpty(step.owner) && !allowedOwners.has(step.owner.trim()) ? step : { ...step, owner: assigned.ownerLabel })
      continue
    }
    if (nonEmpty(step.owner) && !allowedOwners.has(step.owner.trim())) {
      ownedByOtherSteps.push(step)
      continue
    }
    if (hasStepReceipt(step.id, { record, currentSessionId, planDigest, previouslyBlockedIds })) {
      alreadyDispatchedSteps.push(step)
      continue
    }
    runnableSteps.push(step)
  }

  if (runnableSteps.length > 0) {
    const stepIds = runnableSteps.map(step => step.id)
    const deliveryId = planStepDeliveryId({
      issueNumber: record.number,
      sessionId: currentSessionId,
      planDigest,
      stepIds,
    })
    const existing = deliveries.find(item => item?.id === deliveryId)
    if (existing) {
      if (existing.status === 'unknown') {
        return finish('real-wait', 'waiting-verification', 'skip', '步骤投递 ' + deliveryId + ' 回执未知，先核实不重派', { ownedByOtherSteps, alreadyDispatchedSteps: [...alreadyDispatchedSteps, ...runnableSteps] })
      }
      if (existing.status === 'rejected') {
        return finish('real-wait', 'blocked', 'skip', '步骤投递 ' + deliveryId + ' 已被拒绝，阻断自动重派', { ownedByOtherSteps, alreadyDispatchedSteps: [...alreadyDispatchedSteps, ...runnableSteps] })
      }
      return finish('receipt', 'plan-already-dispatched', 'skip', '步骤 ' + stepIds.join(', ') + ' 已有投递回执 ' + deliveryId + '，不重复唤醒', { ownedByOtherSteps, alreadyDispatchedSteps: [...alreadyDispatchedSteps, ...runnableSteps] })
    }
    const instruction = buildPlanContinuationPrompt({
      record, intake, commentUrl, planDigest, runnableSteps, blockedSteps, waitingSteps, ownedByOtherSteps, inProgressSteps, deliveryId,
    })
    return finish('progress', 'plan-step-ready', 'resume', '计划存在可执行独立步骤：' + stepIds.join(', '), {
      runnableSteps,
      ownedByOtherSteps,
      alreadyDispatchedSteps,
      deliveryId,
      instruction,
      planContinuation: {
        planDigest,
        commentUrl,
        stepIds,
        deliveryId,
        sessionId: currentSessionId,
      },
    })
  }

  if (alreadyDispatchedSteps.length > 0) {
    return finish('receipt', 'plan-already-dispatched', 'skip', '就绪步骤已派发过回执（未勾选本身不触发唤醒）：' + alreadyDispatchedSteps.map(s => s.id).join(', '), { ownedByOtherSteps, alreadyDispatchedSteps })
  }
  if (ownedByOtherSteps.length > 0) {
    return finish('real-wait', 'in-progress-other', 'skip', '其余就绪步骤已有其他负责人，不重派：' + ownedByOtherSteps.map(s => s.id + '(' + s.owner + ')').join(', '), { ownedByOtherSteps })
  }
  if (inProgressSteps.length > 0) {
    return finish('in-progress', 'in-progress', 'skip', '计划中已有步骤正在执行，不重派：' + inProgressSteps.map(s => s.id).join(', '))
  }
  if (blockedSteps.length > 0 || waitingSteps.length > 0) {
    const state = blockedSteps.length > 0 ? 'waiting-external' : 'waiting-dependency'
    const iso = new Date(now).toISOString()
    return finish('real-wait', state, 'wait', '仅余阻塞/等待前置步骤，释放名额休眠：' + blockers.join('；'), {
      safeWaitProposal: {
        active: true,
        kind: PLAN_WAIT_KIND,
        planDigest,
        commentUrl,
        blockers,
        blockedStepIds: blockedSteps.map(step => step.id),
        waitingStepIds: waitingSteps.map(step => step.id),
        inProgressStepIds: inProgressSteps.map(step => step.id),
        since: iso,
        seatId: seat.id ?? null,
        sessionId: currentSessionId,
        worktreePath: record.worktreePath ?? null,
        branch: record.branch ?? null,
        resolvedAt: null,
        consumedAt: null,
      },
    })
  }
  if (failedSteps.length > 0) {
    return finish('real-wait', 'waiting-decision', 'skip', '计划存在失败步骤待处理：' + failedSteps.map(s => s.id).join(', '))
  }
  return finish('real-wait', 'no-runnable-steps', 'skip', '当前无可执行步骤（取消/已拆分项不触发唤醒）')
}

/** True only when an active plan wait transitions to genuinely newly runnable step(s). */
export function isPlanWaitConditionChanged(safeWait, evaluation) {
  if (!safeWait || safeWait.kind !== PLAN_WAIT_KIND || safeWait.active !== true) return false
  if (!evaluation || evaluation.handled !== true || evaluation.action !== 'resume') return false
  if (!Array.isArray(evaluation.runnableSteps) || evaluation.runnableSteps.length === 0) return false
  if (nonEmpty(safeWait.planDigest) && safeWait.planDigest === evaluation.planDigest) return false
  return true
}

/** Build durable plan-continuation receipt metadata merged into record.planContinuation. */
export function mergePlanContinuationReceipt(previous, { planContinuation, status, at }) {
  const prevSteps = previous?.dispatchedSteps && typeof previous.dispatchedSteps === 'object' ? { ...previous.dispatchedSteps } : {}
  for (const stepId of planContinuation.stepIds ?? []) {
    prevSteps[stepId] = {
      deliveryId: planContinuation.deliveryId,
      planDigest: planContinuation.planDigest,
      sessionId: planContinuation.sessionId,
      status,
      at,
    }
  }
  const prevAttempts = Number.isSafeInteger(previous?.attempts) ? previous.attempts : 0
  return {
    planDigest: planContinuation.planDigest,
    commentUrl: planContinuation.commentUrl ?? null,
    stepIds: [...(planContinuation.stepIds ?? [])],
    deliveryId: planContinuation.deliveryId,
    status,
    attempts: prevAttempts + 1,
    sessionId: planContinuation.sessionId,
    at,
    dispatchedSteps: prevSteps,
  }
}
