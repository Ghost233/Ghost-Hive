// Formal-role supervision target selection and lifecycle disposition
// (Hive #184 M7 / issue #116).
//
// Only work registered as a formal Hive role may own a supervision relation:
// space-manager, repo-owner, execution, review and arbitration. The selector
// never enumerates ordinary native sessions. Internal subagents (native
// lineage children), temporary diagnosticians, supervisors themselves and
// unregistered ordinary sessions are excluded even if a caller passes them.
import fs from 'node:fs'
import path from 'node:path'
import { repositoryKey } from './multi-repo.js'
import { managerProtocolLines, ownerProtocolLines } from './skills/role-protocol.js'

export const FORMAL_SUPERVISION_ROLES = Object.freeze(['space-manager', 'repo-owner', 'executor', 'execution', 'review', 'arbitration'])
export const TEMPORARY_SUPERVISION_ROLES = Object.freeze(['diagnostician', 'supervisor', 'subagent', 'ordinary'])
const MAX_REQUIREMENT_CHARS = 6000
export const MAX_SUPERVISED_TEST_RUNS = 8

function canonicalPath(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  try { return fs.realpathSync(value) } catch { try { return path.resolve(value) } catch { return null } }
}

// Emit native test metadata only for the registered execution identity.
export function supervisedTestRuns(record) {
  if (!record?.sessionId || !record.worktreePath || !record.branch || !Array.isArray(record.testRuns)) return []
  return record.testRuns.filter(run => run?.sessionId === record.sessionId && run.cwd === record.worktreePath && run.branch === record.branch)
    .slice(-MAX_SUPERVISED_TEST_RUNS).map(({ callSeq, head, exitCode }) => ({ callSeq, head, exitCode }))
}

function bounded(text, fallback) {
  const raw = String(text ?? '').trim() || String(fallback ?? '').trim()
  return { text: raw.slice(0, MAX_REQUIREMENT_CHARS), complete: raw.length > 0 && raw.length <= MAX_REQUIREMENT_CHARS }
}

/**
 * Pure eligibility check for session-bound supervision. A formal role is
 * necessary but not sufficient: temporary/native-lineage identities never get
 * a separate patrol of their own.
 */
export function classifySupervisionSession(sessionId, {
  role = null,
  formalSessionIds = [],
  supervisorSessionIds = [],
  temporarySessionIds = [],
  sessionRows = [],
} = {}) {
  const id = typeof sessionId === 'string' && sessionId !== '' ? sessionId : null
  if (id === null) return { eligible: false, reason: 'session-missing' }
  if (role !== null && !FORMAL_SUPERVISION_ROLES.includes(role)) return { eligible: false, reason: TEMPORARY_SUPERVISION_ROLES.includes(role) ? 'temporary-role' : 'not-formal-role' }
  const supervisors = new Set(supervisorSessionIds ?? [])
  const temporary = new Set(temporarySessionIds ?? [])
  if (supervisors.has(id)) return { eligible: false, reason: 'supervisor-self' }
  if (temporary.has(id)) return { eligible: false, reason: 'temporary-diagnosis' }
  const row = (Array.isArray(sessionRows) ? sessionRows : []).find(item => item?.sessionId === id)
  if (row && typeof row.parentSessionId === 'string' && row.parentSessionId !== '') return { eligible: false, reason: 'internal-subagent' }
  const formal = new Set(formalSessionIds ?? [])
  if (!formal.has(id)) return { eligible: false, reason: 'ordinary-session' }
  return { eligible: true, reason: null }
}

function relevantRows(repo, workspaceRegistry) {
  try {
    const listed = workspaceRegistry?.list?.()
    if (!Array.isArray(listed)) return []
    return listed.filter(workspace => workspace?.id === repo.workspaceId && Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(repo.sessionId))
  } catch { return [] }
}

function workspaceDirectoryOf(registry, workspace) {
  if (!workspace) return null
  if (typeof workspace.path === 'string' && workspace.path !== '') return canonicalPath(workspace.path)
  const environmentId = workspace.defaultEnvironmentId
  try { const main = registry?.environments?.mainDirectory?.(environmentId); if (typeof main === 'string' && main !== '') return canonicalPath(main) } catch { /* try resources */ }
  try { const resources = registry?.environments?.require?.(environmentId)?.resources; if (Array.isArray(resources) && resources[0]?.path) return canonicalPath(resources[0].path) } catch { /* unavailable */ }
  return null
}

function workspaceFor(sessionId, declaredWorkspaceId, rawPath, workspaceRegistry) {
  const targetPath = canonicalPath(rawPath)
  if (!targetPath) return { error: 'managed-worktree-unavailable', targetPath: null }
  let listed = []
  try { const value = workspaceRegistry?.list?.(); listed = Array.isArray(value) ? value : [] } catch { listed = [] }
  const matches = listed.filter(workspace => {
    const dir = workspaceDirectoryOf(workspaceRegistry, workspace)
    return dir === targetPath && Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId)
  })
  const workspace = (declaredWorkspaceId ? matches.find(item => item.id === declaredWorkspaceId) : null) ?? (matches.length === 1 ? matches[0] : null)
  if (!workspace) return { error: matches.length > 1 ? 'role-workspace-ambiguous' : 'role-workspace-unavailable', targetPath }
  let real = null
  try { real = fs.realpathSync(targetPath) } catch { real = targetPath }
  return { error: null, workspace, targetPath: real }
}

function spaceDisposition(space) {
  const lifecycle = space?.lifecycle?.state ?? 'active'
  if (lifecycle === 'paused') return { state: 'paused', checkable: false, reason: 'paused' }
  if (lifecycle === 'archived') return { state: 'archived', checkable: false, reason: 'archived' }
  return null
}

/**
 * Select formal non-execution role targets from persisted Hive registrations.
 * The execution target stays on buildManagedSupervisionTarget; this function
 * covers the other formal roles that have a registered native session.
 */
export function selectFormalRoleTargets({
  spaces = [],
  intakes = [],
  executions = [],
  reviews = [],
  adjudications = [],
  workspaceRegistry = null,
  supervisorSessionIds = [],
  temporarySessionIds = [],
  sessionRows = [],
} = {}) {
  const targets = []
  const excluded = []
  const spaceList = Array.isArray(spaces) ? spaces : []
  const spaceById = new Map(spaceList.map(space => [space?.id, space]))

  const formalSessionIds = new Set()
  for (const space of spaceList) {
    if (typeof space?.managerSessionId === 'string' && space.managerSessionId !== '') formalSessionIds.add(space.managerSessionId)
    const repos = [space?.coordinationRepo, space?.repo, ...(Array.isArray(space?.businessRepos) ? space.businessRepos : [])].filter(Boolean)
    for (const repo of repos) if (typeof repo?.owner?.sessionId === 'string' && repo.owner.sessionId !== '') formalSessionIds.add(repo.owner.sessionId)
  }
  for (const review of Array.isArray(reviews) ? reviews : []) if (typeof review?.reviewer?.sessionId === 'string' && review.reviewer.sessionId !== '') formalSessionIds.add(review.reviewer.sessionId)
  for (const adjudication of Array.isArray(adjudications) ? adjudications : []) if (typeof adjudication?.adjudicator?.sessionId === 'string' && adjudication.adjudicator.sessionId !== '') formalSessionIds.add(adjudication.adjudicator.sessionId)

  const admit = (role, id, sessionId) => {
    const verdict = classifySupervisionSession(sessionId, { role, formalSessionIds: [...formalSessionIds], supervisorSessionIds, temporarySessionIds, sessionRows })
    if (!verdict.eligible) { excluded.push({ role, id, sessionId: sessionId ?? null, reason: verdict.reason }); return false }
    return true
  }
  const intakeFor = (repoKey, number) => (Array.isArray(intakes) ? intakes : []).find(item => item?.repoKey === repoKey && item?.number === number) ?? null
  const currentExecution = (spaceId, repoKey, number) => (Array.isArray(executions) ? executions : [])
    .filter(item => item?.spaceId === spaceId && item.repoKey === repoKey && item.number === number)
    .sort((a, b) => String(b.updatedAt ?? b.createdAt ?? '').localeCompare(String(a.updatedAt ?? a.createdAt ?? '')))[0] ?? null

  // The role's own registration stays authoritative. Issue excerpts supply
  // the work being supervised, never a grant to act on another ticket.
  function roleRequirement(space, repo, description, fallback, manager = false) {
    const key = repositoryKey(repo)
    const protocol = manager ? managerProtocolLines() : ownerProtocolLines()
    let text = [description || fallback, ...protocol].join('\n')
    const tests = []
    let complete = true, hasIssue = false
    for (const item of Array.isArray(intakes) ? intakes : []) {
      if (item?.spaceId !== space.id || item.repoKey !== key || item.takeover?.state !== 'taken-over'
        || !Number.isSafeInteger(item.number) || item.number <= 0 || item.issueState !== 'OPEN'
        || item.scope?.state === 'cancelled' || item.startIntent?.revoked) continue
      if (manager ? item.role !== 'root' : item.startIntent?.requested !== true) continue
      const body = typeof item.bodyExcerpt === 'string' ? item.bodyExcerpt.trim() : ''
      if (!body || item.bodyTruncated === true) complete = false
      const execution = manager ? null : currentExecution(space.id, key, item.number)
      const stage = execution?.status ? `执行状态=${execution.status}` : '已接管'
      if (tests.length < 8 && execution?.issueKey === `${key}#${item.number}`) {
        const run = supervisedTestRuns(execution).at(-1)
        if (run) tests.push({ issueKey: execution.issueKey, branch: execution.branch, ...run })
      }
      hasIssue = true
      text += `\n${key}#${item.number} · ${stage} · ${body || '需求正文缺失'}`
      if (text.length > MAX_REQUIREMENT_CHARS) break
    }
    const result = bounded(text)
    result.complete &&= complete && (hasIssue || (!manager && !!description))
    return { ...result, tests }
  }

  function pushTarget({ role, id, targetKey, sessionId, declaredWorkspaceId, rawPath, requirement, intake = null, space = null, recordFields = {}, disposition = null, evidenceContext = {} }) {
    if (!admit(role, id, sessionId)) return
    const lifecycle = spaceDisposition(space)
    const workspace = workspaceFor(sessionId, declaredWorkspaceId, rawPath, workspaceRegistry)
    let dispositionValue = disposition ?? lifecycle ?? { state: 'active', checkable: true, reason: null }
    if (lifecycle) dispositionValue = lifecycle
    const pathValue = workspace.targetPath
    const target = workspace.error ? null : { id, role, sessionId, workspaceId: workspace.workspace.id, path: workspace.targetPath, requirement, evidenceContext }
    const status = dispositionValue.state === 'active' ? 'running'
      : dispositionValue.reason === 'waiting-user' ? 'waiting-input'
      : ['waiting-executor', 'waiting-arbitration', 'waiting-external'].includes(dispositionValue.reason) ? 'waiting-verification'
      : 'settled'
    const record = {
      id: 'supervision-' + role + '-' + id, issueKey: targetKey, spaceId: space?.id ?? null,
      repoKey: intake?.repoKey ?? null, number: intake?.number ?? null,
      status, sessionId, worktreePath: pathValue, branch: recordFields.branch ?? null, baseCommit: recordFields.baseCommit ?? null,
      sessions: [{ sessionId, workspaceId: workspace.workspace?.id ?? declaredWorkspaceId ?? null }],
      seats: [], deliveries: [], tests: [], compaction: { count: 0 }, lastError: null,
      role,
    }
    targets.push({
      role, id, key: targetKey, targetKey, sessionId, workspaceId: workspace.error ? null : workspace.workspace.id, path: pathValue,
      target, targetError: workspace.error, requirement, evidenceContext, intake, space,
      record, disposition: dispositionValue, roleState: dispositionValue.state, worktree: null, review: null,
    })
  }

  // 1. Independent review role: only an in-review round is active work.
  for (const review of Array.isArray(reviews) ? reviews : []) {
    if (!review || typeof review.id !== 'string' || typeof review.reviewer?.sessionId !== 'string') continue
    const space = spaceById.get(review.spaceId) ?? null
    if (!space) continue
    const requirementBody = typeof review.requirements?.body === 'string' && review.requirements.body.trim() !== '' ? review.requirements.body : review.requirements?.title
    const boundedReq = bounded(requirementBody, review.requirements?.title)
    const requirement = boundedReq.text === '' ? null : {
      source: typeof review.requirements?.source === 'string' && review.requirements.source !== '' ? review.requirements.source : 'hive://review/' + review.id,
      title: String(review.requirements?.title ?? review.id), text: boundedReq.text, complete: boundedReq.complete,
    }
    const disposition = review.status === 'in-review' ? { state: 'active', checkable: true, reason: null }
      : review.status === 'fix-requested' ? { state: 'waiting', checkable: false, reason: 'waiting-executor' }
      : { state: 'completed', checkable: false, reason: 'completed' }
    pushTarget({
      role: 'review', id: review.id, targetKey: 'review:' + review.id, sessionId: review.reviewer.sessionId,
      declaredWorkspaceId: null, rawPath: review.worktreePath, requirement, intake: intakeFor(review.repoKey, review.number), space,
      recordFields: { branch: review.branch, baseCommit: review.baseCommit }, disposition,
      evidenceContext: { issueKey: review.issueKey, reviewId: review.id, status: review.status, round: review.currentCandidate?.round ?? null, candidateCommit: review.currentCandidate?.commit ?? null, rounds: Array.isArray(review.rounds) ? review.rounds.length : 0 },
    })
  }

  // 2. Space manager: registered manager session of an active/paused/archived space.
  for (const space of spaceList) {
    const managerSessionId = typeof space?.managerSessionId === 'string' && space.managerSessionId !== '' ? space.managerSessionId : null
    if (!managerSessionId) continue
    const primary = space.multiRepoMode ? space.coordinationRepo : space.repo
    if (!primary) { excluded.push({ role: 'space-manager', id: space.id, sessionId: managerSessionId, reason: 'space-binding-unavailable' }); continue }
    const text = JSON.stringify({ space: space.name ?? '', multiRepoMode: space.multiRepoMode === true, repositories: [space.coordinationRepo, space.repo, ...(Array.isArray(space.businessRepos) ? space.businessRepos : [])].filter(Boolean).map(repo => repo.repoName ?? repo.displayName ?? '').filter(Boolean) })
    const boundedReq = roleRequirement(space, primary, text, space.name, true)
    const requirement = boundedReq.text === '' ? null : { source: 'hive://spaces/' + space.id, title: String(space.name ?? space.id), text: boundedReq.text, complete: boundedReq.complete }
    pushTarget({
      role: 'space-manager', id: space.id, targetKey: 'space-manager:' + space.id, sessionId: managerSessionId,
      declaredWorkspaceId: primary.workspaceId, rawPath: primary.workspacePath, requirement, space,
      evidenceContext: { spaceId: space.id, lifecycle: space.lifecycle?.state ?? 'active', multiRepoMode: space.multiRepoMode === true },
    })
  }

  // 3. Repository owner: registered owner session bound to the repository workspace.
  for (const space of spaceList) {
    const repos = [space?.coordinationRepo, space?.repo, ...(Array.isArray(space?.businessRepos) ? space.businessRepos : [])].filter(Boolean)
    for (const repo of repos) {
      const owner = repo.owner
      if (!owner || typeof owner.sessionId !== 'string' || owner.sessionId === '') continue
      const ownerId = typeof owner.id === 'string' && owner.id !== '' ? owner.id : space.id + ':' + (repo.repoName ?? repo.workspaceId)
      const duties = [owner.responsibility, owner.supplement].filter(text => typeof text === 'string' && text.trim() !== '').join('\n')
      const boundedReq = roleRequirement(space, repo, duties, owner.displayName ?? repo.displayName ?? repo.repoName)
      const requirement = boundedReq.text === '' ? null : { source: 'hive://spaces/' + space.id + '/owners/' + ownerId, title: String(owner.displayName ?? repo.displayName ?? ownerId), text: boundedReq.text, complete: boundedReq.complete }
      pushTarget({
        role: 'repo-owner', id: ownerId, targetKey: 'repo-owner:' + ownerId, sessionId: owner.sessionId,
        declaredWorkspaceId: repo.workspaceId, rawPath: repo.workspacePath, requirement, space,
        recordFields: { branch: repo.devBranch ?? null, baseCommit: null },
        evidenceContext: { spaceId: space.id, repoName: repo.repoName ?? repo.displayName ?? null, ownerId, revision: owner.revision ?? null,
          ...(boundedReq.tests.length ? { tests: boundedReq.tests } : {}) },
      })
    }
  }

  // 4. Arbitration: only an in-progress adjudication is active work.
  for (const adjudication of Array.isArray(adjudications) ? adjudications : []) {
    if (!adjudication || typeof adjudication.id !== 'string' || typeof adjudication.adjudicator?.sessionId !== 'string') continue
    const review = (Array.isArray(reviews) ? reviews : []).find(item => item?.id === adjudication.reviewId) ?? null
    const space = spaceById.get(adjudication.spaceId) ?? null
    if (!space) continue
    const requirementBody = typeof review?.requirements?.body === 'string' && review.requirements.body.trim() !== '' ? review.requirements.body : review?.requirements?.title
    const boundedReq = bounded(requirementBody, review?.requirements?.title)
    const requirement = boundedReq.text === '' ? null : {
      source: typeof review?.requirements?.source === 'string' && review.requirements.source !== '' ? review.requirements.source : 'hive://adjudication/' + adjudication.id,
      title: String(review?.requirements?.title ?? adjudication.id), text: boundedReq.text, complete: boundedReq.complete,
    }
    const disposition = adjudication.status === 'in-progress' ? { state: 'active', checkable: true, reason: null } : { state: 'completed', checkable: false, reason: 'completed' }
    pushTarget({
      role: 'arbitration', id: adjudication.id, targetKey: 'arbitration:' + adjudication.id, sessionId: adjudication.adjudicator.sessionId,
      declaredWorkspaceId: null, rawPath: review?.worktreePath ?? null, requirement, intake: intakeFor(adjudication.repoKey, adjudication.number), space,
      recordFields: { branch: review?.branch ?? null, baseCommit: review?.baseCommit ?? null }, disposition,
      evidenceContext: { issueKey: adjudication.issueKey, adjudicationId: adjudication.id, status: adjudication.status, reviewId: adjudication.reviewId },
    })
  }

  return { targets, excluded }
}

export default { FORMAL_SUPERVISION_ROLES, TEMPORARY_SUPERVISION_ROLES, classifySupervisionSession, selectFormalRoleTargets }
