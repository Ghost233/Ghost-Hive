import { createHash } from 'node:crypto'
import { parseIssueReference } from '../github-issue.js'
import { repositoryKey, allSpaceRepos } from '../multi-repo.js'

export const CANCELLATION_CONCLUSIONS = ['delivered-reusable', 'partial-usable', 'alternative', 'new-work']

const OUTCOME_ALIASES = {
  reusable: 'delivered-reusable',
  partial: 'partial-usable',
  'new-work-required': 'new-work',
}
const PROTOCOL_RE = /^\s*\[?HIVE-CANCEL-COORDINATE\]?\s+(.+?)\s*$/i

function sha256(value) {
  return createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex')
}
function nonempty(value) { return typeof value === 'string' && value.trim().length > 0 }

function stringList(value) {
  if (typeof value === 'string') return value.trim() ? [value.trim()] : null
  if (!Array.isArray(value)) return null
  const list = value.filter(nonempty).map(entry => entry.trim())
  return list.length === value.length && list.length > 0 ? list : null
}

export function normalizeCancellationIssueKey(value) {
  const raw = String(value ?? '').trim()
  const stripped = raw.replace(/^https:\/\/github\.com\//i, '').replace(/^github\.com\//i, '').replace(/\/issues\/(\d+)\/?$/, '#$1')
  return parseIssueReference(stripped).key
}

export function cancellationFingerprint({ dependencyKey, cancellation = {} }) {
  return sha256({
    kind: 'prerequisite-cancellation', dependencyKey: dependencyKey ?? null,
    state: cancellation.state ?? null, stateReason: cancellation.stateReason ?? null,
    closedAt: cancellation.closedAt ?? null, contentDigest: cancellation.contentDigest ?? null,
    scopeCancelled: cancellation.scopeCancelled === true,
  })
}

export function currentRepoOwnerTarget(space, repoKey) {
  const repos = allSpaceRepos(space)
  const repo = repos.find(candidate => repositoryKey(candidate) === repoKey)
  if (repo?.owner?.id) {
    return {
      role: 'repo-owner', repoKey, workspaceId: repo.workspaceId ?? null,
      ownerId: repo.owner.id, ownerSessionId: repo.owner.sessionId ?? null,
    }
  }
  return { role: 'space-manager', repoKey: repositoryKey(space?.coordinationRepo ?? space?.repo ?? {}), workspaceId: (space?.coordinationRepo ?? space?.repo)?.workspaceId ?? null }
}

/**
 * Group non-cancelled dependents by cancelled prerequisite. Only items that actually
 * depend on the cancelled key participate; items cancelled themselves are left alone.
 */
export function collectCancellationGroups({ plan, cancellations, excludeKeys = [] } = {}) {
  const excluded = new Set(excludeKeys)
  const items = (Array.isArray(plan?.items) ? plan.items : []).filter(item => item && !excluded.has(item.key))
  const source = cancellations instanceof Map ? cancellations : new Map(Object.entries(cancellations ?? {}))
  const order = new Map()
  items.forEach((item, index) => { if (item?.key && !order.has(item.key)) order.set(item.key, index) })
  const groups = new Map()
  for (const item of items) {
    if (!item?.key || item.included === false || item.cancelled === true) continue
    const refs = new Set([...(item.dependencies ?? []), ...(item.dependencyDetails ?? []).map(detail => detail?.key).filter(Boolean)])
    for (const ref of refs) {
      if (!ref || ref === item.key || !source.has(ref)) continue
      if (!groups.has(ref)) groups.set(ref, { dependencyKey: ref, cancellation: structuredClone(source.get(ref)), dependentsSet: new Set() })
      groups.get(ref).dependentsSet.add(item.key)
    }
  }
  const byKey = new Map(items.filter(item => item?.key).map(item => [item.key, item]))
  const result = []
  for (const group of [...groups.values()].sort((a, b) => a.dependencyKey.localeCompare(b.dependencyKey))) {
    const direct = [...group.dependentsSet].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0))
    const closure = new Set(direct)
    const queue = [...direct]
    while (queue.length > 0) {
      const current = queue.shift()
      for (const candidate of items) {
        if (!candidate?.key || closure.has(candidate.key) || candidate.included === false || candidate.cancelled === true) continue
        if (candidate.key === group.dependencyKey || byKey.get(candidate.key)?.key === group.dependencyKey) continue
        const refs = new Set([...(candidate.dependencies ?? []), ...(candidate.dependencyDetails ?? []).map(detail => detail?.key).filter(Boolean)])
        if (refs.has(current)) { closure.add(candidate.key); queue.push(candidate.key) }
      }
    }
    closure.delete(group.dependencyKey)
    const affected = [...closure].sort((a, b) => (order.get(a) ?? Number.MAX_SAFE_INTEGER) - (order.get(b) ?? Number.MAX_SAFE_INTEGER))
    const { dependentsSet, ...rest } = group
    result.push({ ...rest, dependentKeys: direct, affected })
  }
  return result
}

export function buildCancellationOwnerQuestion(record, rootReference) {
  const outcomes = CANCELLATION_CONCLUSIONS.join(' | ')
  return [
    '【Hive 前置取消影响核实与协调 ' + record.requestId + '】',
    '前置工单 ' + record.dependencyKey + ' 被取消/非完成关闭（' + (record.cancellation.stateReason ?? '取消原因待核') + '），该前置保持取消：不恢复 X、不把关闭当完成。',
    '你的仓库内受影响任务：' + record.dependentKeys.join('、') + '（保留任务及原归属，不连带取消；迭代关联根单 ' + rootReference + '）。',
    '请核对仓库真实成果、未提交/已提交内容、替代实现与剩余需求后，给出四类结论之一：' + outcomes + '。',
    '公共必填：outcome、reason（取舍说明）、evidence（当前证据非空字符串数组）；可选 tradeoff、affectedKeys（仅限本次受影响集合内）。',
    '1) delivered-reusable（已交付可复用）：已有成果经核实满足 Y 需要，直接复用，不重建 X。',
    '2) partial-usable（部分成果可利用）：另需 usableResults（可利用成果非空数组）、remainingWork（剩余工作非空数组）、inScope（布尔：是否属于原授权范围）；可选 satisfiesDependency（布尔，为 true 时要求 inScope=true）、targetKey（原授权计划内承接任务的完整工单键）。',
    '3) alternative（存在替代实现）：另需 alternative={dependencyKey: 替代工单完整引用, conditions?}；只有替代条件满足后才恢复受影响项。',
    '4) new-work（确需新工作）：另需 remainingWork（非空数组）、inScope（布尔）；inScope=true 时仅在原授权计划内既有任务上另行安排（可用 targetKey 指定承接任务），inScope=false 时交用户确认，不自动开工或扩范围。',
    '请在本咨询答复正文单独一行给出机器可读结论：',
    'HIVE-CANCEL-COORDINATE ' + JSON.stringify({ requestId: record.requestId, outcome: 'delivered-reusable', reason: '取舍说明', evidence: ['当前已核实证据'] }),
  ].join('\n')
}

export function buildCancellationNoticeQuestion({ requestId, dependencyKey, dependentKey, cancellation }) {
  return [
    '【Hive 前置取消主动通知 ' + requestId + '】',
    '你的任务 ' + dependentKey + ' 所依赖的前置 ' + dependencyKey + ' 已被取消（' + (cancellation?.stateReason ?? '前置取消') + '）；前置保持取消、不恢复执行。',
    'Hive 保留你的任务 Y（不连带取消），且不会让前置 X 恢复执行或把关闭视为完成。',
    '请核实已有成果是否可复用、部分可利用、是否存在替代实现或确需新工作，并说明取舍与证据；后续由空间主管汇总协调。未获核实结论前请暂缓依赖 X 的交付假设。',
  ].join('\n')
}

export function parseCancellationAnswer(answer) {
  const parsed = []
  for (const line of String(answer ?? '').split(/\r?\n/)) {
    const match = PROTOCOL_RE.exec(line)
    if (!match) continue
    try {
      const payload = JSON.parse(match[1])
      if (payload && typeof payload === 'object' && !Array.isArray(payload)) parsed.push(payload)
    } catch { /* ignore malformed lines */ }
  }
  return parsed
}

export function validateCancellationPayload({ payload, requestId, allowedAffected = null } = {}) {
  const reject = reason => ({ valid: false, reason })
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return reject('答复必须是对象')
  if (requestId !== undefined && (!nonempty(requestId) || (payload.requestId !== undefined && payload.requestId !== requestId))) return reject('答复 requestId 与对应请求不一致')
  const rawOutcome = typeof payload.outcome === 'string' ? payload.outcome.trim() : ''
  const outcome = OUTCOME_ALIASES[rawOutcome] ?? rawOutcome
  if (!CANCELLATION_CONCLUSIONS.includes(outcome)) return reject('outcome 必须是 ' + CANCELLATION_CONCLUSIONS.join(' | ') + ' 之一')
  if (!nonempty(payload.reason)) return reject('必须给出取舍理由 reason')
  const evidence = stringList(payload.evidence ?? payload.existingResults)
  if (!evidence) return reject('必须给出非空当前证据 evidence（字符串数组）')
  let affectedKeys
  if (payload.affectedKeys !== undefined) {
    if (!Array.isArray(payload.affectedKeys) || payload.affectedKeys.some(key => !nonempty(key))) return reject('affectedKeys 必须是非空字符串数组')
    affectedKeys = [...new Set(payload.affectedKeys.map(key => key.trim()))]
    if (allowedAffected && affectedKeys.some(key => !allowedAffected.includes(key))) return reject('affectedKeys 超出本次取消实际受影响的范围')
  }
  const base = {
    outcome, reason: payload.reason.trim(), tradeoff: nonempty(payload.tradeoff) ? payload.tradeoff.trim() : payload.reason.trim(),
    evidence, ...(affectedKeys ? { requestedAffectedKeys: affectedKeys } : {}),
  }
  if (outcome === 'delivered-reusable') {
    const usableResults = payload.usableResults === undefined ? evidence : stringList(payload.usableResults)
    if (!usableResults) return reject('usableResults 格式无效')
    return { valid: true, value: { ...base, usableResults } }
  }
  if (outcome === 'partial-usable') {
    const usableResults = stringList(payload.usableResults)
    if (!usableResults) return reject('部分成果可利用必须列出非空 usableResults')
    const remainingWork = stringList(payload.remainingWork)
    if (!remainingWork) return reject('部分成果可利用必须列出非空 remainingWork')
    if (typeof payload.inScope !== 'boolean') return reject('必须明确给出布尔 inScope 以区分原授权内安排与交用户确认')
    if (payload.satisfiesDependency !== undefined && typeof payload.satisfiesDependency !== 'boolean') return reject('satisfiesDependency 必须是布尔值')
    const satisfiesDependency = payload.satisfiesDependency === true
    if (satisfiesDependency && !payload.inScope) return reject('satisfiesDependency=true 要求确认属于原授权范围 inScope=true')
    if (payload.targetKey !== undefined && !nonempty(payload.targetKey)) return reject('targetKey 必须是非空工单引用')
    return { valid: true, value: { ...base, usableResults, remainingWork, inScope: payload.inScope, satisfiesDependency, ...(payload.targetKey ? { targetKey: payload.targetKey.trim() } : {}) } }
  }
  if (outcome === 'alternative') {
    const alternative = payload.alternative
    if (!alternative || typeof alternative !== 'object' || Array.isArray(alternative) || !nonempty(alternative.dependencyKey)) return reject('存在替代实现必须给出 alternative.dependencyKey')
    let dependencyKey
    try { dependencyKey = normalizeCancellationIssueKey(alternative.dependencyKey) } catch { return reject('alternative.dependencyKey 必须是有效的完整工单引用') }
    if (alternative.conditions !== undefined && (!Array.isArray(alternative.conditions) || alternative.conditions.some(c => !c || typeof c !== 'object'))) return reject('alternative.conditions 必须是对象数组')
    return { valid: true, value: { ...base, alternative: { dependencyKey, ...(alternative.conditions ? { conditions: structuredClone(alternative.conditions) } : {}) } } }
  }
  const remainingWork = stringList(payload.remainingWork)
  if (!remainingWork) return reject('确需新工作必须列出非空 remainingWork')
  if (typeof payload.inScope !== 'boolean') return reject('必须明确给出布尔 inScope 以区分原授权内安排与交用户确认')
  if (payload.targetKey !== undefined && !nonempty(payload.targetKey)) return reject('targetKey 必须是非空工单引用')
  return { valid: true, value: { ...base, remainingWork, inScope: payload.inScope, ...(payload.targetKey ? { targetKey: payload.targetKey.trim() } : {}) } }
}

export function verifyCancellationOwnerReply({ request, consult, reply, mainSessionId, currentTarget = null } = {}) {
  const reject = reason => ({ valid: false, reason })
  const target = request?.target
  const effectiveTarget = currentTarget ?? target
  const expectedConsultId = request?.activeConsultId ?? request?.requestId
  if (target?.role !== 'repo-owner' || effectiveTarget?.role !== 'repo-owner') return reject('该核实目标不是独立仓负责人')
  if (effectiveTarget.ownerId !== target.ownerId || (effectiveTarget.ownerSessionId && effectiveTarget.ownerSessionId !== target.ownerSessionId)) {
    return reject('请求记录的目标负责人不是当前空间现任负责人')
  }
  if (!consult || !reply) return reject('缺少真实 consult 投递或回投记录')
  if (consult.delivered !== true) return reject('咨询未真实送达目标负责人')
  if (consult.consultId !== expectedConsultId) return reject('consult 编号与当前取消协调咨询不对应')
  if (consult.ownerId !== effectiveTarget.ownerId) return reject('咨询负责人身份与当前空间现任负责人不一致')
  if (!nonempty(consult.ownerSessionId)) return reject('咨询缺少负责人会话')
  if (effectiveTarget.ownerSessionId && consult.ownerSessionId !== effectiveTarget.ownerSessionId) return reject('咨询负责人会话与当前空间现任负责人会话不一致')
  if (!nonempty(mainSessionId) || consult.fromSessionId !== mainSessionId || reply.toSessionId !== mainSessionId) return reject('答复未回投到登记的主管主会话')
  if (reply.routed !== true) return reject('答复未经真实回投路由')
  if (reply.consultId !== consult.consultId) return reject('答复编号与咨询不对应')
  if (reply.fromSessionId !== consult.ownerSessionId || (effectiveTarget.ownerSessionId && reply.fromSessionId !== effectiveTarget.ownerSessionId)) return reject('答复来源不是当前空间现任负责人会话（可能来自旧负责人）')
  const matches = parseCancellationAnswer(reply.answer)
  if (matches.length === 0) return reject('答复缺少 HIVE-CANCEL-COORDINATE 协议行')
  const validated = validateCancellationPayload({ payload: matches[matches.length - 1], requestId: request.requestId, allowedAffected: request.affected })
  if (!validated.valid) return reject('答复无效：' + validated.reason)
  return {
    valid: true, answer: validated.value,
    source: {
      role: 'repo-owner', repoKey: effectiveTarget.repoKey ?? null, ownerId: consult.ownerId,
      sessionId: reply.fromSessionId, replyId: reply.replyId ?? null, consultId: consult.consultId,
      observedAt: reply.observedAt ?? null,
    },
  }
}
