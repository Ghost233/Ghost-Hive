import { createHash } from 'node:crypto'
import { parseIssueReference, IssueIntakeError } from '../github-issue.js'
import {
  classifyVerificationNeeds,
  validateVerificationPayload,
  verifyOwnerReply,
} from '../artifact/dependency-verification.js'
import { dependencyGuard, dependencyInfo, evaluateStartConditions, refreshPlanDependencies, repoMatchesReference } from '../intake.js'
import { spaceLifecycleOf } from '../store.js'
import { allSpaceRepos } from '../multi-repo.js'

function sha(value) {
  return createHash('sha256').update(String(value ?? '')).digest('hex').slice(0, 12)
}
function ownerChoices(kind) {
  if (kind === 'closure') return 'satisfied（确认成果可满足原交付需求）| not-required（确认不构成阻塞）| not-satisfied（仍未满足）| cancelled（前置被取消）| abnormal-close（异常关闭）'
  return 'satisfied（已满足）| not-required（经核实不构成阻塞）| not-satisfied（尚未满足）'
}
function ownerQuestion(request, reference) {
  const outcomeList = ownerChoices(request.kind)
  const existing = request.kind === 'closure'
    ? '\n这是取消或异常关闭的核实：必须说明真实原因，并在 existingResults 中用非空字符串数组列出已查明的原因、已有成果和未完成的验收项；不能把关闭状态当作完成或没有成果的证据。'
    : ''
  return [
    '【Hive 关键依赖核实 ' + request.requestId + '】',
    '空间主管请求你作为独立单负责人核实工单 ' + reference + ' 当前项 ' + request.dependentKey + ' 的关键依赖/交付条件。',
    '类型：' + request.kind + '；前置/依赖：' + (request.dependencyKey ?? request.dependentKey),
    '待核实事实：' + request.basis,
    '受影响项：' + (request.affected ?? []).join('、'),
    '请核对原工单、真实仓库与已有证据后再答复。不要仅凭 OPEN/CLOSED 状态判断完成，也不要猜测未观察的产物。' + existing,
    '请在本咨询的答复正文中单独一行给出机器可读结论：',
    'HIVE-DEPENDENCY-VERIFY ' + JSON.stringify({ requestId: request.requestId, outcome: outcomeList, reason: '写明核实依据', ...(request.kind === 'closure' ? { existingResults: ['写明真实已有成果'] } : {}) }),
    '可选 outcome：' + outcomeList + '。reason 必填且写明依据；只有 satisfied 或 not-required 才可能解除受影响项的阻塞。',
  ].join('\n')
}
function managerInstruction(request, reference) {
  return '跨仓或主管核实请求 ' + request.requestId + '（' + request.kind + '）：' + request.basis
    + '。主管向相关仓库负责人核实后，在登记的主管主会话调用 hive_verify_dependency(reference="' + reference
    + '", requestId="' + request.requestId + '", resolution={outcome, reason, existingResults?})；独立单负责人核实请求不可由主管代答。'
}
function digestRecord(record) {
  return sha(JSON.stringify({ status: record.status, answer: record.answer ?? null, source: record.source ?? null, rejectionReason: record.rejectionReason ?? null, submittedResolution: record.submittedResolution ?? null, delivery: record.delivery ?? null }))
}

function normalizeManagerResolution(record, resolution, { space, sessionId, nowIso }) {
  const payload = { ...resolution, requestId: record.requestId }
  const validated = validateVerificationPayload({ kind: record.kind, requestId: record.requestId, payload })
  if (!validated.valid) {
    record.status = 'rejected'
    record.rejectionReason = validated.reason
    record.rejectedAt = record.rejectedAt ?? nowIso
    record.submittedResolution = { outcome: resolution.outcome ?? null, reason: resolution.reason ?? null }
    delete record.answer
    delete record.source
    delete record.verifiedAt
    return
  }
  record.status = 'verified'
  record.answer = validated.value
  record.source = { role: 'space-manager', spaceId: space.id, sessionId, recordedAt: record.source?.recordedAt ?? nowIso }
  record.verifiedAt = record.verifiedAt ?? nowIso
  record.requestedResolution = structuredClone(resolution)
  delete record.rejectionReason
  delete record.rejectedAt
  delete record.submittedResolution
}

function standaloneEvaluationPlan({ ref, issue, repo, existingQueue, verifications }) {
  const readiness = evaluateStartConditions(repo, issue)
  const { dependencies, missing } = dependencyInfo(issue)
  const item = {
    key: ref.key, repoKey: ref.repoKey, owner: ref.owner, repo: ref.repo, number: ref.number,
    role: 'root', relation: 'root', title: issue.title, state: issue.state, url: issue.url,
    included: true, readiness: structuredClone(readiness), missing: [...readiness.blockers],
    baseBlockers: [...readiness.blockers], dependencies: [...new Set(dependencies)], dependenciesMissing: missing,
    dependencyDetails: [], dependencyBlockers: [], dependencyUnresolved: [],
    artifactRequirements: structuredClone(issue.artifactRequirements ?? []),
    dependencyConditions: structuredClone(issue.dependencyConditions ?? []),
    executableScope: readiness.readyToStart ? 'ready' : 'takeover-blocked',
    requirementRevision: 1, requirementDigest: null,
    ...(existingQueue ? { queue: structuredClone(existingQueue) } : {}),
  }
  return { version: 1, items: [item], dependencyVerifications: structuredClone(verifications) }
}

/**
 * Check ambiguous key dependencies and closed prerequisites. Only real routed owner replies
 * or the recorded manager main session can settle a request; a verified answer re-evaluates
 * only the affected closure, never unrelated items or scope.
 */
export async function executeDependencyVerification({
  listSpaces, workspaceRegistry, intakeStore, consult, agent, reference, requestId = null, resolution = null, canAct = () => true,
  readIssue, refreshPlan = refreshPlanDependencies, env = process.env, ghPath = 'gh', exec = null, cache = new Map(), now = new Date(),
}) {
  const ref = parseIssueReference(String(reference ?? '').replace(/^github\.com\//i, ''))
  const rootRecord = intakeStore.getTakeover(ref)
  if (!rootRecord) throw new IssueIntakeError('ISSUE_NOT_TAKEN_OVER', '该工单尚未被 Hive 接管，无法核实其迭代依赖。')
  const spaces = listSpaces() ?? []
  const space = spaces.find(candidate => candidate.id === rootRecord.spaceId)
  if (!space) throw new IssueIntakeError('SPACE_NOT_FOUND', '接管来源空间不存在或已解除绑定。')
  if (spaceLifecycleOf(space) !== 'active') throw new IssueIntakeError('SPACE_LIFECYCLE_INACTIVE', '空间处于暂停或归档状态，拒绝核实依赖、记录答复或写入任何状态。')
  const repo = allSpaceRepos(space).find(candidate => repoMatchesReference(candidate, ref))
  if (!repo) throw new IssueIntakeError('REPO_NOT_BOUND', '当前空间未绑定该工单仓。')
  const checkCurrent = dependencyGuard({ listSpaces, workspaceRegistry, intakeStore, agent, ref, rootRecord, canAct })
  checkCurrent()
  const sessionId = agent.session.id
  const nowIso = now instanceof Date ? now.toISOString() : new Date(now).toISOString()
  const standalone = !rootRecord.plan
  let originalPlan
  if (standalone) {
    const issue = await readIssue({ exec: exec ?? undefined, repoPath: repo.workspacePath, originUrl: repo.remote?.url ?? null, ref, env, ghPath })
    const existingRecords = structuredClone(Array.isArray(rootRecord.dependencyVerifications) ? rootRecord.dependencyVerifications : [])
    const evaluation = standaloneEvaluationPlan({ ref, issue, repo, existingQueue: rootRecord.queue ?? null, verifications: existingRecords })
    const evaluated = await refreshPlan({ space, plan: evaluation, only: [ref.key], readIssue, env, ghPath, exec: exec ?? undefined, cache, now, verifications: existingRecords })
    originalPlan = evaluated.plan
    originalPlan.dependencyVerifications = existingRecords
  } else {
    originalPlan = structuredClone(rootRecord.plan)
  }
  const records = structuredClone(Array.isArray(originalPlan.dependencyVerifications) ? originalPlan.dependencyVerifications : [])
  const beforeStatus = new Map(records.map(record => [record.requestId, record.status]))
  const needs = classifyVerificationNeeds({ plan: originalPlan, space })
  const requested = []
  const current = []
  let changed = false

  for (const need of needs) {
    let record = records.find(entry => entry.requestId === need.requestId)
    if (!record) {
      record = {
        ...structuredClone(need),
        question: need.target.role === 'repo-owner' ? ownerQuestion(need, ref.key) : null,
        status: need.target.role === 'repo-owner' ? 'pending' : 'manager-action',
        createdAt: nowIso,
        ...(need.target.role === 'space-manager' ? { managerAction: { owner: 'space-manager', instruction: managerInstruction(need, ref.key), sessionId } } : {}),
      }
      records.push(record)
      requested.push({ requestId: record.requestId, kind: record.kind, targetRole: record.target.role })
      changed = true
    }
    const union = [...new Set([...(record.affected ?? []), ...(need.affected ?? [])])]
    if (union.length !== (record.affected?.length ?? 0) || union.some(key => !record.affected?.includes(key))) {
      record.affected = union
      changed = true
    }
    if (!current.includes(record)) current.push(record)
  }

  if (resolution !== null && resolution !== undefined) {
    if (typeof requestId !== 'string' || requestId.trim() === '') {
      throw new IssueIntakeError('DEPENDENCY_VERIFICATION_REQUEST_REQUIRED', '记录主管核实时必须给出对应 requestId。')
    }
    const target = current.find(entry => entry.requestId === requestId) ?? records.find(entry => entry.requestId === requestId)
    if (!target) throw new IssueIntakeError('DEPENDENCY_VERIFICATION_NOT_FOUND', '找不到对应的依赖核实请求。')
    if (target.target?.role !== 'space-manager') {
      throw new IssueIntakeError('DEPENDENCY_VERIFICATION_FORBIDDEN', '独立单负责人核实请求只能由负责人的真实 consult 答复，空间主管不能代答。')
    }
    if (typeof resolution !== 'object' || Array.isArray(resolution)) throw new IssueIntakeError('INVALID_VERIFICATION_RESOLUTION', '主管核实答复必须是对象。')
    const before = digestRecord(target)
    normalizeManagerResolution(target, resolution, { space, sessionId, nowIso })
    if (digestRecord(target) !== before) changed = true
  }

  const ownerRecords = current.filter(record => record.target?.role === 'repo-owner' && record.status !== 'verified')
  let status = null
  for (const record of ownerRecords) {
    const before = digestRecord({ ...record, delivery: { ...(record.delivery ?? {}), at: undefined } })
    checkCurrent()
    try {
      const result = await consult.submitConsultation({
        spaceId: space.id,
        repository: record.target.workspaceId ?? record.target.repoKey ?? undefined,
        consultId: record.requestId,
        fromSessionId: sessionId,
        fromLabel: '空间主管',
        ticket: record.dependentKey,
        coordinator: true,
        question: record.question,
      })
      const nextDelivery = {
        consultId: result.consultId ?? record.requestId,
        ownerId: result.ownerId ?? record.target.ownerId,
        ownerSessionId: result.ownerSessionId ?? record.target.ownerSessionId ?? null,
        delivered: result.delivered === true,
        status: result.status ?? null,
      }
      const prior = record.delivery
      const sameDelivery = prior && Object.keys(nextDelivery).every(key => prior[key] === nextDelivery[key])
      if (!sameDelivery) record.delivery = { ...nextDelivery, observedAt: prior?.observedAt ?? nowIso }
      if (record.status !== 'rejected' && record.status !== 'verified') record.status = result.delivered === true ? 'pending' : 'pending-delivery'
      delete record.deliveryError
    } catch (error) {
      record.status = 'delivery-failed'
      record.deliveryError = String(error?.message ?? error)
    }
    if (digestRecord(record) !== before) changed = true
  }
  if (ownerRecords.length > 0) {
    try { status = consult.getStatus(space.id) } catch { status = null }
  }
  for (const record of ownerRecords) {
    if (!status) continue
    const before = digestRecord(record)
    const consultRecord = (status.consults ?? []).find(entry => entry.consultId === record.requestId) ?? null
    const matchingReplies = (status.replies ?? []).filter(entry => entry.consultId === record.requestId)
    const orderedReplies = []
    const seenReplies = new Set()
    const pushReply = entry => {
      if (!entry || seenReplies.has(entry)) return
      seenReplies.add(entry)
      orderedReplies.push(entry)
    }
    // The ledger replyId is authoritative; remaining replies are checked newest first
    // so earlier ordinary acknowledgements cannot lock out a later protocol answer.
    if (consultRecord?.replyId) pushReply(matchingReplies.find(entry => entry.replyId === consultRecord.replyId))
    for (const entry of matchingReplies.map((value, index) => ({ value, index })).sort((a, b) => {
      const at = Date.parse(b.value.observedAt ?? '')
      const bt = Date.parse(a.value.observedAt ?? '')
      return (Number.isFinite(at) && Number.isFinite(bt) && at !== bt ? at - bt : b.index - a.index)
    }).map(item => item.value)) pushReply(entry)
    if (!consultRecord && orderedReplies.length === 0) continue
    if (consultRecord && record.delivery) {
      const delivered = consultRecord.delivered === true
      const ownerId = consultRecord.ownerId ?? record.delivery.ownerId
      const ownerSessionId = consultRecord.ownerSessionId ?? record.delivery.ownerSessionId
      const consultStatus = consultRecord.status ?? record.delivery.status
      if (record.delivery.delivered !== delivered || record.delivery.ownerId !== ownerId || record.delivery.ownerSessionId !== ownerSessionId || record.delivery.status !== consultStatus) {
        record.delivery = { ...record.delivery, delivered, ownerId, ownerSessionId, status: consultStatus }
      }
    }
    if (orderedReplies.length === 0) {
      if (record.status !== 'rejected') record.status = (consultRecord?.delivered === true) ? 'pending' : 'pending-delivery'
    } else {
      let reply = orderedReplies[0]
      let checked = verifyOwnerReply({ request: record, consult: consultRecord, reply, mainSessionId: sessionId })
      for (const candidate of orderedReplies.slice(1)) {
        if (checked.valid) break
        const candidateResult = verifyOwnerReply({ request: record, consult: consultRecord, reply: candidate, mainSessionId: sessionId })
        if (candidateResult.valid) { reply = candidate; checked = candidateResult; break }
      }
      if (checked.valid) {
        record.status = 'verified'
        record.answer = checked.answer
        record.source = { ...checked.source, observedAt: reply.observedAt ?? nowIso, verifiedAt: nowIso }
        record.source.role = 'repo-owner'
        record.verifiedAt = nowIso
        record.replyId = reply.replyId ?? null
        delete record.rejectionReason
        delete record.rejectedAt
      } else {
        const observedReply = { replyId: reply.replyId ?? null, consultId: reply.consultId ?? null, fromSessionId: reply.fromSessionId ?? null, toSessionId: reply.toSessionId ?? null, routed: reply.routed === true, observedAt: reply.observedAt ?? null }
        const sameRejection = record.status === 'rejected' && record.rejectionReason === checked.reason
          && JSON.stringify(record.observedReply ?? null) === JSON.stringify(observedReply)
        if (!sameRejection) {
          record.status = 'rejected'
          record.rejectionReason = checked.reason
          record.rejectedAt = nowIso
          record.observedReply = observedReply
          delete record.answer
          delete record.source
          delete record.verifiedAt
        }
      }
    }
    if (digestRecord(record) !== before) changed = true
  }

  const newlyVerified = current.filter(record => record.status === 'verified' && beforeStatus.get(record.requestId) !== 'verified')
  const affected = [...new Set(newlyVerified.flatMap(record => Array.isArray(record.affected) ? record.affected : [record.dependentKey]).filter(Boolean))]
  let nextPlan = structuredClone(originalPlan)
  nextPlan.dependencyVerifications = records
  let reprocessed = []
  let refreshSummary = null
  if (affected.length > 0) {
    const refreshed = await refreshPlan({
      space, plan: nextPlan, only: affected, readIssue, env, ghPath, exec: exec ?? undefined, cache, now,
    })
    nextPlan = refreshed.plan
    nextPlan.dependencyVerifications = records
    refreshSummary = refreshed.summary ?? null
    reprocessed = affected
    changed = true
  }
  const currentIds = new Set(current.map(record => record.requestId))
  const verified = records.filter(record => record.status === 'verified')
  const rejected = records.filter(record => record.status === 'rejected')
  const pendingRecords = current.filter(record => record.status !== 'verified' && record.status !== 'rejected')
  const managerActions = current.filter(record => record.target?.role === 'space-manager' && record.status !== 'verified' && record.status !== 'rejected')
    .map(record => ({ requestId: record.requestId, kind: record.kind, dependentKey: record.dependentKey, dependencyKey: record.dependencyKey, basis: record.basis, instruction: record.managerAction?.instruction ?? managerInstruction(record, ref.key) }))
  const summary = {
    current: current.length, verified: current.filter(record => record.status === 'verified').length,
    pending: pendingRecords.length, rejected: current.filter(record => record.status === 'rejected').length,
    historicalVerified: verified.length, requested: requested.length,
  }
  if (changed || JSON.stringify(nextPlan) !== JSON.stringify(originalPlan)) {
    const recheck = { dependencyVerification: { ...summary, requested: requested.map(entry => entry.requestId), reprocessed } }
    checkCurrent()
    if (standalone) {
      const item = nextPlan.items.find(entry => entry.key === ref.key)
      intakeStore.recordStandaloneDependencyVerification({
        ref, sessionId, verifications: records,
        ready: item?.queue?.ready === true,
        blockers: item?.readiness?.blockers ?? [],
        summary: recheck,
      })
    } else {
      intakeStore.refreshPlan({ ref, sessionId, plan: nextPlan, summary: recheck })
    }
  }
  return {
    reference: ref.key, changed, requested, requests: structuredClone(current),
    verifications: structuredClone(records), verified: structuredClone(verified), rejected: structuredClone(rejected),
    pending: structuredClone(pendingRecords), managerActions, reprocessed, refreshSummary,
    currentRequestIds: [...currentIds], summary,
  }
}

export function renderDependencyVerification(value) {
  if (!value || typeof value !== 'object') return '依赖核实无可显示结果。'
  const lines = []
  const summary = value.summary ?? {}
  lines.push('关键依赖核实 ' + (value.reference ?? '') + '：' + (summary.current ?? 0) + ' 项当前待核实/已核实，已核实 ' + (summary.verified ?? 0) + ' 项，待处理 ' + (summary.pending ?? 0) + ' 项，被拒绝 ' + (summary.rejected ?? 0) + ' 项。')
  for (const request of value.requests ?? []) {
    const target = request.target?.role === 'repo-owner' ? '独立单负责人 ' + (request.target.repoKey ?? '') : '空间主管'
    const stateLabel = request.status === 'verified' ? '已核实' : request.status === 'rejected' ? '答复被拒绝' : request.status === 'manager-action' ? '待主管协调' : '待真实答复'
    lines.push('• ' + stateLabel + ' · ' + request.kind + ' · ' + target + ' · 请求 ' + request.requestId)
    lines.push('  ' + request.dependentKey + ' ← ' + (request.dependencyKey ?? request.dependentKey) + '：' + request.basis)
    if (request.answer) lines.push('  结论：' + request.answer.outcome + ' — ' + request.answer.reason + (Array.isArray(request.answer.existingResults) && request.answer.existingResults.length ? '；已有成果：' + request.answer.existingResults.join('；') : ''))
    if (request.source) lines.push('  来源：' + request.source.role + (request.source.sessionId ? ' · 会话 ' + request.source.sessionId : '') + (request.source.replyId ? ' · 回投 ' + request.source.replyId : ''))
    if (request.rejectionReason) lines.push('  拒绝原因：' + request.rejectionReason)
    if (request.deliveryError) lines.push('  投递失败：' + request.deliveryError)
  }
  for (const action of value.managerActions ?? []) lines.push('主管待办：' + action.instruction)
  if ((value.rejected ?? []).some(record => !value.currentRequestIds?.includes(record.requestId))) lines.push('历史被拒绝请求 ' + value.rejected.filter(record => !value.currentRequestIds?.includes(record.requestId)).length + ' 项保留在证据中。')
  if (value.reprocessed?.length) lines.push('已仅重评受影响项：' + value.reprocessed.join('、'))
  return lines.join('\n')
}
