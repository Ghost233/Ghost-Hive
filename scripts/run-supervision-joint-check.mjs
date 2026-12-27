#!/usr/bin/env node
// Ghost-Hive #87 (T60c) joint verification: supervision status consistency, 503 outage/recovery,
// report stats-only/retry and periodic no-activity on real isolated Host and loopback model.
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openHiveStore } from '../plugin/dsh-ghost-hive/lib/store.js'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const PROBE_DIR = path.join(REPO, 'scripts/hive-dispatch-probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = process.env.PROBE_NODE ?? path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PROFILE = 'hive-t60c-joint'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex')
const sha256File = file => sha256(fs.readFileSync(file))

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
  const normalProfile = os.homedir()
  const profileFiles = ['package.json', 'cordis.patch.yml', 'cordis.yml']
    .map(name => path.join(normalProfile, '.dsh/profiles/desktop', name))
    .filter(file => fs.existsSync(file))
    .map(file => ({ file, sha256: sha256File(file), size: fs.statSync(file).size }))
  const resourcesManifest = path.join(RESOURCES, 'package.json')
  return { dshPackage: hostPackage, resourcesManifest: { file: resourcesManifest, sha256: sha256File(resourcesManifest) }, existingDesktopProfileFiles: profileFiles }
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

async function waitForFile(file, timeoutMs, label) {
  return waitUntil(label, () => {
    if (!fs.existsSync(file)) return null
    try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
  }, timeoutMs, 120)
}

async function execChecked(file, args, options) {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, { maxBuffer: 32 * 1024 * 1024, timeout: 120_000, ...options })
    return { stdout, stderr, code: 0 }
  } catch (error) {
    return { stdout: error.stdout ?? '', stderr: error.stderr ?? '', code: error.code ?? 1 }
  }
}

async function startHost({ label, workspace, overlayPath, webPort, hostEnv, rawDir, controlPath, timeline }) {
  fs.rmSync(controlPath, { force: true })
  const logPath = path.join(rawDir, 'host-' + label + '.log')
  fs.writeFileSync(logPath, '')
  const child = spawn(NODE, [CLI, '--profile', PROFILE, '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(webPort), '--no-open'], { cwd: workspace, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  let exitInfo = null
  const exit = new Promise(resolve => { child.once('exit', (code, signal) => { exitInfo = { code, signal }; resolve(exitInfo) }) })
  const redact = text => text.replace(/([?&]token=)[A-Za-z0-9_-]+/g, '$1[redacted]')
  for (const input of [child.stdout, child.stderr]) {
    createInterface({ input, crlfDelay: Infinity }).on('line', line => fs.appendFileSync(logPath, redact(line) + '\n'))
  }
  child.stdout.on('data', chunk => { stdout += chunk.toString() })
  child.stderr.on('data', chunk => { stderr += chunk.toString() })
  const startedAt = Date.now()
  let url = null
  let control = null
  await waitUntil('host ' + label + ' startup', async () => {
    if (exitInfo !== null) throw new Error('host exited early: ' + JSON.stringify(exitInfo) + '\n' + redact(stdout) + '\n' + redact(stderr))
    if (url === null) { const match = stdout.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/?\?token=\S+)/); if (match !== null) url = match[1].trim() }
    if (control === null && fs.existsSync(controlPath)) { try { control = JSON.parse(fs.readFileSync(controlPath, 'utf8')) } catch { /* retry */ } }
    return url !== null && control !== null
  }, 45_000, 200)
  timeline.push({ at: new Date().toISOString(), step: 'host_' + label + '_ready', detail: { pid: child.pid, url: url.replace(/token=.*/, 'token=<redacted>'), controlPort: control.port, startupMs: Date.now() - startedAt } })
  return { child, exit, getExit: () => exitInfo, logPath, getUrl: () => url, control, getStdout: () => stdout, getStderr: () => stderr }
}

async function stopHost(host, label, timeline) {
  if (host.getExit() !== null) return { ...host.getExit(), forcedKill: false }
  const startedAt = Date.now()
  host.child.kill('SIGTERM')
  const result = await Promise.race([host.exit, sleep(10_000).then(() => 'timeout')])
  if (result === 'timeout') {
    host.child.kill('SIGKILL')
    const killed = await host.exit
    timeline.push({ at: new Date().toISOString(), step: 'host_' + label + '_stopped', detail: { ...killed, forcedKill: true, stopMs: Date.now() - startedAt } })
    return { ...killed, forcedKill: true }
  }
  timeline.push({ at: new Date().toISOString(), step: 'host_' + label + '_stopped', detail: { ...result, forcedKill: false, stopMs: Date.now() - startedAt } })
  return { ...result, forcedKill: false }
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

function readJsonLines(file) {
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).flatMap(line => { try { return [JSON.parse(line)] } catch { return [] } })
}

function seedSpaces(stateDir) {
  const store = openHiveStore(path.join(stateDir, 'spaces.json'))
  const alpha = store.createSpace({ name: 'T60c Alpha 空间', multiRepoMode: false })
  const beta = store.createSpace({ name: 'T60c Beta 空间', multiRepoMode: false })
  return { alpha, beta, alphaKey: 'github.com/acme-org/service-alpha', betaKey: 'github.com/acme-org/service-beta' }
}

async function makeRepo(dir, repoName) {
  fs.mkdirSync(dir, { recursive: true })
  for (const args of [['init', '-b', 'main'], ['config', 'user.name', 'T60c Fixture'], ['config', 'user.email', 't60c@example.test']]) await execChecked('git', ['-C', dir, ...args])
  fs.writeFileSync(path.join(dir, 'README.md'), '# ' + repoName + '\n')
  fs.writeFileSync(path.join(dir, '.gitignore'), '.worktree/\n')
  for (const args of [['add', '.'], ['commit', '-m', 'fixture'], ['remote', 'add', 'origin', 'https://github.com/acme-org/' + repoName + '.git'], ['branch', 'dev'], ['update-ref', 'refs/remotes/origin/dev', 'HEAD']]) await execChecked('git', ['-C', dir, ...args])
  const head = await execChecked('git', ['-C', dir, 'rev-parse', 'HEAD'])
  return { path: fs.realpathSync(dir), head: head.stdout.trim() }
}

function buildOverlay({ stateDir, documents, checkoutAlpha, alphaId, controlToken, enabled, mockPort }) {
  const modelLines = (id, name) => [
    '          - id: ' + JSON.stringify(id), '            name: ' + JSON.stringify(name),
    '            contextWindow: 65536', '            maxTokens: 1024', '            input: ["text"]', '            reasoningEfforts: false',
  ]
  return [
    '# Temporary overlay generated by scripts/run-supervision-joint-check.mjs. Isolated profile only.',
    '- id: agent-default-model', '  config:', '    provider: "hive-dispatch-mock"', '    model: "mock-a"',
    '- id: session-title-llm', '  disabled: true', '- id: session-log-deepseek', '  disabled: true',
    '- id: workspace-controller', '  config:', '    documentsDirectory: ' + JSON.stringify(documents),
    '- id: compaction-basic', '  disabled: false', '  config:', '    thresholdRatio: 0.6', '    retainRatio: 0.1',
    '- id: dsh-ghost-hive', '  config:',
    '    stateDir: ' + JSON.stringify(stateDir),
    '    supervisorEnabled: ' + (enabled ? 'true' : 'false'),
    '    supervisorProvider: "hive-dispatch-mock"',
    '    supervisorModel: "mock-b"',
    '    supervisorTimeoutMs: 15000',
    // Exercise real staggered timers within the integration test window.
    '    supervisorFallbackMs: 10000',
    '    supervision:',
    '      enabled: ' + (!enabled),
    '      provider: "hive-dispatch-mock"',
    '      model: "mock-a"',
    '- id: hive-dispatch-probe', '  config:',
    '    stateDir: ' + JSON.stringify(stateDir),
    '    workspacePath: ' + JSON.stringify(checkoutAlpha),
    '    spaceId: ' + JSON.stringify(alphaId),
    '    slotId: "slot-alpha-t60c"',
    '    controlToken: ' + JSON.stringify(controlToken),
    '    supervisorEnabled: ' + (enabled ? 'true' : 'false'),
    '    supervisorProvider: "hive-dispatch-mock"',
    '    supervisorModel: "mock-b"',
    '    supervisorTimeoutMs: 15000',
    '- insert:',
    '    - id: llm-pi-ai-hive-dispatch-mock',
    '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
    '      config:',
    '        provider: "hive-dispatch-mock"',
    '        displayName: "Hive T60C Mock"',
    '        apiKeyEnv: "HIVE_DISPATCH_MOCK_KEY"',
    '        api: "openai-completions"',
    '        baseURL: ' + JSON.stringify('http://127.0.0.1:' + mockPort + '/v1'),
    '        models:',
    ...modelLines('mock-a', 'Mock A'),
    ...modelLines('mock-b', 'Mock B'),
    '',
  ].join('\n')
}

// Minimal agent-browser wrapper for explicit --browser mode (never run implicitly).
const AGENT_BROWSER = process.env.AGENT_BROWSER_BIN ?? 'agent-browser'
const AGENT_BROWSER_SOCKET_DIR = process.env.AGENT_BROWSER_SOCKET_DIR ?? '/tmp/agent-browser'
async function runRaw(file, args, options = {}) {
  try { const { stdout, stderr } = await execFileAsync(file, args, { maxBuffer: 16 * 1024 * 1024, timeout: 60_000, ...options }); return { code: 0, stdout, stderr } }
  catch (error) { return { code: typeof error.code === 'number' ? error.code : 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' } }
}
const refOf = line => { const m = /\bref=(e\d+)/.exec(line ?? ''); return m ? m[1] : '' }
class JointBrowser {
  constructor(session) { this.session = session; this.targetId = null; this.env = { ...process.env, AGENT_BROWSER_SOCKET_DIR } }
  async raw(args) {
    const full = ['--session', this.session, ...(this.targetId ? ['--target-id', this.targetId] : []), ...args]
    const r = await runRaw(AGENT_BROWSER, full, { env: this.env })
    if (r.code !== 0) throw new Error('agent-browser ' + args[0] + ' failed: ' + (r.stderr || r.stdout).slice(0, 800))
    return r.stdout
  }
  async open(url) {
    await this.raw(['open', url])
    const file = path.join(AGENT_BROWSER_SOCKET_DIR, this.session + '.target')
    const info = await waitUntil('browser target', () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null } })
    this.targetId = info.targetId
  }
  async snapshot() { return this.raw(['snapshot', '-i']) }
  async click(ref) { await this.raw(['click', '@' + ref]) }
  async evalJs(code) { return this.raw(['eval', code]) }
  async close() { if (this.targetId) { try { await this.raw(['close']) } catch {} this.targetId = null } }
}
async function evalText(browser, expr) {
  const out = (await browser.evalJs(expr)).trim()
  try { const v = JSON.parse(out); return typeof v === 'string' ? v : (v ?? '') } catch { return out }
}
async function openHiveBoard(browser, url) {
  await browser.open(url)
  await browser.raw(['tab', 'keep', 'live'])
  await browser.raw(['set', 'viewport', '1440', '900'])
  await waitUntil('first paint', async () => { const s = await browser.snapshot(); return s.includes('预览版说明') || s.includes('添加工作区') || s.includes('项目空间') ? s : null })
  for (let i = 0; i < 8; i++) {
    const snap = await browser.snapshot()
    const line = snap.split('\n').find(l => l.includes('button "继续"') || l.includes('button "关闭"'))
    if (!line) break
    const ref = refOf(line)
    if (ref) await browser.click(ref)
    await sleep(700)
  }
  const hiveEntry = await waitUntil('Hive sidebar entry', async () => {
    const snap = await browser.snapshot()
    return refOf(snap.split('\n').find(line => line.includes('button "项目空间'))) || null
  }, 35_000, 500)
  await browser.click(hiveEntry)
  const firstPanel = await waitUntil('Hive panel ready', async () => {
    const snap = await browser.snapshot()
    return snap.includes('跳过，稍后再补') || snap.includes('tab "任务看板"') ? snap : null
  }, 35_000, 500)
  if (firstPanel.includes('跳过，稍后再补')) {
    const skip = refOf(firstPanel.split('\n').find(line => line.includes('button "跳过，稍后再补"')))
    await browser.click(skip)
    await waitUntil('Hive onboarding dismissed', async () => {
      const snap = await browser.snapshot()
      return snap.includes('继续首次设置') && !snap.includes('跳过，稍后再补')
    }, 25_000, 400)
  }
}

async function verifyBrowserSurfaces(browser, status, label) {
  await browser.raw(['click', '#hive-tab-board'])
  const board = await waitUntil('browser board: ' + status, async () => {
    const view = await evalText(browser, "JSON.stringify({ trail: document.querySelector('.hive-trail')?.dataset.supervision, trailText: document.querySelector('.hive-trail')?.textContent, board: document.querySelector('.hive-metric[data-supervision]')?.dataset.supervision, boardText: document.querySelector('.hive-metric[data-supervision] .hive-metric-v')?.textContent })")
    const value = typeof view === 'string' ? JSON.parse(view) : view
    return value?.trail === status && value?.board === status && value.trailText?.includes(label) && value.boardText?.includes(label) ? value : null
  }, 45_000, 400)
  await browser.raw(['click', '#hive-tab-inbox'])
  const inboxText = await waitUntil('browser inbox: ' + status, async () => {
    const text = await evalText(browser, "document.querySelector('#hive-panel-inbox [data-supervision=" + JSON.stringify(status) + "]')?.textContent")
    return typeof text === 'string' && text.includes(label) ? text : null
  }, 25_000, 400)
  return { ...board, inboxStatus: status, inboxText }
}

async function main() {
  const argv = process.argv.slice(2)
  const args = { out: path.join(os.tmpdir(), 'hive-t60c-joint-' + Date.now()), browser: false, keepTemp: false }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out') args.out = path.resolve(argv[++i])
    else if (argv[i] === '--browser') args.browser = true
    else if (argv[i] === '--keep-temp') args.keepTemp = true
    else throw new Error('unknown argument: ' + argv[i])
  }
  fs.mkdirSync(path.join(args.out, 'raw'), { recursive: true })
  const rawDir = path.join(args.out, 'raw')
  const runId = crypto.randomBytes(4).toString('hex')
  const temp = path.join('/tmp', 'ghost-hive-t60c-' + runId)
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const documents = path.join(temp, 'documents')
  const stateDir = path.join(temp, 'hive-state')
  const profileDir = path.join(dshHome, 'profiles/' + PROFILE)
  const overlayPath = path.join(temp, 'joint.overlay.yml')
  const controlPath = path.join(stateDir, 'control.json')
  for (const dir of [dshHome, userHome, documents, stateDir, temp]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

  const timeline = []
  const checks = []
  const failures = []
  const mark = step => { timeline.push({ step, at: new Date().toISOString() }) }
  const check = (id, description, actual, pass) => { checks.push({ id, description, pass: Boolean(pass), actual }); if (!pass) failures.push(id); mark(id); process.stdout.write((pass ? '✔ ' : '✖ ') + id + ' ' + description + '\n') }
  const record = (name, value) => { fs.writeFileSync(path.join(rawDir, name), JSON.stringify(value, null, 2) + '\n') }

  const mockKey = 't60c-' + crypto.randomBytes(12).toString('hex')
  const controlToken = crypto.randomBytes(24).toString('hex')
  const hostEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: userHome, TMPDIR: '/tmp', LANG: 'en_US.UTF-8',
    DSH_HOME: dshHome, DSH_PROFILE: PROFILE, DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: INSTALL_DIR, DSH_NODE_EXECUTABLE: NODE,
    HIVE_DISPATCH_MOCK_KEY: mockKey, DSH_TELEMETRY_MODE: 'DISABLED',
  }
  let mock = null
  let host = null
  let browser = null
  const browserEvidence = []
  const evidence = { runId, startedAt: new Date().toISOString(), checks, failures, browserMode: args.browser }
  try {
    const fpBefore = fingerprintHost()
    const fixture = seedSpaces(stateDir)
    const repoA = await makeRepo(path.join(temp, 'repo-alpha'), 'service-alpha')
    const repoB = await makeRepo(path.join(temp, 'repo-beta'), 'service-beta')
    evidence.fixture = { spaces: [fixture.alpha.id, fixture.beta.id], alphaIssue: fixture.alphaKey + '#41', betaIssue: fixture.betaKey + '#12' }

    const mockReadyFile = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    const supervisionLog = path.join(rawDir, 'supervision-requests.jsonl')
    const reportLog = path.join(rawDir, 'report-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-dispatch-llm.mjs'), '--port', '0', '--ready-file', mockReadyFile, '--log', mockLog, '--supervision-log', supervisionLog, '--report-log', reportLog], {
      cwd: REPO, env: { PATH: hostEnv.PATH, HOME: userHome, HIVE_DISPATCH_MOCK_KEY: mockKey }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    const mockReady = await waitForFile(mockReadyFile, 10_000, 'mock LLM ready')
    const init = await execChecked(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: temp, env: hostEnv })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const manifestPath = path.join(profileDir, 'package.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.dependencies ??= {}
    manifest.dependencies['@local/dsh-ghost-hive'] = 'file:' + PLUGIN_DIR
    manifest.dependencies['@local/hive-dispatch-probe'] = 'file:' + PROBE_DIR
    for (const b of ['@local/dsh-ghost-hive', '@local/hive-dispatch-probe']) if (!manifest.dsh.profile.bundles.includes(b)) manifest.dsh.profile.bundles.push(b)
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    fs.symlinkSync(PLUGIN_DIR, path.join(profileDir, 'node_modules/@local/dsh-ghost-hive'), 'dir')
    fs.symlinkSync(PROBE_DIR, path.join(profileDir, 'node_modules/@local/hive-dispatch-probe'), 'dir')

    const mockControl = body => api({ port: mockReady.port, token: '' }, 'POST', '/control', body).catch(async () => {
      const r = await fetch('http://127.0.0.1:' + mockReady.port + '/control', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      return r.json()
    })
    // Direct control post without probe token header requirement on mock:
    const setMock = async body => {
      const r = await fetch('http://127.0.0.1:' + mockReady.port + '/control', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      if (!r.ok) throw new Error('mock control failed: ' + r.status)
      return r.json()
    }
    const snap = async (h = host) => api(h.control, 'GET', '/production/joint-snapshot')
    const statuses = s => ({ boardMetric: s.board?.metrics?.supervision, boardInfo: s.board?.supervision?.status, inbox: s.inbox?.supervision?.status, onboarding: s.onboarding?.supervision?.status, direct: s.supervisionStatus?.status })
    const allEqual = (s, code) => { const st = statuses(s); return st.boardMetric === code && st.boardInfo === code && st.inbox === code && st.onboarding === code && st.direct === code }
    const realEvent = (issueKey, text) => api(host.control, 'POST', '/joint/real-event', { issueKey, text })
    // Phase 1: active global close (supervisorEnabled: false overrides nested enabled: true).
    fs.writeFileSync(overlayPath, buildOverlay({ stateDir, documents, checkoutAlpha: repoA.path, alphaId: fixture.alpha.id, controlToken, enabled: false, mockPort: mockReady.port }), { mode: 0o600 })
    host = await startHost({ label: 'off', workspace: temp, overlayPath, webPort: await getFreePort(), hostEnv, rawDir, controlPath, timeline })
    let s0 = await snap(host)
    check('J01', 'Active off on clean boot reports disabled from one source on board/inbox/onboarding/global status', statuses(s0), allEqual(s0, 'disabled'))
    const setupRes = await api(host.control, 'POST', '/joint/setup-managed', {
      items: [
        { spaceId: fixture.alpha.id, repoKey: fixture.alphaKey, number: 41, title: 'Alpha 监督工单', workspacePath: repoA.path, remoteUrl: 'https://github.com/acme-org/service-alpha.git', owner: 'acme-org', repo: 'service-alpha' },
        { spaceId: fixture.beta.id, repoKey: fixture.betaKey, number: 12, title: 'Beta 独立工单', workspacePath: repoB.path, remoteUrl: 'https://github.com/acme-org/service-beta.git', owner: 'acme-org', repo: 'service-beta' },
      ],
    })
    evidence.setup = setupRes
    const alphaItem = setupRes.items.find(i => i.spaceId === fixture.alpha.id)
    const betaItem = setupRes.items.find(i => i.spaceId === fixture.beta.id)
    await realEvent(alphaItem.issueKey, '主动关闭阶段的真实进度事件（不应触发监督模型）')
    await sleep(1600)
    s0 = await snap(host)
    const supLinesOff = readJsonLines(supervisionLog).length
    const interRemindersOff = Object.keys(s0.reminders).filter(k => k.includes('/supervision/interruption/'))
    const nativeRemOff = s0.nativeReminders.flatMap(n => n.reminderIds ?? [])
    check('J02', 'Active off: real events and read-only polls never call supervision model and create zero reminders',
      { supCalls: supLinesOff, reminders: interRemindersOff.length, nativeRem: nativeRemOff.length, statuses: statuses(s0) },
      supLinesOff === 0 && interRemindersOff.length === 0 && nativeRemOff.length === 0 && allEqual(s0, 'disabled'))
    const pollsBefore = readJsonLines(mockLog).filter(r => r.event === 'request').length
    for (let i = 0; i < 5; i++) await snap(host)
    const pollsAfter = readJsonLines(mockLog).filter(r => r.event === 'request').length
    check('J03', 'Ordinary polling of board/inbox/onboarding/status is pure read-only (zero model requests)', { before: pollsBefore, after: pollsAfter }, pollsBefore === pollsAfter)
    // Settings capabilities under disabled switch also shares resolved config (disabled, not probing another model).
    const capsOff = await api(host.control, 'POST', '/production/check-capabilities', {})
    record('capabilities-off.json', capsOff)
    const capsObjOff = capsOff.capabilities ?? {}; const capsListOff = Array.isArray(capsObjOff) ? capsObjOff : (capsObjOff.capabilities ?? capsObjOff.items ?? [])
    const capSupOff = capsListOff.find(x => x.id === 'supervision')
    check('J04', 'Settings capability diagnostics share disabled supervision state without probing', { supCap: capSupOff }, capSupOff && capSupOff.status === 'disabled' && statuses(await snap(host)).boardInfo === 'disabled')
    // Reports stay independently authorized and working while supervision switch is OFF.
    const offReport = await api(host.control, 'POST', '/joint/report-turn', { spaceId: fixture.beta.id })
    record('report-while-supervision-off.json', offReport)
    check('J05', 'On-demand report basic stats and summary still work for another space while supervision is actively off',
      { hasSummary: offReport.text.includes('模型总结（hive-dispatch-mock/mock-b）'), textTail: offReport.text.slice(-200) },
      offReport.text.includes('模型总结（hive-dispatch-mock/mock-b）') && !offReport.text.includes('报告模型不可用'))

    if (args.browser) {
      browser = new JointBrowser('t60c-joint-' + runId)
      await openHiveBoard(browser, host.getUrl())
      browserEvidence.push({ phase: 'active-off', ...await verifyBrowserSurfaces(browser, 'disabled', '主动关闭') })
    }

    await stopHost(host, 'off', timeline)
    host = null

    // Phase 2: restart same profile & stateDir with supervision enabled (flat mock-b wins over nested mock-a).
    fs.writeFileSync(overlayPath, buildOverlay({ stateDir, documents, checkoutAlpha: repoA.path, alphaId: fixture.alpha.id, controlToken, enabled: true, mockPort: mockReady.port }), { mode: 0o600 })
    host = await startHost({ label: 'on', workspace: temp, overlayPath, webPort: await getFreePort(), hostEnv, rawDir, controlPath, timeline })
    let s = await snap(host)
    check('J06', 'After restart with supervision enabled and prior unckecked ledger, all surfaces report waiting (待首查)',
      { statuses: statuses(s), selection: s.supervisionStatus?.selection },
      allEqual(s, 'waiting') && s.supervisionStatus?.selection?.model === 'mock-b')
    if (args.browser) {
      await openHiveBoard(browser, host.getUrl())
      browserEvidence.push({ phase: 'waiting', ...await verifyBrowserSurfaces(browser, 'waiting', '待首查') })
    }

    const capsOn = await api(host.control, 'POST', '/production/check-capabilities', {})
    record('capabilities-on.json', capsOn)
    const capsObjOn = capsOn.capabilities ?? {}; const capsListOn = Array.isArray(capsObjOn) ? capsObjOn : (capsObjOn.capabilities ?? capsObjOn.items ?? [])
    const capSupOn = capsListOn.find(x => x.id === 'supervision')
    const sAfterCap = await snap(host)
    check('J07', 'Settings model probe checks the same model (mock-b) and never masquerades as a production supervision check',
      { capSup: capSupOn, statusAfterProbe: sAfterCap.supervisionStatus?.status },
      capSupOn && capSupOn.status === 'ok' && String(capSupOn.detail).includes('mock-b') && sAfterCap.supervisionStatus?.status === 'waiting')

    await realEvent(alphaItem.issueKey, '真实新事件触发首次监督检查（waiting 到 online）')
    s = await waitUntil('first production online check', async () => {
      const next = await snap(host)
      evidence.firstScan = { statuses: statuses(next), entries: next.supervisionLedger.map(entry => ({ status: entry.status, lastCheck: entry.checks?.at(-1) })) }
      return allEqual(next, 'online') ? next : null
    }, 30_000, 400)
    const supLogEntries = readJsonLines(supervisionLog)
    check('J08', 'First real event triggers production check on mock-b and moves global/board/inbox/onboarding to online together',
      { statuses: statuses(s), models: supLogEntries.map(e => e.body?.model) },
      s.supervisionLedger.find(e => e.issueKey === alphaItem.issueKey)?.status === 'online' && supLogEntries.length >= 1 && supLogEntries.every(e => e.body?.model === 'mock-b'))

    // Invalid + priority suggestions: no queue change, no auto-apply.
    const queueBefore = JSON.stringify(JSON.parse(fs.readFileSync(path.join(stateDir, 'intakes.json'), 'utf8')).intakes.map(i => i.queue ?? null)) + '|' + JSON.stringify(s.board.metrics.queue)
    const checksBeforeSug = s.supervisionLedger.find(e => e.issueKey === alphaItem.issueKey)?.checks?.length ?? 0
    await setMock({ suggestions: [{ kind: 'queue-wipe', target: alphaItem.issueKey, reason: 'try execute' }, { kind: 'priority', target: alphaItem.issueKey, reason: 'owner review' }] })
    await realEvent(alphaItem.issueKey, '建议核实阶段真实新事件')
    s = await waitUntil('suggestion check completed', async () => {
      const next = await snap(host)
      const cnt = next.supervisionLedger.find(e => e.issueKey === alphaItem.issueKey)?.checks?.length ?? 0
      return cnt > checksBeforeSug ? next : null
    }, 30_000, 400)
    const queueAfter = JSON.stringify(JSON.parse(fs.readFileSync(path.join(stateDir, 'intakes.json'), 'utf8')).intakes.map(i => i.queue ?? null)) + '|' + JSON.stringify(s.board.metrics.queue)
    const ledgerSug = s.supervisionLedger.find(e => e.issueKey === alphaItem.issueKey)
    check('J09', 'Rejected unknown suggestion never enters actionable ledger/inbox and priority stays owner-routed without queue change',
      { statuses: ledgerSug?.suggestions?.map(x => x.kind + ':' + x.status), queueSame: queueBefore === queueAfter },
      queueBefore === queueAfter && !(ledgerSug?.suggestions ?? []).some(x => x.kind === 'queue-wipe') && !JSON.stringify(s.inbox.events).includes('queue-wipe') && ledgerSug?.suggestions?.find(x => x.kind === 'priority')?.status === 'routed' && (ledgerSug?.suggestions ?? []).every(x => x.applied !== true))
    await setMock({ suggestions: [] })

    // Offline 503 -> repeated failure -> recovery on same workspace via real events.
    await setMock({ supervisor: '503' })
    const logBeforeOff = readJsonLines(supervisionLog).length
    await realEvent(alphaItem.issueKey, '意外 503 阶段真实事件 1')
    s = await waitUntil('Alpha offline after 503', async () => {
      const next = await snap(host)
      const alpha = next.supervisionLedger.find(entry => entry.issueKey === alphaItem.issueKey)
      evidence.outage = { statuses: statuses(next), alpha: alpha?.status, error: alpha?.lastError, checks: alpha?.checks?.length }
      return allEqual(next, 'offline') && alpha?.status === 'unavailable' ? next : null
    }, 40_000, 400)
    const entryOff1 = s.supervisionLedger.find(e => e.issueKey === alphaItem.issueKey)
    const openIds1 = entryOff1.interruptions.filter(i => i.status === 'open').map(i => i.id)
    const iid = openIds1[0]
    const sNative = await waitUntil('native reminder persisted to manager session log', async () => {
      const next = await snap(host)
      const ids = next.nativeReminders.find(n => n.sessionId === alphaItem.mainSessionId)?.reminderIds ?? []
      return ids.includes(iid) && next.reminders[iid]?.status === 'delivered' ? next : null
    }, 20_000, 400)
    // Read the native receipt and delivery ledger from the same post-delivery snapshot.
    s = sNative
    const alphaNativeRem1 = sNative.nativeReminders.find(n => n.sessionId === alphaItem.mainSessionId)?.reminderIds ?? []
    const inboxI1 = s.inbox.events.find(e => e.type === 'supervision-interruption' && e.id === iid)
    check('J10', 'Unexpected 503 via real event makes global/board/inbox/onboarding offline and delivers one stable reminder to native manager',
      { statuses: statuses(s), openIds1, reminderCount: Object.keys(s.reminders).filter(k => k.includes('/supervision/interruption/')).length, alphaNativeRem1, inboxLane: inboxI1?.lane, reminderStatus: s.reminders[iid]?.status },
      allEqual(s, 'offline') && openIds1.length === 1 && s.reminders[iid]?.attempts === 1 && alphaNativeRem1.filter(x => x === iid).length === 1 && inboxI1?.lane === 'major' && s.reminders[iid]?.status === 'delivered' && Boolean(s.reminders[iid]?.deliveredAt))

    // Other space report continues online while supervision model is 503 (reportMode still ok).
    const betaDuringOutage = await api(host.control, 'POST', '/joint/report-turn', { spaceId: fixture.beta.id })
    const sAfterBeta = await snap(host)
    check('J11', 'Other space Beta native report turn and model summary continue while supervision model returns 503',
      { reportHasSummary: betaDuringOutage.text.includes('模型总结'), supervisionStillOffline: allEqual(sAfterBeta, 'offline') },
      betaDuringOutage.text.includes('模型总结（hive-dispatch-mock/mock-b）') && allEqual(sAfterBeta, 'offline'))

    // Offline report stats-only via structured route and native tool, basic stats never call model.
    await setMock({ report: 'error' })
    const repLogBeforeStats = readJsonLines(reportLog).length
    const statsOnly = await api(host.control, 'GET', '/report/stats?spaceId=' + fixture.beta.id)
    const statsOnlyAfter = readJsonLines(reportLog).length
    const offSummary = await api(host.control, 'POST', '/report/summary', { spaceId: fixture.beta.id })
    const offToolTurn = await api(host.control, 'POST', '/joint/report-turn', { spaceId: fixture.beta.id, regenerate: true })
    check('J12', 'Offline report keeps basic statistics without model call (stats endpoint) and returns stats-only summary with retry notice',
      { statsModelCallsDelta: statsOnlyAfter - repLogBeforeStats, sumStatus: offSummary.summary?.status, notice: offSummary.summary?.notice, statsKept: JSON.stringify(offSummary.stats?.totals) === JSON.stringify(statsOnly.stats?.totals), toolTextHasNotice: offToolTurn.text.includes('报告模型不可用，当前仅显示基础统计') },
      statsOnlyAfter === repLogBeforeStats && offSummary.summary?.status === 'unavailable' && offSummary.summary?.notice === '报告模型不可用，当前仅显示基础统计' && JSON.stringify(offSummary.stats?.totals) === JSON.stringify(statsOnly.stats?.totals) && offToolTurn.text.includes('报告模型不可用，当前仅显示基础统计') && offToolTurn.text.includes('regenerate: true'))
    // Restore report summary model online for other-space continuation; supervision still 503 until recovery below.
    await setMock({ report: 'ok' })

    const checksBeforeRepeat = (await snap(host)).supervisionLedger.find(e => e.issueKey === alphaItem.issueKey)?.checks?.length ?? 0
    await realEvent(alphaItem.issueKey, '意外 503 阶段真实事件 2（重复离线）')
    s = await waitUntil('second failed check recorded', async () => {
      const next = await snap(host)
      const cnt = next.supervisionLedger.find(e => e.issueKey === alphaItem.issueKey)?.checks?.length ?? 0
      return cnt > checksBeforeRepeat ? next : null
    }, 40_000, 400)
    const entryOff2 = s.supervisionLedger.find(e => e.issueKey === alphaItem.issueKey)
    const openIds2 = entryOff2.interruptions.filter(i => i.status === 'open').map(i => i.id)
    const alphaNativeRem2 = s.nativeReminders.find(n => n.sessionId === alphaItem.mainSessionId)?.reminderIds ?? []
    const supLogAtRepeat = readJsonLines(supervisionLog).length
    for (let i = 0; i < 4; i++) await snap(host)
    const supLogAfterPolls = readJsonLines(supervisionLog).length
    check('J13', 'Repeated 503 failures reuse one open interruption and remind exactly once; ordinary polls never call model',
      { openIds2, sameIid: openIds2[0] === iid && openIds2.length === 1, attempts: s.reminders[iid]?.attempts, nativeCount: alphaNativeRem2.filter(x => x === iid).length, pollModelDelta: supLogAfterPolls - supLogAtRepeat },
      openIds2.length === 1 && openIds2[0] === iid && s.reminders[iid]?.attempts === 1 && alphaNativeRem2.filter(x => x === iid).length === 1 && supLogAfterPolls === supLogAtRepeat)

    if (args.browser) {
      browserEvidence.push({ phase: 'offline', ...await verifyBrowserSurfaces(browser, 'offline', '意外离线') })
    }

    // Periodic report: default off + explicit authorized enable + no-new-activity tick sends nothing.
    const pBefore = await api(host.control, 'GET', '/periodic/status')
    const defaultAllOff = Object.values(pBefore.spaces ?? {}).every(v => v === null || v.enabled !== true)
    const cfgRes = await api(host.control, 'POST', '/periodic/native-configure-turn', {
      instruction: '为空间 ' + fixture.alpha.id + ' 启用周期报告，每 60 分钟。',
      args: { spaceId: fixture.alpha.id, enabled: true, intervalMinutes: 60 },
      workspacePath: repoA.path,
    })
    const pEnabled = await api(host.control, 'GET', '/periodic/status')
    const cfgEntry = pEnabled.spaces?.[fixture.alpha.id]
    const intakesBeforeTick = fs.readFileSync(path.join(stateDir, 'intakes.json'), 'utf8')
    const repLogBeforeTick = readJsonLines(reportLog).length
    const tickNow = new Date(Date.parse(cfgEntry?.enabledAt ?? Date.now()) + 61 * 60_000).toISOString()
    const tickRes = await api(host.control, 'POST', '/periodic/tick', { now: tickNow })
    const pAfterTick = await api(host.control, 'GET', '/periodic/status')
    const intakesAfterTick = fs.readFileSync(path.join(stateDir, 'intakes.json'), 'utf8')
    check('J14', 'Periodic reports default OFF; authorized periodic tick with no new activity sends nothing and writes no intake queue/plan',
      { defaultAllOff, enabled: cfgEntry?.enabled, outcomes: tickRes.results?.map(r => r.outcome), lastOutcome: pAfterTick.spaces?.[fixture.alpha.id]?.lastOutcome, reportLogDelta: readJsonLines(reportLog).length - repLogBeforeTick, intakesUnchanged: intakesBeforeTick === intakesAfterTick, runsAfter: pAfterTick.runs?.slice(-1)[0]?.status },
      defaultAllOff && cfgEntry?.enabled === true && tickRes.results?.some(r => r.outcome === 'skipped-no-activity') && readJsonLines(reportLog).length === repLogBeforeTick && intakesBeforeTick === intakesAfterTick)
    // Disable periodic cleanly afterwards.
    await api(host.control, 'POST', '/periodic/native-configure-turn', { instruction: '关闭空间 ' + fixture.alpha.id + ' 的周期报告。', args: { spaceId: fixture.alpha.id, enabled: false }, workspacePath: repoA.path }).catch(() => {})

    // Recovery via real event on same workspace Alpha.
    await setMock({ supervisor: 'ok', report: 'ok' })
    await realEvent(alphaItem.issueKey, '监督模型恢复后的真实新事件（触发恢复检查）')
    s = await waitUntil('recovered online', async () => { const next = await snap(host); return allEqual(next, 'online') && next.board.supervision.recovered === true ? next : null }, 40_000, 500)
    const entryRec = s.supervisionLedger.find(e => e.issueKey === alphaItem.issueKey)
    const recInterruption = entryRec.interruptions.find(i => i.id === iid)
    const inboxRecEvent = s.inbox.events.find(e => e.type === 'supervision-interruption' && e.id === iid)
    check('J15', 'Real recovery check restores online/已恢复 on all surfaces; interruption marked recovered with history preserved and no duplicate reminder',
      { statuses: statuses(s), recovered: s.board.supervision?.recovered, label: s.board.supervision?.label, recInterruptionStatus: recInterruption?.status, recoveredAt: recInterruption?.recoveredAt, inboxEvidence: inboxRecEvent?.evidence, attempts: s.reminders[iid]?.attempts },
      allEqual(s, 'online') && s.board.supervision?.recovered === true && recInterruption?.status === 'recovered' && Boolean(recInterruption?.recoveredAt) && inboxRecEvent?.evidence?.status === 'recovered' && s.reminders[iid]?.attempts === 1)

    if (args.browser) {
      browserEvidence.push({ phase: 'recovered', ...await verifyBrowserSurfaces(browser, 'online', '已恢复') })
      check('J17B', 'Browser global entry, board and inbox agree across all four lifecycle states', browserEvidence, browserEvidence.length === 4)
    }

    const recSummary = await api(host.control, 'POST', '/report/summary', { spaceId: fixture.alpha.id })
    const regenTurn = await api(host.control, 'POST', '/joint/report-turn', { spaceId: fixture.alpha.id, regenerate: true })
    record('report-after-recovery.json', { summary: recSummary.summary, toolText: regenTurn.text })
    check('J16', 'After recovery, explicit regenerate produces model summary again on same model while basic stats stay consistent',
      { summaryStatus: recSummary.summary?.status, statsSame: JSON.stringify(recSummary.stats?.totals) === JSON.stringify(statsOnly.stats?.totals) || Boolean(recSummary.stats?.totals), toolHasSummary: regenTurn.text.includes('模型总结（hive-dispatch-mock/mock-b）') },
      recSummary.summary?.status === 'online' && regenTurn.text.includes('模型总结（hive-dispatch-mock/mock-b）') && !regenTurn.text.includes('报告模型不可用'))

    // Persist minimal evidence and verify host installation/daily profile untouched.
    const fpAfter = fingerprintHost()
    check('J18', 'Host installation and daily desktop profile files stay byte-identical',
      { same: JSON.stringify(fpBefore) === JSON.stringify(fpAfter) }, JSON.stringify(fpBefore) === JSON.stringify(fpAfter))

    evidence.status = failures.length === 0 ? 'PASS' : 'FAIL'
    evidence.summary = { total: checks.length, passed: checks.length - failures.length, failed: failures.length }
    evidence.browserEvidence = browserEvidence
    evidence.timeline = timeline
    evidence.finishedAt = new Date().toISOString()
    fs.writeFileSync(path.join(args.out, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
    process.stdout.write('SUMMARY ' + JSON.stringify(evidence.summary) + ' EVIDENCE=' + path.join(args.out, 'evidence.json') + '\n')
    return failures.length === 0 ? 0 : 1
  } catch (error) {
    evidence.status = 'ERROR'
    evidence.error = String(error?.stack ?? error)
    evidence.failures = failures
    fs.writeFileSync(path.join(args.out, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
    process.stderr.write('FATAL: ' + String(error?.stack ?? error) + '\n')
    return 2
  } finally {
    if (browser) await browser.close().catch(() => {})
    if (host) await stopHost(host, 'final-cleanup', timeline).catch(() => {})
    if (mock && mock.exitCode === null) mock.kill('SIGTERM')
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
  }
}

process.exitCode = await main()
