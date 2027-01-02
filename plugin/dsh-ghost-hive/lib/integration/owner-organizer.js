// Owner-organized in-repository integration for a business ticket that is both a subordinate
// of an iteration and a repository-level summary of lower tickets. The current repository owner
// may organize integration only while the registered manager session is verifiably idle; every
// candidate still passes the full protected-merge chain (independent review, required checks,
// conflict trial, impact re-verification and remote receipt readback). Integration into the
// iteration branch never authorizes or performs formal delivery to the long-lived branch.

import { parseIssueReference } from '../github-issue.js'
import { mergeExecutionPr, IntegrationMergeError } from '../integration-merge.js'

export class OwnerIntegrationError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'OwnerIntegrationError'
    this.code = code
  }
}

const COMMIT_RE = /^[0-9a-f]{40,64}$/
const FATAL_MERGE_CODES = new Set([
  'MERGE_UNVERIFIED',
  'MERGE_STATE_UNKNOWN',
  'ITERATION_TIP_DIVERGED',
  'ITERATION_BRANCH_MISSING',
  'PRECHECK_STATE_CHANGED',
  'ACCOUNT_UNVERIFIED',
  'ACCOUNT_MISMATCH',
  'IDENTITY_CHAIN_MISMATCH',
  'TARGET_MISMATCH',
  'FORMAL_BRANCH_REFUSED',
  'WORKTREE_MISSING',
  'WORKTREE_UNVERIFIED',
  'MERGE_STORE_REQUIRED',
  'ITERATION_STORE_REQUIRED',
  'PR_STORE_REQUIRED',
  'MERGE_ADAPTER_REQUIRED',
])

function clip(text, limit = 700) {
  const value = String(text ?? '')
  return value.length <= limit ? value : `${value.slice(0, limit)}…`
}

function issueKeyOf(record) {
  return `${record.repoKey}#${record.number}`
}

function isDescendantOf(item, ancestorKey, itemsByKey) {
  let parentKey = item?.parentKey ?? null
  const seen = new Set()
  while (typeof parentKey === 'string' && parentKey !== '' && !seen.has(parentKey)) {
    if (parentKey === ancestorKey) return true
    seen.add(parentKey)
    parentKey = itemsByKey.get(parentKey)?.parentKey ?? null
  }
  return false
}

/**
 * Resolve the one authoritative iteration plan containing the named business summary.
 * The summary must be a subordinate planned summary item (not the root) with an active,
 * included scope; lower tickets are found only through recorded direct-parent lineage.
 */
export function resolveSummaryIntegrationScope({ space, summaryIntake, intakeStore }) {
  if (!space || typeof space.id !== 'string') throw new OwnerIntegrationError('SPACE_REQUIRED', '缺少空间，无法核对汇总工单。')
  if (!intakeStore || typeof intakeStore.listTakeovers !== 'function') throw new OwnerIntegrationError('INTAKE_STORE_REQUIRED', '缺少接管登记存储，无法核对汇总层级。')
  const records = intakeStore.listTakeovers().filter(record => record?.spaceId === space.id)
  const summary = typeof summaryIntake === 'string'
    ? records.find(record => issueKeyOf(record) === summaryIntake.trim() || record.id === summaryIntake.trim())
    : records.find(record => record?.repoKey === summaryIntake?.repoKey && record?.number === summaryIntake?.number)
  if (!summary) throw new OwnerIntegrationError('SUMMARY_NOT_FOUND', '业务汇总工单尚未被当前空间接管，不能组织集成。')
  const summaryKey = issueKeyOf(summary)
  const planRecord = records.find(record => record?.role === 'root' && Array.isArray(record?.plan?.items) && record.plan.items.some(item => item?.key === summaryKey))
  if (!planRecord) throw new OwnerIntegrationError('SUMMARY_PLAN_REQUIRED', `汇总工单 ${summaryKey} 不在任何受管迭代根计划中，不能按仓内汇总组织集成。`)
  const item = planRecord.plan.items.find(entry => entry?.key === summaryKey) ?? null
  if (!item) throw new OwnerIntegrationError('SUMMARY_PLAN_REQUIRED', `根计划缺少汇总工单 ${summaryKey}。`)
  if (item.role === 'root' || typeof item.parentKey !== 'string' || item.parentKey.trim() === '') {
    throw new OwnerIntegrationError('SUMMARY_NOT_SUBORDINATE', `工单 ${summaryKey} 不是上级受管工单的下级子单，不走负责人仓内汇总集成路径。`)
  }
  if (!(item.summary === true || item.role === 'summary') || summary.role !== 'summary' || typeof summary.parentKey !== 'string' || summary.parentKey.trim() === '') {
    throw new OwnerIntegrationError('SUMMARY_ROLE_REQUIRED', `工单 ${summaryKey} 不是仓内汇总单（计划角色 ${item.role ?? '未记录'}，接管角色 ${summary.role ?? '未记录'}），不能组织下级候选集成。`)
  }
  if (item.included !== true || item.cancelled === true || summary.scope?.state === 'cancelled') {
    throw new OwnerIntegrationError('SUMMARY_NOT_ACTIVE', `汇总工单 ${summaryKey} 已不在本轮有效范围，不能组织集成。`)
  }
  const items = planRecord.plan.items
  const itemsByKey = new Map(items.map(entry => [entry.key, entry]))
  const descendants = items.filter(entry => entry
    && entry.key !== summaryKey
    && isDescendantOf(entry, summaryKey, itemsByKey))
  const lowerLeaves = descendants.filter(entry => entry.role === 'child' && entry.summary !== true)
  return { records, summary, summaryKey, root: planRecord, item, itemsByKey, descendants, lowerLeaves }
}

function normalizeSelection({ requested, scope, repoKey }) {
  const active = scope.lowerLeaves.filter(entry => entry.repoKey === repoKey && entry.included === true && entry.cancelled !== true)
  if (requested === undefined || requested === null) return active
  if (!Array.isArray(requested)) throw new OwnerIntegrationError('CANDIDATES_INVALID', 'candidates 必须是工单引用数组。')
  if (requested.length === 0) return active
  const allLower = scope.lowerLeaves
  const selected = []
  const seen = new Set()
  for (const raw of requested) {
    const ref = parseIssueReference(String(raw ?? ''))
    const entry = allLower.find(item => item.key === ref.key && item.included === true && item.cancelled !== true)
    if (!entry) throw new OwnerIntegrationError('CANDIDATE_NOT_IN_SUMMARY', `工单 ${ref.key} 不是汇总工单 ${scope.summaryKey} 在本轮有效范围内的下级执行候选。`)
    if (entry.repoKey !== repoKey) throw new OwnerIntegrationError('OWNER_REPO_MISMATCH', `下级候选 ${ref.key} 属于其他仓库；当前负责人不能跨仓合入。`)
    if (seen.has(entry.key)) throw new OwnerIntegrationError('DUPLICATE_CANDIDATE', `候选 ${ref.key} 重复指定。`)
    seen.add(entry.key)
    selected.push(entry)
  }
  return selected
}

function previewIteration({ executionStore, reviewStore, prStore, iterationStore, item }) {
  try {
    const execution = executionStore.getByIssue(item.repoKey, item.number)
    if (!execution) return null
    const review = reviewStore.getByExecution(execution.id)
    const commit = review?.currentCandidate?.commit
    if (typeof commit !== 'string') return null
    const prRecord = prStore.findByExecutionCandidate(execution.id, commit)
    if (!prRecord?.iterationId) return null
    return iterationStore.getById(prRecord.iterationId) ?? null
  } catch {
    return null
  }
}

function mergeEntry({ item, result }) {
  const record = result.record
  const merge = record.merge ?? {}
  return {
    key: item.key,
    repoKey: item.repoKey,
    number: item.number,
    title: item.title ?? null,
    issueUrl: item.url ?? null,
    status: result.merged === true ? 'merged' : 'already-integrated',
    candidateCommit: record.candidateCommit,
    reviewId: record.reviewId,
    executionPrId: record.executionPrId,
    iterationId: record.iterationId,
    baseBranch: record.baseBranch,
    mergeId: record.id,
    mergeCommit: merge.commit ?? null,
    pr: record.pr ? { number: record.pr.number ?? null, url: record.pr.url ?? null } : null,
    receipt: {
      mergeId: record.id,
      mergeCommit: merge.commit ?? null,
      baseTipBefore: merge.baseTipBefore ?? null,
      baseTipAfter: merge.baseTipAfter ?? null,
      mergedAt: merge.mergedAt ?? null,
      readBackAt: merge.readBackAt ?? null,
      readBackVerified: true,
    },
    checks: record.checks ? {
      rerun: record.checks.rerun ?? [],
      reused: record.checks.reused ?? [],
      affectedBy: record.checks.affectedBy ?? [],
      relatedBy: record.checks.relatedBy ?? [],
      affectedFiles: record.checks.affectedFiles ?? [],
    } : { rerun: [], reused: [], affectedBy: [], relatedBy: [], affectedFiles: [] },
  }
}

/**
 * Organize, in one batch, the eligible lower candidates of a business summary ticket into
 * this round's registered repository integration branch. The already-authorized current
 * owner is the only caller accepted. Each attempt reuses the complete protected merge
 * chain; refused candidates never write a merge and later candidates see the freshly
 * advanced tip, trial-merge conflict checks and only affected re-verification.
 */
export async function organizeOwnerIntegration({
  space,
  summaryIntake,
  candidates = undefined,
  authority,
  intakeStore,
  executionStore,
  reviewStore,
  iterationStore,
  prStore,
  mergeStore,
  mergeAdapter,
  mergeCandidate = mergeExecutionPr,
  conflictStore = null,
  reworkStore = null,
  evidenceGate = null,
  resolveTestCommand = null,
  arrangementStore = null,
  worktreeStore = null,
  workRecordStore = null,
  listSpaces = null,
  runIsolatedTest = undefined,
  exec,
  env = process.env,
  signal = undefined,
  now = () => new Date().toISOString(),
}) {
  if (!authority || authority.kind !== 'repo-owner' || typeof authority.ownerSessionId !== 'string' || authority.ownerSessionId === '') {
    throw new OwnerIntegrationError('OWNER_AUTHORITY_REQUIRED', '负责人组织集成必须先由 Hive 核实当前负责人身份、权限与主管空闲状态。')
  }
  const repoKey = authority.repoKey
  if (!repoKey) throw new OwnerIntegrationError('OWNER_AUTHORITY_REQUIRED', '负责人授权缺少受控仓库身份。')
  if (authority.repo && authority.repo.owner?.sessionId !== authority.ownerSessionId) {
    throw new OwnerIntegrationError('OWNER_AUTHORITY_STALE', '负责人授权与当前仓库负责人登记不一致，拒绝组织集成。')
  }
  const scope = resolveSummaryIntegrationScope({ space, summaryIntake, intakeStore })
  if (scope.summary.repoKey !== repoKey) {
    throw new OwnerIntegrationError('OWNER_REPO_MISMATCH', `汇总工单 ${scope.summaryKey} 属于 ${scope.summary.repoKey}，当前负责人只负责 ${repoKey}；拒绝跨仓组织仓内集成。`)
  }
  const selected = normalizeSelection({ requested: candidates, scope, repoKey })
  const preview = selected.length > 0 ? previewIteration({ executionStore, reviewStore, prStore, iterationStore, item: selected[0] }) : null
  const report = {
    kind: 'owner-repo-integration',
    version: 1,
    summary: {
      key: scope.summaryKey,
      repoKey: scope.summary.repoKey,
      number: scope.summary.number,
      title: scope.item.title ?? scope.summary.title ?? null,
      parentKey: scope.item.parentKey,
    },
    authority: {
      kind: authority.kind,
      ownerId: authority.ownerId ?? null,
      ownerSessionId: authority.ownerSessionId,
      role: authority.ownerRole ?? 'repo-owner',
      repoKey,
      managerSessionId: authority.managerSessionId ?? null,
      managerState: authority.managerState ?? 'unknown',
      verifiedAt: authority.verifiedAt ?? null,
    },
    branch: {
      reused: true,
      iterationId: preview?.id ?? null,
      name: preview?.branch ?? null,
      tipBefore: preview?.integrationCommit ?? null,
      tipAfter: preview?.integrationCommit ?? null,
    },
    selected: selected.map(item => item.key),
    integrated: [],
    refused: [],
    notAttempted: [],
    stopped: null,
    formalDelivery: {
      required: true,
      authorized: false,
      completed: false,
      note: '集成只进入本轮临时集成分支并汇报；不替代原单要求的正式交付，也不授予合入长期开发分支的许可。',
    },
    startedAt: now(),
    generatedAt: null,
  }
  const recordsByKey = new Map(scope.records.map(record => [issueKeyOf(record), record]))
  let iterationId = preview?.id ?? null
  for (const item of selected) {
    if (report.stopped !== null) {
      report.notAttempted.push({ key: item.key, status: 'not-attempted', reason: `前序候选 ${report.stopped.key} 导致集成状态需停止核对：${report.stopped.code}` })
      continue
    }
    const intake = recordsByKey.get(item.key) ?? null
    if (!intake || intake.role !== 'child' || intake.scope?.state === 'cancelled') {
      report.refused.push({ key: item.key, repoKey: item.repoKey, number: item.number, status: 'refused', code: 'CANDIDATE_INTAKE_UNAVAILABLE', message: '下级候选缺少有效的受管执行接管记录；未合入。', merged: false })
      continue
    }
    try {
      const result = await mergeCandidate({
        space, intake, executionStore, reviewStore, iterationStore, prStore, mergeStore,
        mergeAdapter, conflictStore, actorSessionId: authority.ownerSessionId,
        reworkStore, evidenceGate, resolveTestCommand,
        arrangementStore, intakeStore, worktreeStore, workRecordStore, listSpaces,
        ...(runIsolatedTest ? { runIsolatedTest } : {}),
        exec, env, signal,
      })
      if (!result || result.settled !== true || result.record?.status !== 'merged' || !COMMIT_RE.test(result.record?.merge?.commit ?? '')) {
        throw new IntegrationMergeError('MERGE_UNVERIFIED', '受保护合入未返回经读回核实的合并提交；保持待核实，不计入已合入。')
      }
      const entry = mergeEntry({ item, result })
      report.integrated.push(entry)
      iterationId = result.record.iterationId ?? iterationId
    } catch (error) {
      const code = error instanceof IntegrationMergeError || error instanceof OwnerIntegrationError ? error.code : (typeof error?.code === 'string' ? error.code : 'UNKNOWN')
      const message = clip(error?.message ?? error)
      report.refused.push({ key: item.key, repoKey: item.repoKey, number: item.number, title: item.title ?? null, status: 'refused', code, message, merged: false, ...(error?.details ? { details: error.details } : {}) })
      if (FATAL_MERGE_CODES.has(code)) {
        report.stopped = { key: item.key, code, message }
      }
    }
  }
  if (iterationId) {
    const iteration = iterationStore.getById(iterationId)
    if (iteration) {
      report.branch.iterationId = iteration.id
      report.branch.name = iteration.branch
      report.branch.reused = true
      report.branch.tipAfter = iteration.integrationCommit
      if (report.branch.tipBefore === null) {
        report.branch.tipBefore = report.integrated[0]?.receipt?.baseTipBefore ?? iteration.baseCommit
      }
    }
  } else if (report.integrated.length > 0) {
    const first = report.integrated[0]
    report.branch.iterationId = report.integrated[0].iterationId ?? null
    report.branch.name = report.integrated[0].baseBranch ?? null
  }
  report.generatedAt = now()
  return report
}
