// Offline, read-only projection. Never promote an unobserved step to success.
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { latestExecutionReview, observedSolSession, observedHandoffRecall, nativeResults, nativeWaitCycles, inspectExecutions, loadEvidenceBundleFromDir, verifyH217Evidence, executionDeliveryLookup, observedRepairSession } from '../h217-verify-evidence.mjs'
import { readReviewTestRuns } from '../../plugin/dsh-ghost-hive/lib/review.js'
import { evaluateJointCoverage } from '../../plugin/dsh-ghost-hive/lib/joint/evaluate.js'
import { deriveActionReceipt } from '../../plugin/dsh-ghost-hive/lib/work-record/index.js'
import { repositoryKey } from '../../plugin/dsh-ghost-hive/lib/multi-repo.js'
import { KEY_REPORT_SOURCE_KIND, formatKeyReportEnvelope, formatKeyReportSummary } from '../../plugin/dsh-ghost-hive/lib/reporting/key-reporting.js'

// A passive key report can only be injected once the manager is idle. In that case
// prove what the manager knew before speaking independently of the later notice.
function verifiedBeforeIdleNotice({ events, sessionId, mainIssue, report, verified, message, end, closing, summary, rows }) {
  const closedAt = Date.parse(closing.created_at)
  const sealed = Date.parse(report.sealedAt)
  const delivered = Date.parse(report.deliveredAt)
  const seen = Date.parse(report.firstSeenAt)
  if (report.sessionId !== sessionId || !(closedAt <= seen && seen <= message.time && end.time <= sealed && sealed <= delivered)
    || report.envelope !== formatKeyReportEnvelope(report) || report.summary !== formatKeyReportSummary(report)) return false
  const settlement = nativeResults(events, sessionId, 'hive_settle_main_issue', mainIssue)
    .findLast(r => r.event.seq < verified.call.seq)
  if (!settlement || !(closedAt <= settlement.event.time && settlement.event.time <= verified.call.time)
    || settlement.lines[0] !== '整体交付：已关主单' || settlement.lines.length !== rows.length + 1
    || !rows.every(r => settlement.lines.includes(`· ${r.repoKey}：delivered · PR #${r.pr.number} · 批准 ${r.approval.candidateCommit} · 实际 ${r.delivery.headAfter}`))) return false
  // A delayed scan cannot establish earlier readiness. Check the actual confirmed
  // close against the native settlement result, independently of the scanner.
  if (seen > verified.call.time || summary.mainClose.actor !== undefined) {
    const attempt = summary.mainCloseAttempt
    const response = Date.parse(attempt?.responseAt)
    const confirmed = Date.parse(summary.mainClose.at)
    if (summary.mainClose.actor !== closing.actor.login || attempt?.number !== summary.mainNumber
      || attempt?.state !== 'closed' || attempt.closedAt !== closing.created_at
      || !(closedAt <= response && response <= confirmed && confirmed <= settlement.event.time)
      || !summary.receipts.some(r => r.phase === 'close' && r.state === 'confirmed' && r.eventId === summary.mainClose.eventId
        && confirmed <= Date.parse(r.receivedAt) && Date.parse(r.receivedAt) <= settlement.event.time)) return false
  }
  return events.some(e => e.sessionId === sessionId && e.type === 'agent/inbox/spliced' && e.seq > end.seq
    && e.time >= sealed && e.time <= delivered && e.data?.target === 'next-step' && Array.isArray(e.data.inserted)
    && e.data.inserted.some(m => m?.role === 'user' && m.source?.kind === KEY_REPORT_SOURCE_KIND && m.source.form === 'notice'
      && m.source.summary === report.summary && m.content?.length === 1 && m.content[0]?.type === 'text' && m.content[0].text === report.envelope))
}


function observedDeliveryReport({ persisted, events, spaceId, mainIssue, ghStore, children }) {
  const deliveries = [], ownerDelivery = [], confirmedRows = []
  const result = { deliveries, ownerDelivery }
  const settles = persisted.mainSettles
  const root = persisted.intakes?.intakes?.find(row => row.spaceId === spaceId && `${row.repoKey}#${row.number}` === mainIssue)
  const space = persisted.spaces?.spaces?.find(row => row.id === spaceId)
  if (!root || !settles || !space?.managerSessionId || space.managerSessionId !== root.mainSessionId) return result
  const belongs = row => row.spaceId === spaceId && row.mainKey === root.repoKey && row.mainNumber === root.number
  const repos = new Set(children.map(row => row.repoKey))
  for (const repoKey of repos) {
    const row = settles.deliveries.findLast(r => belongs(r) && r.repoKey === repoKey && ['approved', 'delivered'].includes(r.status))
    if (row?.status !== 'delivered' || !row.delivery || !row.approval) continue
    const { headAfter, deliveredAt, prNumber, prUrl } = row.delivery
    const pr = ghStore?.prs?.[`${repoKey.replace(/^github\.com\//, '')}#${prNumber}`]
    if (pr?.merged !== true || pr.merge_commit_sha !== headAfter || pr.head?.sha !== row.approval.candidateCommit
      || pr.base?.ref !== row.approval.targetBranch || prNumber !== row.pr.number || prUrl !== row.pr.url
      || !row.receipts.some(r => r.phase === 'merge' && r.state === 'confirmed' && r.head === headAfter && r.prNumber === prNumber)) continue
    const receipt = deriveActionReceipt('merge', { record: row })
    if (!receipt || receipt.reference !== mainIssue) continue
    confirmedRows.push(row)
    deliveries.push({ reference: mainIssue, repoKey, action: receipt.action, receiptId: receipt.receiptId, commit: headAfter, prUrl })
    const owner = space.businessRepos?.find(repo => repositoryKey(repo) === repoKey)?.owner
    if (owner?.role !== 'repo-owner' || !owner.sessionId || owner.sessionId === space.managerSessionId || row.approval.source?.kind !== 'preset-policy') continue
    const proof = nativeResults(events, owner.sessionId, 'hive_organize_repo_delivery', mainIssue).find(({ call, event, lines }) =>
      call.time <= Date.parse(deliveredAt) && Date.parse(deliveredAt) <= event.time
      && lines[0].startsWith(`逐仓正式交付 ${root.repoKey} · `) && lines[0].includes('主单保持开放')
      && lines.some(line => line.startsWith(`${repoKey}: delivered (DELIVERED) merge=${headAfter.slice(0, 12)} — `)))
    if (proof) ownerDelivery.push({ reference: mainIssue, repoKey, targetBranch: row.approval.targetBranch, candidateCommit: row.approval.candidateCommit,
      sessionId: owner.sessionId, resultSeq: proof.event.seq, presetAuthorized: true, closedMainIssue: false })
  }
  if (!repos.size || deliveries.length !== repos.size) return result
  const summary = settles.summaries.find(r => belongs(r) && r.status === 'settled')
  const close = summary?.mainClose?.eventId
  const ticket = mainIssue.replace(/^github\.com\//, '')
  const issue = ghStore?.issues?.[ticket]
  const closing = ghStore?.issueEvents?.[ticket]?.at(-1)
  if (!close || !summary.id || issue?.state?.toLowerCase() !== 'closed'
    || closing?.event !== 'closed' || String(closing.id) !== close || !closing.actor?.login
    || closing.actor.login !== space.coordinationRepo?.account?.login || closing.created_at !== issue.closed_at
    || !summary.receipts.some(r => r.phase === 'close' && r.state === 'confirmed' && r.eventId === close)) return result
  const key = `delivery:${spaceId}:${mainIssue}:${close}`
  const report = persisted.keyReports?.reports?.[key]
  if (report?.idempotencyKey !== key || report.kind !== 'delivery' || report.status !== 'delivered' || report.spaceId !== spaceId
    || report.repo !== root.repoKey || report.number !== root.number || report.evidence?.summaryId !== summary.id
    || report.evidence.mainCloseEventId !== close || !report.evidence.refs?.includes(`close:${close}`)
    || !deliveries.every(d => report.evidence.refs.includes(d.prUrl))) return result
  const sessionId = space.managerSessionId
  const verified = nativeResults(events, sessionId, 'hive_read_delivery_readiness', mainIssue).at(-1)
  if (!verified || !(verified.call.time >= Date.parse(issue.closed_at) && Date.parse(report.deliveredAt) >= Date.parse(issue.closed_at))
    || verified.lines[0] !== `交付存档核对 · 迭代逐仓 · ${mainIssue}` || !verified.lines[1]?.startsWith('存档就绪：已就绪（')) return result
  const replies = events.filter(e => e.sessionId === sessionId && e.seq > verified.event.seq && e.data?.turn === verified.event.data.turn)
  const end = replies.find(e => e.type === 'turn/end')
  const message = replies.findLast(e => e.type === 'assistant/message' && e.seq < end?.seq)
  const body = message?.data.message?.content
  if (end?.data.reason?.kind !== 'completed' || message?.data.message?.role !== 'assistant' || body?.length !== 1 || body[0].type !== 'text'
    || !(message.time >= verified.event.time && message.time <= end.time)) return result
  if (message.time < Date.parse(report.deliveredAt) && !verifiedBeforeIdleNotice({
    events, sessionId, mainIssue, report, verified, message, end, closing, summary, rows: confirmedRows,
  })) return result
  const lines = body[0].text.trim().split(/\r?\n/).map(line => line.replace(/ +$/, ''))
  if (lines[0] === `${ticket} 已交付并核实存档` && deliveries.every(d => lines.includes(d.prUrl))) {
    result.supervisorReport = { claimsCompleted: true, sessionId, verifiedSeq: verified.event.seq, messageSeq: message.seq, reportedAt: new Date(message.time).toISOString() }
  }
  return result
}

const PERSISTED_DIGEST_REF_RE = /^sha256:([0-9a-f]{64})$/

function toReadbackTestRef(test) {
  if (!test || typeof test !== 'object') return null
  if (typeof test.command === 'string') {
    const match = PERSISTED_DIGEST_REF_RE.exec(test.command)
    if (match) {
      if (!Number.isSafeInteger(test.native?.seq) || test.native.seq <= 0) return null
      if (test.commandDigest !== undefined && test.commandDigest !== match[1]) return null
      return { commandDigest: match[1], nativeSeq: test.native.seq }
    }
  }
  return test
}

export async function buildObservedEvidence({ persisted, nativeEvents, spaceId, mainIssue, ghStore }) {
  const events = nativeEvents ?? []
  const errors = []
  const { rows, valid, peakOverlap } = inspectExecutions(persisted.executions, errors)
  const executions = (rows ?? []).filter(row => row.spaceId === spaceId)
  const executionStore = { getById: id => executions.find(row => row.id === id) }
  const sessionController = { events: async ({ address }) => ({ records: events.filter(event => event.sessionId === address.sessionId) }) }
  const collectVerifiedTicketTests = async (record, candidateCommit) => {
    const tests = []
    for (const round of (record?.rounds ?? []).filter(row => row.candidateCommit === candidateCommit)) {
      for (const test of round.tests ?? []) {
        const ref = toReadbackTestRef(test)
        if (!ref) continue
        const runs = await readReviewTestRuns({ record, tests: [ref], executionStore, sessionController })
        const run = runs.find(item => item.sessionId === test.native?.sessionId && item.seq === test.native?.seq
          && item.head === test.native?.head && item.cwd === test.native?.cwd && item.exitCode === test.exitCode && item.command === test.command)
        if (run) tests.push({ candidateCommit, command: run.command, exitCode: run.exitCode, sessionId: run.sessionId, seq: run.seq })
      }
    }
    return tests
  }
  const tickets = []
  const scenarios = { ciChecks: [], waits: [] }
  const children = (persisted.intakes?.intakes ?? []).filter(row => row.spaceId === spaceId && row.parentKey === mainIssue)
  for (const intake of children) {
    const issueKey = `${intake.repoKey}#${intake.number}`
    const execution = executions.find(row => row.issueKey === issueKey)
    const record = latestExecutionReview(persisted.reviews?.reviews, execution)
    const candidateCommit = record?.currentCandidate?.commit ?? null
    const rounds = record?.rounds ?? []
    const tests = await collectVerifiedTicketTests(record, candidateCommit)
    const pr = persisted.executionPrs?.pullRequests?.find(row => row.spaceId === spaceId && row.issueKey === issueKey
      && execution?.id && row.executionId === execution.id && candidateCommit && row.candidateCommit === candidateCommit)
    const slug = intake.repoKey.replace(/^github\.com\//, '')
    const remote = ghStore?.prs?.[`${slug}#${pr?.pr?.number}`]
    if (pr?.pr && remote?.head?.sha === candidateCommit) {
      for (const check of ghStore?.checkHistory?.[`${slug}@${candidateCommit}`] ?? []) {
        if (check.prNumber !== pr.pr.number || check.head_sha !== candidateCommit) continue
        scenarios.ciChecks.push({ issueKey, sha: candidateCommit, name: check.name, status: check.status, conclusion: check.conclusion, at: check.completed_at })
      }
    }
    if (execution?.registeredWait) {
      const { active, registeredAt, resolvedAt } = execution.registeredWait
      const cycles = nativeWaitCycles(events, execution)
      for (const { condition, ...cycle } of cycles) scenarios.waits.push(cycle)
      if (!cycles.some(cycle => cycle.registeredAt === registeredAt)) scenarios.waits.push({ issueKey, active, registeredAt, resolvedAt })
    }
    tickets.push({ issueKey, candidateCommit, executionId: execution?.id, tests, pr: pr?.pr ?? null, prStatus: pr?.status,
      reviews: rounds.map(({ round, candidateCommit, executorSessionId, reviewerSessionId, reviewedAt, verdict }) =>
        ({ round, candidateCommit, executorSessionId, reviewerSessionId, reviewedAt, verdict })) })
  }
  const observedDelivery = executionDeliveryLookup(events, persisted, spaceId)
  let sessionReuse
  for (const a of executions) {
    const recall = observedHandoffRecall(events, a)
    if (recall) scenarios.handoffOmission = recall
    const review = latestExecutionReview(persisted.reviews?.reviews, a)
    if (!valid || !review) continue
    const first = a.seats[0]
    const matchTicket = tickets.find(row => row.issueKey === a.issueKey && Array.isArray(row.tests) && row.tests.length > 0)
      ?? { issueKey: a.issueKey, candidateCommit: review.currentCandidate?.commit ?? null, tests: await collectVerifiedTicketTests(review, review.currentCandidate?.commit ?? null) }
    for (const repair of a.seats) {
      if (typeof repair.deliveryId !== 'string' || !repair.deliveryId.startsWith('hive-review-fix-')) continue
      for (const b of executions) {
        const sid = observedRepairSession(observedDelivery, a, b, repair, review, nativeEvents, matchTicket)
        if (!sid) continue
        const middle = b.seats[0]
        if (!(Date.parse(first.releasedAt) <= Date.parse(middle.acquiredAt) && Date.parse(middle.releasedAt) <= Date.parse(repair.acquiredAt))) continue
        sessionReuse = { taskAIssueKey: a.issueKey, taskBIssueKey: b.issueKey, taskAInitialSessionId: sid,
          taskBSessionId: sid, taskARepairSessionId: sid, taskAHandedOverAt: first.releasedAt,
          taskBStartedAt: middle.acquiredAt, taskARepairStartedAt: repair.acquiredAt, repairDeliveryId: repair.deliveryId }
      }
    }
  }
  const configuredDevSlots = persisted.capacity?.defaultCapacity
  const seats = executions.flatMap(row => row.seats.map(seat => ({ row, seat }))).sort((a, b) => Date.parse(a.seat.acquiredAt) - Date.parse(b.seat.acquiredAt))
  const seatEvents = seats.map(({ row, seat }, index) => {
    const delivery = row.deliveries.find(item => item.id === seat.deliveryId)
    const observed = observedDelivery(row, seat.deliveryId)
    const acquired = Date.parse(seat.acquiredAt)
    const released = seats.slice(0, index).filter(item => Date.parse(item.seat.releasedAt) <= acquired)
    const wasFull = released.some(({ seat: previous }) => {
      const at = Date.parse(previous.releasedAt)
      return seats.slice(0, index).filter(({ seat: other }) => Date.parse(other.acquiredAt) < at
        && (!other.releasedAt || Date.parse(other.releasedAt) >= at)).length === configuredDevSlots
    })
    const backfill = observed && delivery.id.startsWith('hive-backfill-') && wasFull && valid
    return { issueKey: row.issueKey, action: backfill ? 'backfill' : 'acquire', at: seat.acquiredAt, releasedAt: seat.releasedAt,
      sessionId: delivery?.sessionId, deliveryId: seat.deliveryId, userSeq: delivery?.userSeq }
  })
  const scoped = row => row.spaceId === spaceId && `${row.mainKey}#${row.mainNumber}` === mainIssue
  const planRepoKeys = new Set(children.map(row => row.repoKey))
  const expectedCommits = new Map()
  for (const row of persisted.mainSettles?.deliveries ?? []) {
    if (scoped(row) && ['approved', 'delivered'].includes(row.status)) expectedCommits.set(row.repoKey, row.approval?.candidateCommit)
  }
  const coverage = await evaluateJointCoverage({ planRepoKeys, expectedCommits, spaceId, jointSource: {
    listAgreements: () => (persisted.jointAgreements?.agreements ?? []).filter(row => scoped(row) && row.active === true),
    listEvidence: ({ agreementId }) => (persisted.jointEvidence?.evidence ?? []).filter(row => scoped(row) && row.agreementId === agreementId),
  } })
  const joint = coverage.expectations.map(item => ({ id: item.id, evidence: item.repoEvidence.filter(row => row.evidenceCommit && Number.isSafeInteger(row.exitCode)).map(row => ({
    repo: row.repoKey, commit: row.evidenceCommit, exitCode: row.exitCode, id: row.evidenceId,
  })) }))
  const actualModel = sessionId => {
    const contexts = events.filter(event => event.type === 'request/context' && event.sessionId === sessionId)
    const first = contexts[0]?.data
    if (!first?.model || !first.provider || !contexts.every(e => e.data.provider === first.provider && e.data.model === first.model)) return null
    return { provider: first.provider, model: first.model }
  }
  const relations = Object.values(persisted.supervisionSessions?.relations ?? {}).filter(row => row.spaceId === spaceId)
  const supervision = actualModel(relations[0]?.sessionId)
  const models = {}
  if (supervision && relations.every(row => {
    const actual = actualModel(row.sessionId)
    return actual?.provider === supervision.provider && actual.model === supervision.model
  })) models.supervision = supervision
  const sessionId = observedSolSession(events, persisted, spaceId)
  if (sessionId) models.sol = { sessionId, independent: true }
  const delivery = observedDeliveryReport({ persisted, events, spaceId, mainIssue, ghStore, children })
  return { spaceId, mainIssue, models, tickets, scenarios, sessionReuse, ...delivery, capacity: { configuredDevSlots, totalTasks: children.length, peakConcurrentDevSlots: peakOverlap, seatEvents },
    joint }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2]
  if (!dir) throw Error('Expected one isolated run directory')
  const bundle = loadEvidenceBundleFromDir(dir)
  const evidence = await buildObservedEvidence(bundle)
  const { persisted, storeErrors, ghStore, ghLog, gitLog, nativeEvents, remoteConfigs, workRecordStore } = bundle
  const report = verifyH217Evidence({ ...evidence, persisted, storeErrors, ghStore, ghLog, gitLog, nativeEvents, remoteConfigs, workRecordStore })
  console.log(JSON.stringify({ evidence, report }, null, 2))
  if (!report.ok) process.exitCode = 1
}
