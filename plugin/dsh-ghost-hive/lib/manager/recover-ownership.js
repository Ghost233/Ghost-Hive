import fs from 'node:fs'
import { baselineFromIssue, sameBaselineContent } from '../external-change.js'
import { parseWorkReference, readGitHubIssue } from '../github-issue.js'
import { inspectRepository } from '../inspect.js'
import { repositoryKey } from '../multi-repo.js'
import { classifyStandaloneTakeover } from '../standalone/model.js'
import { matchesBinding } from '../workspace.js'

// Only a previously authorized, unowned business root can be repaired here.
// Reuse the original native turn. The follow-up notification grants nothing.
export async function recoverManagerOwnership(record, { store, intakeStore, executionStore, registry, canAct, startAuthorization, handoff }) {
  const { spaceId, repoKey, number, startIntent } = record
  const sessionId = startIntent?.sessionId
  if (!sessionId || !startIntent.requested || !startIntent.source?.managerProof || record.standalone || !record.baseline || record.baseline.bodyTruncated) return false
  const ref = parseWorkReference(`${repoKey}#${number}`)
  function current() {
    const space = store.getSpace(spaceId)
    const live = intakeStore.getTakeover(ref)
    if (!space || !canAct(space, sessionId) || live?.id !== record.id || live.standalone || live.scope?.state === 'cancelled'
      || live.issueState !== 'OPEN' || live.hold?.active || !live.queue?.ready || live.queue.hold || executionStore.getByIssue(repoKey, number)) return null
    const repo = space.businessRepos?.find(item => repositoryKey(item) === repoKey)
    if (!repo || !matchesBinding(registry, registry.get(repo.workspaceId), repo)) return null
    const hasChildren = intakeStore.listTakeovers().some(item => item.spaceId === spaceId && (item.parentKey === ref.key || item.directParentKey === ref.key))
    const standalone = classifyStandaloneTakeover({ space, repo, sessionId, existing: live, hasChildren, initiatedBy: 'space-manager' })
    return standalone ? { space, repo, standalone, live } : null
  }
  const target = current()
  if (!target) return false
  const { repo, standalone } = target
  const facts = await inspectRepository(repo.workspacePath)
  if (repositoryKey(facts) !== repoKey || fs.realpathSync(facts.gitRoot) !== fs.realpathSync(repo.workspacePath) || facts.account?.status !== 'verified') return false
  const issue = await readGitHubIssue({ repoPath: repo.workspacePath, originUrl: repo.remote.url, ref })
  if (issue.state !== 'OPEN' || issue.parent || issue.subIssuesTotal || issue.subIssuesTruncated || issue.related?.explicit?.length
    || !sameBaselineContent(record.baseline, baselineFromIssue(issue))) return false
  // Verify the proposed binding against the original message and current policy before writing it.
  const proposed = { ...record, standalone }
  let decision = await startAuthorization.evaluate(proposed, { readOnly: true })
  if (decision.reason === 'model-not-evaluated' && current()) {
    decision = await startAuthorization.evaluate(proposed, { mayCallModel: () => Boolean(current()) })
  }
  if (decision.effect !== 'allow' || decision.evidence?.source?.reason !== 'verified-user-turn') return false
  const latest = current()
  if (!latest || latest.repo.workspacePath !== repo.workspacePath || latest.repo.workspaceId !== repo.workspaceId
    || latest.repo.owner.id !== standalone.ownerId || !latest.live.baseline || !sameBaselineContent(latest.live.baseline, record.baseline)) return false
  const repaired = intakeStore.backfillManagerStandalone({ space: latest.space, ref, sessionId, standalone: latest.standalone,
    expectedId: record.id, expectedSource: startIntent.source })
  if (!repaired.changed) return false
  const result = await handoff({ ref, record: repaired.record, standalone: repaired.record.standalone })
  return ['accepted', 'observed'].includes(result.standaloneOwner?.delivery?.outcome)
}
