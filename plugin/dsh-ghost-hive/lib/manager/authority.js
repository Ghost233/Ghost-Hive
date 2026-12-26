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
