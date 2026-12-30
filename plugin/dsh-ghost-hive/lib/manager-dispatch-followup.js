// Concise automatic dispatch failure follow-up to the space manager.
// Reuses reminders.js resolveSpaceManagerTarget, nativePromptReceiptExists
// (backed by probeNativePromptReceipt) and attemptWakeDelivery.
import { resolveSpaceManagerTarget, nativePromptReceiptExists, attemptWakeDelivery } from './reminders.js'
import { redactSensitiveText } from './redact.js'
import { isSummaryIntake } from './owner/convert.js'

export const DISPATCH_FAILURE_PREFIX = '[HIVE-DISPATCH-FAILURE] '

const REPORTABLE_SKIP = new Set([
  'authorization-denied', 'blocked', 'arrangement-unverified',
  'shared-worktree-noworktree-conflict', 'model-limit-user', 'model-limit-shared-user',
  'standalone-scene-invalid', 'session-unrecoverable', 'workspace-mismatch', 'answer-unavailable',
])
const REPORTABLE_RESUME_SKIP = new Set([
  'standalone-scene-invalid', 'session-unrecoverable', 'workspace-mismatch', 'answer-unavailable',
])
const IGNORED_AUTH = new Set([
  'start-held', 'source-turn-open', 'source-unreadable', 'paused', 'model-not-evaluated',
  'hive-disabled', 'space-paused', 'scope-cancelled', 'issue-closed', 'summary-only',
  'waiting-for-owner-receipt', 'waiting-for-predecessor', 'no-start-intent',
])
const IGNORED_CHANNEL = new Set(['hive-disabled', 'capacity-paused', 'not-ready', 'disposed'])

const nonEmpty = v => typeof v === 'string' && v.trim() !== ''

function splitIssueKey(issueKey) {
  if (!nonEmpty(issueKey)) return null
  const text = issueKey.trim()
  const at = text.lastIndexOf('#')
  const number = at > 0 ? Number(text.slice(at + 1)) : NaN
  return Number.isSafeInteger(number) && number > 0 ? { repoKey: text.slice(0, at), number, issueKey: `${text.slice(0, at)}#${number}` } : null
}

export function isManagerInitiatedIntake(intake, space) {
  const kind = intake?.standalone?.initiatedBy?.kind ?? null
  if (kind !== null) return kind === 'space-manager'
  const s = typeof intake?.startIntent?.sessionId === 'string' ? intake.startIntent.sessionId.trim() : ''
  const m = typeof space?.managerSessionId === 'string' ? space.managerSessionId.trim() : ''
  return s !== '' && m !== '' && s === m
}

function isInactiveIntake(intake, all) {
  if (!intake || intake.issueState === 'CLOSED' || intake.scope?.state === 'cancelled') return true
  if (isSummaryIntake(intake) || intake.hold?.active === true || intake.queue?.hold || intake.startIntent?.revoked === true) return true
  if (nonEmpty(intake.parentKey) && all.some(item => item && `${item.repoKey}#${item.number}` === intake.parentKey && (item.spaceId ?? null) === (intake.spaceId ?? null) && item.scope?.state === 'cancelled')) return true
  return false
}

function isStaleExecution(execution, failure) {
  if (!execution) return false
  const latestSeat = execution.seats?.at(-1) ?? null
  if (latestSeat?.status === 'held' && failure.reason !== 'blocked') return true
  if (failure.phase === 'delivery' && nonEmpty(failure.deliveryId)) {
    const list = Array.isArray(execution.deliveries) ? execution.deliveries : []
    const idx = list.findIndex(item => item?.id === failure.deliveryId)
    if (idx >= 0 && list.slice(idx + 1).some(item => item?.status === 'accepted' || item?.status === 'observed')) return true
  }
  if (Number.isSafeInteger(failure.attemptRound) && (execution.deliveries?.length ?? 0) > failure.attemptRound && failure.reason !== 'blocked') return true
  return false
}

function classifySkipped(item, execution) {
  const reason = typeof item?.reason === 'string' ? item.reason.trim() : ''
  if (!REPORTABLE_SKIP.has(reason)) return null
  const detail = String(item?.detail ?? item?.code ?? '').trim()
  if (reason === 'authorization-denied' && IGNORED_AUTH.has(detail)) return null
  return {
    phase: reason === 'authorization-denied' ? 'authorization' : 'skip',
    reason,
    requestReason: reason === 'authorization-denied' && detail ? detail : reason,
    detail: detail || reason,
    sourceUnverified: reason === 'authorization-denied' && detail === 'source-unverified',
    attemptRound: execution?.deliveries?.length ?? 0,
  }
}

function classifyResult(item, meta, execution) {
  if (!item || item.stopped) return null
  const attemptRound = Number.isSafeInteger(meta?.attemptRound) ? meta.attemptRound : (execution?.deliveries?.length ?? 0)
  if (item.ok === true) {
    if (item.deliveryStatus !== 'rejected' && item.deliveryStatus !== 'unknown') return null
    const reason = item.deliveryStatus === 'rejected' ? 'delivery-rejected' : 'delivery-unknown'
    return { phase: 'delivery', reason, requestReason: reason, detail: reason, deliveryId: item.deliveryId ?? null, sourceUnverified: false, attemptRound }
  }
  const code = nonEmpty(meta?.code) ? meta.code.trim() : null
  const errorText = String(item.error ?? meta?.error ?? '').trim().slice(0, 300)
  if (code === 'CI_WAIT_INVALIDATED_CANCELLED') return null
  if (code === 'MANUAL_HELD_CANCELLED') {
    const veto = meta?.vetoAuthorization
    if (!veto || veto.effect !== 'deny' || IGNORED_AUTH.has(String(veto.reason ?? '').trim())) return null
    const detail = String(veto.reason ?? 'authorization-denied').trim()
    return { phase: 'authorization', reason: 'authorization-denied', requestReason: detail, detail, sourceUnverified: detail === 'source-unverified', attemptRound }
  }
  if (code === 'RESUME_SKIP') {
    const r = nonEmpty(meta?.reason) ? meta.reason.trim() : (errorText.match(/^resume-screen-changed:([^：:\s]+)/)?.[1] ?? '')
    return REPORTABLE_RESUME_SKIP.has(r) ? { phase: 'resume', reason: r, requestReason: r, detail: errorText || r, sourceUnverified: false, attemptRound } : null
  }
  if (code === 'MESSAGE_CHANNEL_SKIPPED') {
    const r = nonEmpty(meta?.reason) ? meta.reason.trim() : ''
    return !r || IGNORED_CHANNEL.has(r) || r.startsWith('space-') ? null : { phase: 'dispatch', reason: r, requestReason: r, detail: errorText || r, sourceUnverified: false, attemptRound }
  }
  if (code === 'START_AUTHORIZATION_BLOCKED') {
    const auth = meta?.authorization
    const r = nonEmpty(auth?.reason) ? auth.reason.trim() : (nonEmpty(meta?.reason) ? meta.reason.trim() : '')
    if (auth?.effect === 'pending' || auth?.effect === 'confirm' || IGNORED_AUTH.has(r)) return null
    const detail = r || errorText || 'authorization-denied'
    return { phase: 'authorization', reason: 'authorization-denied', requestReason: detail, detail, sourceUnverified: detail === 'source-unverified', attemptRound }
  }
  const prep = item.prepared === false || (execution?.lastError?.phase === 'preparation' && execution?.seats?.at(-1)?.releaseReason === 'preparation-failed')
  const reason = code ?? (prep ? 'preparation-failed' : 'dispatch-failed')
  return { phase: prep ? 'preparation' : 'dispatch', reason, requestReason: reason, detail: errorText || reason, sourceUnverified: false, attemptRound }
}

function buildRequestId(intake, failure) {
  const userSeq = Number.isSafeInteger(intake?.startIntent?.source?.userSeq) ? intake.startIntent.source.userSeq : 'none'
  return `hive-dispatch-fail:${intake.id ?? 'unknown'}:${userSeq}:${failure.requestReason}`
}

export function createManagerDispatchFollowup({
  store = null, intakeStore = null, executionStore = null, managerHandoverStore = null,
  recoverManagerOwnership = null, getSvc = () => null, nativeServices = () => ({}),
  gateOpen = () => true, isPaused = () => false, recordSpaceActive = () => true, logger = null,
} = {}) {
  const lastNotifiedByIssue = new Map()
  const inFlight = new Set()
  const tasks = new Set()
  let disposed = false

  const active = spaceId => !disposed && gateOpen() && !isPaused() && recordSpaceActive(spaceId)
  const findIntake = (repoKey, number, spaceId = null) => {
    const all = intakeStore?.listTakeovers?.() ?? []
    const intake = all.find(item => item && item.repoKey === repoKey && item.number === number && (spaceId === null || (item.spaceId ?? null) === spaceId)) ?? null
    return { all, intake }
  }
  const resolveTarget = (spaceId, all) => resolveSpaceManagerTarget({
    spaceId, intakes: all.filter(item => !item?.standalone), store,
    workspaceRegistry: getSvc('workspaceRegistry'), managerHandoverStore,
  })
  const track = p => {
    const t = p.catch(err => { try { logger?.warn?.('dsh-ghost-hive: dispatch failure wake failed: ' + redactSensitiveText(err?.message ?? err)) } catch {} }).finally(() => tasks.delete(t))
    tasks.add(t)
    return t
  }

  async function notifyOne(issueKey, failure) {
    const parsed = splitIssueKey(issueKey)
    if (!parsed || !failure) return
    const init = findIntake(parsed.repoKey, parsed.number)
    if (!init.intake?.spaceId || !active(init.intake.spaceId) || isInactiveIntake(init.intake, init.all)) return
    if (init.intake.coordinationOnly || (init.intake.standalone && !isManagerInitiatedIntake(init.intake))) return
    if (failure.phase === 'authorization' && !init.intake.startIntent?.requested && !intakeStore.getPlanHandoff?.({ spaceId: init.intake.spaceId, issueKey })) return
    if (isStaleExecution(executionStore?.getByIssue?.(parsed.repoKey, parsed.number), failure)) return
    const spaceId = init.intake.spaceId
    const origId = init.intake.id
    const origUserSeq = init.intake.startIntent?.source?.userSeq ?? null
    const sameRound = intake => intake && intake.id === origId && (intake.startIntent?.source?.userSeq ?? null) === origUserSeq
    const requestId = buildRequestId(init.intake, failure)
    const issueTag = `${spaceId}|${parsed.issueKey}`
    if (lastNotifiedByIssue.get(issueTag) === requestId || inFlight.has(requestId)) return
    inFlight.add(requestId)
    try {
      const target = resolveTarget(spaceId, init.all)
      if (!target.ok) return
      const sessionController = nativeServices()?.sessionController ?? getSvc('sessionController')
      if (await nativePromptReceiptExists(target.sessionId, requestId, { sessionController }) === true) {
        lastNotifiedByIssue.set(issueTag, requestId)
        return
      }
      const afterProbe = findIntake(parsed.repoKey, parsed.number, spaceId)
      if (!active(spaceId) || !sameRound(afterProbe.intake) || isInactiveIntake(afterProbe.intake, afterProbe.all)) return
      if (isStaleExecution(executionStore?.getByIssue?.(parsed.repoKey, parsed.number), failure)) return
      const probeTarget = resolveTarget(spaceId, afterProbe.all)
      if (!probeTarget.ok || probeTarget.sessionId !== target.sessionId) return
      if (failure.sourceUnverified && typeof recoverManagerOwnership === 'function') {
        if (isManagerInitiatedIntake(afterProbe.intake, store?.getSpace?.(spaceId))) {
          let recovered = false
          try { recovered = (await recoverManagerOwnership(afterProbe.intake)) === true } catch (err) {
            try { logger?.warn?.('dsh-ghost-hive: recoverManagerOwnership failed: ' + redactSensitiveText(err?.message ?? err)) } catch {}
          }
          if (recovered) { lastNotifiedByIssue.set(issueTag, requestId); return }
        }
      }
      const post = findIntake(parsed.repoKey, parsed.number, spaceId)
      if (!active(spaceId) || !sameRound(post.intake) || isInactiveIntake(post.intake, post.all)) return
      if (isStaleExecution(executionStore?.getByIssue?.(parsed.repoKey, parsed.number), failure)) return
      if (failure.sourceUnverified && !init.intake.standalone && post.intake.standalone) {
        const receipt = post.intake.standalone.ownerHandoff
        if (['accepted', 'observed'].includes(receipt?.outcome)) return
        failure = { ...failure, reason: 'waiting-for-owner-receipt', detail: `归属已补齐，负责人收件未确认（${receipt?.outcome ?? '未送达'}）` }
      }
      const targetNow = resolveTarget(spaceId, post.all)
      if (!targetNow.ok || targetNow.sessionId !== target.sessionId) return
      const text = `${DISPATCH_FAILURE_PREFIX}${parsed.issueKey} 自动调度失败：${failure.reason}（${redactSensitiveText(failure.detail).slice(0, 300)}）。请用 hive_query_issue_progress 核对原单与执行回执，在原授权内解决，勿重复派单。本通知不授予新权限。`
      lastNotifiedByIssue.set(issueTag, requestId)
      const outcome = await attemptWakeDelivery({
        sessionId: targetNow.sessionId,
        requestId,
        text,
        sessionController,
        targetLabel: 'space manager session',
        canSend: () => {
          const now = findIntake(parsed.repoKey, parsed.number, spaceId)
          if (!active(spaceId) || !sameRound(now.intake) || isInactiveIntake(now.intake, now.all)) return false
          if (isStaleExecution(executionStore?.getByIssue?.(parsed.repoKey, parsed.number), failure)) return false
          const cur = resolveTarget(spaceId, now.all)
          return cur.ok && cur.sessionId === target.sessionId
        },
      })
      if (outcome?.status === 'cancelled' && lastNotifiedByIssue.get(issueTag) === requestId) {
        lastNotifiedByIssue.delete(issueTag)
      }
    } finally {
      inFlight.delete(requestId)
    }
  }

  function clearIssue(issueKey, spaceId = null) {
    if (!nonEmpty(issueKey)) return
    for (const key of lastNotifiedByIssue.keys()) {
      if (key.endsWith(`|${issueKey}`) && (spaceId === null || key === `${spaceId}|${issueKey}`)) {
        lastNotifiedByIssue.delete(key)
      }
    }
  }

  return {
    processSkipped(skipped) {
      if (disposed || !gateOpen() || isPaused() || !Array.isArray(skipped)) return
      for (const item of skipped) {
        const parsed = splitIssueKey(item?.issueKey ?? item?.key)
        if (!parsed) continue
        const failure = classifySkipped(item, executionStore?.getByIssue?.(parsed.repoKey, parsed.number))
        if (failure) track(notifyOne(parsed.issueKey, failure))
      }
    },
    processResult(item, meta = null) {
      const parsed = splitIssueKey(item?.issueKey)
      if (!parsed) return
      if (item.ok === true && (item.deliveryStatus === 'accepted' || item.deliveryStatus === 'observed')) {
        clearIssue(parsed.issueKey, nonEmpty(meta?.spaceId) ? meta.spaceId : null)
        return
      }
      if (disposed || !gateOpen() || isPaused()) return
      const failure = classifyResult(item, meta, executionStore?.getByIssue?.(parsed.repoKey, parsed.number))
      if (failure) track(notifyOne(parsed.issueKey, failure))
    },
    async flush() { while (tasks.size > 0) await Promise.allSettled([...tasks]) },
    dispose() { disposed = true; inFlight.clear() },
  }
}
