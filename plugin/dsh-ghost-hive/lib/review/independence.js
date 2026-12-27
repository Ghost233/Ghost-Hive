/**
 * Eligibility is a property of the whole recorded participation history, not
 * only the executor who is current when a review or adjudication is opened.
 * Every party comes from issue-owned ledgers; parent links come only from the
 * Host's native session list. Missing parties or intermediate links fail closed.
 */
export async function assertIndependentParticipant({
  sessionController,
  candidate,
  parties,
  role,
  action,
  stateLabel,
  codes,
  makeError = (code, message) => new Error(message),
}) {
  const fail = (code, message) => { throw makeError(code, message) }
  if (!sessionController || typeof sessionController.list !== 'function') {
    fail(codes.controllerRequired, `必须从宿主原生会话列表核对${role}血缘，不能只凭调用方声明。`)
  }
  let listed
  try {
    listed = await sessionController.list({}, AbortSignal.timeout(30_000))
  } catch (error) {
    fail(codes.lineageUnverified, `无法读取宿主会话血缘：${String(error?.message ?? error)}`)
  }
  const rows = Array.isArray(listed?.items) ? listed.items : []
  const byId = new Map(rows.map(row => [row.sessionId, row]))
  // Every recorded participant must be present, including replaced developers
  // and earlier formal reviewers; an absent historical row is never ignored.
  for (const party of parties) {
    if (!byId.has(party.sessionId)) {
      fail(codes.lineageUnverified, `宿主会话列表缺少${party.label} ${party.sessionId}；血缘无法完整核实，${stateLabel}待核实。`)
    }
  }
  const candidateId = candidate.sessionId
  if (!byId.has(candidateId)) fail(codes.sessionUnknown, `${role}会话 ${candidateId} 不在宿主会话列表中。`)
  const nextParent = (sessionId, direction) => {
    const parent = byId.get(sessionId)?.parentSessionId ?? null
    if (parent !== null && !byId.has(parent)) {
      fail(codes.lineageUnverified, `${direction}血缘缺少中间会话 ${parent}（${sessionId} 的父级）；血缘无法完整核实，${stateLabel}待核实。`)
    }
    return parent
  }
  // Map each excluded session to its recorded role. A seed keeps its own role;
  // any ancestor not itself a seed is attributed to the first party that reaches it.
  const partyOf = new Map()
  for (const party of parties) {
    if (!partyOf.has(party.sessionId)) partyOf.set(party.sessionId, { kind: 'party', ...party })
  }
  const expanded = new Set(parties.map(party => party.sessionId))
  for (const party of parties) {
    let cursor = nextParent(party.sessionId, party.label)
    while (cursor && !expanded.has(cursor)) {
      expanded.add(cursor)
      if (!partyOf.has(cursor)) {
        partyOf.set(cursor, { kind: 'ancestor', sessionId: cursor, label: party.label, partySessionId: party.sessionId })
      }
      cursor = nextParent(cursor, party.label)
    }
  }
  const describe = party => party.kind === 'ancestor'
    ? `${party.label} ${party.partySessionId} 的祖先会话`
    : `${party.label} ${party.sessionId}`
  const own = partyOf.get(candidateId)
  if (own) fail(codes.notIndependent, `${role} ${candidateId} 是${describe(own)}，不能独立${action}。`)
  const visited = new Set()
  let cursor = candidateId
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor)
    const party = partyOf.get(cursor)
    if (party) {
      fail(codes.notIndependent, `${role} ${candidateId} 位于${party.label} ${party.partySessionId ?? party.sessionId} 的血缘中（临时子代理或同一会话链），不能独立${action}。`)
    }
    cursor = nextParent(cursor, role)
  }
  return { candidateRow: byId.get(candidateId) }
}
