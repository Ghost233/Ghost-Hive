// Ghost Hive task-detail derivation (T43a / Q43,70-71).
//
// Pure, read-only projection like the board: the detail NEVER persists and never
// calls GitHub or a model. Every field comes from registered evidence: the intake
// record (requirement excerpt, saved plan, activity flow, queue state), the
// execution record (branch, worktree, session lineage), the native session list
// (child sessions under the current execution session) and the live native agent
// registry (running status, resolved model). Entries that have no connected source
// report null/未接入 — never a fabricated result. Full repoKey#number identity keeps
// same-number issues across repositories apart everywhere (parent, children,
// consult target); issue relations are additionally restricted to the record's own
// trusted space.
import { allSpaceRepos, repositoryKey } from './multi-repo.js'
import { extractAcceptanceChecklist } from './acceptance-list.js'
import { deriveIssueEvents } from './events.js'
import { isMainIssueRoot, summarizeCoordinationSession } from './coordination/main-issue-session.js'
import { HISTORY_RETENTION_MS, filterHistoryEvents } from './retention.js'

const ROLE_PRIORITY = { manager: 0, execution: 1, participant: 2, 'native-child': 3, parent: 4, child: 5 }

function fullKey(record) { return `${record.repoKey}#${record.number}` }

function nonEmptyText(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

/** Only allow http(s) links in UI anchors; never pass javascript:/data:/custom schemes through. */
export function safeHttpUrl(value) {
  const text = nonEmptyText(value)
  if (!text) return null
  try {
    const parsed = new URL(text)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.href
  } catch {
    return null
  }
}

export const COUNT_BASIS = Object.freeze({
  occupancy: '仅统计仍持有执行席位的受管工单，不代表已完成或已合入数量。',
  activeMembers: '仅统计已登记且实时运行中的执行/正式参与会话（按会话 ID 去重），临时协助不计入独立会话。',
  progress: '仅统计接管保存的执行计划就绪项 / 纳入项（绝对数量），不代表业务验收或交付完成度。',
  checklist: '仅统计接管保存的正文验收清单勾选项（文档声明），不代表业务完成度。',
  completedToday: '仅统计今日确有关闭时间证据且状态为 CLOSED 的工单，席位释放不计入。',
  participation: '正式参与会话与临时协助分开统计；dispatch-unknown 不计为运行中。',
  tests: '仅统计本轮审查登记的退出码为 0 的测试条目 / 本轮测试条目总数。',
})

export function executionForSpace(executions, spaceId, issueKey) {
  const scopedSpaceId = nonEmptyText(spaceId)
  const key = nonEmptyText(issueKey)
  if (!Array.isArray(executions) || scopedSpaceId === null || key === null) return null
  return executions.find(item => item?.issueKey === key && item?.spaceId === scopedSpaceId) ?? null
}

// 流水与收件箱（T45）共用同一条事件推导：从事件定位到本详情后，这里反查到的
// 是同 id、同字段的同一事件（含执行席位/原生回执），不是第二套记录。
function flowOf(record, execution, nowMs, retentionMs) {
  return filterHistoryEvents(deriveIssueEvents(record, execution), nowMs, retentionMs).map(event => ({
    id: event.id,
    type: event.type,
    at: event.at,
    lane: event.lane,
    sessionId: event.sessionId,
    model: event.model ?? null,
    recheck: event.recheck ?? null,
  }))
}

function requirementOf(record) {
  if (typeof record?.bodyExcerpt !== 'string' || record.bodyExcerpt.trim() === '') return null
  return { excerpt: record.bodyExcerpt, truncated: record.bodyTruncated === true }
}

// 验收清单：正文（或接管时保存的正文摘录）里明确声明的勾选项；勾选状态只是
// 接管时的记录，截断时如实标明清单可能不完整。与执行计划完全分离。
function checklistOf(requirement) {
  if (!requirement) return null
  const items = extractAcceptanceChecklist(requirement.excerpt)
  if (items.length === 0) return null
  return { items, truncated: requirement.truncated }
}

// 验收清单：正文（或接管时保存的正文摘录）里明确声明的勾选项；勾选状态只是
// 文档声明记录，截断时如实标明清单可能不完整，绝不代表业务完成度。
export function checklistSummaryOf(requirement) {
  if (!requirement) return null
  const items = extractAcceptanceChecklist(requirement.excerpt)
  if (items.length === 0) return null
  const checkedCount = items.filter(item => item.checked === true).length
  return {
    items,
    truncated: requirement.truncated === true,
    checkedCount,
    totalCount: items.length,
    source: 'document-declaration',
    representsCompletion: false,
  }
}

export function workRecordsForIssue(workRecords, spaceId, issueKey) {
  const scopedSpaceId = nonEmptyText(spaceId)
  const key = nonEmptyText(issueKey)
  if (!Array.isArray(workRecords) || scopedSpaceId === null || key === null) return []
  return workRecords
    .filter(item => item && item.spaceId === scopedSpaceId && item.issueKey === key)
    .map(item => {
      const kind = nonEmptyText(item.kind)
      const node = nonEmptyText(item.node)
      const status = nonEmptyText(item.status) ?? 'unknown'
      const isPlan = kind === 'plan' || node === 'plan'
      const baselineCommentUrl = isPlan ? safeHttpUrl(item.baseline?.comment?.url) : null
      const receiptUrl = safeHttpUrl(item.receipt?.url)
      const planCommentUrl = isPlan
        ? (baselineCommentUrl ?? (status === 'verified' ? receiptUrl : null))
        : null
      return {
        workKey: nonEmptyText(item.workKey),
        kind,
        node,
        isPlan,
        status,
        title: nonEmptyText(item.title),
        summary: nonEmptyText(item.summary),
        reason: nonEmptyText(item.reason),
        nextSteps: Array.isArray(item.nextSteps) ? item.nextSteps.filter(s => nonEmptyText(s)) : [],
        blockers: Array.isArray(item.blockers) ? item.blockers.filter(s => nonEmptyText(s)) : [],
        evidence: Array.isArray(item.evidence)
          ? item.evidence.map(ev => ({ label: nonEmptyText(ev?.label) ?? '证据', url: safeHttpUrl(ev?.url) })).filter(ev => ev.url !== null)
          : [],
        baselineCommentUrl,
        receiptUrl,
        planCommentUrl,
        updatedAt: nonEmptyText(item.updatedAt) ?? nonEmptyText(item.createdAt),
      }
    })
    .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
}

export function summarizeParticipation(entry, { spaceId, issueKey, execution = null, sessionStates = null } = {}) {
  if (!entry || typeof entry !== 'object') return null
  if (entry.spaceId !== spaceId || entry.issueKey !== issueKey) return null
  const live = sessionStates instanceof Map
  const active = (Array.isArray(entry.assignments) ? entry.assignments : []).filter(a => a && a.status !== 'cancelled')
  const missingSet = new Set()
  const activeLiveIds = new Set()
  let formalTotal = 0
  let temporaryHelpers = 0
  let reported = 0
  let dispatchUnknown = 0
  let dispatchFailed = 0
  const assignments = active.map(a => {
    const kind = a.kind === 'temporary_helper' ? 'temporary_helper' : 'participant'
    const sessionId = kind === 'participant' ? nonEmptyText(a.sessionId) : null
    const state = live && sessionId ? (sessionStates.get(sessionId) ?? null) : null
    const stepIds = Array.isArray(a.stepIds) ? a.stepIds.filter(s => nonEmptyText(s)) : []
    const reportedById = new Map((Array.isArray(a.lastReport?.steps) ? a.lastReport.steps : []).map(s => [s?.id, s?.status ?? null]))
    const missingStepIds = stepIds.filter(stepId => !reportedById.has(stepId))
    for (const stepId of missingStepIds) missingSet.add(stepId)
    if (kind === 'participant') {
      formalTotal += 1
      if (a.status === 'reported') reported += 1
      if (a.status === 'dispatch-unknown') dispatchUnknown += 1
      if (a.status === 'dispatch-failed') dispatchFailed += 1
      if (live && sessionId && state !== null && state.status !== 'idle') activeLiveIds.add(sessionId)
    } else {
      temporaryHelpers += 1
    }
    return {
      assignmentId: nonEmptyText(a.assignmentId),
      kind,
      sessionId,
      label: nonEmptyText(a.label) ?? (kind === 'temporary_helper' ? '临时协助' : '参与会话'),
      stepIds,
      apps: Array.isArray(a.apps) ? a.apps.filter(s => nonEmptyText(s)) : [],
      contextMode: nonEmptyText(a.contextMode) ?? 'isolated',
      continuityReason: nonEmptyText(a.continuityReason),
      status: nonEmptyText(a.status) ?? 'unknown',
      deliveryStatus: nonEmptyText(a.delivery?.status),
      sessionStatus: state?.status ?? null,
      model: state?.model ?? null,
      summary: nonEmptyText(a.lastReport?.summary),
      commentUrl: safeHttpUrl(a.lastReport?.commentUrl),
      commentDigest: nonEmptyText(a.lastReport?.commentDigest),
      reportedAt: nonEmptyText(a.lastReport?.reportedAt),
      missingStepIds,
    }
  })
  const liveExecId = nonEmptyText(execution?.sessionId)
  const savedExecId = nonEmptyText(entry.primaryExecutorSessionId)
  const missingStepIds = [...missingSet]
  return {
    primaryExecutor: {
      sessionId: liveExecId ?? savedExecId,
      transferred: false,
      changedSinceAssignment: Boolean(savedExecId && liveExecId && savedExecId !== liveExecId),
    },
    formalTotal,
    temporaryHelpers,
    reported,
    dispatchUnknown,
    dispatchFailed,
    activeLive: live ? activeLiveIds.size : null,
    missingStepIds,
    allAssignedStepsReported: active.length > 0 && missingStepIds.length === 0,
    assignments,
    // Alias for compact board views that read formal participant entries.
    participants: assignments.filter(a => a.kind === 'participant'),
  }
}

export function nextStepsOf({ workRecords = [], participation = null, blockers = null, review = null } = {}) {
  const items = []
  const seen = new Set()
  const add = (text, source, detail = null) => {
    const clean = nonEmptyText(text)
    if (!clean) return
    const key = `${source}:${clean}`
    if (seen.has(key)) return
    seen.add(key)
    items.push({ text: clean, source, detail: nonEmptyText(detail) })
  }
  for (const wr of workRecords) {
    for (const step of wr.nextSteps ?? []) add(step, 'work-record', wr.workKey)
  }
  if (participation && Array.isArray(participation.missingStepIds) && participation.missingStepIds.length > 0) {
    add(`等待参与分工回报步骤：${participation.missingStepIds.join('、')}`, 'participation', null)
  }
  if (review && review.verdict && review.verdict !== 'pass' && review.verdict !== 'passed') {
    add(`审查结论为 ${review.verdict}，需按发现项处理并提交复审`, 'review', review.id ?? null)
  }
  for (const blocker of blockers?.items ?? []) {
    add(`解除阻塞：${blocker.text}`, 'blocker', blocker.kind ?? null)
  }
  return items
}

function originalPlanOf(record, participation, workRecords) {
  const wrPlanUrl = workRecords.find(wr => wr.isPlan === true && wr.planCommentUrl)?.planCommentUrl ?? null
  const partCommentUrl = participation?.assignments
    ?.filter(a => a.kind === 'participant' && a.status === 'reported' && a.commentUrl && a.commentDigest)
    .sort((a, b) => String(b.reportedAt ?? '').localeCompare(String(a.reportedAt ?? '')))[0]?.commentUrl ?? null
  return {
    issueUrl: safeHttpUrl(record?.url),
    commentUrl: wrPlanUrl ?? partCommentUrl ?? null,
    source: 'saved-plan-snapshot',
    representsCompletion: false,
  }
}

// 执行计划：父单展开保存的纳入范围与可开工状态，绝对口径，不推算百分比。
function planOf(record, participation, workRecords) {
  const originalPlan = originalPlanOf(record, participation, workRecords)
  const plan = record?.plan
  if (!plan || !Array.isArray(plan.items)) return null
  return {
    generatedAt: typeof plan.generatedAt === 'string' ? plan.generatedAt : null,
    scope: plan.scope ?? null,
    truncated: plan.truncated === true,
    originalPlan,
    items: plan.items.map(item => ({
      key: item.key ?? null,
      repoKey: item.repoKey ?? null,
      number: item.number ?? null,
      title: item.title ?? null,
      role: item.role ?? null,
      included: item.included === true,
      executableScope: item.executableScope ?? null,
      reason: item.reason ?? null,
      readyToStart: item.readiness?.readyToStart ?? null,
      blockers: Array.isArray(item.missing) ? item.missing.filter(entry => typeof entry === 'string') : [],
      dependencies: Array.isArray(item.dependencies) ? item.dependencies.filter(entry => typeof entry === 'string') : [],
      dependenciesMissing: Array.isArray(item.dependenciesMissing) ? item.dependenciesMissing.filter(entry => typeof entry === 'string') : [],
    })),
  }
}

// 阻塞只用已登记状态分类：暂停（hold）/ 依赖（登记了前置的项）/ 缺口（gap）/ 其他
// 已登记阻塞。体检或详情不会重新查询依赖，因此「无已知阻塞」只对确有登记证据
// 且为空的工单成立；没有任何阻塞证据时如实显示未知。
function blockersOf(record, plan) {
  const items = []
  const add = (text, kind) => {
    if (typeof text !== 'string' || text.trim() === '') return
    if (items.some(entry => entry.text === text)) return
    items.push({ text, kind })
  }
  if (typeof record?.queue?.hold === 'string' && record.queue.hold.trim() !== '') add(`已暂缓：${record.queue.hold}`, 'hold')
  for (const blocker of (Array.isArray(record?.queue?.blockers) ? record.queue.blockers : [])) add(blocker, 'blocker')
  for (const item of plan?.items ?? []) {
    if (item.role === 'gap') {
      for (const missing of item.blockers) add(missing, 'gap')
      continue
    }
    if (!item.included) continue
    const kind = item.dependencies.length > 0 || item.dependenciesMissing.length > 0 ? 'dependency' : 'blocker'
    for (const missing of item.blockers) add(missing, kind)
  }
  const hasEvidence = Boolean(record?.queue) || plan !== null
  return { hasEvidence, items }
}

function workspaceOf(execution) {
  if (!execution) return null
  const lineage = Array.isArray(execution.sessions) ? execution.sessions : []
  const latest = lineage.at(-1) ?? null
  return {
    branch: typeof execution.branch === 'string' ? execution.branch : null,
    worktreePath: typeof execution.worktreePath === 'string' ? execution.worktreePath : null,
    baseCommit: typeof execution.baseCommit === 'string' ? execution.baseCommit : null,
    workspaceId: latest?.workspaceId ?? null,
    sessionId: typeof execution.sessionId === 'string' ? execution.sessionId : null,
  }
}

function collaboratorsOf({ record, intakes, execution, sessionStates, nativeChildren, participation }) {
  const live = sessionStates instanceof Map
  const entries = []
  const seen = new Set()
  const push = (entry) => {
    if (!entry || typeof entry.sessionId !== 'string' || entry.sessionId === '') return
    const state = live ? sessionStates.get(entry.sessionId) ?? null : null
    const existing = seen.has(entry.sessionId) ? entries.find(item => item.sessionId === entry.sessionId) : null
    if (existing) {
      // 同一原生会话可身兼多职（单仓空间里父单与子单共享总管主会话）：合并角色，不重复列行。
      if (!existing.roles.includes(entry.role)) existing.roles.push(entry.role)
      existing.roles.sort((a, b) => (ROLE_PRIORITY[a] ?? 9) - (ROLE_PRIORITY[b] ?? 9))
      if (!existing.issueKey && entry.issueKey) { existing.issueKey = entry.issueKey; existing.issueTitle = entry.issueTitle ?? null }
      if (!existing.label && entry.label) existing.label = entry.label
      return
    }
    seen.add(entry.sessionId)
    entries.push({ ...entry, roles: [entry.role], status: state?.status ?? null, model: state?.model ?? null })
  }
  // 总管主会话：接管时登记的空间主会话（业务单可能只有接管会话）。
  push({ sessionId: record?.mainSessionId ?? record?.takeover?.sessionId ?? null, role: 'manager' })
  if (execution) {
    const lineage = Array.isArray(execution.sessions) ? execution.sessions : []
    for (const entry of lineage) {
      push({
        sessionId: entry?.sessionId ?? null,
        role: 'execution',
        openedAt: entry?.openedAt ?? null,
        reason: entry?.reason ?? null,
        replaces: entry?.replaces ?? null,
        current: entry?.sessionId != null && entry.sessionId === execution.sessionId,
      })
    }
    if (typeof execution.sessionId === 'string' && !lineage.some(entry => entry?.sessionId === execution.sessionId)) {
      push({ sessionId: execution.sessionId, role: 'execution', current: true })
    }
  }
  // 正式参与会话（#258）：仅纳入 kind === 'participant' 且有真实 sessionId 的成员；
  // 临时协助不作为独立会话混入，由 participation 分区单列说明。
  for (const part of participation?.participants ?? []) {
    push({
      sessionId: part.sessionId,
      role: 'participant',
      label: part.label,
      stepIds: part.stepIds,
    })
  }
  // 原生属下子会话：只展示明确挂在当前执行会话下的真实成员（sessionController.list
  // 的 parentSessionId 归属），不跨工单、不把共享总管当成子会话。
  for (const child of nativeChildren ?? []) {
    push({ sessionId: child?.sessionId ?? null, role: 'native-child', running: child?.running ?? null, origin: child?.origin ?? null })
  }
  // 真实谱系：只读登记里既有的父子工单主会话，完整仓库键区分同号跨仓，且限定本
  // 空间；其他空间里同键旧记录的归属不由此处推断。
  const key = fullKey(record)
  const sameSpace = intakes.filter(item => item.spaceId === record.spaceId)
  const parent = sameSpace.find(item => fullKey(item) === record?.parentKey) ?? null
  if (parent) {
    push({
      sessionId: parent.mainSessionId ?? parent.takeover?.sessionId ?? null,
      role: 'parent',
      issueKey: fullKey(parent),
      issueTitle: parent.title ?? null,
    })
  }
  for (const child of sameSpace) {
    if (child.parentKey !== key) continue
    push({
      sessionId: child.mainSessionId ?? child.takeover?.sessionId ?? null,
      role: 'child',
      issueKey: fullKey(child),
      issueTitle: child.title ?? null,
    })
  }
  entries.sort((a, b) => (ROLE_PRIORITY[a.roles[0]] ?? 9) - (ROLE_PRIORITY[b.roles[0]] ?? 9))
  return { live, entries }
}

// 排队信息：人工优先级来自持久台账，名次与原因由调用方用与看板、队列工具完全相
// 同的纯排序派生；未进入队列的工单如实报告未入队（依赖未满足/未就绪/已暂缓），
// 绝不因展示而伪造名次。
function queueOf(record, queueEntry) {
  const queue = record?.queue ?? null
  const manualPriority = typeof queue?.manualPriority === 'number' && Number.isFinite(queue.manualPriority)
    ? queue.manualPriority
    : 0
  return {
    manualPriority,
    ready: queue?.ready === true,
    readyAt: queue?.readyAt ?? null,
    hold: queue?.hold ?? null,
    rank: queueEntry?.rank ?? null,
    partition: queueEntry?.partition ?? null,
    reason: queueEntry?.reason ?? null,
    dispatchReason: queueEntry?.dispatchReason ?? null,
  }
}

function relationOf(record) {
  return {
    key: fullKey(record),
    repoKey: record.repoKey,
    number: record.number,
    title: record.title ?? null,
    url: record.url ?? null,
  }
}

function consultOf(spaces, record) {
  const space = spaces.find(item => item.id === record.spaceId) ?? null
  if (!space) return null
  const repo = allSpaceRepos(space).find(item => repositoryKey(item) === record.repoKey) ?? null
  if (!repo) return null
  return {
    spaceId: space.id,
    spaceName: space.name,
    repoKey: record.repoKey,
    displayName: repo.displayName ?? repo.repoName ?? record.repo,
    workspaceId: repo.workspaceId ?? null,
    workspacePath: repo.workspacePath ?? null,
    ownerId: repo.owner?.id ?? null,
    ownerSessionId: repo.owner?.sessionId ?? null,
  }
}

/**
 * Build one managed issue's detail from connected evidence only. Returns null when
 * the issue has no intake record; individual sections stay null/未接入 instead of
 * inventing results.
 */
const shortSha = value => (typeof value === 'string' && value.length > 12 ? value.slice(0, 12) : (value ?? null))

function mainIdentityFor(record) {
  if (typeof record?.parentKey === 'string') {
    const hash = record.parentKey.lastIndexOf('#')
    if (hash > 0) return { mainKey: record.parentKey.slice(0, hash), mainNumber: Number(record.parentKey.slice(hash + 1)) }
  }
  return { mainKey: record.repoKey, mainNumber: record.number }
}

/**
 * Connect execution PR, independent review (with real test commands), protected
 * integration merge, final PR and per-repo main delivery from exact store records
 * belonging to this space, issue and main issue. Never fabricates and never splices
 * another main issue or another repository's records.
 */
function deliveryProjectionOf({ record, key, executionPrs = [], reviews = [], integrationMerges = [], finalCandidates = [], mainDeliveries = [] }) {
  const sameSpaceIssue = item => item?.spaceId === record.spaceId && item?.issueKey === key
  const prCandidateOf = item => item?.verification?.headSha ?? item?.candidateCommit ?? null
  const merge = integrationMerges.filter(item => sameSpaceIssue(item) && (item.status === 'merged' || item.merge)).at(-1) ?? null

  // Explicit IDs recorded on the integration merge are authoritative: if the referenced PR/review row
  // is missing, return null instead of splicing another round's row of the same issue.
  let prRow = null
  if (merge?.executionPrId) {
    const explicit = executionPrs.find(item => item.id === merge.executionPrId && sameSpaceIssue(item)) ?? null
    if (explicit && (!merge.candidateCommit || prCandidateOf(explicit) === merge.candidateCommit) && (!merge.reviewId || !explicit.reviewId || explicit.reviewId === merge.reviewId)) {
      prRow = explicit
    }
  } else if (merge) {
    prRow = executionPrs.filter(item => sameSpaceIssue(item) && item.status === 'created' && (!merge.candidateCommit || prCandidateOf(item) === merge.candidateCommit)).at(-1) ?? null
  } else {
    // Unmerged/standalone task: still show its own registered execution PR and review evidence.
    prRow = executionPrs.filter(item => sameSpaceIssue(item) && item.status === 'created').at(-1) ?? null
  }

  let review = null
  if (merge?.reviewId) {
    review = reviews.find(item => item.id === merge.reviewId && sameSpaceIssue(item)) ?? null
  } else if (prRow?.reviewId) {
    review = reviews.find(item => item.id === prRow.reviewId && sameSpaceIssue(item)) ?? null
  } else {
    review = reviews.filter(item => sameSpaceIssue(item) && (!merge?.candidateCommit || item.currentCandidate?.commit === merge.candidateCommit)).at(-1) ?? null
  }

  const lastRound = Array.isArray(review?.rounds) && review.rounds.length > 0 ? review.rounds.at(-1) : null
  const tests = Array.isArray(lastRound?.tests) ? lastRound.tests.map(item => ({ command: item.command ?? null, exitCode: item.exitCode ?? null, summary: item.summary ?? null })) : []
  const testsPassed = tests.filter(item => item.exitCode === 0).length
  const verdict = lastRound?.verdict ?? (review?.status === 'passed' ? 'pass' : review?.status ?? null)
  const verdictPass = verdict === 'pass' || verdict === 'passed'
  const reviewedCommit = review?.currentCandidate?.commit ?? lastRound?.candidateCommit ?? null

  const { mainKey, mainNumber } = mainIdentityFor(record)
  const ownVersions = [...new Set([merge?.candidateCommit, prRow?.candidateCommit, prRow?.verification?.headSha].filter(Boolean))]
  // A prepared final PR candidate on the same main/repo is only linked to THIS child task when its
  // sources explicitly contain this issue at the candidate version of this task's chain.
  const candidate = (merge || prRow) ? (finalCandidates.filter(item =>
    item.spaceId === record.spaceId && item.repoKey === record.repoKey &&
    item.mainKey === mainKey && Number(item.mainNumber) === mainNumber && item.status === 'prepared' &&
    Array.isArray(item.sources) && item.sources.some(source => source?.issueKey === key && ownVersions.includes(source?.candidateCommit))
  ).at(-1) ?? null) : null
  const mainDelivery = candidate ? (mainDeliveries.filter(item =>
    item.spaceId === record.spaceId && item.repoKey === record.repoKey &&
    (item.mainKey === mainKey || item.mainIssueKey === mainKey + '#' + mainNumber) &&
    Number(item.mainNumber ?? item.mainIssueNumber) === mainNumber &&
    (!item.approval?.candidateCommit || item.approval.candidateCommit === candidate.headCommit)
  ).at(-1) ?? null) : null

  const prNumber = prRow?.verification?.number ?? prRow?.pr?.number ?? null
  const mergeCommit = merge?.merge?.commit ?? merge?.mergeCommit ?? null
  const testsText = !review ? null : (tests.length === 0
    ? (verdictPass ? '审查通过（verdict=' + verdict + '），但本轮无测试条目记录' : '审查未通过（verdict=' + (verdict ?? '未知') + '），本轮无测试条目记录')
    : (testsPassed === tests.length ? testsPassed + '/' + tests.length + ' 测试通过' : '测试未全通过：' + testsPassed + '/' + tests.length + ' 退出码为 0') + ' · 审查结论 ' + (verdict ?? '未知') + ' · ' + String(tests[0]?.command ?? '').slice(0, 80))
  const deliveryStr = {
    pr: prRow ? '执行 PR #' + (prNumber ?? '?') + ' · ' + (prRow.status ?? '?') + ' · 候选 ' + shortSha(prRow.candidateCommit) + (candidate?.pr ? '；最终 PR #' + candidate.pr.number : '') : null,
    tests: testsText,
    review: review ? '审查 ' + (review.status ?? '?') + ' · verdict=' + (verdict ?? '?') + ' · 轮次 ' + (lastRound?.round ?? '?') + ' · 候选 ' + shortSha(reviewedCommit) + ' · ' + review.id : null,
  }

  // External/manual close evidence must match THIS issue's own target, never targets[0] of another issue.
  const extReview = record.externalReview ?? null
  const extBelongsHere = extReview && (!extReview.requestedKey || extReview.requestedKey === key)
  const targets = Array.isArray(extReview?.targets) ? extReview.targets : []
  const externalTarget = targets.length === 0 ? null : (
    targets.find(target => target?.key === key)
    ?? targets.find(target => target?.repoKey === record.repoKey && Number(target?.number) === Number(record.number))
    ?? null
  )
  return {
    summary: deliveryStr,
    evidence: {
      executionPr: prRow ? { id: prRow.id, number: prNumber, url: prRow.verification?.url ?? prRow.pr?.url ?? null, status: prRow.status, branch: prRow.branch, baseBranch: prRow.baseBranch, candidateCommit: prRow.candidateCommit, verificationHeadSha: prRow.verification?.headSha ?? null, iterationId: prRow.iterationId, reviewId: prRow.reviewId } : null,
      review: review ? { id: review.id, status: review.status, verdict, currentCandidate: review.currentCandidate?.commit ?? null, mergeAuthorized: review.mergeAuthorized ?? null, roundsCount: Array.isArray(review.rounds) ? review.rounds.length : 0, findingsCount: Array.isArray(lastRound?.findings) ? lastRound.findings.length : 0, lastRound: lastRound ? { round: lastRound.round, verdict: lastRound.verdict, candidateCommit: lastRound.candidateCommit, tests, findingsCount: Array.isArray(lastRound.findings) ? lastRound.findings.length : 0 } : null } : null,
      integration: merge ? { id: merge.id, status: merge.status, branch: merge.branch ?? null, candidateCommit: merge.candidateCommit ?? null, mergeCommit, iterationId: merge.iterationId ?? null, reviewId: merge.reviewId ?? null, executionPrId: merge.executionPrId ?? null } : null,
      finalPr: candidate ? { id: candidate.id, status: candidate.status, complete: candidate.complete ?? null, number: candidate.pr?.number ?? null, url: candidate.pr?.url ?? null, headCommit: candidate.headCommit, headBranch: candidate.headBranch, targetBranch: candidate.targetBranch, iterationId: candidate.iterationId, integrationBranch: candidate.integrationBranch, sourceIssueKeys: Array.isArray(candidate.sources) ? candidate.sources.map(item => item.issueKey) : [], sourceCandidateCommits: Array.isArray(candidate.sources) ? candidate.sources.map(item => item.candidateCommit) : [] } : null,
      mainDelivery: mainDelivery ? { id: mainDelivery.id, status: mainDelivery.status, targetBranch: mainDelivery.approval?.targetBranch ?? mainDelivery.targetBranch ?? null, approvedCandidateCommit: mainDelivery.approval?.candidateCommit ?? mainDelivery.candidateCommit ?? null, headBefore: mainDelivery.delivery?.headBefore ?? null, headAfter: mainDelivery.delivery?.headAfter ?? null, mergeAuthorized: mainDelivery.mergeAuthorized ?? null } : null,
      closeAttribution: extBelongsHere ? {
        decision: extReview.decision ?? null,
        hiveCloseAcknowledged: extReview.hiveCloseAcknowledged ?? null,
        source: externalTarget?.close?.source ?? null,
        eventId: externalTarget?.close?.eventId ?? null,
        receiptId: externalTarget?.close?.receiptId ?? null,
        summary: externalTarget?.close?.summary ?? null,
      } : null,
    },
  }
}

function runtimeStateOf(record, execution, sessionStates) {
  const seat = execution?.seats?.at(-1) ?? null
  const live = sessionStates instanceof Map
  const execSessionId = nonEmptyText(execution?.sessionId)
  const state = live && execSessionId ? (sessionStates.get(execSessionId) ?? null) : null
  return {
    issueState: record?.issueState ?? null,
    executionStatus: nonEmptyText(execution?.status),
    seat: nonEmptyText(seat?.status),
    sessionId: execSessionId,
    sessionStatus: state?.status ?? null,
    model: state?.model ?? null,
    branch: nonEmptyText(execution?.branch),
    worktreePath: nonEmptyText(execution?.worktreePath),
    manualGate: execution?.manualGate ?? null,
    boardContinue: execution?.boardContinue ?? null,
  }
}

export function buildTaskDetail({ spaces = [], record = null, intakes = [], executions = [], sessionStates = null, nativeChildren = [], queueEntry = null, nowMs = Date.now(), retentionMs = HISTORY_RETENTION_MS, executionPrs = [], reviews = [], integrationMerges = [], finalCandidates = [], mainDeliveries = [], participation = null, workRecords = [] } = {}) {
  if (!record) return null
  const key = fullKey(record)
  const execution = executionForSpace(executions, record.spaceId, key)
  const requirement = requirementOf(record)
  const checklist = checklistOf(requirement)
  const checklistSummary = checklistSummaryOf(requirement)
  const scopedWorkRecords = workRecordsForIssue(workRecords, record.spaceId, key)
  const participationSummary = summarizeParticipation(participation, { spaceId: record.spaceId, issueKey: key, execution, sessionStates })
  const plan = planOf(record, participationSummary, scopedWorkRecords)
  const planIncluded = plan ? plan.items.filter(item => item.included === true && item.role !== 'evidence') : null
  const planSummary = planIncluded ? { ready: planIncluded.filter(item => item.executableScope === 'ready').length, included: planIncluded.length, source: 'saved-plan-snapshot', representsCompletion: false } : null
  const blockers = blockersOf(record, plan)
  const sameSpace = intakes.filter(item => item.spaceId === record.spaceId)
  const parent = sameSpace.find(item => fullKey(item) === record?.parentKey) ?? null
  const deliveryProjection = deliveryProjectionOf({ record, key, executionPrs, reviews, integrationMerges, finalCandidates, mainDeliveries })
  return {
    generatedAt: new Date(nowMs).toISOString(),
    key,
    spaceId: record.spaceId,
    spaceName: record.spaceName ?? null,
    repoKey: record.repoKey,
    host: record.host ?? null,
    owner: record.owner ?? null,
    repo: record.repo ?? null,
    number: record.number,
    title: record.title,
    url: record.url,
    issueState: record.issueState ?? null,
    labels: Array.isArray(record.labels) ? record.labels.map(label => (typeof label === 'string' ? label : label?.name)).filter(Boolean) : [],
    takenOverAt: record?.takeover?.takenOverAt ?? null,
    runtimeState: runtimeStateOf(record, execution, sessionStates),
    document: { checklist: checklistSummary, plan: planSummary },
    requirement,
    checklist,
    plan,
    blockers,
    queue: queueOf(record, queueEntry),
    workspace: workspaceOf(execution),
    // 仅投影同一空间/主单/工单已登记的真实记录；未提供或查无记录时如实为 null。
    delivery: deliveryProjection.summary,
    deliveryEvidence: deliveryProjection.evidence,
    participation: participationSummary,
    workRecords: scopedWorkRecords,
    nextSteps: nextStepsOf({ workRecords: scopedWorkRecords, participation: participationSummary, blockers, review: deliveryProjection.evidence.review }),
    countBasis: COUNT_BASIS,
    flow: flowOf(record, execution, nowMs, retentionMs),
    collaborators: collaboratorsOf({ record, intakes, execution, sessionStates, nativeChildren, participation: participationSummary }),
    parent: parent ? relationOf(parent) : null,
    children: sameSpace.filter(item => item.parentKey === key).map(relationOf),
    isMainIssueRoot: isMainIssueRoot(record),
    coordinationSession: summarizeCoordinationSession(record, sameSpace),
    consult: consultOf(spaces, record),
  }
}

export default buildTaskDetail
