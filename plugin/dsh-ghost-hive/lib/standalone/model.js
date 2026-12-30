import { allSpaceRepos, repositoryKey } from '../multi-repo.js'

export const STANDALONE_VERSION = 1
export const STANDALONE_INITIATORS = Object.freeze(['repo-owner', 'ordinary-main', 'space-manager'])
export const STANDALONE_RESULT_AUDIENCES = Object.freeze(['repo-owner', 'origin-initiator'])
export const STANDALONE_DELIVERY_OUTCOMES = Object.freeze(['accepted', 'observed', 'rejected', 'unknown', 'error', 'unavailable'])
export const STANDALONE_HANDOFF_OUTCOMES = Object.freeze(['accepted', 'observed', 'rejected', 'unknown', 'error'])

export class StandaloneError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'StandaloneError'
    this.code = code
  }
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/** A business repo is a multi-repo space's bound business repository; the coordination repo is never a business repo. */
export function isBusinessRepo(space, repo) {
  if (!space?.multiRepoMode || !space.coordinationRepo || !Array.isArray(space.businessRepos) || !repo) return false
  if (repo.workspaceId === space.coordinationRepo.workspaceId) return false
  if (repositoryKey(repo) === repositoryKey(space.coordinationRepo)) return false
  return space.businessRepos.some(item => item.workspaceId === repo.workspaceId && repositoryKey(item) === repositoryKey(repo))
}

export function standaloneRepoOf(space, intake) {
  if (!space || !intake) return null
  return allSpaceRepos(space).find(repo => repositoryKey(repo) === intake.repoKey) ?? null
}

// Only a recorded business-repository takeover can use direct delivery in a multi-repo space.
export function directBusinessRepo(space, intake) {
  const meta = intake?.standalone
  if (!meta || !space?.multiRepoMode || intake.spaceId !== space.id || intake.parentKey || intake.directParentKey || intake.plan || intake.role !== 'root' || intake.scope?.state === 'cancelled') return null
  const repo = standaloneRepoOf(space, intake)
  if (!isBusinessRepo(space, repo) || meta.repoKey !== intake.repoKey || meta.workspaceId !== repo.workspaceId || meta.ownerId !== repo.owner?.id) return null
  const origin = meta.initiatedBy
  if (!origin?.sessionId || origin.sessionId !== intake.takeover?.sessionId
    || origin.workspaceId !== (origin.kind === 'space-manager' ? space.coordinationRepo.workspaceId : repo.workspaceId)) return null
  if (origin.kind === 'repo-owner' && origin.sessionId !== repo.owner.sessionId) return null
  return repo
}

/**
 * Classify an explicit takeover in a multi-repo business repository. A manager
 * takeover in the coordination repo or a single-repo space never becomes standalone,
 * and a takeover with a saved plan keeps the existing plan/ownership path untouched.
 */
export function hasNonStandaloneOwnership(record) {
  return Boolean(record && !record.standalone)
}

/**
 * An existing multi-repo business-repo root record missing standalone, plan,
 * parent/child links and active execution may be safely backfilled only by the
 * current registered space manager for a verified handoff or retake.
 */
export function isLegacyManagerStandaloneCandidate({
  space,
  repo,
  sessionId,
  existing = null,
  hasPlan = false,
  hasParent = false,
  hasChildren = false,
  hasActiveExecution = false,
}) {
  if (!existing || existing.standalone) return false
  if (hasPlan || hasParent || hasChildren || hasActiveExecution) return false
  if (!isBusinessRepo(space, repo) || !nonEmpty(sessionId)) return false
  if (space.managerSessionId !== sessionId) return false
  if (existing.spaceId !== space.id || existing.coordinationOnly === true) return false
  if (existing.role !== 'root' || existing.parentKey || existing.directParentKey || existing.plan) return false
  if (existing.mainSessionId != null && existing.mainSessionId !== sessionId) return false
  return nonEmpty(repo.owner?.id)
}

export function classifyStandaloneTakeover({
  space,
  repo,
  sessionId,
  hasPlan = false,
  hasParent = false,
  existing = null,
  initiatedBy = null,
  hasChildren = false,
  hasActiveExecution = false,
}) {
  if (hasPlan || hasParent || !isBusinessRepo(space, repo) || !nonEmpty(sessionId)) return null
  if (initiatedBy === 'space-manager' && space.managerSessionId !== sessionId) return null
  const managerBackfill = initiatedBy === 'space-manager'
    && isLegacyManagerStandaloneCandidate({ space, repo, sessionId, existing, hasPlan, hasParent, hasChildren, hasActiveExecution })
  if (hasNonStandaloneOwnership(existing) && !managerBackfill) return null
  const ownerId = repo.owner?.id
  if (!nonEmpty(ownerId)) return null
  const managerInitiated = initiatedBy === 'space-manager' && space.managerSessionId === sessionId
  const kind = managerInitiated ? 'space-manager' : (repo.owner.sessionId === sessionId ? 'repo-owner' : 'ordinary-main')
  return {
    version: STANDALONE_VERSION,
    kind: 'business-repo-standalone',
    workspaceId: repo.workspaceId,
    repoKey: repositoryKey(repo),
    ownerId,
    ownerSessionId: nonEmpty(repo.owner.sessionId) ? repo.owner.sessionId : null,
    managerRole: 'repo-owner',
    initiatedBy: {
      kind,
      sessionId,
      workspaceId: managerInitiated ? space.coordinationRepo.workspaceId : repo.workspaceId,
      ...(kind === 'repo-owner' ? { ownerId } : {}),
    },
  }
}

export function validateStandaloneMetadata(value, { repoKey = null } = {}) {
  const fail = reason => { throw new Error('dsh-ghost-hive: invalid standalone intake (' + reason + ')') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('shape')
  if (value.version !== STANDALONE_VERSION) fail('version')
  if (value.kind !== 'business-repo-standalone') fail('kind')
  if (!nonEmpty(value.workspaceId)) fail('workspaceId')
  if (!nonEmpty(value.repoKey)) fail('repoKey')
  if (repoKey !== null && value.repoKey !== repoKey) fail('repoKey mismatch')
  if (!nonEmpty(value.ownerId)) fail('ownerId')
  if (value.ownerSessionId !== null && value.ownerSessionId !== undefined && !nonEmpty(value.ownerSessionId)) fail('ownerSessionId')
  if (value.ownerHandoff !== undefined && value.ownerHandoff !== null) validateStandaloneOwnerHandoff(value.ownerHandoff, { ownerId: value.ownerId, sessionId: value.ownerSessionId })
  if (value.managerRole !== 'repo-owner') fail('managerRole')
  if (!value.initiatedBy || typeof value.initiatedBy !== 'object') fail('initiatedBy')
  if (!STANDALONE_INITIATORS.includes(value.initiatedBy.kind)) fail('initiator kind')
  if (!nonEmpty(value.initiatedBy.sessionId)) fail('initiator session')
  if (!nonEmpty(value.initiatedBy.workspaceId)) fail('initiator workspace')
  if ((value.initiatedBy.workspaceId === value.workspaceId) === (value.initiatedBy.kind === 'space-manager')) fail('initiator workspace mismatch')
  if (value.initiatedBy.kind === 'repo-owner' && value.initiatedBy.ownerId !== value.ownerId) fail('initiator owner')
  if (value.initiatedBy.kind !== 'repo-owner' && value.initiatedBy.ownerId !== undefined) fail('ordinary initiator owner')
  if (!nonEmpty(value.createdAt)) fail('createdAt')
  return value
}

/** Snapshot carried by a review record so result routing is bound to the standalone handoff at start time. */
export function standaloneReviewSnapshot(intake) {
  const standalone = intake?.standalone
  if (!standalone) return null
  return {
    version: STANDALONE_VERSION,
    kind: 'business-repo-standalone',
    workspaceId: standalone.workspaceId,
    repoKey: standalone.repoKey,
    ownerId: standalone.ownerId,
    ownerSessionId: standalone.ownerSessionId ?? null,
    managerRole: 'repo-owner',
    initiatedBy: {
      kind: standalone.initiatedBy.kind,
      sessionId: standalone.initiatedBy.sessionId,
      workspaceId: standalone.initiatedBy.workspaceId,
      ...(standalone.initiatedBy.ownerId ? { ownerId: standalone.initiatedBy.ownerId } : {}),
    },
    createdAt: standalone.createdAt,
  }
}

export function validateStandaloneReviewSnapshot(value, { repoKey = null } = {}) {
  validateStandaloneMetadata(value, { repoKey })
  return value
}

export function validateStandaloneOwnerHandoff(entry, { ownerId = null, sessionId = null } = {}) {
  const fail = reason => { throw new Error('dsh-ghost-hive: invalid standalone owner handoff (' + reason + ')') }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail('shape')
  if (entry.version !== STANDALONE_VERSION) fail('version')
  for (const key of ['deliveryId', 'ownerId', 'sessionId', 'at']) if (!nonEmpty(entry[key])) fail(key)
  if (!STANDALONE_HANDOFF_OUTCOMES.includes(entry.outcome)) fail('outcome')
  if (entry.detail !== null && typeof entry.detail !== 'string') fail('detail')
  if (!Number.isSafeInteger(entry.attempts) || entry.attempts < 1) fail('attempts')
  if (ownerId !== null && entry.ownerId !== ownerId) fail('ownerId mismatch')
  if (sessionId !== null && entry.sessionId !== sessionId) fail('sessionId mismatch')
  return entry
}

export function validateStandaloneDelivery(entry) {
  const fail = reason => { throw new Error('dsh-ghost-hive: invalid standalone result delivery (' + reason + ')') }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail('shape')
  for (const key of ['deliveryId', 'key', 'sessionId', 'at']) if (!nonEmpty(entry[key])) fail(key)
  if (!STANDALONE_RESULT_AUDIENCES.includes(entry.audience)) fail('audience')
  if (!STANDALONE_DELIVERY_OUTCOMES.includes(entry.outcome)) fail('outcome')
  if (entry.detail !== null && typeof entry.detail !== 'string') fail('detail')
  if (!Number.isSafeInteger(entry.round) || entry.round < 1) fail('round')
  if (typeof entry.final !== 'boolean') fail('final')
  if (!nonEmpty(entry.verdict)) fail('verdict')
  return entry
}
