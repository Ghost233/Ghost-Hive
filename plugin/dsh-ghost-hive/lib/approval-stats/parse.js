// Pure command classifier for Ghost-Hive approval statistics (#112 / M6).
// It never executes input, never keeps raw argument values in its result, and
// only exposes the program, a known subcommand and an argument-free shape.
export const MAX_COMMAND_CHARS = 100

const SAFE_COMMAND = /^[A-Za-z0-9_][A-Za-z0-9_.+-]*$/
const SAFE_SUBCOMMAND = /^[A-Za-z][A-Za-z0-9:_-]{0,31}$/
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
const SAFE_FLAG = /^--?[A-Za-z][A-Za-z0-9-]{0,24}$/

// Only commands with a real subcommand vocabulary are split into command +
// subcommand. Arbitrary first arguments (echo text, cat file) stay arguments
// so private prose can never become a group label.
const SUBCOMMAND_COMMANDS = new Set([
  'git', 'npm', 'yarn', 'pnpm', 'cargo', 'go', 'docker', 'podman', 'kubectl', 'helm', 'gh',
  'uv', 'pip', 'pip3', 'poetry', 'brew', 'apt', 'apt-get', 'dnf', 'yum', 'apk', 'systemctl',
  'aws', 'gcloud', 'terraform', 'swift', 'dotnet', 'rustup', 'conda', 'mamba', 'composer', 'gem',
  'bundle', 'mvn', 'gradle', 'flutter', 'dart', 'deno', 'bun', 'wrangler', 'supabase', 'vercel', 'flyctl',
])

// Commands that wrap or evaluate another command cannot be quick-added from a
// grouped statistic without widening past what the observed command means.
const WRAPPER_COMMANDS = new Set([
  'sh', 'bash', 'zsh', 'dash', 'fish', 'ksh', 'eval', 'exec', 'env', 'sudo', 'doas', 'nohup',
  'timeout', 'xargs', 'command', 'builtin', 'source', '.',
])

const SENSITIVE_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i,
  /https?:\/\/[^\s/@]+:[^\s/@]+@/i,
  /(?:^|[\s'"])[\w.-]*(?:token|password|passwd|secret|authorization|api[_-]?key|apikey|x-api-key|access[_-]?token|refresh[_-]?token|cookie|set-cookie)\s*[=:]\s*[^\s'"]+/i,
  /\b(?=[0-9a-f]{32,}\b)(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{32,}\b/i,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
  /\b(?:sk-[A-Za-z0-9_-]{6,}|sk-ant-[A-Za-z0-9_-]{6,}|AIza[0-9A-Za-z_-]{10,}|glpat-[A-Za-z0-9_-]{10,})\b/,
  /\b(?:AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{20,})\b/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}\b/i,
  /(?:^|\s)--?(?:token|password|passwd|secret|api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|client[-_]?secret|private[-_]?key|authorization|cookie|auth)(?:=|\s+)\S+/i,
  /\b[A-Z0-9_]*(?:TOKEN|PASSWORD|PASSWD|SECRET|API_?KEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIAL|COOKIE)[A-Z0-9_]*\s*=/,
  /(?:^|[\s'"=:])(?:\S*\/)?\.ssh\//,
  /(?:^|\s)(?:\S*\/)?(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)(?:\s|\.|$)/,
  /(?:^|[\s'"=:])(?:\S*\/)?\.env(?:\.[\w.-]+)?(?=$|[\s'";|&])/i,
]

const SENSITIVE_ARGUMENT_KEY = /(?:token|password|passwd|secret|api[_-]?key|apikey|authorization|cookie|credential|private[_-]?key|access[_-]?key)/i

/** True when non-Bash tool arguments carry secret-bearing values or secret-named fields. */
export function hasSensitiveArguments(args) {
  const seen = new Set()
  const walk = (value, depth) => {
    if (typeof value === 'string') return isSensitiveCommand(value)
    if (value === null || typeof value !== 'object') return false
    if (depth > 16 || seen.has(value)) return depth > 16
    seen.add(value)
    if (Array.isArray(value)) return value.some(item => walk(item, depth + 1))
    for (const [key, item] of Object.entries(value)) {
      if (SENSITIVE_ARGUMENT_KEY.test(key)) return true
      if (walk(item, depth + 1)) return true
    }
    return false
  }
  return walk(args, 0)
}

/** True when the raw command carries credentials or secret-bearing material. */
export function isSensitiveCommand(raw) {
  const text = String(raw ?? '')
  return SENSITIVE_PATTERNS.some(pattern => pattern.test(text))
}

function baseName(token) {
  const slash = token.lastIndexOf('/')
  return slash >= 0 ? token.slice(slash + 1) : token
}

/** Tokenize only the first simple command; stop at a top-level shell operator. */
function scanFirstCommand(raw) {
  const tokens = []
  let current = ''
  let inToken = false
  let quote = null
  let compound = false
  let parseError = false
  let dynamic = false
  const push = () => { if (inToken) { tokens.push(current); current = ''; inToken = false } }
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (quote === 'single') {
      if (ch === "'") quote = null
      else current += ch
      inToken = true
      continue
    }
    if (quote === 'double') {
      if (ch === '\\') {
        const next = raw[i + 1]
        if (next === undefined) { parseError = true; break }
        current += next; inToken = true; i += 1; continue
      }
      if (ch === '"') { quote = null; inToken = true; continue }
      if (ch === '`') { dynamic = true; compound = true }
      if (ch === '$' && (raw[i + 1] === '(' || /[A-Za-z0-9_@*#?$!{-]/.test(raw[i + 1] ?? ''))) dynamic = true
      current += ch; inToken = true; continue
    }
    if (ch === "'") { quote = 'single'; inToken = true; continue }
    if (ch === '"') { quote = 'double'; inToken = true; continue }
    if (ch === '\\') {
      const next = raw[i + 1]
      if (next === undefined) { parseError = true; break }
      current += next; inToken = true; i += 1; continue
    }
    if (ch === '`') { dynamic = true; compound = true; break }
    if (ch === '$' && raw[i + 1] === '(') { dynamic = true; compound = true; break }
    if (';|&<>\n\r'.includes(ch)) {
      compound = true
      break
    }
    if (ch === '(' || ch === ')') { compound = true; break }
    if (ch === '$' && /[A-Za-z0-9_@*#?$!{-]/.test(raw[i + 1] ?? '')) dynamic = true
    if (ch === '#' && !inToken) { parseError = true; break }
    if (/\s/.test(ch)) { push(); continue }
    current += ch; inToken = true
  }
  if (quote !== null) parseError = true
  push()
  return { tokens, compound, parseError, dynamic }
}

function shapeOf(command, subcommand, rest) {
  const parts = [command]
  if (subcommand) parts.push(subcommand)
  const flags = []
  let positional = 0
  for (const token of rest) {
    if (SAFE_FLAG.test(token)) flags.push(token)
    else positional += 1
  }
  flags.sort()
  parts.push(...flags)
  if (positional > 0) parts.push('<' + positional + ' arg>')
  return parts.join(' ')
}

function ignored(reason) {
  return { counted: false, reason, command: null, subcommand: null, groupKey: null, kind: 'command', parseStatus: null, shape: null, quickAddEligible: false, quickAddReason: null }
}

/** Classify one raw Bash command string for statistics and quick-add safety. */
export function classifyCommand(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (text === '') return ignored('empty')
  // Count Unicode code points so CJK and astral characters follow visible length.
  if (Array.from(text).length > MAX_COMMAND_CHARS) return ignored('too-long')
  if (isSensitiveCommand(text)) return ignored('sensitive')
  const scan = scanFirstCommand(text)
  const tokens = [...scan.tokens]
  let envPrefix = false
  while (tokens.length > 0 && ENV_ASSIGNMENT.test(tokens[0])) { tokens.shift(); envPrefix = true }
  if (tokens.length === 0) return ignored('unparseable')
  const rawCommand = baseName(tokens[0])
  const commandValid = rawCommand.length > 0 && SAFE_COMMAND.test(rawCommand)
  const command = commandValid ? rawCommand : '(unknown)'
  const wrapper = WRAPPER_COMMANDS.has(command)
  let subcommand = null
  let rest = tokens.slice(1)
  if (commandValid && !wrapper && SUBCOMMAND_COMMANDS.has(command) && rest.length > 0 && SAFE_SUBCOMMAND.test(rest[0])) {
    subcommand = rest[0]
    rest = rest.slice(1)
  }
  const ambiguous = scan.parseError || scan.dynamic || envPrefix || !commandValid || wrapper
  const parseStatus = scan.compound ? 'compound' : ambiguous ? 'ambiguous' : 'simple'
  let quickAddReason = null
  if (parseStatus !== 'simple') {
    if (scan.compound) quickAddReason = 'compound'
    else if (wrapper) quickAddReason = 'wrapper'
    else if (envPrefix) quickAddReason = 'env-prefix'
    else quickAddReason = 'ambiguous'
  }
  const quickAddEligible = parseStatus === 'simple' && !wrapper
  return {
    counted: true,
    reason: null,
    command,
    subcommand,
    groupKey: subcommand ? command + ' ' + subcommand : command,
    kind: 'command',
    parseStatus,
    shape: shapeOf(command, subcommand, rest),
    quickAddEligible,
    quickAddReason,
  }
}

/** Classify one native tool call; `run_code` is only a container for nested calls. */
export function classifyToolCall(toolName, args) {
  if (toolName === 'bash') {
    if (args && typeof args === 'object' && !Array.isArray(args) && typeof args.command === 'string') return classifyCommand(args.command)
    return ignored('unparseable')
  }
  if (toolName === 'run_code') return ignored('container')
  const name = typeof toolName === 'string' ? toolName.trim() : ''
  if (name === '' || name.length > 64 || !SAFE_COMMAND.test(name)) return ignored('unparseable')
  // Non-Bash tool bodies are never length-truncated like shell commands, but
  // secret-bearing paths/values and secret-named fields are still excluded whole.
  if (hasSensitiveArguments(args)) return ignored('sensitive')
  return {
    counted: true,
    reason: null,
    command: name,
    subcommand: null,
    groupKey: name,
    kind: 'tool',
    parseStatus: 'simple',
    shape: name,
    quickAddEligible: true,
    quickAddReason: null,
  }
}
