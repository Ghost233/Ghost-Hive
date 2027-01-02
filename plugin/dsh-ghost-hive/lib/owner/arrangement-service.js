// Isolated service entry for owner parallel arrangement (#161, #331). GitHub-free except
// optional delegated plan-comment sync through existing executeSyncIssuePlan.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const defaultGitExec = promisify(execFile)
import { parseIssueReference } from '../github-issue.js'
import { findCallerRepos, repoMatchesReference } from '../intake.js'
import { isNoWorktreeMode, releaseIssueWorktreeWriter } from '../worktree.js'
import { hasReliablePlanBaseline, planSyncWorkKey } from '../work-record/plan.js'
import { evaluateExecutionQuiescence } from './convert.js'
import {
  COMMIT_SHA_RE,
  ArrangementError,
  createOwnerArrangement,
  updateOwnerArrangement,
  evaluateOwnerArrangement as evaluate,
  buildOwnerSummaryReport,
  recordExecutorAdvice,
  applyExecutorAdvice,
  normalizeArrangementTicket as normalizeTicket,
  normalizeSharedDeliveryOption,
  normalizeTicketCoordination,
  normalizeSharedPartKey,
  validateRepoCoordination,
  assessSharedPartCoordination,
  isActiveCoordinatedTicket,
  sameIssueKeyInRepo,
  requiredHandoffCommitsForTicket,
} from './arrangement.js'
import { canonicalRepoKey, findSameRepoActiveIssues, readRepoIdentity, readWorktreeSummary, renderSameRepoActiveIssues, resolveMatchSets } from './repo-issues.js'

const MODE_LABELS = Object.freeze({
  parallel: '直接并行',
  'contract-parallel': '约定接口后并行',
  'single-writer': '指定单一修改方',
  'wait-step': '仅等待重叠步骤',
})

// Per-repo in-process mutex so concurrent owner arrangements for the same repository
// re-read the latest committed state before assigning shared-part writers.
const repoLocks = new Map()
async function withRepoLock(lockKey, fn) {
  const key = String(lockKey || 'default')
  const prev = repoLocks.get(key) ?? Promise.resolve()
  let release
  const gate = new Promise(resolve => { release = resolve })
  const chain = prev.then(() => gate)
  repoLocks.set(key, chain)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (repoLocks.get(key) === chain) repoLocks.delete(key)
  }
}

function iso(now) { return now instanceof Date ? now.toISOString() : (typeof now === 'string' && now ? now : new Date().toISOString()) }
function parseRef(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  const canonical = /^github\.com\/([^/]+\/[^#]+#\d+)$/.exec(raw)
  return parseIssueReference(canonical ? canonical[1] : raw)
}
function canonicalIssueKeyOf(key) {
  const match = /^([^#]+)#(\d+)$/.exec(String(key ?? '').trim())
  if (!match) return null
  const repoKey = canonicalRepoKey(match[1])
  const number = Number(match[2])
  return repoKey && Number.isSafeInteger(number) && number > 0 ? `${repoKey}#${number}` : null
}
function shortIssueRefOf(key) {
  return String(key ?? '').replace(/^github\.com\//i, '')
}
function canonicalPath(dir) {
  if (typeof dir !== 'string' || !dir.trim()) return null
  try { return fs.realpathSync(dir) } catch { return path.resolve(dir) }
}
function modelOf(agent) { try { return agent?.model?.current?.() ?? null } catch { return null } }

function ownerCaller({ listSpaces, workspaceRegistry, agent, ref }) {
  if (!workspaceRegistry) throw new ArrangementError('WORKSPACE_MISMATCH', '负责人会话需要核实的绑定工作区。')
  const callers = findCallerRepos({ listSpaces, workspaceRegistry, agent })
  const caller = callers.find(({ repo }) => repo?.owner?.sessionId === agent?.session?.id && repoMatchesReference(repo, ref))
  if (!caller) throw new ArrangementError('OWNER_SESSION_REQUIRED', `只有已登记为 ${ref.owner}/${ref.repo} 仓库负责人的原生会话才能安排仓内任务。`)
  if ((caller.space?.lifecycle?.state ?? 'active') !== 'active') throw new ArrangementError('SPACE_ARRANGE_LIFECYCLE_INACTIVE', '空间当前不是 active，不能调整仓内执行安排。')
  return caller
}
function callerManagerId(intakeStore, ref, rootRecord) {
  try { const direct = intakeStore.getTakeover?.(ref); if (direct?.mainSessionId) return direct.mainSessionId } catch { /* fall back to iteration record */ }
  return rootRecord?.mainSessionId ?? null
}
function findPlanContext(intakeStore, ref) {
  const records = intakeStore.listTakeovers()
  let rootRecord = records.find(record => record?.plan?.items?.some(item => item.key === ref.key && item.included && item.cancelled !== true)) ?? null
  if (!rootRecord) {
    const direct = intakeStore.getTakeover?.(ref) ?? null
    if (direct?.plan) rootRecord = direct
  }
  if (!rootRecord?.plan) return null
  const target = rootRecord.plan.items.find(item => item.key === ref.key)
  if (!target) return null
  return { rootRecord, plan: rootRecord.plan, target, rootKey: rootRecord.repoKey + '#' + rootRecord.number }
}
function descendantsOf(context, ref) {
  const { plan, rootKey } = context
  const byKey = new Map(plan.items.filter(item => item?.key).map(item => [item.key, item]))
  const belongs = item => {
    if (item.key === ref.key || !item.included || item.cancelled || ['gap', 'evidence'].includes(item.role)) return false
    if (!item.repoKey || item.repoKey !== ref.repoKey) return false
    if (ref.key === rootKey) return item.role !== 'root'
    const seen = new Set()
    let parent = item.parentKey
    while (parent && !seen.has(parent)) {
      if (parent === ref.key) return true
      seen.add(parent); parent = byKey.get(parent)?.parentKey ?? null
    }
    return false
  }
  return plan.items.filter(belongs)
}
function specFromItem({ item, raw = {}, intakeRecord = null, existing = null, index = 0, ref, now, actorSessionId = null }) {
  const isSummary = item.summary === true || item.role === 'summary'
  const includedRaw = raw.excluded !== undefined ? raw.excluded !== true : raw.exclude !== undefined ? raw.exclude !== true : raw.included !== undefined ? raw.included !== false : raw.include !== undefined ? raw.include !== false : existing ? existing.included : true
  const prerequisites = [...new Set(item.dependencies ?? [])]
  const noWorktree = isNoWorktreeMode(raw) || isNoWorktreeMode(item) || isNoWorktreeMode(intakeRecord) || existing?.noWorktree === true
  const sharedDelivery = raw.sharedDelivery !== undefined
    ? normalizeSharedDeliveryOption(raw.sharedDelivery, { repoKey: item.repoKey, ticketKey: item.key })
    : existing?.sharedDelivery ?? null
  const coordination = raw.coordination !== undefined
    ? normalizeTicketCoordination(raw.coordination, { repoKey: item.repoKey, ticketKey: item.key, now, actorSessionId })
    : existing?.coordination
  return {
    key: item.key, repoKey: item.repoKey, title: item.title ?? existing?.title ?? null,
    role: isSummary ? 'summary' : 'child', summary: isSummary, executable: !isSummary,
    included: includedRaw, cancelled: raw.cancelled === true,
    relation: item.relation ?? existing?.relation ?? 'child', parentKey: item.parentKey ?? ref.key, summaryKey: ref.key,
    prerequisites, dependenciesMissing: [...new Set(item.dependenciesMissing ?? [])],
    prerequisiteDetails: (item.dependencyDetails ?? []).map(detail => ({ key: detail.key, status: detail.status ?? 'unknown', reason: detail.reason ?? null, ...(detail.evidence !== undefined ? { evidence: detail.evidence } : {}) })),
    after: raw.after !== undefined ? raw.after : raw.dependsOn !== undefined ? raw.dependsOn : existing?.after ?? [],
    priority: Number.isFinite(raw.priority) ? raw.priority : existing?.priority ?? item.queue?.manualPriority ?? 0,
    sequence: existing?.sequence ?? index,
    hold: raw.hold !== undefined ? raw.hold === true : existing?.hold ?? false,
    holdReason: raw.hold === true ? (raw.holdReason ?? raw.note ?? '负责人暂缓') : existing?.hold ? existing.holdReason : null,
    kind: raw.kind === 'rework' ? 'rework' : existing?.kind ?? 'child',
    readyToStart: item.readiness?.readyToStart === undefined ? existing?.readyToStart ?? null : item.readiness.readyToStart === true,
    readinessBlockers: item.readiness?.blockers ?? existing?.readinessBlockers ?? [],
    executableScope: item.executableScope ?? existing?.executableScope ?? null,
    ...(noWorktree ? { noWorktree: true } : {}),
    ...(sharedDelivery ? { sharedDelivery } : {}),
    ...(coordination !== undefined ? { coordination } : {}),
    note: raw.note !== undefined ? raw.note : existing?.note ?? null,
    plannedAt: existing?.plannedAt ?? now, updatedAt: now,
  }
}
function resolveRef(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !raw.reference) throw new ArrangementError('ARRANGEMENT_TICKET_INVALID', '每项安排必须是对已接管正式工单的 reference，不允许在安排阶段创建或接管其他工单。')
  return parseRef(raw.reference)
}
function validateCandidateKey(ref, candidates, arrangementRootKey) {
  if (ref.key === arrangementRootKey) throw new ArrangementError('SUMMARY_NOT_EXECUTABLE', '原单承担汇总，不进入执行安排；请安排它的下级任务。')
  if (!candidates.has(ref.key)) throw new ArrangementError('ARRANGEMENT_TICKET_NOT_IN_SCOPE', `${ref.key} 不在本次安排范围的原执行计划内；保留既有独立归属，先按授权拆分或接管。`)
}
function priorityOfRaw(raw) { return raw && raw.priority !== undefined ? raw.priority : undefined }
const ADJUSTMENT_FIELDS = ['after', 'priority', 'hold', 'holdReason', 'kind', 'cancelled', 'excluded', 'exclude', 'included', 'include', 'sharedDelivery', 'coordination', 'noWorktree', 'note']
function explicitAdjustmentFromRaw(raw) {
  const adjustment = { reference: raw.reference }
  for (const field of ADJUSTMENT_FIELDS) if (raw[field] !== undefined) adjustment[field] = raw[field]
  if (raw.dependsOn !== undefined && adjustment.after === undefined) adjustment.after = raw.dependsOn
  return adjustment
}
function hasOtherAdjustmentFields(raw) {
  return [...ADJUSTMENT_FIELDS.filter(field => field !== 'note'), 'dependsOn'].some(field => raw[field] !== undefined)
}

function validateSharedSourceWorktree({ worktreeStore, space, repoKey, sharedDelivery }) {
  if (!sharedDelivery || sharedDelivery.mode !== 'serial' || sharedDelivery.fromIssue === undefined || sharedDelivery.fromIssue === null) return
  if (!worktreeStore || typeof worktreeStore.getByIssue !== 'function') return
  const target = worktreeStore.getByIssue(repoKey, sharedDelivery.fromIssue)
  if (!target) return
  if (target.spaceId !== space.id || target.repoKey !== repoKey) {
    throw new ArrangementError('SHARED_WORKTREE_OWNERSHIP_MISMATCH', `共享工作树来源工单 ${repoKey}#${sharedDelivery.fromIssue} 不属于当前空间/仓库。`)
  }
  if (target.deliveryIsolation === 'independent') {
    throw new ArrangementError('SHARED_WORKTREE_INDEPENDENT_DELIVERY', `工单 ${repoKey}#${sharedDelivery.fromIssue} 标记为独立交付，不能作为共享来源。`)
  }
  if (sharedDelivery.key && target.sharedDelivery?.key && target.sharedDelivery.key !== sharedDelivery.key) {
    throw new ArrangementError('SHARED_WORKTREE_DELIVERY_MISMATCH', `工单 ${repoKey}#${sharedDelivery.fromIssue} 属于交付 ${target.sharedDelivery.key}，与 ${sharedDelivery.key} 不一致。`)
  }
}

const ACTIVE_EXECUTION_STATUSES = new Set(['active', 'running', 'queued', 'starting', 'waiting-input', 'waiting-verification'])

function hasInFlightDelivery(execution) {
  const deliveries = Array.isArray(execution?.deliveries) ? execution.deliveries : []
  return deliveries.some(item =>
    !item?.superseded && (
      ['unknown', 'requested', 'pending'].includes(item?.status)
      || (item?.status === 'accepted' && !item.endKind && (item.endSeq === null || item.endSeq === undefined))
    ))
}

function normalizeNativeQuiescenceState(raw) {
  if (!raw || typeof raw !== 'object') return null
  if (raw.error) return { error: String(raw.error) }
  const queueLen = Array.isArray(raw.queue)
    ? raw.queue.length
    : (typeof raw.queue === 'number' && Number.isFinite(raw.queue) ? raw.queue : (raw.queued === true ? 1 : (Number.isFinite(raw.queuedCount) ? raw.queuedCount : 0)))
  const pendingLen = Array.isArray(raw.pendingInput)
    ? raw.pendingInput.length
    : (typeof raw.pendingInput === 'number' && Number.isFinite(raw.pendingInput) ? raw.pendingInput : 0)
  if (raw.running === null || raw.queue === null) {
    return { error: '原执行原生会话运行或排队状态不可读' }
  }
  return {
    running: raw.running === true,
    queue: queueLen > 0 ? new Array(queueLen).fill(null) : [],
    pendingInput: pendingLen > 0 ? new Array(pendingLen).fill(null) : [],
  }
}

async function readWriterQuiescence({ execution, readNativeState = undefined, sessionController = undefined }) {
  if (!execution) return { settled: true, code: null, reason: null }
  if (hasInFlightDelivery(execution)) {
    return { settled: false, code: 'OWNER_CONVERT_EXECUTION_NOT_SETTLED', reason: '原执行仍有未结束或排队投递，不能仅凭已释放席位认定停稳。' }
  }
  if (ACTIVE_EXECUTION_STATUSES.has(execution.status)) {
    return { settled: false, code: 'OWNER_CONVERT_EXECUTION_NOT_SETTLED', reason: `原执行记录状态仍为 ${execution.status}，不能仅凭已释放席位认定停稳。` }
  }
  if ((Array.isArray(execution.queue) && execution.queue.length > 0) || (Array.isArray(execution.pendingQueue) && execution.pendingQueue.length > 0)) {
    return { settled: false, code: 'OWNER_CONVERT_EXECUTION_NOT_SETTLED', reason: '原执行存在待处理排队任务，尚未停稳。' }
  }
  let nativeState = null
  const hasNativeReader = typeof readNativeState === 'function' || typeof sessionController?.state === 'function'
  if (execution.sessionId && !hasNativeReader && (sessionController !== undefined || readNativeState !== undefined)) {
    return { settled: false, code: 'OWNER_CONVERT_EXECUTION_NOT_SETTLED', reason: '缺少原生会话状态读取入口（sessionController.state），无法确认原会话已停稳。' }
  }
  if (execution.sessionId && hasNativeReader) {
    try {
      const raw = typeof readNativeState === 'function'
        ? await readNativeState(execution.sessionId, execution)
        : await sessionController.state({ sessionId: execution.sessionId })
      nativeState = normalizeNativeQuiescenceState(raw)
    } catch (error) {
      const message = String(error?.message ?? error)
      if (!/not found|no such session|不存在|未找到/i.test(message)) {
        nativeState = { error: message }
      }
    }
  }
  return evaluateExecutionQuiescence({ execution, nativeState })
}

async function preflightArrangedWriterReleases({ releaseRequests, space, existing, intakeStore, executionStore, worktreeStore, readNativeState = undefined, sessionController = undefined, exec, nowIso }) {
  if (releaseRequests.length === 0) return []
  if (!worktreeStore || typeof worktreeStore.getByIssue !== 'function') {
    throw new ArrangementError('WORKTREE_STORE_REQUIRED', '释放共享写入锁需要工作树登记存储。')
  }
  const results = []
  for (const request of releaseRequests) {
    const childRef = request.ref
    if (!existing.tickets.some(t => t.key === childRef.key)) {
      throw new ArrangementError('ARRANGEMENT_TICKET_NOT_FOUND', `${childRef.key} 不在本次负责人安排内，不能释放其共享写入锁。`)
    }
    const intake = intakeStore?.getTakeover?.({ repoKey: childRef.repoKey, number: childRef.number }) ?? { repoKey: childRef.repoKey, number: childRef.number, spaceId: space.id }
    if (intake.spaceId && intake.spaceId !== space.id) {
      throw new ArrangementError('SPACE_ACCESS_DENIED', `工单 ${childRef.key} 不属于当前负责人的空间，拒绝释放写入锁。`)
    }
    const record = worktreeStore.getByIssue(intake.repoKey, intake.number)
    if (!record) {
      results.push({ issueKey: childRef.key, released: false, reason: 'not-registered', willRelease: false })
      continue
    }
    if (record.spaceId !== space.id) {
      throw new ArrangementError('REGISTERED_OWNERSHIP_CONFLICT', `工单 ${childRef.key} 已登记给空间 ${record.spaceId}，拒绝释放。`)
    }
    const writer = typeof worktreeStore.getWriter === 'function' ? worktreeStore.getWriter(record.id) : null
    if (!writer) {
      results.push({ issueKey: childRef.key, released: false, reason: 'not-held', willRelease: false })
      continue
    }
    if (writer.issueKey !== childRef.key) {
      throw new ArrangementError('SHARED_WORKTREE_NOT_WRITER', `工单 ${childRef.key} 不是当前写入方（当前持有者：${writer.issueKey}），拒绝释放。`)
    }
    const execution = typeof executionStore?.getByIssue === 'function' ? executionStore.getByIssue(intake.repoKey, intake.number) : null
    if (execution) {
      const held = execution.seats?.at(-1)?.status === 'held'
      if (held || hasInFlightDelivery(execution)) {
        throw new ArrangementError('SHARED_WORKTREE_DELIVERY_IN_FLIGHT', `工单 ${childRef.key} 仍有未结束投递或持有席位，拒绝释放共享写入锁。`)
      }
      const quiescence = await readWriterQuiescence({ execution, readNativeState, sessionController })
      if (!quiescence.settled) {
        throw new ArrangementError('SHARED_PART_WRITER_NOT_SETTLED', `工单 ${childRef.key} 尚未停稳（${quiescence.reason}），拒绝释放共享写入锁。`)
      }
    }
    if (!fs.existsSync(record.path)) {
      throw new ArrangementError('WORKTREE_SCENE_MISSING', `共享工作树目录已不存在，无法确认干净状态：${record.path}`)
    }
    const wtSummary = await readWorktreeSummary({ execution, worktree: record, ...(exec ? { exec } : {}), now: nowIso })
    if (!wtSummary.readable) {
      throw new ArrangementError('SHARED_PART_WORKTREE_UNVERIFIED', `无法核实工单 ${childRef.key} 的工作树状态（${wtSummary.reason ?? wtSummary.state}），拒绝释放共享写入锁。`)
    }
    if (wtSummary.dirty === true) {
      const dirtyFiles = (wtSummary.uncommitted ?? []).map(item => item.path)
      throw new ArrangementError('SHARED_WORKTREE_DIRTY', `共享工作树仍有未提交变更（${dirtyFiles.join(', ') || '未知文件'}），拒绝释放写入锁。`)
    }
    results.push({ issueKey: childRef.key, released: false, willRelease: true, worktreeId: record.id, path: record.path, branch: record.branch })
  }
  return results
}

async function releaseArrangedWriters({ releaseRequests, space, existing, intakeStore, executionStore, worktreeStore, exec, note }) {
  if (releaseRequests.length === 0) return []
  if (!worktreeStore || typeof worktreeStore.getByIssue !== 'function') {
    throw new ArrangementError('WORKTREE_STORE_REQUIRED', '释放共享写入锁需要工作树登记存储。')
  }
  const outcomes = []
  for (const request of releaseRequests) {
    const childRef = request.ref
    if (!existing.tickets.some(t => t.key === childRef.key)) {
      throw new ArrangementError('ARRANGEMENT_TICKET_NOT_FOUND', `${childRef.key} 不在本次负责人安排内，不能释放其共享写入锁。`)
    }
    const intake = intakeStore?.getTakeover?.({ repoKey: childRef.repoKey, number: childRef.number }) ?? { repoKey: childRef.repoKey, number: childRef.number, spaceId: space.id }
    if (intake.spaceId && intake.spaceId !== space.id) {
      throw new ArrangementError('SPACE_ACCESS_DENIED', `工单 ${childRef.key} 不属于当前负责人的空间，拒绝释放写入锁。`)
    }
    const outcome = await releaseIssueWorktreeWriter({
      space,
      intake,
      store: worktreeStore,
      executionStore,
      exec,
      reason: request.note ?? note ?? 'owner-release',
    })
    if (outcome.released === false && outcome.reason === 'not-writer') {
      throw new ArrangementError('SHARED_WORKTREE_NOT_WRITER', `工单 ${childRef.key} 不是当前写入方（当前持有者：${outcome.holder}），拒绝释放。`)
    }
    outcomes.push({ issueKey: childRef.key, ...outcome })
  }
  return outcomes
}
function persistPriorityChanges({ intakeStore, tickets, agent, model }) {
  const applied = []
  for (const ticket of tickets) {
    if (!intakeStore || typeof intakeStore.setManualPriority !== 'function') continue
    const existing = intakeStore.getTakeover?.({ repoKey: ticket.repoKey, number: ticket.number })
    if (!existing) continue
    if (existing.queue?.manualPriority === ticket.priority) continue
    intakeStore.setManualPriority({ repoKey: ticket.repoKey, number: ticket.number, priority: ticket.priority, sessionId: agent?.session?.id ?? null, model })
    applied.push({ key: ticket.key, priority: ticket.priority })
  }
  return applied
}

async function queryRepoActiveIssues({ ref, repo, repoIdentity = null, spaces, intakeStore, arrangementStore, executionStore, worktreeStore, workRecordStore, reviewStore = null, exec, nowIso }) {
  return findSameRepoActiveIssues({
    repoKey: ref.repoKey,
    repoIdentity,
    workspacePath: repo?.workspacePath ?? null,
    spaces,
    excludeIssueKeys: [ref.key],
    intakeStore,
    arrangementStore,
    executionStore,
    worktreeStore,
    workRecordStore,
    reviewStore,
    ...(exec ? { exec } : {}),
    now: nowIso,
  })
}

function withoutSameRootChildren(allActive, rootKey) {
  const rootCanonical = canonicalIssueKeyOf(rootKey)
  const items = (allActive?.items ?? []).filter(item => canonicalIssueKeyOf(item?.ownership?.parentKey) !== rootCanonical)
  return {
    ...allActive,
    items,
    summary: {
      total: items.length,
      dirtyCount: items.filter(item => item.changes?.dirty === true).length,
      unknownCount: items.filter(item => item.verification?.status === 'unknown').length,
      missingPlanCount: items.filter(item => item.plan?.state === 'missing').length,
      unreadableWorktreeCount: items.filter(item => item.changes?.state === 'unreadable').length,
      needsVerification: items.some(item => item.verification?.needsVerification),
    },
  }
}

async function verifyWriterHandoffs({ handoffs, executionStore, worktreeStore, readNativeState = undefined, sessionController = undefined, exec, nowIso }) {
  const verified = []
  for (const handoff of handoffs) {
    const fromParsed = parseRef(handoff.fromWriter)
    const oldExecution = typeof executionStore?.getByIssue === 'function' ? executionStore.getByIssue(fromParsed.repoKey, fromParsed.number) : null
    const quiescence = await readWriterQuiescence({ execution: oldExecution, readNativeState, sessionController })
    if (!quiescence.settled) {
      throw new ArrangementError(
        'SHARED_PART_WRITER_NOT_SETTLED',
        `共享部分 ${handoff.part} 的原修改方 ${handoff.fromWriter} 尚未停改（${quiescence.reason}），拒绝交接给 ${handoff.toWriter}。`,
        { part: handoff.part, fromWriter: handoff.fromWriter, toWriter: handoff.toWriter },
      )
    }
    const oldWt = typeof worktreeStore?.getByIssue === 'function' ? worktreeStore.getByIssue(fromParsed.repoKey, fromParsed.number) : null
    if (oldWt && typeof worktreeStore?.getWriter === 'function') {
      const lock = worktreeStore.getWriter(oldWt.id)
      if (lock && canonicalIssueKeyOf(lock.issueKey) === canonicalIssueKeyOf(handoff.fromWriter)) {
        throw new ArrangementError(
          'SHARED_PART_WRITER_LOCK_HELD',
          `共享部分 ${handoff.part} 的原修改方 ${handoff.fromWriter} 仍持有共享工作树写入锁，请先释放后再交接。`,
          { part: handoff.part, fromWriter: handoff.fromWriter, toWriter: handoff.toWriter },
        )
      }
    }
    const wtSummary = await readWorktreeSummary({ execution: oldExecution, worktree: oldWt, ...(exec ? { exec } : {}), now: nowIso })
    if ((oldExecution || oldWt) && !wtSummary.readable) {
      throw new ArrangementError(
        'SHARED_PART_WORKTREE_UNVERIFIED',
        `无法核实原修改方 ${handoff.fromWriter} 的工作树状态（${wtSummary.reason ?? wtSummary.state}），拒绝交接共享部分 ${handoff.part}。`,
        { part: handoff.part, fromWriter: handoff.fromWriter, toWriter: handoff.toWriter },
      )
    }
    if (wtSummary.dirty === true) {
      const dirtyFiles = (wtSummary.uncommitted ?? []).map(item => item.path)
      throw new ArrangementError(
        'SHARED_PART_UNCOMMITTED_CHANGES',
        `原修改方 ${handoff.fromWriter} 仍有未提交差异（${dirtyFiles.join(', ') || '未知文件'}），请先提交或清理并核对差异后再交接共享部分 ${handoff.part}。`,
        { part: handoff.part, fromWriter: handoff.fromWriter, toWriter: handoff.toWriter, uncommitted: dirtyFiles },
      )
    }
    const gitRun = typeof exec === 'function' ? exec : defaultGitExec
    const requestedCommit = typeof handoff.handoffCommit === 'string' && handoff.handoffCommit ? handoff.handoffCommit : null
    if (requestedCommit) {
      if (!COMMIT_SHA_RE.test(requestedCommit)) {
        throw new ArrangementError(
          'SHARED_PART_HANDOFF_COMMIT_UNVERIFIED',
          `声明的交接提交必须是完整 40–64 位小写十六进制 SHA：${requestedCommit}`,
          { part: handoff.part, fromWriter: handoff.fromWriter, toWriter: handoff.toWriter, handoffCommit: requestedCommit },
        )
      }
      const wtPath = oldWt?.path ?? oldExecution?.worktreePath ?? null
      if (!wtPath) {
        throw new ArrangementError(
          'SHARED_PART_WORKTREE_UNVERIFIED',
          `无法核实交接提交 ${requestedCommit}（缺少原修改方 ${handoff.fromWriter} 的工作树路径）。`,
          { part: handoff.part, fromWriter: handoff.fromWriter, toWriter: handoff.toWriter, handoffCommit: requestedCommit },
        )
      }
      try {
        await gitRun('git', ['-C', wtPath, 'cat-file', '-e', `${requestedCommit}^{commit}`], { encoding: 'utf8', timeout: 15_000 })
        await gitRun('git', ['-C', wtPath, 'merge-base', '--is-ancestor', requestedCommit, 'HEAD'], { encoding: 'utf8', timeout: 15_000 })
      } catch {
        throw new ArrangementError(
          'SHARED_PART_HANDOFF_COMMIT_UNVERIFIED',
          `原修改方 ${handoff.fromWriter} 的工作树 HEAD 不包含声明的交接提交 ${requestedCommit}，拒绝交接共享部分 ${handoff.part}。`,
          { part: handoff.part, fromWriter: handoff.fromWriter, toWriter: handoff.toWriter, handoffCommit: requestedCommit },
        )
      }
    }
    const verifiedHead = typeof wtSummary.head === 'string' && COMMIT_SHA_RE.test(wtSummary.head) ? wtSummary.head : null
    const verifiedCommit = requestedCommit ?? verifiedHead
    verified.push({
      part: handoff.part,
      fromWriter: handoff.fromWriter,
      toWriter: handoff.toWriter,
      ...(verifiedCommit ? { handoffCommit: verifiedCommit } : {}),
      ...(handoff.contract ? { contract: handoff.contract } : {}),
      affectedOtherRoots: handoff.affectedOtherRoots,
      affectedTicketKeys: handoff.affectedTicketKeys,
      branch: wtSummary.branch ?? null,
      head: wtSummary.head ?? null,
      commitsCount: wtSummary.commitsCount ?? null,
      uncommittedCount: wtSummary.uncommittedCount ?? 0,
      uncommitted: [],
      settled: true,
      verifiedAt: nowIso,
    })
  }
  return verified
}

/**
 * Verify that a receiving ticket's real Git ref (HEAD or candidateCommit) actually contains
 * every required handoff commit recorded in coordination entries or verified handoff decisions.
 * Producer declarations ("done") in comments or plans never substitute for Git ancestry checks.
 */
export async function verifyHandoffBaseline({
  ticketKey,
  allArrangements = [],
  worktreePath,
  targetRef = 'HEAD',
  repoKey = null,
  repoKeys = null,
  exec = defaultGitExec,
} = {}) {
  const requirements = requiredHandoffCommitsForTicket({ ticketKey, allArrangements, repoKey, repoKeys })
  if (requirements.length === 0) return { ok: true, code: null, reason: null, checked: [], missing: [] }
  if (!worktreePath || typeof worktreePath !== 'string' || !fs.existsSync(worktreePath)) {
    return {
      ok: false,
      code: 'HANDOFF_BASELINE_UNVERIFIED',
      reason: `无法核实接收方 ${ticketKey} 的实际工作树基线（路径缺失），禁止继续使用交接成果。`,
      checked: [],
      missing: requirements.map(req => ({ ...req, reason: 'worktree-missing' })),
    }
  }
  const gitRun = typeof exec === 'function' ? exec : defaultGitExec
  const checked = []
  const missing = []
  for (const req of requirements) {
    try {
      await gitRun('git', ['-C', worktreePath, 'cat-file', '-e', `${req.commit}^{commit}`], { encoding: 'utf8', timeout: 15_000 })
      await gitRun('git', ['-C', worktreePath, 'merge-base', '--is-ancestor', req.commit, targetRef], { encoding: 'utf8', timeout: 15_000 })
      checked.push({ ...req, targetRef, present: true })
    } catch {
      const item = { ...req, targetRef, present: false, reason: `actual ${targetRef} does not contain ${req.commit}` }
      checked.push(item)
      missing.push(item)
    }
  }
  if (missing.length > 0) {
    const summary = missing.map(m => `${m.part}@${m.commit}${m.fromWriter ? '（来自 ' + shortIssueRefOf(m.fromWriter) + '）' : ''}`).join('；')
    return {
      ok: false,
      code: 'HANDOFF_BASELINE_MISSING_COMMIT',
      reason: `接收方 ${ticketKey} 的实际基线（${targetRef}）尚未包含交接提交：${summary}。前一方声明完成不能替代版本核验，请先基于该提交更新基线后再继续。`,
      checked,
      missing,
    }
  }
  return { ok: true, code: null, reason: null, checked, missing: [] }
}

/** Deterministic plan step id compatible with work-record/plan.js STEP_ID_RE. */
export function coordinationPlanStepId(part) {
  const hash = crypto.createHash('sha256').update(normalizeSharedPartKey(part)).digest('hex').slice(0, 8)
  return `coord-${hash}`
}

function findPlanRecordForIssue(workRecordStore, spaceId, issueKey) {
  if (!workRecordStore) return null
  const canonical = canonicalIssueKeyOf(issueKey)
  if (typeof workRecordStore.get === 'function' && spaceId) {
    const direct = workRecordStore.get(issueKey, planSyncWorkKey(spaceId, issueKey))
    if (direct && direct.kind === 'plan') return direct
  }
  if (typeof workRecordStore.list !== 'function') return null
  const candidates = (workRecordStore.list() ?? []).filter(record => record && record.kind === 'plan'
    && canonicalIssueKeyOf(record.issueKey ?? (record.ref ? `${record.ref.repoKey}#${record.ref.number}` : null)) === canonical)
  if (candidates.length === 0) return null
  return candidates.sort((a, b) => ((b.spaceId === spaceId ? 1 : 0) - (a.spaceId === spaceId ? 1 : 0)) || String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))[0]
}

function verifiedCommitKeysFromDecisions(decisions = [], verifiedHandoffs = []) {
  const verified = new Set()
  const add = handoff => {
    if (!handoff || handoff.settled !== true) return
    const part = normalizeSharedPartKey(handoff.part)
    if (!part) return
    const commit = COMMIT_SHA_RE.test(handoff.handoffCommit ?? '')
      ? handoff.handoffCommit
      : (COMMIT_SHA_RE.test(handoff.head ?? '') ? handoff.head : null)
    if (commit) verified.add(`${part}::${commit}`)
  }
  for (const decision of Array.isArray(decisions) ? decisions : []) {
    if (decision?.type !== 'shared-part-handoff' || !Array.isArray(decision.handoffs)) continue
    for (const handoff of decision.handoffs) add(handoff)
  }
  for (const handoff of Array.isArray(verifiedHandoffs) ? verifiedHandoffs : []) add(handoff)
  return verified
}

function buildCoordinationStep(entry, targetKey, existingStep = null, { verifiedCommits = null } = {}) {
  const part = normalizeSharedPartKey(entry.part)
  const stepId = coordinationPlanStepId(part)
  const modeLabel = MODE_LABELS[entry.mode] ?? entry.mode
  const canonicalTarget = canonicalIssueKeyOf(targetKey)
  const writerKey = entry.writer ? canonicalIssueKeyOf(entry.writer) : null
  const waitForKey = entry.waitFor ? canonicalIssueKeyOf(entry.waitFor) : null
  const isWriter = entry.mode === 'single-writer' && writerKey === canonicalTarget
  const isConsumer = (entry.mode === 'single-writer' && writerKey && writerKey !== canonicalTarget) || entry.mode === 'wait-step'
  const doNotText = entry.doNotModify?.length ? ` · 暂不改：${entry.doNotModify.join(', ')}` : ''
  const resumeText = entry.resumeWhen ? ` · 何时接续：${entry.resumeWhen}` : ''
  const contractText = entry.contract ? ` · 接口约定：${entry.contract}` : ''
  const rawCommit = typeof entry.handoffCommit === 'string' && COMMIT_SHA_RE.test(entry.handoffCommit) ? entry.handoffCommit : null
  const verifiedCommit = rawCommit && verifiedCommits instanceof Set && verifiedCommits.has(`${part}::${rawCommit}`) ? rawCommit : null
  const handoffText = verifiedCommit ? ` · 基线提交：${verifiedCommit.slice(0, 12)}` : ''
  const nextStepText = entry.independentWork ? ` · 下一步：${entry.independentWork}` : ''

  if (isWriter) {
    return {
      id: stepId,
      title: `共享分工：${part}（${modeLabel}）· 范围：${part}${contractText}${handoffText}${doNotText}${resumeText}`,
      status: existingStep?.status === 'completed' ? 'completed' : 'in_progress',
      owner: shortIssueRefOf(writerKey),
      ...(entry.reason ? { reason: entry.reason } : {}),
    }
  }
  if (isConsumer) {
    const refOwner = writerKey ?? waitForKey
    return {
      id: stepId,
      title: `引用共享分工：${part}（${modeLabel}）${contractText}${handoffText}${nextStepText || ' · 下一步：继续独立步骤'}${doNotText}${resumeText}`,
      status: entry.mode === 'wait-step' ? 'blocked' : (existingStep?.status === 'completed' ? 'completed' : 'pending'),
      owner: shortIssueRefOf(refOwner),
      link: shortIssueRefOf(refOwner),
      ...(entry.mode === 'wait-step' ? { blocker: `等待 ${shortIssueRefOf(waitForKey)} 的${entry.waitStep || '重叠步骤'}` } : {}),
      ...(entry.reason ? { reason: entry.reason } : {}),
    }
  }
  return {
    id: stepId,
    title: `共享分工：${part}（${modeLabel}）· 范围：${part}${contractText}${handoffText}${doNotText}${resumeText}`,
    status: existingStep?.status === 'completed' ? 'completed' : 'pending',
    owner: shortIssueRefOf(canonicalTarget),
    ...(entry.reason ? { reason: entry.reason } : {}),
  }
}

function buildCoordinationPlanUpdate({ targetKey, ticketTitle, spaceId, workRecordStore, entries, removedEntries = [], isChange = false, changeReason = null, verifiedCommits = null }) {
  const existingRecord = findPlanRecordForIssue(workRecordStore, spaceId, targetKey)
  const hasBaseline = existingRecord ? hasReliablePlanBaseline(existingRecord) : false
  const basePlan = hasBaseline ? existingRecord.baseline.plan : null
  const expectedCommentDigest = hasBaseline ? (existingRecord.baseline.comment?.digest ?? null) : null
  const existingSteps = Array.isArray(basePlan?.steps) ? structuredClone(basePlan.steps) : []
  const byId = new Map(existingSteps.map(step => [step.id, step]))

  const nextSteps = [...existingSteps]
  let matchedRemovedCount = 0
  for (const removed of removedEntries) {
    const part = normalizeSharedPartKey(removed.part)
    const stepId = coordinationPlanStepId(part)
    const idx = nextSteps.findIndex(step => step.id === stepId)
    if (idx < 0) continue
    matchedRemovedCount += 1
    const prevModeLabel = MODE_LABELS[removed.mode] ?? removed.mode
    // Keep withdrawn coordination as cancelled history without active 范围/暂不改 markers.
    nextSteps[idx] = {
      id: stepId,
      title: `已撤销共享分工：${part}（原：${prevModeLabel}）`,
      status: 'cancelled',
      reason: changeReason || `负责人已撤销原共享部分分工（${part}）`,
      ...(existingSteps[idx].owner ? { owner: existingSteps[idx].owner } : {}),
    }
  }
  for (const entry of entries) {
    const stepId = coordinationPlanStepId(entry.part)
    const built = buildCoordinationStep(entry, targetKey, byId.get(stepId) ?? null, { verifiedCommits })
    const idx = nextSteps.findIndex(step => step.id === stepId)
    if (idx >= 0) nextSteps[idx] = built
    else nextSteps.push(built)
  }

  // Nothing to add and no existing coord-* step to withdraw: avoid posting an empty or fabricated plan.
  if (entries.length === 0 && matchedRemovedCount === 0) return null
  if (nextSteps.length === 0) return null

  const plan = {
    ...(basePlan?.goal ? { goal: basePlan.goal } : (ticketTitle ? { goal: ticketTitle } : {})),
    ...(Array.isArray(basePlan?.explicitOrder) && basePlan.explicitOrder.length ? { explicitOrder: basePlan.explicitOrder } : {}),
    ...(changeReason ? { note: changeReason } : (basePlan?.note ? { note: basePlan.note } : {})),
    steps: nextSteps,
  }
  const summaryParts = [
    ...entries.map(e => `${e.part}：${MODE_LABELS[e.mode] ?? e.mode}${e.writer ? '（修改方 ' + shortIssueRefOf(e.writer) + '）' : ''}`),
    ...removedEntries.map(e => `${normalizeSharedPartKey(e.part)}：已撤销原${MODE_LABELS[e.mode] ?? e.mode}分工`),
  ]
  const record = isChange
    ? {
      category: 'plan_adjustment',
      title: removedEntries.length > 0 && entries.length === 0 ? '撤销共享部分分工' : '共享部分分工调整',
      summary: summaryParts.join('；') || '更新共享部分分工',
      reason: changeReason || entries.find(e => e.reason)?.reason || '负责人更新或撤销共享部分分工',
    }
    : null
  return {
    reference: shortIssueRefOf(targetKey),
    action: hasBaseline ? 'update' : 'sync',
    expectedCommentDigest,
    basePlan,
    plan,
    record,
  }
}

function coordinationDiffKey(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return ''
  return JSON.stringify([...entries]
    .sort((a, b) => a.part.localeCompare(b.part))
    .map(entry => ({
      part: entry.part,
      mode: entry.mode,
      writer: entry.writer ?? null,
      waitFor: entry.waitFor ?? null,
      waitStep: entry.waitStep ?? null,
      independentWork: entry.independentWork ?? null,
      doNotModify: entry.doNotModify ?? [],
      resumeWhen: entry.resumeWhen ?? null,
      contract: entry.contract ?? null,
      reason: entry.reason ?? null,
      handoffFrom: entry.handoffFrom ?? null,
      handoffCommit: entry.handoffCommit ?? null,
    })))
}

function collectChangedPlanSyncItems({ beforeArrangement, afterArrangement, otherUpdates = [], verifiedHandoffs = [], verifiedReleases = [], repoKeys = null, note = null }) {
  const beforeByKey = new Map((beforeArrangement?.tickets ?? []).map(ticket => [ticket.key, ticket]))
  const items = []
  const seenKeys = new Set()

  const pushIfChanged = (ticket, beforeTicket, isHandoffAffected = false, verifiedCommits = null) => {
    const entries = isActiveCoordinatedTicket(ticket) && Array.isArray(ticket?.coordination) ? ticket.coordination : []
    const beforeEntries = Array.isArray(beforeTicket?.coordination) ? beforeTicket.coordination : []
    if (entries.length === 0 && beforeEntries.length === 0) return
    const changed = isHandoffAffected || coordinationDiffKey(beforeEntries) !== coordinationDiffKey(entries)
    if (!changed) return
    if (seenKeys.has(ticket.key)) return
    seenKeys.add(ticket.key)
    const nextParts = new Set(entries.map(entry => normalizeSharedPartKey(entry.part)))
    const removedEntries = beforeEntries.filter(entry => !nextParts.has(normalizeSharedPartKey(entry.part)))
    const isWriter = entries.some(entry => entry.mode === 'single-writer' && sameIssueKeyInRepo(entry.writer, ticket.key, repoKeys))
      || removedEntries.some(entry => entry.mode === 'single-writer' && sameIssueKeyInRepo(entry.writer, ticket.key, repoKeys))
    const hadPrior = beforeEntries.length > 0
    items.push({
      ticketKey: ticket.key,
      ticketTitle: ticket.title ?? null,
      entries,
      removedEntries,
      isWriter,
      isChange: isHandoffAffected || hadPrior || verifiedHandoffs.length > 0 || verifiedReleases.length > 0,
      changeReason: note || entries.find(e => e.reason)?.reason || (removedEntries.length > 0 ? '负责人撤销或清空共享部分分工' : (isHandoffAffected ? '共享部分修改权交接' : null)),
      verifiedCommits,
    })
  }

  const afterVerifiedCommits = verifiedCommitKeysFromDecisions(afterArrangement?.decisions, verifiedHandoffs)
  for (const ticket of afterArrangement?.tickets ?? []) {
    if (ticket.key === afterArrangement.rootKey) continue
    pushIfChanged(ticket, beforeByKey.get(ticket.key) ?? null, false, afterVerifiedCommits)
  }
  for (const other of otherUpdates) {
    const otherVerifiedCommits = verifiedCommitKeysFromDecisions(other.next?.decisions, verifiedHandoffs)
    for (const ticket of other.updatedTickets) {
      pushIfChanged(ticket, other.beforeByKey.get(ticket.key) ?? null, true, otherVerifiedCommits)
    }
  }

  // Sync writer issues FIRST, then consumer references.
  return items.sort((a, b) => Number(b.isWriter) - Number(a.isWriter) || a.ticketKey.localeCompare(b.ticketKey))
}

function classifyPlanSyncFailure(result, fallbackMessage) {
  const gapCode = String(result?.gap?.code ?? '')
  const gapMessage = String(result?.gap?.message ?? result?.reason ?? fallbackMessage)
  if (/permission|forbidden|denied|unauthorized|locked/i.test(gapCode) || /无权|无维护权限|无评论权限|禁止评论|只读不能评论/.test(gapMessage)) {
    return { code: 'PLAN_COMMENT_FORBIDDEN', message: `计划评论写入被拒（无权限）：${gapMessage}；未写入的结论不生效，已保留原安排。` }
  }
  if (result?.status === 'needs-decision' || gapCode === 'plan-conflict' || (Array.isArray(result?.conflicts) && result.conflicts.length > 0)) {
    return { code: 'PLAN_SYNC_CONFLICT', message: `计划评论存在并发编辑冲突：${gapMessage}；已保留原安排，禁止静默覆盖。` }
  }
  return { code: 'PLAN_SYNC_FAILED', message: `计划评论未完成写入与核实（${result?.status ?? 'error'}）：${gapMessage}；已保留原安排。` }
}

function partsOfSyncItem(item) {
  return [...new Set([...(item.entries ?? []), ...(item.removedEntries ?? [])].map(entry => normalizeSharedPartKey(entry.part)).filter(Boolean))]
}

function recordPartialSyncHold({ arrangementStore, ref, repoKeys, syncItems, writtenPlans, failedTicket = null, code = 'PLAN_SYNC_FAILED', message = '', nowIso }) {
  if (!Array.isArray(writtenPlans) || writtenPlans.length === 0 || typeof arrangementStore.recordCoordinationSyncHold !== 'function') return
  const required = syncItems.map(item => ({ issueKey: item.ticketKey, parts: partsOfSyncItem(item) }))
  const affectedParts = [...new Set(required.flatMap(req => req.parts))]
  const affectedTickets = [...new Set([...writtenPlans.map(p => p.issueKey), ...required.map(req => req.issueKey)])]
  arrangementStore.recordCoordinationSyncHold({
    id: 'sync-hold-' + crypto.createHash('sha256').update(ref.key + ':' + affectedParts.sort().join(',') + ':' + affectedTickets.sort().join(',')).digest('hex').slice(0, 12),
    repoKey: ref.repoKey,
    repoKeys,
    rootKey: ref.key,
    parts: affectedParts,
    tickets: affectedTickets,
    required,
    writtenPlans: writtenPlans.map(p => ({ issueKey: p.issueKey, status: p.status })),
    failedTicket,
    code,
    reason: message,
    at: nowIso,
  })
}

async function syncAffectedCoordinationPlans({ syncItems, spaceId, workRecordStore, syncIssuePlan, agent }) {
  if (syncItems.length === 0) return []
  if (typeof syncIssuePlan !== 'function') {
    throw new ArrangementError(
      'PLAN_SYNC_REQUIRED',
      '写入或变更共享部分分工必须同步到现有 Issue 计划评论；未接入计划同步能力，未写入的口头结论不生效。',
    )
  }
  const writtenPlans = []
  for (const item of syncItems) {
    const payload = buildCoordinationPlanUpdate({
      targetKey: item.ticketKey,
      ticketTitle: item.ticketTitle,
      spaceId,
      workRecordStore,
      entries: item.entries,
      removedEntries: item.removedEntries ?? [],
      isChange: item.isChange,
      changeReason: item.changeReason,
      verifiedCommits: item.verifiedCommits ?? null,
    })
    if (!payload) continue
    let result
    try {
      result = await syncIssuePlan({
        ...payload,
        agent,
      })
    } catch (error) {
      const classified = classifyPlanSyncFailure({ status: 'error', gap: { code: error?.code ?? 'sync-error', message: error?.message ?? String(error) } }, '计划同步抛错')
      throw new ArrangementError(classified.code, classified.message, { writtenPlans, failedTicket: item.ticketKey, cause: error })
    }
    const ok = Boolean(result && (result.verified === true || result.status === 'verified' || result.status === 'unchanged'))
    if (!ok) {
      const classified = classifyPlanSyncFailure(result, '计划同步未返回 verified')
      throw new ArrangementError(classified.code, classified.message, {
        writtenPlans,
        failedTicket: item.ticketKey,
        conflicts: result?.conflicts ?? [],
        gap: result?.gap ?? null,
        syncResult: result,
      })
    }
    writtenPlans.push({
      issueKey: item.ticketKey,
      isWriter: item.isWriter,
      parts: partsOfSyncItem(item),
      status: result.status,
      comment: result.comment ?? null,
    })
  }
  return writtenPlans
}

function buildCrossRootHandoffUpdates({ allArrangements, candidateRootKey, verifiedHandoffs, repoKeys = null, actorSessionId, nowIso, note }) {
  const updates = new Map()
  for (const handoff of verifiedHandoffs) {
    for (const otherRoot of handoff.affectedOtherRoots ?? []) {
      if (otherRoot === candidateRootKey) continue
      const source = allArrangements.find(item => item.rootKey === otherRoot)
      if (!source) continue
      if (!updates.has(otherRoot)) {
        updates.set(otherRoot, {
          original: source,
          next: structuredClone(source),
          beforeByKey: new Map(source.tickets.map(ticket => [ticket.key, structuredClone(ticket)])),
          updatedTickets: [],
          records: [],
        })
      }
      const bucket = updates.get(otherRoot)
      for (const ticket of bucket.next.tickets) {
        if (!Array.isArray(ticket.coordination)) continue
        for (const entry of ticket.coordination) {
          if (entry.mode !== 'single-writer') continue
          if (normalizeSharedPartKey(entry.part) !== handoff.part) continue
          if (!sameIssueKeyInRepo(entry.writer, handoff.fromWriter, repoKeys)) continue
          entry.writer = handoff.toWriter
          entry.handoffFrom = handoff.fromWriter
          if (handoff.handoffCommit || handoff.head) entry.handoffCommit = handoff.handoffCommit ?? handoff.head
          if (handoff.contract && !entry.contract) entry.contract = handoff.contract
          entry.updatedAt = nowIso
          if (actorSessionId) entry.decidedBy = actorSessionId
          if (note) entry.reason = note
          if (!bucket.updatedTickets.some(item => item.key === ticket.key)) bucket.updatedTickets.push(ticket)
        }
      }
      bucket.records.push(handoff)
    }
  }
  for (const bucket of updates.values()) {
    bucket.next.revision = bucket.original.revision + 1
    bucket.next.updatedAt = nowIso
    bucket.next.decisions = [
      ...(bucket.next.decisions ?? []),
      {
        id: 'decision-handoff-' + bucket.original.revision + '-' + crypto.randomUUID().slice(0, 8),
        type: 'shared-part-handoff',
        actorSessionId,
        note,
        handoffs: bucket.records,
        at: nowIso,
      },
    ]
  }
  return [...updates.values()]
}

export async function executeOwnerArrange({
  listSpaces, workspaceRegistry, intakeStore, executionStore = null, arrangementStore, reworkStore = null, worktreeStore = null, workRecordStore = null, reviewStore = null,
  syncIssuePlan = null, sessionController = undefined, readNativeState = undefined, canAct = null, exec = undefined, agent,
  reference, tickets = undefined, adjustments = [], policy = undefined, note = null, now = new Date(),
}) {
  if (!arrangementStore) throw new ArrangementError('ARRANGEMENT_STORE_REQUIRED', '负责人安排存储未接入。')
  const ref = parseRef(reference)
  const { space, repo } = ownerCaller({ listSpaces, workspaceRegistry, agent, ref })
  if (typeof canAct === 'function' && !canAct(space.id)) {
    throw new ArrangementError('SPACE_ARRANGE_LIFECYCLE_INACTIVE', 'Hive 或该空间当前已暂停或停用，拒绝修改安排或释放写权。')
  }
  const initialSpaces = typeof listSpaces === 'function' ? (listSpaces({ includeArchived: true }) ?? []) : []
  const initialWorktrees = typeof worktreeStore?.list === 'function' ? (worktreeStore.list() ?? []) : []
  const repoIdentity = await readRepoIdentity(repo?.workspacePath, exec)
  const initialMatchSets = resolveMatchSets({
    repoKey: ref.repoKey,
    repoIdentity,
    workspacePath: repo?.workspacePath ?? null,
    spaces: initialSpaces,
    worktrees: initialWorktrees,
  })
  const lockKey = [...initialMatchSets.repoIdentities].sort()[0]
    ?? [...initialMatchSets.workspacePaths].sort()[0]
    ?? [...initialMatchSets.repoKeys].sort()[0]
    ?? canonicalRepoKey(ref.repoKey)
    ?? ref.repoKey
  return withRepoLock(lockKey, async () => {
    const nowIso = iso(now)
    const context = findPlanContext(intakeStore, ref)
    if (!context) throw new ArrangementError('ITERATION_NOT_FOUND', `${ref.key} 尚未被 Hive 接管并保存执行计划，无法安排下级任务。`)
    if (context.rootRecord.spaceId !== space.id) throw new ArrangementError('SPACE_ACCESS_DENIED', '原计划不属于当前负责人的空间，拒绝跨空间安排。')
    const candidates = new Map(descendantsOf(context, ref).map(item => [item.key, item]))
    const existing = arrangementStore.getByRoot(ref.key)
    const model = modelOf(agent)
    const ownerId = repo?.owner?.id ?? null
    const sessionId = agent?.session?.id ?? null
    const inputTickets = Array.isArray(tickets) ? tickets : []
    const inputAdjustments = Array.isArray(adjustments) ? adjustments : []
    const priorityUpdates = []
    const releaseRequests = []

    const commitAndSummarize = async ({ candidate, beforeArrangement, added, preflightReleases = [], deferredReleaseRequests = [], priorityChanged }) => {
      const latestSpaces = typeof listSpaces === 'function' ? (listSpaces({ includeArchived: true }) ?? []) : []
      const latestWorktrees = typeof worktreeStore?.list === 'function' ? (worktreeStore.list() ?? []) : []
      const matchSets = resolveMatchSets({
        repoKey: ref.repoKey,
        repoIdentity,
        workspacePath: repo?.workspacePath ?? null,
        spaces: latestSpaces,
        worktrees: latestWorktrees,
      })
      const repoKeys = [...matchSets.repoKeys]
      const latestArrangements = typeof arrangementStore.list === 'function' ? (arrangementStore.list() ?? []) : []
      const { handoffs, releases } = validateRepoCoordination({ candidateArrangement: candidate, allArrangements: latestArrangements, repoKeys })
      const verifiedHandoffs = handoffs.length > 0
        ? await verifyWriterHandoffs({ handoffs, executionStore, worktreeStore, readNativeState, sessionController, exec, nowIso })
        : []
      const verifiedReleases = releases.length > 0
        ? await verifyWriterHandoffs({ handoffs: releases, executionStore, worktreeStore, readNativeState, sessionController, exec, nowIso })
        : []
      const otherUpdates = verifiedHandoffs.length > 0
        ? buildCrossRootHandoffUpdates({ allArrangements: latestArrangements, candidateRootKey: ref.key, verifiedHandoffs, repoKeys, actorSessionId: sessionId, nowIso, note })
        : []

      let candidateToSave = candidate
      if (verifiedHandoffs.length > 0 || verifiedReleases.length > 0) {
        let nextTickets = candidate.tickets
        if (verifiedHandoffs.length > 0) {
          nextTickets = candidate.tickets.map(ticket => {
            if (!Array.isArray(ticket?.coordination) || ticket.coordination.length === 0) return ticket
            let ticketChanged = false
            const nextCoord = ticket.coordination.map(entry => {
              if (entry?.mode !== 'single-writer') return entry
              const matched = verifiedHandoffs.find(handoff =>
                normalizeSharedPartKey(entry.part) === handoff.part
                && sameIssueKeyInRepo(entry.writer, handoff.toWriter, repoKeys)
                && (sameIssueKeyInRepo(entry.handoffFrom, handoff.fromWriter, repoKeys)
                  || sameIssueKeyInRepo(ticket.key, handoff.fromWriter, repoKeys)
                  || sameIssueKeyInRepo(ticket.key, handoff.toWriter, repoKeys)),
              )
              if (!matched) return entry
              const verifiedCommit = matched.handoffCommit ?? matched.head ?? null
              const nextEntry = { ...entry }
              let entryChanged = false
              if (verifiedCommit && nextEntry.handoffCommit !== verifiedCommit) {
                nextEntry.handoffCommit = verifiedCommit
                entryChanged = true
              }
              if (matched.contract && !nextEntry.contract) {
                nextEntry.contract = matched.contract
                entryChanged = true
              }
              if (!entryChanged) return entry
              ticketChanged = true
              return nextEntry
            })
            return ticketChanged ? { ...ticket, coordination: nextCoord } : ticket
          })
        }
        const extraDecisions = []
        if (verifiedHandoffs.length > 0) {
          extraDecisions.push({
            id: 'decision-handoff-' + (beforeArrangement?.revision ?? 0) + '-' + crypto.randomUUID().slice(0, 8),
            type: 'shared-part-handoff',
            actorSessionId: sessionId,
            note,
            handoffs: verifiedHandoffs,
            at: nowIso,
          })
        }
        if (verifiedReleases.length > 0) {
          extraDecisions.push({
            id: 'decision-release-' + (beforeArrangement?.revision ?? 0) + '-' + crypto.randomUUID().slice(0, 8),
            type: 'shared-part-release',
            actorSessionId: sessionId,
            note,
            releases: verifiedReleases,
            at: nowIso,
          })
        }
        candidateToSave = {
          ...candidate,
          tickets: nextTickets,
          decisions: [...(candidate.decisions ?? []), ...extraDecisions],
        }
      }

      // Query same-repo active issues ONCE covering BOTH cross-root and same-root siblings.
      const sameRepoActiveAll = await queryRepoActiveIssues({
        ref, repo, repoIdentity, spaces: latestSpaces, intakeStore, arrangementStore, executionStore, worktreeStore, workRecordStore, reviewStore, exec, nowIso,
      })
      const overlapAssessment = assessSharedPartCoordination({
        targetTickets: candidateToSave.tickets,
        activeIssues: sameRepoActiveAll.items,
        allArrangements: latestArrangements,
        repoKey: ref.repoKey,
        repoKeys,
      })

      // Sync existing Issue plan comments BEFORE committing arrangement state.
      const syncItems = collectChangedPlanSyncItems({
        beforeArrangement,
        afterArrangement: candidateToSave,
        otherUpdates,
        verifiedHandoffs,
        verifiedReleases,
        repoKeys,
        note,
      })
      let planSync
      try {
        planSync = await syncAffectedCoordinationPlans({
          syncItems,
          spaceId: space.id,
          workRecordStore,
          syncIssuePlan,
          agent,
        })
      } catch (error) {
        recordPartialSyncHold({
          arrangementStore, ref, repoKeys, syncItems,
          writtenPlans: error?.writtenPlans,
          failedTicket: error?.failedTicket ?? null,
          code: error?.code ?? 'PLAN_SYNC_FAILED',
          message: error?.message ?? '计划同步未完成',
          nowIso,
        })
        throw error
      }

      // Validate all revisions and repo-wide invariants, then save candidate + cross-root updates atomically.
      // If remote plans were already written and atomic commit fails (e.g. revision conflict),
      // persist a sync hold so the scheduler cannot dispatch on stale local state.
      let saved
      try {
        const batch = [
          { record: candidateToSave, expectedRevision: beforeArrangement ? beforeArrangement.revision : null },
          ...otherUpdates.map(other => ({ record: other.next, expectedRevision: other.original.revision })),
        ]
        const beforeCommit = nextArrangements => {
          validateRepoCoordination({ candidateArrangement: candidateToSave, allArrangements: nextArrangements, repoKeys })
        }
        if (typeof arrangementStore.putMany === 'function') {
          saved = arrangementStore.putMany(batch, { beforeCommit })[0]
        } else if (otherUpdates.length > 0) {
          throw new ArrangementError('ARRANGEMENT_STORE_ATOMIC_REQUIRED', '跨主单交接需要支持原子批量保存（putMany）的安排存储。')
        } else {
          saved = arrangementStore.put(candidateToSave, {
            expectedRevision: beforeArrangement ? beforeArrangement.revision : null,
            beforeCommit,
          })
        }
      } catch (error) {
        recordPartialSyncHold({
          arrangementStore, ref, repoKeys, syncItems,
          writtenPlans: planSync,
          failedTicket: null,
          code: error?.code ?? 'ARRANGEMENT_COMMIT_FAILED',
          message: `远端计划已写入但本地安排提交失败（${error?.message ?? error}）；重查同步完成前禁止按旧分工发放写权。`,
          nowIso,
        })
        throw error
      }
      if (planSync.length > 0 && typeof arrangementStore.clearCoordinationSyncHolds === 'function') {
        const repoKeySet = new Set(repoKeys.map(canonicalRepoKey))
        const verifiedByTicket = planSync.map(entry => ({
          issueKey: entry.issueKey,
          parts: new Set((entry.parts ?? []).map(normalizeSharedPartKey)),
        }))
        const coversTicketPart = (issueKey, part) => verifiedByTicket.some(entry =>
          sameIssueKeyInRepo(entry.issueKey, issueKey, repoKeySet) && entry.parts.has(normalizeSharedPartKey(part)),
        )
        arrangementStore.clearCoordinationSyncHolds(hold => {
          const holdRepos = [hold.repoKey, ...(Array.isArray(hold.repoKeys) ? hold.repoKeys : [])].map(canonicalRepoKey)
          if (!holdRepos.some(k => repoKeySet.has(k))) return false
          const required = Array.isArray(hold.required) && hold.required.length > 0
            ? hold.required
            : (Array.isArray(hold.tickets) ? hold.tickets : []).map(issueKey => ({ issueKey, parts: Array.isArray(hold.parts) ? hold.parts : [] }))
          if (required.length === 0) return false
          return required.every(req =>
            Array.isArray(req.parts) && req.parts.length > 0
              ? req.parts.every(part => coversTicketPart(req.issueKey, part))
              : verifiedByTicket.some(entry => sameIssueKeyInRepo(entry.issueKey, req.issueKey, repoKeySet)),
          )
        })
      }
      // Release old shared worktree writer locks ONLY after conflict checks, quiescence, plan sync, and atomic save succeed.
      const writerReleases = deferredReleaseRequests.length > 0
        ? await releaseArrangedWriters({ releaseRequests: deferredReleaseRequests, space, existing: saved, intakeStore, executionStore, worktreeStore, exec, note })
        : preflightReleases.map(({ willRelease: _w, ...rest }) => rest)
      const marked = saved.tickets.filter(ticket => priorityUpdates.some(update => update.key === ticket.key && update.priority === ticket.priority))
      const appliedPriority = (priorityUpdates.length > 0 || priorityChanged)
        ? persistPriorityChanges({ intakeStore, tickets: marked, agent, model })
        : []
      const evaluated = evaluate({ arrangement: saved, intakeStore, executionStore, reworkStore, now: nowIso })
      const report = buildOwnerSummaryReport({ arrangement: saved, evaluation: evaluated, intakeStore, executionStore, reworkStore })
      const sameRepoActive = (!beforeArrangement || added.length > 0 || syncItems.length > 0)
        ? withoutSameRootChildren(sameRepoActiveAll, ref.key)
        : null
      return {
        found: true,
        created: !beforeArrangement,
        changed: true,
        reused: false,
        arrangement: evaluated,
        report,
        appliedPriority,
        ...(writerReleases.length ? { writerReleases } : {}),
        ...(sameRepoActive ? { sameRepoActive } : {}),
        sameRepoActiveAll,
        overlapAssessment,
        ...(verifiedHandoffs.length ? { handoffs: verifiedHandoffs } : {}),
        ...(verifiedReleases.length ? { releases: verifiedReleases } : {}),
        ...(planSync.length ? { planSync } : {}),
      }
    }

    if (!existing) {
      if (inputTickets.some(raw => raw?.releaseWriter === true) || inputAdjustments.some(raw => raw?.releaseWriter === true)) {
        throw new ArrangementError('ARRANGEMENT_NOT_FOUND', `${ref.key} 尚无负责人安排，不能释放共享写入锁。`)
      }
      const selected = Array.isArray(tickets) ? inputTickets : [...candidates.values()].map(item => ({ reference: item.key }))
      if (selected.length === 0) throw new ArrangementError('OWNER_ARRANGE_CHILDREN_REQUIRED', '至少需要一项原计划内的独立下级任务；正式子单先按授权拆分或接管。')
      const seen = new Set()
      const specs = selected.map((raw, index) => {
        const childRef = resolveRef(raw)
        if (childRef.key === ref.key) throw new ArrangementError('SUMMARY_NOT_EXECUTABLE', '原单承担汇总，不进入执行安排。')
        if (childRef.repoKey !== ref.repoKey) throw new ArrangementError('OWNER_ARRANGE_CROSS_REPO_FORBIDDEN', '仓内并行安排只能使用原仓库工单。')
        if (!candidates.has(childRef.key)) throw new ArrangementError('ARRANGEMENT_TICKET_NOT_IN_SCOPE', `${childRef.key} 不在本次原计划的已纳入范围内；不能覆盖既有归属或越过授权拆分。`)
        if (seen.has(childRef.key)) throw new ArrangementError('ARRANGEMENT_TICKET_DUPLICATE', `同一工单重复安排：${childRef.key}`)
        seen.add(childRef.key)
        const priority = priorityOfRaw(raw)
        if (priority !== undefined) priorityUpdates.push({ key: childRef.key, priority })
        const intakeRecord = intakeStore?.getTakeover?.({ repoKey: childRef.repoKey, number: childRef.number }) ?? null
        const spec = specFromItem({ item: candidates.get(childRef.key), raw, intakeRecord, index, ref, now: nowIso, actorSessionId: sessionId })
        validateSharedSourceWorktree({ worktreeStore, space, repoKey: ref.repoKey, sharedDelivery: spec.sharedDelivery })
        return spec
      })
      const record = createOwnerArrangement({
        spaceId: space.id, repoKey: ref.repoKey, rootKey: ref.key, rootTitle: context.target.title ?? repo?.owner?.displayName ?? null,
        ownerId, ownerSessionId: sessionId, managerSessionId: callerManagerId(intakeStore, ref, context.rootRecord),
        tickets: specs, policy: policy ?? {}, now: nowIso,
      })
      return commitAndSummarize({ candidate: record, beforeArrangement: null, added: specs.map(s => s.key), preflightReleases: [], deferredReleaseRequests: [], priorityChanged: false })
    }

    // Update an existing owner arrangement. Adjustments never alter requirements or ticket ownership.
    let base = structuredClone(existing)
    const added = []
    for (const raw of inputTickets) {
      const childRef = resolveRef(raw)
      validateCandidateKey(childRef, candidates, ref.key)
      if (childRef.repoKey !== ref.repoKey) throw new ArrangementError('OWNER_ARRANGE_CROSS_REPO_FORBIDDEN', '仓内并行安排只能使用原仓库工单。')
      const found = base.tickets.find(ticket => ticket.key === childRef.key)
      if (raw.releaseWriter === true) releaseRequests.push({ ref: childRef, note: raw.note ?? null })
      if (found) {
        if (hasOtherAdjustmentFields(raw) || raw.releaseWriter !== true) inputAdjustments.push(explicitAdjustmentFromRaw(raw))
        if (raw.priority !== undefined) priorityUpdates.push({ key: childRef.key, priority: raw.priority })
        continue
      }
      const intakeRecord = intakeStore?.getTakeover?.({ repoKey: childRef.repoKey, number: childRef.number }) ?? null
      const normalized = normalizeTicket(
        specFromItem({ item: candidates.get(childRef.key), raw, intakeRecord, index: base.tickets.length, ref, now: nowIso, actorSessionId: sessionId }),
        { rootKey: ref.key, repoKey: ref.repoKey, sequence: base.tickets.length, now: nowIso },
      )
      validateSharedSourceWorktree({ worktreeStore, space, repoKey: ref.repoKey, sharedDelivery: normalized.sharedDelivery })
      base.tickets.push(normalized); added.push(normalized.key)
      if (raw.priority !== undefined) priorityUpdates.push({ key: childRef.key, priority: raw.priority })
    }
    const normalizedAdjustments = []
    for (const raw of inputAdjustments) {
      if (!raw || typeof raw !== 'object' || !raw.reference) throw new ArrangementError('ARRANGEMENT_TICKET_INVALID', '每项调整必须带完整工单 reference。')
      const childRef = parseRef(raw.reference)
      if (childRef.key === ref.key) throw new ArrangementError('SUMMARY_NOT_EXECUTABLE', '原单承担汇总，不能调整其执行属性；请调整下级任务。')
      if (!base.tickets.some(ticket => ticket.key === childRef.key)) throw new ArrangementError('ARRANGEMENT_TICKET_NOT_FOUND', `${childRef.key} 不在本次负责人安排内，不能调整。`)
      if (raw.releaseWriter === true) {
        releaseRequests.push({ ref: childRef, note: raw.note ?? null })
        if (!hasOtherAdjustmentFields(raw)) continue
      }
      if (raw.priority !== undefined) { if (!Number.isFinite(raw.priority)) throw new ArrangementError('ARRANGEMENT_PRIORITY_INVALID', '人工优先级必须是有限数字。'); priorityUpdates.push({ key: childRef.key, priority: raw.priority }) }
      const intakeRecord = intakeStore?.getTakeover?.({ repoKey: childRef.repoKey, number: childRef.number }) ?? null
      const adjustment = { ...explicitAdjustmentFromRaw(raw), reference: childRef.key }
      if (isNoWorktreeMode(intakeRecord)) adjustment.noWorktree = true
      if (adjustment.sharedDelivery !== undefined) {
        const normalizedShared = normalizeSharedDeliveryOption(adjustment.sharedDelivery, { repoKey: childRef.repoKey, ticketKey: childRef.key })
        validateSharedSourceWorktree({ worktreeStore, space, repoKey: ref.repoKey, sharedDelivery: normalizedShared })
        adjustment.sharedDelivery = normalizedShared
      }
      normalizedAdjustments.push(adjustment)
    }
    let updated = updateOwnerArrangement({ arrangement: base, actorSessionId: sessionId, note, adjustments: normalizedAdjustments, policy: policy !== undefined ? policy : null, now: nowIso })
    // Read-only preflight validates lock ownership, quiescence, and clean worktree WITHOUT releasing the lock yet.
    const preflightReleases = await preflightArrangedWriterReleases({ releaseRequests, space, existing: updated, intakeStore, executionStore, worktreeStore, readNativeState, sessionController, exec, nowIso })
    const willReleaseAny = preflightReleases.some(item => item.willRelease === true)
    const policyChanged = policy !== undefined && JSON.stringify(updated.policy) !== JSON.stringify(existing.policy)
    if (added.length > 0 || policyChanged || willReleaseAny) {
      const plannedReleases = preflightReleases.filter(item => item.willRelease === true).map(({ issueKey, worktreeId, path: wtPath, branch }) => ({ issueKey, worktreeId, path: wtPath, branch }))
      if (!updated.changed) {
        updated = { ...updated, revision: existing.revision + 1, updatedAt: nowIso, decisions: [...(updated.decisions ?? []), { id: 'decision-added-' + existing.revision, type: willReleaseAny ? 'shared-writer-release' : 'owner-arrangement-update', actorSessionId: sessionId, note, added, ...(willReleaseAny ? { plannedReleases } : {}), at: nowIso }] }
      } else if (willReleaseAny) {
        updated.decisions = [...(updated.decisions ?? []), { id: 'decision-writer-' + existing.revision, type: 'shared-writer-release', actorSessionId: sessionId, note, plannedReleases, at: nowIso }]
      }
    }
    const beforeTickets = new Map(existing.tickets.map(ticket => [ticket.key, ticket]))
    const priorityChanged = updated.tickets.some(ticket => (beforeTickets.get(ticket.key)?.priority ?? ticket.priority) !== ticket.priority)
    if (!updated.changed && added.length === 0 && !policyChanged && !priorityChanged && !willReleaseAny) {
      const evaluated = evaluate({ arrangement: existing, intakeStore, executionStore, reworkStore, now: nowIso })
      const report = buildOwnerSummaryReport({ arrangement: existing, evaluation: evaluated, intakeStore, executionStore, reworkStore })
      const writerReleases = preflightReleases.map(({ willRelease: _w, ...rest }) => rest)
      return { found: true, created: false, changed: false, reused: true, arrangement: evaluated, report, appliedPriority: [], ...(writerReleases.length ? { writerReleases } : {}) }
    }
    const { changed: _changed, ...toSave } = updated
    const candidate = { ...toSave, revision: existing.revision + 1, updatedAt: nowIso }
    return commitAndSummarize({ candidate, beforeArrangement: existing, added, preflightReleases, deferredReleaseRequests: willReleaseAny ? releaseRequests : [], priorityChanged })
  })
}

export async function executeOwnerReviewAdvice({
  listSpaces, workspaceRegistry, intakeStore, executionStore = null, arrangementStore, reworkStore = null, agent,
  reference, adviceId, decision, note = null, now = new Date(),
}) {
  const ref = parseRef(reference)
  const { space } = ownerCaller({ listSpaces, workspaceRegistry, agent, ref })
  const existing = arrangementStore.getByRoot(ref.key)
  if (!existing) throw new ArrangementError('ARRANGEMENT_NOT_FOUND', `${ref.key} 尚无负责人平行安排。`)
  if (existing.spaceId !== space.id) throw new ArrangementError('SPACE_ACCESS_DENIED', '安排的所属空间与当前负责人空间不一致，拒绝跨空间复核建议。')
  const nowIso = iso(now)
  const result = applyExecutorAdvice({ arrangement: existing, adviceId, decision, actorSessionId: agent?.session?.id ?? null, note, now: nowIso })
  const { adviceEntry, changed: appliedChange, ...next } = result
  next.revision = existing.revision + 1; next.updatedAt = nowIso
  const saved = arrangementStore.put(next, { expectedRevision: existing.revision })
  let priorityApplied = []
  if (decision === 'accept' && adviceEntry.kind === 'priority') {
    const ticket = saved.tickets.find(item => item.key === adviceEntry.ticketKey)
    if (ticket) {
      const item = intakeStore.getTakeover?.({ repoKey: ticket.repoKey, number: ticket.number })
      if (item && item.queue?.manualPriority !== ticket.priority) {
        intakeStore.setManualPriority({ repoKey: ticket.repoKey, number: ticket.number, priority: ticket.priority, sessionId: agent.session.id, model: modelOf(agent) })
        priorityApplied = [{ key: ticket.key, priority: ticket.priority }]
      }
    }
  }
  const evaluated = evaluate({ arrangement: saved, intakeStore, executionStore, reworkStore, now: nowIso })
  const report = buildOwnerSummaryReport({ arrangement: saved, evaluation: evaluated, intakeStore, executionStore, reworkStore })
  return { found: true, changed: Boolean(appliedChange), advice: adviceEntry, arrangement: evaluated, report, appliedPriority: priorityApplied }
}

export async function executeExecutorSuggestAdjustment({
  listSpaces, intakeStore, executionStore, arrangementStore, agent, reference, kind, note = null, payload = {}, now = new Date(),
}) {
  const ref = parseRef(reference)
  if (!executionStore || typeof executionStore.getByIssue !== 'function') throw new ArrangementError('EXECUTION_STORE_REQUIRED', '执行建议需要执行登记存储。')
  const existing = arrangementStore.findByTicket(ref.key)
  if (!existing) throw new ArrangementError('ARRANGEMENT_NOT_FOUND', `${ref.key} 尚无负责人安排，无法提出安排建议。`)
  const ticket = existing.tickets.find(item => item.key === ref.key)
  if (!ticket || ref.key === existing.rootKey) throw new ArrangementError('ARRANGEMENT_TICKET_NOT_FOUND', '只有执行子单可以提出安排建议，汇总原单不执行。')
  const execution = executionStore.getByIssue(ref.repoKey, ref.number)
  if (!execution) throw new ArrangementError('EXECUTOR_SESSION_REQUIRED', `${ref.key} 尚无已登记执行会话，不能作为执行者提建议。`)
  const sid = agent?.session?.id ?? null
  const header = agent?.session?.header ?? null
  const subagent = !header || Boolean(header.parentSession) || header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0
  const registered = execution.sessionId === sid && execution.spaceId === existing.spaceId && execution.repoKey === ref.repoKey && execution.number === ref.number
  if (!sid || subagent || !registered) throw new ArrangementError('EXECUTOR_SESSION_REQUIRED', `${ref.key} 当前有效执行者会话与登记不符（或属于其他空间/子代理），不能代替其他执行者建议。`)
  const space = (listSpaces() ?? []).find(item => item.id === existing.spaceId)
  if (!space || (space.lifecycle?.state ?? 'active') !== 'active') throw new ArrangementError('SPACE_ARRANGE_LIFECYCLE_INACTIVE', '空间已暂停或归档，不接收新的安排建议。')
  const nowIso = iso(now)
  const safePayload = structuredClone(payload && typeof payload === 'object' ? payload : {})
  if (kind === 'after' && Array.isArray(safePayload.after)) {
    safePayload.after = safePayload.after.map(value => { try { return parseRef(value).key } catch { throw new ArrangementError('ADVICE_PAYLOAD_INVALID', `顺序建议包含无效工单引用：${value}`) } })
  }
  const result = recordExecutorAdvice({ arrangement: existing, ticketKey: ref.key, authorSessionId: sid, kind, note, payload: safePayload, now: nowIso })
  const { adviceEntry, ...next } = result
  next.revision = existing.revision + 1; next.updatedAt = nowIso
  const saved = arrangementStore.put(next, { expectedRevision: existing.revision })
  const evaluated = evaluate({ arrangement: saved, intakeStore, executionStore, now: nowIso })
  return { found: true, status: 'pending', advice: adviceEntry, arrangementRevision: saved.revision, arrangement: evaluated, summary: { dispatchable: evaluated.dispatchable, backlog: evaluated.backlog, pendingAdvice: saved.advice.filter(item => item.status === 'pending').length } }
}

export async function executeManagerSummaryResults({ listSpaces, workspaceRegistry = null, intakeStore, executionStore = null, arrangementStore, reworkStore = null, agent, reference, now = new Date(), resultOf = null }) {
  const ref = parseRef(reference)
  const existing = arrangementStore.getByRoot(ref.key) ?? arrangementStore.findByTicket(ref.key)
  if (!existing) throw new ArrangementError('ARRANGEMENT_NOT_FOUND', `${ref.key} 尚无负责人安排与下级结果可汇总。`)
  const sid = agent?.session?.id ?? null
  if (!sid) throw new ArrangementError('ARRANGEMENT_VIEW_FORBIDDEN', '查看汇总需要已登记的原生会话。')
  const space = (listSpaces() ?? []).find(item => item.id === existing.spaceId)
  if (!space) throw new ArrangementError('ARRANGEMENT_VIEW_FORBIDDEN', '安排所属空间不存在或已解绑，不能查看下级结果。')
  let callers = []
  if (workspaceRegistry) { try { callers = findCallerRepos({ listSpaces, workspaceRegistry, agent }) } catch { callers = [] } }
  const [host, ownerName, repoName] = existing.repoKey.split('/')
  const spaceMember = callers.some(({ space: candidateSpace }) => candidateSpace?.id === existing.spaceId)
  const ownerAllowed = callers.some(({ space: candidateSpace, repo: candidate }) => candidateSpace?.id === existing.spaceId && candidate?.owner?.sessionId === sid
    && candidate?.remote?.host === host && candidate?.remote?.owner?.toLowerCase() === ownerName.toLowerCase() && candidate?.remote?.repo?.toLowerCase() === repoName.toLowerCase())
  const direct = intakeStore.getTakeover?.(ref) ?? null
  let managerId = space.managerSessionId ?? null
  if (!managerId) {
    const claims = new Set()
    try {
      for (const record of intakeStore.listTakeovers?.() ?? []) {
        if (record?.spaceId === existing.spaceId && typeof record.mainSessionId === 'string' && record.mainSessionId.trim() !== '') claims.add(record.mainSessionId)
      }
    } catch { claims.add('__unreadable__') }
    if (direct?.spaceId === existing.spaceId && typeof direct.mainSessionId === 'string' && direct.mainSessionId.trim() !== '') claims.add(direct.mainSessionId)
    if (claims.size === 1) managerId = [...claims][0]
  }
  const managerAllowed = Boolean(spaceMember && managerId && managerId === sid)
  if (!ownerAllowed && !managerAllowed) throw new ArrangementError('ARRANGEMENT_VIEW_FORBIDDEN', '只有主管分配原单的主管会话或登记负责人可查看下级结果。')
  const evaluated = evaluate({ arrangement: existing, intakeStore, executionStore, reworkStore, now: iso(now) })
  const report = buildOwnerSummaryReport({ arrangement: existing, evaluation: evaluated, intakeStore, executionStore, reworkStore, resultOf })
  return { found: true, report }
}

export function ownerArrangementSummaryForProgress({ arrangementStore, intakeStore, executionStore = null, reworkStore = null, ref, record, now = new Date() }) {
  const arrangement = arrangementStore.getByRoot(ref.key) ?? arrangementStore.findByTicket(ref.key)
  if (!arrangement) return null
  const recordSpaceId = record?.spaceId ?? null
  if (!recordSpaceId || arrangement.spaceId !== recordSpaceId) return { error: '负责人安排所属空间与当前工单记录不一致，拒绝展示。' }
  const evaluated = evaluate({ arrangement, intakeStore, executionStore, reworkStore, now: iso(now) })
  return buildOwnerSummaryReport({ arrangement, evaluation: evaluated, intakeStore, executionStore, reworkStore })
}

export function renderOwnerArrangementResult(value) {
  if (!value?.arrangement && !value?.report && !value?.advice) return '负责人安排无结果。'
  const a = value.arrangement ?? null, report = value.report ?? null
  const lines = []
  const title = report?.title ?? a?.rootTitle ?? a?.rootKey ?? '负责人安排'
  const root = report?.assignedKey ?? a?.rootKey ?? ''
  lines.push(`负责人并行安排 ${title}${root ? '（' + root + '）' : ''} · 修订 ${a?.revision ?? report?.revision ?? '未知'}${value.reused ? ' · 未变更复用' : value.created ? ' · 已建立' : value.changed ? ' · 已调整' : ''}`)
  lines.push(`汇总单 ${root}：仅汇总，不建立执行会话或工作树，不重复执行。`)
  if (a?.backlog) lines.push(`返修积压 ${a.backlog.count}/${a.backlog.threshold}${a.backlog.throttled ? ' · 已缓派新单（在跑、返修和合规续做继续）' : ''}`)
  const children = report?.children ?? a?.tickets?.filter(t => t.key !== a.rootKey) ?? []
  for (const child of children) {
    const state = child.stateLabel ?? child.state
    const extra = child.result ? ` · 结果：${child.result.summary ?? ('原生回合 ' + (child.result.deliveryId ?? '已完成'))}` : ''
    const why = child.gate?.reason ?? child.reason ?? ''
    lines.push(`- ${child.key} · ${state}${extra}${why ? ' · ' + why : ''}`)
    for (const coord of Array.isArray(child.coordination) ? child.coordination : []) {
      const target = coord.writer ? `修改方 ${coord.writer}` : coord.waitFor ? `等待 ${coord.waitFor}${coord.waitStep ? '（' + coord.waitStep + '）' : ''}` : '并行'
      const doNot = coord.doNotModify?.length ? ` · 暂不改：${coord.doNotModify.join(', ')}` : ''
      const resume = coord.resumeWhen ? ` · 何时接续：${coord.resumeWhen}` : ''
      lines.push(`  · 共享部分协调 ${coord.part}：${MODE_LABELS[coord.mode] ?? coord.mode} · ${target}${doNot}${resume}`)
    }
  }
  if (report) lines.push(`下级结果 ${report.counts.resultReady}/${report.counts.total} 已具备；整体${report.complete ? '通过汇总' : '尚未完成（不以部分结果替代整体）'}。`)
  if (value.advice) lines.push(`执行者建议 ${value.advice.id}（${value.advice.kind}）· ${value.advice.status === 'pending' ? '待负责人复核' : value.advice.status === 'accepted' ? '负责人已采纳' : '负责人未采纳'}${value.advice.note ? ' · ' + value.advice.note : ''}`)
  if (Array.isArray(value.writerReleases) && value.writerReleases.length > 0) {
    for (const rel of value.writerReleases) lines.push(`共享写入锁 ${rel.issueKey}：${rel.released ? '已释放' : '未释放（' + (rel.reason ?? 'unknown') + '）'}`)
  }
  if (Array.isArray(value.handoffs) && value.handoffs.length > 0) {
    for (const h of value.handoffs) lines.push(`修改权交接 ${h.part}：${h.fromWriter} → ${h.toWriter}（已核实停改且工作树干净）`)
  }
  if (Array.isArray(value.releases) && value.releases.length > 0) {
    for (const r of value.releases) lines.push(`修改权撤销 ${r.part}：${r.fromWriter}（已核实停改且工作树干净）`)
  }
  if (Array.isArray(value.planSync) && value.planSync.length > 0) {
    for (const ps of value.planSync) lines.push(`计划评论同步 ${ps.issueKey}：${ps.status}${ps.comment?.url ? ' · ' + ps.comment.url : ''}`)
  }
  if (value.overlapAssessment?.summary?.needsVerificationCount > 0) {
    lines.push(`⚠️ 重叠待核实：${value.overlapAssessment.summary.needsVerificationCount} 项（不自动写成整单依赖，请核实后明确协调方式）`)
  }
  if (value.sameRepoActive && Array.isArray(value.sameRepoActive.items) && value.sameRepoActive.items.length > 0) {
    lines.push(renderSameRepoActiveIssues(value.sameRepoActive))
  }
  return lines.join('\n')
}
