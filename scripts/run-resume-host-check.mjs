#!/usr/bin/env node
// End-to-end isolated check for Ghost Hive T21 (resume execution from evidence).
//
// Starts the installed DSH Host against a throwaway DSH_HOME/profile/synthetic Git
// checkout, loads the local Hive bundles through a temporary --patch overlay,
// replaces only the model route with a loopback OpenAI-completions stub, and
// exercises the REAL production path: capacity backfill dispatch -> native turn
// settle -> resume screen -> final verify -> resume prompt back into the SAME
// native execution session with a new stable delivery key. Executor work arrives
// as an explicit control-plane input (a real git commit), never from the model.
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
const PROBE_DIR = path.join(REPO, 'scripts/hive-resume-probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = process.env.PROBE_NODE ?? path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PROFILE = 'hive-resume-probe'
const OWNER = 'acme-org'
const REPO_NAME = 'service'
const ISSUE_NUMBER = 7
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence/resume-host'), keepTemp: false }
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
  fs.writeFileSync(path.join(checkout, 'README.md'), '# resume fixture\n')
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
    '    number: 7,',
    '    title: ' + JSON.stringify('T21 resume from evidence') + ',',
    '    body: ' + JSON.stringify(issueBody) + ',',
    '    state: ' + JSON.stringify('OPEN') + ',',
    '    labels: [],',
    '    url: ' + JSON.stringify('https://github.com/acme-org/service/issues/7') + ',',
    '    author: { login: ' + JSON.stringify('ghost233') + ' },',
    '    updatedAt: ' + JSON.stringify('2026-12-21T10:00:00Z') + ',',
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
  if (args.help) { process.stdout.write('Usage: node scripts/run-resume-host-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  const outDir = args.out
  const rawDir = path.join(outDir, 'raw')
  fs.rmSync(rawDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })

  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = path.join('/tmp', 'ghost-hive-resume-check-' + runId)
  if (!temp.startsWith('/tmp/ghost-hive-resume-check-')) throw new Error('unexpected temp path ' + temp)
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

  const mockKey = 'probe-' + crypto.randomBytes(12).toString('hex')
  const controlToken = crypto.randomBytes(24).toString('hex')
  writeGhShim(binDir, ghLog)
  const hostEnv = {
    PATH: binDir + ':' + (process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'),
    HOME: userHome, TMPDIR: '/tmp', LANG: process.env.LANG ?? 'en_US.UTF-8',
    DSH_HOME: dshHome, DSH_PROFILE: PROFILE, DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: INSTALL_DIR, DSH_NODE_EXECUTABLE: NODE,
    GH_CONFIG_DIR: path.join(temp, 'gh-config', 'alice'),
    HIVE_RESUME_MOCK_KEY: mockKey, DSH_TELEMETRY_MODE: 'DISABLED',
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
    manifest.dependencies['@local/hive-resume-probe'] = 'file:' + PROBE_DIR
    for (const bundle of ['@local/dsh-ghost-hive', '@local/hive-resume-probe']) if (!manifest.dsh.profile.bundles.includes(bundle)) manifest.dsh.profile.bundles.push(bundle)
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    fs.symlinkSync(PLUGIN_DIR, path.join(profileDir, 'node_modules/@local/dsh-ghost-hive'), 'dir')
    fs.symlinkSync(PROBE_DIR, path.join(profileDir, 'node_modules/@local/hive-resume-probe'), 'dir')

    const checkout = await initFixture(workspace)
    mark('fixture_ready', { checkout })

    const mockReadyFile = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-resume-llm.mjs'), '--port', '0', '--ready-file', mockReadyFile, '--log', mockLog], {
      cwd: REPO, env: { PATH: hostEnv.PATH, HOME: userHome, HIVE_RESUME_MOCK_KEY: mockKey }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    fs.writeFileSync(path.join(rawDir, 'mock-process.log'), '')
    mock.stdout.on('data', chunk => fs.appendFileSync(path.join(rawDir, 'mock-process.log'), chunk))
    mock.stderr.on('data', chunk => fs.appendFileSync(path.join(rawDir, 'mock-process.log'), chunk))
    const mockReady = await waitForFileLocal(mockReadyFile, 10_000)
    mark('mock_llm_ready', { pid: mockReady.pid, port: mockReady.port })

    const webPort = await getFreePort()
    const overlay = [
      '# Temporary overlay generated by scripts/run-resume-host-check.mjs. Never copied to the daily profile.',
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-resume-mock"',
      '    model: "mock-resume"',
      '- id: session-title-llm',
      '  disabled: true',
      '- id: session-log-deepseek',
      '  disabled: true',
      '- id: workspace-controller',
      '  config:',
      '    documentsDirectory: ' + JSON.stringify(documents),
      '- id: hive-resume-probe',
      '  config:',
      '    stateDir: ' + JSON.stringify(stateDir),
      '    workspacePath: ' + JSON.stringify(checkout),
      '    spaceId: "space-resume-probe"',
      '    issueNumber: "7"',
      '    controlToken: ' + JSON.stringify(controlToken),
      '    owner: ' + JSON.stringify(OWNER),
      '    repo: ' + JSON.stringify(REPO_NAME),
      '- insert:',
      '    - id: llm-pi-ai-hive-resume-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-resume-mock"',
      '        displayName: "Hive Resume Mock"',
      '        apiKeyEnv: "HIVE_RESUME_MOCK_KEY"',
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
    const status0 = await api(control, 'GET', '/status')
    recordEvidence('probe-status-initial.json', status0)
    check('H01', 'Installed DSH boots with the isolated profile and the production Hive bundles load',
      cliVersion === installedManifest.version && status0.ok === true && status0.pid === host.child.pid,
      { cli: cliVersion, installedManifest: installedManifest.version, node: nodeVersion, pid: status0.pid, startupMs: host.startupMs })

    const backfill1 = await api(control, 'POST', '/backfill')
    recordEvidence('backfill-1.json', backfill1)
    check('H02', '工单 #7 经生产补位入口派发到原生执行会话', backfill1.granted.length === 1 && backfill1.results.every(item => item.ok), { granted: backfill1.granted, results: backfill1.results.map(item => ({ issueKey: item.issueKey, ok: item.ok })) })

    const settled1 = await waitUntil('round 1 settles with no new evidence', async () => {
      const status = await api(control, 'GET', '/status')
      return status.seat === 'released' && status.deliveries.length === 1 && status.headCommit === status.baseCommit ? status : false
    }, 60_000)
    recordEvidence('status-round-1.json', settled1)
    check('H03', '首轮正常结束、席位释放、工作树无新提交', settled1.seat === 'released' && settled1.headCommit === settled1.baseCommit, { head: settled1.headCommit, base: settled1.baseCommit })
    await sleep(800)
    let requests = mockRequests(mockLog)
    check('H04', '重复失败无新证据：停稳监听自动复核后未发送任何续做提示', requests.every(entry => !entry.lastUserText.includes('HIVE-RESUME')) && settled1.resume === null, { scenarios: requests.map(entry => entry.scenario) })
    const firstSessionId = settled1.sessionId
    const firstDeliveryId = settled1.deliveries[0].id
    // The model request is logged slightly after the delivery is recorded; poll
    // the mock log instead of reading it once to avoid read-timing races.
    const waitMock = (label, predicate, timeoutMs = 30_000) => waitUntil(label, async () => {
      const entries = mockRequests(mockLog)
      return predicate(entries) ? entries : false
    }, timeoutMs)

    const commit1 = await api(control, 'POST', '/commit', { message: 'feat: core implementation progress' })
    recordEvidence('commit-1.json', commit1)
    check('H05', '显式输入产生一条真实提交（模拟执行者成果）', typeof commit1.head === 'string' && commit1.head !== settled1.baseCommit, commit1)

    const backfill2 = await api(control, 'POST', '/backfill')
    recordEvidence('backfill-2.json', backfill2)
    const resumed = await waitUntil('resume prompt reaches the original session', async () => {
      const status = await api(control, 'GET', '/status')
      return status.deliveries.some(delivery => delivery.id === 'hive-resume-7-1') ? status : false
    }, 60_000)
    recordEvidence('status-resume-1.json', resumed)
    requests = await waitMock('resume prompt logged', entries => entries.some(entry => entry.lastUserText.includes('resume=hive-resume-7-1')))
    const resumeRequest = requests.find(entry => entry.lastUserText.includes('resume=hive-resume-7-1'))
    check('H06', '有明确下一步 + 可信新成果：自动续做并交回原执行会话', resumed.sessionId === firstSessionId && resumed.seat === 'held' && resumed.deliveries.some(delivery => delivery.id === 'hive-resume-7-1' && (delivery.status === 'accepted' || delivery.status === 'observed')), { sessionId: resumed.sessionId, deliveries: resumed.deliveries })
    check('H07', '续做提示只含有效成果/剩余验收/阻塞三个约定区块，且使用新稳定投递键', Boolean(resumeRequest)
      && resumeRequest.lastUserText.includes('[HIVE-RESUME issue=github.com/acme-org/service#7 resume=hive-resume-7-1')
      && (resumeRequest.lastUserText.match(/(有效成果|剩余验收|阻塞)：/g) ?? []).length === 3
      && resumeRequest.lastUserText.includes('☐ 核心实现')
      && resumeRequest.lastUserText.includes('✅ 环境准备'), { lastUserText: resumeRequest?.lastUserText?.slice(0, 1200) })
    const events1 = await api(control, 'GET', '/events?sessionId=' + firstSessionId)
    const firstPromptEvents = events1.filter(event => event.type === 'user/message' && event.data?.source?.rpcId === firstDeliveryId)
    check('H08', '原投递键未重发（稳定投递键不重发）', resumed.deliveries.filter(delivery => delivery.id === firstDeliveryId).length === 1 && firstPromptEvents.length === 1, { firstDeliveryId, deliveryRecords: resumed.deliveries.filter(delivery => delivery.id === firstDeliveryId).length, promptEvents: firstPromptEvents.length })
    const afterResume1 = await api(control, 'GET', '/status')
    check('H09', '最终复核走只读 gh 刷新工单现场（fake-gh 留痕）且指纹基线已登记', afterResume1.resume?.deliveryId === 'hive-resume-7-1' && typeof afterResume1.resume?.fingerprint === 'string' && fs.existsSync(ghLog) && fs.readFileSync(ghLog, 'utf8').includes('"issue","view"'), { resume: afterResume1.resume })

    const settled2 = await waitUntil('resume round settles', async () => {
      const status = await api(control, 'GET', '/status')
      const last = status.deliveries.at(-1)
      return last && last.id === 'hive-resume-7-1' && status.seat === 'released' ? status : false
    }, 60_000)
    requests = await waitMock('resume round request logged', entries => entries.some(entry => entry.lastUserText.includes('resume=hive-resume-7-1')))
    await sleep(1500)
    requests = mockRequests(mockLog)
    check('H10', '续做轮停稳后无新证据：指纹去重，不重复催促', requests.filter(entry => entry.lastUserText.includes('HIVE-RESUME')).length === 1 && settled2.resume?.attempts === 1, { resumePrompts: requests.filter(entry => entry.lastUserText.includes('HIVE-RESUME')).length, attempts: settled2.resume?.attempts })

    const commit2 = await api(control, 'POST', '/commit', { message: 'test: regression verification' })
    recordEvidence('commit-2.json', commit2)
    await api(control, 'POST', '/backfill')
    const resumed2 = await waitUntil('second resume prompt', async () => {
      const status = await api(control, 'GET', '/status')
      return status.deliveries.some(delivery => delivery.id === 'hive-resume-7-2') ? status : false
    }, 60_000)
    requests = await waitMock('second resume prompt logged', entries => entries.some(entry => entry.lastUserText.includes('resume=hive-resume-7-2')))
    check('H11', '新证据产生新一轮续做：hive-resume-7-2 交回同一会话', resumed2.sessionId === firstSessionId && resumed2.deliveries.some(delivery => delivery.id === 'hive-resume-7-2'), { deliveries: resumed2.deliveries.map(delivery => delivery.id) })
    check('H12', '提示键递进且不重发旧键', requests.filter(entry => entry.lastUserText.includes('resume=hive-resume-7-1')).length === 1 && requests.filter(entry => entry.lastUserText.includes('resume=hive-resume-7-2')).length === 1, { resumeKeys: requests.filter(entry => entry.lastUserText.includes('HIVE-RESUME')).map(entry => (entry.lastUserText.match(/resume=(\S+)/) ?? [])[1]) })

    const hostFingerprintAfter = fingerprintHost()
    const hostUnchanged = JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter)
    check('H13', 'Installed DSH Host tree stays byte-identical', hostUnchanged, { before: hostFingerprintBefore.dshPackage.digest, after: hostFingerprintAfter.dshPackage.digest })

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
      mockRequests: mockRequests(mockLog).map(entry => ({ seq: entry.seq, scenario: entry.scenario, authOk: entry.authOk, lastUserText: entry.lastUserText })),
      timeline, checks,
      summary: { total: checks.length, passed: checks.filter(item => item.pass).length, failed: failures },
      hostStop, mockStop,
      boundaries: [
        'The model backend is a deterministic loopback stub; real provider behavior is not covered.',
        'Only one local Host process, one synthetic Git checkout and one issue worktree are used.',
        'Executor work arrives as an explicit probe control input (a real git commit); the model never writes code.',
        'Supervision is absent by construction in this check: the resume path is model-free deterministic code, so supervision-off behavior is what is exercised.',
        'Manual stop / restart recovery (Q113/Q91) belongs to #26/#27 and is not auto-resumed here.',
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
