import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export class FinalCandidateStoreError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'FinalCandidateStoreError'
    this.code = code
  }
}

// T36 (Q60-Q61, Q111): one final delivery candidate per repository and iteration.
// A record pins the exact reviewed integration head (or its conflict resolution)
// that the final PR carries; approval and formal-branch merges are out of scope
// (#46/#47) and never become states of this store.
const CANDIDATE_STATUS = new Set(['pending-verification', 'prepared'])
const COMMIT_RE = /^[0-9a-f]{40,64}$/

function invalid(reason) {
  throw new Error('dsh-ghost-hive: invalid final candidate store (' + reason + ')')
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function validateEvidenceList(list) {
  if (!Array.isArray(list)) invalid('invalid evidence list')
  for (const entry of list) {
    if (!entry || !isNonEmptyString(entry.command)) invalid('invalid evidence entry')
  }
}

function validateRerun(list) {
  validateEvidenceList(list)
  for (const entry of list) {
    if (typeof entry.exitCode !== 'number' || !isNonEmptyString(entry.ranAt)) invalid('invalid rerun evidence')
  }
}

function validateSource(source) {
  if (!source || typeof source !== 'object') invalid('invalid source')
  if (!isNonEmptyString(source.issueKey) || !Number.isSafeInteger(source.number) || source.number <= 0) invalid('invalid source issue')
  if (!isNonEmptyString(source.executionId) || !isNonEmptyString(source.reviewId)
    || !isNonEmptyString(source.executionPrId) || !isNonEmptyString(source.integrationMergeId)) invalid('invalid source lineage')
  if (!COMMIT_RE.test(source.candidateCommit ?? '') || !COMMIT_RE.test(source.mergeCommit ?? '')) invalid('invalid source commits')
  if (!Array.isArray(source.changedFiles) || source.changedFiles.some(file => typeof file !== 'string')) invalid('invalid source files')
  if (!source.checks || typeof source.checks !== 'object') invalid('invalid source checks')
  validateRerun(source.checks.rerun ?? [])
  validateEvidenceList(source.checks.reused ?? [])
  if (!source.review || typeof source.review !== 'object') invalid('invalid source review')
  if (!Number.isSafeInteger(source.review.round) || source.review.round < 1) invalid('invalid review round')
  if (source.review.verdict !== 'pass') invalid('invalid review verdict')
  validateEvidenceList(source.review.tests ?? [])
  if (typeof source.settled !== 'boolean') invalid('invalid source settled flag')
}

function validateDocument(document) {
  if (!document || document.version !== 1 || !Array.isArray(document.candidates)) invalid('unsupported format')
  const ids = new Set()
  const keys = new Set()
  for (const record of document.candidates) {
    if (!record || !isNonEmptyString(record.id) || ids.has(record.id)) invalid('missing or duplicate id')
    if (!isNonEmptyString(record.spaceId)) invalid('missing space id')
    if (!isNonEmptyString(record.mainKey) || !Number.isSafeInteger(record.mainNumber) || record.mainNumber <= 0) invalid('invalid main issue identity')
    if (!isNonEmptyString(record.repoKey)) invalid('missing repo key')
    if (!isNonEmptyString(record.host) || !isNonEmptyString(record.owner) || !isNonEmptyString(record.repo)) invalid('missing repository identity')
    if (!isNonEmptyString(record.iterationId)) invalid('missing iteration id')
    if (!isNonEmptyString(record.integrationBranch) || !isNonEmptyString(record.headBranch) || !isNonEmptyString(record.targetBranch)) invalid('missing branches')
    if (!COMMIT_RE.test(record.headCommit ?? '')) invalid('invalid head commit')
    if (!COMMIT_RE.test(record.integrationHead ?? '')) invalid('invalid integration head')
    if (typeof record.stale !== 'boolean') invalid('invalid stale flag')
    if (!Array.isArray(record.history)) invalid('invalid history')
    for (const event of record.history) {
      if (!event || !isNonEmptyString(event.at) || !isNonEmptyString(event.event)) invalid('invalid history event')
    }
    if (!record.scene || typeof record.scene !== 'object' || !isNonEmptyString(record.scene.kind)) invalid('invalid scene spec')
    if (!COMMIT_RE.test(record.targetBaseCommit ?? '') || !COMMIT_RE.test(record.targetTip ?? '')) invalid('invalid target commits')
    if (!Array.isArray(record.sources) || record.sources.length === 0) invalid('missing sources')
    record.sources.forEach(validateSource)
    if (!record.drift || typeof record.drift !== 'object') invalid('invalid drift')
    if (typeof record.drift.changed !== 'boolean' || !Array.isArray(record.drift.advancedFiles)) invalid('invalid drift fields')
    if (record.drift.advancedFiles.some(file => typeof file !== 'string')) invalid('invalid drift files')
    if (typeof record.drift.conflicted !== 'boolean') invalid('invalid drift conflict flag')
    if (record.drift.resolvedCommit !== null && !COMMIT_RE.test(record.drift.resolvedCommit)) invalid('invalid resolved commit')
    if (!record.verification || typeof record.verification !== 'object') invalid('invalid verification')
    validateEvidenceList(record.verification.reused ?? [])
    validateRerun(record.verification.rerun ?? [])
    if (!record.joint || typeof record.joint !== 'object') invalid('invalid joint section')
    if (!Array.isArray(record.joint.expectations)) invalid('invalid joint expectations')
    for (const expectation of record.joint.expectations) {
      if (!expectation || !isNonEmptyString(expectation.id) || !isNonEmptyString(expectation.summary)) invalid('invalid joint expectation')
      if (!Array.isArray(expectation.repos) || expectation.repos.length === 0) invalid('invalid joint repos')
      if (typeof expectation.covered !== 'boolean') invalid('invalid joint coverage')
    }
    if (typeof record.joint.complete !== 'boolean') invalid('invalid joint completeness')
    if (!Array.isArray(record.gaps) || record.gaps.some(gap => typeof gap !== 'string')) invalid('invalid gaps')
    if (!Array.isArray(record.risks) || record.risks.some(risk => typeof risk !== 'string')) invalid('invalid risks')
    if (typeof record.complete !== 'boolean') invalid('invalid completeness')
    if (!CANDIDATE_STATUS.has(record.status)) invalid('invalid status')
    if (record.status === 'pending-verification') {
      // A pending candidate may hold the raw create receipt while it waits for the
      // verified read-back; only the verified PR snapshot is forbidden.
      if (record.prReadback !== null) invalid('pending record must not carry a PR snapshot')
    } else if (!record.pr || !Number.isSafeInteger(record.pr.number) || record.pr.number <= 0 || !isNonEmptyString(record.pr.url)) {
      invalid('missing PR receipt')
    }
    if (!Number.isSafeInteger(record.attempts) || record.attempts < 0) invalid('invalid attempts')
    if (record.lastWritePhase !== null && record.lastWritePhase !== 'create' && record.lastWritePhase !== 'metadata' && record.lastWritePhase !== 'push') invalid('invalid last write phase')
    if (record.bodySync !== 'synced' && record.bodySync !== 'pending-verification') invalid('invalid body sync state')
    if (record.pendingPush !== null) {
      const plan = record.pendingPush
      if (!plan || typeof plan !== 'object') invalid('invalid pending push')
      if (!COMMIT_RE.test(plan.oldHeadCommit ?? '') || !COMMIT_RE.test(plan.newHeadCommit ?? '')) invalid('invalid pending push shas')
      if (!Number.isSafeInteger(plan.number) || plan.number <= 0) invalid('invalid pending push pr number')
      if (!isNonEmptyString(plan.targetBranch) || !COMMIT_RE.test(plan.targetTip ?? '')) invalid('invalid pending push target')
      if (!isNonEmptyString(plan.planFingerprint)) invalid('invalid pending push fingerprint')
      if (typeof plan.body !== 'string') invalid('invalid pending push body')
      if (!isNonEmptyString(plan.at)) invalid('invalid pending push at')
      if (plan.integrationHead !== undefined && !COMMIT_RE.test(plan.integrationHead ?? '')) invalid('invalid pending push integration head')
    }
    if (record.pendingBody !== null && typeof record.pendingBody !== 'string') invalid('invalid pending body')
    if (typeof record.planFingerprint !== 'string') invalid('invalid plan fingerprint')
    if (record.lastError !== null && (typeof record.lastError !== 'object' || !isNonEmptyString(record.lastError.code))) invalid('invalid lastError')
    if (!isNonEmptyString(record.createdAt)) invalid('missing createdAt')
    const key = record.iterationId + ' ' + record.repoKey
    if (keys.has(key)) invalid('duplicate final candidate for one iteration and repository')
    keys.add(key)
    ids.add(record.id)
  }
  return document
}

export function openFinalCandidateStore(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
  let document
  if (fs.existsSync(filePath)) {
    document = validateDocument(JSON.parse(fs.readFileSync(filePath, 'utf8')))
  } else {
    document = { version: 1, candidates: [] }
    persist(document)
  }

  function persist(next) {
    const temp = filePath + '.' + process.pid + '.tmp'
    fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, filePath)
  }

  function commit(next) {
    validateDocument(next)
    persist(next)
    document = next
  }

  function byId(next, id) {
    const record = next.candidates.find(item => item.id === id)
    if (!record) throw new FinalCandidateStoreError('CANDIDATE_NOT_FOUND', 'final candidate not found: ' + id)
    return record
  }

  return {
    list() {
      return structuredClone(document.candidates)
    },
    listByIteration(iterationId) {
      return structuredClone(document.candidates.filter(item => item.iterationId === iterationId))
    },
    /** One final candidate per iteration and repository (Q60-Q61: two execution PRs in one repo still yield exactly one final PR). */
    findByIterationRepo(iterationId, repoKey) {
      const record = document.candidates.find(item => item.iterationId === iterationId && item.repoKey === repoKey)
      return record ? structuredClone(record) : undefined
    },
    /** Record one pending-verification candidate before any remote write can land. */
    register(input) {
      const existing = document.candidates.find(item => item.iterationId === input.iterationId && item.repoKey === input.repoKey)
      if (existing) return { record: structuredClone(existing), created: false }
      const now = new Date().toISOString()
      const record = {
        id: 'final-candidate-' + randomUUID(),
        status: 'pending-verification',
        pr: null,
        prReadback: null,
        stale: false,
        history: [],
        bodySync: 'synced',
        pendingBody: null,
        pendingPush: null,
        planFingerprint: '',
        lastError: null,
        attempts: 0,
        lastWritePhase: null,
        createdAt: now,
        ...input,
      }
      const next = structuredClone(document)
      next.candidates.push(record)
      commit(next)
      return { record: structuredClone(record), created: true }
    },
    /** One controlled transition; identity, iteration and repository stay immutable. */
    update(id, mutate) {
      const next = structuredClone(document)
      const target = byId(next, id)
      mutate(target)
      target.updatedAt = new Date().toISOString()
      commit(next)
      return structuredClone(target)
    },
    /** Drop a pending record when the create attempt failed before any remote write. */
    remove(id) {
      const next = structuredClone(document)
      const record = next.candidates.find(item => item.id === id)
      if (!record) throw new FinalCandidateStoreError('CANDIDATE_NOT_FOUND', 'final candidate not found: ' + id)
      if (record.status !== 'pending-verification') throw new FinalCandidateStoreError('CANDIDATE_NOT_PENDING', 'record ' + id + ' is no longer pending and cannot be removed')
      next.candidates = next.candidates.filter(item => item.id !== id)
      commit(next)
    },
  }
}
