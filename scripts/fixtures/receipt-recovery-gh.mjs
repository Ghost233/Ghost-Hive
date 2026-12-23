import os from 'node:os'
// One-time, explicitly scoped `gh` test wrapper for T56 (#77) isolated Host verification.
// Routes:
// - --hostname 127.0.0.1 -> strict local sim REST service (loopback HTTP to receipt-recovery-sim).
// - --hostname github.com -> REAL /opt/homebrew/bin/gh for the single authorized test repo,
//   except branch protection / rules read-only GETs for t77-rr-* branches (private free repo
//   returns HTTP 403 on those endpoints; synthetic minimal rules are served and logged).
// Writes on github.com are restricted to PUT merge on allowlisted PR numbers and PATCH close
// on allowlisted issue numbers, never PR #2/#4, Issue #1/#3, never any other method/repo.
// Faults are JSON files rule-*.json in cfg.faultDir, atomically renamed to *.fired on use.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const argv = process.argv.slice(2)
const cfg = JSON.parse(fs.readFileSync(process.env.HIVE_RR_CFG, 'utf8'))

function appendLog(entry) {
  try { fs.appendFileSync(cfg.ghLog, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n') } catch { /* logging must not crash writes */ }
}
function parseArgs(raw) {
  if (raw[0] !== 'api') throw new Error('only gh api is supported: ' + raw.join(' '))
  const tokens = raw.slice(1)
  let method = null, hostname = 'github.com', inputFile = null, jq = null, slurp = false, paginate = false
  const fields = {}
  const positional = []
  const valueFlags = new Set(['--method', '-X', '--hostname', '--input', '--jq', '-q', '-f', '--raw-field', '-F', '--field', '--template', '-t', '--cache'])
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]
    let flag = tok, inlineVal = null
    if (tok.startsWith('--') && tok.includes('=')) { const idx = tok.indexOf('='); flag = tok.slice(0, idx); inlineVal = tok.slice(idx + 1) }
    const take = () => inlineVal !== null ? inlineVal : tokens[++i]
    if (flag === '--method' || flag === '-X') method = String(take()).toUpperCase()
    else if (flag === '--hostname') hostname = take()
    else if (flag === '--input') inputFile = take()
    else if (flag === '--jq' || flag === '-q') jq = take()
    else if (flag === '--paginate') paginate = true
    else if (flag === '--slurp') slurp = true
    else if (flag === '-f' || flag === '--raw-field' || flag === '-F' || flag === '--field') {
      const pair = String(take()); const eq = pair.indexOf('=');
      if (eq > 0) fields[pair.slice(0, eq)] = pair.slice(eq + 1)
    } else if (valueFlags.has(flag)) { take() } else positional.push(tok)
  }
  let apiPath = positional.find(t => t.startsWith('repos/') || t === 'user' || t.startsWith('/repos/') || t === '/user') ?? ''
  if (apiPath.startsWith('/')) apiPath = apiPath.slice(1)
  const hasBody = Object.keys(fields).length > 0 || Boolean(inputFile)
  if (!method) method = hasBody ? 'POST' : 'GET'
  let body = inputFile && fs.existsSync(inputFile) ? JSON.parse(fs.readFileSync(inputFile, 'utf8')) : null
  if (body && typeof body === 'object' && Object.keys(fields).length > 0) body = { ...body, ...fields }
  else if (!body && Object.keys(fields).length > 0) body = { ...fields }
  return { method, hostname, apiPath, jq, slurp, paginate, fields, body }
}

function fail(message, code = 2, extra = {}) {
  process.stderr.write(String(message) + '\n')
  process.exit(code)
}

let parsed
try { parsed = parseArgs(argv) } catch (error) { fail('parse error: ' + (error?.message ?? error), 2) }
const { method, hostname, apiPath, jq, slurp, fields, body } = parsed
const faultDir = cfg.faultDir

function readHostPid() {
  return Number(String(fs.readFileSync(cfg.hostPidFile, 'utf8')).trim())
}
function writeClosedMarker(num, info) {
  try { fs.writeFileSync(path.join(faultDir, 'closed-' + num + '.ok'), JSON.stringify({ at: new Date().toISOString(), ...info }) + '\n') } catch { /* ignore */ }
}
function markIfClosePatch(resultCode, stdoutText) {
  const m = method === 'PATCH' && /^repos\/[^/]+\/[^/]+\/issues\/(\d+)$/.exec(apiPath)
  if (m && resultCode === 0) writeClosedMarker(Number(m[1]), { exitCode: resultCode })
}

async function performSim() {
  const res = await fetch(cfg.simUrl + '/gh', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hive-sim-token': cfg.simToken },
    body: JSON.stringify({ method, apiPath, body, fields, slurp, jq }),
    signal: AbortSignal.timeout(120_000),
  })
  const parsedRes = await res.json()
  return { code: parsedRes.code, stdout: parsedRes.stdout ?? '', stderr: parsedRes.stderr ?? '', route: 'sim' }
}

function performReal() {
  const realEnv = {
    PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
    HOME: cfg.realHome || os.homedir(),
    GH_TOKEN: cfg.realGhToken,
    GIT_TERMINAL_PROMPT: '0',
    LANG: 'en_US.UTF-8',
  }
  const maxAttempts = method === 'GET' ? 3 : 1
  let out = null
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    out = spawnSync(cfg.realGhPath || '/opt/homebrew/bin/gh', argv, { env: realEnv, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 120_000 })
    const errText = String(out.stderr ?? '') + ' ' + String(out.error?.message ?? '')
    if (out.status === 0 || method !== 'GET' || !/TLS handshake timeout|dial tcp|connection reset by peer|ECONNRESET/i.test(errText)) break
    spawnSync('/bin/sleep', ['1.5'])
  }
  return { code: out.status ?? 1, stdout: out.stdout ?? '', stderr: out.stderr ?? String(out.error?.message ?? ''), route: 'real' }
}

async function runNormal() {
  if (hostname !== 'github.com') {
    if (hostname !== '127.0.0.1') return { code: 2, stdout: '', stderr: 'refused non-allowlisted hostname: ' + hostname, route: 'refused' }
    return performSim()
  }
  if (cfg.mode === 'loopback') return { code: 2, stdout: '', stderr: 'loopback mode forbids real github.com', route: 'refused' }
  if (apiPath === 'user' && method === 'GET') return performReal()
  const repoPrefix = 'repos/' + cfg.realRepo + '/'
  if (!apiPath.toLowerCase().startsWith(repoPrefix.toLowerCase())) return { code: 2, stdout: '', stderr: 'repo not allowlisted in T77 wrapper: ' + apiPath, route: 'refused' }

  let m
  if (method === 'GET' && (m = new RegExp('^' + repoPrefix.replace('/', '\\/') + 'branches/([^/]+)/protection$').exec(apiPath))) {
    if (!m[1].startsWith('t77-rr-')) return { code: 2, stdout: '', stderr: 'protection fixture only allowed for t77-rr-* branches', route: 'refused' }
    return { code: 0, stdout: JSON.stringify({ required_status_checks: { strict: false, contexts: [] } }) + '\n', stderr: '', route: 'protection-fixture' }
  }
  if (method === 'GET' && (m = new RegExp('^' + repoPrefix.replace('/', '\\/') + 'rules/branches/(.+)$').exec(apiPath))) {
    const branch = decodeURIComponent(m[1])
    if (!branch.startsWith('t77-rr-')) return { code: 2, stdout: '', stderr: 'rules fixture only allowed for t77-rr-* branches', route: 'refused' }
    return { code: 0, stdout: JSON.stringify(slurp ? [[]] : []) + '\n', stderr: '', route: 'rules-fixture' }
  }
  if (method !== 'GET') {
    if (method === 'PUT' && (m = /\/pulls\/(\d+)\/merge$/.exec(apiPath))) {
      const n = Number(m[1])
      if (n === 2 || n === 4 || !(cfg.allowedPrNumbers ?? []).includes(n)) return { code: 2, stdout: '', stderr: 'PR merge forbidden by allowlist: ' + n, route: 'refused' }
    } else if (method === 'PATCH' && (m = /\/issues\/(\d+)$/.exec(apiPath))) {
      const n = Number(m[1])
      if (n === 1 || n === 3 || !(cfg.allowedIssueNumbers ?? []).includes(n)) return { code: 2, stdout: '', stderr: 'issue close forbidden by allowlist: ' + n, route: 'refused' }
      if (body?.state !== 'closed') return { code: 2, stdout: '', stderr: 'only state=closed allowed on issue PATCH', route: 'refused' }
    } else {
      return { code: 2, stdout: '', stderr: 'write method/path forbidden in T77 wrapper: ' + method + ' ' + apiPath, route: 'refused' }
    }
  }
  return performReal()
}

// Fault matching (one-time atomic consume).
let firedRule = null
let ruleFileToRename = null
if (fs.existsSync(faultDir)) {
  for (const name of fs.readdirSync(faultDir).filter(f => f.startsWith('rule-') && f.endsWith('.json')).sort()) {
    const full = path.join(faultDir, name)
    let rule = null
    try { rule = JSON.parse(fs.readFileSync(full, 'utf8')) } catch { continue }
    if (rule.hostname !== hostname || rule.method !== method || rule.path !== apiPath) continue
    if (rule.afterCloseOf && !fs.existsSync(path.join(faultDir, 'closed-' + rule.afterCloseOf + '.ok'))) continue
    try { fs.renameSync(full, full + '.fired'); firedRule = rule; ruleFileToRename = full; break } catch { /* consumed by peer */ }
  }
}

if (firedRule) {
  if (firedRule.action === 'http-503-read') {
    appendLog({ pid: process.pid, method, apiPath, hostname, route: 'fault-http-503', exitCode: 1, faultId: firedRule.id })
    fs.writeFileSync(path.join(faultDir, 'fired-' + firedRule.id + '.json'), JSON.stringify({ rule: firedRule, actionAt: new Date().toISOString(), remoteCalled: false }, null, 2) + '\n')
    process.stderr.write('gh: HTTP 503 Service Unavailable (injected one-time fault ' + firedRule.id + ')\n')
    process.exit(1)
  }
  const result = firedRule.action === 'kill-before-response' ? null : await runNormal()
  if (result) markIfClosePatch(result.code, result.stdout)
  const hostPid = readHostPid()
  fs.writeFileSync(path.join(faultDir, 'fired-' + firedRule.id + '.json'), JSON.stringify({ rule: firedRule, actionAt: new Date().toISOString(), remoteCalled: Boolean(result), resultCode: result?.code ?? null, resultStdout: result?.stdout ?? null, hostPid }, null, 2) + '\n', { mode: 0o600 })
  appendLog({ pid: process.pid, method, apiPath, hostname, route: 'fault-' + firedRule.action, exitCode: result?.code ?? null, faultId: firedRule.id, killedHostPid: hostPid })
  try { process.kill(hostPid, 'SIGKILL') } catch (error) { process.stderr.write('failed to kill host pid ' + hostPid + ': ' + error.message + '\n') }
  process.exit(result ? (result.code === 0 ? 1 : result.code) : 1)
}

const result = await runNormal()
markIfClosePatch(result.code, result.stdout)
appendLog({ pid: process.pid, method, apiPath, hostname, route: result.route, exitCode: result.code })
process.stdout.write(result.stdout)
if (result.stderr) process.stderr.write(result.stderr)
process.exit(result.code)
