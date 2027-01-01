// Event-driven per-issue Git precheck cache for Ghost Hive capacity scheduling.
// Read paths (settings, preview, screenResume, resource validation) read ONLY
// from this in-memory map and never spawn Git subprocesses. Async loads are
// coalesced per issue, protected by invalidation generations, and backed up by
// a low-frequency reconciliation timer (default 15 minutes) that runs only
// when active, unpaused, and pending candidates exist.

export const DEFAULT_PRECHECK_RECONCILE_MS = 15 * 60 * 1000

export function precheckKeyOf(target) {
  if (!target) return ""
  const spaceId = typeof target.spaceId === "string" ? target.spaceId : ""
  const repoKey = typeof target.repoKey === "string" ? target.repoKey : ""
  const number = target.number ?? ""
  return `${spaceId}|${repoKey}#${number}`
}

function factsSignature(value) {
  if (!value) return "null"
  const standalone = value.standalone
    ? { ok: value.standalone.ok === true, code: value.standalone.code ?? null, error: value.standalone.error ?? null }
    : null
  const handoff = value.handoffProgress
    ? { from: value.handoffProgress.from ?? null, to: value.handoffProgress.to ?? null, progress: value.handoffProgress.progress ?? null }
    : null
  return JSON.stringify({
    headCommit: value.headCommit ?? null,
    commitProgress: value.commitProgress ?? null,
    progressFrom: value.progressFrom ?? null,
    progressTo: value.progressTo ?? null,
    handoff,
    standalone,
  })
}

export function createPrecheckCache({
  load,
  listItems = () => [],
  lookupItem = null,
  isPaused = () => false,
  canRun = () => true,
  onChange = null,
  reconcileIntervalMs = DEFAULT_PRECHECK_RECONCILE_MS,
  now = () => Date.now(),
} = {}) {
  if (typeof load !== "function") throw new TypeError("precheck cache requires a load function")
  const entries = new Map()
  const inFlight = new Map()
  const pendingRetry = new Map()
  const versions = new Map()
  let disposed = false
  let reconcileTimer = null

  const versionOf = (key) => versions.get(key) ?? 0
  const bumpVersion = (key) => {
    const next = versionOf(key) + 1
    versions.set(key, next)
    return next
  }

  function get(item) {
    if (!item) return null
    const key = typeof item === "string" ? item : precheckKeyOf(item)
    const entry = entries.get(key)
    if (!entry || entry.dirty) return null
    if (typeof item === "object" && item.fingerprint !== undefined && entry.fingerprint !== item.fingerprint) {
      return null
    }
    return entry.value
  }

  function isFresh(item) {
    return get(item) !== null
  }

  function markDirty(key) {
    bumpVersion(key)
    const existing = entries.get(key)
    if (existing) existing.dirty = true
  }

  function runLoad(item, { force = false, notify = true } = {}) {
    if (disposed || !item) return Promise.resolve(null)
    const key = precheckKeyOf(item)
    if (!key) return Promise.resolve(null)
    if (!force && isFresh(item)) return Promise.resolve(entries.get(key)?.value ?? null)
    const active = inFlight.get(key)
    if (active) {
      if (force || active.fingerprint !== item.fingerprint || active.version !== versionOf(key)) {
        pendingRetry.set(key, Boolean(pendingRetry.get(key)) || notify)
      }
      return active.promise
    }
    const startVersion = versionOf(key)
    const startFingerprint = item.fingerprint
    const task = (async () => {
      let latestValue = null
      let changed = false
      try {
        const loaded = await load(item)
        if (disposed) return null
        if (versionOf(key) !== startVersion) {
          // Invalidated while loading: discard stale result and rerun once.
          pendingRetry.set(key, Boolean(pendingRetry.get(key)) || notify)
          return null
        }
        const prev = entries.get(key)
        const nextSig = factsSignature(loaded)
        const hadCleanValue = Boolean(prev && !prev.dirty && prev.fingerprint === startFingerprint)
        if (!hadCleanValue || prev.signature !== nextSig) changed = true
        const stored = { ...loaded, checkedAt: now() }
        entries.set(key, {
          key,
          spaceId: item.spaceId ?? null,
          repoKey: item.repoKey ?? null,
          number: item.number ?? null,
          fingerprint: startFingerprint,
          version: startVersion,
          dirty: false,
          signature: nextSig,
          value: stored,
          checkedAt: stored.checkedAt,
        })
        latestValue = stored
        if (notify && changed && typeof onChange === "function" && canRun() && !isPaused()) {
          try { onChange([key]) } catch { /* listener errors must not break cache */ }
        }
      } catch {
        if (versionOf(key) === startVersion && !disposed) {
          // Fail closed without poisoning a good entry if load itself threw unexpectedly.
          pendingRetry.delete(key)
        }
      } finally {
        inFlight.delete(key)
        if (pendingRetry.has(key)) {
          const retryNotify = pendingRetry.get(key) === true
          pendingRetry.delete(key)
          if (!disposed && canRun() && !isPaused()) {
            const nextItem = typeof lookupItem === "function"
              ? lookupItem(item.repoKey, item.number, item.spaceId)
              : item
            if (nextItem) {
              latestValue = await runLoad(nextItem, { force: true, notify: retryNotify })
            }
          }
        }
      }
      return latestValue
    })()
    inFlight.set(key, { promise: task, version: startVersion, fingerprint: startFingerprint })
    return task
  }

  function ensure(item, { force = false, notify = false } = {}) {
    return runLoad(item, { force, notify })
  }

  async function ensureAll(items = listItems(), { onlyDirty = false, force = false, notify = false } = {}) {
    if (disposed || !canRun()) return []
    const list = Array.isArray(items) ? items.filter(Boolean) : []
    const targets = onlyDirty ? list.filter(item => !isFresh(item)) : list
    if (targets.length === 0) return []
    // Bound fan-out during a cold start or missed-event reconciliation.
    let index = 0
    const results = []
    async function worker() {
      while (index < targets.length && !disposed && canRun() && !isPaused()) {
        const i = index++
        results[i] = await runLoad(targets[i], { force, notify })
      }
    }
    await Promise.all(Array.from({ length: Math.min(2, targets.length) }, worker))
    return results
  }

  function schedule(items, { onlyDirty = true, force = false } = {}) {
    if (disposed || !canRun() || isPaused()) return false
    const list = Array.isArray(items) ? items.filter(Boolean) : []
    const targets = onlyDirty && !force ? list.filter(item => !isFresh(item)) : list
    if (targets.length === 0) return false
    void ensureAll(targets, { onlyDirty, force, notify: true })
    return true
  }

  function invalidateIssue(repoKey, number, { spaceId = null, reason = null, refresh = true } = {}) {
    if (typeof repoKey !== "string" || repoKey === "" || !Number.isSafeInteger(number)) {
      return { invalidated: false, keys: [] }
    }
    const matchedKeys = []
    if (spaceId !== null && spaceId !== undefined && spaceId !== "") {
      matchedKeys.push(precheckKeyOf({ spaceId, repoKey, number }))
    } else {
      for (const [key, entry] of entries.entries()) {
        if (entry.repoKey === repoKey && entry.number === number) matchedKeys.push(key)
      }
      const lookedUp = typeof lookupItem === "function" ? lookupItem(repoKey, number, null) : null
      if (lookedUp) {
        const k = precheckKeyOf(lookedUp)
        if (k && !matchedKeys.includes(k)) matchedKeys.push(k)
      }
    }
    const eligibleItem = typeof lookupItem === "function" ? lookupItem(repoKey, number, spaceId) : null
    // Guard against executionStore.update self-excitation: when a storage mutation
    // did not change any Git-relevant fingerprint field on a clean cached entry,
    // skip invalidation and do not trigger Git or tick.
    if ((reason === "execution-mutation" || reason === "store-mutation") && eligibleItem && isFresh(eligibleItem)) {
      return { invalidated: false, skipped: "unchanged-fingerprint", keys: [] }
    }
    for (const key of matchedKeys) markDirty(key)
    // Only spawn async Git when the ticket is actually eligible for precheck
    // (same predicate as listPrecheckItems: settled/standalone, active, unheld).
    if (refresh && eligibleItem && !disposed && canRun() && !isPaused()) {
      void runLoad(eligibleItem, { force: true, notify: true })
    }
    return { invalidated: matchedKeys.length > 0, keys: matchedKeys }
  }

  function invalidateSpace(spaceId, { refresh = true } = {}) {
    const matchedKeys = []
    for (const [key, entry] of entries.entries()) {
      if ((entry.spaceId ?? null) === (spaceId ?? null)) {
        markDirty(key)
        matchedKeys.push(key)
      }
    }
    if (refresh && !disposed && canRun() && !isPaused()) {
      const targets = listItems().filter(item => (item?.spaceId ?? null) === (spaceId ?? null))
      void ensureAll(targets, { force: true, notify: true })
    }
    return { invalidated: matchedKeys.length > 0, keys: matchedKeys }
  }

  function invalidateAll({ refresh = false } = {}) {
    const keys = [...entries.keys()]
    for (const key of keys) markDirty(key)
    if (refresh && !disposed && canRun() && !isPaused()) {
      const targets = listItems()
      void ensureAll(targets, { force: true, notify: true })
    }
    return { invalidated: keys.length > 0, keys }
  }

  async function reconcile() {
    if (disposed || !canRun() || isPaused()) return []
    const targets = listItems()
    if (!Array.isArray(targets) || targets.length === 0) return []
    return ensureAll(targets, { onlyDirty: false, force: true, notify: true })
  }

  if (Number.isFinite(reconcileIntervalMs) && reconcileIntervalMs > 0) {
    reconcileTimer = setInterval(() => {
      if (disposed || !canRun() || isPaused()) return
      void reconcile()
    }, reconcileIntervalMs)
    reconcileTimer.unref?.()
  }

  function dispose() {
    disposed = true
    if (reconcileTimer !== null) clearInterval(reconcileTimer)
    reconcileTimer = null
    pendingRetry.clear()
  }

  return {
    get,
    isFresh,
    versionOf,
    ensure,
    ensureAll,
    schedule,
    invalidateIssue,
    invalidateSpace,
    invalidateAll,
    reconcile,
    dispose,
  }
}
