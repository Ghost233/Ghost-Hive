#!/usr/bin/env node
// Isolated end-to-end verification for Ghost-Hive #56 (T43c): native stop and
// explicit continue driven FROM THE TASK BOARD, on a REAL installed DSH Host
// with the native Web UI in an independent background tab of the shared test
// Chrome (127.0.0.1:39227). Reuses the T22 manual probe as the ground-truth
// control plane (spaces/intakes/executions/capacity are the production code);
// only the model route and the GitHub CLI are loopback fixtures.
//
// Acceptance mapped to checks:
//  - board stop == native stop: the T22 manual gate latches from the native
//    log, queued automatic instructions stay withdrawn, and old automatic
//    messages / read-only questioning never resume the issue;
//  - board continue resumes exactly once: repeated UI clicks never send twice
//    (client busy state + server-side native queue/log guard);
//  - an in-flight round keeps its seat (占位) until native quiescence;
//  - closing the board panel/tab changes no running state;
//  - existing board filters and the read-only space binding keep working.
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
const PROBE_DIR = path.join(REPO, 'scripts/hive-board-control-probe')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = process.env.PROBE_NODE ?? path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const PROFILE = 'hive-board-control'
const AGENT_BROWSER = process.env.AGENT_BROWSER_BIN ?? 'agent-browser'
const AGENT_BROWSER_SOCKET_DIR = process.env.AGENT_BROWSER_SOCKET_DIR ?? '/tmp/agent-browser'
const OWNER = 'acme-org'
const REPO_NAME = 'service'
const REPO_KEY = 'github.com/' + OWNER + '/' + REPO_NAME
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function parseArgs(argv) {
  const result = { out: path.join(REPO, 'docs/evidence-board-control'), keepTemp: false }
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
  fs.writeFileSync(path.join(checkout, 'README.md'), '# board-control fixture\n')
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

function mockEvents(logFile) {
  if (!fs.existsSync(logFile)) return []
  return fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(line => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean)
}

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
    '    title: ' + JSON.stringify('T43c board control') + ' + " #" + issueNumber,',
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

// ---------------------------------------------------------------------------
// Browser driver: reuses the shared test Chrome (127.0.0.1:39227) through
// agent-browser with an independent named background session; only this own
// tab is closed at the end.
class Browser {
  constructor(session) { this.session = session; this.targetId = null; this.env = { ...process.env, AGENT_BROWSER_SOCKET_DIR } }
  async raw(args) {
    const full = ['--session', this.session, ...(this.targetId ? ['--target-id', this.targetId] : []), ...args]
    const r = await execChecked(AGENT_BROWSER, full, { env: this.env })
    if (r.code !== 0) throw new Error('agent-browser ' + args[0] + ' failed: ' + (r.stderr || r.stdout).slice(0, 1500))
    return r.stdout
  }
  async open(url) {
    await this.raw(['open', url])
    const file = path.join(AGENT_BROWSER_SOCKET_DIR, this.session + '.target')
    const info = await waitUntil('browser target', () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null } })
    this.targetId = info.targetId
  }
  async snapshot() { return this.raw(['snapshot', '-i']) }
  async clickRef(ref) {
    try { await this.raw(['click', '@' + ref]) } catch {
      await this.raw(['scrollintoview', '@' + ref])
      await sleep(300)
      await this.raw(['click', '@' + ref])
    }
    await sleep(250)
  }
  async evalJs(code) {
    const out = (await this.raw(['eval', code])).trim()
    try { return JSON.parse(out) } catch { return out }
  }
  async bodyText() {
    const out = await this.evalJs('document.body.innerText')
    return typeof out === 'string' ? out : String(out)
  }
  async screenshot(file) { await this.raw(['screenshot', file]) }
  async pageErrors() { return this.raw(['errors']) }
  async consoleMessages() { return this.raw(['console']) }
  async close() { if (this.targetId) { try { await this.raw(['close']) } catch { /* already gone */ } this.targetId = null } }
}

const refOf = line => { const m = /\bref=(e\d+)/.exec(line ?? ''); if (!m) throw new Error('no ref in ' + line); return m[1] }

async function clickButton(browser, name, { timeout = 20_000 } = {}) {
  const snap = await waitUntil('button ' + name, async () => {
    const s = await browser.snapshot()
    const line = s.split('\n').find(l => l.includes('button "' + name + '"') && !l.includes('disabled'))
    return line ? s : null
  }, timeout)
  await browser.clickRef(refOf(snap.split('\n').find(l => l.includes('button "' + name + '"') && !l.includes('disabled'))))
}

async function waitRowButton(browser, marker, buttonText, timeoutMs = 30_000) {
  return waitUntil('row button ' + buttonText + ' for ' + marker, async () => {
    const found = await browser.evalJs('(() => {'
      + 'const rows = [...document.querySelectorAll("tr.hive-issue-row")];'
      + 'const row = rows.find(r => r.textContent.includes(' + JSON.stringify(marker) + '));'
      + 'if (!row) return JSON.stringify("no-row");'
      + 'return JSON.stringify([...row.querySelectorAll("button")].some(b => b.textContent.trim() === ' + JSON.stringify(buttonText) + ' && !b.disabled));'
      + '})()')
    return found === 'true'
  }, timeoutMs, 400)
}

async function dismissPreview(browser) {
  let snap = await waitUntil('first paint', async () => { const s = await browser.snapshot(); return s.includes('预览版说明') || s.includes('添加工作区') ? s : null })
  let quiet = 0
  for (let i = 0; i < 20 && quiet < 3; i++) {
    const line = snap.split('\n').find(l => l.includes('button "继续"') || l.includes('button "关闭"'))
    if (!line) { quiet += 1; await sleep(350); snap = await browser.snapshot(); continue }
    quiet = 0
    await browser.clickRef(refOf(line))
    await sleep(800)
    snap = await browser.snapshot()
  }
  return snap
}

async function openHiveBoard(browser) {
  const snap = await waitUntil('hive sidebar entry', async () => {
    const s = await browser.snapshot()
    return s.split('\n').some(l => l.includes('button "项目空间"')) ? s : null
  })
  await browser.clickRef(refOf(snap.split('\n').find(l => l.includes('button "项目空间"'))))
  await waitUntil('hive board tab', async () => {
    const s = await browser.snapshot()
    return s.includes('tab "任务看板"') || s.includes('button "任务看板"') ? s : null
  })
  // The first-run wizard (T53a) overlays the panel on a fresh DSH_HOME; skip it
  // as a real user would, so the board tabs and per-row controls are clickable.
  const wizardSnap = await browser.snapshot()
  const skipLine = wizardSnap.split('\n').find(l => (l.includes('button "跳过，稍后再补"') || l.includes('button "Skip and finish later"')) && !l.includes('disabled'))
  if (skipLine) {
    await browser.clickRef(refOf(skipLine))
    await sleep(600)
    await waitUntil('wizard dismissed', async () => (await browser.snapshot()).includes('任务看板') ? true : null)
  }
  const boardLine = (await browser.snapshot()).split('\n').find(l => (l.includes('tab "任务看板"') || l.includes('button "任务看板"')) && !l.includes('aria-selected=true'))
  if (boardLine) await browser.clickRef(refOf(boardLine))
  await sleep(500)
}

// Count visible issue rows / click a row-scoped button through the real DOM.
const ROW_COUNT_JS = "JSON.stringify(document.querySelectorAll('tr.hive-issue-row').length)"
function rowButtonJs(issueMarker, buttonText, { force = false } = {}) {
  return '(() => {'
    + 'const rows = [...document.querySelectorAll("tr.hive-issue-row")];'
    + 'const row = rows.find(r => r.textContent.includes(' + JSON.stringify(issueMarker) + '));'
    + 'if (!row) return JSON.stringify("no-row");'
    + 'const btn = [...row.querySelectorAll("button")].find(b => b.textContent.trim() === ' + JSON.stringify(buttonText) + (force ? '' : ' && !b.disabled') + ');'
    + 'if (!btn) return JSON.stringify("no-button");'
    + 'btn.click(); return JSON.stringify("clicked");'
    + '})()'
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { process.stdout.write('Usage: node scripts/run-board-control-check.mjs [--out <dir>] [--keep-temp]\n'); return 0 }
  const outDir = args.out
  const rawDir = path.join(outDir, 'raw')
  const shotsDir = path.join(outDir, 'screenshots')
  fs.rmSync(outDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })
  fs.mkdirSync(shotsDir, { recursive: true })

  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = path.join('/tmp', 'ghost-hive-board-control-' + runId)
  if (!temp.startsWith('/tmp/ghost-hive-board-control-')) throw new Error('unexpected temp path ' + temp)
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const workspace = path.join(temp, 'workspace')
  const documents = path.join(temp, 'documents')
  const stateDir = path.join(temp, 'probe-state')
  const binDir = path.join(temp, 'bin')
  const profileDir = path.join(dshHome, 'profiles/' + PROFILE)
  const overlayPath = path.join(temp, 'board-control.overlay.yml')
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
    HIVE_MANUAL_MOCK_KEY: mockKey, DSH_TELEMETRY_MODE: 'DISABLED',
  }
  let mock = null
  let host = null
  let browser = null
  let exitCode = 1
  let evidence = null
  try {
    mark('run_start', { runId, temp, outDir })
    const cliVersion = (await execChecked(NODE, [CLI, '--version'], { env: hostEnv })).stdout.trim()
    const installedManifest = JSON.parse(fs.readFileSync(path.join(INSTALL_DIR, 'package.json'), 'utf8'))
    const nodeVersion = (await execChecked(NODE, ['--version'], { env: hostEnv })).stdout.trim()
    const hostFingerprintBefore = fingerprintHost()
    mark('versions_recorded', { cli: cliVersion, node: nodeVersion })

    const init = await execChecked(NODE, [CLI, '--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { cwd: userHome, env: hostEnv })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const manifestPath = path.join(profileDir, 'package.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.dependencies ??= {}
    manifest.dependencies['@local/dsh-ghost-hive'] = 'file:' + PLUGIN_DIR
    manifest.dependencies['@local/hive-board-control-probe'] = 'file:' + PROBE_DIR
    for (const bundle of ['@local/dsh-ghost-hive', '@local/hive-board-control-probe']) if (!manifest.dsh.profile.bundles.includes(bundle)) manifest.dsh.profile.bundles.push(bundle)
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    fs.symlinkSync(PLUGIN_DIR, path.join(profileDir, 'node_modules/@local/dsh-ghost-hive'), 'dir')
    fs.symlinkSync(PROBE_DIR, path.join(profileDir, 'node_modules/@local/hive-board-control-probe'), 'dir')

    const checkout = await initFixture(workspace)
    // Seed the space binding BEFORE the Host boots so the production plugin
    // store loads it at open (the probe then drives that same store instance).
    const seeded = {
      version: 1,
      spaces: [{
        id: 'space-manual-probe',
        name: 'Hive Board Control Space',
        multiRepoMode: false,
        createdAt: '2026-12-22T00:00:00.000Z',
        updatedAt: '2026-12-22T00:00:00.000Z',
        repo: {
          workspaceId: 'ws-board-control-main',
          workspaceTitle: 'board control main checkout',
          workspacePath: checkout,
          repoName: REPO_NAME,
          displayName: REPO_NAME,
          remote: { name: 'origin', url: 'https://github.com/' + OWNER + '/' + REPO_NAME + '.git', host: 'github.com', owner: OWNER, repo: REPO_NAME },
          account: { status: 'verified', login: 'probe', host: 'github.com' },
          devBranch: { name: 'dev', source: 'local', ref: 'refs/heads/dev' },
          owner: { id: 'owner-board-control', role: 'repo-owner', displayName: 'Board Control Owner', createdAt: '2026-12-22T00:00:00.000Z', sessionId: null },
          boundAt: '2026-12-22T00:00:00.000Z',
        },
      }],
    }
    fs.writeFileSync(path.join(stateDir, 'spaces.json'), JSON.stringify(seeded, null, 2) + '\n', { mode: 0o600 })
    mark('fixture_ready', { checkout })

    const mockReadyFile = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-manual-llm.mjs'), '--port', '0', '--ready-file', mockReadyFile, '--log', mockLog, '--hold-file', holdFile, '--hold-match', 'service#,继续', '--hold-timeout', '90000'], {
      cwd: REPO, env: { PATH: hostEnv.PATH, HOME: userHome, HIVE_MANUAL_MOCK_KEY: mockKey }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    fs.writeFileSync(path.join(rawDir, 'mock-process.log'), '')
    mock.stdout.on('data', chunk => fs.appendFileSync(path.join(rawDir, 'mock-process.log'), chunk))
    mock.stderr.on('data', chunk => fs.appendFileSync(path.join(rawDir, 'mock-process.log'), chunk))
    const mockReady = await waitForFileLocal(mockReadyFile, 10_000)
    mark('mock_llm_ready', { pid: mockReady.pid, port: mockReady.port })

    const webPort = await getFreePort()
    const overlay = [
      '# Temporary overlay generated by scripts/run-board-control-check.mjs. Never copied to the daily profile.',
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
      '- id: dsh-ghost-hive',
      '  config:',
      '    stateDir: ' + JSON.stringify(stateDir),
      '- id: hive-board-control-probe',
      '  config:',
      '    stateDir: ' + JSON.stringify(stateDir),
      '    workspacePath: ' + JSON.stringify(checkout),
      '    spaceId: "space-manual-probe"',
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
    await api(control, 'POST', '/seed')
    mark('probe_seeded')
    const status0 = await api(control, 'GET', '/status')
    recordEvidence('probe-status-initial.json', status0)
    check('C01', 'Installed DSH boots with the production Hive bundles and the T22 probe control plane',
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
    const continueRequests = () => mockRequests(mockLog).filter(entry => entry.scenario === 'user-continue')
    const waitMock = (label, predicate, timeoutMs = 30_000) => waitUntil(label, async () => {
      const entries = mockRequests(mockLog)
      return predicate(entries) ? entries : false
    }, timeoutMs)
    const mockEventsNow = () => mockEvents(mockLog)
    const waitHeldRequest = (label, textMatch, timeoutMs = 30_000) => waitUntil(label, async () => {
      const entries = mockEventsNow()
      const request = [...entries].reverse().find(entry => entry.event === 'request' && entry.lastUserText.includes(textMatch))
      return request && entries.some(entry => entry.event === 'hold' && entry.seq === request.seq) ? request : false
    }, timeoutMs)
    const spacesHashBefore = sha256File(path.join(stateDir, 'spaces.json'))

    // ---- Phase 1: dispatch #7 through the production entry, resume baseline.
    const backfill1 = await api(control, 'POST', '/backfill')
    recordEvidence('backfill-1.json', backfill1)
    check('C02', '工单 #7 经生产补位入口派发到原生执行会话', backfill1.granted.length === 1 && backfill1.results.every(item => item.ok) && backfill1.granted[0].endsWith('#7'), { granted: backfill1.granted })
    const running = await waitSeat(7, 'held')
    const firstSessionId = running.sessionId
    recordEvidence('status-dispatched.json', running)
    const settled1 = await waitSeat(7, 'released')
    void settled1
    await api(control, 'POST', '/commit', { number: 7, message: 'feat: baseline progress' })
    await api(control, 'POST', '/backfill')
    await waitDelivery(7, 'hive-resume-7-1')
    await waitSeat(7, 'released')
    check('C03', 'T21 基线不受看板改动影响（hive-resume-7-1 正常续做）', resumePrompts().length === 1, { resumeKeys: resumePrompts().map(entry => (entry.lastUserText.match(/resume=(\S+)/) ?? [])[1]) })

    // ---- Phase 2: open the REAL task board from the shared test Chrome.
    const browserSession = 'hive-board-control-' + runId
    browser = new Browser(browserSession)
    await browser.open(host.getUrl())
    mark('browser_tab_open', { session: browserSession })
    await dismissPreview(browser)
    await openHiveBoard(browser)
    mark('hive_board_open')
    const boardShot1 = path.join(shotsDir, '01-board-dispatched.png')
    // The settled #7 has no held seat: no stop button until the next round holds.
    await clickButton(browser, '刷新')
    await sleep(600)
    await browser.screenshot(boardShot1)
    const stopCountBefore = (await browser.evalJs("JSON.stringify([...document.querySelectorAll('tr.hive-issue-row button')].filter(b => b.textContent.trim() === '停止').length)"))
    check('C04', '看板从侧栏打开并展示受管工单；席位未占时不提供停止按钮', Number(stopCountBefore) === 0, { stopButtons: stopCountBefore, shot: boardShot1 })

    // ---- Phase 3: board stop == native stop.
    fs.writeFileSync(holdFile, 'hold resume-2')
    await api(control, 'POST', '/commit', { number: 7, message: 'feat: evidence before board stop' })
    await api(control, 'POST', '/backfill')
    await waitHeldRequest('resume-2 request held by mock', 'resume=hive-resume-7-2')
    await waitSeat(7, 'held')
    await clickButton(browser, '刷新')
    await waitRowButton(browser, '#7 ', '停止')
    await browser.screenshot(path.join(shotsDir, '02-board-held.png'))
    await clickButton(browser, '停止')
    mark('board_stop_clicked')
    fs.rmSync(holdFile, { force: true })
    const stopped1 = await waitUntil('manual gate latched after BOARD stop', async () => {
      const record = await statusOf(7)
      return record.seat === 'released' && record.manualGate?.active === true ? record : false
    }, 60_000)
    recordEvidence('status-board-stop.json', stopped1)
    check('C05', '看板点击停止与原生停止一致：门闩落栓（reason=stopped），席位停稳后释放', stopped1.manualGate.active === true && stopped1.manualGate.reason === 'stopped' && stopped1.sessionId === firstSessionId, { manualGate: stopped1.manualGate, seat: stopped1.seat })
    const bodyAfterStop = await browser.bodyText()
    check('C06', '看板给出已发送原生停止的反馈', bodyAfterStop.includes('已发送原生停止'), { snippet: bodyAfterStop.slice(0, 400) })
    await clickButton(browser, '刷新')
    await sleep(600)
    await browser.screenshot(path.join(shotsDir, '03-board-gate-latched.png'))
    const continueVisible = await browser.evalJs('(() => {'
      + 'const rows = [...document.querySelectorAll("tr.hive-issue-row")];'
      + 'const row = rows.find(r => r.textContent.includes("#7 ") || /#7(?!\\d)/.test(r.textContent));'
      + 'if (!row) return JSON.stringify("no-row");'
      + 'return JSON.stringify([...row.querySelectorAll("button")].some(b => b.textContent.trim() === "继续"));'
      + '})()')
    check('C07', '门闩落栓后看板行提供「继续」按钮', continueVisible === 'true', { eval: continueVisible })

    // Old automatic messages must not resume: new evidence + backfill while gated.
    await api(control, 'POST', '/commit', { number: 7, message: 'feat: evidence while gated' })
    await api(control, 'POST', '/backfill')
    await sleep(2000)
    check('C08', '门闩期间旧自动消息不恢复推进（无 hive-resume-7-3）', await noDelivery(7, 'hive-resume-7-3') && resumePrompts().length === 2, { resumeKeys: resumePrompts().map(entry => (entry.lastUserText.match(/resume=(\S+)/) ?? [])[1]) })

    // ---- Phase 4: board continue resumes exactly once.
    // The first continue round is held by the mock (turn stays open), so the
    // duplicate click below deterministically hits the server guard while the
    // first board continue is still queued/running.
    fs.writeFileSync(holdFile, 'hold user-continue')
    const continueClicks = []
    continueClicks.push(await browser.evalJs(rowButtonJs('#7 ', '继续')))
    // The continue round's last user message is exactly 「继续」; wait until the
    // mock actually holds that request (turn stays open deterministically).
    await waitUntil('board continue round held by mock', async () => {
      const entries = mockEventsNow()
      const request = [...entries].reverse().find(entry => entry.event === 'request' && entry.scenario === 'user-continue')
      return request && entries.some(entry => entry.event === 'hold' && entry.seq === request.seq)
    }, 30_000)
    // Second click even if the client already disabled the button (force path
    // proves the SERVER guard never sends twice).
    continueClicks.push(await browser.evalJs(rowButtonJs('#7 ', '继续', { force: true })))
    mark('board_continue_clicked_twice', { clicks: continueClicks })
    await sleep(800)
    check('C11', '重复点击继续只发给模型一次（user-continue 请求恰为 1）', continueRequests().length === 1, { clicks: continueClicks, userContinueRequests: continueRequests().map(entry => entry.seq) })
    fs.rmSync(holdFile, { force: true })
    const lifted = await waitUntil('gate lifted by board continue', async () => {
      const record = await statusOf(7)
      return record.manualGate?.active === false && Number.isSafeInteger(record.manualGate?.untilSeq) ? record : false
    }, 60_000)
    recordEvidence('status-board-continue-lifted.json', lifted)
    check('C09', '看板继续解除门闩一次（untilSeq 记录消耗）', lifted.manualGate.active === false && Number.isSafeInteger(lifted.manualGate.untilSeq), { manualGate: lifted.manualGate })
    const resumed3 = await waitDelivery(7, 'hive-resume-7-3')
    await waitUntil('resume 7-3 reaches the model', async () => resumePrompts().some(entry => entry.lastUserText.includes('resume=hive-resume-7-3 ')) || null)
    check('C10', '解除后自动续做一次（hive-resume-7-3 交还原会话，仅一次）', resumed3.sessionId === firstSessionId && await noDelivery(7, 'hive-resume-7-4') && resumePrompts().length === 3, { sessionId: resumed3.sessionId })
    await waitSeat(7, 'released')
    await clickButton(browser, '刷新')
    await sleep(600)
    await browser.screenshot(path.join(shotsDir, '04-board-resumed.png'))

    // ---- Phase 5: an in-flight round keeps its seat (占位) until it settles.
    fs.writeFileSync(holdFile, 'hold resume-4')
    await api(control, 'POST', '/commit', { number: 7, message: 'feat: evidence before seat placeholder' })
    await api(control, 'POST', '/backfill')
    await waitHeldRequest('resume-4 request held by mock', 'resume=hive-resume-7-4')
    await waitSeat(7, 'held')
    await sleep(1500)
    const heldMidTurn = await statusOf(7)
    recordEvidence('status-held-mid-turn.json', heldMidTurn)
    check('C12', '回合内等待期间席位保持占用（未停稳不占新名额也不释放）', heldMidTurn.seat === 'held', { seat: heldMidTurn.seat, sessionId: heldMidTurn.sessionId })
    await clickButton(browser, '刷新')
    let stopVisible = 'missing'
    try {
      await waitRowButton(browser, '#7 ', '停止')
      stopVisible = 'visible'
    } catch (error) {
      stopVisible = 'missing: ' + error.message
      recordEvidence('phase5-board-diag.txt', 'probe=' + JSON.stringify(await statusOf(7)) + '\n--- body ---\n' + await browser.bodyText())
      throw error
    }
    await clickButton(browser, '停止')
    mark('board_stop_clicked_during_held_round')
    fs.rmSync(holdFile, { force: true })
    const settledAfterStop = await waitSeat(7, 'released', 90_000)
    recordEvidence('status-held-round-settled.json', settledAfterStop)
    const stoppedRound = settledAfterStop.deliveries.find(delivery => delivery.id === 'hive-resume-7-4')
    check('C13', '看板停止未停稳的回合：该轮以非 completed 结束，席位不随点击释放而随原生停稳证据释放（占位）',
      settledAfterStop.seat === 'released'
      && settledAfterStop.releaseReason?.startsWith('settled:')
      && typeof stoppedRound?.endKind === 'string'
      && stoppedRound.endKind !== 'completed',
      { releaseReason: settledAfterStop.releaseReason, round: stoppedRound, stopVisible })
    check('C14', '回合真正停稳后席位带证据释放', settledAfterStop.seat === 'released' && typeof settledAfterStop.releaseReason === 'string', { releaseReason: settledAfterStop.releaseReason })

    // ---- Phase 5b: the old-instruction race. A board continue is a genuine
    // user message: if the user explicitly stops again while it is claimed by
    // the host, the late completed turn must NOT clear the new gate; only a
    // fresh explicit continue resumes. Other queued user speech survives.
    fs.writeFileSync(holdFile, 'hold board-continue-K1')
    await clickButton(browser, '刷新')
    await waitRowButton(browser, '#7 ', '继续')
    const continuesBeforeK1 = continueRequests().length
    await browser.evalJs(rowButtonJs('#7 ', '继续'))
    await waitUntil('board continue K1 held by mock', async () => {
      const requests = continueRequests()
      if (requests.length !== continuesBeforeK1 + 1) return false
      const latest = requests.at(-1)
      return mockEventsNow().some(entry => entry.event === 'hold' && entry.seq === latest.seq)
    }, 30_000)
    const continuesWithK1 = continueRequests().length
    check('C25', '旧看板继续已投递并被宿主领取（模型挂起，回合仍开）', continuesWithK1 === continuesBeforeK1 + 1, { userContinueRequests: continuesWithK1 })
    const queuedQuestion = await api(control, 'POST', '/ask', { number: 7, text: '现在进度如何？' })
    mark('queued_user_question_behind_open_turn')
    await clickButton(browser, '停止')
    mark('second_board_stop_clicked_while_continue_claimed')
    const afterSecondStop = await statusOf(7)
    recordEvidence('status-second-stop.json', afterSecondStop)
    check('C26', '再次停止保留门闩并将旧继续键作废（已领取不可撤，停意独立于停稳）', afterSecondStop.manualGate?.active === true
      && (afterSecondStop.boardContinue?.status === 'superseded-by-stop' || afterSecondStop.boardContinue?.status === 'claimed'), {
      gate: afterSecondStop.manualGate, boardContinue: afterSecondStop.boardContinue,
    })
    fs.rmSync(holdFile, { force: true })
    await waitUntil('K1 hold released by mock', async () => {
      const entries = mockEventsNow()
      const request = [...entries].reverse().find(entry => entry.event === 'request' && entry.scenario === 'user-continue')
      return request && entries.some(entry => entry.event === 'hold-released' && entry.seq === request.seq)
    }, 30_000)
    await sleep(2500)
    const afterLateK1 = await statusOf(7)
    recordEvidence('status-late-continue-fold.json', afterLateK1)
    check('C27', '旧继续迟到完成仍停闩：其回合不解除新门闩', afterLateK1.manualGate?.active === true, { gate: afterLateK1.manualGate })
    const questionStillQueued = afterLateK1.queuedRequests?.includes(queuedQuestion.requestId) === true
    const questionDelivered = mockEventsNow().some(entry => entry.event === 'request' && entry.lastUserText === '现在进度如何？')
    check('C28', '其他用户排队发言不被停止撤回，精确读取原生排队键或实际模型收件',
      questionStillQueued || questionDelivered, { requestId: queuedQuestion.requestId, questionStillQueued, questionDelivered })
    await api(control, 'POST', '/commit', { number: 7, message: 'feat: evidence for continue after second stop' })
    await clickButton(browser, '刷新')
    await waitRowButton(browser, '#7 ', '继续')
    const continuesBefore = continueRequests().length
    const doubleClick = await browser.evalJs('(() => {'
      + 'const rows = [...document.querySelectorAll("tr.hive-issue-row")];'
      + 'const row = rows.find(r => r.textContent.includes("#7 "));'
      + 'if (!row) return JSON.stringify("no-row");'
      + 'const btn = [...row.querySelectorAll("button")].find(b => b.textContent.trim() === "继续" && !b.disabled);'
      + 'if (!btn) return JSON.stringify("no-button");'
      + 'btn.click(); btn.click(); return JSON.stringify("double-clicked");'
      + '})()')
    mark('same_instant_double_continue', { result: doubleClick })
    await waitUntil('fresh board continue reaches the model', async () => continueRequests().length >= continuesBefore + 1)
    const continuesAfterDouble = continueRequests().length
    check('C23', '同一瞬间双击继续在服务端只产生一次原生投递（持久门键串行化）', continuesAfterDouble === continuesBefore + 1, { before: continuesBefore, after: continuesAfterDouble, click: doubleClick })
    const liftedAgain = await waitUntil('gate lifted by the fresh explicit continue', async () => {
      const record = await statusOf(7)
      return record.manualGate?.active === false ? record : false
    }, 60_000)
    recordEvidence('status-fresh-continue-lifted.json', liftedAgain)
    const resumedRace = await waitDelivery(7, 'hive-resume-7-5')
    check('C29', '只有真实新明确继续才恢复：门闩解除且恰好续做一轮（hive-resume-7-5 交还原会话）', resumedRace.sessionId === firstSessionId && await noDelivery(7, 'hive-resume-7-6'), { sessionId: resumedRace.sessionId })
    await waitSeat(7, 'released')

    // ---- Phase 6: closing the board changes no running state.
    const beforeClose = await statusOf(7)
    const deliveriesBeforeClose = JSON.stringify(beforeClose.deliveries.map(delivery => ({ id: delivery.id, status: delivery.status })))
    await browser.close()
    browser = null
    mark('board_tab_closed')
    await sleep(2000)
    const afterClose = await statusOf(7)
    const deliveriesAfterClose = JSON.stringify(afterClose.deliveries.map(delivery => ({ id: delivery.id, status: delivery.status })))
    check('C15', '关闭看板标签不修改运行状态（席位/门闩/投递逐项一致）',
      afterClose.seat === beforeClose.seat
      && JSON.stringify(afterClose.manualGate) === JSON.stringify(beforeClose.manualGate)
      && deliveriesAfterClose === deliveriesBeforeClose,
      { before: { seat: beforeClose.seat, gate: beforeClose.manualGate }, after: { seat: afterClose.seat, gate: afterClose.manualGate } })

    // ---- Phase 7: existing board features keep working on a fresh tab.
    browser = new Browser(browserSession + '-re')
    await browser.open(host.getUrl())
    await dismissPreview(browser)
    await openHiveBoard(browser)
    mark('hive_board_reopened')
    const rowsAll = Number(await browser.evalJs(ROW_COUNT_JS))
    await browser.screenshot(path.join(shotsDir, '05-board-reopened.png'))

    // Status filter narrows the grouped rows (existing filter behaviour).
    const snap = await browser.snapshot()
    const filterLine = snap.split('\n').find(l => l.includes('combobox "状态"'))
    if (!filterLine) throw new Error('status filter combobox missing')
    await browser.raw(['select', '@' + refOf(filterLine), 'taken-over', '--by', 'value']).catch(async () => {
      await browser.raw(['select', '@' + refOf(filterLine), '已接管', '--by', 'label'])
    })
    await sleep(600)
    const rowsFiltered = Number(await browser.evalJs(ROW_COUNT_JS))
    recordEvidence('filter-row-counts.json', { rowsAll, rowsFiltered })
    check('C16', '看板既有筛选仍然有效（状态筛选收窄行数）', rowsAll === 5 && rowsFiltered === 4, { rowsAll, rowsFiltered })

    // Spaces tab still shows the binding read-only.
    const spacesTab = (await browser.snapshot()).split('\n').find(l => l.includes('tab "项目空间"') && !l.includes('aria-selected=true'))
    if (spacesTab) await browser.clickRef(refOf(spacesTab))
    await sleep(600)
    const spacesText = await browser.bodyText()
    await browser.screenshot(path.join(shotsDir, '06-spaces-readonly.png'))
    check('C17', '项目空间页绑定信息保持只读展示', spacesText.includes('acme-org/service') && spacesText.includes('开发分支'), { snippet: spacesText.slice(0, 300) })
    const spacesHashAfter = sha256File(path.join(stateDir, 'spaces.json'))
    check('C18', '看板停止/继续不改动空间绑定存储', spacesHashAfter === spacesHashBefore, { before: spacesHashBefore.slice(0, 16), after: spacesHashAfter.slice(0, 16) })

    // ---- Final: evidence integrity, resource cleanup.
    const ghCalls = fs.existsSync(ghLog) ? fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean).map(line => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean) : []
    check('C19', 'Gh 只读（issue view / user 登录核对），无任何写调用', ghCalls.every(call => (call.args[0] === 'issue' && call.args[1] === 'view') || call.args.join(' ') === 'api --hostname github.com user --jq .login'), { calls: ghCalls.slice(0, 20).map(call => call.args.join(' ')) })
    const pageErrors = await browser.pageErrors().catch(() => '')
    const consoleLog = await browser.consoleMessages().catch(() => '')
    recordEvidence('browser-errors.txt', String(pageErrors) + '\n--- console ---\n' + String(consoleLog))
    check('C20', '重开看板无页面脚本错误', !/Error|error/i.test(String(pageErrors).replace(/favicon|net::/g, '')), { pageErrors: String(pageErrors).slice(0, 400) })

    const hostFingerprintAfter = fingerprintHost()
    const hostUnchanged = JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter)
    check('C21', 'Installed DSH Host tree stays byte-identical', hostUnchanged, { before: hostFingerprintBefore.dshPackage.digest, after: hostFingerprintAfter.dshPackage.digest })

    await browser.close()
    browser = null
    mark('own_browser_tab_closed')

    const requests = mockRequests(mockLog)
    const seven = await statusOf(7)
    const hostStop = await stopHost(host)
    host = null
    let mockStop = null
    if (mock !== null && mock.exitCode === null) {
      mock.kill('SIGTERM')
      const result = await Promise.race([new Promise(resolve => mock.once('exit', (code, signal) => resolve({ code, signal }))), sleep(3000).then(() => 'timeout')])
      mockStop = result === 'timeout' ? { forcedKill: true } : { ...result, forcedKill: false }
    }
    mock = null
    const expectedKeys = ['hive-resume-7-1', 'hive-resume-7-2', 'hive-resume-7-3', 'hive-resume-7-4', 'hive-resume-7-5']
    check('C22', '续做投递键递进且各恰好登记一次', expectedKeys.every(key => requests.filter(entry => entry.lastUserText.includes('resume=' + key)).length === 1)
      && expectedKeys.every(key => seven.deliveries.filter(delivery => delivery.id === key).length === 1), {
      deliveries: seven.deliveries.map(delivery => ({ id: delivery.id, status: delivery.status })),
    })
    evidence = {
      runId, generatedAt: new Date().toISOString(),
      versions: { dsh: cliVersion, installedManifest: installedManifest.version, node: nodeVersion },
      isolation: { temp, dshHome, userHome, workspace, documents, stateDir, checkout, profileDir, overlayPath, browserSession },
      hostFingerprint: { before: hostFingerprintBefore, after: hostFingerprintAfter, unchanged: hostUnchanged },
      ghCalls,
      mockRequests: requests.map(entry => ({ seq: entry.seq, scenario: entry.scenario, lastUserText: entry.lastUserText.slice(0, 200) })),
      timeline, checks,
      summary: { total: checks.length, passed: checks.filter(item => item.pass).length, failed: failures },
      hostStop, mockStop,
      boundaries: [
        'The model backend is a deterministic loopback stub; real provider behavior is not covered.',
        'Only one local Host process, one synthetic Git checkout and issue #7 worktrees are used.',
        'Executor work arrives as an explicit probe control input (real git commits); the model never writes code.',
        'Board stop/continue were driven through the real Web UI in an independent background tab of the shared test Chrome; only that own tab was closed.',
        'Subagent-tree quiescence uses the same native barrier as the seat-release path (T19); no subagent round was spawned in this scenario.',
        'Sessions without a managed registration are never read or touched by the settle listener.',
      ],
    }
    exitCode = failures.length === 0 ? 0 : 1
  } catch (error) {
    evidence = { runId, generatedAt: new Date().toISOString(), error: String(error?.stack ?? error), timeline, checks, summary: { total: checks.length, passed: checks.filter(item => item.pass).length, failed: failures } }
    exitCode = 1
  } finally {
    if (browser !== null) { try { await browser.close() } catch { /* best effort: own tab only */ } }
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

main().then(code => { process.exitCode = code }, error => { console.error(error); process.exitCode = 1 })
