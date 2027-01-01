// Deterministic handoff-omission supervision for Ghost Hive (#198).
//
// A settled execution round that ended 'completed' without new trusted progress
// (commit or checked acceptance), without a real registered wait, and without
// tool receipts may be an omitted handoff. The supervision loop records ONE
// durable recall request per omission fingerprint; the capacity scheduler
// re-queues it under the existing seat rules and delivers the recall to the
// CURRENT effective executor session only. A delivered recall that still makes
// no progress is suppressed and left to supervision (#214), never re-woken.
import { parseAcceptanceItems, fingerprintOf, dependencyBlockersOf, commitProgressOf } from '../resume-guidance.js'
import { readCommitProgress } from '../async-git.js'
import { redactSensitiveText } from '../redact.js'
import { isFreshTaskReturn } from '../task-return/index.js'
import { evaluateIssuePlanContinuation } from './plan-continuation.js'
import { isSummaryIntake } from '../owner/convert.js'

export const HANDOFF_RECALL_KIND = 'handoff-omission'
export const HANDOFF_RECALL_PREFIX = 'hive-recall-'

const ACTIVE_REVIEW_STATES = new Set(['in-review', 'fix-requested'])
const ACCEPTED_RECEIPTS = new Set(['accepted', 'observed'])
const RECEIVED_AUTO_FIX_STATES = new Set(['received', 'started'])
const RESOLVING_RECALL_STATES = new Set([
  'completed', 'stopped', 'waiting-answer', 'waiting-dependency', 'waiting-external',
  'waiting-remote', 'receipt-recorded', 'transferred', 'progress', 'review-active',
  'recall-stale', 'plan-step-ready', 'plan-already-dispatched', 'in-progress-other',
  'plan-ambiguous', 'plan-invalid', 'no-runnable-steps',
])

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function shortSha(value) {
  return nonEmpty(value) ? value.slice(0, 7) : '未知'
}

function latestRound(record) {
  return Array.isArray(record?.deliveries) && record.deliveries.length > 0 ? record.deliveries.at(-1) : null
}

// Only receipts of real Hive key-node workflows, collaboration, waiting, delivery or
// explicit decisions exempt an omitted handoff. Ordinary read/search/shell/edit tools
// prove activity, not a completed handoff node, and must never suppress recall.
export const HANDOFF_RECEIPT_TOOL_NAMES = new Set([
  'ask_user_question',
  'hive_consult_owner',
  'hive_exchange',
  'hive_register_wait',
  'hive_takeover_issue',
  'hive_recover_issue_execution',
  'hive_adjust_inflight_scope',
  'hive_continue_issue',
  'hive_confirm_stall_stop',
  'hive_register_joint',
  'hive_record_joint_evidence',
  'hive_declare_no_joint',
  'hive_decide_merge_conflict',
  'hive_resolve_merge_conflict',
  'hive_approve_final_merge',
  'hive_merge_approved_final',
  'hive_request_direct_final_pr',
  'hive_assemble_final_candidate',
  'hive_create_execution_pr',
  'hive_merge_execution_pr',
  'hive_settle_integration_merge',
  'hive_execute_downstream_rework',
  'hive_complete_incremental_repair',
  'hive_approve_main_delivery',
  'hive_deliver_main_delivery',
  'hive_settle_main_issue',
  'hive_deliver_research',
  'hive_start_issue_review',
  'hive_submit_review_round',
  'hive_request_review_fix',
  'hive_resubmit_review',
  'hive_start_adjudication',
  'hive_submit_adjudication',
])

export function isHandoffReceiptTool(name) {
  return typeof name === 'string' && HANDOFF_RECEIPT_TOOL_NAMES.has(name)
}

function sameToolStep(call, result) {
  return (call.turn == null || result.turn == null || call.turn === result.turn)
    && (call.step == null || result.step == null || call.step === result.step)
}

/** Successful key-node tool results inside the delivered round (after its user turn, before turn end). */
export function toolReceiptsInRound(events = [], delivery = null, issueKey = null) {
  const list = Array.isArray(events) ? events : []
  const fromSeq = Number.isSafeInteger(delivery?.userSeq) ? delivery.userSeq : null
  const toSeq = Number.isSafeInteger(delivery?.endSeq) ? delivery.endSeq : null
  const seqs = []
  const names = []
  const calls = new Map()
  const nested = new Map()
  for (const event of list) {
    if (!Number.isSafeInteger(event?.seq)) continue
    if (fromSeq !== null && event.seq <= fromSeq) continue
    if (toSeq !== null && event.seq > toSeq) continue
    const data = event.data ?? {}
    if (data.turn != null && delivery?.turn != null && data.turn !== delivery.turn) continue
    if (event.sessionId && delivery?.sessionId && event.sessionId !== delivery.sessionId) continue
    if (event.type === 'tool/ptc-dispatch-start') {
      if (nonEmpty(data.subCallId) && nonEmpty(data.rootCallId)) nested.set(data.subCallId, event)
      continue
    }
    if (event.type === 'tool/ptc-dispatch') {
      const start = nested.get(data.subCallId)
      if (!start || start.seq >= event.seq || !sameToolStep(start.data, data)) continue
      if (start.data.rootCallId !== data.rootCallId || start.data.name !== data.name || start.data.parentCallId !== data.parentCallId) continue
      nested.delete(data.subCallId)
      if (data.isError !== false || data.error || !isHandoffReceiptTool(data.name)) continue
      seqs.push(event.seq)
      names.push(data.name)
      continue
    }
    if (event.type === 'tool/call') {
      const id = data.callId ?? data.toolCallId
      if (nonEmpty(id)) calls.set(id, event)
      continue
    }
    if (event.type !== 'tool/result') continue
    const message = data.message
    const id = message?.toolCallId ?? data.callId ?? data.toolCallId
    const call = calls.get(id)
    if (!call || call.seq >= event.seq) continue
    if ([call.data.toolCallId, data.callId, data.toolCallId].some(value => value != null && value !== id)) continue
    if (message?.source != null && (message.source.kind !== 'tool' || message.source.callId !== id)) continue
    if (!sameToolStep(call.data, data)) continue
    calls.delete(id)
    if (data.error || data.isError === true || message?.isError !== false) continue
    const name = call.data.name
    if (name === 'hive_return_task_result') {
      if (!isFreshTaskReturn(call.data.arguments, message, issueKey)) continue
    } else if (!isHandoffReceiptTool(name)) continue
    seqs.push(event.seq)
    names.push(name)
  }
  return { count: seqs.length, seqs, names }
}

// Only the immediate completed source anchors the recall. Receipts belong to the latest turn.
function recalledSource(record, review, latest) {
  const marker = record?.handoffRecall
  if (!latest || !ACTIVE_REVIEW_STATES.has(review?.status) || marker?.status !== 'delivered' || marker.kind !== 'omission'
    || marker.requestedBy !== 'supervision' || marker.targetSessionId !== record.sessionId
    || !nonEmpty(marker.deliveryId) || marker.deliveryId !== latest.id || latest.sessionId !== record.sessionId
    || (latest.status === 'observed' && (!Number.isSafeInteger(latest.userSeq) || !Number.isSafeInteger(latest.endSeq) || latest.endSeq <= latest.userSeq))
    || !nonEmpty(marker.headCommit) || !Number.isSafeInteger(marker.checkedCount)
    || (review.rounds?.length && marker.headCommit !== review.rounds.at(-1)?.candidateCommit)
    || marker.fingerprint !== fingerprintOf(marker)) return null
  const source = record.deliveries.at(-2)
  if (!source || source.id !== marker.lastRoundId || source.sessionId !== record.sessionId || source.superseded
    || source.status !== 'observed' || source.endKind !== 'completed' || marker.roundKey !== `${source.id}:${source.endSeq}`
    || (latest.userSeq != null && (!Number.isSafeInteger(latest.userSeq) || latest.userSeq <= source.endSeq))) return null
  return source
}

// The review can advance to the next candidate before supervision sees the repair.
function provenReviewFixGap({ record, review, lastRound, source, currentSessionId, roundSessionId }) {
  const delivery = source ?? lastRound
  if (!review || !ACTIVE_REVIEW_STATES.has(review.status)) return null
  const rounds = Array.isArray(review.rounds) ? review.rounds : []
  const latest = rounds.at(-1) ?? null
  if (!latest || latest.verdict !== 'fail') return null
  if (!record?.id || review.executionId !== record.id || review.issueKey !== record.issueKey) return null
  const candidate = review.currentCandidate
  if (!candidate || !nonEmpty(latest.candidateCommit) || latest.round !== rounds.length) return null
  if (review.status === 'in-review') {
    if (!source || candidate.round !== latest.round + 1 || candidate.ownerSessionId !== currentSessionId
      || candidate.commit === latest.candidateCommit || review.worktreePath !== record.worktreePath
      || review.branch !== record.branch) return null
  } else if (latest.candidateCommit !== candidate.commit || latest.round !== candidate.round) return null
  const fix = latest.fixRequest ?? null
  const auto = latest.autoFix ?? null
  if (!fix || !auto) return null
  if (!nonEmpty(fix.deliveryId) || !nonEmpty(fix.sessionId) || !nonEmpty(auto.deliveryId)) return null
  if (fix.deliveryId !== auto.deliveryId) return null
  if (!ACCEPTED_RECEIPTS.has(fix.status) || !ACCEPTED_RECEIPTS.has(auto.receipt)) return null
  if (!RECEIVED_AUTO_FIX_STATES.has(auto.status) || !nonEmpty(auto.receivedAt)) return null
  if (!nonEmpty(auto.targetSessionId) || fix.sessionId !== auto.targetSessionId) return null
  if (fix.sessionId !== currentSessionId) return null
  if (roundSessionId !== currentSessionId) return null
  if (!delivery || !nonEmpty(delivery.id) || delivery.id !== fix.deliveryId) return null
  if (!Number.isSafeInteger(auto.userSeq) || !Number.isSafeInteger(delivery.userSeq) || auto.userSeq !== delivery.userSeq) return null
  if (!Number.isSafeInteger(delivery.endSeq) || !Number.isSafeInteger(delivery.userSeq) || delivery.endSeq <= delivery.userSeq) return null
  return {
    deliveryId: fix.deliveryId,
    targetSessionId: fix.sessionId,
    round: latest.round ?? null,
    candidateCommit: latest.candidateCommit,
    userSeq: auto.userSeq,
    endSeq: delivery.endSeq,
    autoFixStatus: auto.status,
  }
}

function handoffBaseline(record, review, lastRound) {
  const roundSessionId = nonEmpty(lastRound?.sessionId) ? lastRound.sessionId : null
  const currentSessionId = nonEmpty(record?.sessionId) ? record.sessionId : null
  const resumeHead = nonEmpty(record?.resume?.headCommit) ? record.resume.headCommit : null
  const source = recalledSource(record, review, lastRound)
  const reviewFixGap = provenReviewFixGap({ record, review, lastRound, source, currentSessionId, roundSessionId })
  const firstReview = source && review.status === 'in-review' && Array.isArray(review.rounds) && review.rounds.length === 0
    && review.currentCandidate?.round === 1 && review.currentCandidate.ownerSessionId === currentSessionId
    && review.executorSessionId === currentSessionId && review.executionId === record.id && review.issueKey === record.issueKey
    && review.worktreePath === record.worktreePath && review.branch === record.branch
    && record.seats?.at(-1)?.deliveryId === lastRound.id
  const baselineHead = firstReview ? record.handoffRecall.headCommit
    : reviewFixGap?.candidateCommit ?? resumeHead ?? (nonEmpty(record?.baseCommit) ? record.baseCommit : null)
  const reviewingRecall = firstReview || (review?.status === 'in-review' && !!reviewFixGap)
  return { roundSessionId, currentSessionId, resumeHead, source, reviewFixGap, firstReview, baselineHead, reviewingRecall }
}

export async function readHandoffProgress(record, review, to, known) {
  const { baselineHead: from } = handoffBaseline(record, review, latestRound(record))
  if (known && known.from === from && known.to === to) return known
  const progress = await readCommitProgress({ worktreePath: record?.worktreePath, from, to })
  return { from, to, progress }
}

function handoffProgress(evidence, record, from, to, reviewingRecall) {
  if ('handoffProgress' in evidence) {
    const result = evidence.handoffProgress
    return result && result.from === from && result.to === to ? result.progress : 'unknown'
  }
  if (!reviewingRecall && typeof evidence.commitProgress === 'string') return evidence.commitProgress
  if (!record?.worktreePath) return from && from === to ? 'same' : 'unknown'
  return commitProgressOf({ worktreePath: record.worktreePath, from, to })
}

/**
 * Classify the latest settled round. Only 'omission' is eligible for the first
 * recall; every wait, receipt, progress, transfer, in-progress round and
 * unreadable evidence state stays a named, non-nudging skip.
 */
export function classifyHandoffOmission({ record, intake = null, review = null, evidence = {}, now = Date.now() } = {}) {
  const body = typeof evidence.body === 'string' ? evidence.body : (!intake?.bodyTruncated ? (intake?.bodyExcerpt ?? '') : '')
  const items = intake?.bodyTruncated === true && typeof evidence.body !== 'string' ? [] : parseAcceptanceItems(body)
  const checked = items.filter(item => item.done)
  const remaining = items.filter(item => !item.done)
  const checkedCount = checked.length
  const acceptance = {
    checked: checked.map(item => item.text),
    remaining: remaining.map(item => item.text),
    items: items.map(item => ({ text: item.text, done: item.done })),
  }
  const lastRound = latestRound(record)
  const lastRoundId = nonEmpty(lastRound?.id) ? lastRound.id : null
  const roundKey = lastRound ? lastRoundId + ':' + (Number.isSafeInteger(lastRound.endSeq) ? lastRound.endSeq : '?') : null
  const { roundSessionId, currentSessionId, resumeHead, source, reviewFixGap, firstReview, baselineHead, reviewingRecall } = handoffBaseline(record, review, lastRound)
  const targetSessionId = currentSessionId
  const headRead = typeof evidence.headCommit === 'string' || evidence.headCommit === null
  const headCommit = nonEmpty(evidence.headCommit) ? evidence.headCommit : null
  const resumeChecked = record?.resume?.checkedCount
  let baselineChecked = null
  if (source && reviewFixGap) baselineChecked = record.handoffRecall.checkedCount
  else if (Number.isSafeInteger(resumeChecked)) baselineChecked = resumeHead !== null ? resumeChecked : Math.min(resumeChecked, checkedCount)
  const newChecks = baselineChecked !== null && checkedCount > baselineChecked
  const commitProgress = handoffProgress(evidence, record, baselineHead, headCommit, reviewingRecall)
  const fingerprint = fingerprintOf({ headCommit, checkedCount })
  const issueState = evidence.issueState ?? intake?.issueState ?? null
  const evidenceSummary = { headCommit, baselineHead, commitProgress, checkedCount, baselineChecked, issueState }
const finish = (category, state, action, reason, extra = {}) => ({
    category, state, action, reason, acceptance, fingerprint, checkedCount, remainingCount: remaining.length,
    checked: [...acceptance.checked], remaining: [...acceptance.remaining],
    headCommit, baselineHead, commitProgress, targetSessionId, lastRoundId, roundKey,
    toolReceipts: { count: 0, seqs: [], names: [] }, evidenceSummary, assessedAt: new Date(now).toISOString(),
    ...extra,
  })

  if (issueState === 'CLOSED') return finish('completed', 'completed', 'skip', '工单已在 GitHub 关闭，不属于未完成交接')
  if (isSummaryIntake(intake) || Boolean(record?.convertedToSummary)) {
    return finish('real-wait', 'summary-only', 'skip', '工单已转为纯汇总，不再唤醒原执行者')
  }
  if (items.length > 0 && remaining.length === 0) return finish('completed', 'completed', 'skip', '验收项已全部勾选，无需找回交接')

  const gate = evidence.manualGate ?? record?.manualGate ?? null
  if (gate && gate.active === true) {
    const label = gate.reason === 'questioning' ? '用户连续只读提问' : '人工停止/用户暂停'
    return finish('real-wait', 'stopped', 'skip', label + '保持有效，不自动催促', { evidenceSummary: { ...evidenceSummary, manualGate: gate } })
  }
  if (intake?.hold?.active === true || intake?.queue?.hold) {
    const hold = intake.hold?.reason ?? intake.queue?.hold
    return finish('real-wait', 'stopped', 'skip', '工单已暂缓：' + String(hold).slice(0, 120))
  }
  if (intake?.scope?.state === 'cancelled' || intake?.scope?.cancelled === true) {
    return finish('real-wait', 'stopped', 'skip', '工单范围已撤销，保持停止')
  }
  if (evidence.issuePlan && evidence.issuePlan.status !== 'none') {
    const planEval = evaluateIssuePlanContinuation({
      issuePlan: evidence.issuePlan,
      record,
      intake,
      evidence: {
        ...evidence,
        reviewActive: Boolean(review && ACTIVE_REVIEW_STATES.has(review.status) && !reviewFixGap && !firstReview),
      },
      now,
    })
    if (planEval.handled) {
      if (planEval.action === 'resume') {
        return finish('progress', 'plan-step-ready', 'skip', planEval.reason, {
          planContinuation: planEval.planContinuation,
          evidenceSummary: { ...evidenceSummary, planDigest: planEval.planDigest, runnableSteps: planEval.runnableSteps.map(step => step.id) },
        })
      }
      if (planEval.state === 'completed') return finish('completed', 'completed', 'skip', planEval.reason)
      if (planEval.category === 'unknown' || planEval.state === 'plan-ambiguous' || planEval.state === 'plan-invalid') {
        return finish('real-wait', 'waiting-decision', 'wait', planEval.reason, {
          evidenceSummary: { ...evidenceSummary, planState: planEval.state },
        })
      }
      return finish(planEval.category, planEval.state, 'skip', planEval.reason, {
        evidenceSummary: { ...evidenceSummary, planDigest: planEval.planDigest, blockedStepIds: planEval.blockedSteps.map(step => step.id) },
      })
    }
  }
  if (intake?.bodyTruncated === true && typeof evidence.body !== 'string') {
    return finish('unknown', 'waiting-decision', 'wait', '工单正文被截断，验收清单不可核对，保持待决')
  }
  if (items.length === 0) {
    return finish('unknown', 'waiting-decision', 'wait', '工单正文没有可解析的验收清单，无法确认未完成交接，保持待决')
  }

  if (!currentSessionId) {
    return finish('real-wait', 'waiting-decision', 'wait', '没有当前有效执行会话，无法交回现场，保持待决')
  }
  if (evidence.ownershipTransferred === true || record?.ownership?.transferred === true) {
    return finish('transferred', 'transferred', 'skip', '工单已转交其他执行者，不向已转交的旧执行者催办')
  }
  if (roundSessionId !== null && roundSessionId !== currentSessionId) {
    return finish('transferred', 'transferred', 'skip', '最后一轮属于已转交的旧执行者 ' + roundSessionId + '；当前执行者为 ' + currentSessionId + '，不向旧执行者催办', { evidenceSummary: { ...evidenceSummary, previousSessionId: roundSessionId } })
  }
  if (review && ACTIVE_REVIEW_STATES.has(review.status) && !reviewFixGap && !firstReview) {
    return finish('real-wait', 'review-active', 'skip', '独立审查/返修进行中，由审查流程负责，不催原执行者')
  }

  const seat = record?.seats?.at(-1) ?? null
  if (!seat || seat.status !== 'released') {
    return finish('in-progress', 'in-progress', 'skip', seat ? '最新席位仍占用（' + seat.status + '），回合未停稳' : '没有已登记席位')
  }
  if (!lastRound) return finish('unknown', 'waiting-decision', 'wait', '尚未找到已交付轮次，保持待决')
  if (lastRound.status === 'unknown') return finish('real-wait', 'waiting-verification', 'wait', '上一轮投递结果未知，先核实，不催促')
  if (lastRound.status === 'rejected') return finish('real-wait', 'blocked', 'skip', '上一轮投递被拒绝，阻断自动重发')
  if (lastRound.status !== 'observed') return finish('in-progress', 'in-progress', 'skip', '上一轮仍未停稳（' + String(lastRound.status ?? '未知') + '）')
  if (lastRound.superseded) return finish('in-progress', 'in-progress', 'skip', '上一轮属于已被新需求取代的旧迭代，不按遗漏找回')
  if (lastRound.endKind !== 'completed') {
    return finish('real-wait', 'incomplete-round', 'skip', '上一轮未以 completed 结束（' + String(lastRound.endKind ?? '未知') + '），由非完成回合路径处理')
  }

  if (evidence.nativeUnreadable === true) return finish('unknown', 'waiting-decision', 'wait', '原生会话状态不可读，无法核实运行/待答状态，保持待决')
  if (evidence.nativeRunning === true || (Number.isSafeInteger(evidence.queueLength) && evidence.queueLength > 0)) {
    return finish('in-progress', 'in-progress', 'skip', '原执行会话仍在运行或排队，不催促')
  }
  if (Array.isArray(evidence.pendingInput) && evidence.pendingInput.length > 0) {
    return finish('real-wait', 'waiting-answer', 'skip', '会话待用户答复：' + evidence.pendingInput.map(String).join(',').slice(0, 200))
  }

  const safeWait = record?.safeWait ?? null
  if (safeWait && safeWait.active === true) {
    const dependency = safeWait.kind === 'dependency'
    const detail = Array.isArray(safeWait.blockers) && safeWait.blockers.length > 0 ? safeWait.blockers.join('；') : (safeWait.condition ?? safeWait.reason ?? '')
    return finish('real-wait', dependency ? 'waiting-dependency' : 'waiting-external', 'skip', (dependency ? '已登记前置依赖等待' : '已登记真实等待') + (nonEmpty(detail) ? '：' + String(detail).slice(0, 200) : ''), { evidenceSummary: { ...evidenceSummary, safeWait: { kind: safeWait.kind ?? null, active: true } } })
  }
  const registeredWait = record?.registeredWait ?? record?.externalWait ?? evidence.registeredWait ?? null
  if (registeredWait && registeredWait.active === true) {
    const condition = registeredWait.condition ?? registeredWait.reason ?? registeredWait.blockers?.join?.('；') ?? '外部条件'
    return finish('real-wait', 'waiting-external', 'skip', '已登记真实等待：' + String(condition).slice(0, 200), { evidenceSummary: { ...evidenceSummary, registeredWait: { active: true, condition: String(condition).slice(0, 200) } } })
  }
  const externalWait = evidence.externalWait ?? null
  if (externalWait && externalWait.active === true) {
    return finish('real-wait', 'waiting-external', 'skip', '真实等待条件尚未解除：' + String(externalWait.condition ?? externalWait.reason ?? '外部结果').slice(0, 200))
  }
  if (evidence.offlineBlocked === true) return finish('real-wait', 'waiting-remote', 'skip', 'GitHub/远端离线等待重连，保持等待')
  const blockers = dependencyBlockersOf(intake)
  if (blockers.length > 0) return finish('real-wait', 'waiting-dependency', 'skip', blockers.join('；'))

  if (evidence.eventsReadable === false) return finish('unknown', 'waiting-decision', 'wait', '原生事件不可读，无法核实是否已有工具回执，保持待决')
  if (reviewingRecall) {
    if (headCommit === review.currentCandidate.commit && commitProgress === 'advanced') {
      return finish('progress', 'progress', 'skip', '召回后原执行者的新提交已进入独立审查，仍由审查流程判定结果')
    }
    return finish('unknown', 'waiting-decision', 'wait', '独立审查候选与召回后的提交进展尚未核实，不重复催办')
  }
  const receipts = toolReceiptsInRound(Array.isArray(evidence.events) ? evidence.events : [], lastRound, record.issueKey)
  if (receipts.count > 0) {
    return finish('receipt', 'receipt-recorded', 'skip', '上一轮已有 ' + receipts.count + ' 条成功工具回执，不要求再次登记', { toolReceipts: receipts, evidenceSummary: { ...evidenceSummary, toolReceipts: receipts.count, receiptTools: receipts.names } })
  }

  if (!headCommit) return finish('unknown', 'waiting-decision', 'wait', '工作树 HEAD 无法核实，不凭未知证据催促', { evidenceSummary: { ...evidenceSummary, headRead } })
  if (review?.status === 'passed' && review.executionId === record.id && review.currentCandidate?.commit === headCommit) {
    return finish('receipt', 'receipt-recorded', 'skip', '当前执行的同一提交已经独立审查通过，无需再次催交。')
  }
  if (source && reviewFixGap && checkedCount < baselineChecked && commitProgress === 'same') {
    return finish('unknown', 'waiting-decision', 'wait', '召回后验收勾选减少，保持待核实，不重复召回')
  }
  if (newChecks || commitProgress === 'advanced') {
    return finish('progress', 'progress', 'skip', '已有可信新进展（' + (commitProgress === 'advanced' ? '真实提交前进' : '验收勾选增长') + '），交常规续做队列处理')
  }
  if (commitProgress === 'diverged') return finish('real-wait', 'waiting-decision', 'wait', '工作树提交谱系回退或分叉，保持待核实')
  if (commitProgress === 'unknown') return finish('unknown', 'waiting-decision', 'wait', '工作树提交谱系无法核实，保持待核决')

  if (evidence.waitingForSeat === true || evidence.seatWait === true || evidence.capacityWaiting === true) {
    return finish('waiting-capacity', 'waiting-capacity', 'wait-for-seat', '任务需要实际工作但当前等待名额；需先重新排队，不直接催促')
  }

  if (reviewFixGap) {
    return finish('omission', 'omission', 'recall', '自动送修投递 ' + reviewFixGap.deliveryId + ' 已被当前执行者原生回执确认，但返修回合仅以 completed 结束且无新候选、验收进展、工具回执或真实等待；疑似遗漏交接，请当前有效执行者核实并继续或登记真实等待', { reviewFixGap, evidenceSummary: { ...evidenceSummary, reviewFixGap: { deliveryId: reviewFixGap.deliveryId, round: reviewFixGap.round, userSeq: reviewFixGap.userSeq, endSeq: reviewFixGap.endSeq, autoFixStatus: reviewFixGap.autoFixStatus } } })
  }
  return finish('omission', 'omission', 'recall', '上一轮已以 completed 结束但未发现新提交/验收勾选、工具回执或真实等待登记，疑似遗漏交接；请当前有效执行者核实并继续或登记真实等待')
}

export function shouldResolveRecallState(state) {
  return RESOLVING_RECALL_STATES.has(state)
}

export function buildHandoffRecallRequest({ record, intake = null, classification, existingMarker = null, now = Date.now() } = {}) {
  if (!classification || classification.category !== 'omission') throw new Error('dsh-ghost-hive: 只有遗漏交接分类可以生成找回请求。')
  const attempts = Number.isSafeInteger(existingMarker?.attempts) && existingMarker.attempts >= 0 ? existingMarker.attempts : 0
  const at = new Date(now).toISOString()
  return {
    status: 'requested',
    kind: 'omission',
    fingerprint: classification.fingerprint,
    targetSessionId: classification.targetSessionId,
    deliveryId: HANDOFF_RECALL_PREFIX + record.number + '-' + (attempts + 1),
    attempts,
    requestedAt: at,
    requestedBy: 'supervision',
    roundKey: classification.roundKey,
    lastRoundId: classification.lastRoundId,
    headCommit: classification.headCommit,
    checkedCount: classification.checkedCount,
    remainingCount: classification.remainingCount,
    reason: classification.reason,
  }
}

export function buildHandoffRecallPrompt({ record, intake = null, classification, deliveryId, marker = null } = {}) {
  const acceptance = classification.acceptance ?? { checked: [], remaining: [] }
  const checked = acceptance.checked ?? []
  const remaining = acceptance.remaining ?? []
  const lines = [
    `[HIVE-RECALL issue=${record.issueKey} recall=${deliveryId} worktree=${record.worktreePath} branch=${record.branch} executor=${classification.targetSessionId}]`,
    `原任务：${intake?.title ?? record.issueKey}`,
    `现场：工作树 ${record.worktreePath} · 分支 ${record.branch} · 基线 ${shortSha(classification.baselineHead)} → HEAD ${shortSha(classification.headCommit)}（未发现新的真实提交）`,
    '已核实成果：',
    ...(checked.length > 0 ? checked.map(text => '- [x] ' + text) : ['- （暂无已勾选验收）']),
    '剩余验收：',
    ...(remaining.length > 0 ? remaining.map(text => '- [ ] ' + text) : ['- （无剩余验收）']),
    classification.reviewFixGap
      ? `上一轮回执：自动送修投递 ${classification.reviewFixGap.deliveryId} 已被原生回执确认（用户事件 seq ${classification.reviewFixGap.userSeq}，结束事件 seq ${classification.reviewFixGap.endSeq}），返修回合以 completed 结束，但未发现新提交或验收勾选，也未登记真实等待或交接。`
      : `上一轮回执：投递 ${classification.lastRoundId ?? '未知'}（结束于 seq ${marker?.roundKey?.split?.(':').at?.(-1) ?? '未知'}）已以 completed 结束，但未发现新提交或验收勾选，也未登记真实等待或交接。`,
    '请核实现场后自行选择并立即行动：',
    '1. 若任务尚未完成且没有真实等待：直接继续实际工作并补交结果（真实提交或经核实的成果）。',
    '2. 若确在等待外部结果、前置产物或用户答复：登记真实等待（调用 hive_register_wait({ condition: "具体等待条件" }) 或现有登记入口），写明在等什么；已有工具回执或已有真实等待登记的不必重复登记。',
    '约束：不改变原需求、验收、权限或工作树；人工停止、工单关闭或已转交时保持现状。本消息是就原任务核实现场，不是新需求或新指令；不得伪造完成或测试结果。',
  ]
  return lines.join('\n')
}

function recallDispatchPlan(classification, record, intake, marker) {
  const deliveryId = nonEmpty(marker.deliveryId) ? marker.deliveryId : HANDOFF_RECALL_PREFIX + record.number + '-' + ((marker.attempts ?? 0) + 1)
  const evidenceSummary = { ...classification.evidenceSummary, recallAttempts: marker.attempts ?? 0, markerRequestedAt: marker.requestedAt ?? null }
  return {
    ...classification,
    action: 'resume',
    kind: HANDOFF_RECALL_KIND,
    deliveryId,
    marker: { ...marker },
    evidenceSummary,
    instruction: buildHandoffRecallPrompt({ record, intake, classification, deliveryId, marker }),
  }
}

/**
 * Pure planner used by both the supervision loop (which persists the request
 * marker) and the capacity final verify (which dispatches an already-requested
 * recall under the normal seat rules).
 */
export function planHandoffRecall({ record, intake = null, review = null, evidence = {}, now = Date.now() } = {}) {
  const classification = classifyHandoffOmission({ record, intake, review, evidence, now })
  const marker = record?.handoffRecall ?? null
  if (classification.category !== 'omission') {
    return { ...classification, action: 'skip', suppressed: false, marker: marker ? { ...marker } : null }
  }
  const unresolvedTarget = marker && ['requested', 'delivered', 'blocked'].includes(marker.status)
  if (unresolvedTarget && nonEmpty(marker.targetSessionId) && marker.targetSessionId !== classification.targetSessionId) {
    return { ...classification, category: 'transferred', state: 'transferred', action: 'skip', reason: '找回请求登记给已转交的旧执行者 ' + marker.targetSessionId + '；当前执行者为 ' + classification.targetSessionId + '，不向其催办', suppressed: true, marker: { ...marker } }
  }
  // A historical marker only belongs to this episode when it targets the same
  // executor. A resolved marker for an old executor stays history and must not
  // suppress a fresh omission by the current executor (nor re-nudge the old one).
  const sameEpisode = marker !== null && marker.fingerprint === classification.fingerprint && marker.targetSessionId === classification.targetSessionId
  if (sameEpisode) {
    if (marker.status === 'requested') return { ...recallDispatchPlan(classification, record, intake, marker), suppressed: false }
    if (marker.status === 'delivered') {
      return { ...classification, action: 'skip', state: 'recalled', suppressed: true, reason: '同一遗漏已找回原执行者一次，仍无新的可信进展或等待登记；不再重复催促，交监督核实', marker: { ...marker } }
    }
    if (marker.status === 'blocked') {
      return { ...classification, action: 'skip', state: 'recall-blocked', suppressed: true, reason: '找回投递受阻（' + String(marker.blockedReason ?? '未知') + '），等待核实', marker: { ...marker } }
    }
    if (marker.status === 'resolved' && marker.resolvedReason === 'progress-resumed') {
      return { ...classification, action: 'skip', state: 'recall-resumed', suppressed: true, reason: '上次遗漏找回后已有真实进展并进入常规续做；本轮仍无新的可信进展，交监督核实，不重复催促', marker: { ...marker } }
    }
    // Other resolved markers without a real state change may start a fresh episode below.
  }
  if (marker && marker.status === 'requested' && !sameEpisode) {
    return { ...classification, action: 'skip', state: 'recall-stale', suppressed: true, reason: '已有找回请求的指纹与当前现场不一致，等待重新核实', marker: { ...marker } }
  }
  const proposal = buildHandoffRecallRequest({ record, intake, classification, existingMarker: marker, now })
  return { ...classification, action: 'request-requeue', suppressed: false, proposal, marker: marker ? { ...marker } : null }
}

export function recallDelivered({ marker, decision, at = new Date().toISOString() } = {}) {
  if (!marker || !decision?.deliveryId) throw new Error('dsh-ghost-hive: 找回投递回执缺少标记或投递键。')
  const attempts = Number.isSafeInteger(marker.attempts) && marker.attempts >= 0 ? marker.attempts : 0
  const target = nonEmpty(decision.targetSessionId) ? decision.targetSessionId : marker.targetSessionId
  return { ...marker, status: 'delivered', deliveryId: decision.deliveryId, targetSessionId: target, deliveredTo: target, attempts: attempts + 1, deliveredAt: at }
}

export function recallBlocked({ marker, reason = 'blocked', at = new Date().toISOString() } = {}) {
  if (!marker) throw new Error('dsh-ghost-hive: 找回请求标记缺失。')
  return { ...marker, status: 'blocked', blockedAt: at, blockedReason: String(reason).slice(0, 300) }
}

export function recallResolved({ marker, reason = 'resolved', at = new Date().toISOString() } = {}) {
  if (!marker) throw new Error('dsh-ghost-hive: 找回请求标记缺失。')
  return { ...marker, status: 'resolved', resolvedAt: at, resolvedReason: String(reason).slice(0, 300) }
}

export function summarizeHandoffRecall(record) {
  const marker = record?.handoffRecall
  if (!marker || typeof marker !== 'object') return null
  return {
    status: marker.status, kind: marker.kind ?? null, deliveryId: marker.deliveryId ?? null,
    attempts: Number.isSafeInteger(marker.attempts) ? marker.attempts : 0,
    targetSessionId: marker.targetSessionId ?? null,
    requestedAt: marker.requestedAt ?? null, deliveredAt: marker.deliveredAt ?? null,
    resolvedAt: marker.resolvedAt ?? null, resolvedReason: marker.resolvedReason ?? null,
    blockedReason: marker.blockedReason ?? null,
  }
}

/**
 * Register a real external/dependency wait from the CURRENT managed executor
 * session. A stale/transferred/unknown session is rejected. Registering the
 * wait resolves any pending recall marker so the same wait is never nudged.
 */
export function registerExecutionWait({ executionStore, sessionId, condition, cwd = null, issueKey, resolveRegisteredAt, at = new Date().toISOString() } = {}) {
  if (!executionStore || typeof executionStore.getBySession !== 'function' || typeof executionStore.update !== 'function') {
    throw new Error('dsh-ghost-hive: 登记真实等待需要执行登记存储。')
  }
  if (!nonEmpty(sessionId)) throw new Error('dsh-ghost-hive: 登记真实等待需要当前有效执行会话。')
  const raw = typeof condition === 'string' ? condition.trim() : ''
  if (raw === '') throw new Error('dsh-ghost-hive: 登记真实等待需要填写具体等待条件。')
  if (!cwd && executionStore.list?.().filter(record => record.sessionId === sessionId).length > 1) {
    throw new Error('同一会话关联多张工单，无法核实当前工作树，拒绝变更等待。')
  }
  const found = executionStore.getBySession(sessionId, cwd)
  if (!found) throw new Error('dsh-ghost-hive: 只有当前登记的受管执行会话可以登记真实等待；旧执行者、已转交或未登记会话不生效。')
  const text = redactSensitiveText(raw).trim().slice(0, 500) || raw.slice(0, 500)
  let wait = null
  let marker = null
  const updated = executionStore.update(found.id, next => {
    if (next.sessionId !== sessionId) throw new Error('dsh-ghost-hive: 当前有效执行者已变化，拒绝旧会话登记等待。')
    if (issueKey !== undefined && issueKey !== next.issueKey) throw new Error('等待工单与当前工作树不符。')
    const current = next.registeredWait
    if (resolveRegisteredAt !== undefined) {
      if (!nonEmpty(resolveRegisteredAt) || current?.active !== true || current.sessionId !== sessionId
        || current.issueKey !== issueKey || current.registeredAt !== resolveRegisteredAt || current.condition !== text) {
        throw new Error('等待登记已变化，请核实当前工单、登记时间与等待条件。')
      }
      wait = { ...current, active: false, resolvedAt: at }
    } else if (current?.active === true && current.sessionId === sessionId) {
      if (current.issueKey !== next.issueKey) throw new Error('等待工单与当前工作树不符。')
      if (current.condition !== text) {
        throw new Error(`仍有未解除等待。核实原条件满足后，先用 hive_register_wait 解除，再登记新条件。原参数 ${JSON.stringify({ issueKey: next.issueKey, condition: current.condition, resolveRegisteredAt: current.registeredAt })}`)
      }
      wait = current
    } else {
      const registeredAt = current?.registeredAt >= at ? new Date(Date.parse(current.registeredAt) + 1).toISOString() : at
      wait = { active: true, kind: 'external', condition: text, sessionId, issueKey: next.issueKey, registeredAt, resolvedAt: null }
    }
    next.registeredWait = wait
    if (next.handoffRecall && (next.handoffRecall.status === 'requested' || next.handoffRecall.status === 'delivered')) {
      next.handoffRecall = recallResolved({ marker: next.handoffRecall, reason: 'wait-registered', at })
    }
    marker = next.handoffRecall ?? null
  })
  return { issueKey: updated.issueKey, sessionId, wait: { ...wait }, handoffRecall: marker ? { ...marker } : null }
}

export default { classifyHandoffOmission, planHandoffRecall, buildHandoffRecallPrompt, buildHandoffRecallRequest, recallDelivered, recallBlocked, recallResolved, registerExecutionWait, summarizeHandoffRecall }
