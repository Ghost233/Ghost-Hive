// One authority rule shared by managerChat, its re-entry guard and consultations:
// a space has at most one manager claim across the explicit managerSessionId and
// legacy/current intake mainSessionId records. Workspace membership is verified
// separately by the caller against the coordination workspace binding.
export function resolveSpaceManagerClaim(space, intakes = []) {
  const claims = new Set((Array.isArray(intakes) ? intakes : [])
    .filter(record => record?.spaceId === space?.id)
    .map(record => record.mainSessionId)
    .filter(id => typeof id === 'string' && id.trim() !== ''))
  if (space?.managerSessionId) claims.add(space.managerSessionId)
  if (claims.size !== 1) return { claimCount: claims.size, sessionId: null }
  const [sessionId] = claims
  return { claimCount: 1, sessionId }
}

export function managerBelongsToWorkspace(space, managerId, registry) {
  if (!space || !managerId) return false
  const primary = space.multiRepoMode ? space.coordinationRepo : space.repo
  const workspace = primary ? registry?.get?.(primary.workspaceId) : null
  return Array.isArray(workspace?.sessionIds) && workspace.sessionIds.includes(managerId)
}

export function isSchedulingManager(id, spaces, intakes, registry) {
  return spaces.some(space => resolveSpaceManagerClaim(space, intakes).sessionId === id &&
    managerBelongsToWorkspace(space, id, registry))
}
