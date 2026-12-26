// Offline, read-only projection. Never promote an unobserved step to success.
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { inspectExecutions, loadEvidenceBundleFromDir, verifyH217Evidence, withoutExecutionDeliveries } from '../h217-verify-evidence.mjs'
import { readReviewTestRuns } from '../../plugin/dsh-ghost-hive/lib/review.js'
import { evaluateJointCoverage } from '../../plugin/dsh-ghost-hive/lib/joint/evaluate.js'
import { deriveActionReceipt } from '../../plugin/dsh-ghost-hive/lib/work-record/index.js'
import { repositoryKey } from '../../plugin/dsh-ghost-hive/lib/multi-repo.js'
import { parseIssueReference } from '../../plugin/dsh-ghost-hive/lib/github-issue.js'

function nativeResults(events, sessionId, name, mainIssue) {
  const calls = new Map()
  const results = []
  for (const event of events) {
    if (event.sessionId !== sessionId || !Number.isSafeInteger(event.time)) continue
    const data = event.data
    if (event.type === 'tool/call' && data.name === name && data.callId) {
      try {
        const args = JSON.parse(data.arguments)
        if (parseIssueReference(args.main).key === mainIssue) calls.set(data.callId, event)
      } catch { /* malformed calls cannot prove delivery */ }
    }
    if (event.type !== 'tool/result' || data.message?.source?.kind !== 'tool') continue
    const call = calls.get(data.message.source.callId)
    if (!call || call.seq >= event.seq || call.time > event.time || call.data.turn !== data.turn) continue
    calls.delete(data.message.source.callId)
    const text = data.message.content?.[0]?.text
    if (typeof text === 'string') results.push({ call, event, lines: text.split('\n') })
  }
  return results
}

function observedDeliveryReport({ persisted, events, spaceId, mainIssue, ghStore, children }) {
  const deliveries = [], ownerDelivery = []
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
    || !(message.time >= verified.event.time && message.time >= Date.parse(report.deliveredAt) && message.time <= end.time)) return result
  const lines = body[0].text.trim().split(/\r?\n/)
  if (lines[0] === `${ticket} 已交付并核实存档` && deliveries.every(d => lines.includes(d.prUrl))) {
    result.supervisorReport = { claimsCompleted: true, sessionId, verifiedSeq: verified.event.seq, messageSeq: message.seq, reportedAt: new Date(message.time).toISOString() }
  }
  return result
}

export async function buildObservedEvidence({ persisted, nativeEvents, spaceId, mainIssue, ghStore }) {
  const events = nativeEvents ?? []
  const errors = []
  const { rows, valid, peakOverlap } = inspectExecutions(persisted.executions, errors)
  const executions = (rows ?? []).filter(row => row.spaceId === spaceId)
  const executionStore = { getById: id => executions.find(row => row.id === id) }
  const sessionController = { events: async ({ address }) => ({ records: events.filter(event => event.sessionId === address.sessionId) }) }
  const tickets = []
  const scenarios = { ciChecks: [], waits: [] }
  const children = (persisted.intakes?.intakes ?? []).filter(row => row.spaceId === spaceId && row.parentKey === mainIssue)
  for (const intake of children) {
    const issueKey = `${intake.repoKey}#${intake.number}`
    const execution = executions.find(row => row.issueKey === issueKey)
    const record = persisted.reviews?.reviews?.find(row => row.spaceId === spaceId && row.issueKey === issueKey && row.executionId === execution?.id)
    const candidateCommit = record?.currentCandidate?.commit ?? null
    const rounds = record?.rounds ?? []
    const tests = []
    for (const round of rounds.filter(row => row.candidateCommit === candidateCommit)) {
      const runs = await readReviewTestRuns({ record, tests: round.tests, executionStore, sessionController })
      for (const test of round.tests ?? []) {
        const run = runs.find(item => item.sessionId === test.native?.sessionId && item.seq === test.native?.seq
          && item.head === test.native?.head && item.cwd === test.native?.cwd && item.exitCode === test.exitCode && item.command === test.command)
        if (run) tests.push({ candidateCommit, command: run.command, exitCode: run.exitCode, sessionId: run.sessionId, seq: run.seq })
      }
    }
    const pr = persisted.executionPrs?.pullRequests?.find(row => row.spaceId === spaceId && row.issueKey === issueKey && row.candidateCommit === candidateCommit)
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
      scenarios.waits.push({ issueKey, active, registeredAt, resolvedAt })
    }
    tickets.push({ issueKey, candidateCommit, executionId: execution?.id, tests, pr: pr?.pr ?? null, prStatus: pr?.status,
      reviews: rounds.map(({ round, candidateCommit, executorSessionId, reviewerSessionId, reviewedAt, verdict }) =>
        ({ round, candidateCommit, executorSessionId, reviewerSessionId, reviewedAt, verdict })) })
  }
  const other = new Set(withoutExecutionDeliveries(events, persisted, spaceId))
  const acknowledged = events.filter(event => !other.has(event))
  const observedDelivery = (row, id) => {
    const delivery = row.deliveries.find(item => item.id === id)
    if (!delivery || !acknowledged.some(event => event.sessionId === delivery.sessionId && event.seq === delivery.userSeq && event.data.source.rpcId === id)) return null
    return delivery
  }
  let sessionReuse
  for (const a of executions) {
    const recall = a.handoffRecall
    if (recall?.requestedBy === 'supervision' && recall.kind === 'omission' && recall.status === 'resolved' && recall.attempts > 0) {
      const delivered = observedDelivery(a, recall.deliveryId)
      const recovered = /^(?:progress-resumed|progress|completed|receipt-recorded|wait-registered)(?::|$)/.test(recall.resolvedReason ?? '')
      if (recovered && delivered?.endKind === 'completed' && delivered.sessionId === recall.targetSessionId
        && Date.parse(recall.requestedAt) <= Date.parse(recall.deliveredAt) && Date.parse(recall.deliveredAt) <= Date.parse(recall.resolvedAt)
        && events.some(e => e.sessionId === delivered.sessionId && e.seq === delivered.endSeq && e.seq > delivered.userSeq
          && e.type === 'turn/end' && e.data?.reason?.kind === 'completed')) {
        scenarios.handoffOmission = { issueKey: a.issueKey, occurred: true, recallTriggeredBy: 'hive-supervision',
          recallId: recall.deliveryId, recovered: true, resolvedAt: recall.resolvedAt }
      }
    }
    const review = persisted.reviews?.reviews?.find(r => r.executionId === a.id && r.spaceId === spaceId)
    const failed = review?.rounds?.find(round => round.verdict === 'fail' && round.autoFix?.deliveryId)
    if (!valid || !failed || !review.rounds.some(round => round.round > failed.round && round.verdict === 'pass' && round.candidateCommit !== failed.candidateCommit)) continue
    const first = a.seats[0]
    const repair = a.seats.find(seat => seat.deliveryId === failed.autoFix.deliveryId)
    if (!repair || Date.parse(failed.reviewedAt) > Date.parse(repair.acquiredAt)) continue
    const start = observedDelivery(a, first.deliveryId)
    const fix = observedDelivery(a, repair.deliveryId)
    if (!start || !fix || start.sessionId !== fix.sessionId) continue
    for (const b of executions) {
      if (a === b || a.repoKey !== b.repoKey) continue
      const middle = b.seats[0]
      const next = observedDelivery(b, middle.deliveryId)
      if (!next || next.sessionId !== start.sessionId || !(start.userSeq < next.userSeq && next.userSeq < fix.userSeq)) continue
      if (!(Date.parse(first.releasedAt) <= Date.parse(middle.acquiredAt) && Date.parse(middle.releasedAt) <= Date.parse(repair.acquiredAt))) continue
      sessionReuse = { taskAIssueKey: a.issueKey, taskBIssueKey: b.issueKey, taskAInitialSessionId: start.sessionId,
        taskBSessionId: next.sessionId, taskARepairSessionId: fix.sessionId, taskAHandedOverAt: first.releasedAt,
        taskBStartedAt: middle.acquiredAt, taskARepairStartedAt: repair.acquiredAt, repairDeliveryId: repair.deliveryId }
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
  const involved = new Set([...executions.flatMap(row => row.sessions.map(item => item.sessionId)),
    ...relations.map(row => row.sessionId), ...tickets.flatMap(ticket => ticket.reviews.map(round => round.reviewerSessionId))])
  const diagnoses = Object.values(persisted.diagnoses?.requests ?? {}).filter(row => row.spaceId === spaceId)
  const sessionId = diagnoses[0]?.diagnosis?.sessionId
  if (sessionId && diagnoses.every(row => {
    const sid = row.diagnosis?.sessionId
    const route = actualModel(sid)
    return sid && !involved.has(sid) && row.diagnosis.receipt?.prompt?.found === true
      && route?.provider === 'magpie-responses' && route.model === 'codex/gpt-6.2-sol'
  })) models.sol = { sessionId, independent: true }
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
