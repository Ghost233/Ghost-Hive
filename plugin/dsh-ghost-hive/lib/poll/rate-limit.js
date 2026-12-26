function headerLookup(headers, name) {
  if (!headers) return undefined
  if (typeof headers.get === 'function') return headers.get(name) ?? headers.get(name.toLowerCase())
  if (typeof headers.getAll === 'function' && name === 'retry-after') return headers.getAll('Retry-After')?.[0]
  const entries = headers instanceof Map ? headers.entries() : Object.entries(headers)
  for (const [key, value] of entries) {
    if (String(key).toLowerCase() === name) return Array.isArray(value) ? value[0] : value
  }
  return undefined
}

function collectHeaderValues(error) {
  const headers = error?.headers ?? error?.response?.headers ?? error?.cause?.headers
  const stderr = String(error?.stderr ?? error?.cause?.stderr ?? error?.response?.stderr ?? '')
  const stderrHeaders = {}
  for (const line of stderr.split(/\r?\n/)) {
    const match = /^([a-zA-Z][a-zA-Z0-9-]*):\s*(.+)$/.exec(line.trim())
    if (match) stderrHeaders[match[1].toLowerCase()] = match[2].trim()
  }
  const get = name => headerLookup(headers, name) ?? stderrHeaders[name]
  return {
    retryAfter: get('retry-after'),
    reset: get('x-ratelimit-reset'),
    remaining: get('x-ratelimit-remaining'),
    hasHeaders: Boolean(headers && (headers instanceof Map || Object.keys(headers).length > 0 || typeof headers.get === 'function')) || Object.keys(stderrHeaders).length > 0,
  }
}

function extractStatus(error, stderr) {
  const candidates = [error?.status, error?.statusCode, error?.httpStatus, error?.response?.status, error?.cause?.status]
  for (const candidate of candidates) {
    const n = Number(candidate)
    if (n === 403 || n === 429) return n
  }
  const text = String(error?.message ?? '') + '\n' + stderr
  const m = /HTTP(?:\/\d+(?:\.\d+)?)?\s*[:：]?\s*(403|429)\b/i.exec(text) ?? /(?:^|\s)(403|429)\s*(?:Too Many Requests|Forbidden|rate limit)/i.exec(text)
  return m ? Number(m[1]) : null
}

function parseRetryAfter(value, nowMs) {
  if (value === undefined || value === null) return null
  const text = String(value).trim()
  if (/^\d+(?:\.\d+)?$/.test(text)) return nowMs + Math.ceil(Number(text) * 1000)
  const at = Date.parse(text)
  return Number.isFinite(at) ? at : null
}

function parseReset(value, nowMs) {
  if (value === undefined || value === null || value === '') return null
  const numeric = Number(String(value).trim())
  if (!Number.isFinite(numeric) || numeric <= 0) return null
  return numeric > 1e12 ? numeric : Math.ceil(numeric * 1000)
}

/** Parse GitHub 403/429 rate limit signals into a concrete epoch-ms recovery time. */
export function parseRateLimit(error, nowMs = Date.now(), options = {}) {
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now()
  const precomputed = error?.rateLimitInfo
  if (precomputed && Number.isFinite(Number(precomputed.resetAt))) {
    return { limited: true, resetAt: Math.max(Number(precomputed.resetAt), now + 1000), source: precomputed.source ?? 'cached', status: precomputed.status ?? null }
  }
  const stderr = String(error?.stderr ?? error?.cause?.stderr ?? '')
  const message = String(error?.message ?? error?.cause?.message ?? '')
  const text = message + '\n' + stderr
  const headers = collectHeaderValues(error)
  const status = extractStatus(error, stderr)
  const messageRetry = /retry[- ]after[:=\s]+(\d+)\s*(?:seconds?|s)?/i.exec(text) ?? /retry after\s+(\d+)\s*seconds/i.exec(text)
  const remainingZero = String(headers.remaining ?? '').trim() === '0'
  const resetAtHeader = parseReset(headers.reset, now)
  const retryAt = parseRetryAfter(headers.retryAfter, now) ?? (messageRetry ? now + Number(messageRetry[1]) * 1000 : null)
  const rateLimitText = /rate\s*limit|too many requests|http\s+429/i.test(text)
  const limited = status === 429
    || (status === 403 && (remainingZero || retryAt !== null || resetAtHeader !== null || rateLimitText))
    || (status === null && (remainingZero && rateLimitText))
  if (!limited) return { limited: false, resetAt: null }

  let candidate = retryAt ?? resetAtHeader
  let source = retryAt !== null ? 'retry-after' : candidate !== null ? 'x-ratelimit-reset' : 'backoff'
  if (candidate !== null && candidate <= now) {
    candidate = now + 1_000
    source = 'minimum-backoff'
  }
  if (candidate === null) {
    const baseDelayMs = Number(options.baseDelayMs) > 0 ? Number(options.baseDelayMs) : 30_000
    const maxDelayMs = Number(options.maxDelayMs) > 0 ? Number(options.maxDelayMs) : 15 * 60_000
    const attempt = Math.max(1, Number(options.attempt) || 1)
    candidate = now + Math.min(maxDelayMs, baseDelayMs * (2 ** Math.min(8, attempt - 1)))
  }
  return { limited: true, resetAt: Math.ceil(candidate), source, status }
}

export function isRateLimitError(error, nowMs = Date.now(), options = {}) {
  return parseRateLimit(error, nowMs, options).limited
}

export function wrapExecForRateLimits(exec) {
  let observed = []
  const tracked = (...args) => Promise.resolve().then(() => exec(...args)).catch(error => {
    observed.push(error)
    throw error
  })
  return {
    exec: tracked,
    observedErrors() { return observed.slice() },
    clearObserved() { observed = [] },
  }
}

export function findRateLimitInErrors(errors, nowMs, options = {}) {
  const list = Array.isArray(errors) ? errors : [errors]
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (!list[index]) continue
    const info = parseRateLimit(list[index], nowMs, options)
    if (info.limited) return info
  }
  return null
}
