// Start-action authorization orchestration (#104).
// - Only user-maintained policy/confirmations can change authority.
// - A synchronous peek() is for the scheduler's read-only preview/reservations.
// - preflight() warms decisions (including the optional authorization model).
// - recheck() re-evaluates the latest policy immediately before native dispatch.
import { resolveStartPolicy, matchStartAllowlist } from '../authorization/start-policy.js'
import { verifyStartSource } from './source.js'

const START_ERROR = (code, message) => Object.assign(new Error(message), { code })
const DISPLAY_MODE = { manual: '人工确认', allowlist: '白名单', model: '模型判断', full: '完全授权' }
export { DISPLAY_MODE }

export function createStartAuthorization({ store, readEvents, authorizeModel = null, now = () => Date.now() } = {}) {
  if (!store || typeof store.policy !== 'function' || typeof store.revision !== 'function') throw START_ERROR('START_AUTH_STORE_REQUIRED', '开工授权需要持久化策略存储。')
  const cache = new Map()
  const modelCache = new Map()
  let queue = Promise.resolve()
  const nowIso = () => new Date(typeof now === 'function' ? now() : Date.now()).toISOString()
  const targetOf = record => ({
    issueKey: `${record.repoKey}#${record.number}`,
    repoKey: record.repoKey,
    spaceId: record.spaceId ?? null,
  })
  function inputKey(record, revision, sourceFingerprint = '') {
    const intent = record?.startIntent ?? {}
    return [targetOf(record).issueKey, record?.id ?? '', record?.spaceId ?? '', intent.requested === true, intent.requestedAt ?? '', intent.sessionId ?? '', revision, sourceFingerprint].join('|')
  }
  async function callModel(input, cacheKey) {
    let hit = modelCache.get(cacheKey)
    if (hit) return hit.promise ? hit.promise : hit.value
    if (typeof authorizeModel !== 'function') return { decision: 'uncertain', reason: 'model-unavailable' }
    const promise = (async () => {
      let raw
      try { raw = await authorizeModel(input) } catch (caught) { return { decision: 'uncertain', reason: 'model-failure:' + (typeof caught?.code === 'string' ? caught.code : 'exception') } }
      if (!raw || typeof raw !== 'object') return { decision: 'uncertain', reason: 'invalid-response' }
      const decision = raw.decision === 'allow' || raw.decision === 'deny' ? raw.decision : 'uncertain'
      const reason = typeof raw.reason === 'string' && raw.reason.trim() !== '' ? raw.reason.trim().slice(0, 300) : decision
      return { decision, reason, provider: typeof raw.provider === 'string' ? raw.provider : null, model: typeof raw.model === 'string' ? raw.model : null }
    })()
    modelCache.set(cacheKey, { promise })
    const value = await promise
    modelCache.set(cacheKey, { value })
    return value
  }
  async function evaluate(record, { ignoreManual = false } = {}) {
    if (!record || typeof record.repoKey !== 'string' || !Number.isSafeInteger(record.number)) return { effect: 'deny', reason: 'invalid-target', policyRevision: store.revision() }
    const target = targetOf(record)
    const revision = store.revision()
    const resolved = resolveStartPolicy(store.policy(), target)
    const base = {
      policyRevision: revision, target, mode: resolved.mode, modeSource: resolved.modeSource,
      modeSourceRule: resolved.modeSourceRule, forbiddenSourceRule: resolved.forbiddenSourceRule,
      evidence: {
        policy: { revision, mode: resolved.mode, modeSource: resolved.modeSource, modeSourceRule: resolved.modeSourceRule, forbidden: resolved.forbidden, forbiddenSource: resolved.forbiddenSource, forbiddenSourceRule: resolved.forbiddenSourceRule },
        allowlistMatch: null, model: null, manual: null, source: null,
      },
    }
    if (resolved.forbidden) return { ...base, effect: 'deny', reason: 'forbidden', sourceFingerprint: null }
    if (record.issueState === 'CLOSED') return { ...base, effect: 'deny', reason: 'issue-closed', sourceFingerprint: null }
    if (record.scope?.state === 'cancelled') return { ...base, effect: 'deny', reason: 'scope-cancelled', sourceFingerprint: null }
    if (record.queue?.hold || record.hold?.active === true) return { ...base, effect: 'deny', reason: 'start-held', sourceFingerprint: null }
    const source = await verifyStartSource(record, { readEvents })
    base.evidence.source = source.evidence ? { ...source.evidence, ok: source.ok, pending: source.pending, reason: source.reason } : { ok: source.ok, pending: source.pending, reason: source.reason }
    if (!source.ok) return { ...base, effect: source.pending ? 'pending' : 'deny', reason: source.reason, sourceFingerprint: null }
    base.sourceFingerprint = source.fingerprint
    if (resolved.mode === 'full') return { ...base, effect: 'allow', reason: 'full-authorization' }
    let pendingReason = null
    if (resolved.mode === 'allowlist') {
      const match = matchStartAllowlist(target, resolved.allowlist)
      base.evidence.allowlistMatch = match
      if (match.hit) return { ...base, effect: 'allow', reason: 'allowlist-hit' }
      pendingReason = 'allowlist-miss'
    } else if (resolved.mode === 'model') {
      // Model mode always checks the whitelist first; model calls are reserved for misses.
      const match = matchStartAllowlist(target, resolved.allowlist)
      base.evidence.allowlistMatch = match
      if (match.hit) return { ...base, effect: 'allow', reason: 'allowlist-hit' }
      // Bind the model verdict to the EFFECTIVE policy for this target, not to unrelated
      // user-confirmation revisions: a human fallback must not trigger a duplicate model call.
      const policyKey = JSON.stringify({ mode: resolved.mode, modeSource: resolved.modeSource, forbidden: resolved.forbidden, allowlist: resolved.allowlist })
      const modelKey = [policyKey, target.issueKey, source.fingerprint, record.startIntent?.requestedAt ?? '', record.startIntent?.sessionId ?? ''].join('|')
      const model = await callModel({ record, policy: resolved, source, target }, modelKey)
      base.evidence.model = { decision: model.decision, reason: model.reason, provider: model.provider ?? null, model: model.model ?? null }
      if (model.decision === 'allow') return { ...base, effect: 'allow', reason: 'model-approved' }
      if (model.decision === 'deny') return { ...base, effect: 'deny', reason: 'model-denied' }
      pendingReason = model.reason.startsWith('model-') ? model.reason : 'model-uncertain'
    } else if (resolved.mode === 'manual') {
      pendingReason = 'manual-confirmation-required'
    } else {
      // Unknown persisted values fall back to human confirmation, never automatic allow.
      pendingReason = 'manual-confirmation-required'
    }
    if (!ignoreManual) {
      const manual = store.manualDecisions?.()[target.issueKey] ?? null
      if (manual && manual.usedAt === null && manual.fingerprint === source.fingerprint) {
        base.evidence.manual = { decision: manual.decision, recordedAt: manual.recordedAt ?? null }
        if (manual.decision === 'approved') return { ...base, effect: 'allow', reason: 'user-confirmed' }
        if (manual.decision === 'rejected') return { ...base, effect: 'deny', reason: 'user-rejected' }
      }
    }
    return { ...base, effect: 'confirm', reason: pendingReason }
  }
  function peek(record) {
    if (!record) return null
    let target
    try { target = targetOf(record) } catch { return null }
    const entry = cache.get(target.issueKey)
    const expected = inputKey(record, store.revision())
    if (!entry || entry.baseKey !== expected) return null
    return entry.decision
  }
  async function preflight(records = []) {
    const run = async () => {
      let changed = false
      const active = new Set()
      for (const record of Array.isArray(records) ? records : []) {
        if (!record || record.startIntent?.requested !== true) continue
        const issueKey = targetOf(record).issueKey
        active.add(issueKey)
        const decision = await evaluate(record)
        const baseKey = inputKey(record, decision.policyRevision)
        const before = cache.get(issueKey)
        if (!before || before.baseKey !== baseKey || JSON.stringify(before.decision) !== JSON.stringify(decision)) changed = true
        cache.set(issueKey, { baseKey, decision })
      }
      for (const key of [...cache.keys()]) if (!active.has(key)) { cache.delete(key); changed = true }
      return { changed, decisions: Object.fromEntries([...cache.entries()].map(([key, entry]) => [key, entry.decision])) }
    }
    const next = queue.then(run, run)
    queue = next.then(() => {}, () => {})
    return next
  }
  async function recheck(record) {
    const decision = await evaluate(record)
    if (decision.policyRevision === store.revision()) cache.set(targetOf(record).issueKey, { baseKey: inputKey(record, decision.policyRevision), decision })
    return decision
  }
  async function commitStarted(record, decision = null) {
    const current = decision ?? cache.get(targetOf(record).issueKey)?.decision ?? null
    if (!current || current.effect !== 'allow' || typeof current.sourceFingerprint !== 'string') throw START_ERROR('START_NOT_AUTHORIZED', '只有已获准的开工动作才能登记授权依据。')
    const at = nowIso()
    store.recordStarted({
      issueKey: current.target.issueKey, fingerprint: current.sourceFingerprint, at,
      decision: { effect: current.effect, reason: current.reason, mode: current.mode, modeSource: current.modeSource, modeSourceRule: current.modeSourceRule, forbiddenSourceRule: current.forbiddenSourceRule, policyRevision: current.policyRevision, evidence: structuredClone(current.evidence) },
    })
    cache.delete(current.target.issueKey)
    return { at, issueKey: current.target.issueKey }
  }
  async function manualDecision(issueKey, decision, records = []) {
    const record = (Array.isArray(records) ? records : []).find(item => item && `${item.repoKey}#${item.number}` === issueKey)
    if (!record) throw START_ERROR('START_CANDIDATE_NOT_FOUND', `没有找到工单 ${issueKey} 的接管记录。`)
    if (!['approved', 'rejected'].includes(decision)) throw START_ERROR('START_POLICY_DECISION_INVALID', '人工决定只接受确认（confirm）或拒绝（reject）。')
    const current = await evaluate(record, { ignoreManual: true })
    if (current.effect === 'allow') throw START_ERROR('START_ALREADY_AUTHORIZED', '当前有效策略已自动允许该开工，无需重复确认。')
    if (current.effect === 'deny' && current.reason === 'forbidden') throw START_ERROR('START_FORBIDDEN', '当前策略明确禁止该工单开工；先解除禁止，人工确认不会覆盖禁止。')
    if (current.effect === 'deny' && (typeof current.sourceFingerprint !== 'string' && (String(current.reason).startsWith('source-') || current.reason === 'no-start-intent' || current.reason === 'invalid-target'))) throw START_ERROR('START_SOURCE_INVALID', `开工来源未通过核实（${current.reason}），不能由人工确认替代原生用户来源。`)
    if (current.effect === 'deny') throw START_ERROR('START_NOT_AWAITING_CONFIRMATION', `当前授权判断为拒绝（${current.reason}），人工确认只处理待定询问。`)
    if (current.effect !== 'confirm' || typeof current.sourceFingerprint !== 'string') throw START_ERROR('START_NOT_AWAITING_CONFIRMATION', `当前工单尚不能人工确认（${current.reason ?? current.effect}）。`)
    store.recordManualDecision({ issueKey, fingerprint: current.sourceFingerprint, decision, recordedAt: nowIso() })
    cache.delete(issueKey)
    return { issueKey, decision, reason: current.reason, recordedAt: nowIso() }
  }
  function pending() {
    const rows = []
    for (const [, entry] of cache) {
      const d = entry.decision
      if (d.effect === 'confirm') rows.push({ issueKey: d.target.issueKey, reason: d.reason, mode: d.mode, policyRevision: d.policyRevision })
    }
    return rows.sort((a, b) => a.issueKey.localeCompare(b.issueKey))
  }
  function history(limit) { return store.history?.(limit) ?? [] }
  return { evaluate, preflight, recheck, peek, commitStarted, manualDecision, pending, history }
}
