import fs from 'node:fs'
import { openReceiptFile } from './receipt-file.js'
import { randomUUID } from 'node:crypto'
import { HISTORY_RETENTION_MS, isHistoryExpired } from './retention.js'

export class ExecutionStoreError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ExecutionStoreError'
    this.code = code
  }
}

const EXECUTION_STATUS = new Set(['preparing', 'prepared', 'dispatched', 'active', 'waiting-input', 'waiting-verification', 'settled', 'failed'])
const SEAT_STATUS = new Set(['held', 'released'])
const SESSION_REASON = new Set(['initial', 'user-requested', 'unrecoverable', 'handover', 'reused', 'unsafe-switch-fallback'])
const HANDOVER_KINDS = new Set(['user-designated', 'owner-transfer'])
const DELIVERY_STATUS = new Set(['requested', 'accepted', 'observed', 'rejected', 'unknown'])
const ACTIVE_BOARD_CONTINUE = new Set(['requested', 'delivered', 'unknown'])
const ACTIVE_HANDOFF_RECALL = new Set(['requested', 'delivered'])

function isActiveOrUnconfirmedDelivery(delivery) {
  if (!delivery || typeof delivery !== 'object') return false
  if (delivery.status === 'requested' || delivery.status === 'unknown') return true
  if (delivery.status === 'rejected') return false
  return !delivery.endKind && (delivery.endSeq === null || delivery.endSeq === undefined)
}

function invalid(reason) {
  throw new Error(`dsh-ghost-hive: invalid execution store (${reason})`)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function slotResources(slot) {
  if (slot?.resources === undefined) return []
  if (!Array.isArray(slot.resources) || slot.resources.some(item => !isNonEmptyString(item))) {
    throw new ExecutionStoreError('SLOT_INVALID', '名额凭据的独占资源必须是字符串数组。')
  }
  return [...new Set(slot.resources)]
}

function validateSeat(seat, index) {
  if (!seat || typeof seat !== 'object') invalid(`seat ${index} missing`)
  if (!isNonEmptyString(seat.id)) invalid(`seat ${index} id`)
  if (!isNonEmptyString(seat.slotId)) invalid(`seat ${index} slot id`)
  if (!SEAT_STATUS.has(seat.status)) invalid(`seat ${index} status`)
  if (!isNonEmptyString(seat.acquiredAt)) invalid(`seat ${index} acquiredAt`)
  if (seat.deliveryId !== null && !isNonEmptyString(seat.deliveryId)) invalid(`seat ${index} delivery id`)
  if (seat.resources !== undefined && (!Array.isArray(seat.resources) || seat.resources.some(item => !isNonEmptyString(item)))) invalid(`seat ${index} resources`)
  if (seat.status === 'released') {
    if (!isNonEmptyString(seat.releasedAt)) invalid(`seat ${index} releasedAt`)
    if (!isNonEmptyString(seat.releaseReason)) invalid(`seat ${index} release reason`)
    if (seat.releaseCount !== 1) invalid(`seat ${index} release count`)
  } else if (seat.releasedAt !== null || seat.releaseCount !== 0) {
    invalid(`seat ${index} unreleased fields`)
  }
}

function validateExecutionRecord(record, ids, issueKeys, dispatchIds) {
    if (!record || !isNonEmptyString(record.id) || ids.has(record.id)) invalid('missing or duplicate id')
    if (!isNonEmptyString(record.spaceId)) invalid('missing space id')
    if (!isNonEmptyString(record.repoKey)) invalid('missing repo key')
    if (!Number.isSafeInteger(record.number) || record.number <= 0) invalid('invalid issue number')
    const issueKey = `${record.repoKey}#${record.number}`
    if (record.issueKey !== issueKey) invalid('issue key mismatch')
    if (!isNonEmptyString(record.dispatchId) || dispatchIds.has(record.dispatchId)) invalid('missing or duplicate dispatch id')
    if (!EXECUTION_STATUS.has(record.status)) invalid('invalid status')
    if (record.worktreeMode !== undefined && record.worktreeMode !== 'worktree' && record.worktreeMode !== 'no-worktree') invalid('invalid worktree mode')
    if (record.workKind !== undefined && record.workKind !== null && !['verification', 'investigation', 'code'].includes(record.workKind)) invalid('invalid work kind')
    if (record.developerSessionIds !== undefined && (!Array.isArray(record.developerSessionIds) || record.developerSessionIds.some(item => !isNonEmptyString(item)))) invalid('invalid developer sessions')
    if (record.verificationTarget !== undefined && record.verificationTarget !== null && (typeof record.verificationTarget !== 'object' || Array.isArray(record.verificationTarget))) invalid('invalid verification target')
    if (record.candidateResolution !== undefined && record.candidateResolution !== null && (typeof record.candidateResolution !== 'object' || Array.isArray(record.candidateResolution))) invalid('invalid candidate resolution')
    if (record.worktreeEscalationReason !== undefined && record.worktreeEscalationReason !== null && !isNonEmptyString(record.worktreeEscalationReason)) invalid('invalid worktree escalation reason')
    if (!Array.isArray(record.seats) || record.seats.length === 0) invalid('missing seats')
    record.seats.forEach(validateSeat)
    const held = record.seats.filter(seat => seat.status === 'held')
    if (held.length > 1 || (held.length === 1 && record.seats.at(-1) !== held[0])) invalid('invalid held seat position')
    if (!Array.isArray(record.sessions)) invalid('missing sessions')
    const recordSessions = new Set()
    if (record.sessionId !== null) {
      if (record.sessions.length === 0) invalid('session without lineage')
      const first = record.sessions[0]
      const last = record.sessions.at(-1)
      if (first.sessionId !== record.originalSessionId) invalid('original session mismatch')
      if (last.sessionId !== record.sessionId) invalid('current session mismatch')
      for (let index = 0; index < record.sessions.length; index += 1) {
        const entry = record.sessions[index]
        if (!isNonEmptyString(entry.sessionId)) invalid('missing lineage session')
        if (index === 0) {
          if (entry.replaces !== null) invalid('initial lineage replacement')
        } else if (entry.replaces !== record.sessions[index - 1].sessionId) {
          invalid('broken lineage chain')
        }
        if (!SESSION_REASON.has(entry.reason)) invalid('invalid lineage reason')
        if (recordSessions.has(entry.sessionId)) invalid('duplicate session in one lineage')
        recordSessions.add(entry.sessionId)
      }
    } else if (record.sessions.length !== 0) {
      invalid('lineage without current session')
    }
    if (record.handovers !== undefined) {
      if (!Array.isArray(record.handovers)) invalid('handovers')
      const handoverIds = new Set()
      for (const handover of record.handovers) {
        if (!handover || !isNonEmptyString(handover.id) || handoverIds.has(handover.id)) invalid('handover id')
        if (!isNonEmptyString(handover.at)) invalid('handover at')
        if (!HANDOVER_KINDS.has(handover.kind)) invalid('handover kind')
        if (!isNonEmptyString(handover.fromSessionId) || !isNonEmptyString(handover.toSessionId)) invalid('handover session')
        if (!isNonEmptyString(handover.deliveryId)) invalid('handover delivery')
        if (typeof handover.reason !== 'string') invalid('handover reason')
        if (handover.verification !== undefined && (typeof handover.verification !== 'object' || handover.verification === null)) invalid('handover verification')
        if (handover.latestConfig !== undefined && (typeof handover.latestConfig !== 'object' || handover.latestConfig === null)) invalid('handover config')
        handoverIds.add(handover.id)
      }
    }
    if (record.autoResendBlocked !== undefined && record.autoResendBlocked !== null && typeof record.autoResendBlocked !== 'boolean') invalid('invalid auto resend block')
    if (record.resume !== undefined && record.resume !== null) {
      const resume = record.resume
      if (typeof resume !== 'object' || typeof resume.fingerprint !== 'string' || resume.fingerprint === ''
        || !Number.isSafeInteger(resume.attempts) || resume.attempts < 0
        || !isNonEmptyString(resume.deliveryId) || !isNonEmptyString(resume.at)
        || !Number.isSafeInteger(resume.checkedCount) || resume.checkedCount < 0) invalid('invalid resume guidance record')
    }
    if (record.handoffRecall !== undefined && record.handoffRecall !== null) {
      const recall = record.handoffRecall
      if (typeof recall !== 'object' || Array.isArray(recall)
        || !['requested', 'delivered', 'blocked', 'resolved'].includes(recall.status)
        || !isNonEmptyString(recall.fingerprint) || !isNonEmptyString(recall.deliveryId)
        || !isNonEmptyString(recall.targetSessionId) || !Number.isSafeInteger(recall.attempts) || recall.attempts < 0
        || !isNonEmptyString(recall.requestedAt)) invalid('invalid handoff recall record')
      if (recall.attempts !== 0 && recall.attempts < 1) invalid('invalid handoff recall record')
    }
    if (record.registeredWait !== undefined && record.registeredWait !== null) {
      const wait = record.registeredWait
      if (typeof wait !== 'object' || Array.isArray(wait) || typeof wait.active !== 'boolean'
        || !isNonEmptyString(wait.kind) || !isNonEmptyString(wait.condition)
        || !isNonEmptyString(wait.sessionId) || !isNonEmptyString(wait.registeredAt)) invalid('invalid registered wait record')
    }
    if (record.switchCheckpoint !== undefined && record.switchCheckpoint !== null) {
      const cp = record.switchCheckpoint
      if (typeof cp !== 'object' || Array.isArray(cp) || typeof cp.active !== 'boolean'
        || !isNonEmptyString(cp.sessionId) || !isNonEmptyString(cp.switchedAt)
        || !cp.progress || typeof cp.progress !== 'object' || Array.isArray(cp.progress)
        || !cp.uncommitted || typeof cp.uncommitted !== 'object' || Array.isArray(cp.uncommitted)
        || typeof cp.uncommitted.clean !== 'boolean' || !Array.isArray(cp.uncommitted.files)
        || !cp.nextEntry || typeof cp.nextEntry !== 'object' || Array.isArray(cp.nextEntry)) invalid('invalid switch checkpoint record')
    }
    const deliveryIds = new Set()
    for (const delivery of record.deliveries) {
      if (!delivery || !isNonEmptyString(delivery.id) || deliveryIds.has(delivery.id)) invalid('missing or duplicate delivery id')
      if (!DELIVERY_STATUS.has(delivery.status)) invalid('invalid delivery status')
      if (delivery.iteration !== undefined && delivery.iteration !== null) {
        if (typeof delivery.iteration.iterationKey !== 'string' || !Number.isSafeInteger(delivery.iteration.revision) || delivery.iteration.revision < 1) invalid('invalid delivery iteration')
      }
      if (delivery.superseded !== undefined) {
        if (!delivery.superseded || typeof delivery.superseded.at !== 'string'
          || !Number.isSafeInteger(delivery.superseded.byRevision) || typeof delivery.superseded.reason !== 'string') invalid('invalid superseded delivery')
      }
      deliveryIds.add(delivery.id)
    }
    if (!record.compaction || !Number.isSafeInteger(record.compaction.count) || record.compaction.count < 0) invalid('invalid compaction record')
    if (record.testRuns !== undefined && (!Array.isArray(record.testRuns) || record.testRuns.some(run =>
      !run || !isNonEmptyString(run.rootCallId) || !Number.isSafeInteger(run.callSeq) || run.callSeq < 0
      || !isNonEmptyString(run.sessionId) || !isNonEmptyString(run.cwd) || !isNonEmptyString(run.branch)
      || !/^[0-9a-f]{64}$/.test(run.commandDigest) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(run.head)
      || !Number.isInteger(run.exitCode) || run.exitCode < 0 || run.exitCode > 255))) invalid('invalid native test record')
  ids.add(record.id)
  issueKeys.add(issueKey)
  dispatchIds.add(record.dispatchId)
}

function validateDocument(document) {
  if (!document || document.version !== 1 || !Array.isArray(document.executions)) invalid('unsupported format')
  const ids = new Set()
  const issueKeys = new Set()
  const dispatchIds = new Set()
  for (const record of document.executions) {
    validateExecutionRecord(record, ids, issueKeys, dispatchIds)
  }
  if (document.archivedExecutions !== undefined) {
    if (!Array.isArray(document.archivedExecutions)) invalid('invalid archived executions')
    for (const entry of document.archivedExecutions) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) invalid('invalid archived execution entry')
      if (!isNonEmptyString(entry.archivedAt)) invalid('missing archivedAt')
      if (!isNonEmptyString(entry.adjustmentId)) invalid('missing archive adjustment id')
      if (!isNonEmptyString(entry.reason)) invalid('missing archive reason')
      validateExecutionRecord(entry.record, ids, issueKeys, dispatchIds)
    }
  }
  return document
}

export function openExecutionStore(filePath, { beforeWrite } = {}) {
  const file = openReceiptFile(filePath, { version: 1, executions: [] }, ExecutionStoreError)
  let document = validateDocument(file.document)

  function commit(next) {
    validateDocument(next)
    beforeWrite?.()
    file.persist(next)
    document = next
  }

  function find(repoKey, number) {
    return document.executions.find(item => item.repoKey === repoKey && item.number === number)
  }

  function findArchived(spaceId, repoKey, number, adjustmentId) {
    return (document.archivedExecutions ?? []).find(entry =>
      entry.adjustmentId === adjustmentId
      && entry.record.spaceId === spaceId
      && entry.record.repoKey === repoKey
      && entry.record.number === number)
  }

  function canonicalDirectory(directory) {
    if (!isNonEmptyString(directory)) return null
    try { return fs.realpathSync(directory) } catch { return null }
  }

  return {
    hasSession(sessionId, { includeHistory = false } = {}) {
      // Archived sessions keep their managed role but cannot resolve a live execution.
      const matches = item => item.sessionId === sessionId || (includeHistory && item.sessions.some(entry => entry.sessionId === sessionId))
      return document.executions.some(matches) || (document.archivedExecutions ?? []).some(entry => matches(entry.record))
    },
    list() {
      return structuredClone(document.executions)
    },
    getRetiredExecution({ spaceId, repoKey, number, adjustmentId }) {
      return structuredClone(findArchived(spaceId, repoKey, number, adjustmentId)?.record)
    },
    listArchived() {
      return structuredClone(document.archivedExecutions ?? [])
    },
    getByIssue(repoKey, number) {
      const record = find(repoKey, number)
      return record ? structuredClone(record) : undefined
    },
    getById(id) {
      const record = document.executions.find(item => item.id === id)
      return record ? structuredClone(record) : undefined
    },
    /** Current execution lookup; when cwd is supplied, match the canonical worktree exactly (one session may own issues in several worktrees). */
    getBySession(sessionId, cwd = null) {
      let expected = null
      if (cwd !== null && cwd !== undefined) {
        const raw = typeof cwd === 'object' ? (cwd.cwd ?? cwd.workdir ?? null) : cwd
        expected = canonicalDirectory(raw)
        if (expected === null) return undefined
      }
      const record = document.executions.find(item => item.sessionId === sessionId
        && (expected === null || canonicalDirectory(item.worktreePath) === expected))
      return record ? structuredClone(record) : undefined
    },
    recordTestRun({ executionId, spaceId, sessionId, rootCallId, callSeq, commandDigest, cwd, head, branch, exitCode }) {
      const next = structuredClone(document)
      const record = next.executions.find(item => item.id === executionId)
      if (!record || record.spaceId !== spaceId || record.sessionId !== sessionId || record.branch !== branch) return
      if (isNonEmptyString(record.worktreePath) && canonicalDirectory(record.worktreePath) !== canonicalDirectory(cwd)) return
      const runs = record.testRuns ?? []
      record.testRuns = [...runs.slice(-49), { sessionId, rootCallId, callSeq, commandDigest, cwd, head, branch, exitCode }]
      commit(next)
    },
    /**
     * Register one execution identity per issue and hold one seat for the granted
     * upstream slot. A retry with the same slot reuses the held seat; a later round
     * appends a new seat instead of rewriting the released one.
     */
    acquireSeat({ space, intake, slot }) {
      if (!slot || slot.status !== 'granted' || !isNonEmptyString(slot.slotId)) {
        throw new ExecutionStoreError('SLOT_REQUIRED', '未取得正式任务名额，不登记执行会话。')
      }
      if (intake?.role === 'summary' || intake?.kindConversion?.state === 'summary' || intake?.executableScope === 'summary' || intake?.summary === true) {
        throw new ExecutionStoreError('SUMMARY_EXECUTION_FORBIDDEN', '汇总单不建执行者，不能占用执行名额。')
      }
      if (intake?.scope?.state === 'cancelled' || intake?.cancelled === true) {
        throw new ExecutionStoreError('EXECUTION_SCOPE_CANCELLED', '工单已取消当前执行范围，不能占用执行名额。')
      }
      const issueKey = `${intake.repoKey}#${intake.number}`
      const resources = slotResources(slot)
      if (slot.issueKey !== issueKey || slot.spaceId !== space.id) {
        throw new ExecutionStoreError('SLOT_MISMATCH', `名额凭据 ${slot.slotId} 不属于 ${issueKey}（空间 ${space.id}）。`)
      }
      const existing = find(intake.repoKey, intake.number)
      const now = new Date().toISOString()
      if (existing) {
        if (existing.spaceId !== space.id) {
          throw new ExecutionStoreError('EXECUTION_OWNERSHIP_CONFLICT', `工单 ${issueKey} 已登记给空间 ${existing.spaceId}，拒绝覆盖。`)
        }
        const current = existing.seats.at(-1)
        if (current.status === 'held') {
          if (current.slotId !== slot.slotId) {
            throw new ExecutionStoreError('SEAT_CONFLICT', `工单 ${issueKey} 已持有名额 ${current.slotId}，不能再占用 ${slot.slotId}。`)
          }
          return { record: structuredClone(existing), created: false, seat: structuredClone(current) }
        }
        const next = structuredClone(document)
        const target = next.executions.find(item => item.id === existing.id)
        const seat = { id: `seat-${randomUUID()}`, slotId: slot.slotId, resources, status: 'held', deliveryId: null, acquiredAt: now, releasedAt: null, releaseReason: null, releaseCount: 0, duplicateReleaseAttempts: 0, evidence: null }
        target.seats.push(seat)
        target.updatedAt = now
        commit(next)
        return { record: structuredClone(target), created: false, seat: structuredClone(seat) }
      }
      const seat = { id: `seat-${randomUUID()}`, slotId: slot.slotId, resources, status: 'held', deliveryId: null, acquiredAt: now, releasedAt: null, releaseReason: null, releaseCount: 0, duplicateReleaseAttempts: 0, evidence: null }
      const record = {
        id: `execution-${randomUUID()}`,
        spaceId: space.id,
        spaceName: space.name,
        repoKey: intake.repoKey,
        host: intake.host,
        owner: intake.owner,
        repo: intake.repo,
        number: intake.number,
        issueKey,
        dispatchId: `hive-dispatch-${intake.number}-${randomUUID()}`,
        worktreeId: null,
        worktreePath: null,
        branch: null,
        baseCommit: null,
        sessionId: null,
        originalSessionId: null,
        sessions: [],
        seats: [seat],
        deliveries: [],
        compaction: { count: 0, lastSummarySeq: null, lastEndSeq: null, lastAt: null, lastError: null },
        autoResendBlocked: false,
        resume: null,
        status: 'preparing',
        attempts: 0,
        lastError: null,
        createdAt: now,
        updatedAt: now,
      }
      const next = structuredClone(document)
      next.executions.push(record)
      commit(next)
      return { record: structuredClone(record), created: true, seat: structuredClone(seat) }
    },
    /** Idempotently release the latest held seat; repeated attempts are counted and ignored. */
    releaseSeat(id, { reason, evidence = null }) {
      const existing = document.executions.find(item => item.id === id)
      if (!existing) throw new ExecutionStoreError('EXECUTION_NOT_FOUND', `执行登记不存在：${id}`)
      const current = existing.seats.at(-1)
      if (!current) throw new ExecutionStoreError('SEAT_NOT_FOUND', `执行登记 ${id} 没有名额记录。`)
      if (current.status === 'released') {
        const next = structuredClone(document)
        const target = next.executions.find(item => item.id === id)
        target.seats.at(-1).duplicateReleaseAttempts += 1
        target.updatedAt = new Date().toISOString()
        commit(next)
        return { released: false, seat: structuredClone(target.seats.at(-1)), record: structuredClone(target) }
      }
      if (!isNonEmptyString(reason)) throw new ExecutionStoreError('RELEASE_REASON_REQUIRED', '释放名额必须记录原因。')
      const now = new Date().toISOString()
      const next = structuredClone(document)
      const target = next.executions.find(item => item.id === id)
      const seat = target.seats.at(-1)
      seat.status = 'released'
      seat.releasedAt = now
      seat.releaseReason = reason
      seat.releaseCount = 1
      seat.evidence = evidence
      if (reason.startsWith('settled:') && evidence?.gate?.settled === true && evidence.deliveryId === seat.deliveryId) target.status = 'settled'
      target.updatedAt = now
      commit(next)
      return { released: true, seat: structuredClone(seat), record: structuredClone(target) }
    },
    /**
     * Atomically hand one issue's executor ownership from its current session to a
     * verified target. History is append-only: the old session stays in the lineage
     * and is never deleted or archived here. No caller-side mutation precedes this.
     */
    transferExecutor({ id, fromSessionId, toSessionId, at = new Date().toISOString(), handover, workspaceId = null }) {
      const existing = document.executions.find(item => item.id === id)
      if (!existing) throw new ExecutionStoreError('EXECUTION_NOT_FOUND', `执行登记不存在：${id}`)
      if (existing.sessionId !== fromSessionId) throw new ExecutionStoreError('EXECUTOR_MISMATCH', `工单当前执行会话为 ${existing.sessionId ?? '无'}，不是 ${fromSessionId}；拒绝切换。`)
      if (!isNonEmptyString(toSessionId) || toSessionId === fromSessionId) throw new ExecutionStoreError('HANDOVER_TARGET_INVALID', '接任会话无效或与原执行会话相同。')
      if (!handover || !HANDOVER_KINDS.has(handover.kind) || !isNonEmptyString(handover.deliveryId) || !isNonEmptyString(handover.id)) throw new ExecutionStoreError('HANDOVER_INVALID', '交接记录缺少稳定身份或有效类别。')
      if (existing.sessions.some(entry => entry.sessionId === toSessionId)) throw new ExecutionStoreError('HANDOVER_TARGET_USED', `会话 ${toSessionId} 已在该工单历史中，不能重复接任。`)
      const next = structuredClone(document)
      const target = next.executions.find(item => item.id === id)
      target.sessions.push({ sessionId: toSessionId, openedAt: at, reason: 'handover', replaces: fromSessionId, verifiedAt: at, workspaceId, handoverId: handover.id })
      target.sessionId = toSessionId
      target.handovers = [...(target.handovers ?? []), { ...structuredClone(handover), at }]
      target.updatedAt = at
      commit(next)
      return structuredClone(target)
    },
    /** Apply one controlled transition to an existing registration. Identity and lineage are preserved by callers. */
    update(id, mutate) {
      const index = document.executions.findIndex(item => item.id === id)
      if (index < 0) throw new ExecutionStoreError('EXECUTION_NOT_FOUND', `执行登记不存在：${id}`)
      const next = structuredClone(document)
      mutate(next.executions[index])
      next.executions[index].updatedAt = new Date().toISOString()
      commit(next)
      return structuredClone(next.executions[index])
    },
    /**
     * Mark the deliveries of ONE iteration that predate a requirement revision as
     * stale. Deliveries of another iteration sharing the issue stay untouched.
     */
    supersedeDeliveries({ repoKey, number, iterationKey, belowRevision, reason, at = new Date().toISOString() }) {
      const existing = find(repoKey, number)
      if (!existing) return { record: null, superseded: [] }
      const next = structuredClone(document)
      const target = next.executions.find(item => item.id === existing.id)
      const superseded = []
      for (const delivery of target.deliveries) {
        if (delivery.superseded) continue
        if (delivery.iteration?.iterationKey !== iterationKey) continue
        if ((delivery.iteration?.revision ?? 0) >= belowRevision) continue
        delivery.superseded = { at, byRevision: belowRevision, reason: String(reason ?? '要求已变更') }
        superseded.push(delivery.id)
      }
      if (superseded.length === 0) return { record: structuredClone(existing), superseded }
      target.updatedAt = at
      commit(next)
      return { record: structuredClone(target), superseded }
    },
    /**
     * Archive a cancelled, fully released execution registration so an explicitly
     * verified retake can create a fresh independent execution record without
     * inheriting old manual gates, deliveries, or seats. Idempotent per
     * (spaceId, repoKey, number, adjustmentId). Refuses cross-space records,
     * held seats, or any active/unconfirmed delivery.
     */
    retireCancelledExecution({ spaceId, repoKey, number, adjustmentId } = {}) {
      if (!isNonEmptyString(spaceId) || !isNonEmptyString(repoKey) || !Number.isSafeInteger(number) || number <= 0 || !isNonEmptyString(adjustmentId)) {
        throw new ExecutionStoreError('INVALID_RETIRE_TARGET', '归档已取消执行登记需要有效的空间、仓库、工单号和调整编号。')
      }
      const issueKey = `${repoKey}#${number}`
      const prior = findArchived(spaceId, repoKey, number, adjustmentId)
      if (prior) {
        return { retired: false, alreadyRetired: true, archived: structuredClone(prior) }
      }
      const existing = find(repoKey, number)
      if (!existing) {
        return { retired: false, alreadyRetired: false, archived: null }
      }
      if (existing.spaceId !== spaceId) {
        throw new ExecutionStoreError('EXECUTION_OWNERSHIP_CONFLICT', `工单 ${issueKey} 已登记给空间 ${existing.spaceId}，拒绝归档。`)
      }
      if (existing.seats.some(seat => seat.status !== 'released')) {
        throw new ExecutionStoreError('SEAT_STILL_HELD', `工单 ${issueKey} 仍有未释放席位，拒绝归档。`)
      }
      if (existing.authorizationStop?.active === true && existing.authorizationStop.stopped !== true) {
        throw new ExecutionStoreError('AUTHORIZATION_STOP_PENDING', `工单 ${issueKey} 的授权停止尚未确认停稳，拒绝归档。`)
      }
      if (ACTIVE_BOARD_CONTINUE.has(existing.boardContinue?.status)) {
        throw new ExecutionStoreError('ACTIVE_DELIVERY_PRESENT', `工单 ${issueKey} 仍有未确认的看板继续投递（${existing.boardContinue.status}），拒绝归档。`)
      }
      if (ACTIVE_HANDOFF_RECALL.has(existing.handoffRecall?.status)) {
        throw new ExecutionStoreError('ACTIVE_DELIVERY_PRESENT', `工单 ${issueKey} 仍有未结束的交接召回投递（${existing.handoffRecall.status}），拒绝归档。`)
      }
      const blocking = (existing.deliveries ?? []).find(isActiveOrUnconfirmedDelivery)
      if (blocking) {
        throw new ExecutionStoreError('ACTIVE_DELIVERY_PRESENT', `工单 ${issueKey} 仍有活跃或未确认投递（${blocking.id}:${blocking.status}），拒绝归档。`)
      }
      const next = structuredClone(document)
      const index = next.executions.findIndex(item => item.id === existing.id)
      const [record] = next.executions.splice(index, 1)
      const archived = {
        archivedAt: new Date().toISOString(),
        adjustmentId,
        reason: 'cancelled-retake',
        record,
      }
      next.archivedExecutions = [...(next.archivedExecutions ?? []), archived]
      commit(next)
      return { retired: true, alreadyRetired: false, archived: structuredClone(archived) }
    },
    /**
     * Explicit human-confirmed clear (/hive-clear-data): reset in-memory and
     * persisted execution/seat/delivery records atomically.
     */
    clearAll() {
      commit({ version: 1, executions: [] })
    },
    /**
     * Physically drop expired history while preserving replay-relevant state:
     *  - the latest seat is always kept (held = pending work; released = its
     *    settle proof and the anti-resume marker the scheduler reads);
     *  - a delivery bound to a kept seat is kept (full request key, current
     *    round attribution);
     *  - unknown/rejected deliveries are kept (unknown-write de-duplication and
     *    the manual latch they impose);
     *  - in-flight deliveries without a native end are kept.
     * Only older settled flow is removed. No status, session lineage or issue
     * evidence changes, so nothing is auto-closed, authorized or resumed.
     */
    pruneHistory({ nowMs = Date.now(), retentionMs = HISTORY_RETENTION_MS } = {}) {
      const next = structuredClone(document)
      let seats = 0
      let deliveries = 0
      for (const record of next.executions) {
        const latestSeat = record.seats.at(-1) ?? null
        record.seats = record.seats.filter(seat => {
          if (seat === latestSeat || seat.status === 'held') return true
          if (!isHistoryExpired(seat.releasedAt ?? seat.acquiredAt, nowMs, retentionMs)) return true
          seats += 1
          return false
        })
        const bound = new Set(record.seats.map(seat => seat.deliveryId).filter(id => typeof id === 'string' && id !== ''))
        record.deliveries = record.deliveries.filter(delivery => {
          if (bound.has(delivery.id)) return true
          if (delivery.status === 'unknown' || delivery.status === 'rejected') return true
          if (delivery.endSeq === null) return true
          if (!isHistoryExpired(delivery.acceptedAt ?? delivery.requestedAt, nowMs, retentionMs)) return true
          deliveries += 1
          return false
        })
      }
      if (seats > 0 || deliveries > 0) commit(next)
      return { seats, deliveries }
    },
  }
}
