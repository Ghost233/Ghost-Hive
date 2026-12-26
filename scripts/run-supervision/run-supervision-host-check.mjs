#!/usr/bin/env node
// End-to-end isolated check for Ghost Hive #198 (handoff omission supervision).
// Starts the installed DSH Host with a throwaway DSH_HOME/profile/checkout.
// Only the model route is a loopback stub; executor work/wait inputs arrive via
// the probe control plane (a real git commit and the production wait register).
// Real DSH sessions/turns, capacity service and supervision reconcile are exercised.
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const PROBE_DIR = path.join(REPO, 'scripts/run-supervision/probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = process.env.PROBE_NODE ?? path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PROFILE = 'hive-supervision-probe'
const OWNER = 'acme-org'
const REPO_NAME = 'service'
const REPO_KEY = 'github.com/' + OWNER + '/' + REPO_NAME
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
function parseArgs(argv) {
  const result = { out: path.join('/tmp', 'ghost-hive-supervision-host-evidence'), keepTemp: false }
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
  const dshPackage = hashTree(INSTALL_DIR)
  const resourcesManifest = path.join(RESOURCES, 'package.json')
  return { dshPackage, resourcesManifest: { file: resourcesManifest, sha256: sha256File(resourcesManifest) } }
}
function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)) })
  })
}
async function waitUntil(label, check, timeoutMs = 30_000, intervalMs = 200) {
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
  if (!response.ok) { const error = new Error('control ' + method + ' ' + pathname + ' -> ' + response.status + ': ' + text.slice(0, 1200)); error.body = parsed; throw error }
  return parsed
}
async function execChecked(file, args, options) {
  try { const { stdout, stderr } = await execFileAsync(file, args, { maxBuffer: 32 * 1024 * 1024, timeout: 120_000, ...options }); return { stdout, stderr, code: 0 } }
  catch (error) { return { stdout: error.stdout ?? '', stderr: error.stderr ?? '', code: error.code ?? 1 } }
}
async function git(cwd, args) { return execFileAsync('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024 }) }
async function initFixture(root) {
  const checkout = path.join(root, 'checkout')
  fs.mkdirSync(checkout)
  await git(checkout, ['init', '-b', 'main'])
  await git(checkout, ['config', 'user.email', 'hive@example.test'])
  await git(checkout, ['config', 'user.name', 'Hive Test'])
  fs.writeFileSync(path.join(checkout, '.gitignore'), '.worktree/\n')
  fs.writeFileSync(path.join(checkout, 'README.md'), '# supervision fixture\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'initial'])
  await git(checkout, ['checkout', '-b', 'dev'])
  fs.writeFileSync(path.join(checkout, 'dev.txt'), 'dev base\n')
  await git(checkout, ['add', '.'])
  await git(checkout, ['commit', '-m', 'dev base'])
  await git(checkout, ['remote', 'add', 'origin', 'https://' + REPO_KEY + '.git'])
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
    if (url === null) { const match = stdout.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/?\?token=\S+)/); if (match !== null) url = match[1].trim() }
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
    'if (args[0] === ' + JSON.stringify('issue') + ' && args[1] === ' + JSON.stringify('view') + ' && args[3] === ' + JSON.stringify('--repo') + ' && args[4] === ' + JSON.stringify(REPO_KEY) + ' && (args[2] === ' + JSON.stringify('7') + ' || args[2] === ' + JSON.stringify('8') + ')) {',
    '  const n = Number(args[2])',
    '  process.stdout.write(JSON.stringify({ number: n, title: ' + JSON.stringify('#198 supervision acceptance #') + ' + n, body: ' + JSON.stringify(issueBody) + ', state: ' + JSON.stringify('OPEN') + ', labels: [], url: ' + JSON.stringify('https://' + REPO_KEY + '/issues/') + ' + n, author: { login: ' + JSON.stringify('ghost233') + ' }, updatedAt: ' + JSON.stringify('2026-12-21T10:00:00Z') + ' }))',
    '  process.exit(0)',
    '}',
    'if (args.join(' + JSON.stringify(' ') + ') === ' + JSON.stringify('api --hostname github.com user --jq .login') + ') { process.stdout.write(' + JSON.stringify('alice\n') + '); process.exit(0) }',
    'process.stderr.write(' + JSON.stringify('unexpected gh args: ') + ' + args.join(' + JSON.stringify(' ') + ')); process.exit(3)',
  ]
  fs.writeFileSync(path.join(binDir, 'gh'), lines.join('\n'), { mode: 0o700 })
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
  if (args.help) { process.stdout.write('Usage: node scripts/run-supervision/run-supervision-host-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  const outDir = args.out
  const rawDir = path.join(outDir, 'raw')
  fs.rmSync(rawDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })
  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = path.join('/tmp', 'ghost-hive-supervision-check-' + runId)
  if (!temp.startsWith('/tmp/ghost-hive-supervision-check-')) throw new Error('unexpected temp path ' + temp)
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const workspace = path.join(temp, 'workspace')
  const documents = path.join(temp, 'documents')
  const stateDir = path.join(temp, 'probe-state')
  const binDir = path.join(temp, 'bin')
  const profileDir = path.join(dshHome, 'profiles/' + PROFILE)
  const overlayPath = path.join(temp, 'probe.overlay.yml')
  const controlPath = path.join(stateDir, 'control.json')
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
  const mockKey = 'supervision-probe-' + crypto.randomBytes(12).toString('hex')
  const controlToken = crypto.randomBytes(24).toString('hex')
  writeGhShim(binDir, ghLog)
  const hostEnv = {
    PATH: binDir + ':' + (process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'),
    HOME: userHome, TMPDIR: '/tmp', LANG: process.env.LANG ?? 'en_US.UTF-8',
    DSH_HOME: dshHome, DSH_PROFILE: PROFILE, DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: INSTALL_DIR, DSH_NODE_EXECUTABLE: NODE,
    GH_CONFIG_DIR: path.join(temp, 'gh-config', 'alice'),
    HIVE_SUPERVISION_MOCK_KEY: mockKey, DSH_TELEMETRY_MODE: 'DISABLED',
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
    manifest.dependencies['@local/hive-supervision-probe'] = 'file:' + PROBE_DIR
    for (const bundle of ['@local/dsh-ghost-hive', '@local/hive-supervision-probe']) if (!manifest.dsh.profile.bundles.includes(bundle)) manifest.dsh.profile.bundles.push(bundle)
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    fs.symlinkSync(PLUGIN_DIR, path.join(profileDir, 'node_modules/@local/dsh-ghost-hive'), 'dir')
    fs.symlinkSync(PROBE_DIR, path.join(profileDir, 'node_modules/@local/hive-supervision-probe'), 'dir')
    const checkout = await initFixture(workspace)
    mark('fixture_ready', { checkout })
    const mockReadyFile = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/run-supervision/mock-supervision-llm.mjs'), '--port', '0', '--ready-file', mockReadyFile, '--log', mockLog], {
      cwd: REPO, env: { PATH: hostEnv.PATH, HOME: userHome, HIVE_SUPERVISION_MOCK_KEY: mockKey }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    fs.writeFileSync(path.join(rawDir, 'mock-process.log'), '')
    mock.stdout.on('data', chunk => fs.appendFileSync(path.join(rawDir, 'mock-process.log'), chunk))
    mock.stderr.on('data', chunk => fs.appendFileSync(path.join(rawDir, 'mock-process.log'), chunk))
    const mockReady = await waitForFileLocal(mockReadyFile, 10_000)
    mark('mock_llm_ready', { pid: mockReady.pid, port: mockReady.port })
    const webPort = await getFreePort()
    const overlay = [
      '# Temporary overlay generated by scripts/run-supervision/run-supervision-host-check.mjs.',
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-supervision-mock"',
      '    model: "mock-resume"',
      '- id: session-title-llm',
      '  disabled: true',
      '- id: session-log-deepseek',
      '  disabled: true',
      '- id: workspace-controller',
      '  config:',
      '    documentsDirectory: ' + JSON.stringify(documents),
      '- id: hive-supervision-probe',
      '  config:',
      '    stateDir: ' + JSON.stringify(stateDir),
      '    workspacePath: ' + JSON.stringify(checkout),
      '    spaceId: "space-supervision-probe"',
      '    controlToken: ' + JSON.stringify(controlToken),
      '    owner: ' + JSON.stringify(OWNER),
      '    repo: ' + JSON.stringify(REPO_NAME),
      '- insert:',
      '    - id: llm-pi-ai-hive-supervision-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-supervision-mock"',
      '        displayName: "Hive Supervision Mock"',
      '        apiKeyEnv: "HIVE_SUPERVISION_MOCK_KEY"',
      '        api: "openai-completions"',
      '        baseURL: ' + JSON.stringify('http://127.0.0.1:' + mockReady.port + '/v1'),
      '        models:',
      '          - id: "mock-resume"',
      '            name: "Mock Resume"',
      '            contextWindow: 65536',
      '            maxTokens: 1024',
      '            input: ["text"]',
      '            reasoningEfforts: false',
      '',
    ].join('\n')
    fs.writeFileSync(overlayPath, overlay, { mode: 0o600 })
    host = await startHost({ workspace: checkout, overlayPath, webPort, hostEnv, rawDir, controlPath })
    const control = host.control
    const statusOf = n => api(control, 'GET', '/status?number=' + n)
    const waitMock = (label, predicate, timeoutMs = 30_000) => waitUntil(label, async () => {
      const entries = mockRequests(mockLog)
      return predicate(entries) ? entries : false
    }, timeoutMs)
    const requestsOf = () => mockRequests(mockLog)
    let requests = []
    const status0 = await statusOf(7)
    recordEvidence('probe-status-initial.json', status0)
    check('S01', 'Installed DSH boots with isolated profile and real Hive capacity + supervision services',
      cliVersion === installedManifest.version && status0.ok === true && status0.pid === host.child.pid && status0.supervisionReady === true && status0.log.some(entry => entry.kind === 'assemble'),
      { cli: cliVersion, installedManifest: installedManifest.version, node: nodeVersion, pid: status0.pid, startupMs: host.startupMs, summaryKeys: Object.keys(status0.supervisionSummary ?? {}) })
    mark('host_ready')
    // ---- Scenario 1: #7 completed round only announces next step -> recall -> real commit -> regular resume.
    const backfill1 = await api(control, 'POST', '/backfill')
    recordEvidence('backfill-1.json', backfill1)
    check('S02', 'Capacity=1 backfill grants exactly one ready task (#7) with all tick results ok',
      backfill1.granted?.length === 1 && Array.isArray(backfill1.results) && backfill1.results.every(item => item.ok) && backfill1.results.some(item => String(item.deliveryId ?? '').includes('-7-1')),
      { granted: backfill1.granted, results: backfill1.results.map(item => ({ ok: item.ok, deliveryId: item.deliveryId })) })
    const settled1 = await waitUntil('issue #7 first dispatch round settles completed', async () => {
      const s = await statusOf(7)
      const last = s.deliveries.at(-1)
      return s.sessionId && s.deliveries.length === 1 && last?.status === 'observed' && last?.endKind === 'completed' && s.seat === 'released' && s.headCommit && s.headCommit === s.baseCommit ? s : false
    }, 60_000)
    recordEvidence('status-7-round-1.json', settled1)
    const session7 = settled1.sessionId
    check('S03', '#7 first round ends completed, releases its seat, has no new commit, no resume/recal metadata',
      settled1.seat === 'released' && settled1.headCommit === settled1.baseCommit && settled1.resume === null && settled1.handoffRecall === null,
      { sessionId: session7, base: settled1.baseCommit, head: settled1.headCommit, deliveries: settled1.deliveries })
    requests = await waitMock('capacity auto-backfills #8 when #7 settles', entries => entries.some(entry => entry.scenario === 'dispatch-round' && entry.lastUserText.includes('#7')) && entries.some(entry => entry.scenario === 'dispatch-round' && entry.lastUserText.includes('#8')), 30_000)
    check('S04', 'Before supervision scans, capacity auto-backfills #8 after #7 settles; only dispatch prompts, no HIVE-RECALL or HIVE-RESUME',
      requests.filter(entry => ['recall-work', 'resume-round', 'recall-wait'].includes(entry.scenario)).length === 0 && requests.filter(entry => entry.scenario === 'dispatch-round').length === 2,
      { scenarios: requests.map(entry => entry.scenario) })
    const scan7 = await api(control, 'POST', '/scan')
    recordEvidence('scan-7-request-recall.json', scan7)
    const recall7Requested = Array.isArray(scan7.recalls) && scan7.recalls.some(item => item.issueKey === REPO_KEY + '#7' && item.action === 'requested' && item.deliveryId === 'hive-recall-7-1' && item.targetSessionId === session7)
    requests = await waitMock('HIVE-RECALL #7 logged', entries => entries.some(entry => entry.scenario === 'recall-work' && entry.lastUserText.includes('#7') && entry.lastUserText.includes('hive-recall-7-1')), 30_000)
    const recallReq7 = requests.find(entry => entry.scenario === 'recall-work' && entry.lastUserText.includes('#7'))
    const recall7 = await statusOf(7)
    recordEvidence('status-7-recall-held.json', recall7)
    const recallDelivery7 = recall7.deliveries.find(delivery => delivery.id === 'hive-recall-7-1')
    check('S05', 'Supervision scan requeues #7 and recalls the ORIGINAL session with a fresh held seat',
      recall7Requested && recallReq7 && recall7.sessionId === session7 && (recallDelivery7?.status === 'accepted' || recallDelivery7?.status === 'observed') && recall7.seat === 'held' && recall7.rows.every(row => row.sessionId === session7),
      { recall7Requested, sessionBefore: session7, sessionAfter: recall7.sessionId, seat: recall7.seat, recall: recallDelivery7, scanRecalls: scan7.recalls })
    const status8Initial = await statusOf(8)
    const session8 = status8Initial.sessionId
    recordEvidence('status-8-initial-auto-settled.json', status8Initial)
    check('S06', 'Recall prompt carries scene, worktree/branch/executor and continue-or-register-wait instructions',
      Boolean(recallReq7) && recallReq7.lastUserText.includes('[HIVE-RECALL') && recallReq7.lastUserText.includes('issue=' + REPO_KEY + '#7') && recallReq7.lastUserText.includes('recall=hive-recall-7-1') && recallReq7.lastUserText.includes('worktree=') && recallReq7.lastUserText.includes('branch=') && recallReq7.lastUserText.includes('executor=') && recallReq7.lastUserText.includes('继续实际工作') && recallReq7.lastUserText.includes('hive_register_wait'),
      { lastUserText: recallReq7?.lastUserText?.slice(0, 1600) })
    const commit7 = await api(control, 'POST', '/commit?number=7', { message: 'feat: recalled executor core implementation' })
    recordEvidence('commit-7.json', commit7)
    check('S07', 'Explicit executor work endpoint creates a real commit in the #7 worktree', typeof commit7.head === 'string' && commit7.head !== settled1.baseCommit, commit7)
    const settled7Resume = await waitUntil('regular hive-resume-7-1 reaches and settles on original session', async () => {
      const s = await statusOf(7)
      const d = s.deliveries.find(delivery => delivery.id === 'hive-resume-7-1')
      return d && d.status === 'observed' && d.endKind === 'completed' && s.seat === 'released' && s.resume?.deliveryId === 'hive-resume-7-1' ? s : false
    }, 60_000)
    recordEvidence('status-7-regular-resume-settled.json', settled7Resume)
    requests = await waitMock('regular resume #7 logged', entries => entries.some(entry => entry.scenario === 'resume-round' && entry.lastUserText.includes('#7') && entry.lastUserText.includes('hive-resume-7-1')), 30_000)
    const resumeReq7 = requests.find(entry => entry.scenario === 'resume-round' && entry.lastUserText.includes('#7'))
    check('S08', 'Real work after recall becomes the normal hive-resume-7-1 round on the SAME session; marker resolves progress-resumed',
      settled7Resume.sessionId === session7 && settled7Resume.headCommit === commit7.head && settled7Resume.handoffRecall?.status === 'resolved' && settled7Resume.handoffRecall?.resolvedReason === 'progress-resumed' && settled7Resume.handoffRecall?.attempts === 1 && settled7Resume.resume?.deliveryId === 'hive-resume-7-1' && settled7Resume.resume?.headCommit === commit7.head,
      { sessionBefore: session7, sessionAfter: settled7Resume.sessionId, head: settled7Resume.headCommit, marker: settled7Resume.handoffRecall, resume: settled7Resume.resume, deliveries: settled7Resume.deliveries })
    check('S09', 'Regular resume prompt uses HIVE-RESUME key and recall was sent exactly once',
      Boolean(resumeReq7) && resumeReq7.lastUserText.includes('[HIVE-RESUME issue=' + REPO_KEY + '#7 resume=hive-resume-7-1') && requests.filter(entry => entry.scenario === 'recall-work').length === 1 && requests.filter(entry => entry.scenario === 'resume-round' && entry.lastUserText.includes('#7')).length === 1,
      { lastUserText: resumeReq7?.lastUserText?.slice(0, 1000), recall7Count: requests.filter(entry => entry.scenario === 'recall-work').length })
    const scanAfter7 = await api(control, 'POST', '/scan')
    recordEvidence('scan-7-after-resume.json', scanAfter7)
    const statusAfter7Scan = await statusOf(7)
    await sleep(700)
    requests = requestsOf()
    const scan7Item = scanAfter7.recalls?.find(item => item.issueKey === REPO_KEY + '#7')
    check('S10', 'Next scan after no-progress regular resume suppresses recall-resumed for #7, never sends hive-recall-7-2',
      scan7Item?.action === 'suppressed' && scan7Item?.state === 'recall-resumed' && statusAfter7Scan.handoffRecall?.status === 'resolved' && statusAfter7Scan.handoffRecall?.resolvedReason === 'progress-resumed' && !statusAfter7Scan.deliveries.some(delivery => delivery.id === 'hive-recall-7-2') && statusAfter7Scan.deliveries.length === 3 && requests.filter(entry => entry.scenario === 'recall-work').length === 1 && requests.filter(entry => entry.scenario === 'resume-round').length === 1,
      { scanRecall: scan7Item, marker: statusAfter7Scan.handoffRecall, deliveries: statusAfter7Scan.deliveries, scenarios: requests.map(entry => entry.scenario) })
    mark('scenario_7_done')
    // ---- Scenario 2: #8 completed round only announces next step -> recall -> real wait registration.
    // The scan that followed #7's resume also found #8's omitted initial round, which
    // capacity had auto-backfilled once #7's first seat was released.
    const scan8 = scanAfter7
    recordEvidence('scan-8-request-recall.json', scan8)
    const recall8Requested = Array.isArray(scan8.recalls) && scan8.recalls.some(item => item.issueKey === REPO_KEY + '#8' && item.action === 'requested' && item.deliveryId === 'hive-recall-8-1' && item.targetSessionId === session8)
    requests = await waitMock('HIVE-RECALL #8 logged', entries => entries.some(entry => entry.scenario === 'recall-wait' && entry.lastUserText.includes('#8') && entry.lastUserText.includes('hive-recall-8-1')), 30_000)
    const recallReq8 = requests.find(entry => entry.scenario === 'recall-wait' && entry.lastUserText.includes('#8'))
    const recall8 = await statusOf(8)
    recordEvidence('status-8-recall-held.json', recall8)
    const recallDelivery8 = recall8.deliveries.find(delivery => delivery.id === 'hive-recall-8-1')
    const scan7During8 = scan8.recalls?.find(item => item.issueKey === REPO_KEY + '#7')
    check('S11', 'Capacity auto-backfill gave #8 its initial round; later scan requests hive-recall-8-1 on the same original session with a fresh held seat and keeps #7 suppressed recall-resumed',
      status8Initial.deliveries.length === 1 && status8Initial.deliveries[0]?.id === 'hive-backfill-8-1-1' && status8Initial.deliveries[0]?.status === 'observed' && status8Initial.deliveries[0]?.endKind === 'completed' && status8Initial.handoffRecall === null && status8Initial.resume === null && status8Initial.registeredWait === null && status8Initial.seat === 'released' && recall8Requested && recall8.sessionId === session8 && (recallDelivery8?.status === 'accepted' || recallDelivery8?.status === 'observed') && recall8.seat === 'held' && recall8.resume === null && scan7During8?.action === 'suppressed' && scan7During8?.state === 'recall-resumed',
      { autoInitial: { sessionId: session8, deliveries: status8Initial.deliveries, seat: status8Initial.seat }, recall8Requested, sessionBefore: session8, sessionAfter: recall8.sessionId, seat: recall8.seat, recall: recallDelivery8, scan7During8 })
    check('S12', 'Recall prompt for #8 carries actual scene and instructs continue-or-register-wait; no fabricated resume metadata',
      Boolean(recallReq8) && recallReq8.lastUserText.includes('[HIVE-RECALL') && recallReq8.lastUserText.includes('issue=' + REPO_KEY + '#8') && recallReq8.lastUserText.includes('recall=hive-recall-8-1') && recallReq8.lastUserText.includes('worktree=') && recallReq8.lastUserText.includes('branch=') && recallReq8.lastUserText.includes('executor=') && recallReq8.lastUserText.includes('hive_register_wait') && recallReq8.lastUserText.includes('继续实际工作') && recall8.resume === null,
      { lastUserText: recallReq8?.lastUserText?.slice(0, 1600), resume: recall8.resume })
    const waited8 = await api(control, 'POST', '/register-wait?number=8', { condition: '等待外部 CI 结果' })
    recordEvidence('register-wait-8.json', waited8)
    const status8AfterWaitCall = await statusOf(8)
    check('S13', 'Production wait registration for the current #8 session persists registeredWait and resolves delivered recall as wait-registered',
      waited8.ok === true && waited8.issueKey === REPO_KEY + '#8' && waited8.sessionId === session8 && waited8.wait?.active === true && waited8.wait?.kind === 'external' && waited8.wait?.condition === '等待外部 CI 结果' && waited8.handoffRecall?.status === 'resolved' && waited8.handoffRecall?.resolvedReason === 'wait-registered' && waited8.handoffRecall?.attempts === 1 && status8AfterWaitCall.registeredWait?.active === true && status8AfterWaitCall.registeredWait?.condition === '等待外部 CI 结果' && status8AfterWaitCall.handoffRecall?.status === 'resolved' && status8AfterWaitCall.handoffRecall?.resolvedReason === 'wait-registered' && status8AfterWaitCall.sessionId === session8,
      { waited: { wait: waited8.wait, marker: waited8.handoffRecall }, statusWait: status8AfterWaitCall.registeredWait, statusMarker: status8AfterWaitCall.handoffRecall })
    const settled8Recall = await waitUntil('issue #8 recall round settles completed after wait registration', async () => {
      const s = await statusOf(8)
      const d = s.deliveries.find(delivery => delivery.id === 'hive-recall-8-1')
      return d && d.status === 'observed' && d.endKind === 'completed' && s.seat === 'released' && s.registeredWait?.active === true ? s : false
    }, 60_000)
    recordEvidence('status-8-recall-settled-waiting.json', settled8Recall)
    await sleep(800)
    requests = requestsOf()
    check('S14', 'Recall round for #8 ends completed; the real wait survives, marker stays resolved and no regular resume is invented',
      settled8Recall.sessionId === session8 && settled8Recall.registeredWait?.active === true && settled8Recall.registeredWait?.condition === '等待外部 CI 结果' && settled8Recall.handoffRecall?.status === 'resolved' && settled8Recall.handoffRecall?.resolvedReason === 'wait-registered' && settled8Recall.resume === null && settled8Recall.deliveries.length === 2 && requests.filter(entry => entry.scenario === 'recall-wait').length === 1 && requests.filter(entry => entry.scenario === 'resume-round' && entry.lastUserText.includes('#8')).length === 0,
      { session: settled8Recall.sessionId, wait: settled8Recall.registeredWait, marker: settled8Recall.handoffRecall, resume: settled8Recall.resume, deliveries: settled8Recall.deliveries, scenarios: requests.map(entry => entry.scenario) })
    const backfillAfterWait = await api(control, 'POST', '/backfill')
    const scanAfterWait = await api(control, 'POST', '/scan')
    const statusAfterWait = await statusOf(8)
    recordEvidence('backfill-after-wait.json', backfillAfterWait)
    recordEvidence('scan-after-wait.json', scanAfterWait)
    recordEvidence('status-8-after-wait-backfill-scan.json', statusAfterWait)
    await sleep(800)
    const requestsAfterWait = requestsOf()
    const waitScanItem = scanAfterWait.recalls?.find(item => item.issueKey === REPO_KEY + '#8')
    const waitScan7Item = scanAfterWait.recalls?.find(item => item.issueKey === REPO_KEY + '#7')
    check('S15', 'Backfill + scan while wait is real do not nudge/relaunch #8 or recall #7 again; deliveries, sessions and request counts stay unchanged',
      waitScanItem?.action === 'skip' && waitScanItem?.state === 'waiting-external' && waitScan7Item?.action === 'suppressed' && waitScan7Item?.state === 'recall-resumed' && statusAfterWait.sessionId === session8 && statusAfterWait.registeredWait?.active === true && statusAfterWait.handoffRecall?.status === 'resolved' && statusAfterWait.handoffRecall?.resolvedReason === 'wait-registered' && statusAfterWait.resume === null && statusAfterWait.deliveries.length === 2 && !statusAfterWait.deliveries.some(delivery => delivery.id === 'hive-recall-8-2') && statusAfterWait.deliveries.every(delivery => ['observed'].includes(delivery.status)) && requestsAfterWait.length === requests.length && requestsAfterWait.filter(entry => entry.scenario === 'recall-wait').length === 1 && requestsAfterWait.filter(entry => entry.scenario === 'recall-work').length === 1 && requestsAfterWait.filter(entry => entry.scenario === 'resume-round').length === 1 && requestsAfterWait.filter(entry => entry.scenario === 'dispatch-round').length === 2,
      { waitScanItem, waitScan7Item, status: { sessionId: statusAfterWait.sessionId, seat: statusAfterWait.seat, wait: statusAfterWait.registeredWait, marker: statusAfterWait.handoffRecall, resume: statusAfterWait.resume, deliveries: statusAfterWait.deliveries }, requestCountBefore: requests.length, requestCountAfter: requestsAfterWait.length, scenariosAfter: requestsAfterWait.map(entry => entry.scenario) })
    const hostFingerprintAfter = fingerprintHost()
    const hostUnchanged = JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter)
    check('S16', 'Installed DSH Host tree stays byte-identical; only /tmp evidence and synthetic checkout were written', hostUnchanged, { before: hostFingerprintBefore.dshPackage.digest, after: hostFingerprintAfter.dshPackage.digest })
    mark('checks_complete')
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
      ghCalls: fs.existsSync(ghLog) ? fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean).map(line => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean) : [],
      mockRequests: requestsOf().map(entry => ({ seq: entry.seq, scenario: entry.scenario, delayMs: entry.delayMs, authOk: entry.authOk, lastUserText: entry.lastUserText })),
      timeline, checks,
      summary: { total: checks.length, passed: checks.filter(item => item.pass).length, failed: failures },
      hostStop, mockStop,
      boundaries: [
        'The model backend is a deterministic loopback stub with delayed replies; real provider behavior is not covered.',
        'Only one local Host process, one synthetic Git checkout and two issue worktrees (#7, #8) are used.',
        'Executor work arrives as an explicit probe control input (a real git commit); the model never writes code.',
        'Wait registration uses the production registerExecutionWait function through the probe control endpoint; it does not exercise the in-native-session model tool-call transport (covered separately by tests/supervision/registered-entry.test.mjs and tests/supervision-service.test.mjs).',
        'Supervision LLM fallback is disabled; deterministic reconcile/policy, capacity dispatch, native sessions/turns and persistence are real.',
        'Manual stop / restart recovery and remote CI completion are outside this check.',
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
