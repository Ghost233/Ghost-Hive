// Same-repository active issue query for repository owners (#330).
// Reuses takeover records, owner arrangements, execution records, cached Issue plans,
// and read-only Git worktree inspection. Never writes stores, mutates Git, or guesses
// exclusivity/conflict-freedom when plan scope or worktree state is unknown.
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { parseIssueReference } from '../github-issue.js'
import { allSpaceRepos, repositoryKey, resolveRepository } from '../multi-repo.js'
import { findCallerRepos, repoMatchesReference } from '../intake.js'
import { hasReliablePlanBaseline, parseIssuePlan, planSyncWorkKey } from '../work-record/plan.js'
import { inspectWorktreeEvidence, isSummaryIntake } from './convert.js'

const defaultExec = promisify(execFile)
const DEFAULT_MAX_FILES = 20
const MAX_ACTIVE_STEPS = 8

const DECLARED_SCOPE_RE = /(?:修改范围|计划范围|变更范围|范围|scope)\s*[：:]\s*([^·；;\n）)]+)/gi
const DO_NOT_MODIFY_RE = /(?:暂不改|暂不修改|不修改|不改|排除|out of scope)\s*[：:]\s*([^·；;\n）)]+)/gi
const SCOPE_TOKEN_SPLIT_RE = /[,，、;；]/

export class RepoIssuesError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'RepoIssuesError'
    this.code = code
  }
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function canonicalPath(dir) {
  if (!nonEmpty(dir)) return null
  try { return fs.realpathSync(dir) } catch { return path.resolve(dir) }
}

/** Normalize host/owner/repo keys (case-insensitive for github.com) while preserving workspace: aliases. */
export function canonicalRepoKey(value) {
  if (!nonEmpty(value)) return null
  const trimmed = value.trim()
  if (trimmed.startsWith('workspace:')) return trimmed
  const parts = trimmed.split('/')
  if (parts.length !== 3) return trimmed
  const host = parts[0].toLowerCase()
  const foldCase = host === 'github.com'
  return `${host}/${foldCase ? parts[1].toLowerCase() : parts[1]}/${foldCase ? parts[2].toLowerCase() : parts[2]}`
}

function canonicalIssueKey(repoKey, number) {
  const normalized = canonicalRepoKey(repoKey)
  if (!normalized || !Number.isSafeInteger(number) || number <= 0) return null
  return `${normalized}#${number}`
}

function parseIssueKeyText(key) {
  const match = /^([^#]+)#(\d+)$/.exec(String(key ?? '').trim())
  if (!match) return null
  const number = Number(match[2])
  const repoKey = canonicalRepoKey(match[1])
  if (!repoKey || !Number.isSafeInteger(number) || number <= 0) return null
  return { rawRepoKey: match[1], repoKey, number, key: `${repoKey}#${number}` }
}

function normalizeScopeTokens(rawText) {
  const tokens = []
  const seen = new Set()
  for (const part of String(rawText ?? '').split(SCOPE_TOKEN_SPLIT_RE)) {
    const cleaned = part.trim().replace(/^[`'"“”‘’]+|[`'"“”‘’]+$/g, '').trim()
    if (!cleaned || seen.has(cleaned)) continue
    seen.add(cleaned)
    tokens.push(cleaned)
  }
  return tokens
}

function collectScopeMarkers(texts) {
  const declared = []
  const doNotModify = []
  const seenDeclared = new Set()
  const seenDoNot = new Set()
  for (const text of texts) {
    if (!nonEmpty(text)) continue
    for (const match of text.matchAll(DO_NOT_MODIFY_RE)) {
      for (const token of normalizeScopeTokens(match[1])) {
        if (!seenDoNot.has(token)) { seenDoNot.add(token); doNotModify.push(token) }
      }
    }
    for (const match of text.matchAll(DECLARED_SCOPE_RE)) {
      const prefix = text.slice(Math.max(0, (match.index ?? 0) - 4), match.index ?? 0)
      if (/(?:暂不|不|排除)$/.test(prefix)) continue
      for (const token of normalizeScopeTokens(match[1])) {
        if (!seenDeclared.has(token)) { seenDeclared.add(token); declared.push(token) }
      }
    }
  }
  return { declared, doNotModify }
}

function flattenSteps(steps, out = []) {
  for (const step of Array.isArray(steps) ? steps : []) {
    if (!step || typeof step !== 'object') continue
    out.push(step)
    if (Array.isArray(step.children) && step.children.length > 0) flattenSteps(step.children, out)
  }
  return out
}

function planTextsOf(plan) {
  const texts = []
  if (nonEmpty(plan?.goal)) texts.push(plan.goal)
  if (nonEmpty(plan?.note)) texts.push(plan.note)
  for (const step of flattenSteps(plan?.steps)) {
    if (nonEmpty(step.title)) texts.push(step.title)
    if (nonEmpty(step.reason)) texts.push(step.reason)
    if (nonEmpty(step.blocker)) texts.push(step.blocker)
  }
  if (texts.length === 0 && nonEmpty(plan?.markdown)) texts.push(plan.markdown)
  return texts
}

function compactActiveSteps(plan) {
  const all = flattenSteps(plan?.steps)
  const prioritized = all.filter(step => ['in_progress', 'blocked', 'failed'].includes(step.status))
  const chosen = prioritized.length > 0 ? prioritized : all.slice(0, 4)
  return chosen.slice(0, MAX_ACTIVE_STEPS).map(step => ({
    id: step.id ?? null,
    status: step.status ?? 'unknown',
    title: step.title ?? null,
    owner: step.owner ?? null,
    link: step.link ?? null,
  }))
}

/** Extract goal, declared modification scope, and verification status from a cached Issue plan record. */
export function extractPlanSummary(planRecord, issueKey = null) {
  if (!planRecord || typeof planRecord !== 'object') {
    return {
      state: 'missing',
      verified: false,
      commentDigest: null,
      goal: null,
      note: null,
      activeSteps: [],
      declaredScope: null,
      doNotModify: [],
      scopeState: 'unknown',
      needsVerification: true,
      verificationReason: '缺少 Issue 计划，须核实修改范围，不得推定独占或无冲突。',
    }
  }
  const hasBaseline = hasReliablePlanBaseline(planRecord)
  const isVerified = planRecord.status === 'verified' && hasBaseline
  const state = isVerified
    ? 'verified'
    : planRecord.status === 'needs-decision'
      ? 'conflict'
      : 'unverified'
  const plan = hasBaseline
    ? planRecord.baseline.plan
    : (nonEmpty(planRecord.markdown) ? parseIssuePlan(planRecord.markdown, issueKey ?? planRecord.issueKey) : null)
  const commentDigest = hasBaseline ? (planRecord.baseline.comment?.digest ?? null) : null
  const { declared, doNotModify } = collectScopeMarkers(planTextsOf(plan))
  const hasDeclared = declared.length > 0
  const scopeState = hasDeclared ? 'declared' : 'unknown'
  const needsVerification = !isVerified || !hasDeclared
  const verificationReason = !isVerified
    ? (state === 'conflict'
      ? 'Issue 计划存在冲突待裁定，须先核实，不得推定独占或无冲突。'
      : 'Issue 计划尚未核实同步，须先核实，不得推定独占或无冲突。')
    : (!hasDeclared
      ? 'Issue 计划未声明修改范围，须核实影响面，不得推定独占或无冲突。'
      : null)
  return {
    state,
    verified: isVerified,
    commentDigest,
    goal: nonEmpty(plan?.goal) ? plan.goal : null,
    note: nonEmpty(plan?.note) ? plan.note : null,
    activeSteps: compactActiveSteps(plan),
    declaredScope: hasDeclared ? declared : null,
    doNotModify,
    scopeState,
    needsVerification,
    verificationReason,
  }
}

/** Read-only summary of a ticket worktree's branch and uncommitted/committed changes. */
export async function readWorktreeSummary({ execution = null, worktree = null, exec = defaultExec, now = new Date(), maxFiles = DEFAULT_MAX_FILES } = {}) {
  const worktreePath = nonEmpty(worktree?.path) ? worktree.path : (nonEmpty(execution?.worktreePath) ? execution.worktreePath : null)
  const knownBranch = nonEmpty(worktree?.branch) ? worktree.branch : (nonEmpty(execution?.branch) ? execution.branch : null)
  const baseCommit = worktree?.baseCommit ?? worktree?.issueBaseCommit ?? null
  const baseRef = worktree?.baseRef ?? null
  if (worktree?.status === 'reclaimed') {
    return {
      state: 'reclaimed',
      readable: false,
      branch: knownBranch,
      head: null,
      baseCommit,
      commitsCount: null,
      committedFiles: null,
      uncommitted: null,
      uncommittedCount: null,
      truncated: false,
      dirty: null,
      needsVerification: true,
      reason: '工作树已回收，当前在途改动需另行核实。',
    }
  }
  if (!worktreePath) {
    if (execution?.worktreeMode === 'no-worktree') {
      return {
        state: 'no-worktree',
        readable: false,
        branch: knownBranch,
        head: null,
        baseCommit,
        commitsCount: null,
        committedFiles: null,
        uncommitted: null,
        uncommittedCount: null,
        truncated: false,
        dirty: null,
        needsVerification: true,
        reason: '无工作树模式执行，需核实实际仓库改动。',
      }
    }
    if (execution) {
      return {
        state: 'unregistered',
        readable: false,
        branch: knownBranch,
        head: null,
        baseCommit,
        commitsCount: null,
        committedFiles: null,
        uncommitted: null,
        uncommittedCount: null,
        truncated: false,
        dirty: null,
        needsVerification: true,
        reason: '已有执行记录但未登记工作树路径，无法核实在途改动。',
      }
    }
    return {
      state: 'not-started',
      readable: false,
      branch: knownBranch,
      head: null,
      baseCommit,
      commitsCount: null,
      committedFiles: null,
      uncommitted: null,
      uncommittedCount: null,
      truncated: false,
      dirty: null,
      needsVerification: false,
      reason: null,
    }
  }
  try {
    const evidence = await inspectWorktreeEvidence({ worktreePath, baseCommit, baseRef, exec, now })
    const limit = Number.isSafeInteger(maxFiles) && maxFiles > 0 ? maxFiles : DEFAULT_MAX_FILES
    return {
      state: evidence.dirty ? 'dirty' : 'clean',
      readable: true,
      branch: evidence.branch ?? knownBranch,
      head: evidence.head,
      baseCommit: evidence.baseCommit,
      commitsCount: evidence.committedCount,
      committedFiles: Array.isArray(evidence.committedFiles) ? evidence.committedFiles : [],
      uncommitted: evidence.uncommitted.slice(0, limit),
      uncommittedCount: evidence.uncommittedCount,
      truncated: evidence.uncommittedCount > limit,
      dirty: evidence.dirty,
      needsVerification: false,
      reason: null,
    }
  } catch (error) {
    return {
      state: 'unreadable',
      readable: false,
      branch: knownBranch,
      head: null,
      baseCommit,
      commitsCount: null,
      committedFiles: null,
      uncommitted: null,
      uncommittedCount: null,
      truncated: false,
      dirty: null,
      needsVerification: true,
      reason: String(error?.message ?? '工作树不可读，无法核实在途改动。').slice(0, 200),
    }
  }
}

function isPlanSummaryRoot(record) {
  if (isSummaryIntake(record)) return true
  const selfKey = `${record.repoKey}#${record.number}`
  const items = Array.isArray(record.plan?.items) ? record.plan.items : []
  const selfItem = items.find(item => item?.key === selfKey)
  if (selfItem && (selfItem.summary === true || selfItem.role === 'summary' || selfItem.executableScope === 'summary')) return true
  return items.some(item => item?.key && item.key !== selfKey && item.role !== 'root' && item.role !== 'gap' && item.role !== 'evidence')
}

function pickBestPlanRecord(records, spaceId, issueKey, rawKey) {
  const candidates = records.filter(record => record && record.kind === 'plan'
    && (canonicalIssueKey(record.ref?.repoKey, record.ref?.number) === issueKey || record.issueKey === rawKey || record.issueKey === issueKey))
  if (candidates.length === 0) return null
  const expectedWorkKey = spaceId ? planSyncWorkKey(spaceId, rawKey) : null
  const rank = record => {
    let score = 0
    if (expectedWorkKey && record.workKey === expectedWorkKey) score += 8
    if (spaceId && record.spaceId === spaceId) score += 4
    if (record.status === 'verified' && hasReliablePlanBaseline(record)) score += 2
    return score
  }
  return [...candidates].sort((a, b) => (rank(b) - rank(a)) || String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))[0]
}

export function resolveMatchSets({ repoKey, repoIdentity, workspacePath, spaces, worktrees }) {
  const repoKeys = new Set()
  const repoIdentities = new Set()
  const workspacePaths = new Set()
  const seedKey = canonicalRepoKey(repoKey)
  if (seedKey) repoKeys.add(seedKey)
  const seedIdentity = canonicalPath(repoIdentity)
  if (seedIdentity) repoIdentities.add(seedIdentity)
  const seedWs = canonicalPath(workspacePath)
  if (seedWs) workspacePaths.add(seedWs)

  const expandFromSpaceRepos = () => {
    let changed = false
    for (const space of Array.isArray(spaces) ? spaces : []) {
      for (const repo of allSpaceRepos(space)) {
        const key = canonicalRepoKey(repositoryKey(repo))
        const ws = canonicalPath(repo?.workspacePath)
        const matched = (key && repoKeys.has(key)) || (ws && workspacePaths.has(ws))
        if (!matched) continue
        if (key && !repoKeys.has(key)) { repoKeys.add(key); changed = true }
        if (ws && !workspacePaths.has(ws)) { workspacePaths.add(ws); changed = true }
      }
    }
    return changed
  }
  const expandFromWorktrees = () => {
    let changed = false
    for (const wt of worktrees) {
      const key = canonicalRepoKey(wt?.repoKey)
      const identity = canonicalPath(wt?.repoIdentity)
      const matched = (key && repoKeys.has(key)) || (identity && repoIdentities.has(identity))
      if (!matched) continue
      if (key && !repoKeys.has(key)) { repoKeys.add(key); changed = true }
      if (identity && !repoIdentities.has(identity)) { repoIdentities.add(identity); changed = true }
    }
    return changed
  }

  for (let i = 0; i < 4; i += 1) {
    const a = expandFromSpaceRepos()
    const b = expandFromWorktrees()
    if (!a && !b) break
  }
  return { repoKeys, repoIdentities, workspacePaths }
}

function indexArrangementsByTicket(arrangements) {
  const byKey = new Map()
  const sorted = [...arrangements].sort((a, b) => String(b?.updatedAt ?? '').localeCompare(String(a?.updatedAt ?? '')))
  for (const arrangement of sorted) {
    for (const ticket of Array.isArray(arrangement?.tickets) ? arrangement.tickets : []) {
      const parsed = parseIssueKeyText(ticket?.key)
      if (!parsed || byKey.has(parsed.key)) continue
      byKey.set(parsed.key, { arrangement, ticket })
    }
  }
  return byKey
}

function resolveOwnership(record) {
  if (record.standalone) return { kind: 'standalone', parentKey: null, spaceId: record.spaceId ?? null }
  if (record.parentKey) return { kind: 'iteration-child', parentKey: record.parentKey, spaceId: record.spaceId ?? null }
  return { kind: 'single-issue', parentKey: null, spaceId: record.spaceId ?? null }
}

/**
 * Find all active in-flight tickets belonging to the same actual repository,
 * spanning different coordination main issues and standalone tickets.
 * Returns only concise owner-relevant summaries (goal, declared scope, branch,
 * actual uncommitted changes, arrangement link, and explicit unknown/verification status).
 */
export async function findSameRepoActiveIssues({
  repoKey = null,
  repoIdentity = null,
  workspacePath = null,
  spaces = [],
  excludeIssueKeys = [],
  excludeRootKey = null,
  intakeStore = null,
  arrangementStore = null,
  executionStore = null,
  worktreeStore = null,
  workRecordStore = null,
  reviewStore = null,
  exec = defaultExec,
  now = new Date(),
  maxFiles = DEFAULT_MAX_FILES,
} = {}) {
  const primaryRepoKey = canonicalRepoKey(repoKey)
  const intakes = typeof intakeStore?.listTakeovers === 'function' ? (intakeStore.listTakeovers() ?? []) : []
  const arrangements = typeof arrangementStore?.list === 'function' ? (arrangementStore.list() ?? []) : []
  const executions = typeof executionStore?.list === 'function' ? (executionStore.list() ?? []) : []
  const worktrees = typeof worktreeStore?.list === 'function' ? (worktreeStore.list() ?? []) : []
  const workRecords = typeof workRecordStore?.list === 'function' ? (workRecordStore.list() ?? []) : []

  const matchSets = resolveMatchSets({ repoKey: primaryRepoKey, repoIdentity, workspacePath, spaces, worktrees })

  const excludeKeys = new Set()
  for (const raw of Array.isArray(excludeIssueKeys) ? excludeIssueKeys : []) {
    const parsed = parseIssueKeyText(raw)
    if (parsed) excludeKeys.add(parsed.key)
  }
  const excludedRoot = parseIssueKeyText(excludeRootKey)?.key ?? null

  const executionByKey = new Map()
  for (const execution of executions) {
    const key = canonicalIssueKey(execution?.repoKey, execution?.number)
    if (key && !executionByKey.has(key)) executionByKey.set(key, execution)
  }
  const worktreeByKey = new Map()
  for (const wt of worktrees) {
    const key = canonicalIssueKey(wt?.repoKey, wt?.number)
    if (key && !worktreeByKey.has(key)) worktreeByKey.set(key, wt)
  }
  const arrangementByKey = indexArrangementsByTicket(arrangements)

  const candidates = []
  const seenKeys = new Set()

  for (const record of intakes) {
    if (!record || record.coordinationOnly === true) continue
    if (record.scope?.state === 'cancelled' || record.issueState === 'CLOSED') continue
    if (isPlanSummaryRoot(record)) continue
    const key = canonicalIssueKey(record.repoKey, record.number)
    if (!key || seenKeys.has(key)) continue
    const wt = worktreeByKey.get(key) ?? null
    const wtIdentity = canonicalPath(wt?.repoIdentity)
    const repoMatched = matchSets.repoKeys.has(canonicalRepoKey(record.repoKey))
      || (wtIdentity && matchSets.repoIdentities.has(wtIdentity))
    if (!repoMatched) continue
    if (excludeKeys.has(key)) continue
    const parentParsed = record.parentKey ? parseIssueKeyText(record.parentKey)?.key : null
    if (excludedRoot && (key === excludedRoot || parentParsed === excludedRoot)) continue
    const arranged = arrangementByKey.get(key) ?? null
    if (arranged?.ticket?.cancelled === true) continue
    seenKeys.add(key)
    candidates.push({ kind: 'intake', key, rawKey: `${record.repoKey}#${record.number}`, record, wt, execution: executionByKey.get(key) ?? null, arranged })
  }

  // Also surface included child items from saved plans that do not yet have standalone intake rows.
  for (const root of intakes) {
    const items = Array.isArray(root?.plan?.items) ? root.plan.items : []
    for (const item of items) {
      if (!item || !item.included || item.cancelled === true || item.summary === true) continue
      if (['root', 'summary', 'gap', 'evidence'].includes(item.role)) continue
      const key = canonicalIssueKey(item.repoKey, item.number)
      if (!key || seenKeys.has(key)) continue
      const wt = worktreeByKey.get(key) ?? null
      const wtIdentity = canonicalPath(wt?.repoIdentity)
      const repoMatched = matchSets.repoKeys.has(canonicalRepoKey(item.repoKey))
        || (wtIdentity && matchSets.repoIdentities.has(wtIdentity))
      if (!repoMatched) continue
      if (excludeKeys.has(key)) continue
      const parentParsed = parseIssueKeyText(item.parentKey ?? `${root.repoKey}#${root.number}`)?.key ?? null
      if (excludedRoot && (key === excludedRoot || parentParsed === excludedRoot)) continue
      const arranged = arrangementByKey.get(key) ?? null
      if (arranged?.ticket?.cancelled === true) continue
      seenKeys.add(key)
      candidates.push({
        kind: 'planned-item',
        key,
        rawKey: `${item.repoKey}#${item.number}`,
        record: {
          spaceId: root.spaceId ?? null,
          repoKey: item.repoKey,
          number: item.number,
          title: item.title ?? null,
          url: item.url ?? null,
          parentKey: item.parentKey ?? `${root.repoKey}#${root.number}`,
          standalone: null,
        },
        wt,
        execution: executionByKey.get(key) ?? null,
        arranged,
      })
    }
  }

  candidates.sort((a, b) => a.key.localeCompare(b.key))

  const items = await Promise.all(candidates.map(async candidate => {
    const { record, key, rawKey, wt, execution, arranged } = candidate
    const planRecord = pickBestPlanRecord(workRecords, record.spaceId, key, rawKey)
    const plan = extractPlanSummary(planRecord, rawKey)
    const changes = await readWorktreeSummary({ execution, worktree: wt, exec, now, maxFiles })
    const review = execution && typeof reviewStore?.getByExecution === 'function' ? reviewStore.getByExecution(execution.id) : null
    const latestRound = Array.isArray(review?.rounds) && review.rounds.length > 0 ? review.rounds.at(-1) : null
    const candidateFiles = [...new Set([
      ...(Array.isArray(review?.currentCandidate?.changedFiles) ? review.currentCandidate.changedFiles : []),
      ...(Array.isArray(latestRound?.changedFiles) ? latestRound.changedFiles : []),
    ].filter(nonEmpty).map(file => file.trim()))].sort()
    const reasons = []
    if (plan.needsVerification && plan.verificationReason) reasons.push(plan.verificationReason)
    if (changes.needsVerification && changes.reason) reasons.push(changes.reason)
    return {
      issueKey: rawKey,
      number: record.number,
      title: record.title ?? null,
      url: record.url ?? null,
      ownership: candidate.kind === 'planned-item'
        ? { kind: 'planned-child', parentKey: record.parentKey ?? null, spaceId: record.spaceId ?? null }
        : resolveOwnership(record),
      goal: plan.goal ?? record.title ?? null,
      goalSource: plan.goal ? 'plan' : (record.title ? 'issue-title' : 'none'),
      scope: {
        state: plan.scopeState,
        declared: plan.declaredScope,
        doNotModify: plan.doNotModify,
      },
      branch: changes.branch ?? null,
      changes: {
        state: changes.state,
        readable: changes.readable,
        dirty: changes.dirty,
        head: changes.head,
        baseCommit: changes.baseCommit,
        commitsCount: changes.commitsCount,
        committedFiles: changes.committedFiles ?? null,
        candidateFiles,
        uncommitted: changes.uncommitted,
        uncommittedCount: changes.uncommittedCount,
        truncated: changes.truncated,
        reason: changes.reason,
      },
      plan: {
        state: plan.state,
        verified: plan.verified,
        commentDigest: plan.commentDigest,
        note: plan.note,
        activeSteps: plan.activeSteps,
      },
      arrangement: arranged
        ? {
          rootKey: arranged.arrangement.rootKey,
          revision: arranged.arrangement.revision,
          after: arranged.ticket.after ?? [],
          hold: arranged.ticket.hold === true,
          priority: arranged.ticket.priority ?? 0,
          ...(arranged.ticket.sharedDelivery ? { sharedDelivery: arranged.ticket.sharedDelivery } : {}),
          ...(Array.isArray(arranged.ticket.coordination) && arranged.ticket.coordination.length > 0 ? { coordination: structuredClone(arranged.ticket.coordination) } : {}),
        }
        : null,
      execution: execution
        ? {
          present: true,
          status: execution.status ?? null,
          worktreeMode: execution.worktreeMode ?? 'worktree',
        }
        : { present: false, status: null, worktreeMode: null },
      verification: {
        status: reasons.length > 0 ? 'unknown' : 'known',
        needsVerification: reasons.length > 0,
        reasons,
        exclusiveAssumed: false,
        conflictAssumed: false,
      },
    }
  }))

  const summary = {
    total: items.length,
    dirtyCount: items.filter(item => item.changes.dirty === true).length,
    unknownCount: items.filter(item => item.verification.status === 'unknown').length,
    missingPlanCount: items.filter(item => item.plan.state === 'missing').length,
    unreadableWorktreeCount: items.filter(item => item.changes.state === 'unreadable').length,
    needsVerification: items.some(item => item.verification.needsVerification),
  }

  return {
    repoKey: primaryRepoKey,
    inspectedAt: (now instanceof Date ? now : new Date(now)).toISOString(),
    items,
    summary,
  }
}

/** Resolve the git common directory (repoIdentity) read-only for an existing bound repo path. */
export async function readRepoIdentity(workspacePath, exec = defaultExec) {
  const dir = canonicalPath(workspacePath)
  if (!dir) return null
  try {
    const res = await exec('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', timeout: 5_000, maxBuffer: 64 * 1024 })
    if (res && typeof res === 'object' && typeof res.code === 'number' && res.code !== 0) return null
    const out = String(typeof res === 'string' ? res : (res?.stdout ?? '')).trim()
    return canonicalPath(out)
  } catch {
    return null
  }
}

/** Owner-authorized entry for querying all other active issues in the bound repository. */
export async function executeOwnerQueryRepoIssues({
  listSpaces,
  workspaceRegistry,
  intakeStore = null,
  arrangementStore = null,
  executionStore = null,
  worktreeStore = null,
  workRecordStore = null,
  exec = defaultExec,
  agent,
  reference = null,
  repository = null,
  excludeSelf = true,
  now = new Date(),
  maxFiles = DEFAULT_MAX_FILES,
} = {}) {
  if (!workspaceRegistry) throw new RepoIssuesError('WORKSPACE_MISMATCH', '负责人会话需要核实的绑定工作区。')
  const callers = findCallerRepos({ listSpaces, workspaceRegistry, agent })
  const sessionId = agent?.session?.id
  const owned = callers.filter(({ repo }) => repo?.owner?.sessionId === sessionId)
  if (owned.length === 0) {
    throw new RepoIssuesError('OWNER_SESSION_REQUIRED', '只有已登记仓库负责人的原生会话才能查询同仓在办单。')
  }
  let targetRef = null
  let caller = null
  if (nonEmpty(reference)) {
    const raw = reference.trim()
    const canonical = /^github\.com\/([^/]+\/[^#]+#\d+)$/.exec(raw)
    targetRef = parseIssueReference(canonical ? canonical[1] : raw)
    caller = owned.find(({ repo }) => repoMatchesReference(repo, targetRef)) ?? null
    if (!caller) {
      throw new RepoIssuesError('OWNER_SESSION_REQUIRED', `只有已登记为 ${targetRef.owner}/${targetRef.repo} 仓库负责人的原生会话才能查询该仓在办单。`)
    }
  } else if (nonEmpty(repository)) {
    caller = owned.find(({ space, repo }) => {
      try { return resolveRepository(space, repository).workspaceId === repo.workspaceId } catch { return false }
    }) ?? null
    if (!caller) {
      throw new RepoIssuesError('OWNER_SESSION_REQUIRED', `当前会话不是仓库 ${repository} 的已登记负责人。`)
    }
  } else if (owned.length === 1) {
    caller = owned[0]
  } else {
    throw new RepoIssuesError('TARGET_REPOSITORY_REQUIRED', '当前会话负责多个仓库，请指定 reference 或 repository。')
  }

  const repoKey = repositoryKey(caller.repo)
  const workspacePath = caller.repo.workspacePath ?? null
  const repoIdentity = await readRepoIdentity(workspacePath, exec)
  const spaces = typeof listSpaces === 'function' ? (listSpaces({ includeArchived: true }) ?? []) : []
  return findSameRepoActiveIssues({
    repoKey,
    repoIdentity,
    workspacePath,
    spaces,
    excludeIssueKeys: excludeSelf && targetRef ? [targetRef.key] : [],
    intakeStore,
    arrangementStore,
    executionStore,
    worktreeStore,
    workRecordStore,
    exec,
    now,
    maxFiles,
  })
}

function ownershipLabel(ownership) {
  if (!ownership) return '未知归属'
  if (ownership.kind === 'standalone') return '本仓独立单'
  if (ownership.kind === 'iteration-child') return `协调主单 ${ownership.parentKey ?? '未知'}`
  if (ownership.kind === 'planned-child') return `计划子单 ${ownership.parentKey ?? '未知'}`
  return '单仓工单'
}

/** Render concise owner-facing summary lines for same-repository active tickets. */
export function renderSameRepoActiveIssues(result) {
  if (!result || !Array.isArray(result.items)) return '同仓在办单查询无结果。'
  const s = result.summary ?? { total: result.items.length, unknownCount: 0, dirtyCount: 0, missingPlanCount: 0, unreadableWorktreeCount: 0, needsVerification: false }
  if (result.items.length === 0) {
    return `同仓其他在办单（${result.repoKey ?? '未知仓库'}）：无其他在办单。`
  }
  const lines = [
    `同仓其他在办单（${result.repoKey ?? '未知仓库'}，共 ${s.total} 单，未提交改动 ${s.dirtyCount}，待核实/未知 ${s.unknownCount}）：`,
  ]
  for (const item of result.items) {
    const scopeText = item.scope.state === 'declared'
      ? `修改范围：${item.scope.declared.join(', ')}`
      : '修改范围：未知（待核实）'
    const doNotText = item.scope.doNotModify?.length ? ` · 暂不改：${item.scope.doNotModify.join(', ')}` : ''
    const branchText = item.branch ? `分支：${item.branch}` : '分支：未登记'
    let changeText
    if (item.changes.readable) {
      const files = (item.changes.uncommitted ?? []).map(entry => entry.path)
      changeText = item.changes.dirty
        ? `未提交 ${item.changes.uncommittedCount} 项（${files.join(', ')}${item.changes.truncated ? '…' : ''}）`
        : '工作树干净'
    } else if (item.changes.state === 'not-started') {
      changeText = '尚未开工'
    } else {
      changeText = `实际改动：未知（${item.changes.reason ?? item.changes.state}，待核实）`
    }
    const verifyText = item.verification.needsVerification
      ? ` · ⚠️ 需核实：${item.verification.reasons.join('；')}（不推定独占或无冲突）`
      : ''
    lines.push(`- ${item.issueKey}（${ownershipLabel(item.ownership)}）· 目标：${item.goal ?? '未知'} · ${scopeText}${doNotText} · ${branchText} · ${changeText}${verifyText}`)
  }
  return lines.join('\n')
}
