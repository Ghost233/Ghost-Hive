#!/usr/bin/env node
// End-to-end isolated check for Ghost Hive T22 (respect native manual stop,
// read-only questioning, explicit continue, stale queued instruction withdrawal
// and manual over-capacity backfill) on a REAL installed DSH Host.
//
// Starts the installed DSH Host against a throwaway DSH_HOME/profile/synthetic
// Git checkout, loads the local Hive bundles through a temporary --patch overlay,
// replaces only the model route with a loopback OpenAI-completions stub (with a
// hold file for deterministic mid-turn stops), and exercises the REAL production
// path: capacity backfill -> native turns -> T22 manual gate -> queue withdrawal
// -> manual (user-requested) dispatches over the capacity limit.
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
const PROBE_DIR = path.join(REPO, 'scripts/hive-manual-probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = process.env.PROBE_NODE ?? path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PROFILE = 'hive-manual-probe'
const OWNER = 'acme-org'
const REPO_NAME = 'service'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/manual-host'), keepTemp: false }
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
  fs.writeFileSync(path.join(checkout, 'README.md'), '# manual-respect fixture\n')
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
  fs.writeFileSync(logPath, '')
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

function mockRequests(logFile) {
  if (!fs.existsSync(logFile)) return []
  return fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(line => { try { return JSON.parse(line) } catch { return null } }).filter(entry => entry?.event === 'request')
}

function writeGhShim(binDir, logFile, delayFile) {
  fs.mkdirSync(binDir, { recursive: true })
  const issueBody = ['## 验收标准', '', '- [x] 环境准备', '- [ ] 核心实现', '- [ ] 回归验证'].join('\n')
  const lines = [
    '#!/usr/bin/env node',
    '(async () => {',
    'const fs = require(' + JSON.stringify('node:fs') + ')',
    'const log = ' + JSON.stringify(logFile),
    'const delayFile = ' + JSON.stringify(delayFile ?? null),
    'const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))',
    'const args = process.argv.slice(2)',
    'fs.appendFileSync(log, JSON.stringify({ args }) + String.fromCharCode(10))',
    'if (args[0] === ' + JSON.stringify('issue') + ' && args[1] === ' + JSON.stringify('view') + ' && args[3] === ' + JSON.stringify('--repo') + ' && args[4] === ' + JSON.stringify('github.com/acme-org/service') + ') {',
    '  if (delayFile !== null && fs.existsSync(delayFile)) await sleep(3000)',
    '  const number = Number.parseInt(args[2], 10)',
    '  const issueNumber = Number.isSafeInteger(number) ? number : 7',
    '  process.stdout.write(JSON.stringify({',
    '    number: issueNumber,',
    '    title: ' + JSON.stringify('T22 manual respect') + ' + " #" + issueNumber,',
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
  if (args.help) { process.stdout.write('Usage: node scripts/run-manual-host-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  const outDir = args.out
  const rawDir = path.join(outDir, 'raw')
  fs.rmSync(rawDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })

  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = path.join('/tmp', 'ghost-hive-manual-check-' + runId)
  if (!temp.startsWith('/tmp/ghost-hive-manual-check-')) throw new Error('unexpected temp path ' + temp)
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
  const ghDelayFile = path.join(temp, 'gh-delay.flag')
  writeGhShim(binDir, ghLog, ghDelayFile)
  const hostEnv = {
    PATH: binDir + ':' + (process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'),
    HOME: userHome, TMPDIR: '/tmp', LANG: process.env.LANG ?? 'en_US.UTF-8',
    DSH_HOME: dshHome, DSH_PROFILE: PROFILE, DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: INSTALL_DIR, DSH_NODE_EXECUTABLE: NODE,
    GH_CONFIG_DIR: path.join(temp, 'gh-config', 'alice'),
    HIVE_MANUAL_MOCK_KEY: mockKey, DSH_TELEMETRY_MODE: 'DISABLED',
  }
  let mock = null
  let host = null
  let exitCode = 1
  let evidence = null
  try {
    mark('run_start', { runId, temp, outDir })
    const cliVersion = (await execChecked(NODE, [CLI, '--version'], { env: hostEnv })).stdout.trim()
    const installedManifest = JSON.parse(fs.readFileSync(path.join(INSTALL_DIR, 'package.json'), 'utf8'))
    const nodeVersion = (await execChecked(NODE, ['--version'], { env: hostEnv })).stdout.trim()
    const hostFingerprintBefore = fingerprintHost()
    mark('versions_recorded', { cli: cliVersion, node: nodeVersion })

    const init = await execChecked(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: workspace, env: hostEnv })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const manifestPath = path.join(profileDir, 'package.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.dependencies ??= {}
    manifest.dependencies['@local/dsh-ghost-hive'] = 'file:' + PLUGIN_DIR
    manifest.dependencies['@local/hive-manual-probe'] = 'file:' + PROBE_DIR
    for (const bundle of ['@local/dsh-ghost-hive', '@local/hive-manual-probe']) if (!manifest.dsh.profile.bundles.includes(bundle)) manifest.dsh.profile.bundles.push(bundle)
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    fs.symlinkSync(PLUGIN_DIR, path.join(profileDir, 'node_modules/@local/dsh-ghost-hive'), 'dir')
    fs.symlinkSync(PROBE_DIR, path.join(profileDir, 'node_modules/@local/hive-manual-probe'), 'dir')

    const checkout = await initFixture(workspace)
    mark('fixture_ready', { checkout })

    const mockReadyFile = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-manual-llm.mjs'), '--port', '0', '--ready-file', mockReadyFile, '--log', mockLog, '--hold-file', holdFile, '--hold-match', 'service#', '--hold-timeout', '90000'], {
      cwd: REPO, env: { PATH: hostEnv.PATH, HOME: userHome, HIVE_MANUAL_MOCK_KEY: mockKey }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    fs.writeFileSync(path.join(rawDir, 'mock-process.log'), '')
    mock.stdout.on('data', chunk => fs.appendFileSync(path.join(rawDir, 'mock-process.log'), chunk))
    mock.stderr.on('data', chunk => fs.appendFileSync(path.join(rawDir, 'mock-process.log'), chunk))
    const mockReady = await waitForFileLocal(mockReadyFile, 10_000)
    mark('mock_llm_ready', { pid: mockReady.pid, port: mockReady.port })

    const webPort = await getFreePort()
    const overlay = [
      '# Temporary overlay generated by scripts/run-manual-host-check.mjs. Never copied to the daily profile.',
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-manual-mock"',
      '    model: "mock-manual"',
      '- id: session-title-llm',
      '  disabled: true',
      '- id: session-log-deepseek',
      '  disabled: true',
      '- id: workspace-controller',
      '  config:',
      '    documentsDirectory: ' + JSON.stringify(documents),
      '- id: hive-manual-probe',
      '  config:',
      '    stateDir: ' + JSON.stringify(stateDir),
      '    workspacePath: ' + JSON.stringify(checkout),
      '    spaceId: "space-manual-probe"',
      '    issueNumber: "7"',
      '    controlToken: ' + JSON.stringify(controlToken),
      '    owner: ' + JSON.stringify(OWNER),
      '    repo: ' + JSON.stringify(REPO_NAME),
      '- insert:',
      '    - id: llm-pi-ai-hive-manual-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-manual-mock"',
      '        displayName: "Hive Manual Mock"',
      '        apiKeyEnv: "HIVE_MANUAL_MOCK_KEY"',
      '        api: "openai-completions"',
      '        baseURL: ' + JSON.stringify('http://127.0.0.1:' + mockReady.port + '/v1'),
      '        models:',
      '          - id: "mock-manual"',
      '            name: "Mock Manual"',
      '            contextWindow: 65536',
      '            maxTokens: 1024',
      '            input: ["text"]',
      '            reasoningEfforts: false',
      '',
    ].join('\n')
    fs.writeFileSync(overlayPath, overlay, { mode: 0o600 })

    host = await startHost({ workspace: checkout, overlayPath, webPort, hostEnv, rawDir, controlPath })
    const control = host.control
    const status0 = await api(control, 'GET', '/status')
    recordEvidence('probe-status-initial.json', status0)
    check('H01', 'Installed DSH boots with the isolated profile and the production Hive bundles load',
      cliVersion === installedManifest.version && status0.ok === true && status0.pid === host.child.pid,
      { cli: cliVersion, installedManifest: installedManifest.version, node: nodeVersion, pid: status0.pid, startupMs: host.startupMs })

    const statusOf = async number => (await api(control, 'GET', '/status')).records[String(number)]
    const waitSeat = (number, seat, timeoutMs = 60_000) => waitUntil('issue ' + number + ' seat=' + seat, async () => {
      const record = await statusOf(number)
      return record && record.seat === seat ? record : false
    }, timeoutMs)
    const waitDelivery = (number, deliveryId, timeoutMs = 60_000) => waitUntil('issue ' + number + ' delivery ' + deliveryId, async () => {
      const record = await statusOf(number)
      const delivery = record?.deliveries.find(item => item.id === deliveryId)
      return delivery && (delivery.status === 'accepted' || delivery.status === 'observed') ? record : false
    }, timeoutMs)
    const noDelivery = async (number, deliveryId) => {
      const record = await statusOf(number)
      return !record.deliveries.some(item => item.id === deliveryId)
    }
    const resumePrompts = () => mockRequests(mockLog).filter(entry => entry.lastUserText.includes('HIVE-RESUME'))
    const waitMock = (label, predicate, timeoutMs = 30_000) => waitUntil(label, async () => {
      const entries = mockRequests(mockLog)
      return predicate(entries) ? entries : false
    }, timeoutMs)
    // A request is only safely "held" once the mock logged the hold event for
    // that exact request seq — the request log line itself precedes the check.
    const mockEvents = () => fs.existsSync(mockLog)
      ? fs.readFileSync(mockLog, 'utf8').trim().split('\n').filter(Boolean).map(line => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean)
      : []
    const waitHeldRequest = (label, textMatch, timeoutMs = 30_000) => waitUntil(label, async () => {
      const entries = mockEvents()
      const request = [...entries].reverse().find(entry => entry.event === 'request' && entry.lastUserText.includes(textMatch))
      return request && entries.some(entry => entry.event === 'hold' && entry.seq === request.seq)
    }, timeoutMs)

    // Phase 1: baseline T21 evidence flow still works (dispatch -> resume).
    const backfill1 = await api(control, 'POST', '/backfill')
    recordEvidence('backfill-1.json', backfill1)
    check('H02', '工单 #7 经生产补位入口派发到原生执行会话', backfill1.granted.length === 1 && backfill1.results.every(item => item.ok) && backfill1.granted[0].endsWith('#7'), { granted: backfill1.granted, results: backfill1.results.map(item => ({ issueKey: item.issueKey, ok: item.ok })) })
    const settled1 = await waitSeat(7, 'released')
    recordEvidence('status-round-1.json', settled1)
    const firstSessionId = settled1.sessionId
    const commit1 = await api(control, 'POST', '/commit', { number: 7, message: 'feat: core implementation progress' })
    await api(control, 'POST', '/backfill')
    const resumed1 = await waitDelivery(7, 'hive-resume-7-1')
    check('H03', '新证据触发 T21 自动续做（基线不受人工门影响）', resumed1.sessionId === firstSessionId && resumed1.deliveries.some(delivery => delivery.id === 'hive-resume-7-1'), { sessionId: resumed1.sessionId, deliveries: resumed1.deliveries.map(delivery => delivery.id) })
    await waitSeat(7, 'released')

    // Phase 2: native manual stop latches the hold; new evidence must not resume.
    fs.writeFileSync(holdFile, 'hold resume-2')
    const commit2 = await api(control, 'POST', '/commit', { number: 7, message: 'test: more regression evidence' })
    await api(control, 'POST', '/backfill')
    await waitHeldRequest('resume-2 request held by mock', 'resume=hive-resume-7-2')
    await api(control, 'POST', '/stop', { number: 7 })
    mark('native_stop_sent', { commit: commit2.head?.slice(0, 7) })
    fs.rmSync(holdFile, { force: true })
    const stopped1 = await waitUntil('manual gate latched after native stop', async () => {
      const record = await statusOf(7)
      return record.seat === 'released' && record.manualGate?.active === true ? record : false
    }, 60_000)
    recordEvidence('status-manual-stop.json', stopped1)
    check('H04', '真实原生停止后门闩落栓（manualGate.active，席位正常释放）', stopped1.manualGate.active === true && stopped1.manualGate.reason === 'stopped', { manualGate: stopped1.manualGate, seat: stopped1.seat })
    const commit3 = await api(control, 'POST', '/commit', { number: 7, message: 'feat: evidence after manual stop' })
    await api(control, 'POST', '/backfill')
    await sleep(1500)
    check('H05', '人工停止后即使有新可信证据也不自动续做', await noDelivery(7, 'hive-resume-7-3') && resumePrompts().length === 2, { evidenceCommit: commit3.head?.slice(0, 7), resumePrompts: resumePrompts().map(entry => (entry.lastUserText.match(/resume=(\S+)/) ?? [])[1]) })

    // Phase 3: two consecutive read-only questions latch questioning.
    await api(control, 'POST', '/ask', { number: 7, text: '现在进度如何？' })
    await waitMock('first read-only question answered', entries => entries.filter(entry => entry.scenario === 'user-question').length >= 1)
    await sleep(600)
    const afterOne = await statusOf(7)
    check('H06', '第一次只读提问不解除门闩（连续两次才保持停止）', afterOne.manualGate?.active === true, { manualGate: afterOne.manualGate })
    await api(control, 'POST', '/ask', { number: 7, text: '验收还剩几项？' })
    await waitMock('second read-only question answered', entries => entries.filter(entry => entry.scenario === 'user-question').length >= 2)
    const questioning = await waitUntil('questioning gate after two read-only questions', async () => {
      const record = await statusOf(7)
      return record.manualGate?.active === true && record.manualGate?.reason === 'questioning' ? record : false
    }, 30_000)
    recordEvidence('status-questioning.json', questioning)
    check('H07', '连续两次只读提问后门闩转为 questioning', questioning.manualGate.reason === 'questioning', { manualGate: questioning.manualGate })
    const commit4 = await api(control, 'POST', '/commit', { number: 7, message: 'feat: evidence after read-only questions' })
    await api(control, 'POST', '/backfill')
    await sleep(1500)
    check('H08', '连续两次只读提问后不自动续做', await noDelivery(7, 'hive-resume-7-3') && resumePrompts().length === 2, { evidenceCommit: commit4.head?.slice(0, 7) })

    // Phase 4: one explicit user continue lifts the hold exactly once. The lift
    // tick resumes with the already-backlogged trusted evidence (commits 3-4):
    // no new control input is sent here on purpose.
    await api(control, 'POST', '/continue', { number: 7 })
    const lifted = await waitUntil('continue consumed by native round', async () => {
      const record = await statusOf(7)
      return record.manualGate?.active === false && Number.isSafeInteger(record.manualGate?.untilSeq) ? record : false
    }, 30_000)
    recordEvidence('status-continue-lifted.json', lifted)
    check('H09', '唯一明确用户继续解除门闩一次（untilSeq 记录消耗）', lifted.manualGate.active === false && Number.isSafeInteger(lifted.manualGate.untilSeq), { manualGate: lifted.manualGate })
    const resumed3 = await waitDelivery(7, 'hive-resume-7-3')
    check('H10', '解除后自动续做一次（积压新证据触发 hive-resume-7-3 交回原会话）', resumed3.sessionId === firstSessionId && await noDelivery(7, 'hive-resume-7-4'), { sessionId: resumed3.sessionId })
    await waitSeat(7, 'released')

    // Phase 5: the consumed continue never lifts again; a NEW stop needs a NEW continue.
    fs.writeFileSync(holdFile, 'hold resume-4')
    const commit6 = await api(control, 'POST', '/commit', { number: 7, message: 'feat: evidence before second stop' })
    await api(control, 'POST', '/backfill')
    await waitHeldRequest('resume-4 request held by mock', 'resume=hive-resume-7-4')
    await api(control, 'POST', '/stop', { number: 7 })
    fs.rmSync(holdFile, { force: true })
    await waitUntil('manual gate latched again', async () => {
      const record = await statusOf(7)
      return record.seat === 'released' && record.manualGate?.active === true ? record : false
    }, 60_000)
    const commit7 = await api(control, 'POST', '/commit', { number: 7, message: 'feat: evidence without fresh continue' })
    await api(control, 'POST', '/backfill')
    await sleep(1500)
    check('H11', '明确继续只恢复一次：已消耗的继续不能再次解除新门闩', await noDelivery(7, 'hive-resume-7-5'), { evidenceCommit: commit7.head?.slice(0, 7), note: 'resume-4 was interrupted by a native stop; no fresh continue was given' })
    await api(control, 'POST', '/continue', { number: 7 })
    await waitUntil('second continue consumed', async () => {
      const record = await statusOf(7)
      return record.manualGate?.active === false ? record : false
    }, 30_000)
    const resumed5 = await waitDelivery(7, 'hive-resume-7-5')
    check('H12', '新的明确继续再次解除一次（hive-resume-7-5，靠 commit7 新证据）', resumed5.deliveries.some(delivery => delivery.id === 'hive-resume-7-5'), { deliveries: resumed5.deliveries.map(delivery => ({ id: delivery.id, status: delivery.status })) })
    await waitSeat(7, 'released')
    void commit6

    void commit1
    void commit6

    // Phase 6: a stale queued automatic instruction is withdrawn (never runs).
    // Re-latch the gate first with two fresh read-only questions (the phase-5
    // continue consumed the earlier lift).
    await api(control, 'POST', '/ask', { number: 7, text: '现在进度如何？' })
    await waitMock('phase-6 first question answered', entries => entries.filter(entry => entry.scenario === 'user-question').length >= 3)
    await api(control, 'POST', '/ask', { number: 7, text: '验收还剩几项？' })
    await waitMock('phase-6 second question answered', entries => entries.filter(entry => entry.scenario === 'user-question').length >= 4)
    await waitUntil('questioning gate re-latched', async () => {
      const record = await statusOf(7)
      if (record.manualGate?.active === true && record.manualGate?.reason === 'questioning') return record
      recordEvidence('status-phase6-pending.json', record)
      return false
    }, 30_000)
    fs.writeFileSync(holdFile, 'hold question-3')
    await api(control, 'POST', '/ask', { number: 7, text: '帮我确认 service#7 的当前停止状态？' })
    await waitHeldRequest('third question held open', 'service#7 的当前停止状态')
    await api(control, 'POST', '/enqueue-stale', { number: 7, deliveryId: 'hive-stale-7-1' })
    mark('stale_instruction_enqueued', { deliveryId: 'hive-stale-7-1' })
    await api(control, 'POST', '/sync', { number: 7 })
    const withdrawn = await waitUntil('stale queued instruction withdrawn', async () => {
      const record = await statusOf(7)
      const stale = record.deliveries.find(delivery => delivery.id === 'hive-stale-7-1')
      return record.lastWithdrawal?.withdrawn?.includes('hive-stale-7-1') && stale?.status === 'rejected' ? record : false
    }, 30_000)
    recordEvidence('status-stale-withdrawn.json', withdrawn)
    check('H13', '门闩期间入队的旧自动指令被只读撤回（Hive 登记 rpcId 从原生队列移除并标记 rejected）',
      withdrawn.lastWithdrawal.withdrawn.includes('hive-stale-7-1') && withdrawn.deliveries.find(delivery => delivery.id === 'hive-stale-7-1').status === 'rejected',
      { lastWithdrawal: withdrawn.lastWithdrawal, stale: withdrawn.deliveries.find(delivery => delivery.id === 'hive-stale-7-1') })
    await sleep(800)
    check('H14', '旧自动指令从未送达模型（不得恢复工单）', !mockRequests(mockLog).some(entry => entry.lastUserText.includes('HIVE-STALE')), { staleRequests: mockRequests(mockLog).filter(entry => entry.lastUserText.includes('HIVE-STALE')).length })
    fs.rmSync(holdFile, { force: true })
    await sleep(1500)
    const afterQ3 = await statusOf(7)
    check('H15', '撤回后队列净空：门闩保持，无残留自动轮', afterQ3.manualGate?.active === true && await noDelivery(7, 'hive-resume-7-6'), { manualGate: afterQ3.manualGate })

    // ------------------------------------------------------------------
    // Phase 6b: counterexamples — full-length long messages and the latest
    // genuine non-continue user message never lift the hold.
    const longContinue = '继续' + ' '.repeat(510) + '先别恢复自动派发'
    await api(control, 'POST', '/ask', { number: 7, text: longContinue })
    await waitMock('long continue-like message answered', entries => entries.some(entry => entry.event === 'request' && entry.lastUserText.includes('先别恢复自动派发')))
    const afterLong = await waitUntil('gate still held after the long message', async () => {
      const record = await statusOf(7)
      return record.manualGate?.active === true ? record : false
    }, 30_000)
    check('H23', '完整长消息「继续+510 空格+先别恢复自动派发」不解除门闩（全文核对，无截断误配）', afterLong.manualGate.active === true, { manualGate: afterLong.manualGate })
    const commitLong = await api(control, 'POST', '/commit', { number: 7, message: 'feat: evidence after long message' })
    await api(control, 'POST', '/backfill')
    await sleep(1500)
    check('H24', '长消息之后仍不自动续做', await noDelivery(7, 'hive-resume-7-6'), { evidenceCommit: commitLong.head?.slice(0, 7) })
    await api(control, 'POST', '/ask', { number: 7, text: '先别动，我确认一下结果。' })
    await waitMock('non-continue note answered', entries => entries.some(entry => entry.event === 'request' && entry.lastUserText.includes('先别动')))
    await sleep(800)
    const afterNote = await statusOf(7)
    check('H25', '最新真用户非继续消息不解除门闩、不唤醒自动续做', afterNote.manualGate?.active === true, { manualGate: afterNote.manualGate })
    await api(control, 'POST', '/continue', { number: 7 })
    await waitUntil('continue after counterexamples consumed', async () => {
      const record = await statusOf(7)
      return record.manualGate?.active === false ? record : false
    }, 30_000)
    const resumed6 = await waitDelivery(7, 'hive-resume-7-6')
    check('H26', '真明确继续仍解除一次（hive-resume-7-6，反例后机制不受影响）', resumed6.deliveries.some(delivery => delivery.id === 'hive-resume-7-6'), { deliveries: resumed6.deliveries.map(delivery => delivery.id) })
    await waitSeat(7, 'released')

    // ------------------------------------------------------------------
    // Phase 6c: pre-prompt competition — the gate latches DURING the resume
    // final verify (gh read delayed) and the round is cancelled before any
    // native prompt write; the seat is released with evidence.
    fs.writeFileSync(holdFile, 'hold resume-7')
    const commitD = await api(control, 'POST', '/commit', { number: 7, message: 'feat: evidence before pre-prompt competition' })
    await api(control, 'POST', '/backfill')
    await waitHeldRequest('resume-7 request held by mock', 'resume=hive-resume-7-7')
    await api(control, 'POST', '/stop', { number: 7 })
    fs.rmSync(holdFile, { force: true })
    await waitUntil('manual gate latched for competition', async () => {
      const record = await statusOf(7)
      return record.seat === 'released' && record.manualGate?.active === true ? record : false
    }, 60_000)
    await api(control, 'POST', '/continue', { number: 7 })
    await waitUntil('competition continue consumed', async () => {
      const record = await statusOf(7)
      return record.manualGate?.active === false ? record : false
    }, 30_000)
    fs.writeFileSync(ghDelayFile, 'delay gh issue view')
    const commitF = await api(control, 'POST', '/commit', { number: 7, message: 'feat: evidence for pre-prompt race' })
    // Fire-and-forget tick: the resume final verify now blocks on the delayed gh
    // read while the user asks two read-only questions; their completed turns
    // latch the gate before the native prompt would be written.
    await api(control, 'POST', '/backfill-async')
    await api(control, 'POST', '/ask', { number: 7, text: '这次改动涉及哪些文件？' })
    await waitMock('race question 1 answered', entries => entries.filter(entry => entry.event === 'request' && entry.scenario === 'user-question').length >= 6)
    await api(control, 'POST', '/ask', { number: 7, text: '回归验证还剩几项？' })
    await waitMock('race question 2 answered', entries => entries.filter(entry => entry.event === 'request' && entry.scenario === 'user-question').length >= 7)
    const cancelled = await waitUntil('pre-prompt veto released the seat', async () => {
      const record = await statusOf(7)
      return record.seat === 'released' && record.releaseReason === 'manual-gate-latched-precheck' ? record : false
    }, 60_000)
    recordEvidence('status-precheck-cancelled.json', cancelled)
    fs.rmSync(ghDelayFile, { force: true })
    await sleep(1500)
    const sevenFinal = await statusOf(7)
    check('H27', '复核期间门闩落下：投递前取消本轮，席位带证据释放，原生零写入', sevenFinal.releaseReason === 'manual-gate-latched-precheck'
      && !sevenFinal.deliveries.some(delivery => delivery.id === 'hive-resume-7-8')
      && !mockRequests(mockLog).some(entry => entry.lastUserText.includes('resume=hive-resume-7-8')),
      { releaseReason: sevenFinal.releaseReason, deliveries: sevenFinal.deliveries.map(delivery => delivery.id) })
    void commitD
    void commitF

    // ------------------------------------------------------------------
    // Phase 6d: a claimed/unknown delivery (not queued, not in log) stays
    // unverifiable — never marked rejected, never re-sent.
    await api(control, 'POST', '/register-ghost', { number: 7, deliveryId: 'hive-ghost-7-1' })
    await api(control, 'POST', '/sync', { number: 7 })
    const ghosted = await waitUntil('ghost delivery kept unverifiable', async () => {
      const record = await statusOf(7)
      const ghost = record.deliveries.find(delivery => delivery.id === 'hive-ghost-7-1')
      return ghost && String(ghost.error ?? '').includes('withdraw-unverifiable') && record.lastWithdrawal?.unverifiable?.includes('hive-ghost-7-1') ? record : false
    }, 30_000)
    check('H28', '已领取/来源未知的旧指令保持待核实（不标 rejected、绝不重发）', ghosted.deliveries.find(delivery => delivery.id === 'hive-ghost-7-1').status === 'accepted'
      && ghosted.deliveries.find(delivery => delivery.id === 'hive-stale-7-1').status === 'rejected',
      { ghost: ghosted.deliveries.find(delivery => delivery.id === 'hive-ghost-7-1'), stale: ghosted.deliveries.find(delivery => delivery.id === 'hive-stale-7-1'), lastWithdrawal: ghosted.lastWithdrawal })
    const commitG = await api(control, 'POST', '/commit', { number: 7, message: 'feat: evidence after ghost registration' })
    await api(control, 'POST', '/backfill')
    await sleep(1500)
    check('H29', '待核实旧指令不参与续做也不触发重发', await noDelivery(7, 'hive-resume-7-8'), { evidenceCommit: commitG.head?.slice(0, 7) })

    // Phase 7: manual over-capacity occupancy stops auto backfill without preemption.
    for (const number of [8, 9, 10, 11]) await api(control, 'POST', '/ready', { number })
    fs.writeFileSync(holdFile, 'hold manual dispatches')
    for (const number of [8, 9, 10]) await api(control, 'POST', '/manual-dispatch', { number, deliveryId: 'manual-' + number + '-1' })
    const overage = await waitUntil('three manual held seats over capacity 2', async () => {
      const status = await api(control, 'GET', '/status')
      const held = Object.values(status.records).filter(record => record && record.seat === 'held')
      return held.length === 3 ? status : false
    }, 60_000)
    recordEvidence('status-overage.json', overage)
    check('H16', '人工超额事实成立：3 席 held / 容量 2，三轮人工派发全部成功且不抢停', overage.capacity.occupied === 3 && overage.capacity.capacity === 2 && overage.sessions.length >= 3, { capacity: overage.capacity, sessions: overage.sessions })
    const tickOverage = await api(control, 'POST', '/backfill')
    recordEvidence('backfill-overage.json', tickOverage)
    check('H17', '人工超额时自动补位停止（等待中的 #11 不获席）', tickOverage.granted.length === 0, { granted: tickOverage.granted, skipped: tickOverage.skipped.filter(item => item.issueKey.endsWith('#11')) })
    const release8 = await api(control, 'POST', '/release-seat', { number: 8, reason: 'manual-work-finished' })
    check('H18', '释放到恰好上限仍不补位（低于上限才补）', release8.granted.length === 0 && (await api(control, 'GET', '/status')).capacity.occupied === 2, { release8: release8.granted })
    const release9 = await api(control, 'POST', '/release-seat', { number: 9, reason: 'manual-work-finished' })
    const belowCap = await waitUntil('backfill below the capacity limit', async () => {
      const status = await api(control, 'GET', '/status')
      const eleven = status.records['11']
      return release9.granted.some(item => item.endsWith('#11')) && eleven && eleven.seat === 'held' ? status : false
    }, 30_000)
    recordEvidence('status-below-cap-backfill.json', belowCap)
    check('H19', '低于上限才补位：#11 自动派发到原生会话', release9.granted.some(item => item.endsWith('#11')) && belowCap.records['11'].seat === 'held', { granted: release9.granted, eleven: belowCap.records['11'] && { seat: belowCap.records['11'].seat, sessionId: belowCap.records['11'].sessionId } })

    // Final: evidence integrity.
    const requests = mockRequests(mockLog)
    const resumeKeys = requests.filter(entry => entry.lastUserText.includes('HIVE-RESUME')).map(entry => (entry.lastUserText.match(/resume=(\S+)/) ?? [])[1])
    const seven = await statusOf(7)
    const expectedKeys = ['hive-resume-7-1', 'hive-resume-7-2', 'hive-resume-7-3', 'hive-resume-7-4', 'hive-resume-7-5', 'hive-resume-7-6', 'hive-resume-7-7']
    check('H20', '每个续做投递键递进、送达原会话且登记恰好一次', expectedKeys.every(key => resumeKeys.includes(key)) && expectedKeys.every(key => seven.deliveries.filter(delivery => delivery.id === key).length === 1), { resumeKeys, deliveries: seven.deliveries.map(delivery => delivery.id) })
    const ghCalls = fs.existsSync(ghLog) ? fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean).map(line => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean) : []
    const finalStatus = await waitUntil('all session queues readable', async () => {
      const status = await api(control, 'GET', '/status')
      const rows = [7, 8, 9, 10, 11].map(number => ({ number, queueLength: status.records[String(number)]?.queueLength, sessionId: status.records[String(number)]?.sessionId }))
      return rows.every(row => typeof row.queueLength === 'number') ? { status, rows } : false
    }, 30_000)
    const queueRows = finalStatus.rows
    const sessionsUnique = new Set(queueRows.map(row => row.sessionId).filter(Boolean)).size === queueRows.filter(row => row.sessionId).length
    check('H22b', '其它工单/会话不受影响：全部队列为空、会话各自独立', queueRows.every(row => row.queueLength === 0) && sessionsUnique, { queueRows })
    check('H21', 'Gh 只读（issue view / user 登录核对），无任何写调用', ghCalls.every(call => (call.args[0] === 'issue' && call.args[1] === 'view') || call.args.join(' ') === 'api --hostname github.com user --jq .login'), { calls: ghCalls.slice(0, 20).map(call => call.args.join(' ')) })
    fs.rmSync(holdFile, { force: true })

    const hostFingerprintAfter = fingerprintHost()
    const hostUnchanged = JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter)
    check('H22', 'Installed DSH Host tree stays byte-identical', hostUnchanged, { before: hostFingerprintBefore.dshPackage.digest, after: hostFingerprintAfter.dshPackage.digest })

    const hostStop = await stopHost(host)
    host = null
    let mockStop = null
    if (mock !== null && mock.exitCode === null) {
      mock.kill('SIGTERM')
      const result = await Promise.race([new Promise(resolve => mock.once('exit', (code, signal) => resolve({ code, signal }))), sleep(3000).then(() => 'timeout')])
      mockStop = result === 'timeout' ? { forcedKill: true } : { ...result, forcedKill: false }
    }
    mock = null
    evidence = {
      runId, generatedAt: new Date().toISOString(),
      versions: { dsh: cliVersion, installedManifest: installedManifest.version, node: nodeVersion },
      isolation: { temp, dshHome, userHome, workspace, documents, stateDir, checkout, profileDir, overlayPath },
      hostFingerprint: { before: hostFingerprintBefore, after: hostFingerprintAfter, unchanged: hostUnchanged },
      ghCalls,
      mockRequests: requests.map(entry => ({ seq: entry.seq, scenario: entry.scenario, authOk: entry.authOk, lastUserText: entry.lastUserText })),
      timeline, checks,
      summary: { total: checks.length, passed: checks.filter(item => item.pass).length, failed: failures },
      hostStop, mockStop,
      boundaries: [
        'The model backend is a deterministic loopback stub; real provider behavior is not covered.',
        'Only one local Host process, one synthetic Git checkout and five issue worktrees are used.',
        'Executor work arrives as an explicit probe control input (real git commits); the model never writes code.',
        'Supervision is absent by construction: the manual-gate path is model-free deterministic code.',
        'Manual over-capacity is driven through the production dispatch entry with user-requested delivery keys; no native session was preempted or cancelled by the scheduler.',
        'Sessions without a managed registration are never read or touched by the settle listener.',
      ],
    }
    exitCode = failures.length === 0 ? 0 : 1
  } catch (error) {
    evidence = { runId, generatedAt: new Date().toISOString(), error: String(error?.stack ?? error), timeline, checks, summary: { total: checks.length, passed: checks.filter(item => item.pass).length, failed: failures } }
    exitCode = 1
  } finally {
    if (host !== null && host.getExit() === null) await stopHost(host).catch(() => {})
    if (mock !== null && mock.exitCode === null) { mock.kill('SIGTERM'); await Promise.race([new Promise(resolve => mock.once('exit', resolve)), sleep(3000)]) }
    if (evidence !== null) {
      fs.writeFileSync(path.join(outDir, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
      const summary = evidence.summary ?? { total: 0, passed: 0, failed: [] }
      process.stdout.write('checks ' + summary.passed + '/' + summary.total + (summary.failed.length ? ' failed: ' + summary.failed.join(',') : '') + '\n')
      if (evidence.error) process.stdout.write(evidence.error + '\n')
    }
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
    else process.stdout.write('temp kept: ' + temp + '\n')
  }
  return exitCode
}

process.exitCode = await main()
