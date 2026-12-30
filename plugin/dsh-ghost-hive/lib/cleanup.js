import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { allSpaceRepos, repositoryKey } from './multi-repo.js'
import { mainIssueIdentity, iterationBranchName, snapshotMainCheckout, assertMainCheckoutUnchanged, withSharedWorktreeLock } from './worktree.js'
import { assertCompletePlan, trustedScopeOf, planFingerprintOf } from './main-settle.js'
import { hasActiveResourceWait, hasUnknownResourceWakeReceipt } from './exclusive-resources.js'

const execFileAsync = promisify(execFile)

export class CleanupError extends Error {
  constructor(code, message, extra = {}) {
    super(message)
    this.name = 'CleanupError'
    this.code = code
    Object.assign(this, extra)
  }
}

const TERMINAL_EXECUTION = new Set(['settled', 'failed'])
const IDLE_EXECUTION = new Set(['settled', 'failed', 'waiting-input', 'waiting-verification'])
const ACTIVE_REVIEW = new Set(['in-review', 'fix-requested'])
const INACTIVE_PARTICIPATION = new Set(['released', 'exited', 'left', 'closed', 'completed', 'settled', 'failed', 'cancelled'])
const UNKNOWN_PARTICIPATION_DELIVERY = new Set(['delivery-unknown', 'unknown'])
const TEMPORARY_HELPER_SETTLED_STEPS = new Set(['completed', 'cancelled', 'split'])
const GIT_IN_PROGRESS = ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'rebase-merge', 'rebase-apply']

function isUnresolvedDelivery(delivery) {
  if (!delivery || typeof delivery !== 'object') return true
  if (delivery.status === 'rejected') return false
  if (delivery.status === 'observed') {
    const hasEndKind = isNonEmptyString(delivery.endKind)
    const hasEndSeq = typeof delivery.endSeq === 'number' && Number.isSafeInteger(delivery.endSeq) && delivery.endSeq >= 0
    return !(hasEndKind && hasEndSeq)
  }
  // requested, accepted, unknown, or any unrecognized status fail closed.
  return true
}

function describeDelivery(delivery) {
  if (!delivery || typeof delivery !== 'object') return 'invalid'
  if (delivery.status === 'observed') return 'observed(incomplete)'
  return isNonEmptyString(delivery.status) ? delivery.status : 'unknown'
}

function hasUnknownParticipantDelivery(record) {
  const status = record?.delivery?.status
  return isNonEmptyString(status) && UNKNOWN_PARTICIPATION_DELIVERY.has(status)
}

function isPendingParticipantDelivery(record) {
  return record?.delivery?.status === 'pending'
}

function isActiveParticipation(record) {
  if (!record || typeof record !== 'object') return false
  if (hasUnknownParticipantDelivery(record)) return true
  if (hasUnknownResourceWakeReceipt(record)) return true
  if (hasActiveResourceWait(record)) return true
  if (record.active === true) return true
  if (record.wait?.active === true) return true
  if (record.seat?.status === 'held') return true
  if (Array.isArray(record.seats) && record.seats.some(seat => seat?.status === 'held')) return true
  if (isNonEmptyString(record.status)) return !INACTIVE_PARTICIPATION.has(record.status)
  return record.active !== false
}

function temporaryHelperOwnerSessions(assignment) {
  const out = new Set()
  for (const id of [assignment?.summaryOwnerSessionId, assignment?.assignedBySessionId, assignment?.lastReport?.reportedBySessionId]) {
    if (isNonEmptyString(id)) out.add(id.trim())
  }
  return [...out]
}

function isExecutionSettledForHelper(exec, allowedStatuses) {
  if (!exec || typeof exec !== 'object') return false
  if (!allowedStatuses.has(exec.status)) return false
  if (exec.running === true || exec.runningWork === true) return false
  if (exec.status === 'waiting-input' && exec.pureWaitingInput === false) return false
  if (Array.isArray(exec.seats) && exec.seats.some(seat => seat?.status === 'held')) return false
  if (Array.isArray(exec.deliveries) && exec.deliveries.some(isUnresolvedDelivery)) return false
  return true
}

/** Only a session-less temporary_helper with verified lead_summary completion, no in-flight work, and settled executions may exit safely without release(). Formal participants are never auto-cleared here. */
function assessTemporaryHelperExit(assignment, { issueExecutions, pathExecutions, allowedStatuses }) {
  if (!assignment || assignment.kind !== 'temporary_helper') return null
  if (isNonEmptyString(assignment.sessionId)) return { settled: false, reason: '临时协助异常绑定独立会话' }
  if (assignment.active === true) return { settled: false, reason: '临时协助仍标记活跃' }
  if (assignment.wait?.active === true) return { settled: false, reason: '临时协助存在活跃等待' }
  if (assignment.seat?.status === 'held' || (Array.isArray(assignment.seats) && assignment.seats.some(seat => seat?.status === 'held'))) {
    return { settled: false, reason: '临时协助仍持有席位' }
  }
  if (assignment.delivery?.status !== 'lead-managed' || assignment.delivery?.confirmedBy !== 'lead-summary') {
    return { settled: false, reason: '临时协助投递未处于 lead-managed 收口态' }
  }
  if (assignment.status !== 'reported') {
    return { settled: false, reason: '临时协助尚未完成主责汇总回报' }
  }
  const report = assignment.lastReport
  if (!report || typeof report !== 'object') return { settled: false, reason: '缺少主责汇总回执' }
  if (report.reportedByKind !== 'lead_summary') return { settled: false, reason: '回报来源不是主责汇总（lead_summary）' }
  if (!isNonEmptyString(assignment.summaryOwnerSessionId)) return { settled: false, reason: '缺少汇总主责会话登记' }
  if (!isNonEmptyString(report.reportedBySessionId) || !isNonEmptyString(report.reportedAt)) {
    return { settled: false, reason: '主责汇总回执缺少操作者或时间' }
  }
  if (!isNonEmptyString(report.commentDigest)) return { settled: false, reason: '主责汇总缺少已核实的计划评论摘要' }
  if (!Array.isArray(assignment.stepIds) || assignment.stepIds.length === 0 || !Array.isArray(report.steps) || report.steps.length === 0) {
    return { settled: false, reason: '缺少完整的汇总步骤记录' }
  }
  const reportedByStep = new Map()
  for (const item of report.steps) {
    if (!item || typeof item !== 'object' || !isNonEmptyString(item.id) || !isNonEmptyString(item.status)) {
      return { settled: false, reason: '主责汇总步骤记录格式无效' }
    }
    const id = item.id.trim()
    if (!reportedByStep.has(id)) reportedByStep.set(id, [])
    reportedByStep.get(id).push(item.status)
  }
  for (const stepId of assignment.stepIds) {
    const statuses = reportedByStep.get(stepId)
    if (!statuses || statuses.length === 0) return { settled: false, reason: '步骤 ' + stepId + ' 尚未被主责汇总回报' }
    if (statuses.some(st => !TEMPORARY_HELPER_SETTLED_STEPS.has(st))) {
      return { settled: false, reason: '步骤 ' + stepId + ' 汇总状态未收口（' + statuses.join(',') + '）' }
    }
  }
  if (!Array.isArray(issueExecutions) || issueExecutions.length === 0) {
    return { settled: false, reason: '缺少关联执行登记，无法核实主责会话已停稳' }
  }
  for (const exec of issueExecutions) {
    if (!isExecutionSettledForHelper(exec, allowedStatuses)) {
      return { settled: false, reason: '关联执行尚未停稳或仍有在途（' + (isNonEmptyString(exec?.status) ? exec.status : 'unknown') + '）' }
    }
  }
  for (const exec of pathExecutions) {
    if (!isExecutionSettledForHelper(exec, allowedStatuses)) {
      return { settled: false, reason: '同路径执行尚未停稳或仍有在途（' + (isNonEmptyString(exec?.status) ? exec.status : 'unknown') + '）' }
    }
  }
  return { settled: true, reason: null }
}

function parseIssueKey(issueKey) {
  if (!isNonEmptyString(issueKey)) return null
  const idx = issueKey.lastIndexOf('#')
  if (idx <= 0) return null
  const repoKey = issueKey.slice(0, idx)
  const number = Number(issueKey.slice(idx + 1))
  if (!repoKey || !Number.isSafeInteger(number) || number <= 0) return null
  return { repoKey, number }
}

function collectIssueContext({ issueEntry, allWorktrees, allExecutions, executionStore }) {
  const paths = new Set()
  const issueExecutions = []
  if (isNonEmptyString(issueEntry.worktreePath)) paths.add(canonical(issueEntry.worktreePath))
  const parsed = parseIssueKey(issueEntry.issueKey)
  const entryRepoKey = isNonEmptyString(issueEntry.repoKey) ? issueEntry.repoKey : (parsed?.repoKey ?? null)
  const entryNumber = Number.isSafeInteger(issueEntry.number) ? issueEntry.number : (parsed?.number ?? null)
  const entryIssueKey = isNonEmptyString(issueEntry.issueKey)
    ? issueEntry.issueKey
    : (entryRepoKey && entryNumber !== null ? issueKeyOf(entryRepoKey, entryNumber) : null)
  const matchesEntry = item => {
    if (!item || typeof item !== 'object') return false
    const itemSpaceMatches = !issueEntry.spaceId || !item.spaceId || item.spaceId === issueEntry.spaceId
    if (!itemSpaceMatches) return false
    if (entryRepoKey && entryNumber !== null && item.repoKey === entryRepoKey && item.number === entryNumber) return true
    if (entryIssueKey && isNonEmptyString(item.repoKey) && Number.isSafeInteger(item.number) && issueKeyOf(item.repoKey, item.number) === entryIssueKey) return true
    return Boolean(entryIssueKey && item.issueKey === entryIssueKey)
  }
  for (const wt of allWorktrees) {
    if (matchesEntry(wt) && isNonEmptyString(wt.path)) paths.add(canonical(wt.path))
  }
  if (allExecutions !== null) {
    for (const exec of allExecutions) {
      if (!matchesEntry(exec)) continue
      issueExecutions.push(exec)
      if (isNonEmptyString(exec.worktreePath)) paths.add(canonical(exec.worktreePath))
    }
  } else if (entryRepoKey && entryNumber !== null && typeof executionStore?.getByIssue === 'function') {
    const exec = executionStore.getByIssue(entryRepoKey, entryNumber)
    if (exec && matchesEntry(exec)) {
      issueExecutions.push(exec)
      if (isNonEmptyString(exec.worktreePath)) paths.add(canonical(exec.worktreePath))
    }
  }
  return { paths, issueExecutions, entryRepoKey, entryNumber, entryIssueKey }
}

function collectParticipationActivity({ participationStore, space, repoKey, number, worktreePath, worktreeStore = null, executionStore = null, allowWaitingStatuses = false }) {
  const reasons = []
  const sessions = []
  if (participationStore === null || participationStore === undefined) return { reasons, sessions }
  if (typeof participationStore.listIssues !== 'function') {
    reasons.push({ code: 'PARTICIPATION_UNREADABLE', detail: '参与者登记不可读（缺少 listIssues 接口），保守保留。' })
    return { reasons, sessions }
  }
  let issues
  try {
    issues = participationStore.listIssues()
  } catch (error) {
    reasons.push({ code: 'PARTICIPATION_UNREADABLE', detail: '参与者登记读取失败：' + (error?.message ?? String(error)) })
    return { reasons, sessions }
  }
  if (!Array.isArray(issues)) {
    reasons.push({ code: 'PARTICIPATION_UNREADABLE', detail: '参与者登记格式无效，保守保留。' })
    return { reasons, sessions }
  }
  let allWorktrees = []
  let allExecutions = null
  try {
    if (typeof worktreeStore?.list === 'function') {
      const listed = worktreeStore.list()
      if (!Array.isArray(listed)) {
        reasons.push({ code: 'PARTICIPATION_UNREADABLE', detail: '工作树登记格式无效，无法核对参与者路径关联，保守保留。' })
        return { reasons, sessions }
      }
      allWorktrees = listed
    }
    if (typeof executionStore?.list === 'function') {
      const listed = executionStore.list()
      if (!Array.isArray(listed)) {
        reasons.push({ code: 'PARTICIPATION_UNREADABLE', detail: '执行登记格式无效，无法核对参与者路径关联，保守保留。' })
        return { reasons, sessions }
      }
      allExecutions = listed
    }
  } catch (error) {
    reasons.push({ code: 'PARTICIPATION_UNREADABLE', detail: '参与者工单路径关联读取失败：' + (error?.message ?? String(error)) })
    return { reasons, sessions }
  }
  const issueKey = issueKeyOf(repoKey, number)
  const targetPath = worktreePath ? canonical(worktreePath) : null
  const allowedStatuses = allowWaitingStatuses ? IDLE_EXECUTION : TERMINAL_EXECUTION
  const pathExecutions = (targetPath && allExecutions !== null)
    ? allExecutions.filter(exec => exec && typeof exec === 'object' && isNonEmptyString(exec.worktreePath) && canonical(exec.worktreePath) === targetPath)
    : []
  for (const issueEntry of issues) {
    if (!issueEntry || typeof issueEntry !== 'object' || !Array.isArray(issueEntry.assignments)) {
      reasons.push({ code: 'PARTICIPATION_UNREADABLE', detail: '参与者登记条目格式无效，保守保留。' })
      continue
    }
    let issueInfo
    try {
      issueInfo = collectIssueContext({ issueEntry, allWorktrees, allExecutions, executionStore })
    } catch (error) {
      reasons.push({ code: 'PARTICIPATION_UNREADABLE', detail: '参与者工单路径关联读取失败：' + (error?.message ?? String(error)) })
      continue
    }
    const sameIssue = issueInfo.entryIssueKey === issueKey || (issueInfo.entryRepoKey === repoKey && issueInfo.entryNumber === number)
    const sameSpace = !issueEntry.spaceId || !space?.id || issueEntry.spaceId === space.id
    const issueSamePath = Boolean(targetPath && issueInfo.paths.has(targetPath))
    for (const assignment of issueEntry.assignments) {
      if (!assignment || typeof assignment !== 'object') {
        reasons.push({ code: 'PARTICIPATION_UNREADABLE', detail: '参与者分配格式无效，保守保留。' })
        continue
      }
      const samePath = issueSamePath || Boolean(targetPath && isNonEmptyString(assignment.worktreePath) && canonical(assignment.worktreePath) === targetPath)
      if (!samePath && !(sameIssue && sameSpace)) continue
      if (isNonEmptyString(assignment.sessionId)) sessions.push(assignment.sessionId)
      if (assignment.kind === 'temporary_helper') {
        for (const ownerSessionId of temporaryHelperOwnerSessions(assignment)) sessions.push(ownerSessionId)
      }
      if (isActiveParticipation(assignment)) {
        const helperExit = assessTemporaryHelperExit(assignment, {
          issueExecutions: issueInfo.issueExecutions,
          pathExecutions,
          allowedStatuses,
        })
        if (helperExit?.settled === true) continue
        const label = isNonEmptyString(assignment.assignmentId)
          ? assignment.assignmentId
          : (isNonEmptyString(assignment.id) ? assignment.id : (isNonEmptyString(assignment.sessionId) ? assignment.sessionId : 'unknown'))
        const status = isNonEmptyString(assignment.status) ? assignment.status : 'active'
        const deliveryNote = hasUnknownParticipantDelivery(assignment)
          ? '，投递 ' + assignment.delivery.status
          : (isPendingParticipantDelivery(assignment) ? '，投递 pending' : '')
        const helperNote = helperExit?.reason ? '，' + helperExit.reason : ''
        const issueNote = !sameIssue && isNonEmptyString(issueInfo.entryIssueKey) ? '，关联工单 ' + issueInfo.entryIssueKey : ''
        const spaceNote = samePath && !sameSpace ? '，跨空间共用路径' : ''
        reasons.push({ code: 'PARTICIPANT_ACTIVE', detail: '存在活跃参与者 ' + label + '（状态 ' + status + deliveryNote + helperNote + issueNote + spaceNote + '）。' })
      }
    }
  }
  return { reasons, sessions }
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function canonical(dir) {
  try { return fs.realpathSync(dir) } catch { return path.resolve(dir) }
}

function issueKeyOf(repoKey, number) { return repoKey + '#' + number }

async function git(exec, cwd, args, { timeout = 120000 } = {}) {
  try {
    const result = await exec('git', ['-C', cwd, ...args], { timeout, maxBuffer: 8 * 1024 * 1024 })
    return { ok: true, code: 0, stdout: String(result?.stdout ?? ''), stderr: String(result?.stderr ?? '') }
  } catch (error) {
    return { ok: false, code: typeof error?.code === 'number' ? error.code : null, stdout: String(error?.stdout ?? ''), stderr: String(error?.stderr ?? error?.message ?? '') }
  }
}

function parseWorktreeList(text) {
  return String(text ?? '').split(/\n\s*\n/).map(block => {
    const entry = {}
    for (const line of block.split('\n')) {
      const index = line.indexOf(' ')
      if (index < 0) { if (line) entry[line] = true; continue }
      entry[line.slice(0, index)] = line.slice(index + 1)
    }
    return entry
  }).filter(entry => entry.worktree)
}

function mainRefOf(main) { return main.key + '#' + main.number }

function primaryNumberOf(record) {
  const match = String(record?.sharedDelivery?.primaryIssueKey ?? '').match(/#(\d+)$/)
  return match ? Number(match[1]) : record.number
}

function sameSharedScene(left, right) {
  if (!left || !right || left.id === right.id) return false
  if (left.spaceId === right.spaceId && left.sharedDelivery?.key && right.sharedDelivery?.key && left.sharedDelivery.key === right.sharedDelivery.key) return true
  if (canonical(left.repoIdentity) === canonical(right.repoIdentity) && left.branch === right.branch) return true
  return canonical(left.path) === canonical(right.path)
}

function sharedGroupOf(allWorktrees, record) {
  const byId = new Map()
  for (const item of allWorktrees) {
    if (item && typeof item.id === 'string') byId.set(item.id, item)
  }
  if (record && typeof record.id === 'string' && !byId.has(record.id)) byId.set(record.id, record)
  const visited = new Set([record.id])
  const queue = [byId.get(record.id)]
  const group = []
  while (queue.length > 0) {
    const current = queue.shift()
    group.push(current)
    for (const candidate of byId.values()) {
      if (visited.has(candidate.id)) continue
      if (sameSharedScene(current, candidate)) {
        visited.add(candidate.id)
        queue.push(candidate)
      }
    }
  }
  return group.sort((a, b) => a.id.localeCompare(b.id))
}

function isSharedRecord(record, group) {
  return group.length > 1 || Boolean(record?.sharedDelivery) || Boolean(record?.writer)
}

function verifySharedGroup({ space, record, group, worktreeStore = null, scopeKeys = null, mode = 'delivered' }) {
  const reasons = []
  const push = (code, detail) => {
    if (!reasons.some(item => item.code === code && item.detail === detail)) reasons.push({ code, detail })
  }
  const basePath = canonical(record.path)
  const baseRepoId = canonical(record.repoIdentity)
  const primaryKey = record.sharedDelivery?.primaryIssueKey ?? null
  if (primaryKey) {
    const hasPrimary = group.some(item => item.spaceId === record.spaceId && issueKeyOf(item.repoKey, item.number) === primaryKey)
    if (!hasPrimary) {
      push('SHARED_PRIMARY_MISSING', '共享工作树主登记不存在（' + primaryKey + '），无法核实写入锁与归属。')
    }
  }
  const writers = new Map()
  for (const member of group) {
    const memberKey = issueKeyOf(member.repoKey, member.number)
    if (member.spaceId !== space.id) {
      push('SHARED_CROSS_SPACE_USER', '共享工作树关联了其他空间的登记：' + member.spaceId + ' ' + memberKey)
    }
    if (
      member.repoKey !== record.repoKey
      || canonical(member.repoIdentity) !== baseRepoId
      || canonical(member.path) !== basePath
      || member.branch !== record.branch
      || (record.sharedDelivery?.key && member.sharedDelivery?.key !== record.sharedDelivery.key)
      || (primaryKey && member.sharedDelivery?.primaryIssueKey !== primaryKey)
      || (record.sharedDelivery?.baseCommit && member.sharedDelivery?.baseCommit !== record.sharedDelivery.baseCommit)
      || (record.sharedDelivery && member.sharedDelivery?.mode !== 'serial')
    ) {
      push('SHARED_SCENE_MISMATCH', '共享工作树关联登记 ' + memberKey + ' 的路径、分支、基线或交付标识不一致。')
    }
    if (member.id !== record.id) {
      if (member.status !== 'ready') push('WORKTREE_NOT_READY', '关联工单 ' + memberKey + ' 登记状态 ' + member.status)
      if (member.creation?.completed !== true) push('WORKTREE_NOT_CREATED', '关联工单 ' + memberKey + ' 工作树创建未完成。')
      if (!['done', 'skipped'].includes(member.initialization?.status)) push('INITIALIZATION_UNFINISHED', '关联工单 ' + memberKey + ' 初始化状态 ' + member.initialization?.status)
    }
    if (member.writer?.issueKey) writers.set(member.writer.issueKey, member.writer)
    if (mode !== 'idle' && scopeKeys && !scopeKeys.has(memberKey)) {
      push('SHARED_USER_OUTSIDE_SCOPE', '共享工作树仍关联本轮范围外工单：' + memberKey + '；单张工单关闭不得删除共享工作树。')
    }
  }
  if (typeof worktreeStore?.getWriter === 'function') {
    const held = worktreeStore.getWriter(record.id)
    if (held?.issueKey) writers.set(held.issueKey, held)
  }
  for (const holder of writers.keys()) {
    push('SHARED_WRITER_HELD', '共享工作树写入锁仍由 ' + holder + ' 持有，未交回写权。')
  }
  return reasons
}

function sameIdSet(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
  const a = [...left].sort()
  const b = [...right].sort()
  return a.every((id, index) => id === b[index])
}

/**
 * The executable tickets of this round: the main issue itself plus every included,
 * non-cancelled planned child. Never widen to which records happen to exist.
 */
export function cleanupScopeOf(intake) {
  const items = new Map()
  const add = (repoKey, number) => {
    if (!isNonEmptyString(repoKey) || !Number.isSafeInteger(number) || number <= 0) return
    items.set(issueKeyOf(repoKey, number), { repoKey, number })
  }
  add(intake?.repoKey, intake?.number)
  for (const item of Array.isArray(intake?.plan?.items) ? intake.plan.items : []) {
    if (!item || item.included !== true || item.cancelled === true || item.role !== 'child') continue
    const match = String(item.key ?? '').match(/^(.+)#(\d+)$/)
    if (match) add(match[1], Number(match[2]))
    else add(item.repoKey, item.issueNumber ?? item.number)
  }
  return [...items.values()].sort((a, b) => issueKeyOf(a.repoKey, a.number).localeCompare(issueKeyOf(b.repoKey, b.number)))
}

function boundRepoOf(space, repoKey) {
  return allSpaceRepos(space).find(item => repositoryKey(item) === repoKey) ?? null
}

function resolveDelivery({ space, main, requiredRepos, requiredIssues, trusted, planFingerprint, mainSettleStore, finalMergeStore }) {
  const blocked = []
  const repos = new Map()
  if (mainSettleStore?.getSummary) {
    const summary = mainSettleStore.getSummary({ spaceId: space.id, mainKey: main.key, mainNumber: main.number })
    if (summary) {
      const stop = (code, detail) => ({ kind: 'main-settle', settled: false, summaryId: summary.id, mainCloseEventId: summary.mainClose?.eventId ?? null, repos: [], blocked: [{ code, detail }] })
      if (!planFingerprint) return stop('PLAN_REQUIRED', '没有完整可信根计划，不能用主单摘要放行清理。')
      if (!trusted || summary.planFingerprint !== planFingerprint) return stop('PLAN_FINGERPRINT_MISMATCH', '交付摘要对应的可信计划与当前计划不一致（旧范围可能已关单）。')
      if (summary.status !== 'settled' || !summary.mainClose) return stop('DELIVERY_NOT_SETTLED', '主单交付摘要尚未整体核实可用（status=' + summary.status + '）。')
      const closeReceipt = [...(summary.receipts ?? [])].reverse().find(item => item.phase === 'close')
      if (!summary.mainCloseAttempt || summary.mainCloseAttempt.state !== 'closed' || !summary.mainClose.eventId || closeReceipt?.state !== 'confirmed') return stop('CLOSE_EVIDENCE_INCOMPLETE', '关单版本或归因回执不完整，不能证明整体交付。')
      for (const repoKey of requiredRepos) {
        const summaryRepo = (summary.repos ?? []).find(item => item.repoKey === repoKey)
        if (!summaryRepo || summaryRepo.status !== 'delivered') { blocked.push({ code: 'DELIVERY_SUMMARY_REPO_NOT_DELIVERED', detail: repoKey }); continue }
        const record = mainSettleStore.getActiveByRepo({ spaceId: space.id, mainKey: main.key, mainNumber: main.number, repoKey })
        if (!record || record.status !== 'delivered' || !record.delivery?.headAfter || !record.approval?.targetBranch) { blocked.push({ code: 'DELIVERY_REPO_NOT_SETTLED', detail: repoKey }); continue }
        if (record.pendingWrite) { blocked.push({ code: 'DELIVERY_WRITE_UNKNOWN', detail: repoKey }); continue }
        if (record.delivery.headAfter !== summaryRepo.deliveredVersion || record.approval.candidateCommit !== summaryRepo.approvedVersion) { blocked.push({ code: 'DELIVERY_SUMMARY_MISMATCH', detail: repoKey }); continue }
        if (summaryRepo.pr && record.pr?.number !== summaryRepo.pr.number) { blocked.push({ code: 'DELIVERY_SUMMARY_MISMATCH', detail: repoKey }); continue }
        const binding = boundRepoOf(space, repoKey)
        if (!binding) { blocked.push({ code: 'REPO_NOT_BOUND', detail: repoKey }); continue }
        if (binding.devBranch?.name && binding.devBranch.name !== record.approval.targetBranch) { blocked.push({ code: 'TARGET_CHANGED', detail: repoKey }); continue }
        repos.set(repoKey, { repoKey, targetBranch: record.approval.targetBranch, deliveredCommit: record.delivery.headAfter, evidence: { kind: 'main-settle', id: record.id } })
      }
      return { kind: 'main-settle', settled: blocked.length === 0 && repos.size > 0, summaryId: summary.id, mainCloseEventId: summary.mainClose?.eventId ?? null, repos: [...repos.values()], blocked }
    }
  }
  if (Array.isArray(trusted?.plan?.items) && trusted.plan.items.length > 0) {
    return { kind: 'main-settle', settled: false, summaryId: null, mainCloseEventId: null, repos: [], blocked: [{ code: 'DELIVERY_SUMMARY_REQUIRED', detail: '迭代清理需要可核对的整体交付摘要。' }] }
  }
  if (finalMergeStore?.list) {
    const records = finalMergeStore.list()
    for (const item of requiredIssues) {
      const key = issueKeyOf(item.repoKey, item.number)
      const record = records.filter(entry => entry.spaceId === space.id && entry.issueKey === key && entry.status === 'closed' && entry.merge?.headAfter && entry.approval?.targetBranch).at(-1)
      if (!record) { blocked.push({ code: 'DELIVERY_ISSUE_NOT_SETTLED', detail: key }); continue }
      if (record.pendingWrite) { blocked.push({ code: 'DELIVERY_WRITE_UNKNOWN', detail: key }); continue }
      const binding = boundRepoOf(space, item.repoKey)
      if (!binding) { blocked.push({ code: 'REPO_NOT_BOUND', detail: item.repoKey }); continue }
      if (binding.devBranch?.name && binding.devBranch.name !== record.approval.targetBranch) { blocked.push({ code: 'TARGET_CHANGED', detail: item.repoKey }); continue }
      const existing = repos.get(item.repoKey)
      if (!existing) repos.set(item.repoKey, { repoKey: item.repoKey, targetBranch: record.approval.targetBranch, deliveredCommit: record.merge.headAfter, evidence: { kind: 'final-merge', ids: [record.id] } })
      else existing.evidence.ids.push(record.id)
    }
    return { kind: 'final-merge', settled: blocked.length === 0 && repos.size > 0, repos: [...repos.values()], blocked }
  }
  return { kind: null, settled: false, repos: [], blocked: blocked.length ? blocked : [{ code: 'DELIVERY_EVIDENCE_UNAVAILABLE', detail: '没有可核对的交付登记。' }] }
}

/** Read the local target ref that actually contains the delivered merge commit; no fetch, no write. */
async function resolveTarget({ exec, binding, targetBranch, deliveredCommit }) {
  const repoPath = canonical(binding.workspacePath)
  const refs = ['refs/heads/' + targetBranch, 'refs/remotes/' + (binding.devBranch?.remote ?? 'origin') + '/' + targetBranch]
  for (const ref of refs) {
    const read = await git(exec, repoPath, ['rev-parse', '--verify', '--quiet', ref])
    if (!read.ok) continue
    const commit = read.stdout.trim()
    const contains = await git(exec, repoPath, ['merge-base', '--is-ancestor', deliveredCommit, commit])
    if (!contains.ok) continue
    return { ref, commit, repoPath }
  }
  return null
}

async function verifyBranchDelivered({ exec, repoPath, branch, target }) {
  const tip = await git(exec, repoPath, ['rev-parse', '--verify', '--quiet', 'refs/heads/' + branch])
  if (!tip.ok) return { reasons: [{ code: 'BRANCH_MISSING', detail: '本地分支不存在：' + branch }], tip: null }
  const commit = tip.stdout.trim()
  const contained = await git(exec, repoPath, ['merge-base', '--is-ancestor', commit, target.commit])
  if (!contained.ok) return { reasons: [{ code: 'BRANCH_NOT_DELIVERED', detail: '分支 ' + branch + ' 的提交 ' + commit + ' 不在交付目标 ' + target.ref + ' 内。' }], tip: commit }
  return { reasons: [], tip: commit }
}

async function branchCheckedOut(exec, repoPath, branch) {
  const list = await git(exec, repoPath, ['worktree', 'list', '--porcelain'])
  if (!list.ok) return null
  return String(list.stdout).split('\n').includes('branch refs/heads/' + branch)
}

async function classifyIgnoredOutcome({ classifyIgnored, worktreePath, entries }) {
  if (typeof classifyIgnored !== 'function') return { ok: false, code: 'IGNORED_FILES_PRESENT', detail: '存在忽略文件（' + entries.slice(0, 5).join(', ') + '），未证明是可再生产缓存；按 Q51 保留。' }
  let result
  try {
    result = await classifyIgnored({ worktreePath, entries })
  } catch (error) {
    return { ok: false, code: 'IGNORED_CLASSIFY_FAILED', detail: error?.message ?? '忽略文件归类失败。' }
  }
  if (result?.regenerable === true && isNonEmptyString(result?.evidence)) return { ok: true, evidence: result.evidence.trim() }
  return { ok: false, code: 'IGNORED_FILES_PRESENT', detail: isNonEmptyString(result?.reason) ? result.reason : '忽略文件未被证明为可再生产缓存。' }
}

function collectActivity({ space, main, repoKey, number, worktreePath, worktreeStore = null, executionStore, reviewStore, adjudicationStore = null, participationStore = null, exclusiveResourceStore = null, mainSettleStore, allowWaitingStatuses = false }) {
  const reasons = []
  const sessions = new Set()
  const allowedStatuses = allowWaitingStatuses ? IDLE_EXECUTION : TERMINAL_EXECUTION
  const execution = executionStore?.getByIssue?.(repoKey, number)
  if (!execution) {
    reasons.push({ code: 'EXECUTION_UNREGISTERED', detail: '工单没有执行登记，无法核对活动与成果归属。' })
  } else {
    if (!allowedStatuses.has(execution.status)) reasons.push({ code: 'EXECUTION_ACTIVE', detail: '执行登记状态 ' + execution.status })
    const held = (execution.seats ?? []).filter(seat => seat.status === 'held')
    if (held.length > 0) reasons.push({ code: 'SEAT_HELD', detail: '仍有持有的正式任务名额：' + held.map(seat => seat.slotId).join(', ') })
    const pending = (execution.deliveries ?? []).filter(isUnresolvedDelivery)
    if (pending.length > 0) reasons.push({ code: 'DELIVERY_IN_FLIGHT', detail: '执行消息投递仍未确认或未结束：' + pending.map(describeDelivery).join(', ') })
    if (execution.worktreePath && worktreePath && canonical(execution.worktreePath) !== canonical(worktreePath)) reasons.push({ code: 'EXECUTION_SCENE_MISMATCH', detail: '执行登记的工作树与本次清理目标不一致。' })
    for (const entry of execution.sessions ?? []) if (isNonEmptyString(entry?.sessionId)) sessions.add(entry.sessionId)
    if (isNonEmptyString(execution.sessionId)) sessions.add(execution.sessionId)
    if (isNonEmptyString(execution.originalSessionId)) sessions.add(execution.originalSessionId)
  }
  const issueKey = issueKeyOf(repoKey, number)
  for (const review of reviewStore?.list?.() ?? []) {
    if (review.issueKey !== issueKey) continue
    if (ACTIVE_REVIEW.has(review.status)) reasons.push({ code: 'REVIEW_ACTIVE', detail: '独立审查状态 ' + review.status })
    if (review.worktreePath && worktreePath && canonical(review.worktreePath) !== canonical(worktreePath)) reasons.push({ code: 'REVIEW_SCENE_MISMATCH', detail: '审查登记的工作树与本次清理目标不一致。' })
    if (isNonEmptyString(review.reviewer?.sessionId)) sessions.add(review.reviewer.sessionId)
    if (isNonEmptyString(review.executorSessionId)) sessions.add(review.executorSessionId)
    for (const attempt of review.fixAttempts ?? []) if (isNonEmptyString(attempt.sessionId)) sessions.add(attempt.sessionId)
  }
  for (const adj of adjudicationStore?.list?.() ?? []) {
    if (adj.issueKey !== issueKey) continue
    if (adj.spaceId && space?.id && adj.spaceId !== space.id) continue
    if (adj.status !== 'concluded') reasons.push({ code: 'ADJUDICATION_ACTIVE', detail: '仲裁状态 ' + adj.status })
    if (isNonEmptyString(adj.adjudicator?.sessionId)) sessions.add(adj.adjudicator.sessionId)
    if (isNonEmptyString(adj.executorSessionId)) sessions.add(adj.executorSessionId)
    if (isNonEmptyString(adj.reviewerSessionId)) sessions.add(adj.reviewerSessionId)
  }
  const participation = collectParticipationActivity({ participationStore, space, repoKey, number, worktreePath, worktreeStore, executionStore, allowWaitingStatuses })
  reasons.push(...participation.reasons)
  for (const id of participation.sessions) sessions.add(id)
  if (exclusiveResourceStore) {
    try {
      for (const entry of exclusiveResourceStore.listActive()) {
        if (!sessions.has(entry.sessionId) && (entry.issueKey !== issueKey || entry.spaceId !== space.id)) continue
        reasons.push(entry.status === 'held'
          ? { code: 'RESOURCE_HELD', detail: '关联会话仍持有独占资源。' }
          : { code: 'RESOURCE_WAITING', detail: '关联会话仍有独占资源排队请求。' })
        sessions.add(entry.sessionId)
      }
    } catch {
      reasons.push({ code: 'RESOURCE_LEDGER_UNREADABLE', detail: '无法核对独占资源账本，保留工作树。' })
    }
  }
  const delivery = mainSettleStore?.getActiveByRepo?.({ spaceId: space.id, mainKey: main.key, mainNumber: main.number, repoKey })
  if (delivery && delivery.status === 'approved') reasons.push({ code: 'DELIVERY_PENDING', detail: '分仓交付登记仍未完成：' + delivery.id })
  if (delivery?.pendingWrite) reasons.push({ code: 'DELIVERY_WRITE_UNKNOWN', detail: '交付写封条存在，写入结果未知。' })
  return { reasons, sessions: [...sessions].sort() }
}

function collectGroupActivity({ group, primaryRecord, space, main, stores, allowWaitingStatuses = false }) {
  const reasons = []
  const sessions = new Set()
  for (const member of group) {
    const memberKey = issueKeyOf(member.repoKey, member.number)
    const result = collectActivity({
      space: { id: member.spaceId ?? space.id },
      main,
      repoKey: member.repoKey,
      number: member.number,
      worktreePath: primaryRecord.path,
      worktreeStore: stores?.worktreeStore ?? null,
      executionStore: stores?.executionStore ?? null,
      reviewStore: stores?.reviewStore ?? null,
      adjudicationStore: stores?.adjudicationStore ?? null,
      participationStore: stores?.participationStore ?? null,
      exclusiveResourceStore: stores?.exclusiveResourceStore ?? null,
      mainSettleStore: stores?.mainSettleStore ?? null,
      allowWaitingStatuses,
    })
    for (const reason of result.reasons) {
      reasons.push(member.id === primaryRecord.id ? reason : { code: reason.code, detail: '关联工单 ' + memberKey + '：' + reason.detail })
    }
    for (const id of result.sessions) sessions.add(id)
  }
  return { reasons, sessions: [...sessions].sort() }
}

async function resolveDurableRef({ exec, binding, record, space, main, mainSettleStore, finalMergeStore }) {
  const repoPath = canonical(binding.workspacePath)
  const localBranchRef = 'refs/heads/' + record.branch
  const tipRead = await git(exec, repoPath, ['rev-parse', '--verify', '--quiet', localBranchRef])
  if (!tipRead.ok) return { target: null, evidence: null, tip: null, reasons: [{ code: 'BRANCH_MISSING', detail: '本地分支不存在：' + record.branch }] }
  const tip = tipRead.stdout.trim()
  const settle = mainSettleStore?.getActiveByRepo?.({ spaceId: space.id, mainKey: main.key, mainNumber: main.number, repoKey: record.repoKey })
  if (settle && settle.status === 'delivered' && !settle.pendingWrite && settle.delivery?.headAfter && settle.approval?.targetBranch) {
    const target = await resolveTarget({ exec, binding, targetBranch: settle.approval.targetBranch, deliveredCommit: settle.delivery.headAfter })
    if (target && target.ref !== localBranchRef) {
      const contained = await git(exec, repoPath, ['merge-base', '--is-ancestor', tip, target.commit])
      if (contained.ok) {
        return {
          target: { ...target, targetBranch: settle.approval.targetBranch, deliveredCommit: settle.delivery.headAfter },
          evidence: { kind: 'main-settle', id: settle.id },
          tip,
          reasons: [],
        }
      }
    }
  }
  const issueKey = issueKeyOf(record.repoKey, record.number)
  const mergeRec = (finalMergeStore?.list?.() ?? []).filter(entry =>
    entry.spaceId === space.id && entry.issueKey === issueKey && (entry.status === 'closed' || entry.status === 'merged')
    && !entry.pendingWrite && entry.merge?.headAfter && entry.approval?.targetBranch,
  ).at(-1)
  if (mergeRec) {
    const target = await resolveTarget({ exec, binding, targetBranch: mergeRec.approval.targetBranch, deliveredCommit: mergeRec.merge.headAfter })
    if (target && target.ref !== localBranchRef) {
      const contained = await git(exec, repoPath, ['merge-base', '--is-ancestor', tip, target.commit])
      if (contained.ok) {
        return {
          target: { ...target, targetBranch: mergeRec.approval.targetBranch, deliveredCommit: mergeRec.merge.headAfter },
          evidence: { kind: 'final-merge', ids: [mergeRec.id], allowMerged: true },
          tip,
          reasons: [],
        }
      }
    }
  }
  const remoteName = binding.devBranch?.remote ?? 'origin'
  const candidates = []
  if (isNonEmptyString(binding.devBranch?.name)) {
    candidates.push({ ref: 'refs/heads/' + binding.devBranch.name, targetBranch: binding.devBranch.name })
    candidates.push({ ref: 'refs/remotes/' + remoteName + '/' + binding.devBranch.name, targetBranch: binding.devBranch.name })
  }
  if (isNonEmptyString(record.baseRef)) {
    candidates.push({ ref: record.baseRef, targetBranch: binding.devBranch?.name ?? record.baseBranch ?? null })
  }
  candidates.push({ ref: 'refs/remotes/' + remoteName + '/' + record.branch, targetBranch: null })
  const seen = new Set()
  for (const candidate of candidates) {
    if (!candidate.ref || candidate.ref === localBranchRef || seen.has(candidate.ref)) continue
    seen.add(candidate.ref)
    const read = await git(exec, repoPath, ['rev-parse', '--verify', '--quiet', candidate.ref])
    if (!read.ok) continue
    const commit = read.stdout.trim()
    const contains = await git(exec, repoPath, ['merge-base', '--is-ancestor', tip, commit])
    if (!contains.ok) continue
    return {
      target: { ref: candidate.ref, commit, repoPath, targetBranch: candidate.targetBranch, deliveredCommit: tip },
      evidence: { kind: 'durable-ref', ref: candidate.ref, tip },
      tip,
      reasons: [],
    }
  }
  return {
    target: null,
    evidence: null,
    tip,
    reasons: [{ code: 'BRANCH_NOT_DELIVERED', detail: '分支 ' + record.branch + ' 的提交 ' + tip + ' 未保存到任何其他可恢复引用（目标分支或远端分支）。' }],
  }
}

async function checkGitInProgress(exec, worktreePath) {
  const gitDirRead = await git(exec, worktreePath, ['rev-parse', '--absolute-git-dir'])
  if (!gitDirRead.ok) return { ok: false, detail: '无法读取工作树 Git 元目录。' }
  const gitDir = gitDirRead.stdout.trim()
  const active = GIT_IN_PROGRESS.filter(name => fs.existsSync(path.join(gitDir, name)))
  if (active.length > 0) return { ok: false, detail: '存在未完成的 Git 操作：' + active.join(', ') }
  return { ok: true }
}

async function verifyWorktreeCleanliness({ exec, worktreePath, repoPath, classifyIgnored }) {
  const status = await git(exec, worktreePath, ['status', '--porcelain=v1', '--untracked-files=all', '--ignored=matching'])
  if (!status.ok) return { code: 'WORKTREE_UNREADABLE', detail: '无法读取工作树状态。' }
  const entries = status.stdout.split('\n').map(line => line.trimEnd()).filter(Boolean)
  const ignored = entries.filter(line => line.startsWith('!! ')).map(line => line.slice(3))
  const changes = entries.filter(line => !line.startsWith('!! '))
  if (changes.length > 0) return { code: 'UNCOMMITTED_CHANGES', detail: '存在未提交或未跟踪改动：' + changes.slice(0, 5).join(' | ') }
  if (ignored.length > 0) {
    const verdict = await classifyIgnoredOutcome({ classifyIgnored, worktreePath, entries: ignored })
    if (!verdict.ok) return { code: verdict.code, detail: verdict.detail }
  }
  const inProgress = await checkGitInProgress(exec, worktreePath)
  if (!inProgress.ok) return { code: 'UNCOMMITTED_CHANGES', detail: inProgress.detail }
  const stash = await git(exec, repoPath, ['stash', 'list'])
  if (!stash.ok) return { code: 'STASH_UNREADABLE', detail: '无法读取 stash；不能证明没有未保存成果。' }
  if (stash.stdout.trim() !== '') return { code: 'STASH_PRESENT', detail: '仓库存在 stash，可能保留着未保存的成果。' }
  return null
}

/**
 * Q51: deleting a worktree is only safe when the sessions that lived there can still
 * be recovered. Until that product problem is solved there is no real recovery
 * proof, so an absent adapter preserves every scene with sessions.
 */
async function verifySessionRecovery({ sessionRecovery, sessions, worktreePath, repoPath }) {
  if (sessions.length === 0) return { ok: true, evidence: '没有登记的原生会话。' }
  if (typeof sessionRecovery !== 'function') return { ok: false, code: 'SESSION_RECOVERY_UNVERIFIED', detail: '存在会话 ' + sessions.join(', ') + '，但没有核对目录删除后的恢复能力；按 Q51 保留。' }
  let result
  try {
    result = await sessionRecovery({ sessionIds: [...sessions], worktreePath, repoPath })
  } catch (error) {
    return { ok: false, code: 'SESSION_RECOVERY_CHECK_FAILED', detail: error?.message ?? '恢复核对失败。' }
  }
  if (result?.recoverable === true && isNonEmptyString(result?.evidence)) return { ok: true, evidence: result.evidence.trim() }
  return { ok: false, code: 'SESSION_RECOVERY_UNVERIFIED', detail: isNonEmptyString(result?.reason) ? result.reason : '恢复核对没有给出可复查的证据。' }
}

async function verifyWorktreeScene({ exec, space, record, binding, classifyIgnored }) {
  const reasons = []
  const repoPath = canonical(binding.workspacePath)
  const repoCommon = await git(exec, repoPath, ['rev-parse', '--git-common-dir'])
  const repoCommonPath = repoCommon.ok ? canonical(path.resolve(repoPath, repoCommon.stdout.trim())) : null
  if (record.spaceId !== space.id) reasons.push({ code: 'OWNERSHIP_SPACE_MISMATCH', detail: '登记属于空间 ' + record.spaceId + '，不是 ' + space.id + '。' })
  if (!repoCommonPath || canonical(record.repoIdentity) !== repoCommonPath) reasons.push({ code: 'OWNERSHIP_REPO_MISMATCH', detail: '登记的仓库标识与绑定仓库不一致。' })
  if (path.resolve(record.path) !== path.join(repoPath, '.worktree', 'issue-' + primaryNumberOf(record))) reasons.push({ code: 'OWNERSHIP_PATH_MISMATCH', detail: '登记路径不在绑定仓库的 .worktree 约定位置：' + record.path })
  if (record.status !== 'ready') reasons.push({ code: 'WORKTREE_NOT_READY', detail: '登记状态 ' + record.status })
  if (record.creation?.completed !== true) reasons.push({ code: 'WORKTREE_NOT_CREATED', detail: '工作树创建未完成。' })
  if (!['done', 'skipped'].includes(record.initialization?.status)) reasons.push({ code: 'INITIALIZATION_UNFINISHED', detail: '初始化状态 ' + record.initialization?.status })
  if (reasons.length > 0) return { reasons, repoPath, exists: fs.existsSync(record.path) }
  if (!fs.existsSync(record.path)) return { reasons: [{ code: 'WORKTREE_SCENE_MISSING', detail: '登记的工作树目录已不存在，归属无法现场核对。' }], repoPath, exists: false }
  const top = await git(exec, record.path, ['rev-parse', '--show-toplevel'])
  if (!top.ok || canonical(top.stdout.trim()) !== canonical(record.path)) return { reasons: [{ code: 'WORKTREE_INVALID', detail: '目录不是有效 Git 工作树。' }], repoPath, exists: true }
  const common = await git(exec, record.path, ['rev-parse', '--git-common-dir'])
  const commonPath = common.ok ? canonical(path.resolve(record.path, common.stdout.trim())) : null
  if (!commonPath || commonPath !== repoCommonPath) return { reasons: [{ code: 'OWNERSHIP_REPO_MISMATCH', detail: '工作树的公共 Git 目录不属于绑定仓库。' }], repoPath, exists: true }
  const list = parseWorktreeList((await git(exec, repoPath, ['worktree', 'list', '--porcelain'])).stdout)
  const entry = list.find(item => canonical(item.worktree) === canonical(record.path))
  if (!entry) return { reasons: [{ code: 'WORKTREE_NOT_REGISTERED_IN_GIT', detail: 'Git 工作树列表中没有该路径。' }], repoPath, exists: true }
  if (entry.locked !== undefined) return { reasons: [{ code: 'WORKTREE_LOCKED', detail: '工作树被 Git 锁定。' }], repoPath, exists: true }
  const currentBranch = await git(exec, record.path, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  if (!currentBranch.ok || currentBranch.stdout.trim() !== record.branch) return { reasons: [{ code: 'WORKTREE_BRANCH_MISMATCH', detail: '工作树当前分支与登记 ' + record.branch + ' 不一致。' }], repoPath, exists: true }
  const cwd = canonical(process.cwd())
  if (cwd === canonical(record.path) || cwd.startsWith(canonical(record.path) + path.sep)) return { reasons: [{ code: 'WORKTREE_IS_CURRENT_DIRECTORY', detail: '当前进程工作目录位于该工作树内。' }], repoPath, exists: true }
  const dirty = await verifyWorktreeCleanliness({ exec, worktreePath: record.path, repoPath, classifyIgnored })
  if (dirty) return { reasons: [dirty], repoPath, exists: true }
  return { reasons: [], repoPath, exists: true }
}

/**
 * Q51/Q60-Q61: decide, per registered resource of this round, whether it can be
 * reclaimed after the real delivery was verified. The plan only reads; nothing is
 * removed here. A resource without complete ownership, activity, delivery and
 * session-recovery evidence is preserved with explicit reasons.
 */
/**
 * Read-only preview for the production coordinator entry: what could be
 * reclaimed, what is preserved and why. It never removes anything and never
 * enables automatic cleanup.
 */
export function summarizeCleanupPlan(plan) {
  const group = action => plan.resources.filter(item => item.action === action).map(item => ({
    id: item.id,
    kind: item.kind,
    issueKey: item.issueKey,
    repoKey: item.repoKey,
    path: item.path ?? null,
    branch: item.branch ?? null,
    ...(item.sharedGroup ? { sharedGroup: item.sharedGroup } : {}),
    reasons: item.reasons.map(reason => ({ code: reason.code, detail: reason.detail })),
  }))
  return {
    mode: plan.mode ?? 'delivered',
    readOnly: true,
    automaticCleanupEnabled: false,
    mainRef: plan.mainRef,
    delivery: {
      kind: plan.delivery.kind,
      settled: plan.delivery.settled,
      summaryId: plan.delivery.summaryId ?? null,
      mainCloseEventId: plan.delivery.mainCloseEventId ?? null,
      repos: plan.delivery.repos.map(item => ({ repoKey: item.repoKey, targetBranch: item.targetBranch, deliveredCommit: item.deliveredCommit, evidence: item.evidence })),
      blocked: plan.delivery.blocked,
    },
    reclaimable: group('reclaim'),
    preserved: group('preserve'),
    absent: group('absent'),
    untouched: plan.untouched,
    mainCheckouts: (plan.mainCheckouts ?? []).map(item => ({ repoPath: item.repoPath, head: item.before.head, branch: item.before.branch })),
    note: '只读预览：不删除任何资源；生产自动清理保持关闭。',
  }
}

function cleanupDelivery(options, space, main, trustedIntake, planFingerprint, inScope) {
  const completeScope = trustedIntake?.plan?.items?.length ? trustedScopeOf(trustedIntake) : null
  const requiredRepos = [...new Set([...(completeScope ? [...completeScope.repoKeys] : []), ...inScope.map(record => record.repoKey)])].sort()
  const requiredIssues = [...new Map([
    ...(completeScope ? [
      { repoKey: trustedIntake.repoKey, number: trustedIntake.number },
      ...[...completeScope.items.values()].map(item => {
        const match = String(item.key).match(/^(.+)#(\d+)$/)
        return match ? { repoKey: match[1], number: Number(match[2]) } : { repoKey: item.repoKey, number: item.issueNumber ?? item.number }
      }),
    ] : []),
    ...inScope.map(record => ({ repoKey: record.repoKey, number: record.number })),
  ].filter(item => isNonEmptyString(item.repoKey) && Number.isSafeInteger(item.number)).map(item => [issueKeyOf(item.repoKey, item.number), item])).values()]
  const delivery = resolveDelivery({ space, main, requiredRepos, requiredIssues, trusted: trustedIntake, planFingerprint, mainSettleStore: options.mainSettleStore ?? null, finalMergeStore: options.finalMergeStore ?? null })
  return { delivery, requiredRepos }
}

export function cleanupDeliveryCurrent(plan, { stores, space, intakeStore }) {
  const isIdle = plan.mode === 'idle'
  if ((!isIdle && !plan.delivery.settled) || space?.id !== plan.spaceId) return false
  if (isIdle && !plan.delivery.settled && !(plan.reclaimable?.length > 0)) return false
  const main = { key: plan.mainKey, number: plan.mainNumber }
  const current = intakeStore.getTakeover({ repoKey: main.key, number: main.number })
  if (!current || current.spaceId !== space.id) return false
  const usePlan = !(isIdle && current.parentKey)
  const fingerprint = usePlan && current.plan?.items?.length ? planFingerprintOf(current) : null
  if (fingerprint !== plan.planFingerprint) return false
  if (isIdle) return true
  const keys = new Set(plan.scope.map(item => issueKeyOf(item.repoKey, item.number)))
  const included = stores.worktreeStore.list().filter(item => item.spaceId === space.id && keys.has(issueKeyOf(item.repoKey, item.number)))
  const { delivery } = cleanupDelivery(stores, space, main, current, fingerprint, included)
  return delivery.settled && JSON.stringify(delivery) === JSON.stringify(plan.delivery)
}

export async function planDeliveredCleanup(options = {}) {
  return planCleanupInternal({ ...options, mode: 'delivered' })
}

export async function planIdleWorktreeCleanup(options = {}) {
  return planCleanupInternal({ ...options, mode: 'idle' })
}

function dedupeReasons(reasons) {
  const seen = new Set()
  const out = []
  for (const reason of reasons) {
    const key = reason.code + '\u0000' + reason.detail
    if (seen.has(key)) continue
    seen.add(key)
    out.push(reason)
  }
  return out
}

async function planCleanupInternal(options = {}) {
  const mode = options.mode === 'idle' ? 'idle' : 'delivered'
  const isIdle = mode === 'idle'
  const { space, worktreeStore } = options
  const exec = options.exec ?? execFileAsync
  if (!space || !isNonEmptyString(space.id)) throw new CleanupError('SPACE_REQUIRED', '缺少空间身份。')
  if (!worktreeStore || typeof worktreeStore.list !== 'function') throw new CleanupError('WORKTREE_STORE_REQUIRED', '缺少工作树登记。')
  const derivedMain = options.intake
    ? (isIdle ? { key: options.intake.repoKey, number: options.intake.number } : mainIssueIdentity(options.intake))
    : null
  const main = options.main ?? derivedMain
  if (!main || !isNonEmptyString(main.key) || !Number.isSafeInteger(main.number) || main.number <= 0) throw new CleanupError('MAIN_REQUIRED', '缺少完整主单标识（仓库 + 编号）。')
  if (!isIdle && derivedMain && (derivedMain.key !== main.key || derivedMain.number !== main.number)) throw new CleanupError('MAIN_MISMATCH', '调用参数的主单与可信接管登记不一致。')
  const trustedIntake = options.intake ?? (options.intakeStore && typeof options.intakeStore.getTakeover === 'function' ? options.intakeStore.getTakeover({ repoKey: main.key, number: main.number }) : null)
  const useTrustedPlan = !(isIdle && trustedIntake?.parentKey)
  let planFingerprint = null
  if (useTrustedPlan && trustedIntake?.plan?.items?.length) {
    try {
      if (trustedIntake.repoKey !== main.key || trustedIntake.number !== main.number || trustedIntake.spaceId !== space.id) {
        throw new CleanupError('MAIN_MISMATCH', '清理计划需要当前空间的主单登记。')
      }
      assertCompletePlan(trustedIntake)
      planFingerprint = planFingerprintOf(trustedIntake)
    } catch (error) {
      throw new CleanupError('PLAN_INCOMPLETE', '可信计划不完整，不能清理：' + error.message)
    }
  }
  const registeredScope = trustedIntake
    ? (useTrustedPlan ? cleanupScopeOf(trustedIntake) : [{ repoKey: trustedIntake.repoKey, number: trustedIntake.number }])
    : null
  let scope = registeredScope
  if (options.scope !== undefined) {
    if (!registeredScope) throw new CleanupError('SCOPE_TRUST_REQUIRED', '不能只凭调用参数决定本轮范围；缺少可信接管登记。')
    const trustedKeys = new Set(registeredScope.map(item => issueKeyOf(item.repoKey, item.number)))
    for (const item of options.scope) {
      if (!trustedKeys.has(issueKeyOf(item.repoKey, item.number))) throw new CleanupError('SCOPE_OUTSIDE_TRUSTED', '范围超出可信计划：' + issueKeyOf(item.repoKey, item.number))
    }
    scope = options.scope
  }
  if (!Array.isArray(scope) || scope.length === 0) throw new CleanupError('SCOPE_REQUIRED', '缺少本轮工单范围，不能判断归属。')
  const scopeKeys = new Set(scope.map(item => issueKeyOf(item.repoKey, item.number)))
  const allWorktrees = worktreeStore.list()
  const seedInScope = allWorktrees.filter(record => record.spaceId === space.id && scopeKeys.has(issueKeyOf(record.repoKey, record.number)))
  const inScopeMap = new Map(seedInScope.map(record => [record.id, record]))
  if (isIdle) {
    for (const record of seedInScope) {
      for (const peer of sharedGroupOf(allWorktrees, record)) {
        if (peer.spaceId === space.id && !inScopeMap.has(peer.id)) inScopeMap.set(peer.id, peer)
      }
    }
  }
  const inScope = [...inScopeMap.values()]
  const inScopeIds = new Set(inScope.map(record => record.id))
  const untouched = allWorktrees.filter(record => record.spaceId === space.id && !inScopeIds.has(record.id))
  const { delivery, requiredRepos } = isIdle
    ? { delivery: { kind: 'idle-saved', settled: false, repos: [], blocked: [] }, requiredRepos: [...new Set(inScope.map(record => record.repoKey))].sort() }
    : cleanupDelivery(options, space, main, trustedIntake, planFingerprint, inScope)
  const deliveryByRepo = new Map(delivery.repos.map(item => [item.repoKey, item]))
  const mainCheckouts = []
  const seenCheckouts = new Set()
  for (const repoKey of requiredRepos) {
    const binding = boundRepoOf(space, repoKey)
    if (!binding) continue
    const repoPath = canonical(binding.workspacePath)
    if (seenCheckouts.has(repoPath)) continue
    seenCheckouts.add(repoPath)
    mainCheckouts.push({ repoPath, before: await snapshotMainCheckout(exec, repoPath) })
  }

  const idleBlocked = []
  const idleRepos = new Map()
  const resources = []
  for (const record of inScope) {
    const group = sharedGroupOf(allWorktrees, record)
    const shared = isSharedRecord(record, group)
    const binding = boundRepoOf(space, record.repoKey)
    const scene = binding
      ? await verifyWorktreeScene({ exec, space, record, binding, classifyIgnored: options.classifyIgnored })
      : { reasons: [{ code: 'REPO_NOT_BOUND', detail: '空间没有绑定仓库 ' + record.repoKey }], repoPath: null, exists: false }
    const reasons = [...scene.reasons]
    let sharedGroup = null
    if (shared) {
      const primaryMember = group.find(item => item.spaceId === space.id && record.sharedDelivery?.primaryIssueKey === issueKeyOf(item.repoKey, item.number))
      const inScopeMembers = group.filter(item => inScopeIds.has(item.id))
      const leader = (primaryMember && inScopeIds.has(primaryMember.id)) ? primaryMember : (inScopeMembers[0] ?? record)
      sharedGroup = {
        key: record.sharedDelivery?.key ?? null,
        primaryIssueKey: record.sharedDelivery?.primaryIssueKey ?? null,
        memberIds: group.map(item => item.id).sort(),
        memberKeys: group.map(item => issueKeyOf(item.repoKey, item.number)).sort(),
        primaryResourceId: leader.id,
      }
      reasons.push(...verifySharedGroup({ space, record, group, worktreeStore, scopeKeys: isIdle ? null : scopeKeys, mode }))
    }
    if (!scene.exists && scene.repoPath) {
      const branchRead = await git(exec, scene.repoPath, ['rev-parse', '--verify', '--quiet', 'refs/heads/' + record.branch])
      if (!branchRead.ok && branchRead.code === 1) {
        resources.push({ kind: 'worktree', id: record.id, spaceId: record.spaceId, issueKey: issueKeyOf(record.repoKey, record.number), repoKey: record.repoKey, repoIdentity: record.repoIdentity, number: record.number, path: record.path, branch: record.branch, repoPath: scene.repoPath, ...(sharedGroup ? { sharedGroup } : {}), action: 'absent', reasons: [{ code: 'ALREADY_ABSENT', detail: '工作树与执行分支都已不存在，无需操作。' }] })
        continue
      }
    }
    let target = null
    let deliveredCommit = null
    let targetBranch = null
    let deliveryEvidence = null
    if (isIdle) {
      if (binding) {
        const durable = await resolveDurableRef({
          exec, binding, record, space, main,
          mainSettleStore: options.mainSettleStore ?? null,
          finalMergeStore: options.finalMergeStore ?? null,
        })
        if (durable.target) {
          target = durable.target
          deliveredCommit = durable.target.deliveredCommit
          targetBranch = durable.target.targetBranch
          deliveryEvidence = durable.evidence
          if (!idleRepos.has(record.repoKey)) {
            idleRepos.set(record.repoKey, { repoKey: record.repoKey, targetBranch, deliveredCommit, evidence: deliveryEvidence })
          }
        } else {
          reasons.push(...durable.reasons)
          idleBlocked.push(...durable.reasons)
        }
      }
    } else {
      const delivered = deliveryByRepo.get(record.repoKey)
      if (!delivery.settled) {
        if (delivery.blocked.length === 0) reasons.push({ code: 'DELIVERY_NOT_SETTLED', detail: '整体交付未核实。' })
        else for (const blocked of delivery.blocked) reasons.push({ code: blocked.code, detail: blocked.detail })
      } else if (!delivered) reasons.push({ code: 'DELIVERY_REPO_MISSING', detail: '仓库 ' + record.repoKey + ' 没有已核实的交付登记。' })
      target = delivered && binding ? await resolveTarget({ exec, binding, targetBranch: delivered.targetBranch, deliveredCommit: delivered.deliveredCommit }) : null
      if (delivered && binding && !target) reasons.push({ code: 'TARGET_REF_MISSING', detail: '本地读不到包含交付提交的目标分支。' })
      targetBranch = delivered?.targetBranch ?? null
      deliveredCommit = delivered?.deliveredCommit ?? null
      deliveryEvidence = delivered?.evidence ?? null
    }
    const activity = shared
      ? collectGroupActivity({ group, primaryRecord: record, space, main, stores: options, allowWaitingStatuses: isIdle })
      : collectActivity({ space, main, repoKey: record.repoKey, number: record.number, worktreePath: record.path, worktreeStore: options.worktreeStore ?? null, executionStore: options.executionStore ?? null, reviewStore: options.reviewStore ?? null, adjudicationStore: options.adjudicationStore ?? null, participationStore: options.participationStore ?? null, exclusiveResourceStore: options.exclusiveResourceStore ?? null, mainSettleStore: options.mainSettleStore ?? null, allowWaitingStatuses: isIdle })
    reasons.push(...activity.reasons)
    const recovery = await verifySessionRecovery({ sessionRecovery: options.sessionRecovery, sessions: activity.sessions, worktreePath: record.path, repoPath: scene.repoPath })
    if (!recovery.ok) reasons.push({ code: recovery.code, detail: recovery.detail })
    if (!isIdle && scene.exists && target) {
      const branchCheck = await verifyBranchDelivered({ exec, repoPath: scene.repoPath, branch: record.branch, target })
      reasons.push(...branchCheck.reasons)
    }
    const finalReasons = dedupeReasons(reasons)
    resources.push({
      kind: 'worktree',
      id: record.id,
      spaceId: record.spaceId,
      issueKey: issueKeyOf(record.repoKey, record.number),
      repoKey: record.repoKey,
      repoIdentity: record.repoIdentity,
      number: record.number,
      path: record.path,
      branch: record.branch,
      repoPath: scene.repoPath,
      targetRef: target?.ref ?? null,
      targetCommit: target?.commit ?? null,
      targetBranch,
      deliveredCommit,
      deliveryEvidence,
      ...(sharedGroup ? { sharedGroup } : {}),
      sessions: activity.sessions,
      action: finalReasons.length === 0 ? 'reclaim' : 'preserve',
      reasons: finalReasons,
    })
  }

  // Synchronize verdict across every member of each shared group so no leader
  // can reclaim while any peer record has a preservation reason.
  const groupEntries = new Map()
  for (const resource of resources) {
    if (resource.kind !== 'worktree' || !resource.sharedGroup || resource.action === 'absent') continue
    const key = resource.sharedGroup.primaryResourceId
    if (!groupEntries.has(key)) groupEntries.set(key, [])
    groupEntries.get(key).push(resource)
  }
  for (const members of groupEntries.values()) {
    const blocked = members.filter(item => item.action === 'preserve')
    if (blocked.length === 0) continue
    const unionReasons = dedupeReasons(blocked.flatMap(item => item.reasons))
    for (const member of members) {
      member.action = 'preserve'
      member.reasons = dedupeReasons([...member.reasons, ...unionReasons])
    }
  }

  if (isIdle) {
    delivery.repos = [...idleRepos.values()]
    delivery.blocked = dedupeReasons(idleBlocked)
    delivery.settled = delivery.blocked.length === 0 && resources.some(item => item.action === 'reclaim')
  }

  const iterations = isIdle ? [] : (options.iterationStore?.list?.() ?? [])
  for (const iteration of iterations) {
    if (iteration.spaceId !== space.id || iteration.mainKey !== main.key || iteration.mainNumber !== main.number) continue
    const related = resources.filter(item => item.kind === 'worktree' && item.repoIdentity === iteration.repoIdentity)
    if (related.length === 0 && !requiredRepos.includes(iteration.repoKey)) continue
    const reasons = []
    const binding = boundRepoOf(space, iteration.repoKey)
    const repoPath = binding ? canonical(binding.workspacePath) : null
    if (repoPath) {
      const branchRead = await git(exec, repoPath, ['rev-parse', '--verify', '--quiet', 'refs/heads/' + iteration.branch])
      if (!branchRead.ok && branchRead.code === 1) {
        resources.push({ kind: 'iteration-branch', id: iteration.id, spaceId: iteration.spaceId, issueKey: mainRefOf(main), repoKey: iteration.repoKey, repoIdentity: iteration.repoIdentity, path: iteration.path, branch: iteration.branch, repoPath, action: 'absent', reasons: [{ code: 'ALREADY_ABSENT', detail: '迭代分支已不存在，无需操作。' }] })
        continue
      }
    }
    if (!binding) reasons.push({ code: 'REPO_NOT_BOUND', detail: iteration.repoKey })
    else {
      if (canonical(iteration.path) !== repoPath) reasons.push({ code: 'OWNERSHIP_PATH_MISMATCH', detail: '迭代登记路径不是绑定仓库：' + iteration.path })
      if (canonical(iteration.repoIdentity) !== canonical(path.join(repoPath, '.git'))) reasons.push({ code: 'OWNERSHIP_REPO_MISMATCH', detail: '迭代登记仓库标识与绑定仓库不一致。' })
      if (iteration.status !== 'active') reasons.push({ code: 'ITERATION_NOT_ACTIVE', detail: '迭代登记状态 ' + iteration.status })
      if (iteration.branch !== iterationBranchName(main.key, main.number)) reasons.push({ code: 'ITERATION_BRANCH_MISMATCH', detail: '迭代分支名与主单身份不符：' + iteration.branch })
    }
    const delivered = deliveryByRepo.get(iteration.repoKey)
    if (!delivery.settled) reasons.push({ code: 'DELIVERY_NOT_SETTLED', detail: '整体交付未核实。' })
    else if (!delivered) reasons.push({ code: 'DELIVERY_REPO_MISSING', detail: iteration.repoKey })
    const preservedRelated = related.filter(item => item.action !== 'reclaim')
    if (preservedRelated.length > 0) reasons.push({ code: 'RELATED_WORKTREE_PRESERVED', detail: preservedRelated.map(item => item.issueKey).join(', ') })
    const target = delivered && binding ? await resolveTarget({ exec, binding, targetBranch: delivered.targetBranch, deliveredCommit: delivered.deliveredCommit }) : null
    if (delivered && binding && !target) reasons.push({ code: 'TARGET_REF_MISSING', detail: '本地读不到包含交付提交的目标分支。' })
    if (repoPath && target) {
      const branchCheck = await verifyBranchDelivered({ exec, repoPath, branch: iteration.branch, target })
      reasons.push(...branchCheck.reasons)
      if (branchCheck.tip) {
        const lineage = await git(exec, repoPath, ['merge-base', '--is-ancestor', iteration.integrationCommit, iteration.branch])
        if (!lineage.ok) reasons.push({ code: 'ITERATION_TIP_REGRESSED', detail: '迭代分支不再包含登记的集成提交。' })
        if (await branchCheckedOut(exec, repoPath, iteration.branch)) reasons.push({ code: 'BRANCH_CHECKED_OUT', detail: '迭代分支仍在某个工作树中检出。' })
      }
    }
    resources.push({
      kind: 'iteration-branch',
      id: iteration.id,
      spaceId: iteration.spaceId,
      issueKey: mainRefOf(main),
      repoKey: iteration.repoKey,
      repoIdentity: iteration.repoIdentity,
      path: iteration.path,
      branch: iteration.branch,
      repoPath,
      targetRef: target?.ref ?? null,
      targetCommit: target?.commit ?? null,
      targetBranch: delivered?.targetBranch ?? null,
      deliveredCommit: delivered?.deliveredCommit ?? null,
      integrationCommit: iteration.integrationCommit,
      deliveryEvidence: delivered?.evidence ?? null,
      dependsOn: related.map(item => item.id),
      action: reasons.length === 0 ? 'reclaim' : 'preserve',
      reasons,
    })
  }

  return {
    mode,
    spaceId: space.id,
    mainKey: main.key,
    mainNumber: main.number,
    mainRef: mainRefOf(main),
    planFingerprint: planFingerprint ?? null,
    generatedAt: new Date().toISOString(),
    scope,
    delivery,
    resources,
    untouched: untouched.map(record => ({ id: record.id, issueKey: issueKeyOf(record.repoKey, record.number), path: record.path, branch: record.branch })),
    mainCheckouts,
    reclaimable: resources.filter(item => item.action === 'reclaim').map(item => item.id),
    preserved: resources.filter(item => item.action === 'preserve').map(item => item.id),
  }
}

function outcome(state, detail) {
  return { state, detail, at: new Date().toISOString() }
}

/**
 * Delete one proven-delivered local branch with a conditional old-value delete
 * (the same guard the iteration sync uses). A ref that moved between the
 * ancestry proof and the delete is never force-removed, and an unreadable ref
 * is never reported as absent.
 */
async function deleteDeliveredBranch({ exec, repoPath, branch, targetCommit, canReclaim }) {
  const ref = 'refs/heads/' + branch
  const tip = await git(exec, repoPath, ['rev-parse', '--verify', '--quiet', ref])
  if (!tip.ok) {
    if (tip.code === 1) return { ok: true, absent: true, detail: '分支已不存在。' }
    return { ok: false, detail: '分支状态不可读（无法区分已删除与读取失败）；保留。' }
  }
  const commit = tip.stdout.trim()
  if (!commit) return { ok: false, detail: '分支读取结果为空；保留。' }
  const occupied = await branchCheckedOut(exec, repoPath, branch)
  if (occupied !== false) return { ok: false, detail: occupied === true ? '分支仍在工作树中检出。' : '分支占用状态不可读；保留。' }
  const contained = await git(exec, repoPath, ['merge-base', '--is-ancestor', commit, targetCommit])
  if (!contained.ok) return { ok: false, detail: '分支提交不再是交付目标的祖先。' }
  if (!canReclaim()) return { ok: false, detail: '空间状态或可信计划已变化，分支保留。' }
  const deleted = await git(exec, repoPath, ['update-ref', '-d', ref, commit])
  if (!deleted.ok) return { ok: false, detail: '分支在核对后移动，或条件删除失败；未强删。' }
  const readback = await git(exec, repoPath, ['rev-parse', '--verify', '--quiet', ref])
  if (readback.ok) return { ok: false, detail: '删除后分支仍存在；未确认。' }
  if (readback.code !== 1) return { ok: false, detail: '删除后无法读回分支状态；未确认。' }
  return { ok: true, absent: false, detail: '已按精确旧值删除本地分支 ' + branch + '。' }
}

/** Re-read the target immediately before a write; a stale plan never authorizes deletion. */
async function currentTargetCommit({ exec, resource }) {
  if (!isNonEmptyString(resource.targetRef) || !isNonEmptyString(resource.deliveredCommit)) return { commit: null, code: 'TARGET_EVIDENCE_MISSING' }
  if (resource.kind === 'worktree' && resource.targetRef === 'refs/heads/' + resource.branch) return { commit: null, code: 'TARGET_SELF_REF' }
  const read = await git(exec, resource.repoPath, ['rev-parse', '--verify', '--quiet', resource.targetRef])
  if (!read.ok) return { commit: null, code: read.code === 1 ? 'TARGET_REF_MISSING' : 'TARGET_UNREADABLE' }
  const commit = read.stdout.trim()
  if (!commit) return { commit: null, code: 'TARGET_UNREADABLE' }
  const contains = await git(exec, resource.repoPath, ['merge-base', '--is-ancestor', resource.deliveredCommit, commit])
  if (!contains.ok) return { commit: null, code: 'DELIVERY_NOT_IN_TARGET' }
  return { commit, code: null }
}

/** Re-check the same application-layer registrations the plan trusted, right before a write. */
async function reverifyResourceStores({ resource, stores, space, main, mode = 'delivered', planScope = [] }) {
  if (!stores || typeof stores !== 'object') return ['STORES_REQUIRED：缺少原登记来源，不能复核计划后的活动']
  const reasons = []
  const effectiveSpace = space ?? { id: resource.spaceId }
  const effectiveMain = main ?? { key: resource.repoKey, number: resource.number }
  if (space && resource.spaceId && resource.spaceId !== space.id) reasons.push('SPACE_CHANGED：资源不再属于当前空间')
  if (resource.kind === 'worktree') {
    const record = stores.worktreeStore?.getById?.(resource.id)
    const allWorktrees = stores.worktreeStore?.list?.() ?? []
    let group = null
    let shared = false
    if (!record) reasons.push('WORKTREE_REGISTRATION_MISSING：工作树登记已不存在')
    else {
      if (record.spaceId !== resource.spaceId) reasons.push('WORKTREE_SPACE_CHANGED')
      if (record.status !== 'ready') reasons.push('WORKTREE_NOT_READY：' + record.status)
      if (path.resolve(record.path) !== path.resolve(resource.path)) reasons.push('WORKTREE_PATH_CHANGED')
      if (record.branch !== resource.branch) reasons.push('WORKTREE_BRANCH_CHANGED')
      if (canonical(record.repoIdentity) !== canonical(resource.repoIdentity)) reasons.push('WORKTREE_REPO_CHANGED')
      group = sharedGroupOf(allWorktrees, record)
      shared = isSharedRecord(record, group) || Boolean(resource.sharedGroup)
      if (shared) {
        const liveIds = group.map(item => item.id).sort()
        if (!sameIdSet(resource.sharedGroup?.memberIds, liveIds)) {
          reasons.push('SHARED_USERS_CHANGED：共享工作树使用者集合在计划后变化（' + liveIds.join(', ') + '）')
        }
        const scopeKeys = mode === 'idle' ? null : new Set(planScope.map(item => issueKeyOf(item.repoKey, item.number)))
        const groupReasons = verifySharedGroup({
          space: effectiveSpace,
          record,
          group,
          worktreeStore: stores.worktreeStore ?? null,
          scopeKeys,
          mode,
        })
        reasons.push(...groupReasons.map(reason => reason.code + '：' + reason.detail))
      }
    }
    const activity = (shared && record && group)
      ? collectGroupActivity({ group, primaryRecord: record, space: effectiveSpace, main: effectiveMain, stores, allowWaitingStatuses: mode === 'idle' })
      : collectActivity({
          space: effectiveSpace,
          main: effectiveMain,
          repoKey: resource.repoKey, number: resource.number, worktreePath: resource.path,
          worktreeStore: stores.worktreeStore ?? null,
          executionStore: stores.executionStore ?? null, reviewStore: stores.reviewStore ?? null,
          adjudicationStore: stores.adjudicationStore ?? null, participationStore: stores.participationStore ?? null, exclusiveResourceStore: stores.exclusiveResourceStore ?? null, mainSettleStore: stores.mainSettleStore ?? null,
          allowWaitingStatuses: mode === 'idle',
        })
    reasons.push(...activity.reasons.map(reason => reason.code + '：' + reason.detail))
    const planned = new Set(resource.sessions ?? [])
    const grown = activity.sessions.filter(id => !planned.has(id))
    if (grown.length > 0) reasons.push('SESSION_SET_CHANGED：计划后新增会话 ' + grown.join(', '))
  } else if (resource.kind === 'iteration-branch') {
    const record = stores.iterationStore?.getById?.(resource.id)
    if (!record) reasons.push('ITERATION_REGISTRATION_MISSING：迭代登记已不存在')
    else {
      if (record.spaceId !== resource.spaceId) reasons.push('ITERATION_SPACE_CHANGED')
      if (record.branch !== resource.branch) reasons.push('ITERATION_BRANCH_CHANGED')
      if (record.integrationCommit !== resource.integrationCommit) reasons.push('ITERATION_TIP_CHANGED')
      if (path.resolve(record.path) !== path.resolve(resource.repoPath)) reasons.push('ITERATION_PATH_CHANGED')
    }
  }
  reasons.push(...await verifyDeliveryRecords({ resource, stores }))
  return reasons
}

async function verifyDeliveryRecords({ resource, stores }) {
  const reasons = []
  const evidence = resource.deliveryEvidence
  if (!evidence) return ['DELIVERY_EVIDENCE_MISSING：资源没有可复核的交付登记']
  if (evidence.kind === 'main-settle') {
    const record = stores.mainSettleStore?.getById?.(evidence.id)
    if (!record) reasons.push('DELIVERY_REGISTRATION_MISSING')
    else {
      if (record.status !== 'delivered') reasons.push('DELIVERY_STATUS_CHANGED：' + record.status)
      if (record.pendingWrite) reasons.push('DELIVERY_WRITE_UNKNOWN')
      if (record.approval?.targetBranch !== resource.targetBranch) reasons.push('DELIVERY_TARGET_CHANGED')
      if (record.delivery?.headAfter !== resource.deliveredCommit) reasons.push('DELIVERY_COMMIT_CHANGED')
    }
  } else if (evidence.kind === 'final-merge') {
    const allowed = evidence.allowMerged ? new Set(['closed', 'merged']) : new Set(['closed'])
    for (const id of evidence.ids ?? []) {
      const record = stores.finalMergeStore?.getById?.(id)
      if (!record) { reasons.push('DELIVERY_REGISTRATION_MISSING'); continue }
      if (!allowed.has(record.status)) reasons.push('DELIVERY_STATUS_CHANGED：' + record.status)
      if (record.pendingWrite) reasons.push('DELIVERY_WRITE_UNKNOWN')
      if (record.approval?.targetBranch !== resource.targetBranch) reasons.push('DELIVERY_TARGET_CHANGED')
    }
  } else if (evidence.kind === 'durable-ref') {
    if (!isNonEmptyString(evidence.ref) || evidence.ref === 'refs/heads/' + resource.branch) {
      reasons.push('DELIVERY_EVIDENCE_INVALID')
    }
  }
  return reasons
}

async function applyWorktreeResource({ exec, resource, sessionRecovery, stores, space, main, classifyIgnored, canReclaim, mode = 'delivered', planScope = [], roundId = null }) {
  const run = async () => {
    if (!resource.repoPath) return outcome('preserved', '计划缺少仓库路径。')
    const storeReasons = await reverifyResourceStores({ resource, stores, space, main, mode, planScope })
    if (storeReasons.length > 0) return outcome('preserved', '登记活动在计划后变化：' + storeReasons.join('；'))
    if (!fs.existsSync(resource.path)) return outcome('absent', '工作树目录已不存在；执行分支保留待人工核对。')
    const cwd = canonical(process.cwd())
    if (cwd === canonical(resource.path) || cwd.startsWith(canonical(resource.path) + path.sep)) return outcome('preserved', '当前进程工作目录位于该工作树内。')
    const top = await git(exec, resource.path, ['rev-parse', '--show-toplevel'])
    const branch = await git(exec, resource.path, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
    const common = await git(exec, resource.path, ['rev-parse', '--git-common-dir'])
    const repoCommon = await git(exec, resource.repoPath, ['rev-parse', '--git-common-dir'])
    const commonPath = common.ok ? canonical(path.resolve(resource.path, common.stdout.trim())) : null
    const repoCommonPath = repoCommon.ok ? canonical(path.resolve(resource.repoPath, repoCommon.stdout.trim())) : null
    if (!top.ok || canonical(top.stdout.trim()) !== canonical(resource.path) || !branch.ok || branch.stdout.trim() !== resource.branch) return outcome('preserved', '计划后工作树归属或分支发生变化。')
    if (!commonPath || !repoCommonPath || commonPath !== repoCommonPath) return outcome('preserved', '计划后工作树公共 Git 目录不可核对或已变化。')
    const listBefore = await git(exec, resource.repoPath, ['worktree', 'list', '--porcelain'])
    if (!listBefore.ok) return outcome('preserved', '无法读取 Git 工作树列表。')
    const listed = parseWorktreeList(listBefore.stdout).find(item => canonical(item.worktree) === canonical(resource.path))
    if (!listed) return outcome('preserved', 'Git 工作树列表中已无该路径。')
    if (listed.locked !== undefined) return outcome('preserved', '工作树被 Git 锁定。')
    const dirty = await verifyWorktreeCleanliness({ exec, worktreePath: resource.path, repoPath: resource.repoPath, classifyIgnored })
    if (dirty) return outcome('preserved', dirty.detail)
    const recovery = await verifySessionRecovery({ sessionRecovery, sessions: resource.sessions ?? [], worktreePath: resource.path, repoPath: resource.repoPath })
    if (!recovery.ok) return outcome('preserved', recovery.detail)
    const target = await currentTargetCommit({ exec, resource })
    if (!target.commit) return outcome('preserved', target.code + '：交付目标在计划后变化或不可读；未删除。')
    const tip = await git(exec, resource.repoPath, ['rev-parse', '--verify', '--quiet', 'refs/heads/' + resource.branch])
    if (!tip.ok) return outcome('preserved', '执行分支已不存在或不可读，工作树归属待核对。')
    const contained = await git(exec, resource.repoPath, ['merge-base', '--is-ancestor', tip.stdout.trim(), target.commit])
    if (!contained.ok) return outcome('preserved', '执行分支不再是交付目标的祖先。')
    if (!canReclaim()) return outcome('preserved', '空间状态或可信计划已变化，工作树保留。')
    const removed = await git(exec, resource.repoPath, ['worktree', 'remove', resource.path])
    if (!removed.ok) return outcome('preserved', 'git worktree remove 拒绝（未强制）：' + (removed.stderr.trim() || '未知原因'))
    const listAfter = await git(exec, resource.repoPath, ['worktree', 'list', '--porcelain'])
    if (!listAfter.ok) return outcome('failed', '工作树已移除但 Git 列表不可读；未删除分支。')
    if (parseWorktreeList(listAfter.stdout).some(item => canonical(item.worktree) === canonical(resource.path))) return outcome('failed', '工作树移除后仍被 Git 列出；未删除分支。')
    if (fs.existsSync(resource.path)) return outcome('failed', '工作树目录仍存在；未删除分支。')
    const branchResult = await deleteDeliveredBranch({ exec, repoPath: resource.repoPath, branch: resource.branch, targetCommit: target.commit, canReclaim })
    if (!branchResult.ok) return outcome('failed', '工作树已移除，但执行分支未确认删除：' + branchResult.detail)
    if (typeof stores?.worktreeStore?.releaseReclaimed === 'function') {
      const releaseIds = resource.sharedGroup?.memberIds ?? [resource.id]
      try {
        stores.worktreeStore.releaseReclaimed(releaseIds, {
          roundId,
          reason: mode === 'idle' ? 'idle-reclaimed' : 'delivered-reclaimed',
          targetRef: resource.targetRef,
          targetCommit: target.commit,
          branchDeleted: true,
        })
      } catch (error) {
        return outcome('failed', '工作树与分支已回收，但登记释放失败：' + (error?.message ?? error))
      }
    }
    return outcome('reclaimed', '工作树与执行分支已回收，所属登记已安全释放。' + (branchResult.absent ? '（分支先前已不存在）' : ''))
  }
  if (resource.sharedGroup?.key) {
    return withSharedWorktreeLock({ spaceId: space?.id ?? resource.spaceId, repoKey: resource.repoKey, key: resource.sharedGroup.key }, run)
  }
  return run()
}

async function applyIterationResource({ exec, resource, outcomes, stores, space, main, canReclaim }) {
  for (const dependency of resource.dependsOn ?? []) {
    const state = outcomes.get(dependency)?.state
    if (state !== 'reclaimed' && state !== 'absent') return outcome('preserved', '依赖的工作树未全部安全回收：' + dependency + '=' + (state ?? 'pending'))
  }
  if (!resource.repoPath) return outcome('preserved', '计划缺少仓库路径。')
  const storeReasons = await reverifyResourceStores({ resource, stores, space, main })
  if (storeReasons.length > 0) return outcome('preserved', '登记活动在计划后变化：' + storeReasons.join('；'))
  const target = await currentTargetCommit({ exec, resource })
  if (!target.commit) return outcome('preserved', target.code + '：交付目标在计划后变化或不可读；未删除迭代分支。')
  if (isNonEmptyString(resource.integrationCommit)) {
    const lineage = await git(exec, resource.repoPath, ['merge-base', '--is-ancestor', resource.integrationCommit, resource.branch])
    if (!lineage.ok) return outcome('preserved', '迭代分支不再包含登记的集成提交。')
  }
  const occupied = await branchCheckedOut(exec, resource.repoPath, resource.branch)
  if (occupied !== false) return outcome('preserved', occupied === true ? '迭代分支仍在工作树中检出。' : '迭代分支占用状态不可读；保留。')
  const result = await deleteDeliveredBranch({ exec, repoPath: resource.repoPath, branch: resource.branch, targetCommit: target.commit, canReclaim })
  if (!result.ok) return outcome('preserved', result.detail)
  return outcome(result.absent ? 'absent' : 'reclaimed', result.detail)
}

/**
 * Execute only the reclaim decisions of a plan, re-verifying every fact right
 * before each destructive action. Worktrees go first (without --force), then
 * iteration branches whose dependent worktrees all succeeded. The user's main
 * checkout is snapshotted and must stay byte-for-byte unchanged.
 */
export async function reclaimDeliveredResources(plan, options = {}) {
  if (!plan || !Array.isArray(plan.resources)) throw new CleanupError('PLAN_REQUIRED', '缺少清理计划。')
  const exec = options.exec ?? execFileAsync
  const cleanupStore = options.cleanupStore ?? null
  const sessionRecovery = options.sessionRecovery ?? null
  const stores = options.stores ?? null
  const space = options.space ?? null
  const main = options.main ?? (plan.mainKey ? { key: plan.mainKey, number: plan.mainNumber } : null)
  const classifyIgnored = options.classifyIgnored ?? null
  const checkPlanTrust = () => {
    try {
      const currentIntake = typeof options.intakeStore?.getTakeover === 'function'
        ? options.intakeStore.getTakeover({ repoKey: plan.mainKey, number: plan.mainNumber }) : options.intake ?? null
      if (currentIntake && (currentIntake.repoKey !== plan.mainKey || currentIntake.number !== plan.mainNumber || currentIntake.spaceId !== plan.spaceId)) {
        return 'PLAN_CHANGED：接管的主单或空间已变化。'
      }
      const useCurrentPlan = !(plan.mode === 'idle' && currentIntake?.parentKey)
      if (plan.planFingerprint) {
        if (!currentIntake) return 'TRUST_UNAVAILABLE：当前读不到可信接管登记；不按旧预览清理。'
        assertCompletePlan(currentIntake)
        if (planFingerprintOf(currentIntake) !== plan.planFingerprint) return 'PLAN_CHANGED：可信计划在预览后变化；不按旧预览清理。'
      } else if (useCurrentPlan && currentIntake?.plan?.items?.length) {
        return 'PLAN_CHANGED：预览后出现可信根计划；不按旧预览清理。'
      }
      return null
    } catch (error) {
      return 'PLAN_UNREADABLE：' + (error?.message ?? '可信计划不可读')
    }
  }
  const canReclaim = () => (options.canReclaim?.() ?? true) && checkPlanTrust() === null
  const round = cleanupStore ? cleanupStore.register({
    spaceId: plan.spaceId, mainKey: plan.mainKey, mainNumber: plan.mainNumber,
    status: 'planned', delivery: plan.delivery,
    resources: plan.resources.map(item => ({ id: item.id, kind: item.kind, repoKey: item.repoKey, path: item.path ?? null, branch: item.branch ?? null, action: item.action, reasons: item.reasons, outcome: { state: 'pending' } })),
  }) : null
  const outcomes = new Map()
  const persist = () => {
    if (!cleanupStore || !round) return
    cleanupStore.update(round.id, next => {
      next.resources = next.resources.map(entry => ({ ...entry, outcome: outcomes.get(entry.id) ?? entry.outcome }))
      next.status = [...outcomes.values()].some(item => item.state === 'reclaimed') ? 'partial' : 'planned'
    })
  }
  const planMode = plan.mode === 'idle' ? 'idle' : 'delivered'
  const planScope = plan.scope ?? []
  const worktreeReclaims = plan.resources.filter(item => item.action === 'reclaim' && item.kind === 'worktree')
  const leadersFirst = [
    ...worktreeReclaims.filter(item => !item.sharedGroup || item.sharedGroup.primaryResourceId === item.id),
    ...worktreeReclaims.filter(item => item.sharedGroup && item.sharedGroup.primaryResourceId !== item.id),
  ]
  const ordered = [
    ...leadersFirst,
    ...plan.resources.filter(item => item.action === 'reclaim' && item.kind === 'iteration-branch'),
  ]
  const checkouts = new Map((plan.mainCheckouts ?? []).map(item => [item.repoPath, item.before]))
  try {
    for (const resource of ordered) {
      if (resource.kind === 'worktree' && resource.sharedGroup && resource.sharedGroup.primaryResourceId !== resource.id) {
        const leaderOutcome = outcomes.get(resource.sharedGroup.primaryResourceId)
        if (leaderOutcome) {
          outcomes.set(resource.id, outcome(
            leaderOutcome.state,
            leaderOutcome.state === 'reclaimed'
              ? '随共享工作树一并安全回收并释放登记（主执行项 ' + resource.sharedGroup.primaryResourceId + '）。'
              : leaderOutcome.detail,
          ))
          persist()
          continue
        }
      }
      const planTrust = checkPlanTrust()
      const result = planTrust
        ? outcome('preserved', planTrust)
        : resource.kind === 'iteration-branch'
        ? await applyIterationResource({ exec, resource, outcomes, stores, space, main, canReclaim })
        : await applyWorktreeResource({ exec, resource, sessionRecovery, stores, space, main, classifyIgnored, canReclaim, mode: planMode, planScope, roundId: round?.id ?? null })
      outcomes.set(resource.id, result)
      for (const [repoPath, before] of checkouts) {
        const after = await snapshotMainCheckout(exec, repoPath)
        assertMainCheckoutUnchanged(before, after, '清理')
      }
      persist()
    }
  } catch (error) {
    persist()
    if (cleanupStore && round) cleanupStore.update(round.id, next => { next.status = 'partial'; next.lastError = { code: error.code ?? 'ERROR', message: error.message, at: new Date().toISOString() } })
    throw error instanceof CleanupError ? error : new CleanupError(error.code ?? 'CLEANUP_FAILED', error.message ?? '清理失败。')
  }
  const resources = plan.resources.map(item => ({
    ...item,
    outcome: outcomes.get(item.id) ?? {
      state: item.action === 'absent' ? 'absent' : (item.action === 'reclaim' ? 'pending' : 'preserved'),
      detail: item.action === 'absent' ? '资源已不存在，无需操作。' : (item.action === 'reclaim' ? '未执行。' : '计划阶段已保留：' + item.reasons.map(reason => reason.code).join(', ')),
      at: new Date().toISOString(),
    },
  }))
  const reclaimed = resources.filter(item => item.outcome.state === 'reclaimed')
  const preserved = resources.filter(item => item.outcome.state !== 'reclaimed' && item.outcome.state !== 'absent')
  const absent = resources.filter(item => item.outcome.state === 'absent')
  const status = preserved.length === 0 ? 'completed'
    : (reclaimed.length > 0 || preserved.some(item => item.outcome.state === 'failed') ? 'partial' : 'preserved')
  let saved = round
  if (cleanupStore && round) saved = cleanupStore.update(round.id, next => {
    next.status = status
    next.resources = next.resources.map(entry => {
      const result = resources.find(item => item.id === entry.id)
      if (result) entry.outcome = result.outcome
      return entry
    })
    next.completedAt = new Date().toISOString()
  })
  return { round: saved, status, resources, reclaimed, preserved, absent }
}
