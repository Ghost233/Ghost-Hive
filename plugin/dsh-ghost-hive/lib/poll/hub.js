import { parseRateLimit } from './rate-limit.js'
import { computeConsumerDelta } from './source.js'

export const DEFAULT_STAGGER_SLOTS = 6

function stableHash(text) {
  let hash = 2166136261
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

function asMs(value, fallback) {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.getTime()
  const numeric = Number(value)
  if (Number.isFinite(numeric) && numeric > 0) return numeric
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

/**
 * Shared source poller: one fetch per source per cycle, independent cursors and
 * error isolation per consumer, cross-repository stagger and rate-limit backoff.
 */
export function createPollHub(options = {}) {
  const clock = options.now ?? (() => new Date())
  const intervalMs = Number(options.intervalMs) > 0 ? Number(options.intervalMs) : 300_000
  const staggerSlots = Number(options.staggerSlots) >= 1 ? Math.min(1000, Math.floor(Number(options.staggerSlots))) : DEFAULT_STAGGER_SLOTS
  const baseDelayMs = Number(options.rateLimitBaseDelayMs) > 0 ? Number(options.rateLimitBaseDelayMs) : 30_000
  const sources = new Map()
  const consumers = new Map()
  const cursors = new Map()
  const rateLimits = new Map(Object.entries(options.initialRateLimits ?? {}).map(([k, v]) => [k, { ...v }]))
  const lastSuccessAt = new Map()
  const recoveredFromCooldown = new Set()
  const store = options.store ?? null
  const attempts = new Map()
  const inFlight = new Map()
  let disposed = false

  const nowMs = () => asMs(clock(), Date.now())
  const nowIso = () => new Date(nowMs()).toISOString()

  function normalizeSource(definition) {
    const key = String(definition.key ?? definition.sourceKey ?? '')
    if (!key) throw new Error('poll source requires key')
    const prior = sources.get(key)
    return {
      ...prior,
      ...definition,
      key,
      sourceKey: definition.sourceKey ?? prior?.sourceKey ?? key,
      repoKey: definition.repoKey ?? prior?.repoKey ?? key.split('#')[0],
      enabled: definition.enabled !== undefined ? definition.enabled !== false : (prior ? prior.enabled : true),
      optional: definition.optional === true,
    }
  }

  function defineSource(definition) {
    const normalized = normalizeSource(definition)
    sources.set(normalized.key, normalized)
    return sources.get(normalized.key)
  }

  function registerConsumer(consumer) {
    const id = String(consumer.id ?? '')
    if (!id) throw new Error('poll consumer requires id')
    const prior = consumers.get(id)
    consumers.set(id, {
      ...prior,
      ...consumer,
      id,
      sourceKey: consumer.sourceKey ?? prior?.sourceKey,
      enabled: consumer.enabled !== undefined ? consumer.enabled !== false : (prior ? prior.enabled : true),
    })
    return { id, sourceKey: consumers.get(id).sourceKey, setEnabled: enabled => setConsumerEnabled(id, enabled), unsubscribe: () => unregisterConsumer(id), dispose: () => unregisterConsumer(id) }
  }

  function unregisterConsumer(id) {
    consumers.delete(id)
    cursors.delete(id)
  }

  function setConsumerEnabled(id, enabled) {
    const consumer = consumers.get(id)
    if (consumer) consumer.enabled = enabled !== false
  }

  function subscribe(subscription = {}) {
    const hasStableId = subscription.id !== undefined && subscription.id !== null && String(subscription.id) !== ''
    const id = hasStableId ? String(subscription.id) : ('sub-' + Math.random().toString(36).slice(2))
    const kind = subscription.kind ?? 'subscription'
    const handle = registerConsumer({
      id,
      kind,
      persistCursor: subscription.persistCursor ?? (hasStableId && kind !== 'managed'),
      sourceKey: subscription.sourceKey ?? subscription.key,
      enabled: subscription.enabled !== false,
      handle: subscription.handle,
      onEvents: subscription.onEvents ?? subscription.handler ?? (async () => {}),
    })
    return { ...handle, id, sourceKey: consumers.get(id)?.sourceKey, setEnabled: enabled => setConsumerEnabled(id, enabled), unsubscribe: () => unregisterConsumer(id), dispose: () => unregisterConsumer(id) }
  }

  function removeSource(key) {
    return sources.delete(key)
  }

  function clearRateLimits() {
    rateLimits.clear()
    recoveredFromCooldown.clear()
    lastSuccessAt.clear()
    attempts.clear()
  }

  function resetRuntime() {
    clearRateLimits()
    cursors.clear()
  }

  function consumerCursorKey(id) { return 'consumer:' + id }

  function readConsumerCursor(consumer) {
    const id = consumer.id
    if (cursors.has(id)) return cursors.get(id)
    if (!consumer.persistCursor || typeof store?.get !== 'function') return null
    const saved = store.get(consumerCursorKey(id))
    if (saved?.consumerCursor && typeof saved.consumerCursor === 'object') {
      cursors.set(id, saved.consumerCursor)
      return saved.consumerCursor
    }
    return null
  }

  function writeConsumerCursor(consumer, cursor, atMs) {
    cursors.set(consumer.id, cursor)
    if (!consumer.persistCursor || typeof store?.save !== 'function') return
    const id = consumer.id
    const key = consumerCursorKey(id)
    const prior = store.get(key)
    store.save({
      ...(prior ?? {}),
      issueKey: key,
      initializedAt: prior?.initializedAt || cursor?.initializedAt || new Date(atMs).toISOString(),
      lastCheckedAt: new Date(atMs).toISOString(),
      lastSuccessAt: new Date(atMs).toISOString(),
      lastError: null,
      seenComments: prior?.seenComments ?? {},
      consumerCursor: cursor,
    })
  }

  function setSourceEnabled(key, enabled) {
    const existing = sources.get(key)
    if (existing) { existing.enabled = enabled !== false; return true }
    sources.set(key, normalizeSource({ key, enabled: enabled !== false }))
    return false
  }

  function consumersFor(source) {
    return [...consumers.values()].filter(consumer => consumer.sourceKey === source.key || consumer.sourceKey === source.sourceKey)
  }

  function staggerSlotFor(repoKey) {
    // Distinct repositories take distinct slots in sorted order when slots suffice.
    const repos = [...new Set([...sources.values()].map(item => item.repoKey))].sort()
    const index = repos.indexOf(repoKey)
    return (index >= 0 ? index : stableHash(String(repoKey))) % staggerSlots
  }

  function slotOffsetFor(source) {
    return staggerSlots > 1 ? Math.floor((staggerSlotFor(source.repoKey) * intervalMs) / staggerSlots) : 0
  }

  function lastSuccessMs(source) {
    if (lastSuccessAt.has(source.key)) return lastSuccessAt.get(source.key)
    const iso = typeof store?.get === 'function' ? store.get(source.key)?.lastSuccessAt : null
    const ms = iso ? Date.parse(iso) : NaN
    const value = Number.isFinite(ms) ? ms : 0
    lastSuccessAt.set(source.key, value)
    return value
  }

  function nextDueAt(source, atMs) {
    const slotOffset = slotOffsetFor(source)
    const currentSlot = Math.floor((atMs - slotOffset) / intervalMs) * intervalMs + slotOffset
    return currentSlot + intervalMs
  }

  function isScheduledDue(source, atMs) {
    if (recoveredFromCooldown.has(source.key)) return true
    const last = lastSuccessMs(source)
    const slotOffset = slotOffsetFor(source)
    const graceMs = intervalMs / staggerSlots
    const currentSlot = Math.floor((atMs - slotOffset) / intervalMs) * intervalMs + slotOffset
    if (atMs < currentSlot || atMs - currentSlot >= graceMs) return false
    return last < currentSlot
  }

  function hasActiveConsumers(source) {
    return consumersFor(source).some(consumer => consumer.enabled)
  }

  async function deliverConsumers(source, snapshot, atMs) {
    const results = {}
    for (const consumer of consumersFor(source)) {
      if (!consumer.enabled || disposed) continue
      const cursor = readConsumerCursor(consumer)
      try {
        if (consumer.kind === 'managed') {
          const value = await consumer.handle(snapshot, { now: atMs, nowIso: new Date(atMs).toISOString() })
          if (value?.consumerCursor !== undefined) writeConsumerCursor(consumer, value.consumerCursor, atMs)
          results[consumer.id] = { status: 'ok', value }
        } else {
          const delta = computeConsumerDelta(source.sourceKey ?? source.key, snapshot, cursor, new Date(atMs).toISOString())
          if (delta.events.length > 0) {
            if (typeof consumer.handle === 'function') await consumer.handle({ sourceKey: source.sourceKey, events: delta.events, snapshot, now: atMs })
            else await consumer.onEvents({ sourceKey: source.sourceKey, events: delta.events, cursor: delta.cursor, snapshot, now: atMs })
          }
          if (!cursor || delta.events.length > 0) writeConsumerCursor(consumer, delta.cursor, atMs)
          results[consumer.id] = { status: 'ok', delivered: delta.events.length }
        }
      } catch (error) {
        results[consumer.id] = { status: 'error', error: String(error?.message ?? error) }
      }
    }
    return results
  }

  function cooldownOutcome(source, atMs) {
    const limited = rateLimits.get(source.key) ?? rateLimits.get(source.repoKey)
    if (!limited) return null
    if (Number(limited.resetAt) <= atMs) {
      rateLimits.delete(source.key)
      const repoLimited = rateLimits.get(source.repoKey)
      const repoCooldownCleared = !repoLimited || Number(repoLimited.resetAt) <= atMs
      if (repoLimited && repoCooldownCleared) rateLimits.delete(source.repoKey)
      const remaining = rateLimits.get(source.key) ?? rateLimits.get(source.repoKey)
      if (remaining && Number(remaining.resetAt) > atMs) return { status: 'rate-limited', cooldown: true, resetAt: Number(remaining.resetAt), rateLimitSource: remaining.source ?? 'cooldown', rateLimitStatus: remaining.status ?? null, error: 'rate-limit-cooldown' }
      if (repoCooldownCleared) {
        for (const known of sources.values()) if (known.repoKey === source.repoKey) recoveredFromCooldown.add(known.key)
      } else {
        recoveredFromCooldown.add(source.key)
      }
      return null
    }
    return { status: 'rate-limited', cooldown: true, resetAt: Number(limited.resetAt), rateLimitSource: limited.source ?? 'cooldown', rateLimitStatus: limited.status ?? null, error: 'rate-limit-cooldown' }
  }

  async function pollSource(sourceInput, pollOptions = {}) {
    if (disposed) return { status: 'disabled', reason: 'disposed' }
    const source = defineSource(sourceInput)
    if (!source.enabled) return { status: 'disabled', reason: 'source-disabled' }
    if (source.optional && !hasActiveConsumers(source)) return { status: 'skipped', reason: 'no-active-consumers' }
    if (typeof source.fetch !== 'function') return { status: 'error', reason: 'source fetch missing' }

    const atMs = nowMs()
    const cooling = cooldownOutcome(source, atMs)
    if (cooling) return cooling
    if (pollOptions.scheduled === true && !isScheduledDue(source, atMs)) {
      return { status: 'not-due', reason: 'stagger-not-due', nextDueAt: nextDueAt(source, atMs) }
    }
    if (inFlight.has(source.key)) return inFlight.get(source.key)

    const run = (async () => {
      try {
        const snapshot = await source.fetch({ now: new Date(atMs), nowMs: atMs, sourceKey: source.sourceKey, signal: pollOptions.signal })
        lastSuccessAt.set(source.key, atMs)
        attempts.delete(source.key)
        rateLimits.delete(source.key)
        rateLimits.delete(source.repoKey)
        const consumerResults = await deliverConsumers(source, snapshot, atMs)
        return { status: 'ok', consumers: consumerResults, fetchedAt: atMs }
      } catch (error) {
        const nextAttempt = (attempts.get(source.key) ?? 0) + 1
        attempts.set(source.key, nextAttempt)
        const rate = error?.rateLimitInfo?.limited ? error.rateLimitInfo : parseRateLimit(error, atMs, { baseDelayMs, attempt: nextAttempt })
        if (rate.limited) {
          rateLimits.set(source.key, rate)
          rateLimits.set(source.repoKey, rate)
          return { status: 'rate-limited', cooldown: false, resetAt: rate.resetAt, rateLimitSource: rate.source, rateLimitStatus: rate.status ?? null, error: String(error?.message ?? error), pollStage: error?.pollStage ?? null }
        }
        return { status: 'error', reason: String(error?.message ?? error), error: error?.message ?? String(error), pollStage: error?.pollStage ?? null }
      }
    })()
    recoveredFromCooldown.delete(source.key)
    inFlight.set(source.key, run)
    try { return await run } finally { if (inFlight.get(source.key) === run) inFlight.delete(source.key) }
  }

  async function poll(pollOptions = {}) {
    for (const def of pollOptions.sources ?? []) defineSource(def)
    const outcomes = {}
    const out = { outcomes, checked: 0, changed: 0, skipped: 0, rateLimited: 0, errors: 0, results: {} }
    for (const source of sources.values()) {
      if (disposed) break
      if (!source.enabled) { outcomes[source.key] = { status: 'disabled', reason: 'source-disabled' }; continue }
      if (source.optional && !hasActiveConsumers(source)) { outcomes[source.key] = { status: 'skipped', reason: 'no-active-consumers' }; continue }
      const result = await pollSource(source, pollOptions)
      outcomes[source.key] = result
      out.results[source.key] = result
      if (result.status === 'ok') out.checked += 1
      else if (result.status === 'rate-limited') out.rateLimited += 1
      else if (result.status === 'error') out.errors += 1
      else out.skipped += 1
    }
    return out
  }

  function status() {
    return {
      sources: [...sources.values()].map(s => ({ key: s.key, sourceKey: s.sourceKey, repoKey: s.repoKey, enabled: s.enabled, optional: s.optional, lastSuccessAt: lastSuccessAt.get(s.key) ?? null })),
      consumers: [...consumers.values()].map(c => ({ id: c.id, kind: c.kind, sourceKey: c.sourceKey, enabled: c.enabled })),
      rateLimits: Object.fromEntries([...rateLimits.entries()].map(([k, v]) => [k, { resetAt: v.resetAt, source: v.source ?? null }])),
    }
  }

  function dispose() {
    disposed = true
    consumers.clear()
    cursors.clear()
    inFlight.clear()
  }

  return {
    defineSource,
    registerConsumer,
    unregisterConsumer,
    subscribe,
    setSourceEnabled,
    removeSource,
    clearRateLimits,
    resetRuntime,
    setConsumerEnabled,
    pollSource,
    poll,
    nextDueAt,
    knownSources: () => [...sources.values()].map(s => ({ ...s })),
    status,
    dispose,
    intervalMs,
    staggerSlots,
    schedulerIntervalMs: staggerSlots > 1 ? Math.max(1000, Math.floor(intervalMs / staggerSlots)) : intervalMs,
  }
}