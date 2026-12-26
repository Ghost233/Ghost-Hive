import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { parseIssueReference, IssueIntakeError } from '../github-issue.js'
import { repositoryKey, allSpaceRepos } from '../multi-repo.js'
import { spaceLifecycleOf } from '../store.js'
import { dependencyGuard, refreshPlanDependencies } from '../intake.js'
import { closureFingerprint } from '../artifact/dependency-verification.js'
import {
  cancellationFingerprint, collectCancellationGroups, currentRepoOwnerTarget,
  buildCancellationOwnerQuestion, buildCancellationNoticeQuestion,
  validateCancellationPayload, verifyCancellationOwnerReply, normalizeCancellationIssueKey,
} from '../artifact/cancellation-coordination.js'

const HOLD_PREFIX = '[前置取消核实]'

function sha(value) { return createHash('sha256').update(String(value)).digest('hex') }
function shortHash(value) { return sha(typeof value === 'string' ? value : JSON.stringify(value)).slice(0, 24) }
function isoOf(now) { return now instanceof Date ? now.toISOString() : new Date(now).toISOString() }
function refOfKey(key) { return parseIssueReference(String(key).replace(/^github\.com\//i, '')) }
function issueRefOf(item, fallbackKey) {
  const parsed = refOfKey(item?.key ?? fallbackKey)
  return item?.owner && item?.repo && Number.isSafeInteger(item?.number)
    ? { host: item.host ?? 'github.com', owner: item.owner, repo: item.repo, number: item.number, repoKey: item.repoKey ?? parsed.repoKey, key: item.key, url: item.url ?? parsed.url }
    : { ...parsed, repoKey: item?.repoKey ?? parsed.repoKey }
}

function stripHoldBlockers(list) {
  return (Array.isArray(list) ? list : []).filter(entry => typeof entry !== 'string' || !entry.startsWith(HOLD_PREFIX))
}

function isActiveExecution(execRecord) {
  if (!execRecord) return false
  if (['active', 'running', 'dispatched', 'in-progress', 'executing', 'submitted'].includes(String(execRecord.status))) return true
  return Array.isArray(execRecord.deliveries) && execRecord.deliveries.some(entry => entry?.status === 'accepted' && !entry?.finishedAt)
}

function buildArrangementQuestion({ coordination, targetKey, remainingWork, arrangementId }) {
  return [
    '【Hive 前置取消剩余工作协调 ' + arrangementId + '】',
    '前置 ' + coordination.dependencyKey + ' 保持取消（不恢复 X，不把关闭当完成）；计划内既有任务 ' + targetKey + ' 承接剩余工作，受影响依赖方：' + coordination.dependentKeys.join('、') + '。',
    '取舍说明：' + coordination.conclusion.reason,
    '需补做工作：' + remainingWork.join('；'),
    '可利用成果：' + (coordination.conclusion.usableResults ?? []).join('；'),
    '本次安排仅在原交办授权范围内的既有任务上调整承接分工，不扩大计划范围、不新建未授权业务单。完成后由空间主管核实并只恢复受影响的依赖项。',
  ].join('\n')
}

function managerActionInstruction(record, rootReference) {
  return '跨仓前置取消协调请求 ' + record.requestId + '：前置 ' + record.dependencyKey + ' 被取消，影响 ' + record.dependentKeys.join('、')
    + '。请向相关仓负责人核实后，在登记的主管主会话调用 hive_coordinate_cancellation(reference="' + rootReference + '", requestId="' + record.requestId
    + '", resolution={outcome: "delivered-reusable" | "partial-usable" | "alternative" | "new-work", reason, evidence, usableResults?, remainingWork?, inScope?, targetKey?, satisfiesDependency?, alternative?})。'
}

function recordConclusion(record, conclusion) {
  record.conclusion = { ...conclusion, affected: [...record.affected] }
  record.answer = conclusion
  delete record.rejectionReason
  delete record.rejectedAt
}

function rejectRecord(record, reason, nowIso, observedReply = null) {
  const changed = record.status !== 'rejected' || record.rejectionReason !== reason
    || JSON.stringify(record.observedReply ?? null) !== JSON.stringify(observedReply)
  record.status = 'rejected'
  record.rejectionReason = reason
  record.rejectedAt = record.rejectedAt ?? nowIso
  if (observedReply) record.observedReply = observedReply
  delete record.conclusion
  delete record.answer
  delete record.source
  delete record.alternativeState
  return changed
}

function isCompletedDelivery(issue) {
  return issue?.state === 'CLOSED' && issue?.stateReason === 'COMPLETED'
}

/**
 * Coordinate after prerequisite cancellation. X is never reopened or treated as
 * completed, Y and unrelated items keep their scope/ownership, current owners are
 * consulted through real consult delivery, and only affected Y keys re-evaluate.
 */
export async function executeCancellationCoordination({
  listSpaces: listRegisteredSpaces, stateDir = null, workspaceRegistry, intakeStore, consult, agent, reference,
  requestId = null, resolution = null, canAct = () => true, executionStore = null,
  readIssue, refreshPlan = refreshPlanDependencies, env = process.env, ghPath = 'gh', exec = null,
  cache = new Map(), now = new Date(),
}) {
  const ref = refOfKey(reference)
  const rootRecord = intakeStore.getTakeover(ref)
  if (!rootRecord) throw new IssueIntakeError('ISSUE_NOT_TAKEN_OVER', '该工单尚未被 Hive 接管，无法协调前置取消。')
  const listSpaces = stateDir
    ? () => JSON.parse(fs.readFileSync(path.join(stateDir, 'spaces.json'), 'utf8')).spaces
    : listRegisteredSpaces
  const spaces = listSpaces() ?? []
  const space = spaces.find(candidate => candidate.id === rootRecord.spaceId)
  if (!space) throw new IssueIntakeError('SPACE_NOT_FOUND', '接管来源空间不存在或已解除绑定。')
  if (spaceLifecycleOf(space) !== 'active') throw new IssueIntakeError('SPACE_LIFECYCLE_INACTIVE', '空间处于暂停或归档状态，拒绝前置取消协调写入。')
  const rootRepo = allSpaceRepos(space).find(candidate => repositoryKey(candidate) === rootRecord.repoKey || candidate.workspaceId === rootRecord.workspaceId)
  const checkCurrent = dependencyGuard({ listSpaces, workspaceRegistry, intakeStore, agent, ref, rootRecord, canAct })
  checkCurrent()
  if (!rootRecord.plan) throw new IssueIntakeError('PLAN_NOT_FOUND', '该接管记录没有可核实的迭代计划。')

  const sessionId = agent.session.id
  const nowIso = isoOf(now)
  const originalPlan = structuredClone(rootRecord.plan)
  let nextPlan = structuredClone(originalPlan)
  const originalRecords = Array.isArray(originalPlan.cancellationCoordinations) ? originalPlan.cancellationCoordinations : []
  const records = originalRecords.map(entry => structuredClone(entry))
  const findRecord = request => records.find(entry => entry.requestId === request)
  let changed = false

  // 1. Discover cancelled prerequisites referenced by surviving non-root items.
  const byKey = new Map(nextPlan.items.map(item => [item.key, item]))
  const candidateDepKeys = new Set()
  for (const item of nextPlan.items) {
    if (!item?.key || item.included === false || item.cancelled === true || item.role === 'root') continue
    for (const dep of item.dependencies ?? []) candidateDepKeys.add(dep)
    for (const detail of item.dependencyDetails ?? []) if (detail?.key) candidateDepKeys.add(detail.key)
  }
  const cancellations = new Map()
  const readOpts = targetRef => {
    const bound = allSpaceRepos(space).find(candidate => repositoryKey(candidate) === targetRef.repoKey)
    return { ref: targetRef, repoPath: bound?.workspacePath ?? rootRepo?.workspacePath, originUrl: bound?.remote?.url ?? null, env, ghPath, ...(exec ? { exec } : {}) }
  }
  for (const depKey of [...candidateDepKeys].sort()) {
    let normalized
    try { normalized = refOfKey(depKey) } catch { continue }
    const planItem = byKey.get(normalized.key)
    let issue = null
    try { issue = await readIssue(readOpts(normalized)) } catch { issue = null }
    const scopeCancelled = planItem?.cancelled === true
    const closedUncompleted = issue?.state === 'CLOSED' && issue?.stateReason !== 'COMPLETED'
    if (!scopeCancelled && !closedUncompleted) continue
    cancellations.set(normalized.key, {
      state: issue?.state ?? planItem?.state ?? 'CLOSED',
      stateReason: issue?.stateReason ?? (scopeCancelled ? 'SCOPE_CANCELLED' : null),
      closedAt: issue?.closedAt ?? null,
      contentDigest: issue?.contentDigest ?? null,
      scopeCancelled,
      reason: scopeCancelled ? '计划内该前置任务被取消（保持取消）' : (issue?.stateReason === 'NOT_PLANNED' ? '前置被维护者取消（NOT_PLANNED），保持取消不恢复' : '前置非完成关闭（' + (issue?.stateReason ?? '原因未标明') + '），不把关闭当完成'),
    })
  }

  // 2. Group dependents and create/merge coordination records.
  const nonRootItems = nextPlan.items.filter(item => item?.role !== 'root' && item.key !== ref.key)
  const groups = collectCancellationGroups({ plan: { ...nextPlan, items: nonRootItems }, cancellations })
  const currentIds = new Set()
  for (const group of groups) {
    if (group.dependentKeys.length === 0) continue
    const groupItems = group.dependentKeys.map(key => byKey.get(key)).filter(Boolean)
    const repoKeys = [...new Set(groupItems.map(item => item.repoKey))]
    const target = repoKeys.length === 1
      ? currentRepoOwnerTarget(space, repoKeys[0])
      : { role: 'space-manager', repoKey: repositoryKey(space.coordinationRepo ?? space.repo ?? {}), workspaceId: (space.coordinationRepo ?? space.repo)?.workspaceId ?? null }
    const cancellation = group.cancellation
    const fingerprint = cancellationFingerprint({ dependencyKey: group.dependencyKey, cancellation })
    const id = 'cancel-coord-' + fingerprint.slice(0, 24)
    currentIds.add(id)
    let record = findRecord(id)
    const initialStatus = target.role === 'space-manager' ? 'manager-action' : 'pending'
    if (!record) {
      record = {
        requestId: id, kind: 'cancellation', fingerprint,
        dependencyKey: group.dependencyKey, observed: structuredClone(cancellation), cancellation: structuredClone(cancellation),
        target: structuredClone(target), dependentKeys: [...group.dependentKeys], affected: [...group.affected],
        basis: cancellation.reason, status: initialStatus,
        question: target.role === 'repo-owner' ? buildCancellationOwnerQuestion({ ...group, cancellation, requestId: id, target }, ref.key) : null,
        managerAction: target.role === 'space-manager' ? { owner: 'space-manager', instruction: managerActionInstruction({ ...group, requestId: id, dependentKeys: group.dependentKeys }, ref.key), sessionId } : null,
        notifications: [], arrangements: [], duplicateExecutionAvoided: [],
        createdAt: nowIso, updatedAt: nowIso,
      }
      records.push(record)
      changed = true
    } else {
      if (JSON.stringify(record.dependentKeys ?? []) !== JSON.stringify(group.dependentKeys)) {
        record.dependentKeys = [...group.dependentKeys]
        changed = true
      }
      if (JSON.stringify(record.affected ?? []) !== JSON.stringify(group.affected)) {
        record.affected = [...group.affected]
        changed = true
      }
      record.cancellation = structuredClone(cancellation)
      record.observed = structuredClone(cancellation)
      if (target.role === 'repo-owner') {
        const question = buildCancellationOwnerQuestion({ ...group, cancellation, requestId: id, target }, ref.key)
        const targetChanged = record.target?.role !== 'repo-owner' || record.target?.ownerId !== target.ownerId || (record.target?.ownerSessionId ?? null) !== (target.ownerSessionId ?? null)
        const questionChanged = record.question !== question
        if (targetChanged || questionChanged || record.target?.workspaceId !== target.workspaceId) {
          const priorDelivered = record.delivery?.delivered === true || record.status === 'rejected' || Boolean(record.activeConsultId)
          record.target = structuredClone(target)
          record.question = question
          if (record.status !== 'verified') {
            record.status = 'pending'
            delete record.rejectionReason
            delete record.rejectedAt
            delete record.observedReply
            if (targetChanged || (questionChanged && priorDelivered) || (record.activeConsultId && targetChanged)) {
              record.activeConsultId = 'cancel-verify-' + shortHash(record.requestId + ':' + (target.ownerId ?? '') + ':' + (target.ownerSessionId ?? '') + ':' + shortHash(question))
            } else if (!record.activeConsultId) {
              record.activeConsultId = record.requestId
            }
            if (targetChanged) delete record.delivery
          }
          changed = true
        }
      } else {
        const instruction = managerActionInstruction({ ...group, requestId: id, dependentKeys: group.dependentKeys }, ref.key)
        if (record.target?.role !== 'space-manager' || record.managerAction?.instruction !== instruction) {
          record.target = structuredClone(target)
          record.question = null
          record.managerAction = { owner: 'space-manager', instruction, sessionId }
          if (record.status !== 'verified') record.status = 'manager-action'
          changed = true
        }
      }
    }
  }

  // Records for cancellations no longer observable stay in history but do not re-release.
  const activeGroupIds = new Set(currentIds)

  // 3. Manager resolution submission (only manager-targeted requests).
  if (resolution !== null && resolution !== undefined) {
    if (typeof requestId !== 'string' || !requestId.trim()) throw new IssueIntakeError('CANCELLATION_REQUEST_REQUIRED', '提交主管核实结论必须给出 requestId。')
    const target = findRecord(requestId)
    if (!target) throw new IssueIntakeError('CANCELLATION_NOT_FOUND', '找不到对应的取消协调请求 ' + requestId + '。')
    if (target.target?.role !== 'space-manager') throw new IssueIntakeError('CANCELLATION_FORBIDDEN', '该核实由相关仓现任负责人答复，主管不能代答。')
    if (typeof resolution !== 'object' || Array.isArray(resolution)) throw new IssueIntakeError('INVALID_CANCELLATION_RESOLUTION', 'resolution 必须是对象。')
    const validated = validateCancellationPayload({ payload: { ...resolution, requestId: target.requestId }, requestId: target.requestId, allowedAffected: target.affected })
    if (!validated.valid) {
      if (rejectRecord(target, validated.reason, nowIso)) changed = true
    } else {
      const before = JSON.stringify({ conclusion: target.conclusion ?? null, status: target.status })
      recordConclusion(target, validated.value)
      target.status = 'verified'
      target.source = { role: 'space-manager', spaceId: space.id, sessionId, recordedAt: target.source?.recordedAt ?? nowIso }
      target.verifiedAt = target.verifiedAt ?? nowIso
      if (before !== JSON.stringify({ conclusion: target.conclusion, status: target.status })) changed = true
    }
  }

  // 4. Deliver repo-owner verification consults and collect genuine routed replies.
  const ownerRecords = records.filter(record => currentIds.has(record.requestId) && record.target?.role === 'repo-owner')
  let consultStatus = null
  if (ownerRecords.length > 0 && consult) {
    for (const record of ownerRecords) {
      const activeConsultId = record.activeConsultId ?? record.requestId
      const deliveredToCurrent = record.delivery?.delivered === true
        && (record.delivery.consultId ?? record.requestId) === activeConsultId
        && record.delivery.ownerId === record.target.ownerId
        && (record.delivery.ownerSessionId ?? null) === (record.target.ownerSessionId ?? null)
      if (deliveredToCurrent) continue
      checkCurrent()
      try {
        const result = await consult.submitConsultation({
          spaceId: space.id,
          repository: record.target.workspaceId ?? record.target.repoKey,
          consultId: activeConsultId,
          fromSessionId: sessionId,
          fromLabel: '空间主管',
          ticket: record.dependentKeys[0] ?? ref.key,
          coordinator: true,
          question: record.question,
        })
        const priorDelivery = record.delivery ?? null
        const nextDelivery = {
          consultId: result.consultId ?? activeConsultId,
          ownerId: result.ownerId ?? record.target.ownerId,
          ownerSessionId: result.ownerSessionId ?? record.target.ownerSessionId ?? null,
          delivered: result.delivered === true,
          status: result.status ?? null,
        }
        if (!priorDelivery || Object.keys(nextDelivery).some(key => priorDelivery[key] !== nextDelivery[key])) {
          record.delivery = { ...nextDelivery, observedAt: priorDelivery?.observedAt ?? nowIso }
          changed = true
        }
        if (record.status === 'pending') {
          record.status = result.delivered === true ? 'pending' : 'pending-delivery'
        }
        record.notifications = Array.isArray(record.notifications) ? record.notifications : []
        for (const dependentKey of record.dependentKeys) {
          if (record.notifications.some(entry => entry.dependentKey === dependentKey && entry.delivered === true && entry.ownerId === nextDelivery.ownerId && (entry.ownerSessionId ?? null) === (nextDelivery.ownerSessionId ?? null))) continue
          record.notifications.push({
            dependentKey, consultId: activeConsultId, ownerId: nextDelivery.ownerId, ownerSessionId: nextDelivery.ownerSessionId,
            delivered: nextDelivery.delivered, at: nowIso,
          })
          changed = true
        }
        delete record.deliveryError
      } catch (error) {
        if (record.deliveryError !== String(error?.message ?? error)) {
          record.deliveryError = String(error?.message ?? error)
          record.status = record.status === 'verified' ? record.status : 'delivery-failed'
          changed = true
        }
      }
    }
    try { consultStatus = consult.getStatus(space.id) } catch { consultStatus = null }
  }
  for (const record of ownerRecords) {
    if (!consultStatus) continue
    const activeConsultId = record.activeConsultId ?? record.requestId
    const allowedConsultIds = new Set([activeConsultId, record.requestId])
    const consultById = new Map((consultStatus.consults ?? []).filter(entry => allowedConsultIds.has(entry.consultId)).map(entry => [entry.consultId, entry]))
    const replies = (consultStatus.replies ?? []).filter(entry => allowedConsultIds.has(entry.consultId))
    if (replies.length === 0) continue
    const ordered = [...replies].sort((a, b) => {
      const at = Date.parse(a.observedAt ?? ''), bt = Date.parse(b.observedAt ?? '')
      if (Number.isFinite(at) && Number.isFinite(bt) && at !== bt) return bt - at
      return replies.indexOf(b) - replies.indexOf(a)
    })
    const currentTarget = record.status === 'verified' ? record.target : currentRepoOwnerTarget(space, record.target.repoKey)
    let checked = null, usedReply = null
    for (const reply of ordered) {
      const candidate = verifyCancellationOwnerReply({ request: { ...record, activeConsultId: reply.consultId }, consult: consultById.get(reply.consultId) ?? null, reply, mainSessionId: sessionId, currentTarget })
      if (candidate.valid) { checked = candidate; usedReply = reply; break }
      if (!checked) { checked = candidate; usedReply = reply }
    }
    if (checked?.valid) {
      const conclusion = { ...checked.answer, affected: [...record.affected] }
      const unchanged = record.status === 'verified' && record.replyId === (usedReply.replyId ?? null) && JSON.stringify(record.conclusion) === JSON.stringify(conclusion)
      if (!unchanged) {
        recordConclusion(record, checked.answer)
        record.status = 'verified'
        record.source = { ...checked.source, observedAt: usedReply.observedAt ?? nowIso, verifiedAt: nowIso }
        record.verifiedAt = nowIso
        record.replyId = usedReply.replyId ?? null
        record.duplicateExecutionAvoided = record.duplicateExecutionAvoided ?? []
        changed = true
      }
    } else if (checked) {
      const observedReply = { replyId: usedReply?.replyId ?? null, fromSessionId: usedReply?.fromSessionId ?? null, toSessionId: usedReply?.toSessionId ?? null, routed: usedReply?.routed === true }
      const same = record.status === 'rejected' && record.rejectionReason === checked.reason && JSON.stringify(record.observedReply ?? null) === JSON.stringify(observedReply)
      if (!same) { rejectRecord(record, checked.reason, nowIso, observedReply); changed = true }
    }
  }

  // 5. Manager-targeted records proactively notify each affected dependent's current repo owner.
  const managerRecords = records.filter(record => currentIds.has(record.requestId) && record.target?.role === 'space-manager')
  for (const record of managerRecords) {
    record.notifications = Array.isArray(record.notifications) ? record.notifications : []
    for (const dependentKey of record.dependentKeys) {
      const item = byKey.get(dependentKey)
      const noticeTarget = currentRepoOwnerTarget(space, item?.repoKey)
      if (record.notifications.some(entry => entry.dependentKey === dependentKey && entry.delivered === true && entry.ownerId === noticeTarget.ownerId && (entry.ownerSessionId ?? null) === (noticeTarget.ownerSessionId ?? null))) continue
      const noticeId = 'cancel-notice-' + shortHash(record.requestId + ':' + dependentKey + ':' + (noticeTarget.ownerId ?? '') + ':' + (noticeTarget.ownerSessionId ?? ''))
      if (noticeTarget.role !== 'repo-owner' || !consult) {
        record.notifications.push({ dependentKey, consultId: noticeId, delivered: false, ownerId: null, error: '无绑定仓负责人', at: nowIso })
        changed = true
        continue
      }
      checkCurrent()
      try {
        const result = await consult.submitConsultation({
          spaceId: space.id, repository: noticeTarget.workspaceId ?? noticeTarget.repoKey, consultId: noticeId,
          fromSessionId: sessionId, fromLabel: '空间主管', ticket: dependentKey, coordinator: true,
          question: buildCancellationNoticeQuestion({ requestId: record.requestId, dependencyKey: record.dependencyKey, dependentKey, cancellation: record.cancellation }),
        })
        record.notifications.push({
          dependentKey, consultId: noticeId, ownerId: result.ownerId ?? noticeTarget.ownerId,
          ownerSessionId: result.ownerSessionId ?? noticeTarget.ownerSessionId ?? null, delivered: result.delivered === true, at: nowIso,
        })
        changed = true
      } catch (error) {
        record.notifications.push({ dependentKey, consultId: noticeId, delivered: false, ownerId: noticeTarget.ownerId, error: String(error?.message ?? error), at: nowIso })
        changed = true
      }
    }
  }

  // 6. Evaluate verified conclusions (delivered-reusable / partial-usable / alternative / new-work).
  const verifiedRecords = records.filter(record => record.status === 'verified' && record.conclusion)
  const conditionSatisfiedByRecord = new Map()
  const substitutionByRecord = new Map()
  const coveredByRecord = new Map()
  const targetCache = new Map()
  const readTargetIssue = async key => {
    if (!targetCache.has(key)) {
      try { targetCache.set(key, await readIssue(readOpts(refOfKey(key)))) }
      catch { targetCache.set(key, null) }
    }
    return targetCache.get(key)
  }
  for (const record of verifiedRecords) {
    const conclusion = record.conclusion
    const allowed = new Set(record.affected ?? record.dependentKeys)
    const covered = Array.isArray(conclusion.requestedAffectedKeys)
      ? conclusion.requestedAffectedKeys.filter(key => allowed.has(key))
      : [...record.affected]
    coveredByRecord.set(record.requestId, covered)
    if (conclusion.affected?.join('\n') !== covered.join('\n')) {
      record.conclusion = { ...conclusion, affected: [...covered] }
      changed = true
    }
    const conclusionDigest = shortHash(JSON.stringify({ ...conclusion, affected: [...covered] }))
    substitutionByRecord.set(record.requestId, conclusionDigest)

    if (conclusion.outcome === 'delivered-reusable' || (conclusion.outcome === 'partial-usable' && conclusion.satisfiesDependency === true)) {
      conditionSatisfiedByRecord.set(record.requestId, true)
      if (record.alternativeState !== undefined) { delete record.alternativeState; changed = true }
      continue
    }

    if (conclusion.outcome === 'alternative') {
      const altKey = conclusion.alternative.dependencyKey
      const altIssue = await readTargetIssue(altKey)
      const satisfied = isCompletedDelivery(altIssue)
      const prior = record.alternativeState ?? null
      const nextAltState = {
        dependencyKey: altKey, satisfied,
        conditions: conclusion.alternative.conditions ?? null,
        reason: satisfied ? '替代实现已完成交付（CLOSED/COMPLETED）' : '替代实现尚未完成（' + (altIssue?.stateReason ?? altIssue?.state ?? '读取失败或状态未确认') + '），受影响项继续等待',
        evidence: [...conclusion.evidence], checkedAt: prior?.satisfied === satisfied && prior?.stateReason === (altIssue?.stateReason ?? null) ? prior.checkedAt : nowIso,
      }
      nextAltState.stateReason = altIssue?.stateReason ?? null
      if (JSON.stringify(prior) !== JSON.stringify(nextAltState)) { record.alternativeState = nextAltState; changed = true }
      conditionSatisfiedByRecord.set(record.requestId, satisfied)
      continue
    }

    // partial-usable (satisfiesDependency !== true) or new-work requiring remaining work.
    if (conclusion.inScope === false) {
      conditionSatisfiedByRecord.set(record.requestId, false)
      const decisionId = 'cancel-user-' + shortHash(record.requestId + ':' + conclusionDigest)
      if (record.status !== 'awaiting-user' || record.userDecision?.decisionId !== decisionId) {
        record.status = 'awaiting-user'
        record.userDecision = {
          decisionId, reason: conclusion.reason, tradeoff: conclusion.tradeoff,
          remainingWork: [...conclusion.remainingWork], affected: [...covered], evidence: [...conclusion.evidence],
          requestedAt: nowIso, note: '该剩余工作超出原交办授权，交用户确认；未确认前不自动派单、不扩展计划范围。',
        }
        changed = true
      }
      continue
    }
    if (record.status === 'awaiting-user') { record.status = 'verified'; delete record.userDecision; changed = true }

    // Pick an existing authorized plan task to carry the remaining work (never create scope).
    let targetItem = null
    if (conclusion.targetKey) {
      let normalizedTarget
      try { normalizedTarget = normalizeCancellationIssueKey(conclusion.targetKey) } catch { normalizedTarget = null }
      targetItem = normalizedTarget ? byKey.get(normalizedTarget) : null
    }
    if (!targetItem || targetItem.included === false || targetItem.cancelled === true || targetItem.key === record.dependencyKey || targetItem.role === 'root') {
      conditionSatisfiedByRecord.set(record.requestId, false)
      const decisionId = 'cancel-user-' + shortHash(record.requestId + ':target:' + conclusionDigest)
      if (record.status !== 'awaiting-user' || record.userDecision?.decisionId !== decisionId) {
        record.status = 'awaiting-user'
        record.userDecision = {
          decisionId, reason: '指定承接任务不在原授权计划内或已取消，交用户确认：' + conclusion.reason,
          remainingWork: [...conclusion.remainingWork], affected: [...covered], evidence: [...conclusion.evidence], requestedAt: nowIso,
        }
        changed = true
      }
      continue
    }
    record.arrangements = Array.isArray(record.arrangements) ? record.arrangements : []
    const arrangementId = 'cancel-arrange-' + shortHash(record.requestId + ':' + targetItem.key)
    let arrangement = record.arrangements.find(entry => entry.arrangementId === arrangementId) ?? null
    if (!arrangement) {
      arrangement = {
        arrangementId, requestId: record.requestId, targetKey: targetItem.key, dependentKeys: [...covered],
        remainingWork: [...conclusion.remainingWork], usableResults: [...(conclusion.usableResults ?? [])],
        mode: conclusion.outcome === 'partial-usable' ? 'partial' : 'new-work',
        reason: conclusion.reason, status: 'pending-delivery', delivered: false, scopeExpanded: false, at: nowIso,
      }
      record.arrangements.push(arrangement)
      changed = true
    }
    if (arrangement.delivered !== true && consult) {
      const targetOwner = currentRepoOwnerTarget(space, targetItem.repoKey)
      checkCurrent()
      try {
        const result = await consult.submitConsultation({
          spaceId: space.id, repository: targetOwner.workspaceId ?? targetOwner.repoKey, consultId: arrangementId,
          fromSessionId: sessionId, fromLabel: '空间主管', ticket: targetItem.key, coordinator: true,
          question: buildArrangementQuestion({ coordination: { ...record, conclusion }, targetKey: targetItem.key, remainingWork: conclusion.remainingWork, arrangementId }),
        })
        arrangement.ownerId = result.ownerId ?? targetOwner.ownerId
        arrangement.ownerSessionId = result.ownerSessionId ?? targetOwner.ownerSessionId ?? null
        arrangement.delivered = result.delivered === true
        arrangement.status = result.delivered === true ? 'arranged' : 'pending-delivery'
        changed = true
      } catch (error) {
        arrangement.deliveryError = String(error?.message ?? error)
        changed = true
      }
    }
    const targetIssue = await readTargetIssue(targetItem.key)
    const targetCompleted = isCompletedDelivery(targetIssue)
    conditionSatisfiedByRecord.set(record.requestId, targetCompleted)
    if (arrangement.completionObserved !== targetCompleted) {
      arrangement.completionObserved = targetCompleted
      arrangement.targetState = targetIssue?.state ?? null
      arrangement.targetStateReason = targetIssue?.stateReason ?? null
      changed = true
    }
  }
  for (const record of records) {
    if (record.status === 'awaiting-user' && !record.userDecision) { record.status = 'verified'; changed = true }
  }

  // 7. Reconcile per-(yKey, dependencyKey) releases and substitutions.
  // Only direct dependentKeys have X's closure substituted; transitive affected items are
  // recorded on record.affected and stay protected by their own dependency edges.
  const releaseModeFor = record => {
    const outcome = record.conclusion.outcome
    if (outcome === 'delivered-reusable') return 'reuse'
    if (outcome === 'partial-usable') return 'partial'
    if (outcome === 'alternative') return 'alternative'
    return 'new-work'
  }
  const cancellationFpOf = record => cancellationFingerprint({ dependencyKey: record.dependencyKey, cancellation: record.cancellation })
  const holdBlockerFor = record => {
    const reason = record.status === 'awaiting-user'
      ? '超范围剩余工作待用户确认'
      : record.status === 'rejected'
        ? '负责人答复未通过校验，待有效核实'
        : record.status === 'verified' ? '替代/剩余工作条件尚未满足' : '等待现任负责人/主管核实取消影响'
    return HOLD_PREFIX + '前置 ' + record.dependencyKey + ' ' + reason + '（' + record.requestId + '）'
  }

  const otherVerifications = (Array.isArray(nextPlan.dependencyVerifications) ? nextPlan.dependencyVerifications : []).filter(entry => !entry?.cancellationRequestId)
  const priorReleases = (Array.isArray(originalPlan.dependencyVerifications) ? originalPlan.dependencyVerifications : []).filter(entry => entry?.cancellationRequestId)

  // Hold entries exist for every affected direct Y whose pair is not yet satisfied,
  // independent of whether another prerequisite on the same Y has already been satisfied.
  const holdEntriesByY = new Map()
  for (const record of records) {
    if (!currentIds.has(record.requestId)) continue
    const coveredSet = new Set(coveredByRecord.get(record.requestId) ?? record.affected ?? record.dependentKeys)
    for (const yKey of record.dependentKeys ?? []) {
      const isSatisfiedPair = coveredSet.has(yKey) && record.status === 'verified' && conditionSatisfiedByRecord.get(record.requestId) === true
      if (isSatisfiedPair) continue
      const blocker = coveredSet.has(yKey)
        ? holdBlockerFor(record)
        : HOLD_PREFIX + '前置 ' + record.dependencyKey + ' 未在本次核实结论覆盖范围（' + record.requestId + '）'
      if (!holdEntriesByY.has(yKey)) holdEntriesByY.set(yKey, [])
      holdEntriesByY.get(yKey).push({ record, blocker })
    }
  }

  const satisfiedPairsByY = new Map()
  for (const record of verifiedRecords) {
    if (!currentIds.has(record.requestId) || conditionSatisfiedByRecord.get(record.requestId) !== true) continue
    const coveredSet = new Set(coveredByRecord.get(record.requestId) ?? [])
    for (const yKey of record.dependentKeys ?? []) {
      if (!coveredSet.has(yKey)) continue
      if (!satisfiedPairsByY.has(yKey)) satisfiedPairsByY.set(yKey, [])
      satisfiedPairsByY.get(yKey).push({
        record, dependencyKey: record.dependencyKey, conclusionDigest: substitutionByRecord.get(record.requestId),
        cancellationFp: cancellationFpOf(record), mode: releaseModeFor(record),
      })
    }
  }

  const pairBaseApplied = (item, pair) => {
    const sub = (item?.cancellationSubstitutions ?? []).find(s => s.dependencyKey === pair.dependencyKey)
    return Boolean(sub && sub.requestId === pair.record.requestId && sub.conclusionDigest === pair.conclusionDigest && sub.cancellationFingerprint === pair.cancellationFp)
  }
  const initialRefreshKeys = [...satisfiedPairsByY.keys()].filter(yKey => {
    const item = byKey.get(yKey)
    if (!item || item.included === false || item.cancelled === true || item.role === 'root') return false
    if (satisfiedPairsByY.get(yKey).some(pair => !pairBaseApplied(item, pair))) return true
    return (item.dependencyBlockers ?? []).some(b => typeof b === 'string' && b.startsWith(HOLD_PREFIX))
  })
  if (initialRefreshKeys.length > 0) {
    const refreshed = await refreshPlan({ space, plan: nextPlan, only: initialRefreshKeys, readIssue, env, ghPath, exec, cache, now })
    nextPlan = refreshed.plan
    nextPlan.dependencyVerifications = Array.isArray(originalPlan.dependencyVerifications) ? structuredClone(originalPlan.dependencyVerifications) : []
  }

  const currentByKey = new Map(nextPlan.items.map(item => [item.key, item]))
  const desiredReleaseEntries = []
  const pairInfoByY = new Map()
  const toRefresh = new Set()
  for (const [yKey, pairs] of satisfiedPairsByY) {
    for (const pair of pairs) {
      const yItem = currentByKey.get(yKey)
      if (!yItem || yItem.included === false || yItem.cancelled === true || yItem.key === pair.dependencyKey || yItem.role === 'root') continue
      const detail = (yItem.dependencyDetails ?? []).find(d => d.key === pair.dependencyKey)
      const closureFp = detail?.closure ? closureFingerprint({ dependencyKey: pair.dependencyKey, closure: detail.closure }) : null
      const fingerprint = closureFp ?? pair.cancellationFp
      const priorRelease = priorReleases.find(e => e.dependentKey === yKey && e.cancellationRequestId === pair.record.requestId && e.fingerprint === fingerprint && e.conclusionDigest === pair.conclusionDigest)
      if (closureFp) {
        desiredReleaseEntries.push(priorRelease ?? {
          requestId: 'cancel-release-' + shortHash(pair.record.requestId + ':' + yKey),
          kind: 'closure', cancellationRequestId: pair.record.requestId, conclusionDigest: pair.conclusionDigest,
          dependentKey: yKey, dependencyKey: pair.dependencyKey, fingerprint,
          status: 'verified',
          answer: { outcome: 'satisfied', reason: '前置取消协调结论满足：' + pair.record.conclusion.reason, existingResults: pair.record.conclusion.evidence },
          source: pair.record.source ?? { role: 'space-manager', sessionId, verifiedAt: nowIso },
          verifiedAt: pair.record.verifiedAt ?? nowIso,
        })
      }
      const priorSub = (yItem.cancellationSubstitutions ?? []).find(s => s.dependencyKey === pair.dependencyKey)
      const stillHeldByThis = (yItem.dependencyBlockers ?? []).some(b => typeof b === 'string' && b.startsWith(HOLD_PREFIX) && b.includes(pair.record.requestId))
      const alreadyApplied = pairBaseApplied(yItem, pair) && !stillHeldByThis
        && (closureFp ? (priorSub?.closureFingerprint === closureFp && Boolean(priorRelease)) : !priorSub?.closureFingerprint)
      if (!pairInfoByY.has(yKey)) pairInfoByY.set(yKey, [])
      pairInfoByY.get(yKey).push({ ...pair, fingerprint, closureFp, alreadyApplied })
      if (!alreadyApplied) toRefresh.add(yKey)
    }
  }

  const nextVerifications = [...otherVerifications, ...desiredReleaseEntries]
  const verificationsChanged = JSON.stringify(nextVerifications) !== JSON.stringify(originalPlan.dependencyVerifications ?? [])
  if (verificationsChanged) { nextPlan.dependencyVerifications = nextVerifications; changed = true }

  for (const priorEntry of priorReleases) {
    if (!nextVerifications.some(entry => entry.dependentKey === priorEntry.dependentKey && entry.cancellationRequestId === priorEntry.cancellationRequestId && entry.fingerprint === priorEntry.fingerprint)) {
      if (currentByKey.has(priorEntry.dependentKey)) toRefresh.add(priorEntry.dependentKey)
    }
  }
  if (toRefresh.size > 0) {
    const refreshed = await refreshPlan({ space, plan: nextPlan, only: [...toRefresh], readIssue, env, ghPath, exec, cache, now })
    nextPlan = refreshed.plan
    nextPlan.dependencyVerifications = nextVerifications
    changed = true
  }

  // 8. Record per-(yKey, dependencyKey) substitutions, apply remaining holds, and resume only fully unblocked Y.
  const resumed = [], alreadyActive = [], reprocessed = []
  const finalByKey = new Map(nextPlan.items.map(item => [item.key, item]))
  const originalByKey = new Map(originalPlan.items.map(item => [item.key, item]))
  const relevantYKeys = new Set([...pairInfoByY.keys(), ...holdEntriesByY.keys()])
  for (const yKey of relevantYKeys) {
    const yItem = finalByKey.get(yKey)
    if (!yItem || yItem.included === false || yItem.cancelled === true || yItem.role === 'root') continue
    const pairs = [...(pairInfoByY.get(yKey) ?? [])].sort((a, b) => a.dependencyKey.localeCompare(b.dependencyKey))
    const releasedDepKeys = new Set(pairs.map(pair => pair.dependencyKey))
    const releasedBlockers = new Set()
    for (const detail of yItem.dependencyDetails ?? []) {
      if (releasedDepKeys.has(detail.key)) for (const blocker of detail.blockers ?? []) releasedBlockers.add(blocker)
    }

    const substitutions = pairs.map(pair => {
      const prior = (yItem.cancellationSubstitutions ?? []).find(s => s.dependencyKey === pair.dependencyKey && s.requestId === pair.record.requestId)
      const conclusion = pair.record.conclusion
      return {
        requestId: pair.record.requestId, dependencyKey: pair.dependencyKey, mode: pair.mode,
        conclusionOutcome: conclusion.outcome, conclusionDigest: pair.conclusionDigest,
        fingerprint: pair.fingerprint, cancellationFingerprint: pair.cancellationFp,
        ...(pair.closureFp ? { closureFingerprint: pair.closureFp } : {}),
        reason: conclusion.reason, tradeoff: conclusion.tradeoff, evidence: [...conclusion.evidence],
        ...(conclusion.targetKey ? { targetKey: refOfKey(conclusion.targetKey).key } : {}),
        ...(conclusion.alternative ? { targetKey: conclusion.alternative.dependencyKey } : {}),
        recordedAt: prior?.recordedAt ?? nowIso,
      }
    })
    if (JSON.stringify(yItem.cancellationSubstitutions ?? []) !== JSON.stringify(substitutions)) {
      if (substitutions.length > 0) yItem.cancellationSubstitutions = substitutions
      else delete yItem.cancellationSubstitutions
      changed = true
    }

    const base = (yItem.baseBlockers ?? []).filter(entry => typeof entry !== 'string' || !entry.startsWith(HOLD_PREFIX))
    const depOnly = stripHoldBlockers(yItem.dependencyBlockers ?? []).filter(entry => !base.includes(entry) && !releasedBlockers.has(entry))
    const holdBlockers = [...new Set((holdEntriesByY.get(yKey) ?? []).map(entry => entry.blocker))]
    const finalDep = [...new Set([...depOnly, ...holdBlockers])]
    const finalReadiness = [...new Set([...base, ...finalDep])]
    const ready = finalReadiness.length === 0
    const executableScope = yItem.summary === true || yItem.role === 'summary' ? 'summary' : ready ? 'ready' : 'takeover-blocked'
    const queue = { ...(yItem.queue ?? {}), ready, readyAt: ready ? (yItem.queue?.ready === true && yItem.queue?.readyAt ? yItem.queue.readyAt : nowIso) : null }
    if (JSON.stringify(yItem.dependencyBlockers ?? []) !== JSON.stringify(finalDep)
      || JSON.stringify(yItem.readiness?.blockers ?? []) !== JSON.stringify(finalReadiness)
      || yItem.readiness?.readyToStart !== ready || yItem.executableScope !== executableScope || yItem.queue?.ready !== ready || (yItem.queue?.readyAt ?? null) !== (queue.readyAt ?? null)) {
      yItem.dependencyBlockers = finalDep
      yItem.readiness = { ...(yItem.readiness ?? {}), blockers: finalReadiness, readyToStart: ready }
      yItem.missing = [...finalReadiness]
      yItem.executableScope = executableScope
      yItem.queue = queue
      changed = true
    }

    const originalItem = originalByKey.get(yKey)
    const becameUnblocked = ready && originalItem && (originalItem.queue?.ready !== true || (originalItem.dependencyBlockers ?? []).some(b => typeof b === 'string' && b.startsWith(HOLD_PREFIX)))
    if (becameUnblocked) {
      reprocessed.push(yKey)
      const execRecord = executionStore?.getByIssue ? executionStore.getByIssue(yItem.repoKey, yItem.number) : null
      if (isActiveExecution(execRecord)) {
        alreadyActive.push(yKey)
        for (const pair of pairs) {
          const avoided = pair.record.duplicateExecutionAvoided ?? []
          if (!avoided.includes(yKey)) { avoided.push(yKey); pair.record.duplicateExecutionAvoided = avoided; changed = true }
        }
      } else {
        resumed.push(yKey)
      }
    }
  }

  // Cancelled prerequisite X items: never ready, never reopened, never marked cancelled by GitHub closure.
  for (const group of groups) {
    if (group.dependentKeys.length === 0) continue
    const xItem = finalByKey.get(group.dependencyKey)
    if (!xItem || xItem.cancelled === true) continue // scope-cancelled items stay byte-identical
    const cancellation = group.cancellation
    const blocker = HOLD_PREFIX + cancellation.reason + '（' + (cancellation.stateReason ?? '前置取消') + '），不恢复、不当完成'
    const base = Array.isArray(xItem.baseBlockers) ? xItem.baseBlockers : []
    const nextBlockers = [...base, blocker]
    if (xItem.readiness?.readyToStart !== false || xItem.executableScope !== 'takeover-blocked' || xItem.queue?.ready !== false
      || JSON.stringify(xItem.readiness?.blockers ?? []) !== JSON.stringify(nextBlockers) || xItem.state !== cancellation.state || xItem.stateReason !== cancellation.stateReason) {
      xItem.state = cancellation.state
      xItem.stateReason = cancellation.stateReason
      xItem.readiness = { ...(xItem.readiness ?? {}), blockers: nextBlockers, readyToStart: false }
      xItem.missing = [...nextBlockers]
      xItem.executableScope = 'takeover-blocked'
      xItem.queue = { ...(xItem.queue ?? {}), ready: false, readyAt: null }
      changed = true
    }
  }

  // Attach current affected-dependency snapshots to returned/persisted coordination records.
  const latestByKey = new Map(nextPlan.items.map(item => [item.key, item]))
  for (const record of records) {
    record.affectedDependencies = (record.dependentKeys ?? []).map(key => latestByKey.get(key)).filter(Boolean).map(item => ({
      key: item.key, repoKey: item.repoKey, ready: item.queue?.ready === true, dependencyBlockers: [...(item.dependencyBlockers ?? [])],
    }))
  }
  nextPlan.cancellationCoordinations = records
  if (JSON.stringify(nextPlan) !== JSON.stringify(originalPlan)) changed = true

  const current = records.filter(record => currentIds.has(record.requestId))
  const allArrangements = current.flatMap(record => (record.arrangements ?? []).filter(arr => arr.status === 'arranged' || arr.delivered === true))
  const allNotifications = current.flatMap(record => (record.notifications ?? []).filter(notice => notice.delivered === true))
  const notified = allNotifications.filter(notice => {
    const before = originalRecords.find(r => r.requestId === (current.find(c => (c.notifications ?? []).some(n => n.consultId === notice.consultId && n.dependentKey === notice.dependentKey))?.requestId))
    return !before?.notifications?.some(n => n.consultId === notice.consultId && n.dependentKey === notice.dependentKey && n.delivered === true)
  })
  const userDecisions = current.filter(record => record.status === 'awaiting-user' && record.userDecision)
  const managerActions = current.filter(record => record.target?.role === 'space-manager' && record.status === 'manager-action')
    .map(record => ({ requestId: record.requestId, dependencyKey: record.dependencyKey, dependentKeys: [...record.dependentKeys], instruction: record.managerAction?.instruction ?? managerActionInstruction(record, ref.key) }))

  if (changed) {
    checkCurrent()
    intakeStore.refreshPlan({
      ref, sessionId, plan: nextPlan,
      summary: { cancellationCoordination: { current: current.length, verified: current.filter(r => r.status === 'verified').length, awaitingUser: userDecisions.length, resumed, reprocessed } },
    })
  }

  return {
    reference: ref.key, changed,
    coordinations: structuredClone(current),
    verifications: structuredClone(nextPlan.cancellationCoordinations),
    notifications: structuredClone(allNotifications), notified: structuredClone(notified),
    arrangements: structuredClone(allArrangements), userDecisions: structuredClone(userDecisions), managerActions,
    resumed: resumed.sort(), alreadyActive: alreadyActive.sort(), reprocessed: reprocessed.sort(),
    summary: {
      current: current.length, verified: current.filter(r => r.status === 'verified').length,
      pending: current.filter(r => !['verified', 'rejected', 'awaiting-user'].includes(r.status)).length,
      rejected: current.filter(r => r.status === 'rejected').length, awaitingUser: userDecisions.length,
    },
  }
}

export function renderCancellationCoordination(value) {
  if (!value || typeof value !== 'object') return '前置取消协调无可显示结果。'
  const lines = []
  const summary = value.summary ?? {}
  lines.push('前置取消协调 ' + (value.reference ?? '') + '：当前 ' + (summary.current ?? 0) + ' 项，已核实 ' + (summary.verified ?? 0) + ' 项，待核实 ' + (summary.pending ?? 0) + ' 项，待用户确认 ' + (summary.awaitingUser ?? 0) + ' 项，已拒绝 ' + (summary.rejected ?? 0) + ' 项。前置保持取消、不恢复，关闭不当完成。')
  for (const record of value.coordinations ?? []) {
    lines.push('• ' + record.status + ' · 前置 ' + record.dependencyKey + '（' + (record.cancellation?.stateReason ?? '取消') + '）· 受影响任务 ' + (record.dependentKeys ?? []).join('、') + ' · ' + record.requestId)
    if (record.conclusion) lines.push('  结论：' + record.conclusion.outcome + ' — ' + record.conclusion.reason + (record.conclusion.evidence?.length ? '；证据：' + record.conclusion.evidence.join('；') : ''))
    if (record.alternativeState) lines.push('  替代实现 ' + record.alternativeState.dependencyKey + '：' + (record.alternativeState.satisfied ? '条件已满足' : '条件未满足，继续等待'))
    for (const arrangement of record.arrangements ?? []) lines.push('  原授权内工作安排：' + arrangement.targetKey + ' · ' + arrangement.status + ' · ' + (arrangement.remainingWork ?? []).join('；'))
    if (record.userDecision) lines.push('  超范围交用户确认：' + record.userDecision.reason + ' · 剩余工作：' + record.userDecision.remainingWork.join('；'))
    if (record.rejectionReason) lines.push('  拒绝原因：' + record.rejectionReason)
    if (record.duplicateExecutionAvoided?.length) lines.push('  已在执行避免重复派单：' + record.duplicateExecutionAvoided.join('、'))
  }
  if (value.resumed?.length) lines.push('已仅恢复受影响项：' + value.resumed.join('、'))
  if (value.alreadyActive?.length) lines.push('执行中仅更新依赖证据未重复派单：' + value.alreadyActive.join('、'))
  for (const action of value.managerActions ?? []) lines.push('主管待办：' + action.instruction)
  return lines.join('\n')
}
