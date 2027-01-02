import fs from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { parseWorkReference } from '../github-issue.js'
import { spaceLifecycleOf } from '../store.js'
import { allSpaceRepos, repositoryKey } from '../multi-repo.js'
import { evaluateVerificationEvidence, verificationNoticeLines, verificationKindLabel } from '../no-worktree.js'
import { reuseBadgeText } from '../verification-reuse.js'
import {
  activeCoordinationSessionId,
  coordinationSessionRolesInSpace,
  isCoordinationSessionUsable,
  isSessionArchived,
  resolveRootForIntake,
  resolveCoordinationRecipientForIntake,
  rootKeyOfRecord,
} from '../coordination/main-issue-session.js'

export const TASK_RETURN_NOTICE_KIND = 'hive-status'

export function taskReturnHeader(issueKey, duplicate = false) {
  return (duplicate ? '重复回执已去重（未重复计数）。' : '正式任务回传已投递并登记。') + '\n工单：' + issueKey
}

// A successful tool call can also be a duplicate of an earlier delivery.
// Only a fresh receipt for the current ticket can settle this round.
export function isFreshTaskReturn(args, message, issueKey) {
  const part = message?.content?.[0]
  if (!issueKey || message?.isError !== false || part?.type !== 'text' || typeof part.text !== 'string') return false
  try {
    const input = typeof args === 'string' ? JSON.parse(args) : args
    return parseWorkReference(input?.reference).key === issueKey && part.text.startsWith(taskReturnHeader(issueKey) + '\n')
  } catch { return false }
}

export class TaskReturnError extends Error {
  constructor(code, message, details = undefined) {
    super(message)
    this.name = 'TaskReturnError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function shortHash(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 24)
}

function readDocument(filePath) {
  if (!fs.existsSync(filePath)) return { version: 1, receipts: {}, byIssue: {} }
  const doc = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  if (!doc || doc.version !== 1 || typeof doc.receipts !== 'object' || doc.receipts === null
    || typeof doc.byIssue !== 'object' || doc.byIssue === null) {
    throw new TaskReturnError('CORRUPT_LEDGER', `回传台账结构无效：${filePath}`)
  }
  return doc
}

function isSubagentAgent(agent) {
  if (!agent || typeof agent !== 'object') return false
  const header = agent.session?.header ?? agent.header ?? null
  if (header && (header.parentSession || header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0)) return true
  return agent.origin === 'subagent' || agent.isSubagent === true
}

function isCancelledIntake(intake) {
  return intake?.scope?.state === 'cancelled' || intake?.cancelled === true
}

function sessionIdOfAgent(agent) {
  const id = agent?.session?.id ?? agent?.id
  return nonEmptyString(id) ? id.trim() : null
}

function managerSessionFor(store, intakeStore, spaceId, fallback = null) {
  const space = store.getSpace(spaceId)
  const recorded = (intakeStore?.listTakeovers?.() ?? []).find(item => item.spaceId === spaceId && item.mainSessionId)?.mainSessionId
  return space?.managerSessionId ?? recorded ?? fallback
}

/**
 * Formal task return ledger (#196).
 *
 * A managed issue's formal result is routed once to the session that actually
 * manages or requested it (space manager for coordination tasks; the initiating
 * requester session for independently initiated business tasks), and the space
 * manager receives a cumulative batch progress/result summary with evidence.
 *
 * Delivery reuses the non-waking `consult.injectStatus` status channel. Temporary
 * consultations stay in `consult`'s own ledger; major anomalies and pending
 * decisions stay on `reminders.js`'s existing lanes. Tool logs are never read here.
 */
export function createTaskReturnService({ stateDir, store, intakeStore, executionStore = null, consult = null, lifecycle = null, ctx = null, sessionController = null, artifactRoots = null, outputRoot = null }) {
  const filePath = path.join(stateDir, 'task-return.json')
  let doc = readDocument(filePath)

  function persist(next) {
    lifecycle?.requireCurrentLoad?.()
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
    const temp = filePath + '.' + process.pid + '.tmp'
    fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(temp, filePath)
  }

  function assertCanAct(spaceId, receive = false) {
    if (lifecycle && lifecycle.canAct() !== true && !(receive && lifecycle.isManuallyPaused?.())) {
      throw new TaskReturnError('HIVE_DISABLED', 'Hive 当前处于停用窗口或未启用状态，回传操作已拒绝且未写入。')
    }
    const space = store.getSpace(spaceId)
    if (!space) throw new TaskReturnError('SPACE_NOT_FOUND', `空间不存在：${spaceId}`)
    if (spaceLifecycleOf(space) !== 'active') {
      throw new TaskReturnError('SPACE_INACTIVE', `空间「${space.name}」已暂停或归档，回传操作已拒绝且未写入。`)
    }
    return space
  }

  function findIntake(reference) {
    if (!nonEmptyString(reference)) throw new TaskReturnError('REFERENCE_REQUIRED', '必须提供正式工单引用（如 owner/repo#123）。')
    const ref = parseWorkReference(reference)
    if (!ref) throw new TaskReturnError('REFERENCE_INVALID', `无法解析工单引用：${reference}`)
    const record = intakeStore?.getTakeover?.({ repoKey: ref.repoKey, number: ref.number })
    if (!record) throw new TaskReturnError('TASK_NOT_MANAGED', `工单 ${ref.key} 未被 Hive 接管，正式回传仅接受已受管任务。`)
    return record
  }

  function resolveRecipient(space, intake, intakes) {
    const coord = resolveCoordinationRecipientForIntake({ space, intake, intakes, fallback: intake.mainSessionId })
    if (coord.route === 'main-issue-session' && coord.sessionId) return coord
    const spaceManager = managerSessionFor(store, intakeStore, space.id, intake.mainSessionId)
    if (intake.role === 'child' || intake.parentKey) {
      const parent = resolveRootForIntake(intake, intakes)
      const parentManager = space.managerSessionId ?? parent?.mainSessionId ?? spaceManager
      return { sessionId: parentManager, route: 'manager', rootKey: coord.rootKey, coordinationGeneration: null }
    }
    const initiator = intake.takeover?.sessionId ?? intake.mainSessionId
    if (spaceManager && initiator && initiator !== spaceManager) {
      return { sessionId: initiator, route: 'requester', rootKey: coord.rootKey, coordinationGeneration: null }
    }
    return { sessionId: spaceManager ?? initiator, route: 'manager', rootKey: coord.rootKey, coordinationGeneration: null }
  }

  function assertCallerAuthorized({ space, intake, recipientSessionId, fromSessionId, agent, isSubagent }) {
    if (!nonEmptyString(fromSessionId)) throw new TaskReturnError('SESSION_REQUIRED', '必须提供发起回传的原生会话 sessionId。')
    if (isSubagent === true || isSubagentAgent(agent)) {
      throw new TaskReturnError('UNAUTHORIZED_SESSION', '子代理或侧会话不能发起正式任务回传。')
    }
    const managerSession = managerSessionFor(store, intakeStore, space.id, intake.mainSessionId)
    if (fromSessionId === recipientSessionId || fromSessionId === managerSession) return
    const intakes = intakeStore?.listTakeovers?.() ?? []
    const owningRoot = resolveRootForIntake(intake, intakes)
    if (owningRoot && activeCoordinationSessionId(owningRoot) === fromSessionId) return
    const execution = executionStore?.getByIssue?.(intake.repoKey, intake.number)
    if (execution?.sessionId === fromSessionId) return
    const coordination = space.multiRepoMode ? space.coordinationRepo : space.repo
    const coordinationKey = coordination ? repositoryKey(coordination) : null
    const targetRepo = allSpaceRepos(space).find(repo => repositoryKey(repo) === intake.repoKey)
    if (targetRepo && repositoryKey(targetRepo) !== coordinationKey && targetRepo.owner?.sessionId === fromSessionId) return
    throw new TaskReturnError('UNAUTHORIZED_SESSION', `会话 ${fromSessionId} 不是工单 ${intake.repoKey}#${intake.number} 的当前执行者、本仓负责人、实际管理者或发起方，拒绝回传。`)
  }

  function currentRegistry() {
    if (ctx?.workspaceRegistry) return ctx.workspaceRegistry
    try { return ctx?.get?.('workspaceRegistry') ?? null } catch { return null }
  }

  function assertBatchReaderAuthorized(space, { agent, sessionId, isSubagent }) {
    const fromSessionId = (nonEmptyString(sessionId) ? sessionId.trim() : null) ?? sessionIdOfAgent(agent)
    if (!fromSessionId) throw new TaskReturnError('UNAUTHORIZED_SESSION', '缺少原生主会话身份，拒绝读取批次汇总。')
    if (isSubagent === true || isSubagentAgent(agent)) {
      throw new TaskReturnError('UNAUTHORIZED_SESSION', '子代理或侧会话不能读取空间批次汇总。')
    }
    const registry = currentRegistry()
    if (isSessionArchived(registry, fromSessionId)) {
      throw new TaskReturnError('UNAUTHORIZED_SESSION', `会话 ${fromSessionId} 已归档，拒绝读取批次汇总。`)
    }
    const intakes = (intakeStore?.listTakeovers?.() ?? []).filter(item => item.spaceId === space.id)
    const managerSession = managerSessionFor(store, intakeStore, space.id, null)
    if (managerSession && fromSessionId === managerSession) return { kind: 'full' }
    if (allSpaceRepos(space).some(repo => repo.owner?.sessionId === fromSessionId)) return { kind: 'full' }
    const { activeRoots, retiredRoots } = coordinationSessionRolesInSpace(intakes, space.id, fromSessionId)
    const liveActiveRoots = activeRoots.filter(item => !isCancelledIntake(item))
    if (liveActiveRoots.length > 0) {
      if (registry && !isCoordinationSessionUsable(space, fromSessionId, registry)) {
        throw new TaskReturnError('SPACE_ACCESS_DENIED', `主单会话 ${fromSessionId} 已离开协调工作区或已归档，拒绝读取批次汇总。`)
      }
      return { kind: 'scoped', rootKeys: new Set(liveActiveRoots.map(rootKeyOfRecord).filter(Boolean)) }
    }
    if (activeRoots.length > 0 || retiredRoots.length > 0) {
      throw new TaskReturnError('UNAUTHORIZED_SESSION', `会话 ${fromSessionId} 为历史退役或已取消主单会话，拒绝读取空间批次汇总。`)
    }
    if (intakes.some(item => !isCancelledIntake(item) && (item.takeover?.sessionId === fromSessionId || item.mainSessionId === fromSessionId))) return { kind: 'full' }
    if (intakes.some(item => !isCancelledIntake(item) && executionStore?.getByIssue?.(item.repoKey, item.number)?.sessionId === fromSessionId)) return { kind: 'full' }
    if (registry && typeof registry.get === 'function') {
      for (const repo of allSpaceRepos(space)) {
        const ws = registry.get(repo.workspaceId)
        if (ws && Array.isArray(ws.sessionIds) && ws.sessionIds.includes(fromSessionId)) return { kind: 'full' }
      }
    }
    throw new TaskReturnError('SPACE_ACCESS_DENIED', `会话 ${fromSessionId} 不属于空间「${space.name}」，拒绝读取批次汇总。`)
  }

  function assignmentOf(intake) {
    const execution = executionStore?.getByIssue?.(intake.repoKey, intake.number)
    return { intakeId: intake.id, executionId: execution?.id ?? null, deliveryId: execution?.seats?.at(-1)?.deliveryId ?? null }
  }

  function matchesAssignment(receipt, assignment) {
    return receipt != null && receipt.intakeId === assignment.intakeId && receipt.executionId === assignment.executionId
      && receipt.deliveryId === assignment.deliveryId
  }

  function batchSummary(spaceId, scope = null) {
    const space = store.getSpace(spaceId)
    const spaceIntakes = (intakeStore?.listTakeovers?.() ?? []).filter(item => item.spaceId === spaceId)
    const intakes = scope?.kind === 'scoped'
      ? spaceIntakes.filter(item => {
          if (item.standalone) return false
          const key = rootKeyOfRecord(item)
          return (key !== null && scope.rootKeys.has(key))
            || (nonEmptyString(item.parentKey) && scope.rootKeys.has(item.parentKey))
        })
      : spaceIntakes
    const activeIntakes = intakes.filter(item => !isCancelledIntake(item))
    const items = activeIntakes
      .slice()
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.number - b.number))
      .map(item => {
        const issueKey = item.repoKey + '#' + item.number
        const receipt = doc.byIssue[issueKey]
        return matchesAssignment(receipt, assignmentOf(item))
          ? {
              issueKey, title: item.title, status: 'returned', summary: receipt.summary, evidence: [...receipt.evidence],
              recipientSessionId: receipt.recipientSessionId, route: receipt.route, returnedAt: receipt.at,
              ...(receipt.verification ? { verification: structuredClone(receipt.verification) } : {}),
            }
          : { issueKey, title: item.title, status: 'pending' }
      })
    const returnedCount = items.filter(item => item.status === 'returned').length
    return {
      spaceId, spaceName: space?.name ?? '',
      totalManaged: items.length, returnedCount, pendingCount: items.length - returnedCount,
      cancelledCount: intakes.length - activeIntakes.length,
      items,
    }
  }

  function batchNoticeIdFor(spaceId, batch) {
    return 'tr-batch-' + shortHash(spaceId + ':' + batch.items.map(item => item.issueKey + ':' + item.status + ':' + (item.returnedAt ?? '')).join(','))
  }

  function itemNoticeText(receipt) {
    return [
      '[Hive 正式回传] ' + receipt.issueKey + '（' + receipt.title + '）',
      '来源会话：' + receipt.sourceSessionId + '（' + receipt.sourceKind + '）',
      '接收方：' + receipt.recipientSessionId + '（' + (receipt.route === 'requester' ? '任务发起方' : receipt.route === 'main-issue-session' ? '主单协调会话' : '空间主管') + '）',
      ...verificationNoticeLines(receipt.verification),
      '结果：' + receipt.summary,
      '证据入口：',
      ...receipt.evidence.map(entry => '- ' + entry),
    ].join('\n')
  }

  function batchNoticeText(batch) {
    const lines = batch.items.map((item, index) => {
      if (item.status !== 'returned') return (index + 1) + '. ' + item.issueKey + '（待回传）'
      const who = item.route === 'requester' ? '发起方 ' + item.recipientSessionId : '主管 ' + item.recipientSessionId
      const v = item.verification
      const vTag = v
        ? ' [' + verificationKindLabel(v.verificationKind)
          + (v.versionStatus === 'known' ? ' · ' + [v.target?.version, v.target?.commit?.slice(0, 8)].filter(Boolean).join('/') : ' · 结论受限：版本不明')
          + (v.reuse ? ' · ' + reuseBadgeText(v.reuse) : '')
          + (v.versionStatus === 'known' && v.conclusionLimited ? ' · 结论受限' : '')
          + ']'
        : ''
      return (index + 1) + '. ' + item.issueKey + ' → ' + who + vTag + '：' + item.summary + '（证据：' + item.evidence.join('、') + '）'
    })
    return [
      '[Hive 批次汇总] 空间「' + batch.spaceName + '」正式任务进度 ' + batch.returnedCount + '/' + batch.totalManaged + '（已回传 ' + batch.returnedCount + '，待回传 ' + batch.pendingCount + '）',
      ...lines,
    ].join('\n')
  }

  const pending = new Map()
  let epoch = 0
  async function returnResult(input = {}) {
    const intake = findIntake(input.reference)
    const assignment = input.assignment ?? assignmentOf(intake)
    const keys = ['space:' + intake.spaceId]
    if (nonEmptyString(input.receiptId)) keys.push('receipt:' + input.receiptId.trim())
    const version = epoch
    const run = Promise.allSettled(keys.map(key => pending.get(key))).then(() => {
      if (version !== epoch) throw new TaskReturnError('CLEARED', '回传数据已清除。')
      return returnLocked(input, version, assignment)
    })
    for (const key of keys) pending.set(key, run)
    try { return await run } finally {
      for (const key of keys) if (pending.get(key) === run) pending.delete(key)
    }
  }

  async function returnLocked(input, version, assignment) {
    const intake = findIntake(input.reference)
    const space = assertCanAct(intake.spaceId, true)
    const paused = lifecycle?.isManuallyPaused?.() === true
    const checkAssignment = latest => {
      if (!isDeepStrictEqual(assignment, assignmentOf(latest))) throw new TaskReturnError('RECEIPT_CONFLICT', '原交办已变化，不能用旧回执确认当前任务。')
    }
    if (isCancelledIntake(intake)) {
      throw new TaskReturnError('TASK_CANCELLED', `工单 ${intake.repoKey}#${intake.number} 已取消，不接受正式回传且未写入。`)
    }
    const summary = typeof input.summary === 'string' ? input.summary.trim() : ''
    if (!summary) throw new TaskReturnError('SUMMARY_REQUIRED', '正式回传必须提供非空结果摘要 summary。')
    if (!Array.isArray(input.evidence) || input.evidence.length === 0 || input.evidence.some(item => !nonEmptyString(item))) {
      throw new TaskReturnError('EVIDENCE_REQUIRED', '正式回传必须提供非空证据入口 evidence 列表（URL、commit 或本地证据路径）。')
    }
    const cleanEvidence = [...new Set(input.evidence.map(item => item.trim()))]
    const intakes = intakeStore.listTakeovers()
    const recipient = resolveRecipient(space, intake, intakes)
    if (!recipient.sessionId) throw new TaskReturnError('RECIPIENT_UNRESOLVED', `工单 ${intake.repoKey}#${intake.number} 无法确定接收方会话。`)
    if (input.expectedCoordinationGeneration !== undefined && input.expectedCoordinationGeneration !== null) {
      if (recipient.coordinationGeneration !== input.expectedCoordinationGeneration) {
        throw new TaskReturnError('RECEIPT_CONFLICT', `主单会话代数已变化（回执 ${input.expectedCoordinationGeneration}，当前 ${recipient.coordinationGeneration ?? '未绑定'}），拒绝迟到回执串单。`)
      }
    }
    if (nonEmptyString(input.expectedRootKey) && recipient.rootKey !== input.expectedRootKey.trim()) {
      throw new TaskReturnError('RECEIPT_CONFLICT', `回执主单 ${input.expectedRootKey} 与工单归属主单 ${recipient.rootKey} 不一致，拒绝串单。`)
    }
    const fromSessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : ''
    assertCallerAuthorized({ space, intake, recipientSessionId: recipient.sessionId, fromSessionId, agent: input.agent, isSubagent: input.isSubagent })
    checkAssignment(intake)
    const execution = executionStore?.getByIssue?.(intake.repoKey, intake.number) ?? null
    const verification = await evaluateVerificationEvidence({
      input: input.verification,
      execution,
      executionStore,
      intake,
      space,
      sessionId: fromSessionId,
      sessionController: sessionController ?? ctx?.sessionController ?? null,
      lookupPriorReceipt: id => (doc.receipts[id] ? structuredClone(doc.receipts[id]) : null),
      stateDir,
      artifactRoots,
      outputRoot,
      createError: (code, message) => new TaskReturnError(code, message),
    })
    const notify = async (sessionId, noticeId, text, batch = false) => {
      const beforeInject = () => {
        if (epoch !== version) throw new TaskReturnError('CLEARED', '回传数据已清除。')
        const live = assertCanAct(space.id)
        const latest = findIntake(input.reference)
        if (latest.spaceId !== space.id || latest.id !== intake.id || isCancelledIntake(latest)) throw new TaskReturnError('TASK_CANCELLED', '工单已取消或变更。')
        checkAssignment(latest)
        const destination = resolveRecipient(live, latest, intakeStore.listTakeovers())
        assertCallerAuthorized({ space: live, intake: latest, recipientSessionId: destination.sessionId, fromSessionId, agent: input.agent, isSubagent: input.isSubagent })
        const actual = batch ? managerSessionFor(store, intakeStore, space.id, latest.mainSessionId) : destination.sessionId
        if (actual !== sessionId) throw new TaskReturnError('RECIPIENT_UNRESOLVED', '投递期间接收人已改变。')
      }
      beforeInject()
      const sent = await consult.injectStatus({ sessionId, noticeId, text, beforeInject })
      if (epoch !== version || sent?.accepted !== true) throw new TaskReturnError('STATUS_CHANNEL_UNAVAILABLE', '未取得正式回传的送达回执。')
    }

    const issueKey = intake.repoKey + '#' + intake.number
    const explicitReceiptId = nonEmptyString(input.receiptId) ? input.receiptId.trim() : null
    const { intakeId, executionId, deliveryId } = assignment
    const receiptId = explicitReceiptId ?? 'receipt-' + shortHash(JSON.stringify([issueKey, intakeId, executionId, deliveryId]))
    const existingByReceipt = doc.receipts[receiptId]
    const previous = doc.byIssue[issueKey]
    const existing = matchesAssignment(previous, assignment) ? previous : null
    if (existingByReceipt && (existingByReceipt.issueKey !== issueKey || !matchesAssignment(existingByReceipt, assignment))) {
      throw new TaskReturnError('RECEIPT_CONFLICT', `回执 ${receiptId} 已用于 ${existingByReceipt.issueKey} 的其他交办，不能用于 ${issueKey}。`)
    }
    if (existingByReceipt && !existing) throw new TaskReturnError('RECEIPT_CONFLICT', '历史回执与当前工单登记不一致。')
    if (existing) {
      if (existing.pendingNotice && (existing.sourceSessionId !== fromSessionId || existing.summary !== summary
        || existing.receiptId !== receiptId || !isDeepStrictEqual(existing.evidence, cleanEvidence)
        || !isDeepStrictEqual(existing.verification ?? null, verification ?? null))) {
        throw new TaskReturnError('RECEIPT_CONFLICT', '待回传的来源、摘要、证据或验证记录与原收件不一致。')
      }
      const batch = batchSummary(intake.spaceId)
      let batchDelivered = Boolean(existing.batchNoticeId)
      let batchNoticeError = null
      if (existing.pendingNotice && !paused) {
        if (existing.recipientSessionId !== recipient.sessionId) {
          throw new TaskReturnError('RECIPIENT_UNRESOLVED', '待通知回执的来源、归属或接收人已变化。')
        }
        await notify(recipient.sessionId, existing.noticeId, itemNoticeText(existing))
        const next = structuredClone(doc)
        delete next.byIssue[issueKey].pendingNotice
        delete next.receipts[existing.receiptId].pendingNotice
        persist(next)
        doc = next
      }
      if (!paused && !existing.batchNoticeId) {
        const managerSessionId = managerSessionFor(store, intakeStore, space.id, intake.mainSessionId)
        if (managerSessionId) {
          if (!consult || typeof consult.injectStatus !== 'function') {
            throw new TaskReturnError('STATUS_CHANNEL_UNAVAILABLE', '正式回传状态通道（consult.injectStatus）未就绪，未补发批次汇总。')
          }
          const batchNoticeId = batchNoticeIdFor(space.id, batch)
          try {
            await notify(managerSessionId, batchNoticeId, batchNoticeText(batch), true)
            const saved = structuredClone(doc)
            if (saved.byIssue[existing.issueKey]) saved.byIssue[existing.issueKey].batchNoticeId = batchNoticeId
            if (saved.receipts[existing.receiptId]) saved.receipts[existing.receiptId].batchNoticeId = batchNoticeId
            persist(saved)
            doc = saved
            batchDelivered = true
          } catch (error) {
            batchNoticeError = String(error?.message ?? error)
          }
        }
      }
      return {
        accepted: true, duplicate: true, counted: false, batchDelivered,
        ...(batchNoticeError !== null ? { batchNoticeError } : {}),
        delivery: structuredClone(doc.byIssue[existing.issueKey] ?? existing),
        batch,
      }
    }

    const noticeId = 'tr-item-' + shortHash(receiptId + ':' + issueKey)
    const noticeText = itemNoticeText({
      issueKey, title: intake.title, summary, evidence: cleanEvidence, verification,
      sourceSessionId: fromSessionId, sourceKind: 'formal-task-result', recipientSessionId: recipient.sessionId, route: recipient.route,
    })
    if (!paused && typeof consult?.injectStatus !== 'function') {
      throw new TaskReturnError('STATUS_CHANNEL_UNAVAILABLE', '正式回传状态通道（consult.injectStatus）未就绪，未写入台账。')
    }

    // During a manual pause the durable receipt precedes both notifications.
    if (!paused) await notify(recipient.sessionId, noticeId, noticeText)

    const now = new Date().toISOString()
    const record = {
      receiptId, issueKey, spaceId: space.id, title: intake.title,
      summary, evidence: cleanEvidence,
      sourceSessionId: fromSessionId, sourceKind: 'formal-task-result',
      recipientSessionId: recipient.sessionId, route: recipient.route,
      ...(recipient.rootKey ? { rootKey: recipient.rootKey } : {}),
      ...(recipient.coordinationGeneration != null ? { coordinationGeneration: recipient.coordinationGeneration } : {}),
      noticeId, at: now,
      intakeId, executionId, deliveryId,
      ...(verification ? { verification } : {}),
      ...(paused ? { pendingNotice: true } : {}),
    }
    const next = structuredClone(doc)
    next.receipts[receiptId] = structuredClone(record)
    next.byIssue[issueKey] = structuredClone(record)
    persist(next)
    doc = next

    const batch = batchSummary(intake.spaceId)
    const managerSessionId = managerSessionFor(store, intakeStore, space.id, intake.mainSessionId)
    let batchDelivered = false
    let batchNoticeError = null
    if (!paused && managerSessionId) {
      const batchNoticeId = batchNoticeIdFor(space.id, batch)
      try {
        await notify(managerSessionId, batchNoticeId, batchNoticeText(batch), true)
        const saved = structuredClone(doc)
        saved.byIssue[issueKey].batchNoticeId = batchNoticeId
        saved.receipts[receiptId].batchNoticeId = batchNoticeId
        persist(saved)
        doc = saved
        batchDelivered = true
      } catch (error) {
        batchNoticeError = String(error?.message ?? error)
      }
    }

    return { accepted: true, duplicate: false, counted: previous?.intakeId !== intakeId, batchDelivered, ...(batchNoticeError !== null ? { batchNoticeError } : {}), delivery: structuredClone(doc.byIssue[issueKey]), batch }
  }

  return {
    returnResult,
    // Only called after the registered role and business evidence have been checked.
    receiveDecision({ kind, record, review, sessionId, args, replay }) {
      const { spaceId, issueKey, id } = record
      assertCanAct(spaceId, true)
      const intake = findIntake(issueKey)
      if (intake.spaceId !== spaceId || isCancelledIntake(intake)) throw new TaskReturnError('TASK_CANCELLED', '工单已取消或归属已变化。')
      const actor = kind === 'review' ? record.reviewer : kind === 'adjudication' ? record.adjudicator : null
      if (!actor || actor.sessionId !== sessionId || review.issueKey !== issueKey || review.spaceId !== spaceId || record.executionId !== review.executionId) {
        throw new TaskReturnError('UNAUTHORIZED_SESSION', '审查或裁定的会话、工单或交办不匹配。')
      }
      const item = { kind, id, issueKey, spaceId, intakeId: intake.id, sessionId, args,
        executorSessionId: review.activeExecutorSessionId ?? review.executorSessionId,
        executionId: review.executionId, candidate: review.currentCandidate.commit, round: review.currentCandidate.round }
      const key = JSON.stringify([kind, id, item.round])
      const existing = doc.decisions?.[key]
      if ((existing && !isDeepStrictEqual(existing, item)) || (replay && (!existing || !isDeepStrictEqual(replay, item)))) {
        throw new TaskReturnError('RECEIPT_CONFLICT', '已收件的角色、参数或候选与当前登记不一致。')
      }
      if (!lifecycle?.isManuallyPaused?.() && (!existing || replay)) return null
      if (!existing) {
        const next = structuredClone(doc)
        next.decisions ??= {}
        next.decisions[key] = structuredClone(item)
        persist(next)
        doc = next
      }
      return { accepted: true, deferred: true, duplicate: Boolean(existing), record, verdict: 'pending', releaseAuthorized: false, mergeAuthorized: false }
    },
    listPendingDecisions() {
      return structuredClone(Object.values(doc.decisions ?? {}))
    },
    async resumePending({ review, adjudication } = {}) {
      for (const [key, item] of Object.entries(doc.decisions ?? {})) {
        if (!lifecycle?.canAct()) return
        const submit = item.kind === 'review' ? review : item.kind === 'adjudication' ? adjudication : null
        if (!submit) continue
        try {
          const result = await submit(structuredClone(item))
          if (result.deferred || !isDeepStrictEqual(doc.decisions?.[key], item)) continue
          const next = structuredClone(doc)
          delete next.decisions[key]
          persist(next)
          doc = next
        } catch (error) {
          ctx?.get?.('logger')?.warn?.(`待处理 ${item.issueKey}: ${error.message}`)
        }
      }
      for (const item of Object.values(doc.byIssue)) {
        if (!item.pendingNotice || !lifecycle?.canAct()) continue
        try {
          const { intakeId, executionId, deliveryId } = item
          await returnResult({ ...item, reference: item.issueKey, sessionId: item.sourceSessionId, assignment: { intakeId, executionId, deliveryId } })
        } catch (error) {
          ctx?.get?.('logger')?.warn?.(`待回传 ${item.issueKey}: ${error.message}`)
        }
      }
    },
    async getBatchSummary({ spaceId, agent = null, sessionId = null, isSubagent = false } = {}) {
      if (!nonEmptyString(spaceId)) throw new TaskReturnError('SPACE_REQUIRED', '必须提供 spaceId。')
      const space = store.getSpace(spaceId)
      if (!space) throw new TaskReturnError('SPACE_NOT_FOUND', `空间不存在：${spaceId}`)
      const scope = assertBatchReaderAuthorized(space, { agent, sessionId, isSubagent })
      return batchSummary(spaceId, scope)
    },
    async listReturns({ spaceId = null } = {}) {
      return Object.values(doc.receipts).filter(item => !spaceId || item.spaceId === spaceId).map(item => structuredClone(item))
    },
    getReceipt(receiptId) {
      if (!nonEmptyString(receiptId)) return null
      const found = doc.receipts[receiptId.trim()]
      return found ? structuredClone(found) : null
    },
    clearAll() {
      epoch += 1
      const empty = { version: 1, receipts: {}, byIssue: {} }
      persist(empty)
      doc = empty
      return { cleared: true }
    },
  }
}

export default createTaskReturnService
