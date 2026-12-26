// Host lifecycle driver for automatic work-record recovery. Lives beside the
// plugin fiber: startup catches pending records left by a previous run, periodic
// ticks resume transient failures, and dispose stops both timers. A run is
// single-flight so rapid ticks never overlap; no model/session is involved.

export function createWorkRecordRecoveryService({ run, intervalMs = 60_000, startupDelayMs = 0, logger = null } = {}) {
  if (typeof run !== 'function') throw new Error('work-record recovery service requires a run function')
  if (typeof intervalMs !== 'number' || !Number.isFinite(intervalMs) || intervalMs < 0) throw new Error('work-record recovery intervalMs must be a non-negative finite number')
  if (typeof startupDelayMs !== 'number' || !Number.isFinite(startupDelayMs) || startupDelayMs < 0) throw new Error('work-record recovery startupDelayMs must be a non-negative finite number')
  let startup = null
  let timer = null
  let running = null
  let controller = null
  let disposed = false

  function trigger() {
    if (disposed) return Promise.resolve({ results: [], pending: [], skipped: [], disposed: true })
    if (running) return running
    // Start through a resolved promise: run() is invoked in a microtask, after
    // the handle is assigned. A synchronous runner throw is still caught and
    // finally always compares against an initialized handle. Dispose before the
    // microtask starts cancels it; dispose during a run aborts its signal so
    // request-gated work stops instead of beginning another round.
    let current = null
    current = Promise.resolve().then(() => {
      if (disposed) return { results: [], pending: [], skipped: [], disposed: true }
      controller = new AbortController()
      return run({ signal: controller.signal })
    })
      .catch(error => {
        try { logger?.warn?.('dsh-ghost-hive work-record recovery: ' + String(error?.message ?? error)) } catch { /* logger optional */ }
        return { results: [], pending: [], skipped: [], failed: true }
      })
      .finally(() => {
        if (running === current) { running = null; controller = null }
      })
    running = current
    return current
  }

  function start() {
    if (disposed || startup || timer) return
    startup = setTimeout(() => { startup = null; void trigger() }, startupDelayMs)
    startup.unref?.()
    if (intervalMs > 0) {
      timer = setInterval(() => { void trigger() }, intervalMs)
      timer.unref?.()
    }
  }

  function dispose() {
    disposed = true
    controller?.abort()
    if (startup) clearTimeout(startup)
    if (timer) clearInterval(timer)
    startup = null
    timer = null
  }

  return {
    start, trigger, dispose,
    whenIdle: () => running ?? Promise.resolve(null),
    get running() { return running !== null },
    get disposed() { return disposed },
  }
}
