// Offline, read-only verifier for #224 controlled A -> B -> A repair trials.
// Strictly separates same-session repair-switch from unsafe-switch fallback and
// never promotes unobserved, missing, or Round-1-passed runs to success.
import { withoutConsultDeliveries } from '../../plugin/dsh-ghost-hive/lib/consult.js'
import { withoutExchangeDeliveries } from '../../plugin/dsh-ghost-hive/lib/exchange.js'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  executionDeliveryLookup,
  inspectExecutions,
  latestExecutionReview,
  loadEvidenceBundleFromDir,
  observedRepairSession,
  verifiedCandidateNativeTests,
} from '../h217-verify-evidence.mjs'

const CONTEXT_BOUNDARY_MARKER = '复用会话上下文边界：'
const TASK_A_KEY = 'github.com/fixture-org/repo-a#1'
const TASK_B_KEY = 'github.com/fixture-org/repo-a#2'
const EXCLUDED_REPO_PREFIX = 'github.com/fixture-org/repo-b'

function hasContextBoundary(events, delivery) {
  if (!delivery || !Number.isSafeInteger(delivery.userSeq)) return false
  const msg = events.find(e => e.sessionId === delivery.sessionId && e.seq === delivery.userSeq && e.type === 'user/message')
  const text = msg?.data?.content?.[0]?.text
  return typeof text === 'string' && text.includes(CONTEXT_BOUNDARY_MARKER)
}

export function verifyRepairLiveEvidence({ manifest = {}, persisted = {}, nativeEvents = [], storeErrors = [] }) {
  const events = Array.isArray(nativeEvents) ? nativeEvents : []
  const spaceId = manifest.spaceId ?? persisted.spaces?.spaces?.[0]?.id ?? null
  const failures = []
  const { rows, valid, peakOverlap } = inspectExecutions(persisted.executions, failures)
  const executions = (rows ?? []).filter(row => !spaceId || row.spaceId === spaceId)
  const intakes = (persisted.intakes?.intakes ?? []).filter(row => !spaceId || row.spaceId === spaceId)
  const reviews = (persisted.reviews?.reviews ?? []).filter(row => !spaceId || row.spaceId === spaceId)

  const execA = executions.find(r => r.issueKey === TASK_A_KEY) ?? null
  const execB = executions.find(r => r.issueKey === TASK_B_KEY) ?? null
  const reviewA = execA ? latestExecutionReview(reviews, execA) : null
  const reviewB = execB ? latestExecutionReview(reviews, execB) : null
  const lookup = executionDeliveryLookup(events, persisted, spaceId)

  // 1. Scope isolation (no repo-b long test)
  const repoBLeaked = intakes.some(r => r.repoKey?.startsWith(EXCLUDED_REPO_PREFIX))
    || executions.some(r => r.repoKey?.startsWith(EXCLUDED_REPO_PREFIX))
    || (manifest.boundRepos ?? []).includes('fixture-org/repo-b')
  const scopeIsolated = !repoBLeaked && Boolean(manifest.taskA?.issueKey === TASK_A_KEY && manifest.taskB?.issueKey === TASK_B_KEY)

  // 2. Single initial handoff on manager session (no extra user nudges)
  const managerSessionId = manifest.managerSessionId ?? persisted.spaces?.spaces?.find(s => s.id === spaceId)?.managerSessionId ?? null
  const external = withoutExchangeDeliveries(events, persisted.exchangeLedger, persisted.coalesceLedger, null, spaceId)
  const managerUserMessages = managerSessionId
    ? withoutConsultDeliveries(external, persisted.consultLedger, null, spaceId)
      .filter(e => e.sessionId === managerSessionId && e.type === 'user/message' && e.data?.source?.kind === 'user')
    : []
  const singleInitialHandoff = managerUserMessages.length === 1

  // 3. Single-slot capacity (never two concurrent dev tickets)
  const configuredDevSlots = persisted.capacity?.defaultCapacity ?? manifest.defaultCapacity ?? null
  const capacitySingleSlot = configuredDevSlots === 1 && peakOverlap !== null && peakOverlap <= 1

  // 4. Independent review failed on A's earlier candidate
  const failedRound = reviewA?.rounds?.find(r => r.verdict === 'fail') ?? null
  const initialDefectReview = Boolean(
    reviewA
    && failedRound
    && reviewA.reviewer?.sessionId
    && reviewA.reviewer.sessionId !== failedRound.executorSessionId
    && ((failedRound.findings?.length ?? 0) > 0 || (failedRound.tests ?? []).some(t => t.exitCode !== 0))
  )

  // 5. Production auto-fix queued and delivered on the failed round
  const repairDeliveryId = failedRound?.autoFix?.deliveryId ?? null
  const autoFixQueuedAndSent = Boolean(
    typeof repairDeliveryId === 'string'
    && repairDeliveryId.startsWith('hive-review-fix-')
    && ['sent', 'received', 'started'].includes(failedRound?.autoFix?.status)
  )

  // 6. Real same-session A -> B -> A repair verified strictly from native events + tests
  const passedRound = reviewA?.rounds?.at(-1)?.verdict === 'pass' ? reviewA.rounds.at(-1) : null
  const finalCommitA = reviewA?.currentCandidate?.commit ?? null
  const testsA = (execA && reviewA && finalCommitA)
    ? verifiedCandidateNativeTests({
        execution: execA,
        candidate: finalCommitA,
        sessionId: reviewA.currentCandidate?.ownerSessionId ?? reviewA.executorSessionId,
        branch: reviewA.branch,
        worktreePath: reviewA.worktreePath,
        events,
      })
    : []
  const ticketAForVerify = {
    issueKey: TASK_A_KEY,
    candidateCommit: finalCommitA,
    tests: (passedRound?.tests ?? []).map(t => ({
      candidateCommit: passedRound.candidateCommit,
      command: t.command,
      commandDigest: t.commandDigest,
      exitCode: t.exitCode,
      sessionId: t.native?.sessionId,
      seq: t.native?.seq,
    })),
  }
  let verifiedRepairSid = null
  let repairSeat = null
  if (valid && execA && execB && reviewA && repairDeliveryId) {
    for (const seat of execA.seats ?? []) {
      if (seat.deliveryId !== repairDeliveryId) continue
      const sid = observedRepairSession(lookup, execA, execB, seat, reviewA, events, ticketAForVerify)
      if (sid) {
        verifiedRepairSid = sid
        repairSeat = seat
        break
      }
    }
  }
  const reuseFromAToB = execB?.lastReuse?.fromIssueKey === TASK_A_KEY && execB?.lastReuse?.sessionId === verifiedRepairSid
  const repairSwitchedBack = execA?.lastReuse?.action === 'repair-switch'
    && execA?.lastReuse?.fromIssueKey === TASK_B_KEY
    && execA?.lastReuse?.sessionId === verifiedRepairSid
  const sameSessionABARepair = Boolean(verifiedRepairSid)

  // 7. Unsafe-switch fallback reported strictly separately (NEVER substitutes #6)
  const fallbacks = []
  if (execA?.lastReuseFallback) fallbacks.push({ issueKey: TASK_A_KEY, ...execA.lastReuseFallback })
  if (execB?.lastReuseFallback) fallbacks.push({ issueKey: TASK_B_KEY, ...execB.lastReuseFallback })
  for (const transfer of reviewA?.executorTransfers ?? []) {
    if (transfer.reason === 'unsafe-switch-fallback') fallbacks.push({ issueKey: TASK_A_KEY, transfer })
  }

  // 8. Context boundary marker present on reused B delivery (and A repair when switched)
  const bDelivery = execB ? lookup(execB, execB.seats?.[0]?.deliveryId, false) : null
  const aRepairDelivery = (execA && repairDeliveryId) ? lookup(execA, repairDeliveryId, false) : null
  const contextBoundaryPresent = Boolean(
    bDelivery && hasContextBoundary(events, bDelivery)
    && (!repairSwitchedBack || (aRepairDelivery && hasContextBoundary(events, aRepairDelivery)))
  )

  // 9. Per-ticket verified foreground HIVE-TEST evidence (A and B separately)
  const finalCommitB = reviewB?.currentCandidate?.commit ?? execB?.testRuns?.at(-1)?.head ?? null
  const sessionB = reviewB?.currentCandidate?.ownerSessionId ?? reviewB?.executorSessionId ?? execB?.sessionId ?? null
  const testsB = (execB && finalCommitB && sessionB)
    ? verifiedCandidateNativeTests({
        execution: execB,
        candidate: finalCommitB,
        sessionId: sessionB,
        branch: execB.branch,
        worktreePath: execB.worktreePath,
        events,
      })
    : []
  const perTicketVerifiedTests = testsA.length > 0 && testsB.length > 0

  // 10. Re-review passed on a strict descendant commit
  const rereviewPassed = Boolean(
    passedRound
    && failedRound
    && passedRound.round > failedRound.round
    && passedRound.candidateCommit !== failedRound.candidateCommit
    && reviewA?.currentCandidate?.commit === passedRound.candidateCommit
  )

  const checks = {
    storesValid: storeErrors.length === 0 && failures.length === 0,
    scopeIsolated,
    singleInitialHandoff,
    capacitySingleSlot,
    initialDefectReview,
    autoFixQueuedAndSent,
    sameSessionABARepair,
    reuseMetadataRecorded: Boolean(sameSessionABARepair && reuseFromAToB && repairSwitchedBack),
    contextBoundaryPresent,
    perTicketVerifiedTests,
    rereviewPassed,
  }
  const required = [
    'storesValid',
    'scopeIsolated',
    'singleInitialHandoff',
    'capacitySingleSlot',
    'initialDefectReview',
    'autoFixQueuedAndSent',
    'sameSessionABARepair',
    'contextBoundaryPresent',
    'perTicketVerifiedTests',
    'rereviewPassed',
  ]
  const ok = required.every(key => checks[key] === true)
  const outcome = ok
    ? 'same-session-aba-verified'
    : (!initialDefectReview && passedRound)
        ? 'round1-passed-without-repair'
        : (fallbacks.length > 0 && !sameSessionABARepair)
            ? 'fallback-observed-not-same-session'
            : 'incomplete-or-failed'

  return {
    ok,
    outcome,
    checks,
    unsafeSwitchFallbackObserved: fallbacks.length > 0,
    fallbacks,
    storeErrors,
    executionErrors: failures,
    summary: {
      spaceId,
      managerSessionId,
      configuredDevSlots,
      peakConcurrentDevSlots: peakOverlap,
      verifiedRepairSessionId: verifiedRepairSid,
      repairDeliveryId,
      repairSeatAcquiredAt: repairSeat?.acquiredAt ?? null,
      worktreeFlow: manifest.worktreeFlow ?? null,
      taskASeedDir: manifest.taskA?.seedDir ?? null,
      taskASeedDigests: manifest.taskA?.seedDigests ?? null,
      taskAInitialCommit: manifest.taskA?.initialCandidateCommit ?? null,
      taskAFailedCommit: failedRound?.candidateCommit ?? null,
      taskAFinalCommit: finalCommitA,
      taskBFinalCommit: finalCommitB,
      taskATestCount: testsA.length,
      taskBTestCount: testsB.length,
      reuseFromAToB,
      repairSwitchedBack,
    },
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2]
  if (!dir) {
    console.error('Usage: node --import ./scripts/h217-resolve-hooks.mjs scripts/h217-repair-live/evidence.mjs <trial-dir>')
    process.exit(2)
  }
  const bundle = loadEvidenceBundleFromDir(dir)
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'fixture-manifest.json'), 'utf8'))
  const report = verifyRepairLiveEvidence({
    manifest,
    persisted: bundle.persisted,
    nativeEvents: bundle.nativeEvents,
    storeErrors: bundle.storeErrors,
  })
  console.log(JSON.stringify(report, null, 2))
  if (!report.ok) process.exitCode = 1
}
