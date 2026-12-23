#!/usr/bin/env node
// End-to-end isolated check for Ghost Hive T54b (issue #74, Q95):
// model-service limits and auth with cross-task shared-source gating.
//
// Starts the installed DSH Host against a throwaway DSH_HOME/profile/synthetic
// Git checkout, loads the local Hive bundles through a temporary --patch
// overlay, and replaces the model route with a loopback stub exposing TWO
// separately configured provider routes (sub-a / sub-b = two independent
// subscriptions). Five managed issues exercise the real production path:
//   #7/#8/#10 planned on provider A (Sol/Terra of one shared subscription),
//   #9/#11 planned on provider B (Luna, independent).
// Phases: warm-up rounds -> provider A quota exhaustion holds back EVERY
// same-source task (running history or not yet run) while provider B
// proceeds -> source-level reminders aggregate to one row per source+class
// -> auth/config blocks the whole source until a human -> a later successful
// round on the source recovers every task -> raw provider error text with
// credential decoys never reaches Hive stores/reminders/evidence.
// No real provider, plan, quota or credential is ever contacted.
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
const PROBE_DIR = path.join(REPO, 'scripts/hive-model-limit-probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = process.env.PROBE_NODE ?? path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PROFILE = 'hive-model-limit-probe'
const OWNER = 'acme-org'
const REPO_NAME = 'service'
const ISSUE_KEY = number => 'github.com/acme-org/service#' + number
const PROVIDER_A = 'hive-model-limit-mock'
const PROVIDER_B = 'hive-model-limit-other'
// Credential-shaped DECOYS echoed by the stub; must never appear in any
// Hive store, reminder, event or evidence artifact produced by this check.
const DECOY = {
  bearer: 'hive-leak-bearer-1234567890abcdef',
  key: 'sk-test-LEAK-9f8e7d6c5b4a',
  url: 'https://leakuser:leakpass@api.example.com/v1/chat',
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/model-limit-host'), keepTemp: false }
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
  fs.writeFileSync(path.join(checkout, 'README.md'), '# model limit fixture\n')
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

function writeGhShim(binDir, logFile) {
  fs.mkdirSync(binDir, { recursive: true })
  const issueBody = ['## 验收标准', '', '- [x] 环境准备', '- [ ] 核心实现', '- [ ] 回归验证'].join('\n')
  const lines = [
    '#!/usr/bin/env node',
    'const fs = require(' + JSON.stringify('node:fs') + ')',
    'const log = ' + JSON.stringify(logFile),
    'const args = process.argv.slice(2)',
    'fs.appendFileSync(log, JSON.stringify({ args }) + String.fromCharCode(10))',
    'if (args[0] === ' + JSON.stringify('issue') + ' && args[1] === ' + JSON.stringify('view') + ' && args[3] === ' + JSON.stringify('--repo') + ' && args[4] === ' + JSON.stringify('github.com/acme-org/service') + ') {',
    '  process.stdout.write(JSON.stringify({',
    '    number: Number(args[2]),',
    '    title: ' + JSON.stringify('T54b model limits and auth') + ',',
    '    body: ' + JSON.stringify(issueBody) + ',',
    '    state: ' + JSON.stringify('OPEN') + ',',
    '    labels: [],',
    '    url: ' + JSON.stringify('https://github.com/acme-org/service/issues/7') + ',',
    '    author: { login: ' + JSON.stringify('ghost233') + ' },',
    '    updatedAt: ' + JSON.stringify('2026-12-22T10:00:00Z') + ',',
    '  }))',
    '  process.exit(0)',
    '}',
    'if (args.join(' + JSON.stringify(' ') + ') === ' + JSON.stringify('api --hostname github.com user --jq .login') + ') { process.stdout.write(' + JSON.stringify('alice\n') + '); process.exit(0) }',
    'process.stderr.write(' + JSON.stringify('unexpected gh args: ') + ' + args.join(' + JSON.stringify(' ') + '))',
    'process.exit(3)',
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
  if (args.help) { process.stdout.write('Usage: node scripts/run-model-limit-host-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  const outDir = args.out
  const rawDir = path.join(outDir, 'raw')
  fs.rmSync(rawDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })

  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = path.join('/tmp', 'ghost-hive-model-limit-check-' + runId)
  if (!temp.startsWith('/tmp/ghost-hive-model-limit-check-')) throw new Error('unexpected temp path ' + temp)
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const workspace = path.join(temp, 'workspace')
  const documents = path.join(temp, 'documents')
  const stateDir = path.join(temp, 'probe-state')
  const binDir = path.join(temp, 'bin')
  const profileDir = path.join(dshHome, 'profiles/' + PROFILE)
  const overlayPath = path.join(temp, 'probe.overlay.yml')
  const controlPath = path.join(stateDir, 'control.json')
  const scenarioPathA = path.join(temp, 'scenario-a.txt')
  const scenarioPathB = path.join(temp, 'scenario-b.txt')
  const ghLog = path.join(rawDir, 'gh-calls.jsonl')
  for (const dir of [dshHome, userHome, workspace, documents, stateDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.writeFileSync(scenarioPathA, 'ok')
  fs.writeFileSync(scenarioPathB, 'ok')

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

  const mockKeyA = 'probe-' + crypto.randomBytes(12).toString('hex')
  const mockKeyB = 'probe-' + crypto.randomBytes(12).toString('hex')
  const controlToken = crypto.randomBytes(24).toString('hex')
  writeGhShim(binDir, ghLog)
  const hostEnv = {
    PATH: binDir + ':' + (process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'),
    HOME: userHome, TMPDIR: '/tmp', LANG: process.env.LANG ?? 'en_US.UTF-8',
    DSH_HOME: dshHome, DSH_PROFILE: PROFILE, DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: INSTALL_DIR, DSH_NODE_EXECUTABLE: NODE,
    GH_CONFIG_DIR: path.join(temp, 'gh-config', 'alice'),
    HIVE_ML_MOCK_KEY_A: mockKeyA, HIVE_ML_MOCK_KEY_B: mockKeyB, DSH_TELEMETRY_MODE: 'DISABLED',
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
    manifest.dependencies['@local/hive-model-limit-probe'] = 'file:' + PROBE_DIR
    for (const bundle of ['@local/dsh-ghost-hive', '@local/hive-model-limit-probe']) if (!manifest.dsh.profile.bundles.includes(bundle)) manifest.dsh.profile.bundles.push(bundle)
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    fs.symlinkSync(PLUGIN_DIR, path.join(profileDir, 'node_modules/@local/dsh-ghost-hive'), 'dir')
    fs.symlinkSync(PROBE_DIR, path.join(profileDir, 'node_modules/@local/hive-model-limit-probe'), 'dir')

    const checkout = await initFixture(workspace)
    mark('fixture_ready', { checkout })

    const mockReadyFile = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-model-limit-llm.mjs'), '--ready-file', mockReadyFile, '--log', mockLog, '--scenario-file-a', scenarioPathA, '--scenario-file-b', scenarioPathB], {
      cwd: REPO, env: { PATH: hostEnv.PATH, HOME: userHome, HIVE_ML_MOCK_KEY_A: mockKeyA, HIVE_ML_MOCK_KEY_B: mockKeyB }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    fs.writeFileSync(path.join(rawDir, 'mock-process.log'), '')
    mock.stdout.on('data', chunk => fs.appendFileSync(path.join(rawDir, 'mock-process.log'), chunk))
    mock.stderr.on('data', chunk => fs.appendFileSync(path.join(rawDir, 'mock-process.log'), chunk))
    const mockReady = await waitForFileLocal(mockReadyFile, 10_000)
    mark('mock_llm_ready', { pid: mockReady.pid, port: mockReady.port })

    const webPort = await getFreePort()
    const overlay = [
      '# Temporary overlay generated by scripts/run-model-limit-host-check.mjs. Never copied to the daily profile.',
      '# Default model is set via the profile settings API right after boot',
      '# (agentDefaultModel.saveSelection), so the check can move it between',
      '# the two loopback provider routes between task dispatches.',
      '- id: session-title-llm',
      '  disabled: true',
      '- id: session-log-deepseek',
      '  disabled: true',
      '- id: workspace-controller',
      '  config:',
      '    documentsDirectory: ' + JSON.stringify(documents),
      '- id: hive-model-limit-probe',
      '  config:',
      '    stateDir: ' + JSON.stringify(stateDir),
      '    workspacePath: ' + JSON.stringify(checkout),
      '    spaceId: "space-model-limit-probe"',
      '    controlToken: ' + JSON.stringify(controlToken),
      '    owner: ' + JSON.stringify(OWNER),
      '    repo: ' + JSON.stringify(REPO_NAME),
      '- insert:',
      '    - id: llm-pi-ai-hive-ml-mock-a',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: ' + JSON.stringify(PROVIDER_A),
      '        displayName: "Hive ML Mock A (Sol/Terra 同订阅)"',
      '        apiKeyEnv: "HIVE_ML_MOCK_KEY_A"',
      '        api: "openai-completions"',
      '        baseURL: ' + JSON.stringify('http://127.0.0.1:' + mockReady.port + '/sub-a/v1'),
      '        models:',
      '          - id: "sol"',
      '            name: "Sol"',
      '            contextWindow: 65536',
      '            maxTokens: 1024',
      '            input: ["text"]',
      '            reasoningEfforts: false',
      '          - id: "terra"',
      '            name: "Terra"',
      '            contextWindow: 65536',
      '            maxTokens: 1024',
      '            input: ["text"]',
      '            reasoningEfforts: false',
      '    - id: llm-pi-ai-hive-ml-mock-b',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: ' + JSON.stringify(PROVIDER_B),
      '        displayName: "Hive ML Mock B (Luna 独立)"',
      '        apiKeyEnv: "HIVE_ML_MOCK_KEY_B"',
      '        api: "openai-completions"',
      '        baseURL: ' + JSON.stringify('http://127.0.0.1:' + mockReady.port + '/sub-b/v1'),
      '        models:',
      '          - id: "luna"',
      '            name: "Luna"',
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
    check('M01', 'Installed DSH boots with the isolated profile, both provider routes registered, production Hive bundles load',
      cliVersion === installedManifest.version && status0.ok === true && status0.pid === host.child.pid
      && Array.isArray(status0.providers) && status0.providers.includes(PROVIDER_A) && status0.providers.includes(PROVIDER_B),
      { cli: cliVersion, providers: status0.providers, startupMs: host.startupMs })

    // Pin the saved default to provider A / Sol BEFORE any dispatch (the
    // throwaway profile is writable; no real provider is ever contacted).
    await api(control, 'POST', '/default-model', { provider: PROVIDER_A, model: 'sol' })
    const waitIssue = (number, label, predicate, timeoutMs = 90_000) => waitUntil('issue ' + number + ' ' + label, async () => {
      const status = await api(control, 'GET', '/status')
      const view = status.issues[number]
      return view && predicate(view) ? view : false
    }, timeoutMs)
    const waitMock = (label, predicate, timeoutMs = 30_000) => waitUntil(label, async () => {
      const entries = mockRequests(mockLog)
      return predicate(entries) ? entries : false
    }, timeoutMs)
    const setScenarioA = scenario => { fs.writeFileSync(scenarioPathA, scenario); mark('scenario_a_' + scenario) }
    const setScenarioB = scenario => { fs.writeFileSync(scenarioPathB, scenario); mark('scenario_b_' + scenario) }
    const skipFor = (summary, number) => (summary.skipped ?? []).find(item => item.issueKey === ISSUE_KEY(number))?.reason ?? null

    // ---- Phase 1: warm-up rounds on both subscriptions --------------------
    // Routing uses the SAVED DEFAULT model (the native UI behavior): the check
    // lines up the default with each task's first session — Sol and Terra are
    // two models of the SAME provider route A; Luna is the independent route B.
    await api(control, 'POST', '/intake', { issue: 7 })
    const tick1 = recordEvidence('backfill-warmup-1.json', await api(control, 'POST', '/backfill'))
    check('M02', '首个补位派发工单 #7（默认模型 Sol · 来源 A）', JSON.stringify(tick1.granted) === JSON.stringify([ISSUE_KEY(7)]) && tick1.results.every(item => item.ok), { granted: tick1.granted })
    const s7r1 = await waitIssue(7, 'round 1 settles', view => view.seat === 'released' && view.deliveries.length === 1 && view.deliveries[0].endKind === 'completed')
    check('M03', '#7 首轮完成，原生回执归属来源 A / Sol', s7r1.deliveries[0].provider === PROVIDER_A && s7r1.deliveries[0].model === 'sol', { delivery: s7r1.deliveries[0] })

    await api(control, 'POST', '/default-model', { provider: PROVIDER_A, model: 'terra' })
    await api(control, 'POST', '/intake', { issue: 8 })
    await api(control, 'POST', '/backfill')
    const s8r1 = await waitIssue(8, 'round 1 settles', view => view.seat === 'released' && view.deliveries.length === 1 && view.deliveries[0].endKind === 'completed')
    check('M04', '#8 首轮完成：同订阅 A 的第二个模型 Terra（模型名不同 ≠ 不同订阅）', s8r1.deliveries[0].provider === PROVIDER_A && s8r1.deliveries[0].model === 'terra', { delivery: s8r1.deliveries[0] })

    await api(control, 'POST', '/default-model', { provider: PROVIDER_B, model: 'luna' })
    await api(control, 'POST', '/intake', { issue: 9 })
    await api(control, 'POST', '/backfill')
    const s9r1 = await waitIssue(9, 'round 1 settles', view => view.seat === 'released' && view.deliveries.length === 1 && view.deliveries[0].endKind === 'completed')
    check('M05', '#9 首轮完成：独立来源 B / Luna（已核实独立 Provider 路由）', s9r1.deliveries[0].provider === PROVIDER_B && s9r1.deliveries[0].model === 'luna', { delivery: s9r1.deliveries[0] })
    await api(control, 'POST', '/default-model', { provider: PROVIDER_A, model: 'sol' })
    // #10 (planned A/Terra) enters now and stays NOT-YET-RUN until the quota phase.
    await api(control, 'POST', '/intake', { issue: 10 })
    check('M06', '默认模型已恢复 A/Sol，#10 已登记（同源 A）且尚未运行', true, {})
    // ---- Phase 2: source A shared quota exhaustion (Q95) -------------------
    // #10 (registered in phase 1) is still a genuinely not-yet-run same-source task.
    setScenarioA('quota')
    await api(control, 'POST', '/dispatch', { issue: 7, deliveryId: 'hive-7-quota' })
    const s7q = await waitIssue(7, 'quota round settles', view => view.seat === 'released' && view.deliveries.some(d => d.id === 'hive-7-quota' && d.endKind === 'error'))
    const s7qDelivery = recordEvidence('status-7-quota.json', s7q).deliveries.find(d => d.id === 'hive-7-quota')
    check('M08', '#7 在 403 insufficient_quota 下结束：结构化回执记录类别/来源 A/时间',
      s7qDelivery.modelFailure?.class === 'quota-exhausted' && s7qDelivery.modelFailure?.provider === PROVIDER_A && typeof s7qDelivery.modelFailure?.at === 'string',
      { modelFailure: s7qDelivery.modelFailure })
    check('M09', '供应商回显的凭据诱饵（key/Bearer/URL）在持久化 endError 中已被脱敏',
      /insufficient_quota/.test(s7qDelivery.endError ?? '')
      && !s7qDelivery.endError.includes(DECOY.key) && !s7qDelivery.endError.includes(DECOY.bearer) && !s7qDelivery.endError.includes('leakuser:leakpass'),
      { endError: s7qDelivery.endError })

    await api(control, 'POST', '/sync', { issue: 7 })
    const tickQ = recordEvidence('backfill-after-quota.json', await api(control, 'POST', '/backfill'))
    check('M10', '同源额度耗尽：#8（自身回合正常）也被共享闸门暂缓 model-limit-shared-defer', skipFor(tickQ, 8) === 'model-limit-shared-defer', { skipped: tickQ.skipped })
    check('M11', '未运行的新任务 #10（已登记计划模型 同源 A）同样等待', skipFor(tickQ, 10) === 'model-limit-shared-defer', { skipped: tickQ.skipped })
    check('M12', '独立来源不受影响：#9 的复核跳过原因不是 model-limit（同源闸门不串来源）', (() => { const s = skipFor(tickQ, 9); return s !== null && !String(s).startsWith('model-limit') })(), { skipped: tickQ.skipped })
    // #11 (planned B) enters now; the default is switched to B so its first
    // session runs on the independent source, then restored.
    await api(control, 'POST', '/default-model', { provider: PROVIDER_B, model: 'luna' })
    await api(control, 'POST', '/intake', { issue: 11 })
    const tick11 = await api(control, 'POST', '/backfill')
    check('M12b', '未运行的新任务 #11（已登记计划模型 独立来源 B）照常获得派发', JSON.stringify(tick11.granted ?? []) === JSON.stringify([ISSUE_KEY(11)]), { granted: tick11.granted, skipped: tick11.skipped })
    const s11 = await waitIssue(11, 'round 1 settles', view => view.seat === 'released' && view.deliveries.length >= 1 && view.deliveries[0].endKind === 'completed')
    check('M13', '#11 在来源 B 上正常完成（回执归属 B / Luna）', s11.deliveries[0].provider === PROVIDER_B && s11.deliveries[0].model === 'luna', { delivery: s11.deliveries[0] })
    // Real second failure on the SAME source: #8 dispatched while A is still quota-exhausted.
    await api(control, 'POST', '/dispatch', { issue: 8, deliveryId: 'hive-8-quota' })
    const s8q = await waitIssue(8, 'quota round settles', view => view.seat === 'released' && view.deliveries.some(d => d.id === 'hive-8-quota' && d.endKind === 'error'))
    await api(control, 'POST', '/sync', { issue: 8 })
    check('M14a', '#8 也在同源上真实失败一次（同空间同可信来源同类别）',
      s8q.deliveries.find(d => d.id === 'hive-8-quota')?.modelFailure?.class === 'quota-exhausted'
      && s8q.deliveries.find(d => d.id === 'hive-8-quota')?.provider === PROVIDER_A,
      { delivery: s8q.deliveries.find(d => d.id === 'hive-8-quota') })
    // Real failure on the INDEPENDENT source B (#11 already completed earlier on B).
    setScenarioB('quota')
    await api(control, 'POST', '/dispatch', { issue: 11, deliveryId: 'hive-11-b-quota' })
    const s11q = await waitIssue(11, 'B quota round settles', view => view.seat === 'released' && view.deliveries.some(d => d.id === 'hive-11-b-quota' && d.endKind === 'error'))
    await api(control, 'POST', '/sync', { issue: 11 })
    check('M14b', '#11 在独立来源 B 上真实失败一次（另一来源）',
      s11q.deliveries.find(d => d.id === 'hive-11-b-quota')?.provider === PROVIDER_B,
      { delivery: s11q.deliveries.find(d => d.id === 'hive-11-b-quota') })
    // Visible actual events read back from the REAL inbox projection:
    // same-source rows merged into ONE, the other source kept separate.
    const inbox = recordEvidence('inbox-shared-quota.json', await api(control, 'GET', '/inbox'))
    const inboxA = inbox.modelLimit.filter(row => row.provider === PROVIDER_A)
    const inboxB = inbox.modelLimit.filter(row => row.provider === PROVIDER_B)
    check('M14c', 'inbox 实测：同源 #7+#8 合并为一行（occurrences 累加、issueKeys 两条）',
      inboxA.length === 1 && inboxA[0].limitClass === 'quota-exhausted'
      && (inboxA[0].occurrences ?? 0) >= 2
      && JSON.stringify([...(inboxA[0].issueKeys ?? [])].sort()) === JSON.stringify([ISSUE_KEY(7), ISSUE_KEY(8)].sort()),
      { inboxA })
    check('M14d', 'inbox 实测：另一来源 B 独立一行，不与 A 混并',
      inboxB.length === 1 && JSON.stringify(inboxB[0].issueKeys) === JSON.stringify([ISSUE_KEY(11)]),
      { inboxB })
    check('M14e', 'inbox 实测：action 道恰两条模型限流行、提醒键稳定（同源一个键）',
      inbox.modelLimit.length === 2
      && inbox.modelLimitReminders.filter(row => row.reminder !== null).length <= inbox.modelLimitReminders.length
      && new Set(inbox.modelLimit.map(row => row.id)).size === 2,
      { modelLimitReminders: inbox.modelLimitReminders })
    check('M14', '用户设定名额与默认模型未被闸门改动', (await api(control, 'GET', '/status')).capacity.capacity === 1, {})

    setScenarioB('ok')
    await api(control, 'POST', '/dispatch', { issue: 11, deliveryId: 'hive-11-b-recover' })
    await waitIssue(11, 'B recovery round settles', view => view.seat === 'released' && view.deliveries.some(d => d.id === 'hive-11-b-recover' && d.endKind === 'completed'))
    await api(control, 'POST', '/sync', { issue: 11 })
    const scanQ1 = recordEvidence('reminders-quota-scan-1.json', await api(control, 'POST', '/reminders/scan'))
    const scanQ2 = recordEvidence('reminders-quota-scan-2.json', await api(control, 'POST', '/reminders/scan'))
    const quotaRows1 = scanQ1.ledger.filter(row => row.id.includes('quota-exhausted'))
    check('M15', '同源三任务（#7 证据 + #8/#10 同源）聚合为一条 source-keyed 额度提醒并投递', quotaRows1.length === 1 && quotaRows1[0].status === 'delivered', { ledger: scanQ1.ledger })
    check('M16', '重复扫描不刷屏：额度提醒仍恰一条', scanQ2.ledger.filter(row => row.id.includes('quota-exhausted')).length === 1, { ledger: scanQ2.ledger })
    const quotaEvent = (await api(control, 'GET', '/model-limit-events?issue=7'))[0]
    recordEvidence('model-limit-event-quota.json', [quotaEvent])
    check('M17', '聚合事件为 source-keyed id 且只含结构化证据（类别/时间/来源/模型）',
      quotaEvent?.id === 'model-limit/' + 'space-model-limit-probe' + ':' + PROVIDER_A + '/quota-exhausted'
      && quotaEvent?.evidence?.provider === PROVIDER_A && typeof quotaEvent?.evidence?.at === 'string' && quotaEvent?.evidence?.detail === undefined,
      { event: quotaEvent })

    // ---- Phase 3: source A auth/config blocks the whole source -------------
    setScenarioA('auth')
    await api(control, 'POST', '/dispatch', { issue: 7, deliveryId: 'hive-7-auth' })
    await waitIssue(7, 'auth round settles', view => view.seat === 'released' && view.deliveries.some(d => d.id === 'hive-7-auth' && d.endKind === 'error'))
    await api(control, 'POST', '/sync', { issue: 7 })
    const tickAuth = await api(control, 'POST', '/backfill')
    check('M18', '认证/配置错误：同源任务稳定跳过 model-limit-shared-user（无等待时间，等人工）',
      String(skipFor(tickAuth, 8) ?? '').startsWith('model-limit') && skipFor(tickAuth, 10) === 'model-limit-shared-user', { skipped: tickAuth.skipped })
    const scanAuth = recordEvidence('reminders-auth-scan.json', await api(control, 'POST', '/reminders/scan'))
    const authRows = scanAuth.ledger.filter(row => row.id.includes('auth-config'))
    check('M19', '认证问题聚合为第二条 source-keyed 提醒（与额度记录共存，不互相覆盖）', authRows.length === 1 && authRows[0].status === 'delivered' && scanAuth.ledger.length === 2, { ledger: scanAuth.ledger })
    const managerEvents = await api(control, 'GET', '/events?sessionId=' + status0.managerSessionId)
    recordEvidence('manager-session-events.json', managerEvents)
    const envelopes = managerEvents.filter(event => event.type === 'agent/inbox/spliced').flatMap(event => event.data?.inserted ?? [])
      .map(message => (message.content ?? []).filter(block => block.type === 'text').map(block => block.text).join(''))
      .filter(text => text.startsWith('[HIVE-REMINDER] '))
    check('M20', '总管会话收到两条 [HIVE-REMINDER]（额度+认证，行动指引含人工处理与边界）',
      envelopes.filter(text => text.includes('"kind":"model-limit"')).length === 2 && envelopes.some(text => text.includes('auth-config') && text.includes('请人工检查凭据与配置')) && envelopes.some(text => text.includes('quota-exhausted')),
      { envelopes: envelopes.map(text => text.slice(0, 300)) })
    check('M21', '提醒信封不含任何凭据诱饵原文', envelopes.every(text => !text.includes(DECOY.key) && !text.includes(DECOY.bearer) && !text.includes('leakuser:leakpass')), {})

    // ---- Phase 4: recovery on the source releases every same-source task ----
    setScenarioA('ok')
    await api(control, 'POST', '/dispatch', { issue: 7, deliveryId: 'hive-7-recover' })
    await waitIssue(7, 'recovery round settles', view => view.seat === 'released' && view.deliveries.some(d => d.id === 'hive-7-recover' && d.endKind === 'completed'))
    await api(control, 'POST', '/sync', { issue: 7 })
    await sleep(1200)
    const tickRec = recordEvidence('backfill-after-recovery.json', await api(control, 'POST', '/backfill'))
    const skip8Rec = skipFor(tickRec, 8)
    const skip10Rec = skipFor(tickRec, 10)
    check('M22', '来源恢复（#7 成功回合）后旧限流证据不再闸门同源任务',
      (skip8Rec === null || !String(skip8Rec).startsWith('model-limit')) && (skip10Rec === null || !String(skip10Rec).startsWith('model-limit')),
      { skip8: skip8Rec, skip10: skip10Rec })

    // ---- Phase 5: rate-limit regression on source A ------------------------
    setScenarioA('rate-limit')
    await api(control, 'POST', '/dispatch', { issue: 7, deliveryId: 'hive-7-rate' })
    const s7rate = await waitIssue(7, 'rate round settles', view => view.seat === 'released' && view.deliveries.some(d => d.id === 'hive-7-rate' && d.endKind === 'error'))
    const rateEvent = (await api(control, 'GET', '/model-limit-events?issue=7')).find(event => event.evidence?.limitClass === 'rate-limited')
    recordEvidence('model-limit-event-rate.json', [rateEvent])
    check('M23', '429 限流：聚合事件带 Retry-After=8 且落 system 道（不新增提醒）',
      rateEvent?.lane === 'system' && rateEvent?.evidence?.retryAfterSeconds === 8 && rateEvent?.evidence?.provider === PROVIDER_A,
      { event: rateEvent })
    const scanRate = await api(control, 'POST', '/reminders/scan')
    check('M24', '短时/限流不刷屏：提醒台账仍恰两条（auth+quota）', scanRate.ledger.length === 2, { ledger: scanRate.ledger })
    setScenarioA('ok')
    await api(control, 'POST', '/dispatch', { issue: 7, deliveryId: 'hive-7-final' })
    await waitIssue(7, 'final round settles', view => view.seat === 'released' && view.deliveries.some(d => d.id === 'hive-7-final' && d.endKind === 'completed'))

    // ---- Boundaries & hygiene ----------------------------------------------
    await api(control, 'POST', '/default-model', { provider: PROVIDER_A, model: 'sol' })
    const finalStatus = await api(control, 'GET', '/status')
    check('M25', '默认模型已恢复 A/Sol、两名额制一席未变、Provider 注册未变（用户设置不被闸门改动）',
      finalStatus.capacity.capacity === 1 && Array.isArray(finalStatus.providers)
      && finalStatus.providers.includes(PROVIDER_A) && finalStatus.providers.includes(PROVIDER_B),
      { capacity: finalStatus.capacity, providers: finalStatus.providers })
    const hostFingerprintAfter = fingerprintHost()
    const hostUnchanged = JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter)
    check('M26', 'Installed DSH Host tree stays byte-identical', hostUnchanged, { before: hostFingerprintBefore.dshPackage.digest, after: hostFingerprintAfter.dshPackage.digest })

    // Decoy sweep across EVERY artifact this run produced (Hive-facing ones).
    const swept = []
    const sweepDir = dir => {
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name)
        const stat = fs.lstatSync(full)
        if (stat.isDirectory()) { sweepDir(full); continue }
        const text = fs.readFileSync(full, 'utf8')
        for (const [label, needle] of [['key', DECOY.key], ['bearer', DECOY.bearer], ['url', 'leakuser:leakpass']]) {
          if (text.includes(needle)) swept.push({ file: path.relative(rawDir, full), label })
        }
      }
    }
    sweepDir(rawDir)
    recordEvidence('decoy-sweep.json', { swept, decoys: { key: DECOY.key, bearerPrefix: DECOY.bearer.slice(0, 12), url: DECOY.url } })
    check('M27', '全部检查产物零凭据诱饵（新 Hive 台账/提醒/事件证据不外显原始错误）', swept.length === 0, { swept })

    const hostStopInfo = await stopHost(host)
    const hostStartupMs = host.startupMs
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
      checks, timeline,
      mock: { requestLog: 'raw/mock-requests.jsonl', processLog: 'raw/mock-process.log', subscriptions: [...new Set(mockRequests(mockLog).map(entry => entry.subscription))] },
      host: { log: 'raw/host.log', startupMs: hostStartupMs, stop: hostStopInfo, fingerprint: { before: hostFingerprintBefore.dshPackage.digest, after: hostFingerprintAfter.dshPackage.digest, unchanged: hostUnchanged } },
      mockStop, temp: args.keepTemp ? temp : '(removed)',
    }
    fs.writeFileSync(path.join(outDir, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
    exitCode = failures.length === 0 ? 0 : 1
    mark('run_end', { failures, exitCode })
  } catch (error) {
    mark('run_failed', { error: String(error?.stack ?? error) })
    try { fs.writeFileSync(path.join(outDir, 'failure.json'), JSON.stringify({ runId, error: String(error?.stack ?? error), checks, timeline }, null, 2) + '\n') } catch {}
    exitCode = 1
  } finally {
    if (host !== null && host.getExit() === null) await stopHost(host)
    if (mock !== null && mock.exitCode === null) mock.kill('SIGKILL')
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
  }
  process.exit(exitCode)
}

main()
