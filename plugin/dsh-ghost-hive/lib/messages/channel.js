// Ghost Hive built-in message channel (Hive #184 M4 / #144).
//
// Formal dispatch is a native product flow, not a user-defined automation rule.
// This module is the single admission/idempotency seam used by the capacity
// service before it invokes the existing native execution delivery. It keeps
// NO second receipt ledger: the execution store's deliveries remain the sole
// record of request keys, acceptance and verification. The channel only:
//   1. coalesces duplicate in-process events for the same stable event id;
//   2. recognises an event/message already present in the existing ledger;
//   3. refuses unauthorized, not-ready, paused or disabled sends before any
//      transport side effect;
//   4. stamps the event id on the resulting existing delivery for restart-safe
//      duplicate detection and returns that delivery receipt unchanged.
// It only calls the supplied formal-dispatch transport. DSH subagent internals
// are never inspected, subscribed to or modified here.

const nonEmpty = value => typeof value === 'string' && value.trim() !== ''

function splitIssueKey(issueKey) {
  const text = nonEmpty(issueKey) ? issueKey.trim() : ''
  const at = text.lastIndexOf('#')
  if (at <= 0) return null
  return { repoKey: text.slice(0, at), number: Number(text.slice(at + 1)) }
}

function findExisting(executionStore, request) {
  if (!executionStore || typeof executionStore.getByIssue !== 'function') return { record: null, delivery: null }
  const parsed = splitIssueKey(request.issueKey)
  if (!parsed || !Number.isSafeInteger(parsed.number)) return { record: null, delivery: null }
  const record = executionStore.getByIssue(parsed.repoKey, parsed.number) ?? null
  if (!record) return { record: null, delivery: null }
  const delivery = (record.deliveries ?? []).find(item =>
    (nonEmpty(request.messageId) && item?.id === request.messageId)
    || (nonEmpty(request.eventId) && item?.eventId === request.eventId)) ?? null
  return { record, delivery }
}

function receiptOf(delivery, messageId) {
  const status = delivery?.status ?? 'unknown'
  return {
    deliveryId: delivery?.id ?? messageId ?? null,
    sessionId: delivery?.sessionId ?? null,
    status,
    userSeq: delivery?.userSeq ?? null,
    turn: delivery?.turn ?? null,
    endSeq: delivery?.endSeq ?? null,
    endKind: delivery?.endKind ?? null,
    error: delivery?.error ?? null,
  }
}

function outcomeStatus(delivery) {
  if (delivery?.status === 'accepted' || delivery?.status === 'observed') return 'sent'
  if (delivery?.status === 'rejected') return 'rejected'
  return 'unknown'
}

function duplicateOutcome(record, delivery, request) {
  return {
    status: 'duplicate',
    duplicate: true,
    skipped: false,
    record,
    delivery,
    receipt: receiptOf(delivery, request.messageId),
  }
}

/**
 * Create the built-in message channel over the existing execution ledger.
 * No rule store or extra persistence is required.
 */
export function createMessageChannel({ executionStore } = {}) {
  const inFlight = new Set()
  let disposed = false

  function sendFormalDispatch(request, transport) {
    if (!request || typeof request !== 'object') return Promise.resolve({ status: 'skipped', duplicate: false, skipped: true, reason: 'invalid-message' })
    if (!nonEmpty(request.eventId) || !nonEmpty(request.messageId)) return Promise.resolve({ status: 'skipped', duplicate: false, skipped: true, reason: 'missing-stable-key' })
    const eventId = request.eventId.trim()
    const messageId = request.messageId.trim()
    const normalized = { ...request, eventId, messageId }
    if (disposed) return Promise.resolve({ status: 'skipped', duplicate: false, skipped: true, reason: 'disposed' })
    const pending = [...inFlight].find(item => item.issueKey === normalized.issueKey && item.spaceId === normalized.spaceId
      && (item.eventId === eventId || item.messageId === messageId))
    if (pending) {
      // A duplicate event that arrives while the first send is still in flight
      // waits for that exact send and reports itself as a duplicate. It never
      // starts a second transport or stamps the ledger twice.
      return pending.work.then(
        result => result?.skipped === true
          ? { ...result, originalStatus: result.status }
          : { ...duplicateOutcome(result.record, result.delivery ?? null, normalized), originalStatus: result.status },
        error => { throw error },
      )
    }
    const existing = findExisting(executionStore, normalized)
    if (existing.record && existing.record.spaceId !== normalized.spaceId) return Promise.resolve({ status: 'skipped', skipped: true, reason: 'space-mismatch' })
    if (existing.delivery) return Promise.resolve(duplicateOutcome(existing.record, existing.delivery, normalized))
    const work = (async () => {
      // Admission is the last gate before the existing native sender. It is
      // evaluated for fresh sends only; duplicates above are read-only.
      if (typeof normalized.admit === 'function') {
        let admitted
        try { admitted = await normalized.admit(normalized) } catch { admitted = { allowed: false, reason: 'admission-error' } }
        const allowed = admitted === true || admitted?.allowed === true
        if (!allowed) {
          const reason = typeof admitted === 'object' && nonEmpty(admitted?.reason) ? admitted.reason : 'not-admitted'
          return { status: 'skipped', duplicate: false, skipped: true, reason, record: existing.record ?? null, delivery: null, receipt: null }
        }
      }
      if (disposed) return { status: 'skipped', skipped: true, reason: 'disposed' }
      if (typeof transport !== 'function') throw new Error('正式派单消息通道缺少投递实现。')
      const sent = await transport(normalized)
      const record = sent?.record ?? sent ?? null
      let delivery = (record?.deliveries ?? []).find(item => item?.id === messageId) ?? null
      // Re-read by issue if the transport returned only a wrapper. Never infer a
      // receipt that is absent from the existing ledger.
      if (!delivery && executionStore && typeof executionStore.getByIssue === 'function') {
        const reread = findExisting(executionStore, normalized)
        delivery = reread.delivery
      }
      if (delivery && executionStore && typeof executionStore.update === 'function' && record?.id) {
        if (delivery.eventId !== eventId) {
          try {
            const stamped = executionStore.update(record.id, next => {
              const item = (next.deliveries ?? []).find(entry => entry?.id === messageId)
              if (item && !item.eventId) item.eventId = eventId
            })
            delivery = (stamped.deliveries ?? []).find(item => item?.id === messageId) ?? delivery
            return { status: outcomeStatus(delivery), duplicate: false, skipped: false, record: stamped, delivery, receipt: receiptOf(delivery, messageId) }
          } catch { /* keep the already-observed delivery below */ }
        }
      }
      if (!delivery) {
        return { status: 'unknown', duplicate: false, skipped: false, record, delivery: null, receipt: receiptOf(null, messageId) }
      }
      return { status: outcomeStatus(delivery), duplicate: false, skipped: false, record, delivery, receipt: receiptOf(delivery, messageId) }
    })()
    const entry = { eventId, messageId, issueKey: normalized.issueKey, spaceId: normalized.spaceId, work }
    inFlight.add(entry)
    return work.finally(() => {
      inFlight.delete(entry)
    })
  }

  return {
    sendFormalDispatch,
    pendingEvents() { return [...inFlight].map(item => item.eventId) },
    dispose() {
      disposed = true
      inFlight.clear()
    },
  }
}

export default createMessageChannel
