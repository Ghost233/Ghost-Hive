import fs from 'node:fs'
import path from 'node:path'

const VALID_STATUS = new Set(['pending', 'completed', 'skipped'])

function validateDocument(document) {
  if (!document || typeof document !== 'object' || Array.isArray(document)) throw new Error('dsh-ghost-hive: invalid onboarding document')
  if (document.version !== 1) throw new Error('dsh-ghost-hive: unsupported onboarding version')
  if (!VALID_STATUS.has(document.status)) throw new Error('dsh-ghost-hive: invalid onboarding status')
  for (const key of ['completedAt', 'skippedAt']) {
    if (document[key] !== null && typeof document[key] !== 'string') throw new Error('dsh-ghost-hive: invalid onboarding timestamp')
  }
  return document
}

/**
 * First-run wizard marker (T53a). Holds only the completion/skipped flags so the
 * Web panel can route first opens through a skippable wizard and offer "finish
 * later" after a skip. No configuration lives here: models, supervision and
 * space bindings stay in their own stores and are only referenced.
 */
export function openOnboardingStore(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  let document
  if (fs.existsSync(filePath)) {
    document = validateDocument(JSON.parse(fs.readFileSync(filePath, 'utf8')))
  } else {
    document = { version: 1, status: 'pending', completedAt: null, skippedAt: null }
    persist(document)
  }

  function persist(next) {
    const temp = `${filePath}.${process.pid}.tmp`
    fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, filePath)
  }

  function commit(next) {
    validateDocument(next)
    persist(next)
    document = next
    return structuredClone(document)
  }

  return {
    get() { return structuredClone(document) },
    /** Idempotent: finishing twice keeps the first completion time. */
    complete(at = new Date().toISOString()) {
      if (document.status === 'completed') return structuredClone(document)
      return commit({ ...structuredClone(document), status: 'completed', completedAt: at, skippedAt: document.skippedAt })
    },
    /** Fixture/support seam: back to pending with cleared timestamps. */
    reset() {
      return commit({ version: 1, status: 'pending', completedAt: null, skippedAt: null })
    },
    /** Skipping never blocks the board; completing later is always allowed. */
    skip(at = new Date().toISOString()) {
      if (document.status === 'completed') return structuredClone(document)
      return commit({ ...structuredClone(document), status: 'skipped', skippedAt: at })
    },
  }
}
