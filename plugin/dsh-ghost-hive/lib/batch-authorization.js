// Transient, process-local proof that a batch handoff's start authorization was
// verified from the persisted handoff ledger and the owner confirmation ledger.
// Only the object identity issued here carries proof; serialized flags never do.
const issued = new WeakMap()

function intakeIdentity(record) {
  if (!record || typeof record !== 'object' || record.takeover?.state !== 'taken-over') return null
  const id = typeof record.id === 'string' ? record.id.trim() : ''
  const spaceId = typeof record.spaceId === 'string' ? record.spaceId.trim() : ''
  const repoKey = typeof record.repoKey === 'string' ? record.repoKey.trim() : ''
  const number = record.number
  if (!id || !spaceId || !repoKey || !Number.isSafeInteger(number) || number <= 0) return null
  return JSON.stringify([id, spaceId, repoKey, number])
}

export function issueBatchStartAuthorization(record, { planId, recheck } = {}) {
  const identity = intakeIdentity(record)
  if (!identity || typeof recheck !== 'function') return false
  issued.set(record, Object.freeze({ planId: planId ?? null, recheck, identity }))
  return true
}

/** Rebind the SAME verified proof onto the freshest persisted intake object after a re-read. */
export function reissueBatchStartAuthorization(source, target) {
  const proof = source && typeof source === 'object' ? issued.get(source) : null
  if (!proof || !target || typeof target !== 'object') return false
  const sourceIdentity = intakeIdentity(source)
  const targetIdentity = intakeIdentity(target)
  if (!sourceIdentity || !targetIdentity || sourceIdentity !== targetIdentity) return false
  if (proof.identity !== targetIdentity) return false
  const existing = issued.get(target)
  if (existing && existing !== proof) return false
  issued.set(target, proof)
  return true
}

/** Re-verify the issuer's evidence for this exact intake object; fail closed. */
export function verifyBatchStartAuthorization({ space, intake } = {}) {
  if (!space?.id || !intake || typeof intake !== 'object') return null
  const proof = issued.get(intake)
  if (!proof) return null
  if (intake.spaceId !== space.id || intake.takeover?.state !== 'taken-over') return null
  const identity = intakeIdentity(intake)
  if (proof.identity !== identity) return null
  let current = null
  try { current = proof.recheck() } catch { return null }
  if (!current?.ok) return null
  if (proof.planId !== null && current.planId !== proof.planId) return null
  return { authorized: true, planId: current.planId ?? proof.planId ?? null }
}

/**
 * Unified start-authorization gate for seat/worktree/prompt checkpoints.
 * A proof bound to this exact object is ALWAYS re-verified, even when the record
 * also carries a persisted startIntent. A ticket that belongs to the persisted
 * batch handoff ledger requires a valid proof and cannot bypass it through a
 * persisted startIntent. Standalone ordinary records keep their existing path.
 */
export function verifyStartAuthorization({ space, intake, intakeStore = null } = {}) {
  if (!space?.id || !intake || typeof intake !== 'object') {
    return { ok: false, kind: null, reason: 'INTAKE_REQUIRED', message: '工单接管登记无效，不能确认开工授权。' }
  }
  if (issued.has(intake)) {
    const current = verifyBatchStartAuthorization({ space, intake })
    if (!current) {
      return {
        ok: false, kind: 'batch', reason: 'BATCH_AUTHORIZATION_REVOKED',
        message: '批次开工授权已失效、撤销、暂停或确认范围已变更；即使已有普通开工意图也须重新核实，未继续执行。',
      }
    }
    return { ok: true, kind: 'batch', planId: current.planId ?? null }
  }
  let scoped = false
  if (intakeStore && typeof intakeStore.getPlanHandoff === 'function' && intake.repoKey && Number.isSafeInteger(intake.number)) {
    try {
      scoped = Boolean(intakeStore.getPlanHandoff({ spaceId: space.id, issueKey: `${intake.repoKey}#${intake.number}` }))
    } catch {
      return { ok: false, kind: 'batch', reason: 'BATCH_AUTHORIZATION_UNREADABLE', message: '无法回读批次交办授权依据；不凭普通开工意图绕过复核。' }
    }
  }
  if (scoped) {
    return {
      ok: false, kind: 'batch', reason: 'BATCH_PROOF_REQUIRED',
      message: '工单属于批次交办范围，当前对象没有可复核的有效批次授权证明；不凭普通开工意图绕过复核。',
    }
  }
  if (intake.startIntent?.requested === true) return { ok: true, kind: 'ordinary', planId: null }
  return {
    ok: false, kind: null, reason: 'START_NOT_REQUESTED',
    message: '工单尚未形成正式开工意图；排队阶段不预建工作树。',
  }
}
