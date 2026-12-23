// Ghost Hive capacity settings (T44b / #58).
// One persistent default and a persistent global pause, plus an in-memory
// temporary override. The persisted state survives Host restarts: a pause
// stays latched until the user explicitly resumes (Q91/Q92), the default
// capacity persists, and nothing is auto-dispatched on boot. The temporary
// override is a per-run control only — restarting the Host discards it.
// Pause never changes the configured limit: it only stops NEW dispatch and
// backfill while held seats keep running.
import fs from 'node:fs'
import path from 'node:path'
import { normalizeCapacity, DEFAULT_CAPACITY } from './capacity.js'

const SETTINGS_VERSION = 1

function normalizeOverride(value) {
  if (value === undefined || value === null) return null
  return normalizeCapacity(value)
}

function normalizePaused(value) {
  return value === true
}

function readDocument(filePath, fallbackCapacity) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    if (parsed && parsed.version === SETTINGS_VERSION && Number.isSafeInteger(parsed.defaultCapacity)) {
      return {
        version: SETTINGS_VERSION,
        defaultCapacity: normalizeCapacity(parsed.defaultCapacity),
        paused: normalizePaused(parsed.paused),
      }
    }
  } catch { /* missing or unreadable file: start from the fallback default */ }
  return { version: SETTINGS_VERSION, defaultCapacity: normalizeCapacity(fallbackCapacity), paused: false }
}

/**
 * Open the capacity settings store.
 *
 * @param filePath JSON file persisting { version, defaultCapacity, paused }.
 *                 Missing or unreadable files fall back to the initial
 *                 capacity and an unpaused state.
 * @param capacity initial default when no persisted file exists yet.
 */
export function openCapacitySettings({ filePath, capacity } = {}) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw new Error('容量设置需要持久化文件路径。')
  }
  let document = readDocument(filePath, capacity)
  // Per-run only: discarded on restart, never persisted.
  let override = null

  // Write the candidate document to a temp file and atomically replace the
  // persisted file FIRST; only a successful replace commits the in-memory
  // state. A failed write therefore leaves both the durable file and every
  // reader (settings snapshot, capacity backfill limit) on the old value.
  function persistDocument(next) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
    const tmp = filePath + '.tmp-' + process.pid
    try {
      fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
      fs.renameSync(tmp, filePath)
    } catch (error) {
      try { fs.rmSync(tmp, { force: true }) } catch { /* best effort cleanup */ }
      throw error
    }
    document = next
  }

  return {
    /** Persistent default; survives restarts. */
    defaultCapacity() { return document.defaultCapacity },
    setDefaultCapacity(value) {
      const next = { ...document, defaultCapacity: normalizeCapacity(value) }
      persistDocument(next)
      return next.defaultCapacity
    },
    /** Temporary in-memory override; null = follow the default. */
    overrideCapacity() { return override },
    setOverrideCapacity(value) {
      override = normalizeOverride(value)
      return override
    },
    /**
     * Persistent global pause (Q91/Q92): survives restarts until the user
     * explicitly resumes. Only new dispatch/backfill stops; held seats keep
     * running and are released by their own lifecycle.
     */
    paused() { return document.paused },
    setPaused(value) {
      const next = { ...document, paused: normalizePaused(value) }
      persistDocument(next)
      return next.paused
    },
    /** Seats grantable right now: pause wins over any configured limit. */
    effectiveCapacity() { return document.paused ? 0 : (override ?? document.defaultCapacity) },
    /** The configured limit a resume returns to (override ?? default). */
    configuredCapacity() { return override ?? document.defaultCapacity },
    snapshot() {
      return {
        defaultCapacity: document.defaultCapacity,
        overrideCapacity: override,
        paused: document.paused,
        configuredCapacity: override ?? document.defaultCapacity,
        effectiveCapacity: document.paused ? 0 : (override ?? document.defaultCapacity),
      }
    },
  }
}

export { DEFAULT_CAPACITY }
