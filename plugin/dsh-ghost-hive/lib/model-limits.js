// Model-service limit & auth handling for Ghost Hive (T54b, issue #74).
// Pure deterministic code: no model, no daemon, no GitHub, no provider calls.
// It reads ONLY durable evidence already recorded on the execution
// registration (structured delivery failure receipts, redacted error text,
// lastError, compaction markers) and classifies model-service failures into
// four classes with distinct recovery policies:
//
//  - transient:       short-lived provider fault  -> exponential backoff;
//  - rate-limited:    explicit throttling         -> respect the Retry-After
//                     time (numeric seconds AND HTTP-date, never truncated);
//  - quota-exhausted: shared quota is exhausted   -> defer (暂缓) — never auto
//                     top-up, never switch provider, never add payment;
//  - auth-config:     credential/configuration    -> stop automatic retry and
//                     prompt the human; nothing auto recovers this class.
//
// Cross-task (Q95): a verified provider identity from native receipts
// (request/context provider, persisted on the delivery receipt) groups
// failures by SAME SPACE + SAME PROVIDER ROUTE, so a shared-subscription
// quota exhaustion also holds back not-yet-run tasks of that source while an
// independently verified source proceeds. Provider identity is never guessed
// from names or body text; without a verifiable identity no cross-task
// aggregation happens. Model names never imply a shared subscription.
//
// Hard boundaries (acceptance of #74): this module NEVER changes a user-set
// capacity limit, NEVER switches provider/model, NEVER pays, and NEVER lifts a
// human stop. It only READS records and computes wait decisions; every write
// path stays with the existing stores and explicit human actions.

export const MODEL_LIMIT_CLASSES = new Set(['transient', 'rate-limited', 'quota-exhausted', 'auth-config'])

// Inbox lane per class. Only 'action' proactively reminds the manager (#59
// reminder lanes): auth/quota need a human decision; rate/transient recover on
// their own and stay visible as system bookkeeping (同源聚合、不刷屏).
export const MODEL_LIMIT_LANES = {
  'transient': 'system',
  'rate-limited': 'system',
  'quota-exhausted': 'action',
  'auth-config': 'action',
}

// Deterministic wait schedule. The waits only gate AUTOMATIC backfill; an
// explicit human dispatch always goes through. A server-provided Retry-After
// is honored verbatim — never truncated to a local cap.
export const TRANSIENT_BASE_MS = 15_000
export const TRANSIENT_MAX_MS = 10 * 60_000
export const RATE_LIMIT_DEFAULT_MS = 30_000
export const QUOTA_DEFER_MS = 30 * 60_000

// Strong auth evidence (401 / key / credential vocabulary) is checked before
// quota; weak 403/forbidden is checked AFTER quota vocabulary, because provider
// quota failures are often delivered as 403 (e.g. insufficient_quota bodies).
const AUTH_STRONG_PATTERNS = [
  /\b401\b/,
  /invalid[_ -]?(api[_ -]?)?key/i,
  /incorrect[_ ]api[_ ]key/i,
  /unauthori[sz]ed/i,
  /authentication\s*(failed|error|required)/i,
  /invalid_token/i,
  /credential/i,
  /认证(错误|失败)/,
  /凭据(无效|错误|失效)/,
]
const AUTH_WEAK_PATTERNS = [
  /\b403\b/,
  /forbidden/i,
]
const QUOTA_PATTERNS = [
  /insufficient[_ -]?quota/i,
  /quota\s*(exceeded|exhausted|depleted|已耗尽)/i,
  /(exceeded|exhausted|depleted)\s*quota/i,
  /shared[_ -]?quota/i,
  /insufficient[_ -]?(balance|funds|credits)/i,
  /余额不足/,
  /额度(已)?(耗尽|不足|用尽)/,
  /shared usage limit/i,
]
const RATE_PATTERNS = [
  /\b429\b/,
  /rate[_ -]?limit/i,
  /too many requests/i,
  /throttl/i,
  /限流/,
  /retry[-_ ]?after/i,
]
const TRANSIENT_PATTERNS = [
  /\b500\b/, /\b502\b/, /\b503\b/, /\b504\b/,
  /internal server error/i,
  /bad gateway/i,
  /service unavailable/i,
  /gateway timeout/i,
  /overloaded/i,
  /temporar(il)?y\s+(unavailable|unreachable)/i,
  /try again later/i,
  /timed?\s*out/i,
  /timeout/i,
  /econnreset/i, /econnrefused/i, /etimedout/i, /eai_again/i,
  /socket hang\s*up/i,
  /connection\s+(reset|refused|aborted|closed)/i,
  /短时故障/,
]

// Retry-After hints: a quoted value (JSON bodies), a bare number of seconds,
// or a readable HTTP-date (RFC 7231 IMF-fixdate). Both explicit forms are
// honored verbatim; anything unparseable falls back to the default wait.
const RETRY_AFTER_QUOTED = /retry[-_ ]?after[:\s]*"([^"]*)"/i
const RETRY_AFTER_SECONDS = /retry[-_ ]?after[:\s]*(\d{1,7})(?:\s*(?:s|sec|seconds)\b)?/i
const RETRY_AFTER_HTTP_DATE = /retry[-_ ]?after[:\s]*([A-Za-z]{3},\s+\d{1,2}\s+[A-Za-z]{3}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+GMT)/i

function parseRetryAfterHint(raw) {
  const value = String(raw ?? '').trim()
  if (value === '') return {}
  if (/^\d+$/.test(value)) {
    const seconds = Number.parseInt(value, 10)
    return Number.isSafeInteger(seconds) && seconds >= 0 ? { retryAfterSeconds: seconds } : {}
  }
  const at = Date.parse(value)
  return Number.isNaN(at) ? {} : { retryAfterAt: new Date(at).toISOString() }
}

function retryAfterHintOf(text) {
  const haystack = String(text ?? '').slice(0, 4000)
  const quoted = haystack.match(RETRY_AFTER_QUOTED)
  if (quoted !== null) {
    const hint = parseRetryAfterHint(quoted[1])
    if (hint.retryAfterSeconds !== undefined || hint.retryAfterAt !== undefined) return hint
  }
  const seconds = haystack.match(RETRY_AFTER_SECONDS)
  if (seconds !== null) return { retryAfterSeconds: Number.parseInt(seconds[1], 10) }
  const httpDate = haystack.match(RETRY_AFTER_HTTP_DATE)
  if (httpDate !== null) return parseRetryAfterHint(httpDate[1])
  return {}
}

function matchesAny(patterns, text) {
  return patterns.some(pattern => pattern.test(text))
}

/**
 * Classify one model-service error text. Returns { class, retryAfterSeconds?,
 * retryAfterAt? } or null when the text is not a recognizable model-service
 * failure (callers keep their existing behaviour for unrelated errors).
 */
export function classifyModelServiceError(text) {
  if (typeof text !== 'string' || text.trim() === '') return null
  const haystack = text.slice(0, 4000)
  if (matchesAny(AUTH_STRONG_PATTERNS, haystack)) return { class: 'auth-config' }
  if (matchesAny(QUOTA_PATTERNS, haystack)) return { class: 'quota-exhausted' }
  if (matchesAny(AUTH_WEAK_PATTERNS, haystack)) return { class: 'auth-config' }
  if (matchesAny(RATE_PATTERNS, haystack)) return { class: 'rate-limited', ...retryAfterHintOf(haystack) }
  if (matchesAny(TRANSIENT_PATTERNS, haystack)) return { class: 'transient' }
  return null
}

/**
 * Structured classification for persisting on the delivery receipt: only the
 * trusted type, never raw error text. Returns { class, retryAfterSeconds?,
 * retryAfterAt? } or null.
 */
export function structuredFailureOf(text) {
  const classified = classifyModelServiceError(text)
  if (classified === null) return null
  const structured = { class: classified.class }
  if (classified.retryAfterSeconds !== undefined && classified.retryAfterSeconds !== null) structured.retryAfterSeconds = classified.retryAfterSeconds
  if (classified.retryAfterAt !== undefined && classified.retryAfterAt !== null) structured.retryAfterAt = classified.retryAfterAt
  return structured
}

// Delivery evidence that counts as a model-failure signal. A structured
// `modelFailure` receipt (written by syncExecution from the native turn/end
// reason, classified BEFORE redaction) is authoritative; otherwise the
// redacted endError / prompt-time error text is classified here. Provider and
// model come from the receipt's own turn/request attribution (persisted by
// syncExecution) — never guessed from names or body text.
function deliverySignals(record) {
  // Recovery boundary (per record): only the window AFTER the most recent
  // COMPLETED round counts. A later successful round proves recovery.
  const deliveries = record?.deliveries ?? []
  let lastCompleted = -1
  for (let index = 0; index < deliveries.length; index += 1) {
    if (deliveries[index]?.endKind === 'completed') lastCompleted = index
  }
  const window = lastCompleted < 0 ? deliveries : deliveries.slice(lastCompleted + 1)
  const signals = []
  for (const delivery of window) {
    const provider = typeof delivery?.provider === 'string' && delivery.provider !== '' ? delivery.provider : null
    const model = typeof delivery?.model === 'string' && delivery.model !== '' ? delivery.model : null
    const structured = delivery?.modelFailure && MODEL_LIMIT_CLASSES.has(delivery.modelFailure.class) ? delivery.modelFailure : null
    const at = delivery?.endedAt ?? structured?.at ?? delivery?.acceptedAt ?? delivery?.requestedAt ?? null
    if (structured !== null) {
      signals.push({
        class: structured.class,
        retryAfterSeconds: structured.retryAfterSeconds ?? null,
        retryAfterAt: structured.retryAfterAt ?? null,
        provider, model, at,
        origin: 'delivery:' + delivery.id,
      })
      continue
    }
    const text = typeof delivery?.endError === 'string' && delivery.endError !== '' ? delivery.endError
      : (delivery?.endKind === 'error' || delivery?.status === 'unknown' || delivery?.status === 'rejected') && typeof delivery?.error === 'string' ? delivery.error
      : null
    if (text !== null) signals.push({ text, provider, model, at, origin: 'delivery:' + delivery.id })
  }
  return signals
}

function recordSignals(record) {
  const signals = deliverySignals(record)
  const deliveries = record?.deliveries ?? []
  let lastCompletedAt = null
  for (let index = deliveries.length - 1; index >= 0; index -= 1) {
    if (deliveries[index]?.endKind === 'completed') {
      lastCompletedAt = deliveries[index]?.endedAt ?? deliveries[index]?.acceptedAt ?? deliveries[index]?.requestedAt ?? null
      break
    }
  }
  const lastErrorAt = Date.parse(record?.lastError?.at ?? '')
  if (typeof record?.lastError?.message === 'string' && record.lastError.message !== ''
    && (lastCompletedAt === null || (!Number.isNaN(lastErrorAt) && lastErrorAt > Date.parse(lastCompletedAt)))) {
    signals.push({ text: record.lastError.message, provider: null, model: null, at: record.lastError.at ?? null, origin: 'lastError' })
  }
  const compactionAt = Date.parse(record?.compaction?.lastAt ?? '')
  if (typeof record?.compaction?.lastError === 'string' && record.compaction.lastError !== ''
    && (lastCompletedAt === null || (!Number.isNaN(compactionAt) && compactionAt > Date.parse(lastCompletedAt)))) {
    signals.push({ text: record.compaction.lastError, provider: null, model: null, at: record.compaction.lastAt ?? null, origin: 'compaction' })
  }
  return signals
}

function classifySignal(signal) {
  if (signal.class !== undefined && signal.class !== null) return signal
  const classified = classifyModelServiceError(signal.text)
  return classified === null ? null : { ...signal, ...classified, retryAfterSeconds: classified.retryAfterSeconds ?? null, retryAfterAt: classified.retryAfterAt ?? null }
}

/**
 * Per-class aggregates of every model-limit signal recorded on one execution
 * registration, ordered by the LAST occurrence of each class: { class, at,
 * retryAfterSeconds?, retryAfterAt?, provider, model, origin, occurrences }.
 * occurrences counts every recorded signal of the SAME class (backoff schedule
 * input, 同源聚合). Only real registered evidence is read.
 */
export function modelLimitSignalsOf(record) {
  const signals = []
  for (const signal of recordSignals(record)) {
    const classified = classifySignal(signal)
    if (classified !== null) signals.push(classified)
  }
  const byClass = new Map()
  for (const signal of signals) {
    const bucket = byClass.get(signal.class) ?? []
    bucket.push(signal)
    byClass.set(signal.class, bucket)
  }
  const aggregates = []
  for (const bucket of byClass.values()) {
    const latest = bucket.at(-1)
    aggregates.push({
      class: latest.class,
      at: latest.at,
      retryAfterSeconds: latest.retryAfterSeconds ?? null,
      retryAfterAt: latest.retryAfterAt ?? null,
      provider: latest.provider ?? null,
      model: latest.model ?? null,
      origin: latest.origin,
      occurrences: bucket.length,
      lastIndex: signals.indexOf(latest),
    })
  }
  // Order by each class's LAST occurrence, not first-seen Map insertion order:
  // for an A/B/A sequence the latest class must be A.
  aggregates.sort((a, b) => a.lastIndex - b.lastIndex)
  return aggregates.map(({ lastIndex, ...aggregate }) => aggregate)
}

/** Latest model-limit evidence on one execution registration (or null). */
export function modelLimitEvidenceOf(record) {
  return modelLimitSignalsOf(record).at(-1) ?? null
}

/**
 * Decide the automatic-path wait for one evidence snapshot. Deterministic in
 * `now` (milliseconds since epoch, injectable for tests):
 *  - transient       -> exponential backoff by occurrence, capped;
 *  - rate-limited    -> EXACTLY the server Retry-After (numeric seconds or
 *                       HTTP-date) when present — never truncated; else default;
 *  - quota-exhausted -> fixed defer window (re-check only; resolving needs a human);
 *  - auth-config     -> prompt-user: no automatic wait can ever recover it.
 */
export function planModelLimitWait(evidence, { now = Date.now(), at = null } = {}) {
  // Multiple concurrent errors of one source: EVERY still-applicable explicit
  // server Retry-After is a LOWER bound. A newer, shorter failure must never
  // shorten an older wait, so the plan is the LATEST valid deadline among them.
  // Each item is anchored at its OWN evidence time.
  if (Array.isArray(evidence)) {
    const plans = evidence.map(item => {
      const itemAt = Date.parse(item?.at ?? '')
      return planModelLimitWait(item, { now, at: Number.isNaN(itemAt) ? null : itemAt })
    }).filter(plan => plan !== null)
    if (plans.length === 0) return null
    // auth-config has no deadline but needs a human: it outranks every timed wait.
    const urgent = plans.find(plan => plan.action === 'prompt-user')
    if (urgent) return { ...urgent, merged: plans.length }
    let latest = plans[0]
    for (const plan of plans.slice(1)) {
      if (plan.waitUntil !== null && (latest.waitUntil === null || Date.parse(plan.waitUntil) > Date.parse(latest.waitUntil))) latest = plan
    }
    return { ...latest, merged: plans.length }
  }
  if (!evidence || !MODEL_LIMIT_CLASSES.has(evidence.class)) return null
  // The wait is anchored to the EVIDENCE time (when the failure was recorded),
  // not to whenever this function runs — otherwise the window would be pushed
  // forward forever and the gate would never expire.
  const anchor = Number.isFinite(at) ? at : now
  const occurrences = Math.max(1, Number.isSafeInteger(evidence.occurrences) ? evidence.occurrences : 1)
  if (evidence.class === 'auth-config') {
    return {
      action: 'prompt-user',
      class: evidence.class,
      waitUntil: null,
      reason: '模型服务认证/配置错误，自动重试已停止；请人工检查凭据与配置（不会自动更换供应商、模型或产生额外付费）',
    }
  }
  let waitMs
  let action
  if (evidence.class === 'transient') {
    action = 'backoff'
    waitMs = Math.min(TRANSIENT_BASE_MS * 2 ** (occurrences - 1), TRANSIENT_MAX_MS)
  } else if (evidence.class === 'rate-limited') {
    action = 'respect-retry-after'
    const retryAt = Date.parse(evidence.retryAfterAt ?? '')
    if (!Number.isNaN(retryAt)) waitMs = Math.max(0, retryAt - anchor)
    else if (evidence.retryAfterSeconds !== null && evidence.retryAfterSeconds !== undefined) waitMs = evidence.retryAfterSeconds * 1000
    else waitMs = RATE_LIMIT_DEFAULT_MS
  } else {
    action = 'defer'
    waitMs = QUOTA_DEFER_MS
  }
  const waitUntil = new Date(anchor + waitMs).toISOString()
  const reasons = {
    'backoff': `模型服务短时故障，按第 ${occurrences} 次退避至 ${waitUntil} 后再允许自动补发`,
    'respect-retry-after': `模型服务限流，遵守 Retry-After 至 ${waitUntil} 后再允许自动补发`,
    'defer': `共享模型额度耗尽，暂缓至 ${waitUntil} 复查；不会自动扩容、更换供应商或额外付费`,
  }
  return { action, class: evidence.class, waitUntil, waitMs, reason: reasons[action] }
}

/**
 * Automatic-dispatch gate for ONE execution registration. Returns null when the
 * automatic path may proceed; otherwise { reason, detail, waitUntil } — a stable,
 * aggregate skip reason per class (同源聚合: repeated ticks return the same
 * reason, never one notification per failure). auth-config blocks until a human
 * explicitly retries (which clears the recorded error); the timed classes only
 * block until their wait expires.
 */
export function modelLimitGateOf(record, { now = Date.now(), recoveredAt = null } = {}) {
  // Source-level recovery: a successful round on the SAME verified source after
  // the failure proves the shared resource works again, so older signals are
  // no longer active for this record either.
  const signals = modelLimitSignalsOf(record).filter(signal => {
    if (recoveredAt === null) return true
    const at = Date.parse(signal.at ?? '')
    return Number.isNaN(at) || at >= recoveredAt
  })
  if (signals.length === 0) return null
  const evidence = signals.at(-1)
  // Every active signal of this record participates: a later short failure does
  // not shorten an older explicit Retry-After wait (see planModelLimitWait).
  const plan = planModelLimitWait(signals, { now })
  const waiting = plan.waitUntil !== null && Date.parse(plan.waitUntil) > now
  if (plan.action === 'prompt-user') {
    return { reason: 'model-limit-user', detail: plan.reason, waitUntil: null, class: evidence.class }
  }
  if (waiting) {
    return {
      reason: evidence.class === 'quota-exhausted' ? 'model-limit-defer' : 'model-limit-backoff',
      detail: plan.reason,
      waitUntil: plan.waitUntil,
      class: evidence.class,
    }
  }
  return null
}

// ---- Cross-task shared-source gating (Q95) --------------------------------

/**
 * Verified source key for cross-task aggregation: SAME SPACE + SAME PROVIDER
 * ROUTE. A provider identity is only verifiable when it came from a native
 * receipt (delivery attribution / registered intake model) AND the caller
 * confirms it against the Host's CURRENT provider binding (registered route =
  * one configured subscription). Model names never imply a shared subscription;
 * unknown or unverifiable identity -> null (never aggregate across tasks).
 */
export function modelLimitSourceKeyOf(spaceId, provider) {
  if (typeof spaceId !== 'string' || spaceId === '') return null
  if (typeof provider !== 'string' || provider === '') return null
  return spaceId + ':' + provider
}

function pushSourceBucket(map, key) {
  let bucket = map.get(key)
  if (bucket === undefined) { bucket = { signals: [], completions: [] }; map.set(key, bucket) }
  return bucket
}

/**
 * Group every model-limit signal of these execution records by verified source
 * key. A signal is ACTIVE unless a COMPLETED round on the SAME source happened
 * after it (recovery is source-level: a later success on any task of that
 * provider proves the shared resource recovered). Signals without a parseable
 * time stay active only while the source has no completions at all.
 * Returns Map<key, activeSignals[]>; keys are spaceId:provider.
 */
export function sharedModelLimitStateOf(records) {
  const bySource = new Map()
  for (const record of records ?? []) {
    const spaceId = record?.spaceId ?? null
    for (const delivery of record?.deliveries ?? []) {
      if (delivery?.endKind !== 'completed') continue
      const key = modelLimitSourceKeyOf(spaceId, delivery?.provider ?? null)
      if (key === null) continue
      const at = Date.parse(delivery?.endedAt ?? delivery?.acceptedAt ?? delivery?.requestedAt ?? '')
      if (!Number.isNaN(at)) pushSourceBucket(bySource, key).completions.push(at)
    }
    for (const signal of recordSignals(record)) {
      const classified = classifySignal(signal)
      if (classified === null) continue
      const key = modelLimitSourceKeyOf(spaceId, classified.provider ?? null)
      if (key === null) continue // no verifiable source identity: never shared
      pushSourceBucket(bySource, key).signals.push({ ...classified, recordId: record.id })
    }
  }
  const state = new Map()
  for (const [key, bucket] of bySource) {
    const survivors = bucket.signals.filter(signal => {
      const at = Date.parse(signal.at ?? '')
      if (Number.isNaN(at)) return bucket.completions.length === 0
      return !bucket.completions.some(completedAt => completedAt > at)
    })
    const latestCompletion = bucket.completions.length > 0 ? Math.max(...bucket.completions) : null
    state.set(key, { active: survivors, latestCompletion })
  }
  return state
}

/** Convenience view: Map<key, activeSignals[]> (see sharedModelLimitStateOf). */
export function sharedModelLimitSignalsOf(records) {
  const active = new Map()
  for (const [key, entry] of sharedModelLimitStateOf(records)) if (entry.active.length > 0) active.set(key, entry.active)
  return active
}

/**
 * Cross-task automatic gate for ONE verified source (same space + provider).
 * `verifiedProviders`, when given, must confirm the provider id against the
 * Host's CURRENT provider binding; an unverifiable provider never gates other
 * tasks. The skip reason is generic and names only the provider route — never
 * another task's title, key or details, and nothing across spaces.
 */
export function sharedModelLimitGate({ records = [], spaceId, provider, now = Date.now(), verifiedProviders = null } = {}) {
  if (typeof provider !== 'string' || provider === '') return null
  if (typeof verifiedProviders === 'function' && !verifiedProviders(provider)) return null
  const key = modelLimitSourceKeyOf(spaceId, provider)
  if (key === null) return null
  const active = sharedModelLimitSignalsOf(records).get(key) ?? []
  if (active.length === 0) return null
  // EVERY still-applicable signal of this source is a lower bound: a newer,
  // shorter failure never shortens an older explicit Retry-After wait.
  const plan = planModelLimitWait(active, { now })
  if (plan === null) return null
  if (plan.action === 'prompt-user') {
    return { reason: 'model-limit-shared-user', detail: plan.reason + `（来源 ${provider}）`, waitUntil: null, class: plan.class }
  }
  const waiting = plan.waitUntil !== null && Date.parse(plan.waitUntil) > now
  if (!waiting) return null
  return {
    reason: plan.class === 'quota-exhausted' ? 'model-limit-shared-defer' : 'model-limit-shared-backoff',
    detail: plan.reason + `（来源 ${provider}）`,
    waitUntil: plan.waitUntil,
    class: plan.class,
  }
}

export default {
  classifyModelServiceError, structuredFailureOf,
  modelLimitSignalsOf, modelLimitEvidenceOf, planModelLimitWait, modelLimitGateOf,
  modelLimitSourceKeyOf, sharedModelLimitSignalsOf, sharedModelLimitGate,
}
