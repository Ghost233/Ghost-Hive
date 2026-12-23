import os from 'node:os'
// Read-only gh wrapper for #88 (T61a) isolated Host joint verification.
// HARD RULES (enforced in code, never by cfg):
// 1) Never pass caller argv through to real gh. Only a canonical argv rebuilt from
//    validated parts is executed: api --method GET --hostname github.com [flags] endpoint.
// 2) Reject unknown flags (including short-flag clusters/-XGET), duplicate method/host/flags,
//    extra positionals, --input and any non-whitelisted body field; only per_page (1..100, once)
//    with explicit --method GET is allowed and is rebuilt as a URL query parameter.
// 3) No sim POST bridge, no PUT/PATCH write routes, no kill-before-response or host SIGKILL.
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'

const argv = process.argv.slice(2)
const cfg = JSON.parse(fs.readFileSync(process.env.HIVE_RR_CFG, 'utf8'))

function appendLog(entry) {
  try { fs.appendFileSync(cfg.ghLog, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n') } catch { /* logging must never crash */ }
}
function fail(message, code = 2) {
  process.stderr.write(String(message) + '\n')
  process.exit(code)
}
function refuseWithLog(codeLabel, detail, methodLabel = 'UNKNOWN', apiPathLabel = '') {
  appendLog({ pid: process.pid, method: methodLabel, apiPath: apiPathLabel, route: 'refused', reason: codeLabel, exitCode: 2 })
  fail('wrapper hard-refuses (' + codeLabel + '): ' + detail, 2)
}

// Strict local-only synthetic issue view fixture (no extra flags or positionals).
if (argv[0] === 'issue' && argv[1] === 'view') {
  let num = null, repoSlug = null, repoSeen = false
  const rest = argv.slice(2)
  for (let i = 0; i < rest.length; i += 1) {
    const tok = rest[i]
    if (tok === '--repo' || tok === '-R') {
      if (repoSeen || i + 1 >= rest.length) refuseWithLog('issue-view-bad-repo-flag', tok, 'FIXTURE', 'issue-view')
      repoSeen = true; repoSlug = rest[++i]
    } else if (tok.startsWith('-')) {
      refuseWithLog('issue-view-unknown-option', tok, 'FIXTURE', 'issue-view')
    } else {
      if (num !== null || !/^\d+$/.test(tok)) refuseWithLog('issue-view-extra-positional', tok, 'FIXTURE', 'issue-view')
      num = Number(tok)
    }
  }
  if (repoSlug !== 'acme-ml/service-ml' || !Number.isSafeInteger(num) || num <= 0) {
    refuseWithLog('issue-view-not-allowlisted', String(repoSlug) + '#' + String(num), 'FIXTURE', 'issue-view')
  }
  appendLog({ pid: process.pid, method: 'GET', apiPath: 'repos/acme-ml/service-ml/issues/' + num, hostname: 'fixture.local', route: 'ml-issue-fixture', exitCode: 0 })
  process.stdout.write(JSON.stringify({ number: num, title: 'T88 model-limit joint #' + num, body: '## 验收标准\n\n- [ ] 核心实现', state: 'OPEN', labels: [], url: 'https://github.com/acme-ml/service-ml/issues/' + num, author: { login: 'Ghost233' }, updatedAt: new Date().toISOString() }) + '\n')
  process.exit(0)
}

function validSegment(seg) {
  return typeof seg === 'string' && seg.length > 0 && seg !== '.' && seg !== '..' && /^[A-Za-z0-9._~=-]+$/.test(seg)
}

function parseStrictGetApi(raw) {
  if (raw[0] !== 'api') return { error: 'subcommand-not-api' }
  let methodSeen = false, hostnameSeen = false, paginate = false, slurp = false, jq = null
  let perPage = null
  const positional = []
  const tokens = raw.slice(1)
  const needValue = i => (i + 1 < tokens.length ? tokens[i + 1] : null)
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]
    if (tok === '--method' || tok === '-X') {
      if (methodSeen) return { error: 'duplicate-method' }
      const v = needValue(i); if (v === null) return { error: 'missing-method-value' }
      i += 1; methodSeen = true
      if (String(v).toUpperCase() !== 'GET') return { error: 'non-get-method', method: String(v).toUpperCase() }
    } else if (tok.startsWith('--method=')) {
      if (methodSeen) return { error: 'duplicate-method' }
      methodSeen = true
      const v = tok.slice('--method='.length)
      if (v.toUpperCase() !== 'GET') return { error: 'non-get-method', method: v.toUpperCase() }
    } else if (tok.startsWith('-X') && tok !== '-X') {
      return { error: 'joined-short-method-unsupported' }
    } else if (tok === '--hostname') {
      if (hostnameSeen) return { error: 'duplicate-hostname' }
      const v = needValue(i); if (v === null) return { error: 'missing-hostname-value' }
      i += 1; hostnameSeen = true
      if (v !== 'github.com') return { error: 'hostname-not-allowlisted', host: v }
    } else if (tok.startsWith('--hostname=')) {
      if (hostnameSeen) return { error: 'duplicate-hostname' }
      hostnameSeen = true
      if (tok.slice('--hostname='.length) !== 'github.com') return { error: 'hostname-not-allowlisted' }
    } else if (tok === '--paginate' || tok === '--slurp') {
      if (tok === '--paginate') { if (paginate) return { error: 'duplicate-flag' }; paginate = true }
      else { if (slurp) return { error: 'duplicate-flag' }; slurp = true }
    } else if (tok === '--jq' || tok === '-q' || tok.startsWith('--jq=')) {
      if (jq !== null) return { error: 'duplicate-jq' }
      const v = tok.startsWith('--jq=') ? tok.slice(5) : needValue(i)
      if (v === null) return { error: 'missing-jq-value' }
      if (!tok.startsWith('--jq=')) i += 1
      if (!/^\.[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(v)) return { error: 'jq-filter-not-allowlisted' }
      jq = v
    } else if (tok === '-f' || tok === '-F' || tok === '--raw-field' || tok === '--field' || tok.startsWith('--raw-field=') || tok.startsWith('--field=')) {
      const inline = tok.startsWith('--') && tok.includes('=')
      const pair = inline ? tok.slice(tok.indexOf('=') + 1) : needValue(i)
      if (!inline) i += 1
      if (pair === null) return { error: 'missing-field-value' }
      const m = /^per_page=([1-9][0-9]?|100)$/.exec(pair)
      if (!m) return { error: 'unsupported-body-field' }
      if (perPage !== null) return { error: 'duplicate-per-page' }
      perPage = Number(m[1])
      if (!Number.isSafeInteger(perPage) || perPage < 1 || perPage > 100) return { error: 'per-page-out-of-range' }
    } else if (tok === '--input' || tok.startsWith('--input=')) {
      return { error: 'input-file-body-unsupported' }
    } else if (tok.startsWith('-')) {
      return { error: 'unknown-option' }
    } else {
      if (positional.length >= 1) return { error: 'extra-positional' }
      positional.push(tok)
    }
  }
  if (perPage !== null && !methodSeen) return { error: 'body-field-requires-explicit-get' }
  if (slurp && !paginate) return { error: 'slurp-without-paginate' }
  if (positional.length !== 1) return { error: 'endpoint-missing' }
  const rawPath = positional[0]
  if (!rawPath || rawPath.includes('?') || rawPath.includes('#') || rawPath.includes('%') || rawPath.includes('\\') || /\s/.test(rawPath)) return { error: 'endpoint-chars-not-allowlisted', apiPath: rawPath }
  const cleanPath = rawPath.replace(/^\/+/, '')
  const segs = cleanPath.split('/')
  if (segs.some(s => !validSegment(s))) return { error: 'endpoint-segments-invalid', apiPath: cleanPath }
  const isUser = cleanPath === 'user'
  const isRepoPath = segs[0] === 'repos' && segs.length >= 4 && validSegment(segs[1]) && validSegment(segs[2])
  if (!isUser && !isRepoPath) return { error: 'endpoint-shape-not-allowlisted', apiPath: cleanPath }
  const finalEndpoint = perPage !== null ? cleanPath + '?per_page=' + String(perPage) : cleanPath
  const rebuiltArgv = [
    'api', '--method', 'GET', '--hostname', 'github.com',
    ...(paginate ? ['--paginate'] : []), ...(slurp ? ['--slurp'] : []),
    ...(jq !== null ? ['--jq', jq] : []),
    finalEndpoint,
  ]
  return { ok: true, method: 'GET', hostname: 'github.com', apiPath: cleanPath, finalEndpoint, rebuiltArgv, perPage, paginate, slurp, jq }
}

const parsed = parseStrictGetApi(argv)
if (!parsed.ok && !parsed.error) refuseWithLog('parse-failed', 'unknown')
if (parsed.error) {
  refuseWithLog(parsed.error, argv.slice(0, 6).join(' '), parsed.method || (parsed.error === 'non-get-method' ? 'OTHER' : 'UNKNOWN'), parsed.apiPath || '')
}

const { apiPath, rebuiltArgv } = parsed
const faultDir = cfg.faultDir

function performReal() {
  const realEnv = {
    PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
    HOME: cfg.realHome || os.homedir(),
    GH_TOKEN: cfg.realGhToken,
    GIT_TERMINAL_PROMPT: '0',
    LANG: 'en_US.UTF-8',
  }
  let out = null
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    // Forward ONLY the canonical rebuilt argv — never the caller's raw argv.
    out = spawnSync(cfg.realGhPath || '/opt/homebrew/bin/gh', rebuiltArgv, { env: realEnv, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 120_000 })
    const errText = String(out.stderr ?? '') + ' ' + String(out.error?.message ?? '')
    if (out.status === 0 || !/TLS handshake timeout|dial tcp|connection reset by peer|ECONNRESET/i.test(errText)) break
    spawnSync('/bin/sleep', ['1.5'])
  }
  return { code: out.status ?? 1, stdout: out.stdout ?? '', stderr: out.stderr ?? String(out.error?.message ?? ''), route: 'real' }
}

function runNormalReadOnly() {
  const realRepo = String(cfg.realRepo ?? '')
  if (apiPath !== 'user' && (!realRepo || !apiPath.toLowerCase().startsWith(('repos/' + realRepo + '/').toLowerCase()))) {
    return { code: 2, stdout: '', stderr: 'repo not allowlisted in #88 wrapper: ' + apiPath, route: 'refused' }
  }
  const protM = new RegExp('^' + 'repos/' + realRepo + '/branches/([^/]+)/protection$', 'i').exec(apiPath)
  if (protM && protM[1].startsWith('t77-rr-')) {
    return { code: 0, stdout: JSON.stringify({ required_status_checks: { strict: false, contexts: [] } }) + '\n', stderr: '', route: 'protection-fixture' }
  }
  const rulesM = new RegExp('^' + 'repos/' + realRepo + '/rules/branches/(.+)$', 'i').exec(apiPath)
  if (rulesM && rulesM[1].startsWith('t77-rr-')) {
    return { code: 0, stdout: JSON.stringify([]) + '\n', stderr: '', route: 'rules-fixture' }
  }
  return performReal()
}

// One-shot practical GET fault matching (runs only after strict GET validation).
if (fs.existsSync(faultDir)) {
  for (const name of fs.readdirSync(faultDir).filter(f => f.startsWith('rule-') && f.endsWith('.json')).sort()) {
    const full = faultDir + '/' + name
    let rule = null
    try { rule = JSON.parse(fs.readFileSync(full, 'utf8')) } catch { continue }
    if (rule.method !== 'GET' || rule.hostname !== 'github.com' || rule.path !== apiPath) continue
    if (rule.action !== 'transport-unreachable' && rule.action !== 'http-503-read') {
      appendLog({ pid: process.pid, method: 'GET', apiPath, hostname: 'github.com', route: 'refused-fault-action', exitCode: 2, faultId: rule.id ?? null })
      fail('unsupported fault action refused (no kill/write): ' + String(rule.action), 2)
    }
    try { fs.renameSync(full, full + '.fired') } catch { continue }
    if (rule.action === 'transport-unreachable') {
      appendLog({ pid: process.pid, method: 'GET', apiPath, hostname: 'github.com', route: 'fault-transport-unreachable', exitCode: 1, faultId: rule.id })
      process.stderr.write('gh: transport unreachable (injected disconnect fixture ' + rule.id + '): dial tcp 127.0.0.1:443: connect: connection refused\n')
      process.exit(1)
    }
    appendLog({ pid: process.pid, method: 'GET', apiPath, hostname: 'github.com', route: 'fault-http-503', exitCode: 1, faultId: rule.id })
    process.stderr.write('gh: HTTP 503 Service Unavailable (injected one-time fault ' + rule.id + ')\n')
    process.exit(1)
  }
}

const result = runNormalReadOnly()
appendLog({ pid: process.pid, method: 'GET', apiPath, hostname: 'github.com', route: result.route, rebuiltArgv: result.route === 'real' ? rebuiltArgv : undefined, exitCode: result.code })
process.stdout.write(result.stdout)
if (result.stderr) process.stderr.write(result.stderr)
process.exit(result.code)
