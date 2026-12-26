// Ghost Hive post-handover addressing (#178).
//
// Current role sessions are read from the authoritative projections already
// maintained by handover (space.managerSessionId/intake.mainSessionId, repo.owner,
// execution.sessionId). Retired identity history is read from those same
// ledgers/stores; no separate routing table is created.

import { allSpaceRepos, repositoryKey } from '../multi-repo.js'

export class RoutingError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'RoutingError'
    this.code = code
  }
}

const nonEmpty = value => typeof value === 'string' && value.trim() !== ''

/** Parse owner/repo#N, host/owner/repo#N and https://host/owner/repo/issues/N. */
export function ticketRef(value) {
  const text = nonEmpty(value) ? value.trim() : null
  if (text === null) return null
  let host = null
  let match = text.match(/^https?:\/\/([^/\s]+)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/(\d+)\/?$/)
  if (match !== null) {
    host = match[1]
  } else {
    match = text.match(/^([A-Za-z0-9][A-Za-z0-9.-]*(?::\d+)?)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/)
    if (match !== null) host = match[1]
    else match = text.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/)
  }
  if (match === null) return null
  const offset = host === null ? 0 : 1
  const owner = match[1 + offset]
  const repo = match[2 + offset]
  const number = Number(match[3 + offset])
  if (!Number.isSafeInteger(number) || number <= 0) return null
  return {
    host,
    owner,
    repo,
    number,
    text: host === null ? `${owner}/${repo}#${number}` : `${host}/${owner}/${repo}#${number}`,
  }
}

export function ticketOfExecution(record) {
  return `${record.owner}/${record.repo}#${record.number}`
}

function recordHostOf(record) {
  if (nonEmpty(record?.host)) return record.host
  if (nonEmpty(record?.repoKey)) {
    const parts = record.repoKey.split('/')
    if (parts.length >= 3) return parts[0]
  }
  return null
}

/** When a host was supplied, it must equal the record's host/repoKey host. */
export function refMatchesRecordHost(ref, record) {
  if (!ref || ref.host === null || ref.host === undefined) return true
  const host = recordHostOf(record)
  return nonEmpty(host) && host.toLowerCase() === String(ref.host).toLowerCase()
}

export function recordMatchesTicket(record, ref) {
  return record !== null && typeof record === 'object'
    && String(record.owner ?? '').toLowerCase() === ref.owner.toLowerCase()
    && String(record.repo ?? '').toLowerCase() === ref.repo.toLowerCase()
    && record.number === ref.number
    && refMatchesRecordHost(ref, record)
}

export function coordinationWorkspaceIdOf(space) {
  if (!space) return null
  return space.homeRepoMode ? (space.homeRepo?.workspaceId ?? null) : (space.repo?.workspaceId ?? null)
}

function executionsOf(executionStore, space) {
  if (!executionStore || typeof executionStore.list !== 'function') return []
  return executionStore.list().filter(record => record.spaceId === space.id)
}

function reposOf(store, space) {
  // Re-read the space so a caller holding a stale snapshot still sees the
  // committed current owner session.
  const fresh = typeof store.getSpace === 'function' ? store.getSpace(space.id) : space
  return allSpaceRepos(fresh ?? space)
}

/** Current manager session: space.managerSessionId is authoritative; intake is a fallback. */
export function currentManagerSessionId({ store, intakeStore = null, space, ticket = null }) {
  const fresh = typeof store.getSpace === 'function' ? store.getSpace(space.id) : space
  if (nonEmpty(fresh?.managerSessionId)) return fresh.managerSessionId
  if (ticket !== null && intakeStore !== null && typeof intakeStore.listTakeovers === 'function') {
    const ref = ticketRef(ticket)
    if (ref !== null) {
      const record = intakeStore.listTakeovers().find(item => item.spaceId === space.id
        && item.number === ref.number
        && String(item.repo ?? '').toLowerCase() === ref.repo.toLowerCase()
        && String(item.owner ?? '').toLowerCase() === ref.owner.toLowerCase()
        && refMatchesRecordHost(ref, item))
      if (record && nonEmpty(record.mainSessionId)) return record.mainSessionId
    }
  }
  return null
}

/**
 * Describe which current roles a native session holds and which roles it has
 * handed over. A session may still be current for ticket B while retired for A.
 */
export function describeSessionRoles({ store, executionStore = null, intakeStore = null, ownerHandoverStore = null, managerHandoverStore = null, space, sessionId }) {
  const current = []
  const retired = []
  if (!nonEmpty(sessionId)) return { current, retired }
  const fresh = typeof store.getSpace === 'function' ? store.getSpace(space.id) : space
  const executions = executionsOf(executionStore, space)
  for (const record of executions) {
    const ticket = ticketOfExecution(record)
    if (record.sessionId === sessionId) {
      current.push({ kind: 'executor', sessionId, ticket, repoKey: record.repoKey, worktreePath: record.worktreePath ?? null })
      continue
    }
    const lineage = Array.isArray(record.sessions) ? record.sessions.some(entry => entry?.sessionId === sessionId) : false
    const handedOver = Array.isArray(record.handovers) ? record.handovers.some(entry => entry?.fromSessionId === sessionId) : false
    if ((lineage || handedOver) && nonEmpty(record.sessionId)) {
      retired.push({ kind: 'executor', sessionId, ticket, currentSessionId: record.sessionId, repoKey: record.repoKey })
    }
  }
  const repos = reposOf(store, space)
  for (const repo of repos) {
    if (repo.owner?.sessionId === sessionId) {
      current.push({ kind: 'owner', sessionId, repoKey: repositoryKey(repo), ownerId: repo.owner.id ?? null, workspaceId: repo.workspaceId })
    }
  }
  if (fresh?.managerSessionId === sessionId) {
    current.push({ kind: 'manager', sessionId, repoKey: null, ticket: null })
  }
  const managerLedger = managerHandoverStore && typeof managerHandoverStore.getSpace === 'function' ? managerHandoverStore.getSpace(space.id) : null
  if (managerLedger && managerLedger.current?.sessionId !== sessionId) {
    const handed = (managerLedger.history ?? []).some(item => item.kind === 'handover' && item.status === 'committed' && item.fromSessionId === sessionId)
    if (handed) retired.push({ kind: 'manager', sessionId, ticket: null, repoKey: null, currentSessionId: managerLedger.current?.sessionId ?? null })
  }
  const ownerLedger = ownerHandoverStore && typeof ownerHandoverStore.getSpace === 'function' ? ownerHandoverStore.getSpace(space.id) : null
  if (ownerLedger) {
    for (const [workspaceId, entry] of Object.entries(ownerLedger)) {
      if (!entry || entry.current?.sessionId === sessionId) continue
      const handed = (entry.history ?? []).some(item => item.kind === 'handover' && item.status === 'committed' && item.fromSessionId === sessionId)
      if (!handed) continue
      const repo = repos.find(item => item.workspaceId === workspaceId)
      retired.push({ kind: 'owner', sessionId, repoKey: repo ? repositoryKey(repo) : `workspace:${workspaceId}`, workspaceId, currentSessionId: entry.current?.sessionId ?? null })
    }
  }
  return { current, retired }
}

export function assertActiveRoleSession(input) {
  const roles = describeSessionRoles(input)
  if (roles.current.length > 0) return roles
  if (roles.retired.length > 0) {
    const labels = roles.retired.map(item => item.kind === 'executor' ? `executor(${item.ticket})` : item.kind === 'owner' ? `owner(${item.repoKey})` : item.kind).join(', ')
    throw new RoutingError('ROLE_RETIRED', `会话 ${input.sessionId} 的原角色已交接（${labels}），不再接受当前角色的新业务操作。`)
  }
  return roles
}

/** Resolve the current session for a stored exchange origin role (reply routing). */
export function resolveExchangeOriginSession({ store, executionStore, intakeStore = null, space, exchange }) {
  const role = exchange.originKind
  const fresh = typeof store.getSpace === 'function' ? store.getSpace(space.id) : space
  if (role === 'executor') {
    const ref = ticketRef(exchange.originTicket ?? exchange.ticket)
    if (ref === null) return null
    const record = executionsOf(executionStore, space).find(item => recordMatchesTicket(item, ref))
    return nonEmpty(record?.sessionId) ? record.sessionId : null
  }
  if (role === 'owner') {
    const repo = allSpaceRepos(fresh ?? space).find(item => repositoryKey(item) === exchange.originRepoKey)
    return nonEmpty(repo?.owner?.sessionId) ? repo.owner.sessionId : null
  }
  if (role === 'manager') {
    return currentManagerSessionId({ store, intakeStore, space, ticket: exchange.originTicket ?? exchange.ticket })
  }
  if (role === 'member') return exchange.originSessionId ?? null
  return null
}

/** True only while the original target session still holds the role/ticket it was addressed as. */
export function isCurrentExchangeTarget({ store, executionStore, intakeStore = null, space, exchange, sessionId }) {
  if (exchange.targetKind === 'executor') {
    const ref = ticketRef(exchange.targetTicket ?? exchange.ticket)
    if (ref === null) return false
    const record = executionsOf(executionStore, space).find(item => recordMatchesTicket(item, ref))
    return record?.sessionId === sessionId
  }
  if (exchange.targetKind === 'owner') {
    const fresh = typeof store.getSpace === 'function' ? store.getSpace(space.id) : space
    const repo = allSpaceRepos(fresh ?? space).find(item => repositoryKey(item) === exchange.targetRepoKey)
    return repo?.owner?.sessionId === sessionId
  }
  if (exchange.targetKind === 'manager') {
    return currentManagerSessionId({ store, intakeStore, space, ticket: exchange.ticket }) === sessionId
  }
  return exchange.targetSessionId === sessionId
}

/** Resolve the current recipient session by explicit role descriptor, for consult reply rerouting. */
export function resolveCurrentRoleSession({ store, executionStore = null, intakeStore = null, space, role, ticket = null, repoKey = null }) {
  const fresh = typeof store.getSpace === 'function' ? store.getSpace(space.id) : space
  if (role === 'manager') return currentManagerSessionId({ store, intakeStore, space, ticket })
  if (role === 'owner') {
    const repo = allSpaceRepos(fresh ?? space).find(item => repositoryKey(item) === repoKey)
    return nonEmpty(repo?.owner?.sessionId) ? repo.owner.sessionId : null
  }
  if (role === 'executor') {
    const ref = ticketRef(ticket)
    if (ref === null) return null
    const record = executionsOf(executionStore, space).find(item => recordMatchesTicket(item, ref))
    return nonEmpty(record?.sessionId) ? record.sessionId : null
  }
  return null
}
