#!/usr/bin/env node
// End-to-end isolated check for Ghost Hive T23 (manual recovery of interrupted
// dispatches after a Host restart; Q91-Q93/Q106, M0-08/M0-10) on a REAL installed
// DSH Host.
//
// Scenarios: close-page-keep-running (no web client at all), restart dispatches
// nothing, receipt loss reconciled from the durable log without a double-run,
// manual stop and pending-answer preserved across restarts, recovery of one issue
// leaves independently advancing issues untouched, authorized redispatch of a
// proven-lost delivery (old key closed forever), preservation-gated reopen after
// a proven session loss, and the worktree-preservation refusal.
//
// The Host runs against a throwaway DSH_HOME/profile/synthetic Git checkout with
// the local Hive bundles symlinked in and only the model route replaced by a
// loopback OpenAI-completions stub. Recovery runs through the production
// lib/recovery.js wired by the probe with the real native services.
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const PROBE_DIR = path.join(REPO, 'scripts/hive-recover-probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = process.env.PROBE_NODE ?? path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PROFILE = 'hive-recover-probe'
const OWNER = 'acme-org'
const REPO_NAME = 'service'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/recovery-host'), keepTemp: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--out') result.out = path.resolve(argv[++i])
    else if (arg === '--keep-temp') result.keepTemp = true
    else if (arg === '--help' || arg === '-h') result.help = true
    else throw new Error('unknown argument: ' + arg)
  }
  return result
}

function sha256(data) { return crypto.createHash('sha256').update(data).digest('hex') }
function sha256File(file) { return sha256(fs.readFileSync(file)) }

function hashTree(root) {
  const entries = []
  let totalBytes = 0
  const walk = dir => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name)
      const stat = fs.lstatSync(full)
      const rel = path.relative(root, full)
      if (stat.isDirectory()) { walk(full); continue }
      if (stat.isSymbolicLink()) { entries.push(rel + '\0link\0' + fs.readlinkSync(full)); continue }
      if (!stat.isFile()) continue
      totalBytes += stat.size
      entries.push(rel + '\0' + stat.size + '\0' + sha256File(full))
    }
  }
  walk(root)
  return { root, fileCount: entries.length, totalBytes, digest: sha256(entries.join('\n')) }
}

function fingerprintHost() {
  const hostPackage = hashTree(INSTALL_DIR)
  const resourcesManifest = path.join(RESOURCES, 'package.json')
  return { dshPackage: hostPackage, resourcesManifest: { file: resourcesManifest, sha256: sha256File(resourcesManifest) } }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)) })
  })
}

async function waitUntil(label, check, timeoutMs = 30_000, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    try { const value = await check(); if (value) return value } catch (error) { lastError = error }
    await sleep(intervalMs)
  }
  throw new Error('timed out waiting for ' + label + (lastError ? ': ' + lastError.message : ''))
}

async function api(control, method, pathname, body) {
  const response = await fetch('http://127.0.0.1:' + control.port + pathname, {
    method,
    headers: { 'x-hive-probe-token': control.token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(60_000),
  })
  const text = await response.text()
  let parsed
  try { parsed = JSON.parse(text) } catch { parsed = { raw: text } }
  if (!response.ok) { const error = new Error('control ' + method + ' ' + pathname + ' -> ' + response.status + ': ' + text.slice(0, 800)); error.body = parsed; throw error }
  return parsed
}

async function execChecked(file, args, options) {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, { maxBuffer: 32 * 1024 * 1024, timeout: 120_000, ...options })
    return { stdout, stderr, code: 0 }
  } catch (error) {
    return { stdout: error.stdout ?? '', stderr: error.stderr ?? '', code: error.code ?? 1 }
  }
}

async function git(cwd, args) {
  return execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 })
}

async function initFixture(root) {
  const checkout = path.join(root, 'checkout')
  fs.mkdirSync(checkout)
  await git(checkout, ['init', '-b', 'main'])
  await git(checkout, ['config', 'user.email', 'hive@example.test'])
  await git(checkout, ['config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(checkout, '.gitignore'), '.worktree/\n')
  fs.writeFileSync(path.join(checkout, 'README.md'), '# recovery fixture\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'initial'])
  await git(checkout, ['checkout', '-b', 'dev'])
  fs.writeFileSync(path.join(checkout, 'dev.txt'), 'dev base\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'dev base'])
  await git(checkout, ['remote', 'add', 'origin', 'https://github.com/' + OWNER + '/' + REPO_NAME + '.git'])
  return fs.realpathSync(checkout)
}

async function startHost({ workspace, overlayPath, webPort, hostEnv, rawDir, controlPath }) {
  fs.rmSync(controlPath, { force: true })
  const logPath = path.join(rawDir, 'host.log')
  if (!fs.existsSync(logPath)) fs.writeFileSync(logPath, '')
  const child = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(webPort), '--no-open'], { cwd: workspace, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  let exitInfo = null
  const exit = new Promise(resolve => { child.once('exit', (code, signal) => { exitInfo = { code, signal }; resolve(exitInfo) }) })
  child.stdout.on('data', chunk => { fs.appendFileSync(logPath, chunk); stdout += chunk.toString() })
  child.stderr.on('data', chunk => { fs.appendFileSync(logPath, chunk); stderr += chunk.toString() })
  const startedAt = Date.now()
  let url = null
  let control = null
  await waitUntil('host startup', async () => {
    if (exitInfo !== null) throw new Error('host exited early: ' + JSON.stringify(exitInfo) + '\n' + stdout + '\n' + stderr)
    if (url === null) { const match = stdout.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/); if (match !== null) url = match[1].trim() }
    if (control === null && fs.existsSync(controlPath)) { try { control = JSON.parse(fs.readFileSync(controlPath, 'utf8')) } catch { /* retry */ } }
    return url !== null && control !== null
  }, 45_000, 200)
  return { child, exit, getExit: () => exitInfo, logPath, getUrl: () => url, control, getStdout: () => stdout, getStderr: () => stderr, startupMs: Date.now() - startedAt }
}

async function stopHost(host) {
  if (host.getExit() !== null) return { ...host.getExit(), forcedKill: false }
  host.child.kill('SIGTERM')
  const result = await Promise.race([host.exit, sleep(10_000).then(() => 'timeout')])
  if (result === 'timeout') { host.child.kill('SIGKILL'); const killed = await host.exit; return { ...killed, forcedKill: true } }
  return { ...result, forcedKill: false }
}

function mockEvents(logFile) {
  if (!fs.existsSync(logFile)) return []
  return fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(line => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean)
}
const mockRequests = logFile => mockEvents(logFile).filter(entry => entry?.event === 'request')
const countRequests = (logFile, match) => mockRequests(logFile).filter(entry => textOf(entry).includes(match)).length

function writeGhShim(binDir, logFile) {
  fs.mkdirSync(binDir, { recursive: true })
  const issueBody = ['## 验收标准', '', '- [x] 环境准备', '- [ ] 核心实现', '- [ ] 回归验证'].join('\n')
  const lines = [
    '#!/usr/bin/env node',
    '(async () => {',
    'const fs = require(' + JSON.stringify('node:fs') + ')',
    'const log = ' + JSON.stringify(logFile),
    'const args = process.argv.slice(2)',
    'fs.appendFileSync(log, JSON.stringify({ args }) + String.fromCharCode(10))',
    'if (args[0] === ' + JSON.stringify('issue') + ' && args[1] === ' + JSON.stringify('view') + ' && args[3] === ' + JSON.stringify('--repo') + ' && args[4] === ' + JSON.stringify('github.com/acme-org/service') + ') {',
    '  const number = Number.parseInt(args[2], 10)',
    '  const issueNumber = Number.isSafeInteger(number) ? number : 7',
    '  process.stdout.write(JSON.stringify({',
    '    number: issueNumber,',
    '    title: ' + JSON.stringify('T23 recover dispatch') + ' + " #" + issueNumber,',
    '    body: ' + JSON.stringify(issueBody) + ',',
    '    state: ' + JSON.stringify('OPEN') + ',',
    '    labels: [],',
    '    url: ' + JSON.stringify('https://github.com/acme-org/service/issues/') + ' + issueNumber,',
    '    author: { login: ' + JSON.stringify('ghost233') + ' },',
    '    updatedAt: ' + JSON.stringify('2026-12-22T00:00:00Z') + ',',
    '  }))',
    '  process.exit(0)',
    '}',
    'if (args.join(' + JSON.stringify(' ') + ') === ' + JSON.stringify('api --hostname github.com user --jq .login') + ') { process.stdout.write(' + JSON.stringify('alice\n') + '); process.exit(0) }',
    'process.stderr.write(' + JSON.stringify('unexpected gh args: ') + ' + args.join(' + JSON.stringify(' ') + '))',
    'process.exit(3)',
    '})().catch(error => { process.stderr.write(String(error)); process.exit(3) })',
  ]
  const ghPath = path.join(binDir, 'gh')
  fs.writeFileSync(ghPath, lines.join('\n'), { mode: 0o700 })
}

async function waitForFileLocal(file, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { /* partial write */ } }
    await sleep(120)
  }
  throw new Error('timed out waiting for ' + file)
}
async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { process.stdout.write('Usage: node scripts/run-recover-host-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  const outDir = args.out
  const rawDir = path.join(outDir, 'raw')
  fs.rmSync(rawDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })

  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = path.join('/tmp', 'ghost-hive-recover-check-' + runId)
  if (!temp.startsWith('/tmp/ghost-hive-recover-check-')) throw new Error('unexpected temp path ' + temp)
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const workspace = path.join(temp, 'workspace')
  const documents = path.join(temp, 'documents')
  const stateDir = path.join(temp, 'probe-state')
  const binDir = path.join(temp, 'bin')
  const profileDir = path.join(dshHome, 'profiles/' + PROFILE)
  const overlayPath = path.join(temp, 'probe.overlay.yml')
  const controlPath = path.join(stateDir, 'control.json')
  const holdFile = path.join(temp, 'mock-hold.flag')
  const ghLog = path.join(rawDir, 'gh-calls.jsonl')
  for (const dir of [dshHome, userHome, workspace, documents, stateDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

  const timeline = []
  const t0 = Date.now()
  const mark = (step, detail) => { timeline.push({ at: new Date().toISOString(), elapsedMs: Date.now() - t0, step, ...(detail === undefined ? {} : { detail }) }); process.stdout.write('[' + (Date.now() - t0) + 'ms] ' + step + '\n') }
  const checks = []
  const failures = []
  const check = (id, description, pass, evidence = {}) => {
    checks.push({ id, description, evidence, pass: Boolean(pass) })
    process.stdout.write((pass ? 'PASS  ' : 'FAIL  ') + id + '  ' + description + '\n')
    if (!pass) failures.push(id)
  }
  const recordEvidence = (name, value) => { fs.writeFileSync(path.join(rawDir, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n'); return value }

  const mockKey = 'probe-' + crypto.randomBytes(12).toString('hex')
  const controlToken = crypto.randomBytes(24).toString('hex')
  writeGhShim(binDir, ghLog)
  const hostEnv = {
    PATH: binDir + ':' + (process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'),
    HOME: userHome, TMPDIR: '/tmp', LANG: process.env.LANG ?? 'en_US.UTF-8',
    DSH_HOME: dshHome, DSH_PROFILE: PROFILE, DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: INSTALL_DIR, DSH_NODE_EXECUTABLE: NODE,
    GH_CONFIG_DIR: path.join(temp, 'gh-config', 'alice'),
    HIVE_RECOVER_MOCK_KEY: mockKey, DSH_TELEMETRY_MODE: 'DISABLED',
  }
  let mock = null
  let host = null
  let control = null
  let exitCode = 1
  try {
    mark('run_start', { runId, temp, outDir })
    const cliVersion = (await execChecked(NODE, [CLI, '--version'], { env: hostEnv })).stdout.trim()
    const installedManifest = JSON.parse(fs.readFileSync(path.join(INSTALL_DIR, 'package.json'), 'utf8'))
    const nodeVersion = (await execChecked(NODE, ['--version'], { env: hostEnv })).stdout.trim()
    const hostFingerprintBefore = fingerprintHost()
    mark('versions_recorded', { cli: cliVersion, installedManifest: installedManifest.version, node: nodeVersion })

    const init = await execChecked(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: workspace, env: hostEnv })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const manifestPath = path.join(profileDir, 'package.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.dependencies ??= {}
    manifest.dependencies['@local/dsh-ghost-hive'] = 'file:' + PLUGIN_DIR
    manifest.dependencies['@local/hive-recover-probe'] = 'file:' + PROBE_DIR
    for (const bundle of ['@local/dsh-ghost-hive', '@local/hive-recover-probe']) if (!manifest.dsh.profile.bundles.includes(bundle)) manifest.dsh.profile.bundles.push(bundle)
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    fs.symlinkSync(PLUGIN_DIR, path.join(profileDir, 'node_modules/@local/dsh-ghost-hive'), 'dir')
    fs.symlinkSync(PROBE_DIR, path.join(profileDir, 'node_modules/@local/hive-recover-probe'), 'dir')

    const checkout = await initFixture(workspace)
    mark('fixture_ready', { checkout })

    const mockReadyFile = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-recover-llm.mjs'), '--port', '0', '--ready-file', mockReadyFile, '--log', mockLog, '--hold-file', holdFile, '--hold-match', 'HIVE-DISPATCH', '--hold-timeout', '60000'], {
      cwd: REPO, env: { PATH: hostEnv.PATH, HOME: userHome, HIVE_RECOVER_MOCK_KEY: mockKey }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    fs.writeFileSync(path.join(rawDir, 'mock-process.log'), '')
    mock.stdout.on('data', chunk => fs.appendFileSync(path.join(rawDir, 'mock-process.log'), chunk))
    mock.stderr.on('data', chunk => fs.appendFileSync(path.join(rawDir, 'mock-process.log'), chunk))
    const mockReady = await waitForFileLocal(mockReadyFile, 10_000)
    mark('mock_llm_ready', { pid: mockReady.pid, port: mockReady.port })

    const webPort = await getFreePort()
    const overlay = [
      '# Temporary overlay generated by scripts/run-recover-host-check.mjs. Never copied to the daily profile.',
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-recover-mock"',
      '    model: "mock-recover"',
      '- id: session-title-llm',
      '  disabled: true',
      '- id: session-log-deepseek',
      '  disabled: true',
      '- id: workspace-controller',
      '  config:',
      '    documentsDirectory: ' + JSON.stringify(documents),
      '- id: hive-recover-probe',
      '  config:',
      '    stateDir: ' + JSON.stringify(stateDir),
      '    workspacePath: ' + JSON.stringify(checkout),
      '    spaceId: "space-recover-probe"',
      '    controlToken: ' + JSON.stringify(controlToken),
      '    owner: ' + JSON.stringify(OWNER),
      '    repo: ' + JSON.stringify(REPO_NAME),
      '- insert:',
      '    - id: llm-pi-ai-hive-recover-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-recover-mock"',
      '        displayName: "Hive Recover Mock"',
      '        apiKeyEnv: "HIVE_RECOVER_MOCK_KEY"',
      '        api: "openai-completions"',
      '        baseURL: ' + JSON.stringify('http://127.0.0.1:' + mockReady.port + '/v1'),
      '        models:',
      '          - id: "mock-recover"',
      '            name: "Mock Recover"',
      '            contextWindow: 65536',
      '            maxTokens: 1024',
      '            input: ["text"]',
      '            reasoningEfforts: false',
      '',
    ].join('\n')
    fs.writeFileSync(overlayPath, overlay, { mode: 0o600 })

    host = await startHost({ workspace: checkout, overlayPath, webPort, hostEnv, rawDir, controlPath })
    control = host.control
    const status0 = await api(control, 'GET', '/status')
    recordEvidence('probe-status-initial.json', status0)
    check('H01', 'Installed DSH boots with the isolated profile and the production Hive bundles load',
      cliVersion === installedManifest.version && status0.ok === true && status0.pid === host.child.pid,
      { cli: cliVersion, installedManifest: installedManifest.version, node: nodeVersion, pid: status0.pid, startupMs: host.startupMs })

    const statusOf = async number => (await api(control, 'GET', '/status')).records[String(number)]
    const syncAndWait = (number, predicate, timeoutMs = 90_000) => waitUntil('sync issue ' + number, async () => {
      await api(control, 'POST', '/sync', { number }).catch(() => null)
      const record = await statusOf(number)
      return record && predicate(record) ? record : false
    }, timeoutMs, 250)
    const waitSeat = (number, seat, timeoutMs = 90_000) => waitUntil('issue ' + number + ' seat=' + seat, async () => {
      const record = await statusOf(number)
      return record && record.seat === seat ? record : false
    }, timeoutMs)
    const waitRequestCount = (baseline, extra, timeoutMs = 90_000) => waitUntil('mock request count +' + extra, async () => {
      return mockRequests(mockLog).length >= baseline + extra ? mockRequests(mockLog).length : false
    }, timeoutMs, 100)
    const waitHoldEvent = (minSeq, timeoutMs = 90_000) => waitUntil('mock hold event', async () => {
      const entries = mockEvents(mockLog)
      return entries.some(entry => entry.event === 'hold' && entry.seq > minSeq) ? entries : false
    }, timeoutMs, 100)

    // H02: no web client at all (page never opened): execution still runs.
    const pageResponse = await fetch(host.getUrl(), { signal: AbortSignal.timeout(10_000) })
    const backfill1 = await api(control, 'POST', '/backfill')
    recordEvidence('backfill-1.json', backfill1)
    const settled7a = await waitSeat(7, 'released')
    check('H02', '关闭/未连接页面不打断执行：Host 以 --no-open 运行（零 Web 客户端），派发仍完成回合',
      backfill1.granted.length === 1 && settled7a.deliveries.some(d => d.status === 'observed' || d.status === 'accepted'),
      { pageFetchStatus: pageResponse.status, note: '原始 HTTP fetch 未带浏览器会话返回 401；关页语义由零已连接客户端承载', granted: backfill1.granted, sessionId: settled7a.sessionId, deliveries: settled7a.deliveries.map(d => ({ id: d.id, status: d.status })) })

    // H03: plain restart dispatches nothing.
    const mockCountBeforeRestart = mockRequests(mockLog).length
    mark('host_restart_h03')
    await stopHost(host)
    const webPort2 = await getFreePort()
    host = await startHost({ workspace: checkout, overlayPath, webPort: webPort2, hostEnv, rawDir, controlPath })
    control = host.control
    await sleep(3000)
    const mockCountAfterRestart = mockRequests(mockLog).length
    const statusRestarted = await api(control, 'GET', '/status')
    recordEvidence('status-after-restart-h03.json', statusRestarted)
    check('H03', 'Host 重启零投递：重启后既无新模型请求，既有登记完整可见（仅恢复可见状态）',
      mockCountAfterRestart === mockCountBeforeRestart && statusRestarted.records['7']?.seat === 'released' && Array.isArray(statusRestarted.records['7']?.deliveries),
      { mockBefore: mockCountBeforeRestart, mockAfter: mockCountAfterRestart, seat7: statusRestarted.records['7']?.seat })

    // H04: interrupt between the prompt landing and the receipt persistence.
    await api(control, 'POST', '/commit', { number: 7, message: 'feat: recovery evidence for resume' })
    // H04: interrupt mid-round, deterministically: the mock holds the resume
    // round's model response, so the turn stays OPEN; SIGKILL lands while the
    // round is in flight and the receipt for it has not been settled.
    await api(control, 'POST', '/commit', { number: 7, message: 'feat: recovery evidence for resume' })
    fs.writeFileSync(holdFile, 'hold resume-7-1')
    const mockBaselineH04 = mockRequests(mockLog).length
    const mockSeqBaselineH04 = mockEvents(mockLog).reduce((max, entry) => Math.max(max, entry.seq ?? 0), 0)
    const backfillAsync = await api(control, 'POST', '/backfill-async')
    recordEvidence('backfill-async-h04.json', backfillAsync)
    await waitRequestCount(mockBaselineH04, 1)
    await waitHoldEvent(mockSeqBaselineH04)
    mark('sigkill_mid_round')
    host.child.kill('SIGKILL')
    await host.exit
    fs.rmSync(holdFile, { force: true })
    const mockCountAtKill = mockRequests(mockLog).length
    const webPort3 = await getFreePort()
    host = await startHost({ workspace: checkout, overlayPath, webPort: webPort3, hostEnv, rawDir, controlPath })
    control = host.control
    await sleep(3000)
    const ledgerLost = await statusOf(7)
    recordEvidence('status-receipt-lost.json', ledgerLost)
    const mockCountAfterCrashRestart = mockRequests(mockLog).length
    const lostDelivery = ledgerLost?.deliveries.find(d => d.id === 'hive-resume-7-1') ?? null
    check('H04', '回合进行中 SIGKILL：投递已落地但回合未结束、登记仍占用，重启后零自动重投（模型请求数不变）',
      mockCountAfterCrashRestart === mockCountAtKill && ledgerLost?.seat === 'held' && ledgerLost?.sessionRunning === false && lostDelivery !== null && ['requested', 'accepted', 'unknown'].includes(lostDelivery.status),
      { mockAtKill: mockCountAtKill, mockAfterRestart: mockCountAfterCrashRestart, seat: ledgerLost?.seat, sessionRunning: ledgerLost?.sessionRunning, delivery: lostDelivery && { id: lostDelivery.id, status: lostDelivery.status, userSeq: lostDelivery.userSeq } })

    // H05: manual recovery reconciles the zombie round (native cancel, no new
    // prompt), preserves the conservative stop, and never double-runs.
    const recover7 = await api(control, 'POST', '/recover', { number: 7, action: 'inspect' })
    recordEvidence('recover-7-inspect.json', recover7)
    // The crashed session's native agent may come back lazily after a restart:
    // the ledger releases as soon as the native barrier is observable.
    let after7 = await statusOf(7)
    for (let attempt = 0; attempt < 20 && after7.seat === 'held'; attempt += 1) {
      await sleep(1000)
      await api(control, 'POST', '/sync', { number: 7 }).catch(() => null)
      after7 = await statusOf(7)
    }
    recordEvidence('status-7-after-recover-poll.json', after7)
    const mockCountAfterRecover = mockRequests(mockLog).length
    const events7 = await api(control, 'GET', '/events?sessionId=' + after7.sessionId).catch(() => [])
    const userMessageCount = Array.isArray(events7) ? events7.filter(event => event.type === 'user/message' && event.data?.source?.rpcId === 'hive-resume-7-1').length : -1
    const recoveredDelivery = after7.deliveries.find(d => d.id === 'hive-resume-7-1') ?? null
    let rawSeatEvidence = null
    try {
      const rawExec = JSON.parse(fs.readFileSync(path.join(stateDir, 'executions.json'), 'utf8'))
      const raw7 = rawExec.executions.find(item => item.issueKey === 'github.com/acme-org/service#7')
      rawSeatEvidence = raw7?.seats?.at(-1)?.evidence ?? null
    } catch { /* best effort */ }
    check('H05', '手动恢复核对现场：僵尸回合经原生收尾、回执核回、席位释放；保守落人工门且不发送第二条指令（不双跑）',
      recover7.classification?.state === 'stopped' && after7.seat === 'released' && recoveredDelivery?.status === 'observed' && recoveredDelivery?.endKind !== null && after7.manualGate?.active === true && mockCountAfterRecover === mockCountAfterCrashRestart && userMessageCount === 1,
      { zombieTurnRecovered: recover7.zombieTurnRecovered, dormantAgentRelease: recover7.dormantAgentRelease, classification: recover7.classification?.state, seat: after7.seat, agentStatus: after7.agentStatus, rowInfo: after7.rowInfo, delivery: recoveredDelivery && { status: recoveredDelivery.status, endKind: recoveredDelivery.endKind }, gate: after7.manualGate, mockDelta: mockCountAfterRecover - mockCountAfterCrashRestart, userMessageCount, releaseFailures: rawSeatEvidence?.gate?.failures ?? null, releaseBarrier: rawSeatEvidence?.barrier ?? null })
    // H06: native manual stop stays latched across a restart; recovery preserves it.
    await api(control, 'POST', '/ready', { number: 8 })
    await api(control, 'POST', '/manual-dispatch', { number: 8, deliveryId: 'manual-8-1' })
    await syncAndWait(8, record => record.seat === 'released')
    await api(control, 'POST', '/commit', { number: 8, message: 'feat: evidence before stop' })
    fs.writeFileSync(holdFile, 'hold resume-8-1')
    const mockSeqBaselineH06 = mockEvents(mockLog).reduce((max, entry) => Math.max(max, entry.seq ?? 0), 0)
    await api(control, 'POST', '/backfill-async')
    await waitHoldEvent(mockSeqBaselineH06)
    await api(control, 'POST', '/stop', { number: 8 })
    mark('native_stop_sent', { number: 8 })
    fs.rmSync(holdFile, { force: true })
    const stopped8 = await syncAndWait(8, record => record.seat === 'released' && record.manualGate?.active === true)
    recordEvidence('status-manual-stop-8.json', stopped8)
    const commit8b = await api(control, 'POST', '/commit', { number: 8, message: 'feat: evidence after stop' })
    await api(control, 'POST', '/backfill-async')
    await sleep(1500)
    const ledger82Before = await statusOf(8)
    const resume82Before = ledger82Before.deliveries.filter(d => d.id === 'hive-resume-8-2').length
    mark('host_restart_h06')
    await stopHost(host)
    const webPort4 = await getFreePort()
    host = await startHost({ workspace: checkout, overlayPath, webPort: webPort4, hostEnv, rawDir, controlPath })
    control = host.control
    const recover8 = await api(control, 'POST', '/recover', { number: 8, action: 'inspect' })
    recordEvidence('recover-8-inspect.json', recover8)
    await api(control, 'POST', '/commit', { number: 8, message: 'feat: more evidence after restart' })
    await api(control, 'POST', '/backfill-async')
    await sleep(2000)
    const ledger82After = await statusOf(8)
    const resume82After = ledger82After.deliveries.filter(d => d.id === 'hive-resume-8-2').length
    check('H06', '人工停止跨重启保留：恢复报告 stopped，新证据不触发自动续做（门闩持久化）',
      stopped8.manualGate?.active === true && recover8.classification?.state === 'stopped' && recover8.record?.manualGate?.active === true && resume82Before === 0 && resume82After === 0,
      { gateBeforeRestart: stopped8.manualGate?.reason, classification: recover8.classification?.state, resume82Before, resume82After, commit: commit8b.head?.slice(0, 7) })

    // H07: a pending answer is preserved by recovery: no answering, no hurrying,
    // no new prompt; then a native stop settles the probe turn.
    await api(control, 'POST', '/ready', { number: 9 })
    const ask9 = await api(control, 'POST', '/manual-dispatch', { number: 9, deliveryId: 'manual-9-1', instruction: 'RECOVER-ASK：请确认是否继续恢复验收？' })
    const pending9 = await syncAndWait(9, record => record.status === 'waiting-input' && record.seat === 'held')
    recordEvidence('status-pending-9.json', pending9)
    const mockCountH07 = mockRequests(mockLog).length
    const recover9 = await api(control, 'POST', '/recover', { number: 9, action: 'inspect' })
    recordEvidence('recover-9-inspect.json', recover9)
    const stillPending9 = await statusOf(9)
    await sleep(1500)
    const mockCountH07After = mockRequests(mockLog).length
    await api(control, 'POST', '/stop', { number: 9 })
    await syncAndWait(9, record => record.seat === 'released').catch(() => null)
    check('H07', '待决保留：恢复不代答、不催促、零投递，原生待答现场原样保留（问答后仍由原生取消收尾）',
      pending9.status === 'waiting-input' && recover9.classification?.state === 'waiting-decision' && stillPending9.seat === 'held' && mockCountH07After === mockCountH07,
      { pendingStatus: pending9.status, classification: recover9.classification?.state, seatAfter: stillPending9.seat, mockDelta: mockCountH07After - mockCountH07, deliveryId: ask9.deliveryId })
    // H08: independently advancing issue untouched by recovery of others.
    await api(control, 'POST', '/ready', { number: 10 })
    const manual10 = await api(control, 'POST', '/manual-dispatch', { number: 10, deliveryId: 'manual-10-1' })
    const settled10 = await syncAndWait(10, record => record.seat === 'released')
    const snapshot10 = JSON.stringify({ sessionId: settled10.sessionId, headCommit: settled10.headCommit, deliveries: settled10.deliveries, seat: settled10.seat })
    const recover8b = await api(control, 'POST', '/recover', { number: 8, action: 'inspect' })
    const recover7b = await api(control, 'POST', '/recover', { number: 7, action: 'inspect' })
    const after10 = await statusOf(10)
    recordEvidence('recover-independent.json', { recover8: recover8b.classification, recover7: recover7b.classification, issue10: after10 })
    check('H08', '手动恢复不影响可独立推进的项目：恢复 #7/#8 前后 #10 的会话、成果与席位不变',
      JSON.stringify({ sessionId: after10.sessionId, headCommit: after10.headCommit, deliveries: after10.deliveries, seat: after10.seat }) === snapshot10,
      { before: JSON.parse(snapshot10), after: { sessionId: after10.sessionId, headCommit: after10.headCommit, deliveries: after10.deliveries, seat: after10.seat } })

    // 授权重投的现场（先在探针世界造好，随快照进入生产存储；工具的授权检查与
    // 恢复执行都在生产插件的存储实例上进行，复制后不再改动其文件）。
    await api(control, 'POST', '/hold-seat', { number: 10 })
    await api(control, 'POST', '/register-ghost', { number: 10, deliveryId: 'hive-rejected-10', status: 'rejected', error: 'manual-stop-withdrawn：人工门闩期间经原生队列撤回并只读核实（从未送达）' })

    // ---- Restart once with the probe world copied into the PRODUCTION plugin's
    // stateDir, so hive_recover_issue_execution runs against the same native
    // sessions and workspaces (registry ids are real; stores open on the snapshot).
    mark('host_restart_for_tool_world')
    await stopHost(host)
    {
      const prodDir = path.join(dshHome, 'data', 'dsh-ghost-hive')
      fs.mkdirSync(prodDir, { recursive: true })
      for (const name of ['spaces.json', 'intakes.json', 'executions.json', 'worktrees.json']) {
        fs.copyFileSync(path.join(stateDir, name), path.join(prodDir, name))
      }
    }
    const webPortTool = await getFreePort()
    host = await startHost({ workspace: checkout, overlayPath, webPort: webPortTool, hostEnv, rawDir, controlPath })
    control = host.control
    await sleep(1500)
    const prodRecordOf = async number => (await api(control, 'GET', '/prod-records')).records[String(number)] ?? null

    // ---- H09t: the PRODUCTION tool entry is authorized by the current turn's real
    // user words, verified inside hive_recover_issue_execution.execute. The model
    // is only a courier: it calls the tool with parameters, and the tool itself
    // decides from the native user message. Positive + zero-side-effect negatives.
    const mainSessionId = statusRestarted?.mainSessionId ?? (await api(control, 'GET', '/status')).mainSessionId
    const waitToolResult = (match, timeoutMs = 90_000) => waitUntil('tool result ' + match, async () => {
      const events = await api(control, 'GET', '/events?sessionId=' + mainSessionId).catch(() => [])
      if (!Array.isArray(events)) return false
      const called = events.some(event => event.type === 'tool/call' && event.data?.name === 'hive_recover_issue_execution')
      if (!called) return false
      for (const event of events) {
        if (event.type === 'tool/result' && JSON.stringify(event.data ?? {}).includes(match)) return event
      }
      return false
    }, timeoutMs, 250)
    const instruct = text => api(control, 'POST', '/instruct', { text })
    // T57a：宿主重启后生命周期门禁处于「等待人工继续」。先在主会话核对停用窗口，
    // 再下达明确的继续原话；在此之前所有 Hive 自有动作都会被如实拒绝。
    const lifecycleFile = () => JSON.parse(fs.readFileSync(path.join(dshHome, 'data', 'dsh-ghost-hive', 'lifecycle.json'), 'utf8'))
    await instruct('核对 Hive 停用窗口')
    await waitUntil('lifecycle reconciled', async () => { try { const l = lifecycleFile(); return l.phase === 'awaiting-manual-resume' && (l.reconciliations ?? []).length > 0 } catch { return false } })
    await instruct('继续 Hive 调度')
    await waitUntil('lifecycle resumed', async () => { try { const l = lifecycleFile(); return l.phase === 'active' && Boolean(l.manualResume) } catch { return false } })
    recordEvidence('lifecycle-after-restart.json', lifecycleFile())

    // H09t1 正例：总管主会话里的真实用户原话「恢复 #8 的派单」→ inspect 成功。
    await instruct('请恢复 acme-org/service#8 的派单')
    const toolT1 = await waitToolResult('人工停止')
    recordEvidence('tool-authz-inspect-positive.json', toolT1)
    const gate8AfterT1 = await prodRecordOf(8)
    check('H09t1', '工具入口正例：当回合真实用户原话授权 inspect，execute 核对后执行并报告人工停止保留',
      toolT1 !== false && gate8AfterT1?.manualGate?.active === true && gate8AfterT1?.seat === 'released',
      { toolEvent: toolT1 && { type: toolT1.type, seq: toolT1.seq }, gateActive: gate8AfterT1?.manualGate?.active, seat: gate8AfterT1?.seat })


    // H09t2 反例：用户原话只是 inspect 级，模型伪造 action=redispatch → execute 拒绝，零副作用。
    const beforeForge = await prodRecordOf(10)
    await instruct('恢复 acme-org/service#10 的派单')
    const toolT2 = await waitToolResult('不能升级')
    recordEvidence('tool-authz-param-upgrade-refused.json', toolT2)
    const afterForge = await prodRecordOf(10)
    const forgeEvents10 = await api(control, 'GET', '/events?sessionId=' + (beforeForge?.sessionId ?? '')).catch(() => [])
    const forgedPrompts = Array.isArray(forgeEvents10) ? forgeEvents10.filter(event => event.type === 'user/message' && String(event.data?.source?.rpcId ?? '').startsWith('hive-recovery-10')).length : -1
    check('H09t2', '反例：工具参数不能把 inspect 级原话升级为 redispatch；拒绝且零副作用（席位占用、旧键原样、无任何恢复投递）',
      toolT2 !== false && afterForge?.seat === 'held' && afterForge?.deliveries.find(d => d.id === 'hive-rejected-10')?.status === 'rejected' && forgedPrompts === 0,
      { toolEvent: toolT2 && { type: toolT2.type, seq: toolT2.seq }, seat: afterForge?.seat, rejected: afterForge?.deliveries.find(d => d.id === 'hive-rejected-10'), forgedPrompts })

    // H09t3 反例：疑问句/征询不构成授权 → 拒绝且零副作用。
    await instruct('要不要恢复 acme-org/service#8 的派单？')
    const toolT3 = await waitToolResult('不被接受')
    recordEvidence('tool-authz-question-refused.json', toolT3)
    const gate8AfterT3 = await prodRecordOf(8)
    check('H09t3', '反例：疑问/征询不构成恢复授权；拒绝且现场零变化',
      toolT3 !== false && gate8AfterT3?.manualGate?.active === true && gate8AfterT3?.seat === 'released',
      { toolEvent: toolT3 && { type: toolT3.type, seq: toolT3.seq }, gateActive: gate8AfterT3?.manualGate?.active })

    const beforeConditional = await prodRecordOf(10)
    await instruct('确认有空时请恢复 acme-org/service#10 的派单')
    const conditionalResult = await waitToolResult('无附加条件的单工单恢复命令')
    recordEvidence('tool-authz-conditional-refused.json', conditionalResult)
    const afterConditional = await prodRecordOf(10)
    check('H09t4', '反例：附带未来条件的原话保持当前恢复登记不变',
      conditionalResult !== false && JSON.stringify(beforeConditional) === JSON.stringify(afterConditional),
      { toolEvent: { type: conditionalResult.type, seq: conditionalResult.seq }, seat: afterConditional?.seat })

    // H09: 用户原话明确选择重投 → 工具入口按授权执行（旧键原样、新键同会话恰一次）。
    const recover10a = await api(control, 'POST', '/prod-recover', { number: 10, action: 'inspect' })
    recordEvidence('recover-10-provably-lost.json', recover10a)
    await instruct('检查 acme-org/service#10 现场并明确重投')
    const toolT4 = await waitToolResult('已按授权重投')
    recordEvidence('tool-authz-redispatch-positive.json', toolT4)
    const settled10b = await waitUntil('prod issue 10 recovered settle', async () => {
      await api(control, 'POST', '/prod-sync', { number: 10 }).catch(() => null)
      const record = await prodRecordOf(10)
      return record && record.seat === 'released' && record.deliveries.some(d => d.id.startsWith('hive-recovery-10') && d.status === 'observed') ? record : false
    }, 90_000, 500)
    const newKeyDelivery = settled10b.deliveries.find(d => d.id.startsWith('hive-recovery-10'))
    const oldRejected = settled10b.deliveries.find(d => d.id === 'hive-rejected-10')
    const events10 = await api(control, 'GET', '/events?sessionId=' + settled10b.sessionId).catch(() => [])
    const newKeyUserMessages = Array.isArray(events10) ? events10.filter(event => event.type === 'user/message' && event.data?.source?.rpcId === newKeyDelivery?.id).length : -1
    check('H09', '用户原话明确重投：工具入口执行成功，旧键原样保留，新键同会话恰投递一次（不双跑）',
      recover10a.classification?.state === 'provably-lost' && toolT4 !== false && oldRejected?.status === 'rejected' && /manual-stop-withdrawn/.test(oldRejected?.error ?? '') && newKeyDelivery?.status === 'observed' && newKeyUserMessages === 1,
      { classification: recover10a.classification?.state, toolEvent: toolT4 && { type: toolT4.type, seq: toolT4.seq }, oldRejected: oldRejected && { status: oldRejected.status, error: oldRejected.error }, newKeyDelivery: newKeyDelivery && { id: newKeyDelivery.id, status: newKeyDelivery.status }, newKeyUserMessages })

    // H09b: absence from a finite log/queue read is NOT proof of loss. A ghost
    // delivery stays held and 待核实; an explicit redispatch is refused and the
    // key is never closed or re-sent.
    await api(control, 'POST', '/hold-seat', { number: 10 })
    await api(control, 'POST', '/register-ghost', { number: 10, deliveryId: 'hive-ghost-10', status: 'accepted' })
    const recover10f = await api(control, 'POST', '/recover', { number: 10, action: 'inspect' })
    recordEvidence('recover-10-ghost-conservative.json', recover10f)
    const mockBeforeGhost = mockRequests(mockLog).length
    let ghostRedispatchRefused = null
    try {
      ghostRedispatchRefused = await api(control, 'POST', '/recover', { number: 10, action: 'redispatch' })
    } catch (error) {
      ghostRedispatchRefused = { refused: String(error.body?.error ?? error.message) }
    }
    const afterGhost = await statusOf(10)
    const ghostDelivery = afterGhost.deliveries.find(d => d.id === 'hive-ghost-10')
    const mockAfterGhost = mockRequests(mockLog).length
    check('H09b', '缺席证明不成立：幽灵投递保持待核实，授权重投被拒，旧键不关闭不重发，席位仍占用',
      recover10f.classification?.state === 'needs-verification' && /缺席证明不成立/.test(recover10f.classification?.deliveries?.[0]?.reason ?? '') && typeof ghostRedispatchRefused.refused === 'string' && afterGhost.seat === 'held' && ghostDelivery?.status === 'accepted' && ghostDelivery?.error === null && mockAfterGhost === mockBeforeGhost,
      { classification: recover10f.classification?.state, reason: recover10f.classification?.deliveries?.[0]?.reason, refused: ghostRedispatchRefused.refused ?? null, seat: afterGhost.seat, ghost: ghostDelivery && { status: ghostDelivery.status, error: ghostDelivery.error }, mockDelta: mockAfterGhost - mockBeforeGhost })
    // H10: proven session loss -> preservation-gated reopen keeps the lineage.
    await api(control, 'POST', '/hold-seat', { number: 10 })
    const held10 = await statusOf(10)
    const removedSessionFiles = []
    const walkRemove = dir => {
      if (!fs.existsSync(dir)) return
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name)
        const stat = fs.lstatSync(full)
        if (stat.isDirectory()) walkRemove(full)
        else if (/\.jsonl(\.zstd)?$/.test(name)) { removedSessionFiles.push(full); fs.rmSync(full) }
      }
    }
    mark('host_stop_for_session_loss')
    await stopHost(host)
    walkRemove(dshHome)
    recordEvidence('removed-session-files.json', removedSessionFiles)
    const webPort6 = await getFreePort()
    host = await startHost({ workspace: checkout, overlayPath, webPort: webPort6, hostEnv, rawDir, controlPath })
    control = host.control
    await sleep(1500)
    const recover10c = await api(control, 'POST', '/recover', { number: 10, action: 'inspect' })
    recordEvidence('recover-10-unrecoverable.json', recover10c)
    const worktree10 = held10.worktreePath ?? (await statusOf(10)).worktreePath
    const headBeforeReopen = (await execChecked('git', ['-C', worktree10, 'rev-parse', 'HEAD'])).stdout.trim()
    const recover10d = await api(control, 'POST', '/recover', { number: 10, action: 'reopen' })
    recordEvidence('recover-10-reopen.json', recover10d)
    await syncAndWait(10, record => record.deliveries.find(d => d.id === recover10d.reopen?.deliveryId)?.status === 'observed')
    const reopened10 = await statusOf(10)
    const headAfterReopen = (await execChecked('git', ['-C', worktree10, 'rev-parse', 'HEAD'])).stdout.trim()
    check('H10', '原会话不可找回：恢复标待核实并保留关联；授权另开通过保全门槛（工作树 HEAD 不变、lineage user-requested、originalSessionId 保留）',
      removedSessionFiles.length >= 1 && recover10c.classification?.state === 'session-unrecoverable' && recover10d.reopen?.sessionId !== held10.sessionId && reopened10.sessionId === recover10d.reopen?.sessionId && reopened10.sessions.at(-1)?.reason === 'user-requested' && reopened10.sessions.at(-1)?.replaces === held10.sessionId && reopened10.originalSessionId === held10.originalSessionId && headAfterReopen === headBeforeReopen && reopened10.deliveries.find(d => d.id === recover10d.reopen?.deliveryId)?.status === 'observed',
      { removedFiles: removedSessionFiles.length, classification: recover10c.classification?.state, previousSessionId: held10.sessionId, newSessionId: recover10d.reopen?.sessionId, lineage: reopened10.sessions, originalSessionId: reopened10.originalSessionId, headBefore: headBeforeReopen.slice(0, 12), headAfter: headAfterReopen.slice(0, 12) })

    // H11: worktree preservation threshold refuses reopen and keeps everything.
    // Recreate a proven session loss (stop, delete persisted logs), move the
    // worktree aside while the Host is down, then ask for reopen: refused.
    await api(control, 'POST', '/hold-seat', { number: 10 })
    const preLoss10 = await statusOf(10)
    mark('host_stop_for_preservation_refusal')
    await stopHost(host)
    walkRemove(dshHome)
    fs.renameSync(preLoss10.worktreePath, preLoss10.worktreePath + '.aside')
    const webPort7 = await getFreePort()
    host = await startHost({ workspace: checkout, overlayPath, webPort: webPort7, hostEnv, rawDir, controlPath })
    control = host.control
    await sleep(1500)
    let reopenRefused = null
    try {
      reopenRefused = await api(control, 'POST', '/recover', { number: 10, action: 'reopen' })
    } catch (error) {
      reopenRefused = { refused: String(error.body?.error ?? error.message) }
    }
    recordEvidence('recover-10-preservation-refused.json', { renamed: preLoss10.worktreePath + '.aside', reopen: reopenRefused })
    const afterRefusal = await statusOf(10)
    check('H11', '工作树保全门槛：目录缺失时拒绝另开、不另开会话、原关联保留',
      typeof reopenRefused.refused === 'string' && reopenRefused.refused.includes('工作树') && afterRefusal.sessionId === preLoss10.sessionId,
      { refused: reopenRefused.refused ?? null, sessionId: afterRefusal.sessionId, expectedSessionId: preLoss10.sessionId })
    mark('all_checks_done')
    const hostFingerprintAfter = fingerprintHost()
    check('H12', 'Installed Host tree byte-identical before/after the whole run',
      hostFingerprintBefore.dshPackage.digest === hostFingerprintAfter.dshPackage.digest,
      { before: hostFingerprintBefore.dshPackage.digest, after: hostFingerprintAfter.dshPackage.digest })

    exitCode = failures.length === 0 ? 0 : 1
    const evidence = {
      runId,
      generatedAt: new Date().toISOString(),
      dshVersion: cliVersion,
      nodeVersion,
      outDir,
      tempDir: temp,
      checks,
      timeline,
      hostFingerprint: { before: hostFingerprintBefore, after: hostFingerprintAfter },
    }
    recordEvidence('../evidence.json', evidence)
    process.stdout.write('checks ' + checks.filter(c => c.pass).length + '/' + checks.length + '\n')
  } catch (error) {
    exitCode = 1
    process.stdout.write('FATAL ' + (error?.stack ?? error) + '\n')
    try { recordEvidence('fatal.json', { message: String(error?.message ?? error), stack: String(error?.stack ?? error) }) } catch { /* ignore */ }
    try { recordEvidence('../evidence.json', { runId, generatedAt: new Date().toISOString(), checks, timeline, partial: true }) } catch { /* ignore */ }
    try { recordEvidence('probe-status-fatal.json', await api(control, 'GET', '/status')) } catch { /* ignore */ }
  } finally {
    if (host !== null && host.getExit() === null) await stopHost(host)
    if (mock !== null && mock.exitCode === null) { mock.kill('SIGTERM'); await Promise.race([new Promise(resolve => mock.once('exit', resolve)), sleep(3000)]) }
    if (!args.keepTemp) { try { fs.rmSync(temp, { recursive: true, force: true }) } catch { /* best effort */ } }
  }
  return exitCode
}

main().then(code => { process.exitCode = code }, error => { process.stdout.write('FATAL ' + (error?.stack ?? error) + '\n'); process.exitCode = 1 })
