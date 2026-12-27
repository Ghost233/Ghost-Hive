import { createHash } from 'node:crypto'
import { hasCoordinationStart } from '../start/source.js'
import { repositoryKey } from '../multi-repo.js'
import { ticketRef } from '../routing/address.js'

const prefix = 'integration-ready:'
const active = row => row?.takeover?.state === 'taken-over' && row.issueState === 'OPEN'
  && !row.cancelled && row.scope?.state !== 'cancelled' && !row.hold?.active && !row.queue?.hold && !row.startIntent?.revoked

// Individual work receipts stay passive. At the transition to a fully reviewed
// iteration, the manager has a decision to make about integration and joint checks.
export function createIntegrationHandoff({ store, intakeStore, executionStore, reviewStore, executionPrStore, workRecordStore, authorizeManager, coalesce }) {
  function lookup(key) {
    const ref = ticketRef(key)
    if (!ref?.host) return null
    return intakeStore.getTakeover({ repoKey: `${ref.host}/${ref.owner}/${ref.repo}`, number: ref.number })
  }

  function plan(spaceId, ticket) {
    const intake = lookup(ticket)
    const space = store.getSpace(spaceId)
    if (!space || !active(intake) || intake.spaceId !== spaceId || `${intake.repoKey}#${intake.number}` !== ticket) return null
    if (!hasCoordinationStart({ intake, space }, { ...intake, key: ticket }) || !authorizeManager(intake)) return null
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
    const toSessionId = space.managerSessionId
    const id = prefix + createHash('sha256').update(JSON.stringify([spaceId, ticket, toSessionId, versions.sort()])).digest('hex')
    const message = `主单 ${ticket} 的 ${versions.length} 张执行子单已通过独立审查并核实执行和审查记录。请主管回看原单、当前候选和依赖，按原授权判断执行 PR 的递交顺序、集成和联验安排。此交接不授予合入权限，也不证明交付完成。`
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
