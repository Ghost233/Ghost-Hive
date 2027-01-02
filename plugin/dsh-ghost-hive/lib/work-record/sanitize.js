import { redactSensitiveText } from '../redact.js'

const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g
const EXTRA_SECRETS = [
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b(?:xox[baprs]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{20,})\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi,
]
const SENSITIVE_QUERY_KEY = /(?:^|[-_.])(?:token|access[-_]?token|refresh[-_]?token|auth|authorization|api[-_]?key|apikey|secret|password|passwd|signature|sig|credential|cookie|session|private[-_]?key|key)(?:$|[-_.])/i

const LABELED_COMMIT_SHA = /(基线提交：)([0-9a-f]{40}|[0-9a-f]{64})(?=[\s·，,。；;）)\]]|$)/g

function scrub(text) {
  let next = String(text ?? '')
  const privateKey = '\u0000PRIVATE_KEY\u0000'
  const commitShas = []
  next = next.replace(PRIVATE_KEY_BLOCK, privateKey)
  // Explicitly labeled Git baseline commit SHAs are public traceability evidence
  // (same rationale as sanitizeEvidenceUrl and version commit SHAs in format.js).
  // Unlabeled long hex blobs stay redacted by redactSensitiveText.
  next = next.replace(LABELED_COMMIT_SHA, (_whole, label, sha) => {
    const token = `\u0000COMMIT_SHA_${commitShas.length}\u0000`
    commitShas.push(label + sha)
    return token
  })
  next = redactSensitiveText(next)
  for (const pattern of EXTRA_SECRETS) next = next.replace(pattern, match => {
    if (match.includes('://')) return match.replace(/^([a-z][a-z0-9+.-]*:\/\/).*@/i, '$1[redacted]@')
    return '[redacted-secret]'
  })
  // A token inside an Authorization-style URL query is not always caught by key=value rules.
  next = next.replace(/([?&][^=\s&#]+=)([^&#\s]+)/g, (whole, prefix, value) => {
    const key = prefix.slice(1, -1)
    return SENSITIVE_QUERY_KEY.test(key) || /token|secret|passw|signature/i.test(value) ? prefix + '[redacted]' : whole
  })
  for (let i = 0; i < commitShas.length; i += 1) {
    next = next.replace(`\u0000COMMIT_SHA_${i}\u0000`, commitShas[i])
  }
  next = next.replace(privateKey, '[redacted-private-key]')
  return next
}

/** Clean user-provided record text and strip credentials before storage, GitHub upload or display. */
export function sanitizeRecordText(value) {
  const original = String(value ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
  let text = original
  // Record markers are emitted only by format.js; user text must not imitate or hide them.
  text = text.replace(/<!--/g, '&lt;!--')
  text = scrub(text)
  if (text.includes('\u0000')) text = text.replaceAll('\u0000', '')
  return { text: text.trim(), redacted: text !== original }
}

/** Human comments can be large; keep the readback bounded and sanitized. */
export function sanitizeReadbackBody(value) {
  const original = String(value ?? '').replace(/\r\n?/g, '\n')
  let text = scrub(original)
  if (text.includes('\u0000')) text = text.replaceAll('\u0000', '')
  const limit = 60000
  const truncated = text.length > limit
  return { text: truncated ? text.slice(0, limit) + '\n[内容过长，已截断]' : text, redacted: text !== original, truncated }
}

/** Only public http(s) evidence links, without userinfo, fragments or credential query values. */
export function sanitizeEvidenceUrl(raw) {
  let url
  try { url = new URL(String(raw ?? '').trim()) } catch { return null }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) return null
  url.username = ''
  url.password = ''
  url.hash = ''
  for (const key of [...url.searchParams.keys()]) {
    if (SENSITIVE_QUERY_KEY.test(key)) url.searchParams.delete(key)
  }
  // Public commit/release object ids in a URL path are traceability evidence, not
  // opaque credentials (same rationale as version commit SHAs in format.js).
  const pathShas = []
  url.pathname = url.pathname.replace(/\/([0-9a-f]{40}|[0-9a-f]{64})(?=\/|$)/g, (_whole, sha) => {
    pathShas.push(sha)
    return '/git-sha-placeholder-' + (pathShas.length - 1)
  })
  let result = scrub(url.toString())
  for (let index = 0; index < pathShas.length; index += 1) result = result.replace('git-sha-placeholder-' + index, pathShas[index])
  if (/[?&](token|secret|password)=[^&]*/i.test(result)) result = result.replace(/([?&])[^=?&#]*(token|secret|password)[^=]*=[^&#]*/gi, '$1[redacted]')
  return result.replace(/\/$/, '')
}

export { scrub as redactWorkText }
