// Ghost Hive in-flight request and reply reconciliation (#179).
//
// Verifies original requests and replies against native live events, durable
// Session logs (sessionController.events) and the live queue
// (sessionController.state) without guessing when evidence is unreadable.
// Classifies every item into exactly three states: undelivered,
// awaiting-reply, answered — plus explicit canResend/needsVerification flags.

import { readSessionEvents } from '../execution.js'
import { allSpaceRepos } from '../multi-repo.js'
import { ticketRef } from './address.js'

export const INFLIGHT_STATES = Object.freeze({
  UNDELIVERED: 'undelivered',
  AWAITING_REPLY: 'awaiting-reply',
  ANSWERED: 'answered',
})

const nonEmpty = value => typeof value === 'string' && value.trim() !== ''

/** Canonical ticket equality (shared with exchange routing): host optional when absent on one side, owner/repo case-insensitive for parsed refs. */
export function sameTicketReference(a, b) {
  const left = ticketRef(a)
  const right = ticketRef(b)
  if (left === null || right === null) return false
  if (left.owner.toLowerCase() !== right.owner.toLowerCase() || left.repo.toLowerCase() !== right.repo.toLowerCase() || left.number !== right.number) return false
  if (left.host !== null && right.host !== null && left.host.toLowerCase() !== right.host.toLowerCase()) return false
  return true
}

function extractText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  const blocks = Array.isArray(content) ? content : []
  return blocks.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('')
}

function parseMarkerEnvelopes(text, marker) {
  const parsed = []
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.startsWith(`${marker} `)) continue
    const raw = line.slice(marker.length).trim()
    if (!raw.startsWith('{')) continue
    try {
      const value = JSON.parse(raw)
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) parsed.push(value)
    } catch { /* ignore non-protocol text */ }
  }
  return parsed
}

/** Match an exact native rpcId in user/message or queued inbox splice events. */
export function eventContainsRequest(event, requestId) {
  if (!event || !nonEmpty(requestId)) return false
  if (event.type === 'user/message' && event.data?.source?.rpcId === requestId) return true
  if (event.type === 'agent/inbox/spliced' && Array.isArray(event.data?.inserted)) {
    return event.data.inserted.some(message => message?.source?.rpcId === requestId)
  }
  return false
}

/**
 * Probe native live events, durable log and live queue for one exact requestId.
 * When durable RPCs exist and fail, provenAbsent stays false and unreadable is
 * true so callers never blindly re-deliver an unverified request.
 */
export async function findRequestEvidence({ liveSession = null, sessionController = null, sessionId, requestId, signal } = {}) {
  if (!nonEmpty(sessionId) || !nonEmpty(requestId)) {
    return {
      requestId: requestId ?? null,
      sessionId: sessionId ?? null,
      inLive: false,
      inLog: false,
      inQueue: false,
      found: false,
      source: null,
      userSeq: null,
      liveReadable: false,
      eventsReadable: false,
      stateReadable: false,
      unreadable: true,
      provenAbsent: false,
      eventsError: null,
      stateError: null,
    }
  }
  let inLive = false
  let liveReadable = false
  let userSeq = null
  if (typeof liveSession?.snapshotEvents === 'function') {
    try {
      const liveEvents = liveSession.snapshotEvents()
      if (Array.isArray(liveEvents)) {
        liveReadable = true
        const match = liveEvents.find(event => eventContainsRequest(event, requestId)) ?? null
        if (match !== null) {
          inLive = true
          if (match.type === 'user/message' && Number.isSafeInteger(match.seq)) userSeq = match.seq
        }
      }
    } catch { liveReadable = false }
  }

  const hasEventsFn = typeof sessionController?.events === 'function'
  const hasStateFn = typeof sessionController?.state === 'function'
  let inLog = false
  let eventsReadable = false
  let eventsError = null
  if (hasEventsFn) {
    try {
      const events = await readSessionEvents(sessionController, sessionId, signal)
      eventsReadable = true
      const match = events.find(event => eventContainsRequest(event, requestId)) ?? null
      if (match !== null) {
        inLog = true
        if (userSeq === null && match.type === 'user/message' && Number.isSafeInteger(match.seq)) userSeq = match.seq
      }
    } catch (error) {
      eventsReadable = false
      eventsError = String(error?.message ?? error)
    }
  }

  let inQueue = false
  let stateReadable = false
  let stateError = null
  if (hasStateFn) {
    try {
      const state = await sessionController.state({ sessionId }, signal)
      stateReadable = true
      inQueue = Array.isArray(state?.queue) && state.queue.some(item => item?.rpcId === requestId)
    } catch (error) {
      stateReadable = false
      stateError = String(error?.message ?? error)
    }
  }

  const found = inLive || inLog || inQueue
  const source = inLog ? 'durable-log' : inQueue ? 'queue' : inLive ? 'live-events' : null
  const durableApiAvailable = hasEventsFn || hasStateFn
  const allAvailableReadable = (!hasEventsFn || eventsReadable) && (!hasStateFn || stateReadable)
  const unreadable = durableApiAvailable ? !allAvailableReadable : false
  const provenAbsent = !found && !unreadable && (hasEventsFn ? eventsReadable : liveReadable) && (!hasStateFn || stateReadable)
  return {
    requestId,
    sessionId,
    inLive,
    inLog,
    inQueue,
    found,
    source,
    userSeq,
    liveReadable,
    eventsReadable,
    stateReadable,
    unreadable,
    provenAbsent,
    eventsError,
    stateError,
  }
}

/**
 * Scan live/durable assistant messages for a protocol reply envelope matching one request id.
 * An optional validate({ envelope, event, seq }) callback rejects invalid or already-rejected
 * orphan envelopes so reconciliation never counts them as a real reply.
 */
export async function findReplyEvidence({ liveSession = null, sessionController = null, sessionId, marker, idField, idValue, signal, validate = null } = {}) {
  if (!nonEmpty(sessionId) || !nonEmpty(marker) || !nonEmpty(idField) || !nonEmpty(idValue)) {
    return { found: false, seq: null, envelope: null, readable: false }
  }
  const scan = async events => {
    let rejectedReason = null
    for (const event of events) {
      if (event?.type !== 'assistant/message') continue
      const text = extractText(event.data?.message)
      if (!text.includes(marker)) continue
      for (const envelope of parseMarkerEnvelopes(text, marker)) {
        if (envelope?.[idField] !== idValue) continue
        let accepted = true
        if (typeof validate === 'function') {
          try { accepted = await validate({ envelope, event, seq: event.seq ?? null }) } catch { accepted = false }
        }
        const valid = accepted === true || accepted?.valid === true
        if (valid) return { found: true, seq: event.seq ?? null, envelope, rejectedReason: null }
        if (rejectedReason === null) rejectedReason = typeof accepted === 'object' && accepted?.reason ? accepted.reason : 'invalid-envelope'
      }
    }
    return { found: false, seq: null, envelope: null, rejectedReason }
  }
  let readable = false
  let rejectedReason = null
  if (typeof liveSession?.snapshotEvents === 'function') {
    try {
      const liveEvents = liveSession.snapshotEvents()
      if (Array.isArray(liveEvents)) {
        readable = true
        const hit = await scan(liveEvents)
        if (hit.found) return { ...hit, readable: true, source: 'live-events' }
        rejectedReason = rejectedReason ?? hit.rejectedReason
      }
    } catch { /* fall through to durable log */ }
  }
  if (typeof sessionController?.events === 'function') {
    try {
      const events = await readSessionEvents(sessionController, sessionId, signal)
      readable = true
      const hit = await scan(events)
      if (hit.found) return { ...hit, readable: true, source: 'durable-log' }
      rejectedReason = rejectedReason ?? hit.rejectedReason
    } catch { /* unreadable durable log */ }
  }
  return { found: false, seq: null, envelope: null, readable, rejectedReason }
}

/** Strict 3-state classification with explicit resend/verification guard flags. */
export function classifyInFlight({ deliveryFound = false, deliveryProvenAbsent = false, replyFound = false } = {}) {
  if (replyFound) {
    return { stage: INFLIGHT_STATES.ANSWERED, needsVerification: false, canResend: false }
  }
  if (deliveryFound) {
    return { stage: INFLIGHT_STATES.AWAITING_REPLY, needsVerification: false, canResend: false }
  }
  if (deliveryProvenAbsent) {
    return { stage: INFLIGHT_STATES.UNDELIVERED, needsVerification: false, canResend: true }
  }
  return { stage: INFLIGHT_STATES.UNDELIVERED, needsVerification: true, canResend: false }
}

/**
 * Aggregate read-only/reconciling in-flight view across consult, exchange,
 * review fix requests and manager handover results for one space.
 */
export async function reconcileInFlight({
  spaceId,
  store = null,
  consult = null,
  exchange = null,
  reviewStore = null,
  managerHandoverStore = null,
  ownerHandoverStore = null,
  sessionController = null,
  sessions = null,
  signal,
} = {}) {
  if (!nonEmpty(spaceId)) throw new Error('reconcileInFlight requires spaceId')
  const checkedAt = new Date().toISOString()
  const items = []
  const consultReport = consult && typeof consult.reconcileInFlight === 'function'
    ? await consult.reconcileInFlight({ spaceId, signal })
    : null
  if (consultReport) items.push(...consultReport.items)
  const exchangeReport = exchange && typeof exchange.reconcileInFlight === 'function'
    ? await exchange.reconcileInFlight({ spaceId, signal })
    : null
  if (exchangeReport) items.push(...exchangeReport.items)

  if (reviewStore && typeof reviewStore.list === 'function') {
    for (const review of reviewStore.list().filter(item => item.spaceId === spaceId)) {
      const lastRound = review.rounds?.at(-1) ?? null
      if (!lastRound || (!lastRound.fixRequest && !(lastRound.fixAttempts?.length > 0))) continue
      const lastAttempt = lastRound.fixAttempts?.at(-1) ?? null
      const deliveryId = lastRound.fixRequest?.deliveryId ?? lastAttempt?.deliveryId ?? null
      const sessionId = lastRound.fixRequest?.sessionId ?? lastAttempt?.sessionId ?? review.executorSessionId
      const evidence = deliveryId && sessionId
        ? await findRequestEvidence({ liveSession: sessions?.get?.(sessionId) ?? null, sessionController, sessionId, requestId: deliveryId, signal })
        : null
      const delivered = Boolean(lastRound.fixRequest) || evidence?.found === true
      const terminalReview = review.status === 'passed' || review.status === 'adjudication-required'
      const answered = (review.currentCandidate?.round ?? 0) > lastRound.round || review.rounds.length > lastRound.round || terminalReview
      const state = classifyInFlight({
        deliveryFound: delivered,
        deliveryProvenAbsent: evidence?.provenAbsent === true,
        replyFound: answered,
      })
      items.push({
        kind: 'review-fix',
        id: `${review.id}:r${lastRound.round}`,
        reviewId: review.id,
        ticket: review.issueKey,
        requestId: deliveryId,
        targetSessionId: sessionId,
        currentExecutorSessionId: review.executorSessionId,
        targetCurrent: sessionId === review.executorSessionId,
        round: lastRound.round,
        candidateCommit: lastRound.candidateCommit,
        ...state,
        canResend: state.canResend && sessionId === review.executorSessionId,
        evidence,
      })
    }
  }

  const managerResults = managerHandoverStore && typeof managerHandoverStore.listResults === 'function'
    ? managerHandoverStore.listResults(spaceId)
    : []
  const ownerRecovery = ownerHandoverStore && store
    ? (() => {
      const space = store.getSpace(spaceId)
      if (!space) return []
      return allSpaceRepos(space).map(repo => {
        let h = null
        try {
          if (typeof ownerHandoverStore.getRepository === 'function') h = ownerHandoverStore.getRepository(spaceId, repo.workspaceId)
          else if (typeof ownerHandoverStore.history === 'function') h = ownerHandoverStore.history(spaceId, repo.workspaceId)
        } catch { h = null }
        const last = h?.history?.at(-1) ?? null
        return { workspaceId: repo.workspaceId, hasBaseline: Boolean(h?.current), currentSessionId: h?.current?.sessionId ?? null, lastKind: last?.kind ?? null, recovery: last?.recovery ?? null }
      })
    })()
    : []

  const counts = {
    undelivered: items.filter(item => item.stage === INFLIGHT_STATES.UNDELIVERED).length,
    awaitingReply: items.filter(item => item.stage === INFLIGHT_STATES.AWAITING_REPLY).length,
    answered: items.filter(item => item.stage === INFLIGHT_STATES.ANSWERED).length,
    needsVerification: items.filter(item => item.needsVerification === true).length,
  }
  return { spaceId, checkedAt, counts, items, managerResults, ownerRecovery }
}
