import { ticketRef, ticketOfExecution } from '../routing/address.js'

// Keep GitHub's short display form only after validating the complete host identity.
export function parseTicketReference(value) {
  const ref = ticketRef(value)
  if (!ref) return null
  const host = (ref.host ?? 'github.com').toLowerCase()
  return { ...ref, host, text: host === 'github.com' ? ticketOfExecution(ref) : ref.text }
}

export function isActiveTicketExecution(record) {
  if (!record || typeof record !== 'object') return false
  if (typeof record.sessionId !== 'string' || record.sessionId.trim() === '') return false
  if (typeof record.worktreePath !== 'string' || record.worktreePath.trim() === '') return false
  if (Array.isArray(record.seats) && record.seats.length > 0) return record.seats.at(-1)?.status === 'held'
  return record.status === 'active' || record.status === 'dispatched' || record.status === 'waiting-input'
}

export function classifyTicketState(executions, intakeRecord = null) {
  const list = (Array.isArray(executions) ? executions : []).filter(Boolean)
  if (list.some(isActiveTicketExecution)) return null
  if (intakeRecord?.issueClosedAt || intakeRecord?.issueState === 'CLOSED' || intakeRecord?.issue?.state === 'CLOSED') return 'completed'
  if (list.length === 0) {
    return intakeRecord && intakeRecord.startIntent?.requested !== false ? 'waiting-resource' : 'not-started'
  }
  const last = list.at(-1)
  const releaseReason = String(last.seats?.at(-1)?.releaseReason ?? '')
  if (last.status === 'settled' || releaseReason.startsWith('settled:')) return 'completed'
  if (!last.sessionId && (last.status === 'preparing' || !last.status)) return 'not-started'
  return 'waiting-resource'
}
