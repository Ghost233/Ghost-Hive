import { ADJUDICATION_CONCLUSIONS } from './adjudicate-store.js'

const adjudicationChains = new Map()

export class AdjudicationError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'AdjudicationError'
    this.code = code
  }
}

/** Serialize one adjudication's steps inside this host process; unrelated adjudications stay parallel. */
async function withAdjudicationLock(key, fn) {
  const previous = adjudicationChains.get(key) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(fn)
  const tail = run.catch(() => {})
  adjudicationChains.set(key, tail)
  tail.finally(() => {
    if (adjudicationChains.get(key) === tail) adjudicationChains.delete(key)
  })
  return run
}

function clip(text, limit = 1200) {
  const value = String(text ?? '')
  return value.length <= limit ? value : `${value.slice(0, limit)}…`
}

/**
 * Read the Host's own session lineage; the adjudicator must be outside both
 * the executor chain and the reviewer chain, and neither party may be the
 * adjudicator's ancestor. Missing rows never count as "no parent".
 */
async function assertAdjudicatorIndependent({ sessionController, executorSessionId, executorSessions = [], reviewerSessionId, adjudicator }) {
  if (!sessionController || typeof sessionController.list !== 'function') {
    throw new AdjudicationError('SESSION_CONTROLLER_REQUIRED', '必须从宿主原生会话列表核对裁定者血缘，不能只凭调用方声明。')
  }
  let listed
  try {
    listed = await sessionController.list({}, AbortSignal.timeout(30_000))
  } catch (error) {
    throw new AdjudicationError('ADJUDICATOR_LINEAGE_UNVERIFIED', `无法读取宿主会话血缘：${String(error?.message ?? error)}`)
  }
  const rows = Array.isArray(listed?.items) ? listed.items : []
  const byId = new Map(rows.map(row => [row.sessionId, row]))
  if (!byId.has(executorSessionId)) {
    throw new AdjudicationError('ADJUDICATOR_LINEAGE_UNVERIFIED', `宿主会话列表缺少原执行会话 ${executorSessionId}；血缘无法完整核实，裁定状态待核实。`)
  }
  if (!byId.has(reviewerSessionId)) {
    throw new AdjudicationError('ADJUDICATOR_LINEAGE_UNVERIFIED', `宿主会话列表缺少原审查会话 ${reviewerSessionId}；血缘无法完整核实，裁定状态待核实。`)
  }
  if (!byId.has(adjudicator.sessionId)) throw new AdjudicationError('ADJUDICATOR_SESSION_UNKNOWN', `裁定者会话 ${adjudicator.sessionId} 不在宿主会话列表中。`)
  const nextParent = (sessionId, direction) => {
    const parent = byId.get(sessionId)?.parentSessionId ?? null
    if (parent !== null && !byId.has(parent)) {
      throw new AdjudicationError('ADJUDICATOR_LINEAGE_UNVERIFIED', `${direction}血缘缺少中间会话 ${parent}（${sessionId} 的父级）；血缘无法完整核实，裁定状态待核实。`)
    }
    return parent
  }
  const ancestorsOf = (sessionId, direction) => {
    const ancestors = new Set()
    let parent = nextParent(sessionId, direction)
    while (parent && !ancestors.has(parent)) {
      ancestors.add(parent)
      parent = nextParent(parent, direction)
    }
    return ancestors
  }
  const executorChain = new Set([executorSessionId, ...executorSessions.map(entry => entry.sessionId), ...ancestorsOf(executorSessionId, '执行会话')])
  const reviewerChain = new Set([reviewerSessionId, ...ancestorsOf(reviewerSessionId, '审查会话')])
  if (executorChain.has(adjudicator.sessionId)) throw new AdjudicationError('ADJUDICATOR_NOT_INDEPENDENT', `裁定者 ${adjudicator.sessionId} 位于执行会话血缘中。`)
  if (reviewerChain.has(adjudicator.sessionId)) throw new AdjudicationError('ADJUDICATOR_NOT_INDEPENDENT', `裁定者 ${adjudicator.sessionId} 位于审查会话血缘中。`)
  const parties = new Set([...executorChain, ...reviewerChain])
  const visited = new Set()
  let cursor = adjudicator.sessionId
  for (let depth = 0; cursor && depth < 64; depth += 1) {
    if (parties.has(cursor)) throw new AdjudicationError('ADJUDICATOR_NOT_INDEPENDENT', `原执行者或原审查者位于裁定者 ${adjudicator.sessionId} 的祖先血缘中（${cursor}）。`)
    if (visited.has(cursor)) break
    visited.add(cursor)
    cursor = nextParent(cursor, '裁定者')
  }
  return { adjudicatorSessionId: adjudicator.sessionId, lineageCheckedFromHost: true, executorSessionId, reviewerSessionId }
}

function normalizeItems(items) {
  if (!Array.isArray(items) || items.length === 0) throw new AdjudicationError('INVALID_ITEMS', '裁定必须携带至少一条对照审查台账的证据项。')
  return items.map((item, index) => ({
    round: item?.round,
    findingId: typeof item?.findingId === 'string' && item.findingId.trim() !== '' ? item.findingId.trim() : null,
    summary: item?.summary,
    basis: item?.basis,
  }))
}

/** Every evidence item must point at a real round of the stopped review ledger. */
function checkItemsAgainstLedger({ record, review, conclusion, items }) {
  const needsFinding = conclusion === 'misjudged' || conclusion === 'missed-fix'
  for (const [index, item] of items.entries()) {
    const round = review.rounds[item.round - 1]
    if (!round) throw new AdjudicationError('ADJUDICATION_ITEM_UNKNOWN', `第 ${index + 1} 条证据项指向不存在的审查轮次 ${item.round}。`)
    if (needsFinding) {
      if (item.findingId === null) throw new AdjudicationError('ADJUDICATION_ITEM_UNKNOWN', `第 ${index + 1} 条证据项缺少问题编号；${conclusion} 必须对照审查台账的具体问题。`)
      if (!round.findings.some(finding => finding.id === item.findingId)) {
        throw new AdjudicationError('ADJUDICATION_ITEM_UNKNOWN', `第 ${index + 1} 条证据项的问题 ${item.findingId} 不在审查第 ${item.round} 轮台账中。`)
      }
    }
  }
}

/**
 * Open an independent adjudication for one stopped review. The review must be
 * in adjudication-required (the initial review plus three repair re-reviews all
 * failed); the adjudicator is checked against the Host's session lineage for
 * independence from BOTH original parties.
 */
export async function startAdjudication({
  space,
  intake,
  executionStore,
  reviewStore,
  adjudicationStore,
  sessionController,
  reviewId,
  adjudicator,
}) {
  const review = reviewStore.getById(reviewId)
  if (!review) throw new AdjudicationError('REVIEW_NOT_FOUND', `审查登记不存在：${reviewId}`)
  if (!space || review.spaceId !== space.id) throw new AdjudicationError('SPACE_MISMATCH', '审查登记不属于该空间。')
  if (!intake || review.issueKey !== `${intake.repoKey}#${intake.number}`) throw new AdjudicationError('ISSUE_MISMATCH', '审查登记与工单不一致。')
  if (review.status !== 'adjudication-required') {
    throw new AdjudicationError('ADJUDICATION_NOT_REQUIRED', `审查状态为 ${review.status}，只有初审与三轮修复复审均未通过、循环停止后才能裁定。`)
  }
  const execution = executionStore.getById(review.executionId)
  if (!execution) throw new AdjudicationError('EXECUTION_NOT_FOUND', `执行登记不存在：${review.executionId}`)
  if (!adjudicator || typeof adjudicator.sessionId !== 'string' || adjudicator.sessionId.trim() === '') throw new AdjudicationError('ADJUDICATOR_REQUIRED', '必须指定独立裁定者会话。')
  if (adjudicator.sessionId === review.executorSessionId || adjudicator.sessionId === review.reviewer.sessionId) {
    throw new AdjudicationError('ADJUDICATOR_NOT_INDEPENDENT', '裁定者不能是原执行会话或原审查会话。')
  }
  const independence = await assertAdjudicatorIndependent({
    sessionController,
    executorSessionId: review.executorSessionId,
    executorSessions: execution.sessions ?? [],
    reviewerSessionId: review.reviewer.sessionId,
    adjudicator,
  })
  const record = adjudicationStore.start({ space, review, adjudicator })
  return { record, independence }
}

/** The return instruction keeps the original requirements and forbids weakening tests or scope. */
export function buildAdjudicationReturn({ adjudication, review, items }) {
  const lines = [
    `[HIVE-ADJUDICATION-RETURN issue=${adjudication.issueKey} review=${adjudication.reviewId} adjudication=${adjudication.id} conclusion=missed-fix executor=${adjudication.executorSessionId}]`,
    `独立裁定确认下列问题属实且仍未修复，退回原执行会话处理。请在原工作树 ${review.worktreePath}（分支 ${review.branch}）修复。`,
    '必须保持原需求与验收标准：不得修改需求、降低验收标准、删除或弱化测试来绕过失败，也不得扩大改动范围；不得重置审查轮次。',
    '',
    '裁定确认的问题：',
  ]
  items.forEach((item, index) => {
    lines.push(`${index + 1}. [第 ${item.round} 轮${item.findingId ? ` / ${item.findingId}` : ''}] ${item.summary}`)
    lines.push(`   裁定依据：${clip(item.basis)}`)
  })
  lines.push(
    '',
    '完成后：',
    '1. 在同一工作树、同一分支提交修复，保持工作树干净（git status 无输出）；',
    '2. 重跑受影响的正常、失败与回归路径，记录命令和真实退出码；',
    '3. 修复将由新一轮独立审查核对；本裁定不放行结果，也不授予合入权限。',
  )
  return lines.join('\n')
}

/**
 * Formal internal handoff for infeasible/ambiguous: deliver through the
 * caller-injected entry to the registered target (repository owner session /
 * coordinator main session). Without a locatable target or without an
 * accepted/observed receipt the handoff stays pending with a recorded reason;
 * it is never reported as notified on suspicion alone.
 */
async function resolveHandoff({ role, target, record, review, evidence, conclusion, handoffDeliver }) {
  const at = new Date().toISOString()
  if (!target) {
    return { status: 'pending', role, sessionId: null, at, reason: '未登记目标会话，保留待交' }
  }
  if (typeof handoffDeliver !== 'function') {
    throw new AdjudicationError('HANDOFF_DELIVER_REQUIRED', `已登记目标 ${target} 但缺少正式交接入口；无法定位或无回执时保留待交。`)
  }
  const instruction = buildAdjudicationHandoff({ adjudication: record, review, role, evidence, conclusion })
  let returned
  try {
    returned = await handoffDeliver({
      sessionId: target,
      role,
      instruction,
      issueKey: record.issueKey,
      reviewId: record.reviewId,
      adjudicationId: record.id,
      conclusion,
    })
  } catch (error) {
    return { status: 'pending', role, sessionId: target, at, reason: `交接异常：${String(error?.message ?? error).slice(0, 300)}` }
  }
  if (!returned || returned.sessionId !== target) {
    return { status: 'pending', role, sessionId: target, at, reason: `回执会话不符（${returned?.sessionId ?? '未知'}）` }
  }
  if (returned.outcome !== 'accepted' && returned.outcome !== 'observed') {
    return { status: 'pending', role, sessionId: target, at, reason: `回执未确认（${returned.outcome ?? '无结果'}）` }
  }
  return { status: 'delivered', role, sessionId: target, at, reason: null }
}

/** The handoff prompt carries the conclusion, the evidence and the no-release guard. */
export function buildAdjudicationHandoff({ adjudication, review, role, evidence, conclusion }) {
  const who = role === 'repo-owner' ? '对应仓库负责人' : '总管（协调人）'
  return [
    `[HIVE-ADJUDICATION-HANDOFF issue=${adjudication.issueKey} review=${adjudication.reviewId} adjudication=${adjudication.id} role=${role} conclusion=${conclusion}]`,
    `独立裁定结论（${conclusion}）需交接给${who}。原需求与四轮审查台账见审查登记 ${adjudication.reviewId}。`,
    `裁定证据：${clip(evidence)}`,
    '本交接只移交判断与证据：不放行结果、不授权合入、不修改需求、不重置审查轮次、不绕过失败测试；误审不构成放行依据。',
    `关联工作树：${review.worktreePath}（分支 ${review.branch}）。`,
  ].join('\n')
}

/**
 * Conclude one adjudication with evidence. Misjudgment only records the
 * correction basis; a missed fix returns to the original executor session and
 * settles only on a native accepted/observed receipt; an infeasible plan goes
 * to the repository owner; an ambiguous requirement goes to the coordinator
 * for the user; undecidable hands the stopped review to the user. Nothing here
 * releases the result, authorizes a merge, changes the requirements or resets
 * the review rounds.
 */
export async function submitAdjudication({
  space,
  intake,
  adjudicationStore,
  reviewStore,
  adjudicationId,
  adjudicatorSessionId,
  conclusion,
  items,
  evidence,
  deliveryId,
  deliver,
  handoffDeliver,
}) {
  return withAdjudicationLock(adjudicationId, async () => {
    const record = adjudicationStore.getById(adjudicationId)
    if (!record) throw new AdjudicationError('ADJUDICATION_NOT_FOUND', `裁定登记不存在：${adjudicationId}`)
    if (record.status !== 'in-progress') throw new AdjudicationError('ADJUDICATION_NOT_IN_PROGRESS', `裁定当前状态为 ${record.status}，不能提交结论。`)
    if (adjudicatorSessionId !== record.adjudicator.sessionId) {
      throw new AdjudicationError('ADJUDICATOR_MISMATCH', `本次裁定者 ${adjudicatorSessionId} 不是登记的独立裁定者 ${record.adjudicator.sessionId}。`)
    }
    if (!ADJUDICATION_CONCLUSIONS.includes(conclusion)) throw new AdjudicationError('INVALID_CONCLUSION', `未知裁定结论：${conclusion}`)
    const review = reviewStore.getById(record.reviewId)
    if (!review) throw new AdjudicationError('REVIEW_NOT_FOUND', `审查登记不存在：${record.reviewId}`)
    if (review.status !== 'adjudication-required') throw new AdjudicationError('REVIEW_STATE_CHANGED', `审查状态变为 ${review.status}；裁定只针对已停止的审查，未重置轮次。`)
    const normalized = normalizeItems(items)
    checkItemsAgainstLedger({ record, review, conclusion, items: normalized })
    if (typeof evidence !== 'string' || evidence.trim() === '') throw new AdjudicationError('EVIDENCE_REQUIRED', '裁定必须携带证据；无法裁定时应以 undecidable 结论把停止的审查交用户。')
    let delivery = null
    let routedTo = null
    let handoff = null
    if (conclusion === 'missed-fix') {
      if (typeof deliveryId !== 'string' || deliveryId.trim() === '') throw new AdjudicationError('DELIVERY_REQUIRED', '漏修退回必须提供稳定投递键。')
      if (typeof deliver !== 'function') throw new AdjudicationError('DELIVER_REQUIRED', '缺少把退回交回原执行会话的投递入口。')
      // 稳定键先于任何外部效果持久化：不同键在投递前拒绝；同键未落定的
      // 重试只经 #22 原生回执路径核对；已接受的重发直接返回原回执。
      const lastAttempt = record.returnAttempts.at(-1)
      if (lastAttempt && lastAttempt.deliveryId !== deliveryId) {
        throw new AdjudicationError('RETURN_DELIVERY_KEY_MISMATCH', `本次裁定已使用稳定键 ${lastAttempt.deliveryId}，不能改用 ${deliveryId}。`)
      }
      if (lastAttempt && (lastAttempt.outcome === 'accepted' || lastAttempt.outcome === 'observed')) {
        delivery = { deliveryId: lastAttempt.deliveryId, sessionId: record.executorSessionId, outcome: lastAttempt.outcome, at: lastAttempt.at }
      } else {
        if (!lastAttempt || lastAttempt.outcome !== 'pending') {
          adjudicationStore.recordReturnAttempt(adjudicationId, { deliveryId, sessionId: record.executorSessionId, outcome: 'pending' })
        }
        const instruction = buildAdjudicationReturn({ adjudication: record, review, items: normalized })
        let returned
        try {
          returned = await deliver({
            sessionId: record.executorSessionId,
            deliveryId,
            instruction,
            issueKey: record.issueKey,
            reviewId: record.reviewId,
            adjudicationId: record.id,
            conclusion,
          })
        } catch (error) {
          adjudicationStore.recordReturnAttempt(adjudicationId, { deliveryId, sessionId: record.executorSessionId, outcome: 'error', detail: String(error?.message ?? error).slice(0, 1000) })
          throw new AdjudicationError('RETURN_DELIVERY_FAILED', `退回投递异常，未确认落地：${String(error?.message ?? error)}`)
        }
        if (!returned || returned.sessionId !== record.executorSessionId) {
          adjudicationStore.recordReturnAttempt(adjudicationId, { deliveryId, sessionId: record.executorSessionId, outcome: 'rejected', detail: `actualSession=${returned?.sessionId ?? 'unknown'}` })
          throw new AdjudicationError('RETURN_NOT_TO_EXECUTOR', `退回必须交回原执行会话 ${record.executorSessionId}，实际 ${returned?.sessionId ?? '未知'}；未视为已交付。`)
        }
        const outcome = returned.outcome
        if (outcome !== 'accepted' && outcome !== 'observed') {
          const recorded = ['rejected', 'unknown'].includes(outcome) ? outcome : 'unknown'
          adjudicationStore.recordReturnAttempt(adjudicationId, { deliveryId, sessionId: record.executorSessionId, outcome: recorded, detail: typeof returned.detail === 'string' ? returned.detail.slice(0, 1000) : null })
          throw new AdjudicationError('RETURN_NOT_ACCEPTED', `退回投递未被原生回执确认（${outcome ?? '无结果'}）；审查保持停止。`)
        }
        // The accepted attempt is persisted first; the store only settles a
        // return whose last native attempt matches the receipt exactly.
        adjudicationStore.recordReturnAttempt(adjudicationId, { deliveryId, sessionId: record.executorSessionId, outcome })
        delivery = { deliveryId, sessionId: record.executorSessionId, outcome, at: new Date().toISOString() }
      }
    } else if (conclusion === 'infeasible') {
      if (!space || space.id !== record.spaceId) throw new AdjudicationError('SPACE_MISMATCH', '方案不可行上交需要所属空间以定位仓库负责人。')
      const owner = space.repo?.owner
      if (!owner || typeof owner.id !== 'string' || owner.id.trim() === '') throw new AdjudicationError('OWNER_REQUIRED', '空间缺少仓库负责人，无法上交方案不可行结论。')
      routedTo = { role: 'repo-owner', id: owner.id, displayName: typeof owner.displayName === 'string' ? owner.displayName : null }
      const target = typeof owner.sessionId === 'string' && owner.sessionId.trim() !== '' ? owner.sessionId.trim() : null
      handoff = await resolveHandoff({
        role: 'repo-owner', target, record, review, evidence, conclusion, handoffDeliver,
      })
    } else if (conclusion === 'ambiguous') {
      if (!intake || record.issueKey !== `${intake.repoKey}#${intake.number}`) throw new AdjudicationError('ISSUE_MISMATCH', '需求歧义上交需要所属工单以定位总管主会话。')
      routedTo = { role: 'coordinator', displayName: '总管（协调人）' }
      const target = typeof intake.mainSessionId === 'string' && intake.mainSessionId.trim() !== '' ? intake.mainSessionId.trim() : null
      handoff = await resolveHandoff({
        role: 'coordinator', target, record, review, evidence, conclusion, handoffDeliver,
      })
    }
    const updated = adjudicationStore.submitConclusion(adjudicationId, { conclusion, items: normalized, evidence, delivery, routedTo, handoff })
    return {
      record: updated,
      releaseAuthorized: false,
      mergeAuthorized: false,
      review: reviewStore.getById(record.reviewId),
    }
  })
}
