// Batched reply receipt formatting and config normalization for Ghost Hive consults.
// Keeps per-reply durable ledger entries while coalescing burst replies bound for the
// same originating session (for example, 60 owners replying to one space manager).

export const REPLY_ENVELOPE_PREFIX = '[HIVE-CONSULT-REPLY] '
export const REPLY_BATCH_ENVELOPE_PREFIX = '[HIVE-CONSULT-REPLY-BATCH] '
export const REPLY_BATCH_REQUEST_PREFIX = 'hive:reply-batch:'
export const DEFAULT_REPLY_BATCH_DEBOUNCE_MS = 120
export const DEFAULT_REPLY_BATCH_MAX_SIZE = 64
export const DEFAULT_REPLY_BATCH_MAX_CHARS = 64000

export function normalizeReplyBatchConfig({ replyBatch = null, coalesce = null } = {}) {
  const explicitEnabled = typeof replyBatch?.enabled === 'boolean' ? replyBatch.enabled : null
  const enabled = explicitEnabled !== null ? explicitEnabled : Boolean(coalesce?.enabled)
  const alwaysBatch = explicitEnabled === true
  const rawDebounce = replyBatch?.debounceMs ?? coalesce?.debounceMs ?? DEFAULT_REPLY_BATCH_DEBOUNCE_MS
  const debounceMs = Number.isFinite(Number(rawDebounce)) && Number(rawDebounce) >= 0
    ? Math.floor(Number(rawDebounce))
    : DEFAULT_REPLY_BATCH_DEBOUNCE_MS
  const rawMaxSize = replyBatch?.maxBatchSize ?? DEFAULT_REPLY_BATCH_MAX_SIZE
  const maxBatchSize = Number.isInteger(Number(rawMaxSize)) && Number(rawMaxSize) >= 1
    ? Number(rawMaxSize)
    : DEFAULT_REPLY_BATCH_MAX_SIZE
  const rawMaxChars = replyBatch?.maxBatchChars ?? DEFAULT_REPLY_BATCH_MAX_CHARS
  const maxBatchChars = Number.isInteger(Number(rawMaxChars)) && Number(rawMaxChars) >= 1024
    ? Number(rawMaxChars)
    : DEFAULT_REPLY_BATCH_MAX_CHARS
  return { enabled, alwaysBatch, debounceMs, maxBatchSize, maxBatchChars }
}

export function buildReplyPayload(reply, consultRecord, replyId, replyRequestId) {
  return {
    replyId,
    replyRequestId,
    consultId: reply.consultId,
    originRequestId: consultRecord?.ownerRequestId ?? `hive:consult:${reply.consultId}`,
    spaceId: reply.spaceId,
    question: reply.question,
    ticket: reply.ticket,
    answer: reply.answer,
    fromSessionId: reply.fromSessionId,
    toSessionId: reply.toSessionId,
    ownerEventSeq: reply.ownerEventSeq,
    ...(reply.planReceipt ? { planReceipt: structuredClone(reply.planReceipt) } : {}),
  }
}

export function formatReplyEnvelope(reply, consultRecord, replyId, replyRequestId) {
  return REPLY_ENVELOPE_PREFIX + JSON.stringify(buildReplyPayload(reply, consultRecord, replyId, replyRequestId))
}

export function formatReplyBatchEnvelope({ batchId, requestId, spaceId, toSessionId, items }) {
  return REPLY_BATCH_ENVELOPE_PREFIX + JSON.stringify({
    batchId,
    requestId,
    spaceId,
    toSessionId,
    count: items.length,
    replies: items.map(({ reply, consultRecord, replyId, replyRequestId }) =>
      buildReplyPayload(reply, consultRecord, replyId, replyRequestId),
    ),
  })
}

export function chunkReplyItems(items, { maxBatchSize = DEFAULT_REPLY_BATCH_MAX_SIZE, maxBatchChars = DEFAULT_REPLY_BATCH_MAX_CHARS } = {}) {
  const chunks = []
  let current = []
  let currentChars = REPLY_BATCH_ENVELOPE_PREFIX.length + 160
  for (const item of items) {
    const serialized = JSON.stringify(buildReplyPayload(item.reply, item.consultRecord, item.replyId, item.replyRequestId))
    const itemChars = serialized.length + 2
    if (current.length > 0 && (current.length >= maxBatchSize || currentChars + itemChars > maxBatchChars)) {
      chunks.push(current)
      current = []
      currentChars = REPLY_BATCH_ENVELOPE_PREFIX.length + 160
    }
    current.push(item)
    currentChars += itemChars
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

export function parseReplyBatchEnvelope(text) {
  if (typeof text !== 'string' || !text.startsWith(REPLY_BATCH_ENVELOPE_PREFIX)) return null
  try {
    const parsed = JSON.parse(text.slice(REPLY_BATCH_ENVELOPE_PREFIX.length))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.replies)) return null
    return parsed
  } catch {
    return null
  }
}
