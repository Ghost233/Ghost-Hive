import { createHash } from 'node:crypto'
import { hasCoordinationStart } from '../start/source.js'
import { repositoryKey } from '../multi-repo.js'
import { ticketRef } from '../routing/address.js'
import { activeCoordinationSessionId, isCoordinationSessionUsable } from '../coordination/main-issue-session.js'

const prefix = 'integration-ready:'
const active = row => row?.takeover?.state === 'taken-over' && row.issueState === 'OPEN'
  && !row.cancelled && row.scope?.state !== 'cancelled' && !row.hold?.active && !row.queue?.hold && !row.startIntent?.revoked

const nonEmpty = value => typeof value === 'string' && value.trim() !== ''

// Verify continuous, committed, synced same-space manager handover evidence
// from the original proof authorizer to the current space manager without
// altering the original proof or widening global start authorization.
function verifyCommittedManagerChain({ space, intake, ref, managerHandoverStore }) {
  if (!space || !intake || !ref || !managerHandoverStore || typeof managerHandoverStore.getSpace !== 'function') return null
  const ledger = managerHandoverStore.getSpace(space.id)
  if (ledger?.pending) return null
  const currentManager = nonEmpty(space.managerSessionId) ? space.managerSessionId.trim() : null
  if (!currentManager || intake.mainSessionId !== currentManager) return null
  if (ledger?.current?.sessionId && ledger.current.sessionId !== currentManager) return null

  if (hasCoordinationStart({ intake, space }, ref)) {
    return { managerSessionId: currentManager, managerGeneration: ledger?.current?.generation ?? null, viaHandover: false }
  }
  if (!ledger || ledger.current?.sessionId !== currentManager || !Number.isSafeInteger(ledger.current?.generation)) return null

  // Same structural and original-turn preconditions as hasCoordinationStart,
  // except proof.sessionId is traced through committed handovers to currentManager.
  if (!space.multiRepoMode || !space.coordinationRepo || repositoryKey(space.coordinationRepo) !== ref.repoKey
    || intake.coordinationOnly !== true || intake.role !== 'root' || intake.parentKey != null
    || intake.takeover?.state !== 'taken-over' || !Array.isArray(intake.plan?.items)) return null
  const roots = intake.plan.items.filter(item => item.role === 'root')
  const root = roots[0]
  if (roots.length !== 1 || root.key !== ref.key || root.repoKey !== ref.repoKey || root.number !== ref.number
    || root.summary !== true || root.included !== true || root.cancelled || root.queue?.hold || root.hold?.active) return null
  const proof = root.authorization
  const source = proof?.startSource
  if (proof?.source !== 'direct-takeover-user-turn' || proof.startRequested !== true
    || !nonEmpty(proof.sessionId)
    || !Number.isSafeInteger(source?.turnSeq) || source.turnSeq < 0
    || !Number.isSafeInteger(source?.userSeq) || source.userSeq <= source.turnSeq
    || !Number.isSafeInteger(source?.turn) || source.turn < 0) return null

  const proofSession = proof.sessionId.trim()
  const committed = (Array.isArray(ledger.history) ? ledger.history : [])
    .filter(item => item?.kind === 'handover' && item?.status === 'committed' && item?.sync === 'complete')
  const activity = Array.isArray(intake.activity) ? intake.activity : []
  let cursor = currentManager
  let cursorGen = ledger.current.generation
  const visited = new Set([cursor])

  while (cursor !== proofSession) {
    const matches = committed.filter(item => item.toSessionId === cursor && item.generation === cursorGen)
    if (matches.length !== 1) return null
    const step = matches[0]
    const from = nonEmpty(step.fromSessionId) ? step.fromSessionId.trim() : null
    if (!from || visited.has(from)) return null
    if (step.previousCurrent !== undefined && step.previousCurrent !== null) {
      if (step.previousCurrent.sessionId !== from) return null
      if (Number.isSafeInteger(step.previousCurrent.generation) && step.previousCurrent.generation !== cursorGen - 1) return null
    }
    const hasIntakeTransfer = activity.some(entry =>
      entry?.type === 'main-handover' && entry.fromSessionId === from && entry.toSessionId === cursor,
    )
    if (!hasIntakeTransfer) return null
    visited.add(from)
    cursor = from
    cursorGen = Number.isSafeInteger(step.previousCurrent?.generation) ? step.previousCurrent.generation : (cursorGen - 1)
  }
  return { managerSessionId: currentManager, managerGeneration: ledger.current.generation, viaHandover: true }
}

// Individual work receipts stay passive. At the transition to a fully reviewed
// iteration, the manager has a decision to make about integration and joint checks.
export function createIntegrationHandoff({ store, intakeStore, executionStore, reviewStore, executionPrStore, workRecordStore, authorizeManager, coalesce, workspaceRegistry = null, managerHandoverStore = null }) {
  function lookup(key) {
    const ref = ticketRef(key)
    if (!ref?.host) return null
    return intakeStore.getTakeover({ repoKey: `${ref.host}/${ref.owner}/${ref.repo}`, number: ref.number })
  }
  function registry() {
    return typeof workspaceRegistry === 'function' ? workspaceRegistry() : workspaceRegistry
  }
  function handoverStore() {
    return typeof managerHandoverStore === 'function' ? managerHandoverStore() : managerHandoverStore
  }

  function plan(spaceId, ticket) {
    const intake = lookup(ticket)
    const space = store.getSpace(spaceId)
    if (!space || !active(intake) || intake.spaceId !== spaceId || `${intake.repoKey}#${intake.number}` !== ticket) return null
    const ref = { ...intake, key: ticket }
    const liveHandover = handoverStore()
    const verifiedHandover = liveHandover
      ? verifyCommittedManagerChain({ space, intake, ref, managerHandoverStore: liveHandover })
      : null
    const startAllowed = verifiedHandover !== null || (!liveHandover && hasCoordinationStart({ intake, space }, ref))
    if (!startAllowed || !authorizeManager(intake)) return null
    const repos = new Set(space.businessRepos.map(repositoryKey))
    const versions = []
    let needsIntegration = false
    for (const item of intake.plan.items) {
      if (item.role !== 'child' || !item.included || item.cancelled) continue
      if (item.queue?.hold || item.hold?.active || !repos.has(item.repoKey) || item.key !== `${item.repoKey}#${item.number}`) return null
      const child = intakeStore.getTakeover(item)
      if (!active(child) || child.spaceId !== spaceId || child.parentKey !== ticket || child.role !== 'child'
        || child.startIntent?.requested !== true || child.standalone) return null
      const job = executionStore.getByIssue(item.repoKey, item.number)
      if (job?.issueKey !== item.key || job.spaceId !== spaceId || job.status !== 'settled' || job.seats.at(-1)?.status !== 'released'
        || job.manualGate?.active || job.authorizationStop?.active || job.registeredWait?.active) return null
      const review = reviewStore.getByExecution(job.id)
      const last = review?.rounds?.at(-1)
      const commit = last?.candidateCommit
      if (!commit || review.spaceId !== spaceId || review.issueKey !== item.key || review.executionId !== job.id
        || review.status !== 'passed' || last.verdict !== 'pass' || review.currentCandidate?.commit !== commit) return null
      const records = workRecordStore.list({ issueKey: item.key, spaceId })
      const execution = records.findLast(r => r.node === 'execution')
      const checked = records.findLast(r => r.node === 'review')
      const binding = checked?.source?.binding
      if (execution?.status !== 'verified' || execution.role !== 'execution' || execution.source?.binding?.executionId !== job.id
        || execution.version?.commit !== commit || checked?.status !== 'verified' || checked.role !== 'reviewer'
        || checked.createdBy !== last.reviewerSessionId || binding?.reviewId !== review.id || binding.round !== last.round
        || binding.verdict !== 'pass' || binding.candidateCommit !== commit) return null
      if (!executionPrStore.findByExecutionCandidate(job.id, commit)) needsIntegration = true
      versions.push([item.key, review.id, last.round, commit])
    }
    if (!needsIntegration) return null
    const coordSessionId = activeCoordinationSessionId(intake)
    const liveRegistry = registry()
    const useCoordSession = Boolean(coordSessionId && (!liveRegistry || isCoordinationSessionUsable(space, coordSessionId, liveRegistry)))
    const toSessionId = useCoordSession ? coordSessionId : space.managerSessionId
    const coordGeneration = useCoordSession ? (intake.coordinationSession?.generation ?? null) : null
    const managerGeneration = verifiedHandover?.viaHandover ? verifiedHandover.managerGeneration : null
    const identity = useCoordSession
      ? (verifiedHandover?.viaHandover
          ? [spaceId, ticket, toSessionId, coordGeneration, verifiedHandover.managerSessionId, managerGeneration, versions.sort()]
          : [spaceId, ticket, toSessionId, coordGeneration, versions.sort()])
      : (verifiedHandover?.viaHandover
          ? [spaceId, ticket, toSessionId, managerGeneration, versions.sort()]
          : [spaceId, ticket, toSessionId, versions.sort()])
    const id = prefix + createHash('sha256').update(JSON.stringify(identity)).digest('hex')
    const message = useCoordSession
      ? `主单 ${ticket} 的 ${versions.length} 张执行子单已通过独立审查并核实执行和审查记录。请本主单会话回看原单、当前候选和依赖，按原授权判断执行 PR 的递交顺序、集成和联验安排。此交接不授予合入权限，也不证明交付完成；最终审批与正式合入仍由空间主管负责。`
      : `主单 ${ticket} 的 ${versions.length} 张执行子单已通过独立审查并核实执行和审查记录。请主管回看原单、当前候选和依赖，按原授权判断执行 PR 的递交顺序、集成和联验安排。此交接不授予合入权限，也不证明交付完成。`
    return { id, kind: 'progress', ticket, spaceId, toSessionId, fromLabel: 'Hive 审查交接', message }
  }

  function valid(item) {
    const current = plan(item.spaceId, item.ticket)
    return !!current && item.id === 'progress:' + current.id && item.toSessionId === current.toSessionId && item.body === current.message
  }

  async function afterVerified(result, recovery = false) {
    if (result?.reused && !recovery) return
    const record = result?.record
    if (result?.verified !== true || record?.status !== 'verified' || !['execution', 'reviewer'].includes(record.role)) return
    const child = lookup(record.issueKey)
    if (!child?.parentKey || child.spaceId !== record.spaceId || child.role !== 'child') return
    const item = plan(child.spaceId, child.parentKey)
    if (item) await coalesce.submit(item)
  }
  return { afterVerified, valid }
}

export const isIntegrationHandoff = item => item.kind === 'progress' && item.id?.startsWith('progress:' + prefix)
