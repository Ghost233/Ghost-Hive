// Downstream rework after a trusted upstream requirement change (T35).
//
// #30 owns plan identity (iterationKey + itemKey + requirementRevision) and
// #42 owns the settled merge receipt. This module joins both: it finds
// downstream items whose merged evidence predates the new requirement
// revision, reopens exactly the original issue when the invalidation is a
// missed verification or an unmet original requirement, reuses the still
// usable execution session for an incremental repair, and keeps every
// unaffected result. Independent new requirements and post-delivery defects
// are never smuggled into the old issue: they only produce a linked-issue hint.
//
// Deliberately no remote calls here. Reopen/create writes go through an
// injected adapter in executeDownstreamRework, and the final-delivery gate is
// a pure check so an invalidated evidence id can never authorize delivery.
import { dependencyClosure } from './replan.js'

export const REWORK_CAUSES = Object.freeze([
  'missed-verification',
  'unmet-original-requirement',
  'new-requirement',
  'post-delivery-defect',
])

/** Causes that belong to the original issue and must be repaired there. */
export const REOPEN_CAUSES = Object.freeze(['missed-verification', 'unmet-original-requirement'])
/** Causes that are independent of the delivered scope and need a linked issue. */
export const LINKED_ISSUE_CAUSES = Object.freeze(['new-requirement', 'post-delivery-defect'])

export const REWORK_DECISIONS = Object.freeze(['reopen-original', 'new-linked-issue', 'blocked'])
export const REWORK_STATUSES = Object.freeze([
  'pending-reopen',
  'reopened',
  'repairing',
  'repaired',
  'delivered',
  'pending-new-issue',
  'new-issue-recorded',
  'blocked',
])

export class DownstreamReworkError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'DownstreamReworkError'
    this.code = code
  }
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function clip(text, limit = 500) {
  const value = String(text ?? '')
  return value.length <= limit ? value : value.slice(0, limit) + '…'
}

function unique(values) {
  return [...new Set(values.filter(nonEmpty))]
}

/** Parse host/owner/repo#N without guessing a repository from the number alone. */
export function parseIssueKey(key) {
  const match = /^((?:[^/]+\/){2,}[^/#]+)#(\d+)$/.exec(String(key ?? '').trim())
  if (!match) return null
  const number = Number(match[2])
  if (!Number.isSafeInteger(number) || number <= 0) return null
  const repoKey = match[1]
  const parts = repoKey.split('/')
  return { key: repoKey + '#' + number, repoKey, host: parts[0], owner: parts.slice(1, -1).join('/'), repo: parts.at(-1), number }
}

export function issueKeyOf({ repoKey, number }) {
  return nonEmpty(repoKey) && Number.isSafeInteger(number) && number > 0 ? repoKey + '#' + number : null
}

/**
 * Evidence is invalidated by revision, never by issue number: a merge of the
 * same issue in another iteration keeps its own revision. Evidence without a
 * readable revision is old by definition (fail closed), and only evidence
 * at/after the required revision is preserved.
 */
export function invalidateEvidence({ downstream, requiredRevision }) {
  const revision = Number.isSafeInteger(requiredRevision) && requiredRevision > 0 ? requiredRevision : 1
  const evidence = Array.isArray(downstream?.evidence) ? downstream.evidence : []
  const invalidated = []
  const preserved = []
  for (const entry of evidence) {
    if (!entry || !nonEmpty(entry.id)) continue
    const atRevision = Number.isSafeInteger(entry.requirementRevision) ? entry.requirementRevision : 0
    if (atRevision < revision) invalidated.push(entry)
    else preserved.push(entry)
  }
  return { invalidated, preserved }
}

export function hasMergedEvidence(downstream) {
  if (['merged', 'closed', 'delivered'].includes(downstream?.status)) return true
  return (downstream?.evidence ?? []).some(entry => entry && (entry.kind === 'merge' || entry.kind === 'settle' || nonEmpty(entry.mergeCommit)))
}

/** One finding classifies to exactly one decision; an unknown cause never repairs. */
export function classifyInvalidation(finding) {
  const cause = finding?.cause ?? finding?.kind ?? null
  if (!REWORK_CAUSES.includes(cause)) {
    return { cause: null, decision: 'blocked', reason: '失效原因不明；不猜测是重开还是新单，交人工分类。' }
  }
  if (REOPEN_CAUSES.includes(cause)) return { cause, decision: 'reopen-original', reason: '本轮漏验或原需求未满足，回到原单增量修正。' }
  return { cause, decision: 'new-linked-issue', reason: '独立新需求或交付后新缺陷，不重开原单，建关联单。' }
}

/** Downstream plan items reachable from the changed upstream inside one plan. */
export function downstreamClosure({ plan, originKey }) {
  return dependencyClosure(plan, [originKey]).filter(key => key !== originKey)
}

/**
 * The trusted ledger is the authorization, not the caller's parameters (#19/#28/#42).
 * A missing, cancelled, drifted or out-of-plan record refuses the reopen.
 */
export function authorizeReopen({ intakeStore, spaceId, issueKey, originKey = null }) {
  const target = parseIssueKey(issueKey)
  if (!target) return { authorized: false, code: 'INVALID_ISSUE_KEY', reason: '工单引用不是完整的 host/owner/repo#N。' }
  if (originKey && originKey === issueKey) return { authorized: false, code: 'SELF_ORIGIN', reason: '失效来源就是工单本身，不是下游返工。' }
  if (!intakeStore || typeof intakeStore.getTakeover !== 'function') return { authorized: false, code: 'INTAKE_STORE_REQUIRED', reason: '缺少可信父子台账，不能重开。' }
  let trusted
  try {
    trusted = intakeStore.getTakeover({ repoKey: target.repoKey, number: target.number })
  } catch (error) {
    return { authorized: false, code: 'INTAKE_READ_FAILED', reason: '读取可信台账失败：' + clip(error?.message ?? error) }
  }
  if (!trusted) return { authorized: false, code: 'SCOPE_NOT_TRUSTED', reason: '工单 ' + issueKey + ' 没有可信台账记录；不据参数重开。' }
  if (nonEmpty(spaceId) && trusted.spaceId !== spaceId) return { authorized: false, code: 'SCOPE_DRIFT', reason: '台账属于空间 ' + trusted.spaceId + '，不是本次 ' + spaceId + '。' }
  if (trusted.takeover?.state !== 'taken-over') return { authorized: false, code: 'SCOPE_CANCELLED', reason: '接管状态为 ' + (trusted.takeover?.state ?? '未知') + '，不能重开。' }
  if (trusted.scope && typeof trusted.scope === 'object' && trusted.scope.state === 'cancelled') return { authorized: false, code: 'SCOPE_CANCELLED', reason: 'scope.state=cancelled，不能重开。' }
  if (trusted.plan && Array.isArray(trusted.plan.items)) {
    const item = trusted.plan.items.find(entry => entry?.key === issueKey)
    if (!item) return { authorized: false, code: 'SCOPE_OUT_OF_PLAN', reason: '工单不在根单当前适用计划内，不能重开。' }
    if (item.cancelled === true) return { authorized: false, code: 'SCOPE_CANCELLED', reason: '计划项已取消，不能重开。' }
    if (item.included === false) return { authorized: false, code: 'SCOPE_CANCELLED', reason: '计划项已排除，不能重开。' }
  }
  return {
    authorized: true,
    code: null,
    reason: '可信台账中的接管记录有效，可重开原单。',
    trusted: { spaceId: trusted.spaceId, repoKey: trusted.repoKey, number: trusted.number, parentKey: trusted.parentKey ?? null },
  }
}

const USABLE_SESSION_STATES = new Set(['active', 'idle', 'running', 'waiting', 'ready'])
const UNUSABLE_SESSION_STATES = new Set(['closed', 'archived', 'missing', 'failed', 'error', 'terminated'])

function sessionCandidate(session) {
  if (!session || !nonEmpty(session.id ?? session.sessionId)) return null
  const id = session.id ?? session.sessionId
  const status = String(session.status ?? '').toLowerCase()
  if (session.resumable === true) return { id, status, usable: true, reason: '会话登记为可恢复。' }
  if (UNUSABLE_SESSION_STATES.has(status)) return { id, status, usable: false, reason: '会话状态为 ' + status + '，不可复用。' }
  if (USABLE_SESSION_STATES.has(status)) return { id, status, usable: true, reason: '会话状态为 ' + status + '，可复用。' }
  // An unknown state is not proof of usability.
  return { id, status, usable: false, reason: '会话状态未知（' + (status || '空') + '），不假定可复用。' }
}

/**
 * Reuse the still-usable session for an incremental repair. The declared
 * session wins, then the execution's current session and its lineage. The
 * original session id is always preserved in the record for audit.
 */
export function selectReusableSession({ execution = null, declared = null } = {}) {
  const originalSessionId = execution?.originalSessionId ?? declared?.originalSessionId ?? declared?.id ?? execution?.sessionId ?? null
  const candidates = []
  if (declared) candidates.push(declared)
  if (execution?.sessionId) candidates.push({ id: execution.sessionId, status: execution.status })
  for (const entry of [...(execution?.sessions ?? [])].reverse()) candidates.push({ id: entry?.sessionId ?? entry?.id, status: entry?.status })
  const seen = new Set()
  for (const candidate of candidates) {
    const checked = sessionCandidate(candidate)
    if (!checked || seen.has(checked.id)) continue
    seen.add(checked.id)
    if (checked.usable) return { sessionId: checked.id, reused: true, reason: checked.reason, originalSessionId }
  }
  return { sessionId: null, reused: false, reason: '没有可复用的执行会话；需新开，但原会话关联仍保留在记录中。', originalSessionId }
}

function findingFor(findings, issueKey) {
  return (findings ?? []).find(item => (item?.downstreamKey ?? item?.issueKey) === issueKey) ?? null
}

function summarizeInvalidation(entry) {
  return entry.invalidatedEvidence.map(item => item.id + '（第 ' + (item.requirementRevision ?? 0) + ' 版）').join('、')
}

function linkedIssueDraft({ origin, downstreamKey, cause, finding }) {
  const title = cause === 'new-requirement'
    ? '新增需求：' + (finding?.summary ?? '来自下游核对')
    : '交付后缺陷：' + (finding?.summary ?? '来自下游核对')
  const body = [
    '## 来源',
    '',
    '- 上游变更：' + (origin?.issueKey ?? '未知') + '（第 ' + (origin?.revision ?? '?') + ' 版）',
    '- 既有成果：' + downstreamKey + '（不重开原单，原成果保留）',
    '- 分类：' + cause,
    '',
    '## 要构建什么',
    '',
    finding?.summary ?? '待补充。',
  ].join('\n')
  return { title, body, relation: 'related', doNotReopen: downstreamKey }
}

/**
 * Join #30 plan identities with #42 settled downstream results and produce
 * one reviewable rework entry per downstream item. Pure; persists nothing.
 *
 * - merged evidence older than the new revision is invalidated;
 * - missed verification / unmet requirement -> reopen the ORIGINAL issue;
 * - new requirement / post-delivery defect -> linked-issue hint only;
 * - every other evidence id stays preserved.
 */
export function planDownstreamRework({
  spaceId,
  origin,
  plan,
  downstream = [],
  findings = [],
  intakeStore = null,
  now = new Date().toISOString(),
}) {
  if (!nonEmpty(origin?.issueKey)) throw new DownstreamReworkError('ORIGIN_REQUIRED', '缺少上游工单引用。')
  const requiredRevision = Number.isSafeInteger(origin?.revision) && origin.revision > 0 ? origin.revision : null
  if (!requiredRevision) throw new DownstreamReworkError('REVISION_REQUIRED', '缺少可信的需求版本；不能用未知版本判断失效。')
  const closure = downstreamClosure({ plan, originKey: origin.issueKey })
  const planItemOf = key => (plan?.items ?? []).find(item => item?.key === key) ?? null
  // Identity is the plan item, not the issue number: the same issue in another
  // iteration is a different unit and must never lend its fresh evidence here.
  const targetsOf = key => {
    const item = planItemOf(key)
    return downstream.filter(entry => entry?.issueKey === key
      && !(entry.iterationKey && item?.iterationKey && entry.iterationKey !== item.iterationKey))
  }
  const byKey = new Map()
  for (const entry of downstream) {
    if (nonEmpty(entry?.issueKey) && !byKey.has(entry.issueKey)) byKey.set(entry.issueKey, entry)
  }
  const entries = []
  const preserved = []
  const handled = new Set()

  for (const key of closure) {
    const targets = targetsOf(key)
    if (targets.length === 0 || !targets.some(hasMergedEvidence)) {
      // Not merged yet: #30 replans it; there is no merged result to rework.
      preserved.push({ issueKey: key, reason: '尚未合入/关闭，交给 #30 重排，不需要返工。' })
      continue
    }
    handled.add(key)
    for (const target of targets) {
    if (!hasMergedEvidence(target)) {
      preserved.push({ issueKey: key, iterationKey: target.iterationKey ?? null, reason: '该迭代项尚未合入/关闭。' })
      continue
    }
    const { invalidated, preserved: kept } = invalidateEvidence({ downstream: target, requiredRevision })
    if (invalidated.length === 0) {
      preserved.push({ issueKey: key, iterationKey: target.iterationKey ?? null, evidence: kept.map(item => item.id), reason: '已有证据不早于新版本，未受影响。' })
      continue
    }
    const finding = findingFor(findings, key)
    const classified = classifyInvalidation(finding ?? { cause: 'missed-verification' })
    const entry = {
      id: 'rework-' + requiredRevision + '-' + key.replace(/[^a-zA-Z0-9]+/g, '-') + '-' + String(target.iterationKey ?? 'single').replace(/[^a-zA-Z0-9]+/g, '-'),
      spaceId: spaceId ?? null,
      originKey: origin.issueKey,
      originRevision: requiredRevision,
      downstreamKey: key,
      iterationKey: target.iterationKey ?? null,
      cause: classified.cause,
      decision: classified.decision,
      status: 'blocked',
      requiredRevision,
      invalidationReason: classified.reason,
      invalidatedEvidence: invalidated.map(item => ({ id: item.id, kind: item.kind ?? null, commit: item.commit ?? null, mergeCommit: item.mergeCommit ?? null, reviewId: item.reviewId ?? null, deliveryId: item.deliveryId ?? null, requirementRevision: item.requirementRevision ?? 0 })),
      preservedEvidence: kept.map(item => ({ id: item.id, kind: item.kind ?? null, commit: item.commit ?? null, mergeCommit: item.mergeCommit ?? null, requirementRevision: item.requirementRevision ?? null })),
      session: null,
      repair: null,
      reopen: null,
      linkedIssue: null,
      replacementEvidence: [],
      blockedReason: null,
      createdAt: now,
      updatedAt: now,
    }
    if (classified.decision === 'new-linked-issue') {
      entry.status = 'pending-new-issue'
      entry.linkedIssue = linkedIssueDraft({ origin, downstreamKey: key, cause: classified.cause, finding })
      // A new requirement/defect does not rewrite the delivered evidence.
      entry.preservedEvidence = [...entry.preservedEvidence, ...invalidated.map(item => ({ id: item.id, kind: item.kind ?? null, commit: item.commit ?? null, mergeCommit: item.mergeCommit ?? null, requirementRevision: item.requirementRevision ?? 0 }))]
      entry.invalidatedEvidence = []
      entries.push(entry)
      continue
    }
    if (classified.decision === 'blocked') {
      entry.status = 'blocked'
      entry.blockedReason = classified.reason
      entries.push(entry)
      continue
    }
    const authorization = authorizeReopen({ intakeStore, spaceId, issueKey: key, originKey: origin.issueKey })
    const session = selectReusableSession({ execution: target.execution ?? null, declared: target.session ?? null })
    entry.session = session
    if (!authorization.authorized) {
      entry.status = 'blocked'
      entry.blockedReason = authorization.code + '：' + authorization.reason
      entries.push(entry)
      continue
    }
    entry.status = 'pending-reopen'
    entry.reopen = {
      action: 'reopen-issue',
      issueKey: key,
      reason: '上游 ' + origin.issueKey + ' 已到第 ' + requiredRevision + ' 版；' + classified.reason,
      authorization: { spaceId: authorization.trusted.spaceId, parentKey: authorization.trusted.parentKey },
      keepEvidence: entry.preservedEvidence.map(item => item.id),
    }
    entry.repair = {
      mode: 'incremental',
      sessionId: session.sessionId,
      reuseSession: session.reused,
      scope: unique([...invalidated.flatMap(item => item.paths ?? []), ...(finding?.scope ?? [])]),
      preserve: entry.preservedEvidence.map(item => item.id),
    }
    entries.push(entry)
    }
  }

  // Findings outside the dependency closure are handled by cause, never by silently widening the plan.
  for (const finding of findings) {
    const key = finding?.downstreamKey ?? finding?.issueKey
    if (!nonEmpty(key) || handled.has(key) || closure.includes(key)) continue
    const classified = classifyInvalidation(finding)
    if (classified.decision !== 'new-linked-issue') continue
    const target = byKey.get(key)
    entries.push({
      id: 'rework-' + requiredRevision + '-' + key.replace(/[^a-zA-Z0-9]+/g, '-'),
      spaceId: spaceId ?? null,
      originKey: origin.issueKey,
      originRevision: requiredRevision,
      downstreamKey: key,
      iterationKey: target?.iterationKey ?? null,
      cause: classified.cause,
      decision: 'new-linked-issue',
      status: 'pending-new-issue',
      requiredRevision,
      invalidationReason: classified.reason,
      invalidatedEvidence: [],
      preservedEvidence: (target?.evidence ?? []).map(item => ({ id: item.id, kind: item.kind ?? null, commit: item.commit ?? null, mergeCommit: item.mergeCommit ?? null, requirementRevision: item.requirementRevision ?? null })),
      session: null,
      repair: null,
      reopen: null,
      linkedIssue: linkedIssueDraft({ origin, downstreamKey: key, cause: classified.cause, finding }),
      replacementEvidence: [],
      blockedReason: null,
      createdAt: now,
      updatedAt: now,
    })
  }

  const gate = downstreamDeliveryGate({ entries })
  return {
    origin: { issueKey: origin.issueKey, revision: requiredRevision },
    closure,
    entries,
    preserved,
    deliveryGate: gate,
    summary: {
      reopened: entries.filter(item => item.decision === 'reopen-original').length,
      linkedIssues: entries.filter(item => item.decision === 'new-linked-issue').length,
      blocked: entries.filter(item => item.status === 'blocked').length,
      preserved: preserved.length,
    },
  }
}

/**
 * Final-delivery gate. Invalidated evidence blocks until a repair produced
 * replacement evidence; a recorded new issue never masks an invalid merge.
 */
export function downstreamDeliveryGate({ entries = [], finalEvidenceIds = [] } = {}) {
  const reasons = []
  const invalidated = new Map()
  for (const entry of entries) {
    for (const item of entry.invalidatedEvidence ?? []) invalidated.set(item.id, { entry, item })
    if (['pending-reopen', 'reopened', 'repairing', 'blocked'].includes(entry.status)) {
      reasons.push(entry.downstreamKey + ' 仍在返工（' + entry.status + '）：' + (entry.blockedReason ?? entry.invalidationReason ?? '未完成'))
    }
  }
  for (const evidenceId of finalEvidenceIds) {
    const hit = invalidated.get(evidenceId)
    if (!hit) continue
    // A replacement round elsewhere never makes the old id citable: the final
    // candidate must reference the replacement, not the invalidated evidence.
    reasons.push('最终交付仍引用失效证据 ' + evidenceId + '（' + hit.entry.downstreamKey + '）')
  }
  return { allowed: reasons.length === 0, reasons: unique(reasons) }
}

/** Per-record evidence usability for downstream consumers, mirroring reviewEvidenceGate. */
export function reworkEvidenceGate(record) {
  if (!record) return { usable: false, reason: '没有返工登记。' }
  if (record.status === 'blocked') return { usable: false, reason: record.blockedReason ?? '返工受阻。' }
  if (['pending-reopen', 'reopened', 'repairing'].includes(record.status)) return { usable: false, reason: '原单仍在增量修复（' + record.status + '），旧证据不放行。' }
  if (record.status === 'repaired' && (record.replacementEvidence ?? []).length === 0) return { usable: false, reason: '标记修复但没有替代证据；不假定已修复。' }
  if (record.invalidatedEvidence.length > 0 && (record.replacementEvidence ?? []).length === 0 && record.decision === 'reopen-original') {
    return { usable: false, reason: '失效证据尚无替代证据。' }
  }
  return { usable: true, reason: '返工已完成或该分类不影响既有证据；这不授予合入或交付权限。' }
}

function revisionAt(deliveries, at, iterationKey = null) {
  const value = Date.parse(at)
  // An unreadable record time is unknown, never "latest": keep the evidence old.
  if (!Number.isFinite(value)) return 1
  let best = null
  for (const delivery of deliveries) {
    if (!delivery || !Number.isSafeInteger(delivery.iteration?.revision)) continue
    // Only deliveries of the same iteration may lend a revision to this record.
    if (iterationKey && delivery.iteration.iterationKey !== iterationKey) continue
    const when = Date.parse(delivery.requestedAt)
    if (!Number.isFinite(when) || when > value) continue
    if (!best || when > best.when || (when === best.when && delivery.iteration.revision > best.revision)) {
      best = { when, revision: delivery.iteration.revision }
    }
  }
  // No readable same-iteration delivery before the record means the revision is
  // unknown; 1 is the only safe assumption (any later revision invalidates it).
  return best?.revision ?? 1
}

function sessionOf(execution) {
  if (!execution) return null
  return {
    sessionId: execution.sessionId ?? null,
    status: execution.status ?? null,
    originalSessionId: execution.originalSessionId ?? null,
    sessions: (execution.sessions ?? []).map(entry => ({ sessionId: entry?.sessionId ?? entry?.id ?? null, status: entry?.status ?? null })),
  }
}

function evidenceOf({ id, kind, commit = null, mergeCommit = null, revision, reviewId = null, deliveryId = null, recordId = null }) {
  return { id, kind, commit, mergeCommit, requirementRevision: revision, reviewId, deliveryId, recordId }
}


/**
 * Join the formal #36/#40/#41/#42 records into the downstream shape T35 needs.
 * Evidence revision is taken from the record when present, otherwise from the
 * latest native delivery that existed when the record was written; unknown
 * history falls back to revision 1 so it can never look fresh.
 */
export function collectDownstreamResults({ plan, executionStore, reviewStore, mergeStore, settleStore, prStore }) {
  const executions = typeof executionStore?.list === 'function' ? executionStore.list() : []
  const reviews = typeof reviewStore?.list === 'function' ? reviewStore.list() : []
  const merges = typeof mergeStore?.list === 'function' ? mergeStore.list() : []
  const settles = typeof settleStore?.list === 'function' ? settleStore.list() : []
  const prs = typeof prStore?.list === 'function' ? prStore.list() : []
  const executionByIssue = new Map(executions.map(entry => [entry.issueKey, entry]))
  const prById = new Map(prs.map(entry => [entry.id, entry]))
  const prByCandidate = new Map(prs.map(entry => [String(entry.executionId) + '\u0000' + entry.candidateCommit, entry]))
  const results = []
  for (const item of plan?.items ?? []) {
    if (!item?.key || item.role === 'root') continue
    const execution = executionByIssue.get(item.key) ?? null
    const deliveries = execution?.deliveries ?? []
    const evidence = []
    const seen = new Set()
    const push = entry => { if (!seen.has(entry.id)) { seen.add(entry.id); evidence.push(entry) } }
    for (const settle of settles.filter(entry => entry.issueKey === item.key)) {
      push(evidenceOf({ id: 'settle:' + settle.id, kind: 'settle', commit: settle.candidateCommit, mergeCommit: settle.mergeCommit, revision: settle.requirementRevision ?? revisionAt(deliveries, settle.createdAt, item.iterationKey), recordId: settle.id }))
    }
    for (const merge of merges.filter(entry => entry.issueKey === item.key && entry.status === 'merged' && entry.merge)) {
      const pr = prById.get(merge.executionPrId) ?? null
      push(evidenceOf({ id: 'merge:' + merge.id, kind: 'merge', commit: merge.candidateCommit, mergeCommit: merge.merge.commit, revision: merge.requirementRevision ?? revisionAt(executionByIssue.get(pr?.issueKey ?? item.key)?.deliveries ?? deliveries, merge.updatedAt ?? merge.createdAt, item.iterationKey), recordId: merge.id }))
    }
    for (const review of reviews.filter(entry => entry.issueKey === item.key && entry.status === 'passed')) {
      const executionOfReview = executions.find(entry => entry.id === review.executionId) ?? execution
      push(evidenceOf({ id: 'review:' + review.id, kind: 'review', commit: review.currentCandidate?.commit ?? null, revision: review.requirementRevision ?? revisionAt(executionOfReview?.deliveries ?? deliveries, review.updatedAt ?? review.createdAt, item.iterationKey), reviewId: review.id }))
    }
    for (const delivery of deliveries) {
      if (!delivery?.iteration || delivery.superseded) continue
      push(evidenceOf({ id: 'delivery:' + delivery.id, kind: 'delivery', revision: delivery.iteration.revision, deliveryId: delivery.id }))
    }
    const status = settles.some(entry => entry.issueKey === item.key && entry.status === 'closed') ? 'closed'
      : merges.some(entry => entry.issueKey === item.key && entry.status === 'merged') ? 'merged'
        : evidence.some(entry => entry.kind === 'delivery') ? 'delivered' : 'open'
    results.push({ issueKey: item.key, iterationKey: item.iterationKey ?? null, status, evidence, execution: sessionOf(execution), session: null })
  }
  return results
}

function gateEntryOf(record) {
  return {
    downstreamKey: record.downstreamKey,
    status: record.status,
    decision: record.decision,
    invalidationReason: record.invalidationReason ?? null,
    blockedReason: record.blockedReason ?? null,
    invalidatedEvidence: record.invalidatedEvidence ?? [],
    replacementEvidence: record.replacementEvidence ?? [],
  }
}


/** Persistent delivery gate over the saved rework ledger for one issue/origin. */
export function reworkDeliveryGate({ store, issueKey = null, spaceId = null, iterationKey = null, finalEvidenceIds = [] } = {}) {
  if (!store || typeof store.list !== 'function') return { allowed: false, reasons: ['没有可读取的返工台账。'] }
  const records = store.list().filter(record => {
    if (spaceId && record.spaceId !== spaceId) return false
    if (iterationKey && !(record.rootKey === iterationKey || record.iterationKey === iterationKey)) return false
    if (issueKey && !(record.rootKey === issueKey || record.downstreamKey === issueKey || record.originKey === issueKey)) return false
    return true
  })
  const verdict = downstreamDeliveryGate({ entries: records.map(gateEntryOf), finalEvidenceIds })
  return { ...verdict, records: records.length }
}

/**
 * Native, read-only planning entry: persist the plan and report the gate. It
 * NEVER reopens or creates an issue; without an approved adapter the user is
 * told to wait for authorization.
 */
export function planReworkFromStores({
  spaceId,
  rootKey,
  plan,
  originKeys = [],
  intakeStore = null,
  executionStore = null,
  reviewStore = null,
  mergeStore = null,
  settleStore = null,
  prStore = null,
  reworkStore = null,
  now = new Date().toISOString(),
}) {
  if (!reworkStore || typeof reworkStore.register !== 'function') return { planned: false, reason: '没有返工台账，不能持久化计划。' }
  const items = (plan?.items ?? []).filter(item => item?.key)
  const origins = [...new Set(originKeys.filter(key => items.some(item => item.key === key)))]
  if (origins.length === 0) return { planned: false, reason: '没有可信的需求版本变化，无需返工规划。', deliveryGate: reworkDeliveryGate({ store: reworkStore, issueKey: rootKey }) }
  const downstream = collectDownstreamResults({ plan, executionStore, reviewStore, mergeStore, settleStore, prStore })
  const entries = []
  for (const originKey of origins) {
    const item = items.find(entry => entry.key === originKey)
    const revision = Number.isSafeInteger(item?.requirementRevision) ? item.requirementRevision : 1
    const result = planDownstreamRework({ spaceId, origin: { issueKey: originKey, revision }, plan, downstream, intakeStore, now })
    entries.push(...result.entries)
  }
  const saved = entries.map(entry => reworkStore.register({ ...entry, rootKey }).record)
  const gate = reworkDeliveryGate({ store: reworkStore, issueKey: rootKey, finalEvidenceIds: saved.flatMap(entry => entry.invalidatedEvidence.map(item => item.id)) })
  return {
    planned: true,
    origins: origins.map(key => ({ issueKey: key, revision: items.find(item => item.key === key)?.requirementRevision ?? 1 })),
    entries: saved,
    deliveryGate: gate,
    readOnly: true,
    adapter: 'missing-approved-adapter',
  }
}

function requireAdapter(adapter, methods) {
  for (const method of methods) {
    if (typeof adapter?.[method] !== 'function') throw new DownstreamReworkError('ADAPTER_REQUIRED', '缺少注入的返工适配器方法：' + method)
  }
}

/**
 * Execute only the planned remote actions through an injected adapter.
 * A receipt must name the same issue and the expected state; anything else is
 * recorded as a failure, never as success.
 */
export async function executeDownstreamRework({ store, plan, adapter }) {
  if (!store || typeof store.register !== 'function' || typeof store.update !== 'function') throw new DownstreamReworkError('STORE_REQUIRED', '缺少返工登记存储。')
  const entries = plan?.entries ?? []
  if (entries.some(entry => entry.status === 'pending-reopen')) requireAdapter(adapter, ['reopenIssue'])
  if (entries.some(entry => entry.status === 'pending-new-issue')) requireAdapter(adapter, ['createLinkedIssue'])
  const results = []
  for (const entry of entries) {
    const { record } = store.register(entry)
    if (entry.status === 'pending-reopen') {
      try {
        const receipt = await adapter.reopenIssue({ issueKey: entry.downstreamKey, reason: entry.reopen.reason, keepEvidence: entry.reopen.keepEvidence, sessionId: entry.session?.sessionId ?? null })
        if (!receipt || receipt.issueKey !== entry.downstreamKey || receipt.state !== 'open') {
          const updated = store.update(record.id, next => {
            next.status = 'blocked'
            next.blockedReason = '重开回执不可核对（需同工单且 state=open）：' + JSON.stringify(receipt ?? null).slice(0, 300)
          })
          results.push(updated)
          continue
        }
        const updated = store.update(record.id, next => {
          next.status = 'reopened'
          next.reopenReceipt = { issueKey: receipt.issueKey, state: receipt.state, reopenedAt: receipt.reopenedAt ?? null, eventId: receipt.eventId ?? null }
          next.blockedReason = null
        })
        results.push(updated)
      } catch (error) {
        const updated = store.update(record.id, next => {
          next.status = 'blocked'
          next.blockedReason = '重开失败：' + clip(error?.message ?? error)
        })
        results.push(updated)
      }
      continue
    }
    if (entry.status === 'pending-new-issue') {
      try {
        const receipt = await adapter.createLinkedIssue({ title: entry.linkedIssue.title, body: entry.linkedIssue.body, relation: entry.linkedIssue.relation, originKey: entry.originKey, doNotReopen: entry.linkedIssue.doNotReopen })
        if (!receipt || !Number.isSafeInteger(receipt.number) || receipt.number <= 0 || !nonEmpty(receipt.repoKey)) {
          const updated = store.update(record.id, next => { next.status = 'blocked'; next.blockedReason = '新单回执不可核对（需 repoKey 与编号）。' })
          results.push(updated)
          continue
        }
        const updated = store.update(record.id, next => {
          next.status = 'new-issue-recorded'
          next.linkedIssueReceipt = { repoKey: receipt.repoKey, number: receipt.number, url: receipt.url ?? null }
          next.blockedReason = null
        })
        results.push(updated)
      } catch (error) {
        const updated = store.update(record.id, next => { next.status = 'blocked'; next.blockedReason = '创建关联单失败：' + clip(error?.message ?? error) })
        results.push(updated)
      }
      continue
    }
    results.push(record)
  }
  return { entries: results, deliveryGate: downstreamDeliveryGate({ entries: results }) }
}

/** Record the incremental repair outcome; only real replacement evidence clears the old ids. */
export function completeIncrementalRepair({ store, id, evidence, summary = null }) {
  if (!Array.isArray(evidence) || evidence.length === 0) throw new DownstreamReworkError('EVIDENCE_REQUIRED', '完成增量修复必须给出真实替代证据。')
  return store.update(id, next => {
    if (!['reopened', 'repairing'].includes(next.status)) throw new DownstreamReworkError('NOT_REPAIRING', '登记 ' + id + ' 当前为 ' + next.status + '，不能登记修复完成。')
    next.status = 'repaired'
    next.repairSummary = summary
    next.replacementEvidence = evidence.map(item => ({ id: item.id, kind: item.kind ?? null, commit: item.commit ?? null, supersedes: item.supersedes ?? null, requirementRevision: item.requirementRevision ?? next.requiredRevision }))
  })
}
