import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export class JointSourceError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'JointSourceError'
    this.code = code
  }
}

/** Supported joint verification timings. "unknown" means applicability is not verified yet. */
export const JOINT_PHASES = Object.freeze(['pre-merge', 'post-delivery', 'unknown'])

/**
 * Normalize one agreement's timing. Legacy agreements written before phases existed are
 * treated conservatively as pre-merge (the stricter, blocking timing) so an old record can
 * never silently skip evidence; anything unrecognized is "unknown" and must be verified.
 */
export function normalizeJointPhase(phase) {
  if (phase === 'pre-merge' || phase === 'post-delivery' || phase === 'unknown') return phase
  if (phase === undefined || phase === null || phase === '') return 'pre-merge'
  return 'unknown'
}

// T36 joint single source of truth (Q59/Q60). Scenarios come ONLY from registered agreements;
// evidence is bound to ONE agreement's persistent id plus the full space/main identity, so a
// same-id record from another space, another main issue, another round, or a cancelled and
// re-registered agreement can never satisfy this round — even when the SHA matches. Fields
// align with #34's accepted exchange records (command/exitCode/summary/path, exchangeRef
// reserved for the host to wire #34 output in).

function invalid(reason) {
  throw new Error('dsh-ghost-hive: invalid joint source (' + reason + ')')
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

const COMMIT_RE = /^[0-9a-f]{40,64}$/

function validateAgreement(record) {
  if (!record || !isNonEmptyString(record.id)) invalid('missing agreement id')
  if (!isNonEmptyString(record.spaceId)) invalid('missing space id')
  if (!isNonEmptyString(record.mainKey) || !Number.isSafeInteger(record.mainNumber) || record.mainNumber <= 0) invalid('invalid main identity')
  if (!isNonEmptyString(record.jointId)) invalid('invalid joint id')
  if (!isNonEmptyString(record.summary)) invalid('invalid summary')
  if (!Array.isArray(record.repos) || record.repos.length === 0 || record.repos.some(item => !isNonEmptyString(item))) invalid('invalid repos')
  if (!isNonEmptyString(record.registeredAt)) invalid('missing registeredAt')
  if (record.cancelledAt !== null && !isNonEmptyString(record.cancelledAt)) invalid('invalid cancelledAt')
  if (typeof record.active !== 'boolean') invalid('invalid active flag')
  if (record.phase !== undefined && !JOINT_PHASES.includes(record.phase)) invalid('invalid phase')
}

function validateDeclaration(record) {
  if (!record || !isNonEmptyString(record.id)) invalid('missing declaration id')
  if (!isNonEmptyString(record.spaceId)) invalid('missing space id')
  if (!isNonEmptyString(record.mainKey) || !Number.isSafeInteger(record.mainNumber) || record.mainNumber <= 0) invalid('invalid main identity')
  if (!isNonEmptyString(record.reason)) invalid('invalid reason')
  if (!isNonEmptyString(record.declaredAt)) invalid('missing declaredAt')
  if (record.revokedAt !== null && !isNonEmptyString(record.revokedAt)) invalid('invalid revokedAt')
  if (typeof record.active !== 'boolean') invalid('invalid active flag')
}

function validateEvidence(record) {
  if (!record || !isNonEmptyString(record.id)) invalid('missing evidence id')
  if (!isNonEmptyString(record.spaceId)) invalid('missing space id')
  if (!isNonEmptyString(record.mainKey) || !Number.isSafeInteger(record.mainNumber) || record.mainNumber <= 0) invalid('invalid main identity')
  if (!isNonEmptyString(record.agreementId)) invalid('missing agreement binding')
  if (!isNonEmptyString(record.jointId) || !isNonEmptyString(record.repoKey)) invalid('invalid evidence identity')
  if (!isNonEmptyString(record.command) || !Number.isSafeInteger(record.exitCode)) invalid('invalid command/exitCode')
  if (!isNonEmptyString(record.at)) invalid('missing at')
  if (record.commit !== null && !COMMIT_RE.test(record.commit)) invalid('invalid commit binding')
  if (record.summary !== null && !isNonEmptyString(record.summary)) invalid('invalid summary')
  if (record.path !== null && !isNonEmptyString(record.path)) invalid('invalid path')
  if (record.exchangeRef !== null && !isNonEmptyString(record.exchangeRef)) invalid('invalid exchangeRef')
}

function loadDocument(file, key) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  if (fs.existsSync(file)) {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!doc || doc.version !== 1 || !Array.isArray(doc[key])) invalid('unsupported format in ' + file)
    return doc
  }
  const doc = { version: 1, [key]: [] }
  persist(file, doc)
  return doc
}

function persist(file, doc) {
  const temp = file + '.' + process.pid + '.tmp'
  fs.writeFileSync(temp, JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 })
  fs.renameSync(temp, file)
}

/** One trusted joint source over two persisted ledgers (agreements + evidence). */
export function openJointSource({ agreementsFile, evidenceFile }) {
  const agreementsDoc = loadDocument(agreementsFile, 'agreements')
  const evidenceDoc = loadDocument(evidenceFile, 'evidence')
  // Older ledgers predate explicit "no joint needed" declarations; the field is added on the
  // next persisted write instead of rewriting the file at open.
  if (!Array.isArray(agreementsDoc.declarations)) agreementsDoc.declarations = []

  function commitAgreements(mutate) {
    const next = structuredClone(agreementsDoc)
    mutate(next)
    for (const record of next.agreements) validateAgreement(record)
    if (!Array.isArray(next.declarations)) next.declarations = []
    for (const record of next.declarations) validateDeclaration(record)
    persist(agreementsFile, next)
    agreementsDoc.agreements = next.agreements
    agreementsDoc.declarations = next.declarations
  }

  function commitEvidence(mutate) {
    const next = structuredClone(evidenceDoc)
    mutate(next)
    for (const record of next.evidence) validateEvidence(record)
    persist(evidenceFile, next)
    evidenceDoc.evidence = next.evidence
  }

  return {
    /** Registered (non-cancelled) agreements of one exact space+main — the only scenario source. */
    listAgreements({ spaceId, mainKey, mainNumber }) {
      return structuredClone(agreementsDoc.agreements.filter(item => item.spaceId === spaceId
        && item.mainKey === mainKey && item.mainNumber === mainNumber && item.active === true)
        .map(item => ({ ...item, phase: normalizeJointPhase(item.phase) })))
    },
    /**
     * Explicit "this main issue has no cross-repository joint scenario" declarations of one
     * exact space+main. The delivery gate consults them ONLY when no agreement is registered,
     * so "explicitly none" is never confused with "not registered yet".
     */
    listNoJointDeclarations({ spaceId, mainKey, mainNumber }) {
      return structuredClone((agreementsDoc.declarations ?? []).filter(item => item.spaceId === spaceId
        && item.mainKey === mainKey && item.mainNumber === mainNumber && item.active === true))
    },
    declareNoJoint({ spaceId, mainKey, mainNumber, reason }) {
      if (!isNonEmptyString(reason)) {
        throw new JointSourceError('INVALID_DECLARATION', '声明无需联调必须写明原因。')
      }
      const existing = (agreementsDoc.declarations ?? []).find(item => item.spaceId === spaceId && item.mainKey === mainKey
        && item.mainNumber === mainNumber && item.active === true)
      if (existing) {
        commitAgreements(next => {
          const target = next.declarations.find(item => item.id === existing.id)
          target.reason = reason.trim().slice(0, 1000)
        })
        return structuredClone(agreementsDoc.declarations.find(item => item.id === existing.id))
      }
      const record = {
        id: 'joint-none-' + randomUUID(),
        spaceId, mainKey, mainNumber,
        reason: reason.trim().slice(0, 1000),
        declaredAt: new Date().toISOString(),
        revokedAt: null,
        active: true,
      }
      commitAgreements(next => { next.declarations.push(record) })
      return structuredClone(record)
    },
    /**
     * Evidence of one agreement of one exact round, bound by the agreement's persistent id.
     * Records from another space/main/agreement id never surface here — a same jointId elsewhere
     * is a different scenario. Legacy records without an agreement binding are invisible to
     * verification (consumers treat their scenarios as 待核实).
     */
    listEvidence({ spaceId, mainKey, mainNumber, agreementId }) {
      return structuredClone(evidenceDoc.evidence.filter(item => item.spaceId === spaceId
        && item.mainKey === mainKey && item.mainNumber === mainNumber && item.agreementId === agreementId))
    },
    registerAgreement({ spaceId, mainKey, mainNumber, jointId, summary, repos, phase = undefined }) {
      if (!isNonEmptyString(jointId) || !Array.isArray(repos) || repos.length === 0) {
        throw new JointSourceError('INVALID_AGREEMENT', '登记联调约定需要 jointId 与非空 repos。')
      }
      if (phase !== undefined && !JOINT_PHASES.includes(phase)) {
        throw new JointSourceError('INVALID_PHASE', '联验时机必须是 pre-merge（合入前联验）、post-delivery（交付后联验）或 unknown（适用性待核实）。')
      }
      const now = new Date().toISOString()
      const existing = agreementsDoc.agreements.find(item => item.spaceId === spaceId && item.mainKey === mainKey
        && item.mainNumber === mainNumber && item.jointId === jointId && item.active === true)
      if (existing) {
        commitAgreements(next => {
          const target = next.agreements.find(item => item.id === existing.id)
          target.summary = String(summary ?? target.summary)
          target.repos = repos.slice()
          if (phase !== undefined) target.phase = phase
          else target.phase = normalizeJointPhase(target.phase)
        })
        return structuredClone({ ...agreementsDoc.agreements.find(item => item.id === existing.id), phase: normalizeJointPhase(agreementsDoc.agreements.find(item => item.id === existing.id).phase) })
      }
      const record = {
        id: 'joint-agreement-' + randomUUID(),
        spaceId, mainKey, mainNumber,
        jointId: jointId.trim(),
        summary: String(summary ?? jointId),
        repos: repos.slice(),
        phase: phase ?? 'pre-merge',
        registeredAt: now,
        cancelledAt: null,
        active: true,
      }
      commitAgreements(next => { next.agreements.push(record) })
      return structuredClone(record)
    },
    cancelAgreement({ spaceId, mainKey, mainNumber, jointId }) {
      const existing = agreementsDoc.agreements.find(item => item.spaceId === spaceId && item.mainKey === mainKey
        && item.mainNumber === mainNumber && item.jointId === jointId && item.active === true)
      if (!existing) throw new JointSourceError('AGREEMENT_NOT_FOUND', '联调约定不存在：' + jointId)
      commitAgreements(next => {
        const target = next.agreements.find(item => item.id === existing.id)
        target.active = false
        target.cancelledAt = new Date().toISOString()
      })
      // Re-registering after cancellation mints a NEW persistent id: evidence bound to the old
      // agreement id can never satisfy the new one, even at the same SHA.
      return structuredClone({ ...agreementsDoc.agreements.find(item => item.id === existing.id), phase: normalizeJointPhase(agreementsDoc.agreements.find(item => item.id === existing.id).phase) })
    },
    /**
     * Record verification evidence bound to the CURRENT trusted agreement of this exact round.
     * The repository must be a participant of that agreement; otherwise the write is refused.
     * Evidence is stored with the agreement's persistent id — cross-space/main/cancelled hits
     * are impossible by construction, and legacy unbound records stay 待核实 forever.
     */
    recordEvidence({ spaceId, mainKey, mainNumber, jointId, repoKey, command, exitCode, commit = null, summary = null, path = null, exchangeRef = null, at = null }) {
      if (!isNonEmptyString(jointId) || !isNonEmptyString(repoKey) || !isNonEmptyString(command) || !Number.isSafeInteger(exitCode)) {
        throw new JointSourceError('INVALID_EVIDENCE', '联调证据需要 jointId/repoKey/command/exitCode。')
      }
      if (commit !== null && !COMMIT_RE.test(commit)) {
        throw new JointSourceError('INVALID_EVIDENCE', '联调证据的 commit 绑定必须是完整提交 SHA。')
      }
      const agreement = agreementsDoc.agreements.find(item => item.spaceId === spaceId && item.mainKey === mainKey
        && item.mainNumber === mainNumber && item.jointId === jointId && item.active === true)
      if (!agreement) {
        throw new JointSourceError('AGREEMENT_NOT_FOUND', '联调证据 ' + jointId + ' 没有本轮（空间/主单）仍有效的已登记约定；请先登记约定。')
      }
      if (!agreement.repos.includes(repoKey.trim())) {
        throw new JointSourceError('REPO_NOT_IN_AGREEMENT', '仓库 ' + repoKey + ' 不是联调约定 ' + jointId + ' 的参与仓。')
      }
      const record = {
        id: 'joint-evidence-' + randomUUID(),
        agreementId: agreement.id,
        spaceId,
        mainKey,
        mainNumber,
        jointId: jointId.trim(),
        repoKey: repoKey.trim(),
        command: command.trim().slice(0, 1000),
        exitCode,
        at: at ?? new Date().toISOString(),
        commit,
        summary: summary === null ? null : String(summary).slice(0, 2000),
        path: path === null ? null : String(path).slice(0, 1000),
        exchangeRef,
      }
      commitEvidence(next => { next.evidence.push(record) })
      return structuredClone(record)
    },
  }
}
