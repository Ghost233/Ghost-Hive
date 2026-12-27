// Independent CLEANUP authorization (#126 / #184 M6/M8).
import { resolveActionPolicy, isStartRepoKey, isStartTaskKey } from './start-policy.js'

const error = (code, message) => Object.assign(new Error(message), { code })
const isPlain = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const clipText = (value, limit = 300) => { const text = String(value ?? ''); return text.length <= limit ? text : text.slice(0, limit) + '…' }

export function matchCleanupAllowlist(target = {}, allowlist) {
  const entries = Array.isArray(allowlist) ? allowlist : []
  if (target.issueKey && isStartTaskKey(target.issueKey) && entries.includes(target.issueKey)) return { hit: true, matched: target.issueKey, kind: 'task' }
  if (target.repoKey && isStartRepoKey(target.repoKey) && entries.includes(target.repoKey)) return { hit: true, matched: target.repoKey, kind: 'repo' }
  return { hit: false, matched: null, kind: null }
}

function requireStore(store) {
  if (!store || typeof store.policy !== 'function' || typeof store.revision !== 'function') {
    throw error('CLEANUP_POLICY_STORE_REQUIRED', '清理策略评估需要用户维护的授权策略存储。')
  }
}

function validateTarget(repoKey, issueKey) {
  if (!isStartRepoKey(repoKey)) throw error('CLEANUP_POLICY_TARGET_INVALID', '清理策略目标必须是完整 host/owner/repo。')
  if (issueKey !== null && !isStartTaskKey(issueKey)) throw error('CLEANUP_POLICY_TARGET_INVALID', '清理策略任务目标必须是完整 host/owner/repo#编号。')
}

export function cleanupPolicyForbids({ store, repoKey, issueKey = null, spaceId = null } = {}) {
  requireStore(store)
  validateTarget(repoKey, issueKey)
  const resolved = resolveActionPolicy(store.policy(), { repoKey, issueKey: issueKey ?? undefined, spaceId: spaceId ?? undefined }, 'cleanup')
  return { forbidden: resolved.forbidden === true, source: resolved.forbiddenSourceRule ?? null, policyRevision: store.revision() }
}

function baseDecision(store, repoKey, issueKey, spaceId, planDigest) {
  const revision = store.revision()
  const resolved = resolveActionPolicy(store.policy(), { repoKey, issueKey: issueKey ?? undefined, spaceId: spaceId ?? undefined }, 'cleanup')
  const allowlistMatch = matchCleanupAllowlist({ repoKey, issueKey }, resolved.allowlist)
  return {
    action: 'cleanup', effect: 'confirm', reason: 'manual-confirmation-required',
    policyRevision: revision, repoKey, issueKey, spaceId, planDigest,
    mode: resolved.mode ?? null, modeSource: resolved.modeSource ?? null, modeSourceRule: resolved.modeSourceRule ?? null,
    forbidden: resolved.forbidden === true, forbiddenSource: resolved.forbiddenSource ?? null, forbiddenSourceRule: resolved.forbiddenSourceRule ?? null,
    allowlist: [...resolved.allowlist], grant: null,
    _resolvedMode: resolved.mode, _allowlistHit: allowlistMatch.hit,
    evidence: {
      policy: { revision, mode: resolved.mode ?? null, modeSource: resolved.modeSource ?? null, forbidden: resolved.forbidden === true, forbiddenSourceRule: resolved.forbiddenSourceRule ?? null },
      allowlistMatch, model: null, grant: null, source: null,
    },
  }
}

function publicDecision(decision) {
  const { _resolvedMode, _allowlistHit, ...pub } = decision
  return pub
}

function manualGrantMatch({ grantStore, issueKey, planDigest, revision }) {
  if (!grantStore || typeof grantStore.findValidGrant !== 'function' || typeof planDigest !== 'string') return null
  const grant = grantStore.findValidGrant({ issueKey, planDigest, policyRevision: revision })
  return grant ? { id: grant.id, recordedAt: grant.recordedAt, expiresAt: grant.expiresAt } : null
}

function syncOutcome(base, { store, grantStore, planDigest, allowModelFallback }) {
  const grant = () => manualGrantMatch({ grantStore, issueKey: base.issueKey, planDigest, revision: base.policyRevision })
  if (base.forbidden) return { ...publicDecision(base), effect: 'deny', reason: 'forbidden' }
  const mode = base._resolvedMode
  if (mode === 'full') return { ...publicDecision(base), effect: 'allow', reason: 'full-authorization' }
  if (mode === 'allowlist' || (mode === 'model' && base._allowlistHit)) {
    if (base._allowlistHit) return { ...publicDecision(base), effect: 'allow', reason: 'allowlist-hit' }
  }
  const g = grant()
  if (g) return { ...publicDecision(base), effect: 'allow', reason: 'user-confirmed', grant: g, evidence: { ...base.evidence, grant: { id: g.id } } }
  if (mode === 'allowlist') return { ...publicDecision(base), effect: 'confirm', reason: 'allowlist-miss' }
  if (mode === 'model' && allowModelFallback) return { ...publicDecision(base), effect: 'confirm', reason: 'model-evaluation-required' }
  return publicDecision(base)
}

export function evaluateCleanupPolicySync({ store, grantStore = null, repoKey, issueKey = null, spaceId = null, planDigest = null } = {}) {
  requireStore(store)
  validateTarget(repoKey, issueKey)
  const base = baseDecision(store, repoKey, issueKey, spaceId, planDigest)
  return syncOutcome(base, { store, grantStore, planDigest, allowModelFallback: true })
}

async function callModel(authorizeModel, input) {
  if (typeof authorizeModel !== 'function') return { decision: 'uncertain', reason: 'model-unavailable', provider: null, model: null }
  let raw
  try { raw = await authorizeModel(input) } catch (caught) {
    return { decision: 'uncertain', reason: 'model-failure:' + (typeof caught?.code === 'string' ? caught.code : 'exception'), provider: null, model: null }
  }
  if (!isPlain(raw)) return { decision: 'uncertain', reason: 'invalid-response', provider: null, model: null }
  const decision = raw.decision === 'allow' || raw.decision === 'deny' ? raw.decision : 'uncertain'
  const reason = typeof raw.reason === 'string' && raw.reason.trim() !== '' ? clipText(raw.reason.trim()) : decision
  return {
    decision, reason,
    provider: typeof raw.provider === 'string' && raw.provider.trim() !== '' ? raw.provider : null,
    model: typeof raw.model === 'string' && raw.model.trim() !== '' ? raw.model : null,
  }
}

export async function evaluateCleanupPolicy({
  store, grantStore = null, repoKey, issueKey = null, spaceId = null, planDigest = null,
  evidence = null, authorizeModel = null, now = () => Date.now(),
} = {}) {
  requireStore(store)
  validateTarget(repoKey, issueKey)
  let base = baseDecision(store, repoKey, issueKey, spaceId, planDigest)
  if (isPlain(evidence)) base = { ...base, evidence: { ...base.evidence, source: structuredClone(evidence) } }
  if (base._resolvedMode !== 'model' || base.forbidden || base._allowlistHit) {
    return syncOutcome(base, { store, grantStore, planDigest, allowModelFallback: false })
  }
  const model = await callModel(authorizeModel, {
    action: 'cleanup', repoKey, issueKey, spaceId, planDigest,
    policy: { mode: base.mode, modeSource: base.modeSource, allowlist: [...base.allowlist] },
    evidence: isPlain(evidence) ? structuredClone(evidence) : null,
  })
  // Re-check policy revision/forbidden after model await: stale allow never survives tightening.
  const current = baseDecision(store, repoKey, issueKey, spaceId, planDigest)
  if (current.policyRevision !== base.policyRevision) {
    return { ...publicDecision(current), evidence: { ...current.evidence, model: { decision: model.decision, reason: model.reason, provider: model.provider, model: model.model } } }
  }
  base = { ...current, evidence: { ...current.evidence, model: { decision: model.decision, reason: model.reason, provider: model.provider, model: model.model } } }
  const pub = publicDecision(base)
  if (model.decision === 'allow') return { ...pub, effect: 'allow', reason: 'model-approved' }
  if (model.decision === 'deny') return { ...pub, effect: 'deny', reason: 'model-denied' }
  const fallback = manualGrantMatch({ grantStore, issueKey, planDigest, revision: base.policyRevision })
  if (fallback) return { ...pub, effect: 'allow', reason: 'user-confirmed', grant: fallback, evidence: { ...base.evidence, grant: { id: fallback.id } } }
  return { ...pub, effect: 'confirm', reason: model.reason.startsWith('model-') ? model.reason : 'model-uncertain' }
}