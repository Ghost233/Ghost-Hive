// Durable supervision verification after a handoff recall still made no progress (#214).
//
// This layer never counts tool calls, files or token usage as evidence. Only a
// real native supervision observation of the managed worktree can settle an
// episode: an ordinary omission goes back to the current executor, while a
// complex or repeated no-progress finding is escalated to independent Sol
// diagnosis through the existing diagnosis service.
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export const FOLLOWUP_TRIGGER_REASON = 'followup-ineffective'
const STORE_VERSION = 1
const STATUSES = new Set(['requested', 'pending-retry', 'verified'])

function nonEmpty(value) { return typeof value === 'string' && value.trim() !== '' }
const clone = value => JSON.parse(JSON.stringify(value))

export function followupEpisodeId({ issueKey, marker } = {}) {
  if (!nonEmpty(issueKey) || !nonEmpty(marker?.deliveryId) || !nonEmpty(marker?.fingerprint) || !nonEmpty(marker?.targetSessionId)) return null
  return issueKey + '::' + marker.deliveryId + '::' + marker.fingerprint + '::' + marker.targetSessionId
}

/** One episode per delivered ineffective recall; repeated scans and restarts reuse its stable id. */
export function planFollowupVerification({ record, marker, decision, now = Date.now() } = {}) {
  const issueKey = record?.issueKey ?? null
  if (!nonEmpty(issueKey)) return { action: 'skip', reason: 'record-missing', id: null, request: null }
  if (!marker || typeof marker !== 'object') return { action: 'skip', reason: 'no-handoff-recall', id: null, request: null }
  if (marker.kind !== undefined && marker.kind !== 'omission') return { action: 'skip', reason: 'not-omission-recall', id: null, request: null }
  if (marker.status !== 'delivered' && !(marker.status === 'resolved' && marker.resolvedReason === 'progress-resumed')) {
    return { action: 'skip', reason: 'recall-not-ineffective-delivery', id: null, request: null }
  }
  if (decision?.suppressed !== true || !['recalled', 'recall-resumed'].includes(decision?.state)) {
    return { action: 'skip', reason: 'not-suppressed-after-recall', id: null, request: null }
  }
  const delivered = record.deliveries?.some(item => item.id === marker.deliveryId && item.sessionId === marker.targetSessionId
    && item.status === 'observed' && item.endKind === 'completed')
  if (!delivered || marker.targetSessionId !== record.sessionId) return { action: 'skip', reason: 'recall-unverified', id: null, request: null }
  const id = followupEpisodeId({ issueKey, marker })
  if (id === null) return { action: 'skip', reason: 'incomplete-episode-key', id: null, request: null }
  const at = new Date(now).toISOString()
  return {
    action: 'verify', reason: FOLLOWUP_TRIGGER_REASON, id,
    request: {
      id, issueKey, repoKey: record.repoKey ?? null, number: record.number ?? null, spaceId: record.spaceId ?? null,
      recallDeliveryId: marker.deliveryId, fingerprint: marker.fingerprint, targetSessionId: marker.targetSessionId,
      recallDeliveredAt: marker.deliveredAt ?? null, status: 'requested',
      disposition: null, route: null, supervisor: null, createdAt: at, updatedAt: at, pendingReason: null,
    },
  }
}

export function openFollowupVerificationStore(filePath) {
  if (!nonEmpty(filePath)) throw new Error('dsh-ghost-hive: follow-up verification store needs a path')
  let state = { version: STORE_VERSION, episodes: {} }
  if (fs.existsSync(filePath)) {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    if (!parsed || parsed.version !== STORE_VERSION || !parsed.episodes || typeof parsed.episodes !== 'object' || Array.isArray(parsed.episodes)) {
      throw new Error('dsh-ghost-hive: invalid follow-up verification store')
    }
    state = parsed
  }
  const persist = next => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
    const temp = filePath + '.' + process.pid + '.' + randomUUID() + '.tmp'
    fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, filePath)
    state = next
  }
  if (!fs.existsSync(filePath)) persist(state)
  const get = id => state.episodes[id] ? clone(state.episodes[id]) : null
  return {
    filePath,
    get,
    list() { return Object.values(state.episodes).map(clone).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || String(a.id).localeCompare(String(b.id))) },
    ensure(request, at = new Date().toISOString()) {
      if (!request || !nonEmpty(request.id) || !nonEmpty(request.issueKey)) throw new Error('dsh-ghost-hive: follow-up episode needs a stable id')
      if (state.episodes[request.id]) return { record: clone(state.episodes[request.id]), created: false }
      const record = { ...clone(request), status: STATUSES.has(request.status) ? request.status : 'requested', createdAt: request.createdAt ?? at, updatedAt: at }
      const next = clone(state)
      next.episodes[request.id] = record
      persist(next)
      return { record: clone(record), created: true }
    },
    update(id, mutate, at = new Date().toISOString()) {
      const existing = state.episodes[id]
      if (!existing) return null
      const next = clone(state)
      const record = next.episodes[id]
      mutate(record)
      if (!STATUSES.has(record.status)) throw new Error('dsh-ghost-hive: invalid follow-up verification status')
      record.updatedAt = at
      persist(next)
      return clone(record)
    },
  }
}

function findingSummaries(native) {
  if (!Array.isArray(native?.findings)) return []
  return native.findings.map(item => typeof item === 'string' ? item : String(item?.summary ?? '')).map(item => item.trim()).filter(Boolean).slice(0, 8)
}

function routePending(status) {
  return !['corrected', 'fix-requested', 'escalated'].includes(status)
}

/**
 * Pure disposition of a supervision observation. Usage counters are accepted
 * only to be ignored: absence of a grounded native verdict stays pending.
 */
export function classifyFollowupVerification({ result = null, native = null, diagnosis = null, usage = null } = {}) {
  void usage
  if (!result || result.status !== 'online') {
    return { status: 'pending-retry', disposition: null, reason: result?.error?.code ?? result?.reason ?? 'supervisor-unavailable', route: null }
  }
  const observed = result.native ?? native
  if (!observed || !['aligned', 'deviation'].includes(observed.status)) {
    return { status: 'pending-retry', disposition: null, reason: 'supervisor-unverified', route: null }
  }
  if (observed.status === 'aligned') {
    return { status: 'verified', disposition: 'verified-no-deviation', reason: null, route: { kind: 'observation', verdict: 'aligned' } }
  }
  const action = diagnosis?.action ?? null
  const diagnosisStatus = diagnosis?.status ?? null
  if (action === 'correction') {
    if (routePending(diagnosisStatus)) {
      return { status: 'pending-retry', disposition: null, reason: diagnosis?.reason ?? diagnosisStatus ?? 'correction-pending', route: null }
    }
    const delivered = diagnosisStatus === 'corrected' && diagnosis?.correction?.status === 'delivered'
    return {
      status: 'verified', disposition: 'return-to-original-role', reason: null,
      route: { kind: 'original-role', action: 'correction', delivered, requestId: diagnosis?.requestId ?? null, status: diagnosisStatus },
    }
  }
  if (action === 'diagnosis') {
    if (routePending(diagnosisStatus) || !nonEmpty(diagnosis?.requestId)) {
      return { status: 'pending-retry', disposition: null, reason: diagnosis?.reason ?? diagnosisStatus ?? 'diagnosis-pending', route: null }
    }
    return {
      status: 'verified', disposition: 'escalated-independent-diagnosis', reason: null,
      route: { kind: 'independent-diagnosis', action: diagnosisStatus, requestId: diagnosis.requestId, diagnosisSessionId: diagnosis?.diagnosis?.sessionId ?? null },
    }
  }
  return { status: 'pending-retry', disposition: null, reason: diagnosis?.reason ?? 'route-not-attempted', route: null }
}

export function summarizeFollowupVerification(record) {
  if (!record || typeof record !== 'object') return null
  return {
    id: record.id, issueKey: record.issueKey, status: record.status,
    recallDeliveryId: record.recallDeliveryId ?? null, targetSessionId: record.targetSessionId ?? null,
    disposition: record.disposition ?? null, route: record.route ?? null,
    supervisor: record.supervisor ?? null, pendingReason: record.pendingReason ?? null,
    createdAt: record.createdAt ?? null, updatedAt: record.updatedAt ?? null, verifiedAt: record.verifiedAt ?? null,
  }
}

export { findingSummaries }

export default { planFollowupVerification, classifyFollowupVerification, openFollowupVerificationStore, followupEpisodeId, summarizeFollowupVerification, FOLLOWUP_TRIGGER_REASON }
