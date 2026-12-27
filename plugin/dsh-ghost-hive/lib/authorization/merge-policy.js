// #123 delivery authorization for one independent final candidate: exact repo + target branch + candidate.
// Reuses the user-owned action policy (manual / allowlist / model / full, forbidden first).
// Merge allowlists are branch-exact: a repo/task allow entry never authorizes a merge across branches.
import { resolveActionPolicy, isStartRepoKey, isStartTaskKey, mergeAllowTarget } from './start-policy.js'

const error = (code, message) => Object.assign(new Error(message), { code })
const isPlain = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const clipText = (value, limit) => { const text = String(value ?? ''); return text.length <= limit ? text : text.slice(0, limit) + '…' }

export function matchMergeAllowlist(repoKey, targetBranch, allowlist) {
  const entries = Array.isArray(allowlist) ? allowlist : []
  if (!isStartRepoKey(repoKey) || typeof targetBranch !== 'string' || targetBranch === '' || /[\s@]/.test(targetBranch)) {
    return { hit: false, matched: null, kind: null }
  }
  const exact = mergeAllowTarget(repoKey, targetBranch)
  return entries.includes(exact) ? { hit: true, matched: exact, kind: 'branch' } : { hit: false, matched: null, kind: null }
}

function requireStore(store) {
  if (!store || typeof store.policy !== 'function' || typeof store.revision !== 'function') {
    throw error('MERGE_POLICY_STORE_REQUIRED', '合入预设策略需要用户维护的授权策略存储。')
  }
}

/** Synchronous forbidden-only probe (used when registering a human approval; never calls a model). */
export function mergePolicyForbids({ store, repoKey, issueKey = null, spaceId = null } = {}) {
  requireStore(store)
  if (!isStartRepoKey(repoKey)) throw error('MERGE_POLICY_TARGET_INVALID', '合入策略目标必须是完整 host/owner/repo。')
  if (issueKey !== null && (typeof issueKey !== 'string' || !isStartTaskKey(issueKey))) throw error('MERGE_POLICY_TARGET_INVALID', '合入策略任务目标必须是完整 host/owner/repo#编号。')
  const resolved = resolveActionPolicy(store.policy(), { repoKey, issueKey: issueKey ?? undefined, spaceId: spaceId ?? undefined }, 'merge')
  return { forbidden: resolved.forbidden === true, source: resolved.forbiddenSourceRule ?? null, policyRevision: store.revision() }
}

export async function evaluateMergePolicy({
  store, repoKey, issueKey = null, spaceId = null, targetBranch, candidateCommit = null,
  authorizeModel = null, evidence = null,
} = {}) {
  requireStore(store)
  if (!isStartRepoKey(repoKey)) throw error('MERGE_POLICY_TARGET_INVALID', '合入策略目标必须是完整 host/owner/repo。')
  if (issueKey !== null && (typeof issueKey !== 'string' || !isStartTaskKey(issueKey))) throw error('MERGE_POLICY_TARGET_INVALID', '合入策略任务目标必须是完整 host/owner/repo#编号。')
  if (typeof targetBranch !== 'string' || targetBranch === '' || /[\s@]/.test(targetBranch)) throw error('MERGE_POLICY_TARGET_INVALID', '合入策略必须写明精确目标分支（不含空白或 @）。')
  if (candidateCommit !== null && (typeof candidateCommit !== 'string' || !/^[0-9a-f]{7,64}$/i.test(candidateCommit))) {
    throw error('MERGE_POLICY_TARGET_INVALID', '合入策略候选必须是精确的提交 SHA。')
  }
  const revision = store.revision()
  const resolved = resolveActionPolicy(store.policy(), { repoKey, issueKey: issueKey ?? undefined, spaceId: spaceId ?? undefined }, 'merge')
  const allowlistMatch = matchMergeAllowlist(repoKey, targetBranch, resolved.allowlist)
  const base = {
    action: 'merge', effect: 'confirm', reason: 'manual-confirmation-required',
    policyRevision: revision, repoKey, issueKey, spaceId, targetBranch, candidateCommit,
    mode: resolved.mode ?? null, modeSource: resolved.modeSource ?? null, modeSourceRule: resolved.modeSourceRule ?? null,
    forbidden: resolved.forbidden === true, forbiddenSource: resolved.forbiddenSource ?? null, forbiddenSourceRule: resolved.forbiddenSourceRule ?? null,
    allowlist: [...resolved.allowlist],
    evidence: {
      policy: {
        revision, mode: resolved.mode ?? null, modeSource: resolved.modeSource ?? null, modeSourceRule: resolved.modeSourceRule ?? null,
        forbidden: resolved.forbidden === true, forbiddenSourceRule: resolved.forbiddenSourceRule ?? null,
      },
      target: { repoKey, targetBranch, candidateCommit },
      allowlistMatch, model: null, source: isPlain(evidence) ? structuredClone(evidence) : null,
    },
  }
  if (base.forbidden) return { ...base, effect: 'deny', reason: 'forbidden' }
  if (resolved.mode === 'full') return { ...base, effect: 'allow', reason: 'full-authorization' }
  if (resolved.mode === 'allowlist') {
    return allowlistMatch.hit ? { ...base, effect: 'allow', reason: 'allowlist-hit' } : { ...base, effect: 'confirm', reason: 'allowlist-miss' }
  }
  if (resolved.mode === 'model') {
    if (allowlistMatch.hit) return { ...base, effect: 'allow', reason: 'allowlist-hit' }
    const model = await callMergeModel(authorizeModel, {
      repoKey, issueKey, spaceId, targetBranch, candidateCommit,
      policy: { mode: resolved.mode, modeSource: resolved.modeSource, modeSourceRule: resolved.modeSourceRule, allowlist: [...resolved.allowlist] },
      evidence: isPlain(evidence) ? structuredClone(evidence) : null,
    })
    base.evidence.model = { decision: model.decision, reason: model.reason, provider: model.provider, model: model.model }
    if (model.decision === 'allow') return { ...base, effect: 'allow', reason: 'model-approved' }
    if (model.decision === 'deny') return { ...base, effect: 'deny', reason: 'model-denied' }
    return { ...base, effect: 'confirm', reason: model.reason.startsWith('model-') ? model.reason : 'model-uncertain' }
  }
  return base
}

async function callMergeModel(authorizeModel, input) {
  if (typeof authorizeModel !== 'function') return { decision: 'uncertain', reason: 'model-unavailable', provider: null, model: null }
  let raw
  try { raw = await authorizeModel(input) } catch (caught) {
    return { decision: 'uncertain', reason: 'model-failure:' + (typeof caught?.code === 'string' ? caught.code : 'exception'), provider: null, model: null }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { decision: 'uncertain', reason: 'invalid-response', provider: null, model: null }
  const decision = raw.decision === 'allow' || raw.decision === 'deny' ? raw.decision : 'uncertain'
  const reason = typeof raw.reason === 'string' && raw.reason.trim() !== '' ? clipText(raw.reason.trim(), 300) : decision
  const provider = typeof raw.provider === 'string' && raw.provider.trim() !== '' ? raw.provider.trim() : null
  const model = typeof raw.model === 'string' && raw.model.trim() !== '' ? raw.model.trim() : null
  return { decision, reason, provider, model }
}
