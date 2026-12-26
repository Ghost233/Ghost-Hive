import { createHash } from 'node:crypto'
import { matchesBinding } from '../workspace.js'
import { resolveSpaceManagerClaim } from '../manager/authority.js'
import { redactSensitiveText } from '../redact.js'
import { resolveRepository, repositoryKey } from '../multi-repo.js'
import { spaceLifecycleOf } from '../store.js'
import {
  SUGGESTION_CATEGORIES, SUGGESTION_CATEGORY_LABELS,
  collectFailureEvidence, analyzeFailureEvidence, normalizeSuggestionCategory,
} from './evidence.js'

function sha256(text) { return createHash('sha256').update(text).digest('hex') }
function text(value) { return typeof value === 'string' ? value.trim() : '' }

/**
 * User decision status is DERIVED from the existing inbox-decisions ledger,
 * never stored a second time. agree/choose(adopt) -> adopted; reject/choose(decline)
 * -> declined; supplement alone or later supplements never change an explicit
 * choice, matching createDecisionService semantics.
 */
export function suggestionStatusOf(decision) {
  if (!decision || !decision.kind) return 'pending'
  if (decision.kind === 'reject') return 'declined'
  if (decision.kind === 'choose') {
    if (decision.option === 'decline') return 'declined'
    if (decision.option === 'adopt') return 'adopted'
  }
  if (decision.kind === 'agree') return 'adopted'
  return 'pending'
}

export function callerSessionId(agent) {
  const header = agent?.session?.header ?? agent?.header ?? agent ?? {}
  if (header.origin === 'subagent' || header.parentSession || Number(header.delegationDepth ?? 0) > 0 || agent?.origin === 'subagent') {
    throw createCodedError('子代理或侧会话不得查询或提出改进建议（仅限主会话调用）。', 'SUGGESTION_FORBIDDEN')
  }
  const id = text(agent?.session?.id) || text(agent?.id)
  if (!id) throw createCodedError('无法识别调用方会话身份，拒绝提出或查询建议。', 'SUGGESTION_FORBIDDEN')
  return id
}

function createCodedError(message, code) {
  const error = new Error(message)
  error.code = code
  return error
}

export function createSuggestionService({
  store, intakeStore = null, executionStore = null, reviewStore = null, offlineStore = null,
  workspaceRegistry = null, decisions, ledger, lifecycle = null, now = () => new Date(),
}) {
  if (!store || !decisions || !ledger) throw new Error('改进建议服务缺少 store / decisions / ledger。')

  function present(record) {
    const decision = decisions.decisionFor(record.id) ?? null
    return { ...structuredClone(record), status: suggestionStatusOf(decision), decision }
  }

  function requireSpace(spaceId, { requireActive = false } = {}) {
    const id = text(spaceId)
    if (!id) throw new Error('必须指定空间 ID（spaceId）。')
    const space = store.getSpace(id)
    if (!space || spaceLifecycleOf(space) === 'archived') throw createCodedError(`空间不存在或已归档：${id}`, 'SPACE_NOT_FOUND')
    if (requireActive && spaceLifecycleOf(space) !== 'active') throw createCodedError(`空间已暂停或停用，不能提出改进建议：${space.name}`, 'SPACE_NOT_ACTIVE')
    return space
  }

  function assertCallerRole(space, repo, sessionId) {
    const session = text(sessionId)
    if (!session) throw createCodedError('必须提供调用方会话 ID。', 'SUGGESTION_FORBIDDEN')
    const current = binding => {
      if (!workspaceRegistry) return true
      const workspace = workspaceRegistry.get?.(binding?.workspaceId)
      return workspace?.sessionIds?.includes(session) && matchesBinding(workspaceRegistry, workspace, binding)
    }
    if (repo?.owner?.sessionId === session && current(repo)) return 'owner'
    const claim = resolveSpaceManagerClaim(space, intakeStore?.listTakeovers?.() ?? [])
    if (claim.sessionId === session && current(space.multiRepoMode ? space.coordinationRepo : space.repo)) return 'manager'
    throw createCodedError('仅目标仓登记的仓库负责人或本空间主管可以提出或收集改进建议证据。', 'SUGGESTION_FORBIDDEN')
  }

  function collectEvidence({ spaceId, repository = null, sessionId } = {}) {
    const space = requireSpace(spaceId, { requireActive: true })
    const repo = resolveRepository(space, repository)
    assertCallerRole(space, repo, sessionId)
    const repoKey = repositoryKey(repo)
    const evidence = collectFailureEvidence({
      spaceId: space.id, repoKey,
      intakeStore, executionStore, reviewStore, offlineStore,
    })
    return { spaceId: space.id, spaceName: space.name, repoKey, evidence, groups: analyzeFailureEvidence(evidence) }
  }

  function propose({ spaceId, repository = null, category, title, proposal, impact = null, rationale = null, evidenceKeys, sessionId } = {}) {
    if (lifecycle && typeof lifecycle.canAct === 'function' && !lifecycle.canAct()) {
      throw createCodedError('Hive 已停用或待人工继续，未提出改进建议。', 'HIVE_DISABLED')
    }
    const space = requireSpace(spaceId, { requireActive: true })
    const repo = resolveRepository(space, repository)
    const role = assertCallerRole(space, repo, sessionId)
    const normalizedCategory = normalizeSuggestionCategory(category)
    if (!SUGGESTION_CATEGORIES.includes(normalizedCategory)) {
      throw createCodedError(`改进建议类别必须是资料/环境/工具/Skill（docs/environment/tool/skill）之一：${String(category)}`, 'INVALID_SUGGESTION_CATEGORY')
    }
    const titleText = text(title)
    const proposalText = text(proposal)
    if (!titleText || titleText.length > 200) throw createCodedError('建议标题不能为空且不超过 200 字符。', 'INVALID_SUGGESTION_TITLE')
    if (!proposalText || proposalText.length > 4000) throw createCodedError('建议方案不能为空且不超过 4000 字符。', 'INVALID_SUGGESTION_PROPOSAL')
    if (!Array.isArray(evidenceKeys) || evidenceKeys.length === 0 || evidenceKeys.some(k => !text(k))) {
      throw createCodedError('改进建议必须引用至少一条真实失败/阻塞证据键（evidenceKeys）。', 'EVIDENCE_REQUIRED')
    }
    const repoKey = repositoryKey(repo)
    const freshEvidence = collectFailureEvidence({
      spaceId: space.id, repoKey, intakeStore, executionStore, reviewStore, offlineStore,
    })
    const available = new Map(freshEvidence.map(item => [item.key, item]))
    const orderedKeys = []
    const seen = new Set()
    for (const rawKey of evidenceKeys) {
      const key = text(rawKey)
      if (seen.has(key)) continue
      if (!available.has(key)) throw createCodedError(`建议引用的证据键在当前空间与仓库的真实台账中不存在：${key}`, 'EVIDENCE_NOT_FOUND')
      seen.add(key)
      orderedKeys.push(key)
    }
    const fingerprint = sha256(JSON.stringify({
      spaceId: space.id, repoKey, category: normalizedCategory, keys: [...orderedKeys].sort(),
    }))
    const existing = ledger.list().find(item => item.fingerprint === fingerprint)
    if (existing) return { created: false, duplicate: true, suggestion: present(existing) }

    const evidence = orderedKeys.map(key => available.get(key))
    const primary = evidence[0]
    const timestamp = now().toISOString()
    const intakeRecord = intakeStore?.listTakeovers?.().find(r => r.repoKey === repoKey && r.number === primary.number && r.spaceId === space.id)
    const record = {
      id: `sg-${fingerprint.slice(0, 24)}`,
      fingerprint,
      spaceId: space.id,
      spaceName: space.name,
      repoKey,
      number: primary.number,
      issueKey: primary.issueKey,
      url: intakeRecord?.url ?? intakeRecord?.issue?.url ?? null,
      category: normalizedCategory,
      categoryLabel: SUGGESTION_CATEGORY_LABELS[normalizedCategory],
      title: redactSensitiveText(titleText),
      proposal: redactSensitiveText(proposalText),
      impact: redactSensitiveText(text(impact)) || null,
      rationale: redactSensitiveText(text(rationale)) || null,
      evidence,
      evidenceCount: evidence.length,
      proposedBy: { sessionId: text(sessionId), role },
      createdAt: timestamp,
    }
    const added = ledger.add(record)
    return { created: added.created, duplicate: !added.created, suggestion: present(added.record) }
  }

  function list({ spaceIds = null } = {}) {
    const allowed = spaceIds == null ? null : new Set(spaceIds)
    return ledger.list()
      .filter(record => allowed === null || allowed.has(record.spaceId))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map(present)
  }

  function clearAll() { return ledger.clearAll() }

  return { collectEvidence, propose, list, clearAll }
}
