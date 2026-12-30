// Ghost-Hive #209 (M7): continue the original task after an inbox answer.
//
// The answer ledger (#122) stays the source of truth for what the user chose.
// This module owns only the continuation receipt: one stable delivery per exact
// answer, bound to the current responsible session and, when real development
// has to run again, the shared capacity scheduler. It never answers native tool
// approvals, never broadcasts to other tickets and never re-sends an accepted
// answer.
import { createHash } from 'node:crypto'
import { syncExecution } from '../execution.js'
import { isPureWaitingExecution } from '../capacity.js'
import { spaceLifecycleOf } from '../store.js'
import { allSpaceRepos, repositoryKey } from '../multi-repo.js'
import { pendingBindingEventOf } from './pending-binding.js'
import { isSummaryIntake } from '../owner/convert.js'

export const INBOX_ANSWER_DECISIONS = { agree: '同意', reject: '拒绝' }
const TERMINAL = new Set(['accepted', 'observed', 'unknown', 'failed'])
const LOCKED = new Map()

function sleepDefault() { return Promise.resolve() }
function sameIssue(record, request) {
  return record?.repoKey === request.repoKey && Number(record?.number) === Number(request.number)
}
function keyOfDecision(decision) {
  return [decision.id, decision.updatedAt ?? decision.decidedAt ?? '', Array.isArray(decision.history) ? decision.history.length : 0].join('|')
}
function deliveryIdOf(request, key) {
  if (request.sourceKind === 'native-session' && typeof request.callId === 'string' && request.callId !== '') return 'hive-answer:' + request.callId
  return 'hive-answer:' + createHash('sha256').update(key).digest('hex').slice(0, 32)
}
function withLock(key, fn) {
  const previous = LOCKED.get(key) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(fn)
  const tail = run.catch(() => {})
  LOCKED.set(key, tail)
  tail.finally(() => { if (LOCKED.get(key) === tail) LOCKED.delete(key) })
  return run
}
function sourceKindOf(item) {
  return typeof item?.source?.kind === 'string' && item.source.kind !== '' ? item.source.kind : null
}
function sessionIdOf(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}
function optionLabelOf(options, key) {
  return (Array.isArray(options) ? options : []).find(option => option?.key === key)?.label ?? null
}
function nativeAnswerFor(question, decision) {
  const kind = decision?.kind ?? (decision?.history?.at(-1)?.kind === 'supplement' ? 'supplement' : null)
  const note = typeof decision?.note === 'string' ? decision.note.trim() : ''
  const options = Array.isArray(question?.options) ? question.options : []
  const selected = []
  let custom
  if (kind === 'choose') {
    const label = optionLabelOf(options, decision?.option ?? null)
    if (label === null) return null
    selected.push(label)
  } else if (kind === 'agree' || kind === 'reject') {
    if (options.length > 0) {
      const pattern = kind === 'agree' ? /^(同意|允许|批准|确认|继续|approve|agree|yes|allow)$/i : /^(拒绝|不允许|驳回|取消|停止|reject|deny|no)$/i
      const matches = options.filter(option => pattern.test(String(option?.label ?? '').trim()))
      if (matches.length !== 1) return null
      selected.push(matches[0].label)
    } else custom = INBOX_ANSWER_DECISIONS[kind]
  } else if (kind === 'supplement') {
    if (note === '') return null
  } else return null
  // A supplement never replaces an explicit choice; alongside a choice it is
  // carried as the native custom text. Standalone supplement is custom only.
  if (note !== '') custom = note
  const answer = { id: question.questionId, selected }
  if (custom !== undefined) answer.custom = custom
  return answer
}

function nativeBatchFor({ item, event, decision, viewer = null, decisions }) {
  // Native answer() accepts one complete batch for EVERY question in the call.
  // The current call is read from the same live projection that rendered the
  // inbox item; answers for sibling questions come only from their own ledgers.
  const siblings = Array.isArray(viewer?.userPending)
    ? viewer.userPending.filter(row => row && row.issueKey === item.issueKey && row.spaceId === item.spaceId && row.sessionId === item.sessionId && row.callId === item.callId
      && row.nativeApproval !== true && (row.original?.available === true))
    : []
  const unique = new Map()
  for (const row of siblings) if (row?.questionId) unique.set(row.questionId, row)
  if (!unique.has(item.questionId)) unique.set(item.questionId, item)
  const answers = []
  for (const question of unique.values()) {
    let choice = question.questionId === item.questionId ? decision : null
    if (choice === null) {
      const bound = pendingBindingEventOf(question)
      choice = decisions.decisionFor(question.id, bound) ?? null
    }
    if (!choice || question.multiSelect) return null
    const answer = nativeAnswerFor(question, choice)
    if (answer === null) return null
    answers.push(answer)
  }
  return { answers }
}

function buildPrompt(request) {
  const lines = [
    '[HIVE-INBOX-ANSWER ' + JSON.stringify({ issue: request.issueKey, item: request.itemId, delivery: request.deliveryId, source: request.sourceKind, kind: request.kind, option: request.option ?? null }) + ']',
    '用户已在收件箱答复原待决事项。请据此在原工单、原角色和授权范围内继续处理；不要扩散到其他工单，也不要把本答复当作 DSH 原生工具审批。',
    '答复类型：' + (request.kind ?? '') + (request.option ? '（所选方案键：' + request.option + '）' : ''),
  ]
  if (request.note) lines.push('用户补充：' + request.note)
  return lines.join('\n')
}

export function createAnswerContinuation({
  decisions, executionStore, intakeStore = null, store = null,
  getNativeServices = () => ({}), getCapacityService = () => null,
  lifecycleGate = null, logger = null,
} = {}) {
  if (!decisions || typeof decisions.claimDelivery !== 'function') throw new Error('答复接续需要决策台账。')
  if (!executionStore || (typeof executionStore.getByIssue !== 'function' && typeof executionStore.list !== 'function')) throw new Error('答复接续需要执行登记。')

  function nativeServices() { return getNativeServices() ?? {} }
  function executionOf(repoKey, number) {
    if (typeof executionStore.getByIssue === 'function') return executionStore.getByIssue(repoKey, number) ?? null
    const list = typeof executionStore.list === 'function' ? executionStore.list() : []
    return (Array.isArray(list) ? list : []).find(record => record?.repoKey === repoKey && Number(record?.number) === Number(number)) ?? null
  }
  function gateOpen() {
    if (lifecycleGate && typeof lifecycleGate.canAct === 'function') {
      try { if (!lifecycleGate.canAct()) return false } catch { return false }
    }
    return true
  }
  function block(action) { try { lifecycleGate?.recordBlocked?.(action) } catch { /* evidence only */ } }
  function spaceOf(spaceId) {
    if (!store || typeof store.getSpace !== 'function') return null
    if (typeof spaceId !== 'string' || spaceId.trim() === '' || spaceId === 'global') return null
    try { return store.getSpace(spaceId) } catch { return null }
  }
  function spaceStateOf(spaceId) {
    if (!store || typeof store.getSpace !== 'function') return 'active'
    // A self-scoped/global request has no bound repository space to lose.
    if (typeof spaceId !== 'string' || spaceId.trim() === '' || spaceId === 'global') return 'active'
    const space = spaceOf(spaceId)
    if (!space) {
      if (typeof store.isRemovedSpace === 'function' && store.isRemovedSpace(spaceId)) return 'unbound'
      // Fail closed: an unknown or lost binding space is not active, so it can
      // never wake a session or bypass pause/archive checks.
      return 'missing'
    }
    return spaceLifecycleOf(space)
  }
  function currentManagerOf(intake, space) {
    const intakeMain = sessionIdOf(intake?.mainSessionId)
    const spaceManager = sessionIdOf(space?.managerSessionId)
    const authorities = [...new Set([intakeMain, spaceManager].filter(Boolean))]
    if (authorities.length === 0) return null
    if (authorities.length === 1) return authorities[0]
    // On handoff the old takeover session is historical. Only an explicit new
    // manager recorded by the ticket or the space is current; stale copies of
    // the old session never create a second valid recipient.
    const historical = sessionIdOf(intake?.takeover?.sessionId)
    if (historical && authorities.some(id => id !== historical)) {
      const fresh = authorities.filter(id => id !== historical)
      if (fresh.length === 1) return fresh[0]
      return intakeMain !== null && fresh.includes(intakeMain) ? intakeMain : null
    }
    // Two contradictory non-historical managers cannot identify one current
    // responsible session; fail closed instead of guessing.
    return null
  }
  function currentRepoOwnerOf(request, space) {
    if (!space || typeof request?.repoKey !== 'string' || request.repoKey === '') return null
    const repo = allSpaceRepos(space).find(candidate => repositoryKey(candidate) === request.repoKey)
    return sessionIdOf(repo?.owner?.sessionId)
  }
  function gateOf(request) {
    if (!gateOpen()) return { open: false, reason: 'hive-disabled' }
    const lifecycle = spaceStateOf(request.spaceId)
    if (lifecycle !== 'active') return { open: false, reason: 'space-' + lifecycle }
    const execution = executionOf(request.repoKey, request.number)
    if (request.sourceKind === 'native-session' || (request.sessionId && request.sessionId === execution?.sessionId)) {
      const intake = intakeStore.listTakeovers().find(item => sameIssue(item, request) && item.spaceId === request.spaceId)
      if (!intake || intake.issueState === 'CLOSED' || intake.scope?.state === 'cancelled' || isSummaryIntake(intake) || intake.startIntent?.revoked
        || intake.queue?.hold || intake.hold?.active || execution?.manualGate?.active || execution?.authorizationStop?.active
        || execution?.autoResendBlocked || ['failed', 'cancelled'].includes(execution?.status)) return { open: false, reason: 'revoked-or-held' }
    }
    return { open: true, reason: null }
  }
  function currentTarget(request) {
    const intake = (intakeStore?.listTakeovers?.() ?? []).find(record => sameIssue(record, request)) ?? null
    const execution = executionOf(request.repoKey, request.number)
    const hasActiveSlot = record => {
      if (record?.seats?.at(-1)?.status !== 'held') return false
      const capacity = getCapacityService()
      if (typeof capacity?.hasActiveExecutionSlot === 'function') return capacity.hasActiveExecutionSlot(record) !== false
      return !isPureWaitingExecution(record)
    }
    if (request.sourceKind === 'native-session') {
      if (!execution || execution.sessionId !== request.sessionId || execution.issueKey !== request.issueKey) return { ok: false, reason: 'not-current-responsible' }
      if (request.spaceId && execution.spaceId && execution.spaceId !== request.spaceId) return { ok: false, reason: 'not-current-responsible' }
      return { ok: true, intake, execution, sessionId: execution.sessionId, executionRole: true, requiresCapacity: !hasActiveSlot(execution), targetKind: 'execution' }
    }
    if (request.sourceKind === 'hive-pending') {
      if (request.sessionId && execution && execution.sessionId === request.sessionId && execution.issueKey === request.issueKey) {
        return { ok: true, intake, execution, sessionId: execution.sessionId, executionRole: true, requiresCapacity: !hasActiveSlot(execution), targetKind: 'execution' }
      }
      const space = spaceOf(request.spaceId)
      const managerId = currentManagerOf(intake, space)
      // Only the current manager identity counts. A historical takeover.sessionId
      // is never a fallback after the manager has been replaced.
      if (intake && request.sessionId && managerId && request.sessionId === managerId) {
        return { ok: true, intake, execution: null, sessionId: managerId, executionRole: false, requiresCapacity: false, targetKind: 'manager' }
      }
      // Business-repo consultations belong to the current owner bound to the
      // target repository in THIS space, both single-repo and multi-repo.
      const ownerId = currentRepoOwnerOf(request, space)
      if (request.sessionId && ownerId && request.sessionId === ownerId) {
        return { ok: true, intake, execution: null, sessionId: ownerId, executionRole: false, requiresCapacity: false, targetKind: 'repo-owner' }
      }
      // #122 Hive rows may omit an explicit session; only the verified current
      // manager is then the responsible recipient.
      if (intake && !request.sessionId && managerId) {
        return { ok: true, intake, execution: null, sessionId: managerId, executionRole: false, requiresCapacity: false, targetKind: 'manager' }
      }
      return { ok: false, reason: 'not-current-responsible' }
    }
    return { ok: false, reason: 'unsupported-source' }
  }
  function currentAnswer(decisionId, key) {
    const record = decisions.view?.().decisions?.[decisionId] ?? null
    if (!record || !record.delivery || record.delivery.key !== key) return null
    return { decision: record, delivery: record.delivery }
  }
  function mark(decisionId, key, patch, loggerNote = null) {
    const updated = decisions.updateDelivery(decisionId, key, patch)
    if (loggerNote && updated === null) try { logger?.warn?.(loggerNote) } catch { /* optional */ }
    return updated
  }
  function acceptedStatus(delivery) {
    return delivery?.status === 'accepted' || delivery?.status === 'observed' || delivery?.status === 'delivered'
  }
  function publicOutcome(decision, delivery) {
    return { decision, delivery, deliveredToSession: acceptedStatus(delivery), status: delivery?.status ?? null, reason: delivery?.reason ?? null }
  }

  async function liveAgent(sessionId) {
    const n = nativeServices()
    const agents = n.agents
    let agent = null
    try { agent = typeof agents?.get === 'function' ? agents.get(sessionId) : null } catch { agent = null }
    if (agent) return agent
    try {
      if (typeof n.sessionController?.resolveAgent === 'function') {
        const found = await n.sessionController.resolveAgent(sessionId)
        if (found?.agent) return found.agent
      }
    } catch { /* unavailable */ }
    return null
  }

  function markSiblings(callId, sessionId, deliveryId, at) {
    for (const entry of decisions.pendingDeliveries()) {
      const request = entry.delivery?.request ?? {}
      if (request.sourceKind !== 'native-session' || request.callId !== callId || request.sessionId !== sessionId) continue
      if (entry.delivery.status !== 'queued' && entry.delivery.status !== 'blocked') continue
      decisions.updateDelivery(entry.decision.id, entry.delivery.key, { status: 'accepted', reason: null, deliveryId, acceptedAt: at, via: 'userQuestions.answer' })
    }
  }

  async function markAccepted(request, deliveryId, via) {
    const at = new Date().toISOString()
    const updated = mark(request.itemId, request.key, { status: 'accepted', reason: null, error: null, deliveryId, acceptedAt: at, via })
    if (request.sourceKind === 'native-session') markSiblings(request.callId, request.sessionId, deliveryId, at)
    return updated ?? currentAnswer(request.itemId, request.key)
  }

  async function deliverDirect(request, viewer) {
    const target = currentTarget(request)
    if (!target.ok) {
      mark(request.itemId, request.key, { status: 'failed', reason: target.reason })
      return currentAnswer(request.itemId, request.key)
    }
    const gate = gateOf(request)
    if (!gate.open) {
      mark(request.itemId, request.key, { status: 'queued', reason: gate.reason })
      return currentAnswer(request.itemId, request.key)
    }
    const n = nativeServices()
    if (request.sourceKind === 'native-session') {
      const userQuestions = n.userQuestions
      if (!userQuestions || typeof userQuestions.answer !== 'function') {
        mark(request.itemId, request.key, { status: 'queued', reason: 'native-transport-unavailable' })
        return currentAnswer(request.itemId, request.key)
      }
      const agent = await liveAgent(target.sessionId)
      if (!agent) {
        mark(request.itemId, request.key, { status: 'queued', reason: 'native-agent-unavailable' })
        return currentAnswer(request.itemId, request.key)
      }
      let batch = request.answerBatch
      if (!batch) {
        const fresh = await collectForBatch(request, viewer)
        if (fresh) batch = fresh
      }
      if (!batch || !Array.isArray(batch.answers) || batch.answers.length === 0) {
        mark(request.itemId, request.key, { status: 'queued', reason: 'awaiting-sibling-answers' })
        return currentAnswer(request.itemId, request.key)
      }
      // Re-check after the async agent lookup: a pause or a new occupant wins.
      const gateNow = gateOf(request)
      if (!gateNow.open) { mark(request.itemId, request.key, { status: 'queued', reason: gateNow.reason }); return currentAnswer(request.itemId, request.key) }
      const targetNow = currentTarget(request)
      if (!targetNow.ok) { mark(request.itemId, request.key, { status: 'failed', reason: targetNow.reason }); return currentAnswer(request.itemId, request.key) }
      if (targetNow.requiresCapacity) return queueForCapacity(request)
      mark(request.itemId, request.key, { status: 'delivering', attempts: 'increment', deliveryId: request.deliveryId })
      let outcome
      try {
        outcome = await userQuestions.answer(agent, request.callId, batch)
      } catch (error) {
        const queued = error?.code === 'REPLY_QUEUED'
        mark(request.itemId, request.key, { status: queued ? 'unknown' : 'failed', reason: queued ? 'another-reply-queued' : 'native-answer-failed', error: String(error?.message ?? error).slice(0, 500) })
        return currentAnswer(request.itemId, request.key)
      }
      if (outcome === true) return markAccepted(request, request.deliveryId, 'userQuestions.answer')
      mark(request.itemId, request.key, { status: 'failed', reason: 'question-not-continued' })
      return currentAnswer(request.itemId, request.key)
    }
    // Hive-pending consultation/decision: one targeted user message to the
    // current responsible session. Never fan out to another ticket.
    const sessionController = n.sessionController
    if (!sessionController || typeof sessionController.prompt !== 'function') {
      mark(request.itemId, request.key, { status: 'queued', reason: 'session-transport-unavailable' })
      return currentAnswer(request.itemId, request.key)
    }
    mark(request.itemId, request.key, { status: 'delivering', attempts: 'increment', deliveryId: request.deliveryId })
    let result, promptError = null
    try {
      result = await sessionController.prompt({
        requestId: request.deliveryId, sessionId: target.sessionId, mode: 'queue',
        content: [{ type: 'text', text: buildPrompt(request) }],
      }, AbortSignal.timeout(12000))
    } catch (error) { promptError = error }
    if (promptError === null && result?.accepted === true) return markAccepted(request, request.deliveryId, 'sessionController.prompt')
    if (promptError === null && result?.accepted === false) {
      mark(request.itemId, request.key, { status: 'failed', reason: 'session-prompt-rejected', error: String(result.reason ?? result.message ?? '').slice(0, 500) })
    } else {
      mark(request.itemId, request.key, { status: 'unknown', reason: 'session-prompt-unknown', error: String(promptError?.message ?? '').slice(0, 500), deliveryId: request.deliveryId })
    }
    return currentAnswer(request.itemId, request.key)
  }

  async function collectForBatch(request, viewer) {
    const found = (viewer?.userPending ?? []).find(row => row.id === request.itemId)
    if (!found) return null
    const record = decisions.view?.().decisions?.[request.itemId]
    if (!record) return null
    return nativeBatchFor({ item: found, event: pendingBindingEventOf(found), decision: record, viewer, decisions })
  }

  async function queueForCapacity(request) {
    const capacity = getCapacityService()
    mark(request.itemId, request.key, { status: 'queued', reason: 'capacity' })
    if (!capacity || typeof capacity.continueAnswer !== 'function') {
      mark(request.itemId, request.key, { status: 'queued', reason: 'capacity-service-unavailable' })
      return currentAnswer(request.itemId, request.key)
    }
    try { await capacity.continueAnswer(request.itemId) } catch (error) {
      // Leave the receipt queued only when it is still the same answer; a
      // failed native outcome is recorded by dispatchAnswerPlan itself.
      const current = currentAnswer(request.itemId, request.key)
      if (current && current.delivery.status === 'queued') {
        try { logger?.warn?.('dsh-ghost-hive: answer continuation failed: ' + String(error?.message ?? error)) } catch { /* optional */ }
      }
    }
    return currentAnswer(request.itemId, request.key)
  }

  async function continueAfterAnswer({ item, event, decision, viewer = null }) {
    return withLock(decision.id, async () => {
      const key = keyOfDecision(decision)
      let existing = currentAnswer(decision.id, key)
      if (!existing) {
        const initialRequest = buildRequest({ item, event, decision, viewer, key })
        const claim = decisions.claimDelivery(decision.id, key, initialRequest)
        if (!claim.claimed) {
          const current = decisions.decisionFor(decision.id) ?? claim.decision
          return publicOutcome(current, claim.delivery)
        }
        existing = { decision: claim.decision, delivery: claim.delivery }
      } else if (TERMINAL.has(existing.delivery.status) || existing.delivery.status === 'accepted' || existing.delivery.status === 'delivering') {
        // Same exact answer already accepted/in progress/unknown: observe only.
        return publicOutcome(existing.decision, existing.delivery)
      }
      // A queued receipt survives a retry/duplicate click, but the target and
      // gates are re-evaluated. The same stable key can never execute twice.
      const request = { ...existing.delivery.request, key }
      if (await releaseIfCapacity(request, existing, viewer)) {
        const current = currentAnswer(request.itemId, request.key)
        return publicOutcome(current?.decision ?? existing.decision, current?.delivery ?? existing.delivery)
      }
      const outcome = await deliverDirect(request, viewer)
      return publicOutcome(outcome?.decision ?? existing.decision, outcome?.delivery ?? existing.delivery)
    })
  }

  function buildRequest({ item, event, decision, viewer, key }) {
    const sourceKind = sourceKindOf(item) ?? 'hive-pending'
    const sessionId = item.sessionId ?? item.source?.sessionId ?? null
    const base = {
      itemId: item.id, key, issueKey: item.issueKey ?? event.issueKey, repoKey: item.repoKey ?? event.repoKey,
      number: item.number ?? event.number, spaceId: item.spaceId ?? event.spaceId ?? 'global',
      spaceName: item.spaceName ?? event.spaceName ?? null, title: item.title ?? null, url: item.url ?? null,
      sourceKind, sessionId, callId: item.callId ?? item.source?.callId ?? null,
      questionId: item.questionId ?? item.source?.questionId ?? null,
      kind: decision.kind, option: decision.option ?? null, note: decision.note ?? '',
      bindingVersion: item.bindingVersion ?? null,
      deliveryId: deliveryIdOf({ sourceKind, callId: item.callId ?? item.source?.callId ?? null }, key),
      requiresCapacity: false, answerBatch: null,
    }
    base.requiresCapacity = currentTarget(base).requiresCapacity === true
    if (sourceKind === 'native-session' && base.callId) base.answerBatch = nativeBatchFor({ item, event, decision, viewer, decisions })
    return base
  }

  async function releaseIfCapacity(request, existing, viewer) {
    // Currently held seats already pay for the continuation; only a released
    // seat needs a new capacity grant. The decision may also have been queued
    // while a seat was held and the seat released before the click.
    const target = currentTarget(request)
    if (!target.ok) {
      mark(request.itemId, request.key, { status: 'failed', reason: target.reason })
      return true
    }
    if (target.requiresCapacity) {
      await queueForCapacity(request)
      return true
    }
    return false
  }

  /** Scheduler hint: only this exact queued answer may use the granted seat. */
  function planFor({ entry, intake, execution } = {}) {
    if (!intake || !execution) return null
    const pending = decisions.pendingDeliveries()
    for (const { decision, delivery } of pending) {
      const request = delivery?.request
      if (!request || request.repoKey !== intake.repoKey || Number(request.number) !== Number(intake.number)) continue
      if (request.issueKey !== entry?.key) continue
      if (!['queued', 'blocked'].includes(delivery.status)) continue
      if (request.sourceKind === 'native-session' && request.sessionId !== execution.sessionId) continue
      if (request.sourceKind === 'hive-pending') {
        const target = currentTarget(request)
        if (!target.ok || !target.executionRole || target.sessionId !== execution.sessionId) continue
      }
      const current = currentAnswer(request.itemId, request.key)
      if (!current || current.delivery.key !== delivery.key) continue
      if (request.sourceKind === 'native-session' && !(Array.isArray(request.answerBatch?.answers) && request.answerBatch.answers.length > 0)) continue
      const gate = gateOf(request)
      if (!gate.open) return { action: 'answer-waiting', decisionId: request.itemId, key: request.key, reason: gate.reason }
      const target = currentTarget(request)
      if (!target.ok || !target.requiresCapacity) return { action: 'answer-waiting', decisionId: request.itemId, key: request.key, reason: target.ok ? 'seat-active' : target.reason }
      return {
        action: 'answer', kind: 'answer', decisionId: request.itemId, deliveryId: request.deliveryId,
        issueKey: request.issueKey, reason: 'answered', request: structuredClone(request),
      }
    }
    return null
  }

  function prepareResumeRecord({ execStore, execution, space, intake, slot, request }) {
    if (execution?.seats?.at(-1)?.status !== 'held') {
      return execStore.acquireSeat({ space, intake, slot }).record
    }
    const capacity = getCapacityService()
    if (typeof capacity?.checkSessionSlot === 'function') {
      const verdict = capacity.checkSessionSlot({ sessionId: request.sessionId, kind: 'execution', issueKey: request.issueKey, slot })
      if (!verdict?.allowed) {
        mark(request.itemId, request.key, { status: 'queued', reason: verdict?.reason ?? 'capacity' })
        throw new Error(verdict?.message ?? '活跃执行会话名额已满，等待名额后再恢复。')
      }
    }
    return execution
  }

  async function dispatchAnswerPlan({ space, intake, slot, plan, executionStore: execStore = executionStore, intakeStore: intakes = intakeStore } = {}) {
    const request = plan?.request
    if (!request) throw new Error('答复接续计划缺少请求。')
    const gate = gateOf(request)
    if (!gate.open) { block('capacity-answer'); throw new Error('答复接续等待：' + gate.reason) }
    const current = currentAnswer(request.itemId, request.key)
    if (!current || !['queued', 'blocked'].includes(current.delivery.status)) throw new Error('答复已处理或已变更，取消本轮接续。')
    const target = currentTarget(request)
    if (!target.ok || !target.executionRole || !target.requiresCapacity || target.sessionId !== request.sessionId) {
      mark(request.itemId, request.key, { status: 'failed', reason: target.ok ? 'seat-active' : target.reason })
      throw new Error('答复对象已不是原待恢复的当前责任人，取消接续。')
    }
    const n = nativeServices()
    if (request.sourceKind === 'native-session') {
      if (!n.userQuestions || typeof n.userQuestions.answer !== 'function') throw new Error('原生待答服务暂不可用，保留队列。')
      const agent = await liveAgent(request.sessionId)
      if (!agent) throw new Error('当前执行会话不活跃，保留队列。')
      let batch = request.answerBatch
      if (!batch || !Array.isArray(batch.answers) || batch.answers.length === 0) {
        // Rebuild from the live projection if necessary; never send an invented batch.
        const currentView = currentAnswer(request.itemId, request.key)
        void currentView
        throw new Error('答复批次不完整，保留队列。')
      }
      const live = currentTarget(request)
      const latest = currentAnswer(request.itemId, request.key)
      if (!gateOf(request).open || !live.ok || !live.requiresCapacity || live.execution?.id !== target.execution.id
          || !latest || !['queued', 'blocked'].includes(latest.delivery.status)) {
        throw new Error('加载原生会话期间目标、席位或授权已变化，未发送答复。')
      }
      let record = prepareResumeRecord({ execStore, execution: live.execution, space, intake, slot, request })
      const deliveryId = request.deliveryId
      const now = new Date().toISOString()
      record = execStore.update(record.id, next => {
        next.deliveries.push({ id: deliveryId, sessionId: next.sessionId, requestedAt: now, acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, endError: null, modelFailure: null, provider: null, model: null, status: 'requested', error: null, iteration: null, answer: { itemId: request.itemId, callId: request.callId, questionId: request.questionId } })
        next.seats.at(-1).deliveryId = deliveryId
        next.status = 'dispatched'
        next.pureWaitingInput = false
      })
      mark(request.itemId, request.key, { status: 'delivering', attempts: 'increment', deliveryId })
      let outcome
      try { outcome = await n.userQuestions.answer(agent, request.callId, batch) } catch (error) {
        if (error?.code === 'REPLY_QUEUED') {
          // Another reply is queued for this call. Its contents do not prove our selection was admitted.
          execStore.update(record.id, next => { const d = next.deliveries.find(item => item.id === deliveryId); if (d) d.status = 'unknown' })
          mark(request.itemId, request.key, { status: 'unknown', reason: 'another-reply-queued', deliveryId })
          return execStore.getById(record.id)
        } else {
          execStore.releaseSeat(record.id, { reason: 'answer-delivery-failed', evidence: { deliveryId, message: String(error?.message ?? error).slice(0, 300) } })
          execStore.update(record.id, next => { const d = next.deliveries.find(item => item.id === deliveryId); if (d) { d.status = 'rejected'; d.error = String(error?.message ?? error).slice(0, 500) } })
          mark(request.itemId, request.key, { status: 'failed', reason: 'native-answer-failed', error: String(error?.message ?? error).slice(0, 500) })
          throw error
        }
      }
      if (outcome !== true) {
        execStore.releaseSeat(record.id, { reason: 'answer-question-stale', evidence: { deliveryId, callId: request.callId } })
        execStore.update(record.id, next => { const d = next.deliveries.find(item => item.id === deliveryId); if (d) { d.status = 'rejected'; d.error = '原生待答已失效或不再可答' } })
        mark(request.itemId, request.key, { status: 'failed', reason: 'question-not-continued' })
        // Release only this round's seat; the rest of the store stays intact.
        throw new Error('原生待答已失效或不再作答，未重复投递。')
      }
      const at = new Date().toISOString()
      execStore.update(record.id, next => { const d = next.deliveries.find(item => item.id === deliveryId); if (d) { d.status = 'accepted'; d.acceptedAt = at } })
      markAccepted(request, deliveryId, 'userQuestions.answer')
      record = execStore.getById(record.id)
      try { record = await syncExecution({ executionStore: execStore, executionId: record.id, sessionController: n.sessionController, agents: n.agents, subagents: n.subagents, jobs: n.jobs ?? null }) } catch { /* settle listener / next sync owns observation */ }
      return record
    }
    // Hive-pending continuation that needs a development seat.
    if (!n.sessionController || typeof n.sessionController.prompt !== 'function') throw new Error('会话投递暂不可用，保留队列。')
    let record = prepareResumeRecord({ execStore, execution: target.execution, space, intake, slot, request })
    const deliveryId = request.deliveryId
    const now = new Date().toISOString()
    record = execStore.update(record.id, next => {
      next.deliveries.push({ id: deliveryId, sessionId: next.sessionId, requestedAt: now, acceptedAt: null, userSeq: null, turn: null, endSeq: null, endKind: null, endError: null, modelFailure: null, provider: null, model: null, status: 'requested', error: null, iteration: null, answer: { itemId: request.itemId, callId: null, questionId: null } })
      next.seats.at(-1).deliveryId = deliveryId
      next.status = 'dispatched'
      next.pureWaitingInput = false
    })
    mark(request.itemId, request.key, { status: 'delivering', attempts: 'increment', deliveryId })
    let promptResult = null, promptError = null
    try {
      promptResult = await n.sessionController.prompt({ requestId: deliveryId, sessionId: request.sessionId, mode: 'queue', content: [{ type: 'text', text: buildPrompt(request) }] }, AbortSignal.timeout(12000))
    } catch (error) { promptError = error }
    const accepted = promptError === null && promptResult?.accepted === true
    if (accepted) {
      const at = new Date().toISOString()
      execStore.update(record.id, next => { const d = next.deliveries.find(item => item.id === deliveryId); if (d) { d.status = 'accepted'; d.acceptedAt = at } })
      markAccepted(request, deliveryId, 'sessionController.prompt')
      record = execStore.getById(record.id)
      try { record = await syncExecution({ executionStore: execStore, executionId: record.id, sessionController: n.sessionController, agents: n.agents, subagents: n.subagents, jobs: n.jobs ?? null }) } catch { /* later sync */ }
      return record
    }
    const rejected = promptError === null && promptResult?.accepted === false
    if (rejected) {
      execStore.releaseSeat(record.id, { reason: 'answer-prompt-rejected', evidence: { deliveryId } })
      execStore.update(record.id, next => { const d = next.deliveries.find(item => item.id === deliveryId); if (d) { d.status = 'rejected'; d.error = '收件箱答复投递被拒绝' } })
      mark(request.itemId, request.key, { status: 'failed', reason: 'session-prompt-rejected' })
      throw new Error('收件箱答复投递被拒绝，未恢复执行。')
    }
    execStore.update(record.id, next => { const d = next.deliveries.find(item => item.id === deliveryId); if (d) { d.status = 'unknown'; d.error = '收件箱答复投递结果未知' } })
    mark(request.itemId, request.key, { status: 'unknown', reason: 'session-prompt-unknown', deliveryId })
    return execStore.getById(record.id)
  }

  return { continueAfterAnswer, planFor, dispatchAnswerPlan, currentTarget, gateOf, keyOfDecision }
}

export default createAnswerContinuation
