// Shared sensitive-text redaction for Ghost Hive (#80 patterns, reused).
// Provider/model error echoes frequently carry credentials (api keys,
// Authorization headers, credentialed URLs). Anything persisted into Hive
// stores or pushed into reminders/events MUST pass through here first: raw
// provider error text is never newly exposed, only redacted excerpts are.
// Keep in sync with lib/worktree.js redactHookOutput (same #80 discipline).

export function redactSensitiveText(text) {
  return String(text ?? '')
    // credentialed URLs: https://user:pass@host -> https://[redacted]@host
    .replace(/https?:\/\/[^\s/@]+:[^\s/@]+@/g, 'https://[redacted]@')
    // GitHub token shapes
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[redacted-token]')
    // Bearer / Basic header values FIRST (otherwise the key=value rule below
    // would consume only the word "Bearer" and leave the token behind).
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, '$1 [redacted]')
    // key=value style credential fields (covers api_key=, Authorization=, ...)
    .replace(/((?:token|password|passwd|secret|authorization|api[_-]?key|apikey|x-api-key|access[_-]?token|refresh[_-]?token|cookie|set-cookie)\s*[=:]\s*)[^\s'"]+/gi, '$1[redacted]')
    // common api-key id shapes (sk-..., sk-ant-, AIza..., glpat-, etc.)
    .replace(/\b(?:sk-[A-Za-z0-9_-]{6,}|sk-ant-[A-Za-z0-9_-]{6,}|AIza[0-9A-Za-z_-]{10,}|glpat-[A-Za-z0-9_-]{10,})\b/g, '[redacted-key]')
    // long opaque hex/base64 blobs that often echo raw secrets
    .replace(/\b[0-9a-f]{32,}\b/gi, '[redacted-hex]')
}

export default redactSensitiveText
