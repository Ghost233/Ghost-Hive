// Lightweight Host->Client board change notification hub.
// Sends only metadata (type, revision, hostStartedAt, at, and reason tags); never sends business data.
import { randomUUID } from 'node:crypto'

export const BOARD_EVENTS_ENDPOINT = 'hive/boardEvents'
export const BOARD_EVENTS_METHOD = 'boardEvents'
export const BOARD_EVENTS_MUX_PATH = '/api/remote.mux'

const MAX_REASONS = 16

function normalizeReason(reason) {
  if (typeof reason !== 'string') return 'mutation'
  const trimmed = reason.trim().toLowerCase().replace(/[^a-z0-9:_-]/g, '-').slice(0, 48)
  return trimmed || 'mutation'
}

function unrefTimer(timer) {
  if (timer && typeof timer.unref === 'function') timer.unref()
  return timer
}

export function createBoardEventHub({
  debounceMs = 100,
  heartbeatMs = 25_000,
  hostStartedAt = randomUUID(),
  now = () => Date.now(),
} = {}) {
  const safeDebounceMs = Number.isFinite(debounceMs) && debounceMs >= 0 ? debounceMs : 100
  const safeHeartbeatMs = Number.isFinite(heartbeatMs) && heartbeatMs > 0 ? heartbeatMs : 0
  const listeners = new Set()
  const pendingReasons = new Set()
  let lastReason = null
  let revision = 0
  let lastChangedAt = null
  let debounceTimer = null
  let disposed = false

  const isoNow = () => new Date(now()).toISOString()

  const clearDebounce = () => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
  }

  const emitChange = () => {
    clearDebounce()
    if (disposed || pendingReasons.size === 0) {
      pendingReasons.clear()
      lastReason = null
      return null
    }
    const reasons = [...pendingReasons]
    const reason = lastReason ?? reasons[reasons.length - 1] ?? 'mutation'
    pendingReasons.clear()
    lastReason = null
    revision += 1
    const at = isoNow()
    lastChangedAt = at
    const event = { type: 'changed', revision, reason, reasons, at, hostStartedAt }
    for (const listener of [...listeners]) {
      try { listener(event) } catch { /* listener isolation */ }
    }
    return event
  }

  const recordReason = reason => {
    const clean = normalizeReason(reason)
    lastReason = clean
    if (pendingReasons.size < MAX_REASONS) pendingReasons.add(clean)
  }

  const notify = (reason = 'mutation') => {
    if (disposed) return revision
    recordReason(reason)
    if (safeDebounceMs === 0) {
      emitChange()
      return revision
    }
    if (debounceTimer === null) {
      debounceTimer = unrefTimer(setTimeout(emitChange, safeDebounceMs))
    }
    return revision
  }

  const notifyImmediate = (reason = 'mutation') => {
    if (disposed) return revision
    recordReason(reason)
    emitChange()
    return revision
  }

  const flush = () => {
    if (disposed) return null
    return emitChange()
  }

  const subscribe = listener => {
    if (disposed || typeof listener !== 'function') return () => {}
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }

  const stream = signal => {
    return {
      [Symbol.asyncIterator]() {
        let closed = disposed || Boolean(signal?.aborted)
        let sentReady = false
        let pendingChange = null
        let pendingPing = false
        let waiter = null
        let heartbeatTimer = null

        const clearHeartbeat = () => {
          if (heartbeatTimer !== null) {
            clearInterval(heartbeatTimer)
            heartbeatTimer = null
          }
        }

        const wake = () => {
          if (!waiter) return
          const current = waiter
          waiter = null
          current()
        }

        const close = () => {
          if (closed) return
          closed = true
          clearHeartbeat()
          unsubscribe()
          signal?.removeEventListener?.('abort', close)
          wake()
        }

        // Keep only the latest changed event so slow consumers never accumulate unbounded queues.
        const unsubscribe = subscribe(event => {
          if (closed) return
          pendingChange = event
          pendingPing = false
          wake()
        })

        if (!closed) {
          signal?.addEventListener?.('abort', close, { once: true })
          if (safeHeartbeatMs > 0) {
            heartbeatTimer = unrefTimer(setInterval(() => {
              if (closed || pendingChange !== null) return
              pendingPing = true
              wake()
            }, safeHeartbeatMs))
          }
        }

        return {
          async next() {
            if (closed) return { value: undefined, done: true }
            if (!sentReady) {
              sentReady = true
              return { value: { type: 'ready', revision, at: isoNow(), hostStartedAt }, done: false }
            }
            while (!closed && pendingChange === null && !pendingPing) {
              await new Promise(resolve => { waiter = resolve })
            }
            if (closed) return { value: undefined, done: true }
            if (pendingChange !== null) {
              const value = pendingChange
              pendingChange = null
              return { value, done: false }
            }
            pendingPing = false
            return { value: { type: 'ping', revision, at: isoNow(), hostStartedAt }, done: false }
          },
          async return() {
            close()
            return { value: undefined, done: true }
          },
        }
      },
    }
  }

  // Track active streams so dispose() closes them even if a consumer is idle awaiting next().
  const trackedClosers = new Set()
  const wrappedStream = signal => {
    const iterable = stream(signal)
    return {
      [Symbol.asyncIterator]() {
        const iterator = iterable[Symbol.asyncIterator]()
        const close = () => { void iterator.return() }
        trackedClosers.add(close)
        return {
          async next() {
            const result = await iterator.next()
            if (result.done) trackedClosers.delete(close)
            return result
          },
          async return() {
            trackedClosers.delete(close)
            return iterator.return()
          },
        }
      },
    }
  }

  const dispose = () => {
    if (disposed) return
    disposed = true
    clearDebounce()
    pendingReasons.clear()
    lastReason = null
    for (const close of [...trackedClosers]) close()
    trackedClosers.clear()
    listeners.clear()
  }

  const snapshot = () => ({
    revision,
    lastChangedAt,
    hostStartedAt,
    disposed,
    listeners: listeners.size,
  })

  return { notify, notifyImmediate, flush, subscribe, stream: wrappedStream, snapshot, dispose }
}
