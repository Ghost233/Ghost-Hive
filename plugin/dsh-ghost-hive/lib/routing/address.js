// Ghost Hive post-handover addressing (#178).
//
// Current role sessions are read from the authoritative projections already
// maintained by handover (space.managerSessionId/intake.mainSessionId, repo.owner,
// execution.sessionId). Retired identity history is read from those same
// ledgers/stores; no separate routing table is created.

import { allSpaceRepos, repositoryKey } from '../multi-repo.js'
import { spaceLifecycleOf } from '../store.js'
import { isSummaryIntake } from '../owner/convert.js'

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
  return space.multiRepoMode ? (space.coordinationRepo?.workspaceId ?? null) : (space.repo?.workspaceId ?? null)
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

/**
 * Canonicalize a complete host/owner/repo#N reference or https://host/owner/repo/issues/N URL.
 * Requires an explicit host; lowercases host and folds owner/repo case only on github.com
 * to match repositoryKey() in multi-repo.js. Returns null for missing host or invalid syntax.
 */
export function canonicalTicket(value) {
  const ref = ticketRef(value)
  if (ref === null || !nonEmpty(ref.host)) return null
  const host = ref.host.toLowerCase()
  const foldCase = host === 'github.com'
  const owner = foldCase ? ref.owner.toLowerCase() : ref.owner
  const repo = foldCase ? ref.repo.toLowerCase() : ref.repo
  return `${host}/${owner}/${repo}#${ref.number}`
}

function canonicalRepoKeyOfTicket(canonical) {
  if (!nonEmpty(canonical)) return null
  const hash = canonical.lastIndexOf('#')
  return hash > 0 ? canonical.slice(0, hash) : null
}

function canonicalTicketOfExecution(record) {
  if (!record || typeof record !== 'object') return null
  const direct = nonEmpty(record.issueKey) ? canonicalTicket(record.issueKey) : null
  if (direct !== null) return direct
  const host = recordHostOf(record)
  if (nonEmpty(host) && nonEmpty(record.owner) && nonEmpty(record.repo) && Number.isSafeInteger(record.number) && record.number > 0) {
    return canonicalTicket(`${host}/${record.owner}/${record.repo}#${record.number}`)
  }
  return null
}

function isCommittedHandoverFrom(ledger, sessionId) {
  if (!ledger || !nonEmpty(sessionId)) return false
  if (ledger.current?.sessionId === sessionId) return false
  return Array.isArray(ledger.history)
    && ledger.history.some(item => item?.kind === 'handover' && item?.status === 'committed' && item?.fromSessionId === sessionId)
}

function spaceBoundWorkspaceIds(space) {
  return new Set(allSpaceRepos(space).map(repo => repo?.workspaceId).filter(nonEmpty))
}

/**
 * Resolve the single legal native recipient session for an automation role rule.
 * Reuses current role projections (space.managerSessionId/intakeStore, repo.owner,
 * executionStore) plus handover ledgers and native workspace/archive checks.
 * Never guesses on ambiguity, conflict, missing host, cross-space ownership,
 * retired identity, workspace mismatch, or paused/archived space.
 */
export function resolveRoleTarget({
  store,
  executionStore = null,
  intakeStore = null,
  managerHandoverStore = null,
  ownerHandoverStore = null,
  workspaceRegistry = null,
  spaceId,
  role,
  repoKey = null,
  ticket = null,
  event = null,
  requireArchiveCheck = false,
} = {}) {
  const space = typeof store?.getSpace === 'function' ? store.getSpace(spaceId) : null
  if (!space) return { ok: false, code: 'space-unavailable', reason: 'space binding unavailable', retryable: false }
  const lifecycle = spaceLifecycleOf(space)
  if (lifecycle !== 'active') {
    return { ok: false, code: `space-${lifecycle}`, lifecycle, reason: `space is ${lifecycle}; role delivery skipped and never redirected`, retryable: false }
  }

  let sessionId = null
  let expectedWorkspaceId = null
  let allowWorktreeWorkspace = false
  let resolvedRepoKey = null
  let resolvedTicket = null

  if (role === 'manager') {
    const spaceManager = nonEmpty(space.managerSessionId) ? space.managerSessionId.trim() : null
    let intakes = []
    if (intakeStore && typeof intakeStore.listTakeovers === 'function') {
      try {
        intakes = intakeStore.listTakeovers()
      } catch {
        return { ok: false, code: 'ownership-unreadable', lifecycle, reason: 'intake ledger unreadable; role addressing failed closed', retryable: true }
      }
      if (!Array.isArray(intakes)) {
        return { ok: false, code: 'ownership-unreadable', lifecycle, reason: 'intake ledger returned invalid data; role addressing failed closed', retryable: true }
      }
    }
    const intakeManagers = new Set()
    for (const record of intakes) {
      if (record?.spaceId !== space.id) continue
      if (nonEmpty(record?.mainSessionId)) intakeManagers.add(record.mainSessionId.trim())
    }
    const managerLedger = managerHandoverStore && typeof managerHandoverStore.getSpace === 'function'
      ? managerHandoverStore.getSpace(space.id)
      : null
    const ledgerManager = nonEmpty(managerLedger?.current?.sessionId) ? managerLedger.current.sessionId.trim() : null

    if (spaceManager !== null) {
      if (ledgerManager !== null && ledgerManager !== spaceManager) {
        return { ok: false, code: 'manager-conflict', lifecycle, reason: 'space manager session conflicts with committed manager handover ledger; never guessed', retryable: false }
      }
      for (const claimed of intakeManagers) {
        if (claimed === spaceManager) continue
        if (ledgerManager === spaceManager && isCommittedHandoverFrom(managerLedger, claimed)) continue
        return { ok: false, code: 'manager-conflict', lifecycle, reason: 'main session registration is not unique for this space (manager and intake claims conflict)', retryable: false }
      }
      sessionId = spaceManager
    } else {
      if (intakeManagers.size === 0) {
        return { ok: false, code: 'manager-missing', lifecycle, reason: 'no registered main session (takeover session is never used as a fallback)', retryable: false }
      }
      if (intakeManagers.size !== 1) {
        return { ok: false, code: 'manager-conflict', lifecycle, reason: 'main session registration is not unique for this space (multiple intake manager claims conflict)', retryable: false }
      }
      sessionId = [...intakeManagers][0]
      if (ledgerManager !== null && ledgerManager !== sessionId) {
        return { ok: false, code: 'manager-conflict', lifecycle, reason: 'intake manager session conflicts with committed manager handover ledger; never guessed', retryable: false }
      }
    }
    if (isCommittedHandoverFrom(managerLedger, sessionId)) {
      return { ok: false, code: 'role-retired', lifecycle, reason: `manager session ${sessionId} is retired after handover`, retryable: false }
    }
    expectedWorkspaceId = coordinationWorkspaceIdOf(space)
  } else if (role === 'owner') {
    const requestedRepoKey = nonEmpty(repoKey) ? repoKey.trim() : null
    if (requestedRepoKey === null) {
      return { ok: false, code: 'target-repo-required', lifecycle, reason: 'owner role rule requires an explicit bound repository key', retryable: false }
    }
    const repoMatches = allSpaceRepos(space).filter(item => repositoryKey(item) === requestedRepoKey)
    if (repoMatches.length === 0) {
      return { ok: false, code: 'target-repo-missing', lifecycle, reason: `repository ${requestedRepoKey} is not bound in space ${space.id}`, retryable: false }
    }
    if (repoMatches.length > 1) {
      return { ok: false, code: 'target-repo-ambiguous', lifecycle, reason: `repository ${requestedRepoKey} matches multiple bindings in space ${space.id}; never guessed`, retryable: false }
    }
    const targetRepo = repoMatches[0]
    if (space.multiRepoMode === true && nonEmpty(space.coordinationRepo?.workspaceId) && targetRepo.workspaceId === space.coordinationRepo.workspaceId) {
      return { ok: false, code: 'owner-coordination-repo', lifecycle, reason: `repository ${requestedRepoKey} is the coordination coordinationRepo in multi-repo space ${space.id}; it has no business repository owner, use manager addressing or select a business repository`, retryable: false }
    }
    resolvedRepoKey = repositoryKey(targetRepo)
    expectedWorkspaceId = nonEmpty(targetRepo.workspaceId) ? targetRepo.workspaceId : null
    const ownerLedger = ownerHandoverStore && typeof ownerHandoverStore.getSpace === 'function'
      ? ownerHandoverStore.getSpace(space.id)
      : null
    const ownerEntry = expectedWorkspaceId !== null && ownerLedger && typeof ownerLedger === 'object'
      ? ownerLedger[expectedWorkspaceId] ?? null
      : null
    const ledgerOwner = nonEmpty(ownerEntry?.current?.sessionId) ? ownerEntry.current.sessionId.trim() : null
    const current = resolveCurrentRoleSession({ store, executionStore, intakeStore, space, role: 'owner', repoKey: resolvedRepoKey })
    if (ledgerOwner !== null && current !== null && ledgerOwner !== current) {
      return { ok: false, code: 'owner-conflict', lifecycle, reason: `owner session for ${resolvedRepoKey} conflicts with committed owner handover ledger; never guessed`, retryable: false }
    }
    if (ledgerOwner !== null && current === null) {
      return { ok: false, code: 'owner-conflict', lifecycle, reason: `owner projection missing for ${resolvedRepoKey} while handover ledger names ${ledgerOwner}`, retryable: false }
    }
    if (!nonEmpty(current)) {
      return { ok: false, code: 'owner-missing', lifecycle, reason: `repository ${resolvedRepoKey} has no current owner session`, retryable: false }
    }
    if (isCommittedHandoverFrom(ownerEntry, current)) {
      return { ok: false, code: 'role-retired', lifecycle, reason: `owner session ${current} for ${resolvedRepoKey} is retired after handover`, retryable: false }
    }
    sessionId = current
  } else if (role === 'executor') {
    if (!executionStore || typeof executionStore.list !== 'function') {
      return { ok: false, code: 'execution-store-unavailable', lifecycle, reason: 'execution store unavailable; cannot resolve current executor', retryable: true }
    }
    const rawTicket = nonEmpty(ticket) ? ticket.trim() : (nonEmpty(event?.issueKey) ? event.issueKey.trim() : '')
    if (rawTicket === '') {
      return { ok: false, code: 'ticket-invalid', lifecycle, reason: 'executor role addressing requires a complete canonical host/owner/repo#N ticket', retryable: false }
    }
    const ref = ticketRef(rawTicket)
    if (ref === null) {
      return { ok: false, code: 'ticket-invalid', lifecycle, reason: `executor ticket ${rawTicket} is invalid; expected host/owner/repo#N`, retryable: false }
    }
    if (!nonEmpty(ref.host)) {
      return { ok: false, code: 'ticket-missing-host', lifecycle, reason: `executor ticket ${rawTicket} is missing host; refusing to guess host`, retryable: false }
    }
    resolvedTicket = canonicalTicket(rawTicket)
    resolvedRepoKey = canonicalRepoKeyOfTicket(resolvedTicket)
    let allExecutions
    try {
      allExecutions = executionStore.list()
    } catch {
      return { ok: false, code: 'execution-store-unavailable', lifecycle, reason: 'execution store unreadable; executor addressing failed closed', retryable: true }
    }
    if (!Array.isArray(allExecutions)) {
      return { ok: false, code: 'execution-store-unavailable', lifecycle, reason: 'execution store returned invalid data; executor addressing failed closed', retryable: true }
    }
    const allMatches = allExecutions.filter(item => canonicalTicketOfExecution(item) === resolvedTicket)
    const spaceSet = new Set(allMatches.map(item => item?.spaceId).filter(nonEmpty))
    if (spaceSet.size > 1 || (spaceSet.size === 1 && !spaceSet.has(space.id))) {
      return { ok: false, code: 'ticket-cross-space', lifecycle, reason: `ticket ${resolvedTicket} is not uniquely owned by space ${space.id}; never cross-routed`, retryable: false }
    }
    const spaceMatches = allMatches.filter(item => item?.spaceId === space.id)
    if (spaceMatches.length === 0) {
      return { ok: false, code: 'executor-missing', lifecycle, reason: `no execution record for ${resolvedTicket} in space ${space.id}`, retryable: false }
    }
    if (spaceMatches.length > 1) {
      return { ok: false, code: 'executor-conflict', lifecycle, reason: `multiple execution records match ${resolvedTicket} in space ${space.id}; never guessed`, retryable: false }
    }
    const record = spaceMatches[0]
    const intake = intakeStore?.listTakeovers?.().find(item => item.spaceId === space.id && item.repoKey === record.repoKey && item.number === record.number)
    if (record.manualGate?.active || record.authorizationStop?.active || record.autoResendBlocked || ['failed', 'cancelled'].includes(record.status)
        || intake?.startIntent?.revoked || intake?.scope?.state === 'cancelled' || intake?.issueState === 'CLOSED' || isSummaryIntake(intake) || intake?.hold?.active || intake?.queue?.hold) {
      return { ok: false, code: 'executor-stopped', lifecycle, reason: `executor stopped or ticket inactive: ${resolvedTicket}`, retryable: false }
    }
    if (!nonEmpty(record.sessionId)) {
      return { ok: false, code: 'executor-missing', lifecycle, reason: `ticket ${resolvedTicket} has no current executor session`, retryable: false }
    }
    const retiredOnTicket = Array.isArray(record.handovers) && record.handovers.some(entry => entry?.fromSessionId === record.sessionId)
    if (retiredOnTicket) {
      return { ok: false, code: 'role-retired', lifecycle, reason: `executor session ${record.sessionId} for ${resolvedTicket} was already handed over`, retryable: false }
    }
    sessionId = record.sessionId
    const lastEntry = Array.isArray(record.sessions) && record.sessions.length > 0 ? record.sessions.at(-1) : null
    expectedWorkspaceId = nonEmpty(lastEntry?.workspaceId) ? lastEntry.workspaceId : null
    allowWorktreeWorkspace = expectedWorkspaceId !== null
  } else {
    return { ok: false, code: 'target-kind-invalid', lifecycle, reason: `unsupported role target kind: ${String(role)}`, retryable: false }
  }

  if (!workspaceRegistry || typeof workspaceRegistry.list !== 'function') {
    return { ok: false, code: 'native-workspace-registry-unavailable', lifecycle, reason: 'native workspace registry unavailable; role delivery deferred', retryable: true }
  }
  const hasArchiveList = Array.isArray(workspaceRegistry.archivedSessionIds)
  if (requireArchiveCheck && !hasArchiveList) {
    return { ok: false, code: 'archive-status-unavailable', lifecycle, reason: 'native archived-session status unavailable; wake deferred', retryable: true }
  }
  const matchingWorkspaces = workspaceRegistry.list().filter(item => Array.isArray(item?.sessionIds) && item.sessionIds.includes(sessionId))
  if (matchingWorkspaces.length === 0) {
    return { ok: false, code: 'target-deleted', lifecycle, reason: `resolved ${role} session ${sessionId} is not registered in any native workspace (deleted or unavailable); never redirected`, retryable: false }
  }
  let ownerWorkspace = null
  if (role === 'manager' || role === 'owner') {
    if (nonEmpty(expectedWorkspaceId)) {
      ownerWorkspace = matchingWorkspaces.find(item => item.id === expectedWorkspaceId) ?? null
      if (!ownerWorkspace) {
        const label = role === 'manager' ? 'main session is outside the coordinating workspace' : `owner session ${sessionId} belongs to workspace ${matchingWorkspaces.map(item => item.id).join(', ')}, expected ${expectedWorkspaceId}`
        return { ok: false, code: 'target-workspace-mismatch', lifecycle, reason: label, retryable: false }
      }
    } else {
      ownerWorkspace = matchingWorkspaces[0]
    }
  } else if (role === 'executor') {
    const ownWorkspaces = spaceBoundWorkspaceIds(space)
    let otherSpaces = []
    if (typeof store?.listSpaces === 'function') {
      try { otherSpaces = store.listSpaces({ includeArchived: true }) } catch { otherSpaces = [] }
    }
    const boundElsewhere = workspaceId => Array.isArray(otherSpaces) && otherSpaces.some(item => item && item.id !== space.id && spaceBoundWorkspaceIds(item).has(workspaceId))
    if (nonEmpty(expectedWorkspaceId)) {
      ownerWorkspace = matchingWorkspaces.find(item => item.id === expectedWorkspaceId) ?? null
      if (!ownerWorkspace) {
        return { ok: false, code: 'target-workspace-mismatch', lifecycle, reason: `executor session ${sessionId} belongs to workspace ${matchingWorkspaces.map(item => item.id).join(', ')}, expected ${expectedWorkspaceId}`, retryable: false }
      }
      if (!ownWorkspaces.has(ownerWorkspace.id) && !(allowWorktreeWorkspace && !boundElsewhere(ownerWorkspace.id))) {
        return { ok: false, code: 'target-outside-space', lifecycle, reason: `executor session ${sessionId} belongs to workspace ${ownerWorkspace.id} outside this space (越界); never redirected`, retryable: false }
      }
    } else {
      ownerWorkspace = matchingWorkspaces.find(item => ownWorkspaces.has(item.id))
        ?? matchingWorkspaces.find(item => !boundElsewhere(item.id))
        ?? null
      if (!ownerWorkspace) {
        return { ok: false, code: 'target-outside-space', lifecycle, reason: `executor session ${sessionId} belongs to workspace ${matchingWorkspaces.map(item => item.id).join(', ')} outside this space (越界); never redirected`, retryable: false }
      }
    }
  } else {
    ownerWorkspace = matchingWorkspaces[0]
  }
  if (hasArchiveList && workspaceRegistry.archivedSessionIds.includes(sessionId)) {
    return { ok: false, code: 'target-archived', lifecycle, reason: `resolved ${role} session ${sessionId} is archived; delivery skipped and never redirected`, retryable: false }
  }
  return { ok: true, sessionId, workspaceId: ownerWorkspace.id, lifecycle, role, repoKey: resolvedRepoKey, ticket: resolvedTicket }
}
