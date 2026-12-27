import { createHash } from 'node:crypto'
import { repositoryKey, allSpaceRepos } from '../multi-repo.js'

const OUTCOMES = {
  condition: new Set(['satisfied', 'not-required', 'not-satisfied']),
  inventory: new Set(['satisfied', 'not-required', 'not-satisfied']),
  closure: new Set(['satisfied', 'not-required', 'not-satisfied', 'cancelled', 'abnormal-close']),
}
const PROTOCOL_RE = /^\s*\[?HIVE-DEPENDENCY-VERIFY\]?\s+(.+?)\s*$/i

function sha256(value) {
  return createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex')
}
function nonempty(value) { return typeof value === 'string' && value.trim().length > 0 }
function normalizedCondition(condition = {}) {
  return {
    kind: condition.kind ?? null,
    basis: condition.basis ?? null,
    branch: condition.branch ?? null,
    version: condition.version ?? null,
    operator: condition.operator ?? null,
    interfaceName: condition.interfaceName ?? null,
    name: condition.name ?? null,
    export: condition.export ?? null,
    error: condition.error ?? null,
    reason: condition.reason ?? null,
    inferred: condition.inferred ?? null,
  }
}

export function conditionFingerprint({ itemKey, dependencyKey, condition }) {
  return sha256(['condition', itemKey ?? null, dependencyKey ?? null, normalizedCondition(condition)])
}
export function closureFingerprint({ dependencyKey, closure = {} }) {
  return sha256(['closure', dependencyKey ?? null, {
    state: closure.state ?? null,
    stateReason: closure.stateReason ?? null,
    closedAt: closure.closedAt ?? null,
    contentDigest: closure.contentDigest ?? null,
  }])
}
export function inventoryFingerprint(itemKey, missing = []) {
  return sha256(['inventory', itemKey ?? null, [...missing].map(String).sort()])
}

function targetFor({ dependencyRepoKey, dependentRepoKey, space }) {
  const owners = allSpaceRepos(space)
  const repo = owners.find(candidate => repositoryKey(candidate) === dependencyRepoKey)
  if (dependencyRepoKey && dependencyRepoKey === dependentRepoKey && repo?.owner?.id) {
    return { role: 'repo-owner', repoKey: dependencyRepoKey, workspaceId: repo.workspaceId ?? null, ownerId: repo.owner.id, ownerSessionId: repo.owner.sessionId ?? null }
  }
  return { role: 'space-manager', repoKey: space?.coordinationRepo?.repoKey ?? space?.repo?.repoKey ?? null, ownerId: null, ownerSessionId: null }
}
function affectedKeys(plan, seed) {
  const items = Array.isArray(plan?.items) ? plan.items : []
  const result = [seed]
  const seen = new Set(result)
  let changed = true
  while (changed) {
    changed = false
    for (const item of items) {
      if (!item?.key || seen.has(item.key)) continue
      const refs = new Set([...(item.dependencies ?? []), ...(item.dependencyDetails ?? []).map(detail => detail.key).filter(Boolean)])
      if ([...seen].some(key => refs.has(key))) { seen.add(item.key); result.push(item.key); changed = true }
    }
  }
  return result
}

/**
 * Classify items whose delivery prerequisites cannot be decided from repository evidence.
 * Only the responsible owner for same-repository questions or the space manager for
 * cross-repository questions can answer; unrelated items are never included.
 */
export function classifyVerificationNeeds({ plan, space } = {}) {
  const items = Array.isArray(plan?.items) ? plan.items : []
  const needs = []
  const add = (need, fingerprint) => {
    const requestId = 'depverify-' + fingerprint.slice(0, 24)
    needs.push({ ...need, fingerprint, requestId })
  }
  for (const item of items) {
    if (!item?.key || item.included === false) continue
    const seed = () => item.key
    const closures = new Map()
    for (const detail of item.dependencyDetails ?? []) {
      if (detail?.closure?.state === 'CLOSED' && detail.closure.stateReason !== 'COMPLETED') {
        const dependencyKey = detail.key
        const fingerprint = closureFingerprint({ dependencyKey, closure: detail.closure })
        if (!closures.has(fingerprint)) closures.set(fingerprint, { detail, dependencyKey })
        add({
          kind: 'closure', dependentKey: item.key, dependencyKey, target: targetFor({ dependencyRepoKey: detail.repoKey ?? dependencyKey?.split('#')[0], dependentRepoKey: item.repoKey, space }),
          affected: affectedKeys(plan, seed()), basis: '前置 ' + dependencyKey + ' 已关闭但未确认为完成（' + (detail.closure.stateReason ?? '关闭原因不明') + '），需查明取消或异常关闭的原因和已有成果',
          observed: { ...detail.closure },
        }, fingerprint)
      }
    }
    for (const detail of item.dependencyDetails ?? []) {
      for (const condition of detail?.conditions ?? []) {
        if (!condition || condition.status === 'ready') continue
        if (condition.status !== 'unknown' && !condition.error && !condition.reason) continue
        if (condition.error || condition.status === 'unknown' || condition.reason) {
          const depKey = condition.dependencyKey ?? detail.key
          const coveredByClosure = [...closures.values()].some(entry => entry.dependencyKey === depKey && (condition.kind === 'completion'))
          if (coveredByClosure) continue
          const fp = conditionFingerprint({ itemKey: item.key, dependencyKey: depKey, condition })
          add({
            kind: 'condition', dependentKey: item.key, dependencyKey: depKey, target: targetFor({ dependencyRepoKey: detail.repoKey ?? depKey?.split('#')[0], dependentRepoKey: item.repoKey, space }),
            affected: affectedKeys(plan, seed()), basis: condition.error ? '原单交付条件无效：' + condition.error : (condition.reason ?? '无法核实交付条件 ' + (condition.basis ?? condition.kind ?? '')),
            observed: { ...condition },
          }, fp)
        }
      }
    }
    for (const unresolved of item.dependencyUnresolved ?? []) {
      if (!unresolved) continue
      const condition = { kind: unresolved.kind ?? 'condition', basis: unresolved.basis ?? null, name: unresolved.name ?? null, version: unresolved.version ?? null, export: unresolved.export ?? null, error: unresolved.error ?? null, reason: unresolved.blocker ?? unresolved.error ?? null }
      const depKey = unresolved.dependencyKey
      const fp = conditionFingerprint({ itemKey: item.key, dependencyKey: depKey, condition })
      add({
        kind: 'condition', dependentKey: item.key, dependencyKey: depKey, target: targetFor({ dependencyRepoKey: depKey?.split('#')[0], dependentRepoKey: item.repoKey, space }),
        affected: affectedKeys(plan, seed()), basis: unresolved.blocker ?? unresolved.error ?? '所需产物声明无法核实', observed: { ...unresolved },
      }, fp)
    }
    if (Array.isArray(item.dependenciesMissing) && item.dependenciesMissing.length > 0) {
      const fp = inventoryFingerprint(item.key, item.dependenciesMissing)
      const inventoryTarget = allSpaceRepos(space).length > 1
        ? { role: 'space-manager', repoKey: space?.coordinationRepo?.repoKey ?? null, ownerId: null, ownerSessionId: null }
        : targetFor({ dependencyRepoKey: item.repoKey, dependentRepoKey: item.repoKey, space })
      add({
        kind: 'inventory', dependentKey: item.key, dependencyKey: item.key, target: inventoryTarget,
        affected: affectedKeys(plan, seed()), basis: '前置依赖清单不完整，需核实是否还有未列出的前置', observed: { missing: [...item.dependenciesMissing] },
      }, fp)
    }
  }
  return needs
}

export function parseVerificationAnswer(answer) {
  const parsed = []
  for (const line of String(answer ?? '').split(/\r?\n/)) {
    const match = PROTOCOL_RE.exec(line)
    if (!match) continue
    let payload
    try { payload = JSON.parse(match[1]) } catch { continue }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !nonempty(payload.requestId)) continue
    parsed.push(payload)
  }
  return parsed
}

export function validateVerificationPayload({ kind, requestId, payload } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { valid: false, reason: '答复格式无效' }
  if (!nonempty(requestId) || (payload.requestId !== undefined && payload.requestId !== requestId)) return { valid: false, reason: '答复 requestId 与对应请求编号不一致' }
  const allowed = OUTCOMES[kind]
  if (!allowed || !allowed.has(payload.outcome)) return { valid: false, reason: 'outcome 结果不适用于该核实类型' }
  if (!nonempty(payload.reason)) return { valid: false, reason: '必须给出核实理由' }
  let existingResults
  if (payload.existingResults !== undefined) {
    if (Array.isArray(payload.existingResults)) existingResults = payload.existingResults.filter(nonempty).map(value => value.trim())
    else if (typeof payload.existingResults === 'string') existingResults = payload.existingResults.trim() || undefined
    else return { valid: false, reason: '已有成果格式无效' }
  }
  if (kind === 'closure') {
    if (!Array.isArray(existingResults) || existingResults.length === 0) return { valid: false, reason: '取消或异常关闭的核实必须列出已有成果 existingResults' }
  }
  return { valid: true, value: { outcome: payload.outcome, reason: payload.reason.trim(), ...(existingResults !== undefined ? { existingResults } : {}) } }
}

/** Validate that an owner answer is an actual delivered, routed consult reply for this request. */
export function verifyOwnerReply({ request, consult, reply, mainSessionId } = {}) {
  const reject = reason => ({ valid: false, reason })
  if (request?.target?.role !== 'repo-owner') return reject('该请求的核实对象不是独立单负责人')
  if (!consult || !reply) return reject('缺少真实 consult 投递或回投记录')
  if (consult.delivered !== true) return reject('咨询未真实送达目标负责人')
  if (consult.ownerId !== request.target.ownerId) return reject('咨询负责人身份与请求不一致')
  if (!nonempty(consult.ownerSessionId)) return reject('咨询缺少负责人会话')
  if (request.target.ownerSessionId && consult.ownerSessionId !== request.target.ownerSessionId) return reject('咨询负责人会话与请求不一致')
  if (consult.consultId !== request.requestId) return reject('consult 编号与核实请求不对应')
  if (!nonempty(mainSessionId) || consult.fromSessionId !== mainSessionId || reply.toSessionId !== mainSessionId) return reject('答复未回投到登记的主管主会话')
  if (reply.routed !== true) return reject('答复未经真实回投路由')
  if (reply.consultId !== consult.consultId) return reject('答复编号与咨询不对应')
  if (reply.fromSessionId !== consult.ownerSessionId) return reject('答复来源不是负责人会话')
  const matches = parseVerificationAnswer(reply.answer).filter(entry => entry.requestId === request.requestId)
  if (matches.length === 0) return reject('答复中缺少对应 requestId 的 HIVE-DEPENDENCY-VERIFY 协议行')
  const validated = validateVerificationPayload({ kind: request.kind, requestId: request.requestId, payload: matches[matches.length - 1] })
  if (!validated.valid) return reject('答复无效：' + validated.reason)
  return {
    valid: true,
    answer: validated.value,
    source: {
      role: 'repo-owner', repoKey: request.target.repoKey ?? null, ownerId: consult.ownerId,
      sessionId: reply.fromSessionId, replyId: reply.replyId ?? null, consultId: consult.consultId,
      observedAt: reply.observedAt ?? null,
    },
  }
}
