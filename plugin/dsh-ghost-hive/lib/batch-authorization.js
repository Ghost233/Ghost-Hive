// Transient, process-local proof that a batch handoff's start authorization was
// verified from the persisted handoff ledger and the owner confirmation ledger.
// Only the object identity issued here carries proof; serialized flags never do.
const issued = new WeakMap()

export function issueBatchStartAuthorization(record, { planId, recheck } = {}) {
  if (!record || typeof record !== 'object' || typeof recheck !== 'function') return false
  issued.set(record, Object.freeze({ planId: planId ?? null, recheck }))
  return true
}

/** Re-verify the issuer's evidence for this exact intake object; fail closed. */
export function verifyBatchStartAuthorization({ space, intake } = {}) {
  if (!space?.id || !intake || typeof intake !== 'object') return null
  const proof = issued.get(intake)
  if (!proof) return null
  if (intake.spaceId !== space.id || intake.takeover?.state !== 'taken-over') return null
  let current = null
  try { current = proof.recheck() } catch { return null }
  if (!current?.ok) return null
  if (proof.planId !== null && current.planId !== proof.planId) return null
  return { authorized: true, planId: current.planId ?? proof.planId ?? null }
}
