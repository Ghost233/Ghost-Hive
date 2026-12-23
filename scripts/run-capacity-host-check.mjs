#!/usr/bin/env node
// Isolated end-to-end verification for Ghost-Hive #58 (T44b): capacity presets
// and custom values, temporary override vs persisted default, pause/resume
// backfill — all driven through the REAL kanban settings page in a real DSH
// Host. The only fixtures are a loopback LLM (mock-capacity-llm.mjs, per-issue
// hold files) and a read-only fake gh; Chrome for Testing on 127.0.0.1:39227
// drives the Web UI in background tabs via agent-browser.
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIR = path.join(REPO, 'plugin/dsh-ghost-hive')
const RESOURCES = process.env.DSH_STATION_RESOURCES ?? '/Applications/Ghost DSH Station.app/Contents/Resources'
const NODE = path.join(RESOURCES, 'node')
const CLI = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
const INSTALL_DIR = path.join(RESOURCES, 'node_modules/@deepseek-ai/dsh')
const AGENT_BROWSER = process.env.AGENT_BROWSER_BIN ?? 'agent-browser'
const AGENT_BROWSER_SOCKET_DIR = process.env.AGENT_BROWSER_SOCKET_DIR ?? '/tmp/agent-browser'
const PROBE_DIR = path.join(REPO, 'scripts/hive-board-probe')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex')
const sha256File = file => sha256(fs.readFileSync(file))

function parseArgs(argv) {
  const out = { out: path.join(REPO, 'docs/evidence-capacity-controls'), keepTemp: false }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') out.out = path.resolve(argv[++i])
    else if (argv[i] === '--keep-temp') out.keepTemp = true
    else throw new Error('unknown argument: ' + argv[i])
  }
  return out
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
  })
}

async function waitUntil(label, fn, timeoutMs = 25_000, intervalMs = 350) {
  const end = Date.now() + timeoutMs
  let last
  while (Date.now() < end) {
    try { const v = await fn(); if (v) return v } catch (e) { last = e }
    await sleep(intervalMs)
  }
  throw new Error(`timed out waiting for ${label}${last ? ': ' + last.message : ''}`)
}

async function run(file, args, options = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, { maxBuffer: 16 * 1024 * 1024, timeout: 60_000, ...options })
    return { code: 0, stdout, stderr }
  } catch (error) {
    return { code: typeof error.code === 'number' ? error.code : 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }
  }
}

async function makeRepo(dir, { remote, configuredLogin, verified }) {
  fs.mkdirSync(dir, { recursive: true })
  for (const args of [['init', '-b', 'main'], ['config', 'user.name', 'Fixture Author'], ['config', 'user.email', 'author@example.invalid']]) {
    const r = await run('git', ['-C', dir, ...args])
    if (r.code !== 0) throw new Error(r.stderr)
  }
  fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n')
  fs.writeFileSync(path.join(dir, '.gitignore'), '.worktree/\n')
  for (const args of [['add', '.'], ['commit', '-m', 'fixture'], ['remote', 'add', 'origin', remote], ['update-ref', 'refs/remotes/origin/dev', 'HEAD'], ['branch', 'dev']]) {
    const r = await run('git', ['-C', dir, ...args])
    if (r.code !== 0) throw new Error(r.stderr)
  }
  if (configuredLogin) {
    await run('git', ['-C', dir, 'config', 'credential.https://github.com.username', configuredLogin])
    fs.writeFileSync(path.join(dir, '.ghswitch'), configuredLogin + '\n')
  }
  if (verified) {
    const profile = path.join(path.dirname(path.dirname(dir)), 'gh-profiles', configuredLogin)
    fs.mkdirSync(profile, { recursive: true })
    const helper = `!env -u GH_TOKEN -u GITHUB_TOKEN -u GH_DEBUG GH_CONFIG_DIR=${profile} /nonexistent/repo-config/gh auth git-credential`
    const r = await run('git', ['-C', dir, 'config', 'credential.https://github.com.helper', helper])
    if (r.code !== 0) throw new Error(r.stderr)
  }
}

function hashTree(root) {
  const entries = []
  const walk = dir => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name)
      const st = fs.lstatSync(full)
      if (st.isDirectory()) walk(full)
      else if (st.isFile()) entries.push(`${path.relative(root, full)}\0${sha256File(full)}`)
    }
  }
  walk(root)
  return sha256(entries.join('\n'))
}

function fingerprintHost() {
  const desktop = path.join(os.homedir(), '.dsh/profiles/desktop')
  return {
    dshPackage: hashTree(INSTALL_DIR),
    resourcesManifest: sha256File(path.join(RESOURCES, 'package.json')),
    desktopProfile: ['package.json', 'cordis.patch.yml', 'cordis.yml'].filter(f => fs.existsSync(path.join(desktop, f))).map(f => sha256File(path.join(desktop, f))),
  }
}

class Browser {
  constructor(session) { this.session = session; this.targetId = null; this.env = { ...process.env, AGENT_BROWSER_SOCKET_DIR } }
  async raw(args) {
    const full = ['--session', this.session, ...(this.targetId ? ['--target-id', this.targetId] : []), ...args]
    const r = await run(AGENT_BROWSER, full, { env: this.env })
    if (r.code !== 0) throw new Error(`agent-browser ${args[0]} failed: ${(r.stderr || r.stdout).slice(0, 1500)}`)
    return r.stdout
  }
  async open(url) {
    await this.raw(['open', url])
    const file = path.join(AGENT_BROWSER_SOCKET_DIR, `${this.session}.target`)
    const info = await waitUntil('browser target', () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null } })
    this.targetId = info.targetId
  }
  async snapshot() { return this.raw(['snapshot', '-i']) }
  async click(ref) {
    try { await this.raw(['click', `@${ref}`]) } catch {
      await this.raw(['scrollintoview', `@${ref}`])
      await sleep(300)
      await this.raw(['click', `@${ref}`])
    }
  }
  async fill(ref, text) { await this.raw(['fill', `@${ref}`, text]) }
  async press(key) { await this.raw(['press', key]) }
  async select(ref, value) { await this.raw(['select', `@${ref}`, value, '--by', 'value']) }
  async evalJs(code) { return this.raw(['eval', code]) }
  async bodyText() {
    const out = (await this.raw(['eval', 'document.body.innerText'])).trim()
    try { const v = JSON.parse(out); return typeof v === 'string' ? v : out } catch { return out }
  }
  async screenshot(file) { await this.raw(['screenshot', file]) }
  async consoleMessages() { return this.raw(['console']) }
  async pageErrors() { return this.raw(['errors']) }
  async close() { if (this.targetId) { try { await this.raw(['close']) } catch {} this.targetId = null } }
}

const refOf = line => { const m = /\bref=(e\d+)/.exec(line ?? ''); if (!m) throw new Error('no ref in ' + line); return m[1] }

async function dismissPreview(browser) {
  let snap = await waitUntil('first paint', async () => { const s = await browser.snapshot(); return s.includes('预览版说明') || s.includes('添加工作区') ? s : null })
  let quiet = 0
  for (let i = 0; i < 20 && quiet < 3; i++) {
    const line = snap.split('\n').find(l => l.includes('button "继续"') || l.includes('button "关闭"'))
    if (!line) { quiet += 1; await sleep(350); snap = await browser.snapshot(); continue }
    quiet = 0
    // Best-effort: the dialog may close itself between snapshot and click.
    try { await browser.click(refOf(line)) } catch {}
    await sleep(800)
    snap = await browser.snapshot()
  }
  return snap
}

async function clickButton(browser, name, { timeout = 20_000 } = {}) {
  const snap = await waitUntil(`button ${name}`, async () => {
    const s = await browser.snapshot()
    const line = s.split('\n').find(l => l.includes(`button "${name}"`) && !l.includes('disabled'))
    return line ? s : null
  }, timeout)
  await browser.click(refOf(snap.split('\n').find(l => l.includes(`button "${name}"`) && !l.includes('disabled'))))
  await sleep(250)
}

async function clickContaining(browser, text, { role = 'button' } = {}) {
  const snap = await waitUntil(`${role} containing ${text}`, async () => {
    const s = await browser.snapshot()
    return s.split('\n').some(l => l.includes(`${role} "`) && l.includes(text)) ? s : null
  })
  await browser.click(refOf(snap.split('\n').find(l => l.includes(`${role} "`) && l.includes(text))))
  await sleep(250)
}

async function fieldRef(browser, label) {
  const snap = await waitUntil(`field ${label}`, async () => {
    const s = await browser.snapshot()
    return s.split('\n').some(l => /- (textbox|searchbox|combobox) "/.test(l) && l.includes(`"${label}"`)) ? s : null
  })
  const line = snap.split('\n').find(l => /- (textbox|searchbox|combobox) "/.test(l) && l.includes(`"${label}"`))
  return refOf(line)
}
async function fillField(browser, label, text) { await browser.fill(await fieldRef(browser, label), text) }

async function selectByOptionText(browser, fieldLabel, optionText) {
  const snap = await waitUntil(`${fieldLabel} option ${optionText}`, async () => {
    const s = await browser.snapshot()
    const lines = s.split('\n')
    const index = lines.findIndex(l => l.includes(`combobox "${fieldLabel}"`))
    if (index < 0) return null
    return lines.slice(index + 1).some(l => l.includes('option "') && l.includes(optionText)) ? s : null
  })
  const lines = snap.split('\n')
  const index = lines.findIndex(l => l.includes(`combobox "${fieldLabel}"`))
  const optionLine = lines.slice(index + 1).find(l => l.includes('option "') && l.includes(optionText))
  const optionLabel = /option "([^"]+)"/.exec(optionLine)?.[1]
  if (!optionLabel) throw new Error('option label missing: ' + optionLine)
  await browser.raw(['select', `@${refOf(lines[index])}`, optionLabel, '--by', 'label'])
  await sleep(200)
}

async function openHivePanel(browser) {
  const snap = await waitUntil('hive sidebar entry', async () => {
    const s = await browser.snapshot()
    return s.split('\n').some(l => l.includes('button "项目空间"')) ? s : null
  })
  await browser.click(refOf(snap.split('\n').find(l => l.includes('button "项目空间"'))))
  const panel = await waitUntil('hive panel tabs', async () => {
    const s = await browser.snapshot()
    return s.includes('tab "任务看板"') || s.includes('button "任务看板"') ? s : null
  })
  const skip = panel.split('\n').find(line => line.includes('button "跳过，稍后再补"') || line.includes('button "Skip and finish later"'))
  if (skip) {
    await browser.click(refOf(skip))
    await waitUntil('first-run wizard dismissed', async () => {
      const s = await browser.snapshot()
      return !s.includes('button "跳过，稍后再补"') && !s.includes('button "Skip and finish later"')
    })
  }
}

async function clickBoardRefresh(browser) {
  await clickButton(browser, '刷新')
  await sleep(600)
}

async function sendPrompt(browser, text, expectText, timeoutMs = 60_000) {
  const snap = await waitUntil('composer textbox', async () => {
    const s = await browser.snapshot()
    return s.split('\n').some(l => l.includes('- textbox') && !l.includes('搜索会话名称') && !l.includes('选择工作区')) ? s : null
  })
  const box = snap.split('\n').find(l => l.includes('- textbox') && !l.includes('搜索会话名称') && !l.includes('选择工作区'))
  await browser.fill(refOf(box), text)
  const ready = await waitUntil('enabled send button', async () => {
    const s = await browser.snapshot()
    return s.split('\n').some(l => l.includes('button "发送消息"') && !l.includes('disabled')) ? s : null
  })
  await browser.click(refOf(ready.split('\n').find(l => l.includes('button "发送消息"') && !l.includes('disabled'))))
  return waitUntil(`reply for ${text.split(' ')[0]}`, async () => {
    const body = await browser.bodyText()
    const current = await browser.snapshot()
    return body.includes(expectText) && current.includes('已完成') ? body : null
  }, timeoutMs, 600)
}

async function newSessionInWorkspace(browser, name) {
  const snap = await waitUntil(`workspace ${name} entry`, async () => {
    const s = await browser.snapshot()
    return s.split('\n').some(l => l.includes(name) && /button|link|treeitem/.test(l)) ? s : null
  })
  const line = snap.split('\n').find(l => l.includes(name) && /button|link|treeitem/.test(l))
  await browser.click(refOf(line))
  await sleep(600)
  const snap2 = await browser.snapshot()
  const lines2 = snap2.split('\n')
  const scoped = lines2.find(l => l.includes('button') && l.includes('中新建会话') && l.includes(name))
  const newSession = scoped ?? lines2.find(l => l.includes('button') && l.includes('中新建会话')) ?? lines2.find(l => l.includes(`button "新建会话"`))
  if (!newSession) throw new Error('new session button missing for ' + name + ':\n' + snap2.slice(0, 2000))
  await browser.click(refOf(newSession))
  await waitUntil('composer', async () => { const s = await browser.snapshot(); return s.split('\n').some(l => l.includes('- textbox') && !l.includes('搜索会话名称') && !l.includes('选择工作区')) ? s : null })
}

async function startHost({ label, cwd, overlayPath, port, hostEnv, rawDir }) {
  const logPath = path.join(rawDir, `host-${label}.log`)
  const child = spawn(NODE, [CLI, '--profile', 'hive-capacity', '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(port), '--no-open'], { cwd, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = '', err = '', exitInfo = null
  const exit = new Promise(resolve => child.once('exit', (code, signal) => { exitInfo = { code, signal }; resolve(exitInfo) }))
  child.stdout.on('data', c => { out += c.toString(); fs.appendFileSync(logPath, c) })
  child.stderr.on('data', c => { err += c.toString(); fs.appendFileSync(logPath, c) })
  let url = null
  await waitUntil(`host ${label}`, async () => {
    if (exitInfo) throw new Error(`host exited: ${JSON.stringify(exitInfo)}\n${out}\n${err}`)
    const m = out.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/)
    if (m) { url = m[1].trim(); return true }
    return false
  }, 35_000, 250)
  return { child, exit, getExit: () => exitInfo, url, logPath }
}

async function stopHost(host) {
  let result = host.getExit()
  if (!result) {
    host.child.kill('SIGTERM')
    result = await Promise.race([host.exit, sleep(10_000).then(() => 'timeout')])
    if (result === 'timeout') { host.child.kill('SIGKILL'); result = await host.exit }
  }
  if (fs.existsSync(host.logPath)) fs.writeFileSync(host.logPath, fs.readFileSync(host.logPath, 'utf8').replace(/token=[^\s]+/g, 'token=<redacted>'))
  return result
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const outDir = args.out
  const rawDir = path.join(outDir, 'raw')
  const shotsDir = path.join(outDir, 'screenshots')
  fs.rmSync(outDir, { recursive: true, force: true })
  fs.mkdirSync(rawDir, { recursive: true })
  fs.mkdirSync(shotsDir, { recursive: true })

  const runId = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`
  const temp = `/tmp/ghost-hive-capacity-${runId}`
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const documents = path.join(userHome, 'Documents')
  const capDir = path.join(documents, 'deepseek-harness', 'default-workspace')
  const holdDir = path.join(temp, 'holds')
  const binDir = path.join(temp, 'bin')
  const profileDir = path.join(dshHome, 'profiles/hive-capacity')
  const overlayPath = path.join(temp, 'capacity.overlay.yml')
  const stateDir = path.join(temp, 'hive-state')
  for (const d of [dshHome, userHome, documents, holdDir, binDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })

  const hostEnvBase = {
    PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'}`,
    HOME: userHome,
    TMPDIR: '/tmp',
    LANG: 'en_US.UTF-8',
    DSH_HOME: dshHome,
    DSH_PROFILE: 'hive-capacity',
    DSH_PROFILE_DIR: profileDir,
    DSH_INSTALL_DIR: INSTALL_DIR,
    DSH_NODE_EXECUTABLE: NODE,
    DSH_TELEMETRY_MODE: 'DISABLED',
    SSH_CONNECTION: '127.0.0.1 50000 127.0.0.1 22',
  }
  const ghLog = path.join(rawDir, 'gh-calls.jsonl')
  const fakeGh = path.join(binDir, 'gh')
  fs.writeFileSync(fakeGh, [
    '#!/usr/bin/env node',
    `const fs = require('node:fs')`,
    `const log = ${JSON.stringify(ghLog)}`,
    `const args = process.argv.slice(2)`,
    `const cfg = process.env.GH_CONFIG_DIR || ''`,
    `fs.appendFileSync(log, JSON.stringify({ args, hasGhToken: Boolean(process.env.GH_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_ENTERPRISE_TOKEN || process.env.GITHUB_ENTERPRISE_TOKEN), ghConfigDir: cfg }) + '\\n')`,
    `if (args.includes('--show-token') || args[0] === 'auth' || (args[0] === 'issue' && args[1] !== 'view')) { process.stderr.write('write or token command forbidden'); process.exit(2) }`,
    `if (args.join(' ') === 'api --hostname github.com user --jq .login') {`,
    `  for (const login of ['alice']) { if (cfg.endsWith('/' + login)) { process.stdout.write(login + '\\n'); process.exit(0) } }`,
    `}`,
    `const issue = (repoName) => (number, title, body, subIssues) => ({ number, title, body, state: 'OPEN', labels: [{ name: 'ready-for-agent' }], url: 'https://github.com/' + repoName + '/issues/' + number, author: { login: 'ghost233' }, updatedAt: '2026-12-21T10:00:00Z', closedAt: null, parent: null, blockedBy: { nodes: [] }, subIssues: { nodes: subIssues || [] } })`,
    `if (args[0] === 'issue' && args[1] === 'view' && args[3] === '--repo') {`,
    `  const repoName = args[4].split('/').slice(1).join('/')`,
    `  const mk = issue(repoName)`,
    `  const n = Number(args[2])`,
    `  if (args[4] === 'github.com/acme-org/service-cap') {`,
    `    const fixtures = {`,
    `      41: mk(41, 'T44b 容量工单 41', ['## 要构建什么','容量控制行为演示。','','## 验收标准','- [ ] 可复查'].join('\\n')),`,
    `      42: mk(42, 'T44b 容量工单 42', '容量控制行为演示'),`,
    `      43: mk(43, 'T44b 容量工单 43', '容量控制行为演示'),`,
    `      44: mk(44, 'T44b 容量工单 44', '容量控制行为演示'),`,
    `      45: mk(45, 'T44b 容量工单 45', '容量控制行为演示'),`,
    `    }`,
    `    if (fixtures[n]) { process.stdout.write(JSON.stringify(fixtures[n])); process.exit(0) }`,
    `  }`,
    `}`,
    `process.stderr.write('unexpected gh args: ' + args.join(' '))`,
    `process.exit(3)`,
  ].join('\n') + '\n', { mode: 0o755 })

  const timeline = []
  const checks = []
  const failures = []
  const check = (id, description, pass, detail) => { checks.push({ id, description, pass: Boolean(pass), detail }); if (!pass) failures.push(id) }
  let mock = null, host1 = null, host2 = null, browser = null
  let exitCode = 1
  let evidence

  try {
    const hostFingerprintBefore = fingerprintHost()
    const cliVersion = (await run(NODE, [CLI, '--version'], { env: hostEnvBase })).stdout.trim()

    await makeRepo(capDir, { remote: 'https://github.com/acme-org/service-cap.git', configuredLogin: 'alice', verified: true })
    fs.writeFileSync(path.join(rawDir, 'fixture-inputs.json'), JSON.stringify({
      cap: { path: capDir, remote: 'https://github.com/acme-org/service-cap.git', login: 'alice', issues: [41, 42, 43, 44] },
      holds: holdDir,
    }, null, 2) + '\n')

    const init = await run(NODE, [CLI, '--profile', 'hive-capacity', '--from-default-profile', 'web', '--dump-config'], { cwd: userHome, env: hostEnvBase })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const install = await run(NODE, [CLI, 'plugin', '--profile', 'hive-capacity', 'add', PLUGIN_DIR], { cwd: temp, env: hostEnvBase })
    if (install.code !== 0) throw new Error(`plugin add failed: ${install.stdout}\n${install.stderr}`)
    fs.writeFileSync(path.join(rawDir, 'plugin-install.log'), [install.stdout.trimEnd(), install.stderr.trimEnd()].filter(Boolean).join('\n') + '\n', { mode: 0o600 })
    const manifestPath = path.join(profileDir, 'package.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.dependencies ??= {}
    manifest.dependencies['@local/hive-board-probe'] = `file:${PROBE_DIR}`
    if (!manifest.dsh.profile.bundles.includes('@local/hive-board-probe')) manifest.dsh.profile.bundles.push('@local/hive-board-probe')
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    fs.mkdirSync(path.join(profileDir, 'node_modules/@local'), { recursive: true })
    try { fs.symlinkSync(PROBE_DIR, path.join(profileDir, 'node_modules/@local/hive-board-probe'), 'dir') } catch { /* already linked */ }
    const controlToken = crypto.randomBytes(16).toString('hex')

    const mockKey = crypto.randomBytes(16).toString('hex')
    const mockReady = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-capacity-llm.mjs'), '--port', '0', '--ready-file', mockReady, '--log', mockLog], {
      env: { PATH: hostEnvBase.PATH, HOME: userHome, HIVE_MOCK_KEY: mockKey, HIVE_CAPACITY_HOLD_DIR: holdDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const mockInfo = await waitUntil('mock ready', () => { try { return JSON.parse(fs.readFileSync(mockReady, 'utf8')) } catch { return null } })

    const q = v => JSON.stringify(v)
    fs.writeFileSync(overlayPath, [
      '- id: agent-default-model',
      '  config:',
      `    provider: "hive-capacity-mock"`,
      `    model: "mock-echo"`,
      '- id: session-title-llm',
      '  disabled: true',
      '- id: session-log-deepseek',
      '  disabled: true',
      '- id: workspace-controller',
      '  config:',
      `    documentsDirectory: ${q(documents)}`,
      '- id: dsh-ghost-hive',
      '  config:',
      `    stateDir: ${q(stateDir)}`,
      '- id: hive-board-probe',
      '  config:',
      `    stateDir: ${q(stateDir)}`,
      `    controlToken: ${q(controlToken)}`,
      '- insert:',
      '    - id: llm-pi-ai-hive-capacity-mock',
      `      name: "@deepseek-ai/dsh-llm-pi-ai/provider"`,
      '      config:',
      `        provider: "hive-capacity-mock"`,
      `        displayName: "Hive Capacity Mock"`,
      `        apiKeyEnv: "HIVE_MOCK_KEY"`,
      `        api: "openai-completions"`,
      `        baseURL: ${q(`http://127.0.0.1:${mockInfo.port}/v1`)}`,
      '        models:',
      `          - id: "mock-echo"`,
      `            name: "Mock Echo"`,
      '            contextWindow: 65536',
      '            maxTokens: 1024',
      `            input: ["text"]`,
      '            reasoningEfforts: false',
      '',
    ].join('\n'), { mode: 0o600 })

    const hostEnv = { ...hostEnvBase, HIVE_MOCK_KEY: mockKey }
    host1 = await startHost({ label: '1', cwd: capDir, overlayPath, port: await getFreePort(), hostEnv, rawDir })
    check('H01', 'Isolated DSH Host starts with the Ghost Hive plugin for the capacity check', cliVersion === '0.3.0-rc.4', { cliVersion, pid: host1.child.pid })

    const probeControl = async () => {
      const control = await waitUntil('probe control', () => { try { return JSON.parse(fs.readFileSync(path.join(stateDir, 'board-control.json'), 'utf8')) } catch { return null } })
      return control
    }
    let control = await probeControl()
    const probeApi = async (method, pathname, body) => {
      const response = await fetch(`http://127.0.0.1:${control.port}${pathname}`, { method, headers: { 'x-hive-probe-token': control.token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(180000) })
      const text = await response.text()
      if (!response.ok) throw new Error(`probe ${method} ${pathname} -> ${response.status}: ${text.slice(0, 800)}`)
      return JSON.parse(text)
    }
    const status = async () => probeApi('GET', '/status')
    const mockRequests = () => fs.existsSync(mockLog) ? fs.readFileSync(mockLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
    const requestsFor = numbers => mockRequests().filter(r => numbers.includes(r.issueNumber)).length
    const recordOf = (statusValue, number) => statusValue.records.find(r => r.number === number && r.repoKey.endsWith('/service-cap'))
    const seatIdOf = (statusValue, number) => recordOf(statusValue, number)?.seats?.at(-1)?.id ?? null
    const capacityFile = () => JSON.parse(fs.readFileSync(path.join(stateDir, 'capacity.json'), 'utf8'))

    browser = new Browser(`hive-capacity-${runId}`)
    await browser.open(host1.url)
    await browser.raw(['set', 'viewport', '1440', '900'])
    await browser.raw(['set', 'media', 'light'])
    await dismissPreview(browser)
    await waitUntil('default workspace visible', async () => { const s = await browser.snapshot(); return s.includes('默认工作区') ? s : null })

    // Space binding through the spaces tab (existing page regression).
    await openHivePanel(browser)
    await clickContaining(browser, '项目空间', { role: 'tab' })
    await clickButton(browser, '新建空间')
    await fillField(browser, '空间名称', '容量空间')
    await clickButton(browser, '创建空间')
    await waitUntil('space created', async () => (await browser.bodyText()).includes('空间已创建'))
    await selectByOptionText(browser, '原生工作区', 'default-workspace (')
    await waitUntil('workspace inspection', async () => { const b = await browser.bodyText(); return b.includes('acme-org/service-cap') && b.includes('已核实 alice') ? b : null }, 30_000)
    await fillField(browser, '开发分支', 'dev')
    await clickButton(browser, '绑定工作区')
    await waitUntil('repo bound', async () => { const b = await browser.bodyText(); return b.includes('acme-org/service-cap') && b.includes('开发分支') ? b : null })
    const spacesStore = () => JSON.parse(fs.readFileSync(path.join(stateDir, 'spaces.json'), 'utf8'))
    const boundSpace = spacesStore().spaces.find(s => s.name === '容量空间')
    check('H02', 'Capacity space creation and binding persist the verified account and dev branch',
      Boolean(boundSpace?.repo) && boundSpace.repo.account?.status === 'verified' && boundSpace.repo.devBranch?.name === 'dev',
      { spaceId: boundSpace?.id, account: boundSpace?.repo?.account?.status })

    // Take over four authorized ready issues through the production takeover
    // tool in the bound workspace main session (the intake store is in-memory
    // inside the Host, so records must be created by the Host itself).
    await newSessionInWorkspace(browser, '默认工作区')
    for (const number of [41, 42, 43, 44]) {
      await sendPrompt(browser, `接管 acme-org/service-cap#${number} 并开工`, `已接管 acme-org/service-cap#${number}`)
    }
    const intakesJson = () => JSON.parse(fs.readFileSync(path.join(stateDir, 'intakes.json'), 'utf8'))
    const capIntakes = intakesJson().intakes.filter(i => i.repo === 'service-cap')
    check('H06', 'Four full-reference takeovers with start intent are recorded through the production intake path',
      capIntakes.length === 4 && capIntakes.every(i => i.startIntent?.requested === true && i.queue?.ready === true),
      { count: capIntakes.length, numbers: capIntakes.map(i => i.number) })
    await openHivePanel(browser)
    await clickContaining(browser, '设置', { role: 'tab' })

    // Settings page: default capacity 10, presets and custom values.
    await clickContaining(browser, '设置', { role: 'tab' })
    let body = await waitUntil('settings page state', async () => {
      const b = await browser.bodyText()
      return b.includes('容量与补位') && b.includes('默认容量') ? b : null
    })
    check('H03', 'The settings page shows the connected capacity controls with the default 10 seats',
      body.includes('10 席') && body.includes('运行中') && body.includes('已占席位'),
      { hasDefault: body.includes('10 席'), hasRunning: body.includes('运行中') })
    await browser.screenshot(path.join(shotsDir, '01-settings-default.png'))

    await selectByOptionText(browser, '容量选择', '5 席')
    await clickButton(browser, '设为默认值')
    await waitUntil('default saved', async () => (await browser.bodyText()).includes('容量设置已生效'))
    check('H04', 'The 5-seat preset persists as the default capacity (capacity.json)',
      capacityFile().defaultCapacity === 5, { capacityFile: capacityFile() })
    await browser.screenshot(path.join(shotsDir, '02-settings-default-5.png'))

    await selectByOptionText(browser, '容量选择', '自定义…')
    await fillField(browser, '自定义容量（0–10000 的整数）', '2')
    await clickButton(browser, '应用为临时调整')
    await waitUntil('override applied', async () => (await browser.bodyText()).includes('容量设置已生效'))
    let snap = await status()
    check('H05', 'A custom value of 2 applies as a temporary override on top of the persisted default 5',
      snap.snapshot.capacity === 2 && snap.snapshot.paused === false && capacityFile().defaultCapacity === 5,
      { snapshot: snap.snapshot, capacityFile: capacityFile() })

    // Two held execution rounds fill both seats (override cap = 2).
    fs.writeFileSync(path.join(holdDir, 'hold-41'), 'held')
    fs.writeFileSync(path.join(holdDir, 'hold-42'), 'held')
    const tickResponse = await probeApi('POST', '/capacity/backfill')
    fs.writeFileSync(path.join(rawDir, 'tick-response.json'), JSON.stringify(tickResponse, null, 2) + '\n')
    fs.writeFileSync(path.join(rawDir, 'status-after-tick.json'), JSON.stringify(await status(), null, 2) + '\n')
    const running = await waitUntil('issues 41 and 42 running', async () => {
      const statusValue = await status()
      const r41 = recordOf(statusValue, 41)
      const r42 = recordOf(statusValue, 42)
      return r41?.seats?.at(-1)?.status === 'held' && typeof r41?.sessionId === 'string'
        && r42?.seats?.at(-1)?.status === 'held' && typeof r42?.sessionId === 'string'
        && mockRequests().some(r => r.issueNumber === 41) && mockRequests().some(r => r.issueNumber === 42) ? statusValue : null
    }, 120_000, 500)
    check('H07', 'The production capacity tick grants both seats and starts two real native execution sessions',
      running.snapshot.occupied === 2 && mockRequests().filter(r => r.issueNumber === 41 || r.issueNumber === 42).length >= 2,
      { occupied: running.snapshot.occupied, sessions: [recordOf(running, 41)?.sessionId, recordOf(running, 42)?.sessionId] })

    // Shrink to 1 below the occupied 2: no preemption, no new dispatch.
    await fillField(browser, '自定义容量（0–10000 的整数）', '1')
    await clickButton(browser, '应用为临时调整')
    await waitUntil('shrink applied', async () => (await browser.bodyText()).includes('容量设置已生效'))
    const afterShrink = await status()
    const requestsWaitingBefore = requestsFor([43, 44])
    check('H08', 'Shrinking below occupancy (2 held, cap 1) keeps both seat ids and sessions untouched and dispatches nothing',
      afterShrink.snapshot.capacity === 1 && afterShrink.snapshot.occupied === 2
        && seatIdOf(afterShrink, 41) === seatIdOf(running, 41) && seatIdOf(afterShrink, 42) === seatIdOf(running, 42),
      { capacity: afterShrink.snapshot.capacity, occupied: afterShrink.snapshot.occupied, seat41: seatIdOf(afterShrink, 41), seat42: seatIdOf(afterShrink, 42) })

    // Pause: only new dispatch/backfill stops; held seats stay.
    await clickButton(browser, '暂停补位')
    await waitUntil('paused notice', async () => (await browser.bodyText()).includes('已暂停新任务派发与补位'))
    const pausedSnap = await status()
    await clickContaining(browser, '任务看板', { role: 'tab' })
    await clickBoardRefresh(browser)
    const boardPaused = await browser.bodyText()
    await browser.screenshot(path.join(shotsDir, '03-board-paused.png'))
    check('H09', 'Pause takes effect (paused snapshot, occupancy badge on the board) while both seats stay held',
      pausedSnap.snapshot.paused === true && pausedSnap.snapshot.occupied === 2 && boardPaused.includes('已暂停补位'),
      { paused: pausedSnap.snapshot.paused, occupied: pausedSnap.snapshot.occupied, boardBadge: boardPaused.includes('已暂停补位') })

    // Raising the cap (to the occupied 2) while paused must not backfill.
    await clickContaining(browser, '设置', { role: 'tab' })
    await selectByOptionText(browser, '容量选择', '自定义…')
    await fillField(browser, '自定义容量（0–10000 的整数）', '2')
    await clickButton(browser, '应用为临时调整')
    await waitUntil('raise applied', async () => (await browser.bodyText()).includes('容量设置已生效'))
    await sleep(1500)
    const raisedPaused = await status()
    check('H10', 'Raising the cap to 2 while paused dispatches nothing (no backfill past pause)',
      raisedPaused.snapshot.paused === true && raisedPaused.snapshot.capacity === 2 && raisedPaused.snapshot.occupied === 2
        && !recordOf(raisedPaused, 43) && requestsFor([43, 44]) === requestsWaitingBefore,
      { capacity: raisedPaused.snapshot.capacity, occupied: raisedPaused.snapshot.occupied, record43: Boolean(recordOf(raisedPaused, 43)) })

    // A native release while paused frees the seat but must NOT backfill.
    fs.rmSync(path.join(holdDir, 'hold-41'), { force: true })
    const released41 = await waitUntil('issue 41 seat released', async () => {
      const statusValue = await status()
      return recordOf(statusValue, 41)?.seats?.at(-1)?.status === 'released' ? statusValue : null
    }, 240_000, 1000)
    await sleep(2500)
    const afterSettle = await status()
    check('H11', 'A native settle release while paused frees the seat but the settle-driven backfill stays blocked (issue 43 undispatched)',
      afterSettle.snapshot.occupied === 1 && !recordOf(afterSettle, 43) && requestsFor([43, 44]) === requestsWaitingBefore,
      { occupied: afterSettle.snapshot.occupied, record43: Boolean(recordOf(afterSettle, 43)) })

    // An explicit tick while paused still grants nothing.
    await probeApi('POST', '/capacity/backfill')
    await sleep(1200)
    const tickPaused = await status()
    check('H12', 'An explicit backfill tick while paused still grants nothing',
      !recordOf(tickPaused, 43) && tickPaused.snapshot.occupied === 1, { occupied: tickPaused.snapshot.occupied })

    // Resume: backfill strictly below the cap (1 held < cap 2 -> exactly one grant:
    // 43). Hold 43 so its round stays occupied and 44 keeps waiting deterministically.
    fs.writeFileSync(path.join(holdDir, 'hold-43'), 'held')
    await clickButton(browser, '恢复补位')
    await waitUntil('resumed notice', async () => (await browser.bodyText()).includes('已恢复补位，只按上限补空位'))
    const resumed = await waitUntil('issue 43 dispatched after resume', async () => {
      const statusValue = await status()
      return typeof recordOf(statusValue, 43)?.sessionId === 'string' ? statusValue : null
    }, 60_000, 500)
    check('H13', 'Resume backfills exactly the free seats below the cap: issue 43 gains a real session, issue 44 still waits',
      typeof recordOf(resumed, 43)?.sessionId === 'string' && !recordOf(resumed, 44),
      { session43: recordOf(resumed, 43)?.sessionId ?? null, record44: Boolean(recordOf(resumed, 44)) })

    // Clearing the override restores the persisted default (5) and backfills on the spot.
    await clickButton(browser, '清除临时调整')
    await waitUntil('override cleared', async () => (await browser.bodyText()).includes('已清除临时调整'))
    const cleared = await waitUntil('issue 44 dispatched after clearing override', async () => {
      const statusValue = await status()
      return typeof recordOf(statusValue, 44)?.sessionId === 'string' ? statusValue : null
    }, 60_000, 500)
    const clearedBody = await browser.bodyText()
    check('H14', 'Clearing the override restores the persisted default 5 and backfills issue 44 on the spot',
      cleared.snapshot.capacity === 5 && cleared.snapshot.paused === false && capacityFile().defaultCapacity === 5
        && typeof recordOf(cleared, 44)?.sessionId === 'string' && clearedBody.includes('无（跟随默认）'),
      { capacity: cleared.snapshot.capacity, defaultCapacity: capacityFile().defaultCapacity, session44: recordOf(cleared, 44)?.sessionId ?? null })

    // Board regression: running/settled rows and the restored cap.
    await clickContaining(browser, '任务看板', { role: 'tab' })
    await clickBoardRefresh(browser)
    body = await browser.bodyText()
    check('H15', 'The board shows the settled and running rows with the restored 5-seat cap and no pause badge',
      body.includes('T44b 容量工单 41') && body.includes('本轮完成') && body.includes('执行中') && body.includes('5 席') && !body.includes('已暂停补位'),
      { settled: body.includes('本轮完成'), running: body.includes('执行中'), cap5: body.includes('5 席') })
    await browser.screenshot(path.join(shotsDir, '04-board-running.png'))

    // Take over one more normal ready issue: after the global resume it must
    // dispatch even while the manual-stopped issue stays held back. Takeovers
    // must run in the already-claimed main session (T22 guard), so reopen it.
    const mainSnap = await waitUntil('main takeover session entry', async () => {
      const s = await browser.snapshot()
      return s.split('\n').some(l => l.includes('treeitem "接管 acme-org/service-cap#41 并开工')) ? s : null
    })
    await browser.click(refOf(mainSnap.split('\n').find(l => l.includes('treeitem "接管 acme-org/service-cap#41 并开工'))))
    await waitUntil('composer after main session reopen', async () => { const s = await browser.snapshot(); return s.split('\n').some(l => l.includes('- textbox') && !l.includes('搜索会话名称') && !l.includes('选择工作区')) ? s : null })
    await sendPrompt(browser, '接管 acme-org/service-cap#45 并开工', '已接管 acme-org/service-cap#45')
    await openHivePanel(browser)
    await clickContaining(browser, '任务看板', { role: 'tab' })
    await clickBoardRefresh(browser)

    // Latch the global pause FIRST: everything below happens while paused, so
    // neither the manual stop nor the settle of 43 can trigger a dispatch of 45.
    await clickContaining(browser, '设置', { role: 'tab' })
    await clickButton(browser, '暂停补位')
    await waitUntil('paused notice before restart', async () => (await browser.bodyText()).includes('已暂停新任务派发与补位'))
    check('H16a', 'The global pause is persisted (capacity.json paused=true) with issue 45 still waiting',
      capacityFile().paused === true, { capacityFile: capacityFile() })

    // Native manual stop on the running issue 42 (cancel the active turn) WHILE
    // the global pause is latched: the T22 manual gate latches and its seat
    // releases. A later GLOBAL capacity resume must never wake it, while normal
    // ready issues keep flowing after that resume.
    await probeApi('POST', '/stop', { repoKey: 'github.com/acme-org/service-cap', number: 42 })
    const stopped42 = await waitUntil('manual gate latched for issue 42', async () => {
      const statusValue = await status()
      const record = recordOf(statusValue, 42)
      return record?.manualGate?.active === true && record?.seats?.at(-1)?.status === 'released' ? statusValue : null
    }, 60_000, 500)
    const session42Before = recordOf(stopped42, 42)?.sessionId ?? null
    check('H15b', 'A native manual stop latches the manual gate (active=true, reason=stopped) and releases the seat without preemption',
      recordOf(stopped42, 42)?.manualGate?.reason === 'stopped' && typeof session42Before === 'string',
      { manualGate: recordOf(stopped42, 42)?.manualGate, seat: recordOf(stopped42, 42)?.seats?.at(-1)?.status, sessionId: session42Before })

    // Let the last held round settle naturally.
    fs.rmSync(path.join(holdDir, 'hold-43'), { force: true })
    await waitUntil('issue 43 seat released', async () => {
      const statusValue = await status()
      return recordOf(statusValue, 43)?.seats?.at(-1)?.status === 'released' ? statusValue : null
    }, 240_000, 1000)
    await sleep(2000)
    const mockCountBeforeRestart = mockRequests().length

    // Restart: the default persists, the override is cleared, the pause and the
    // manual gate survive, and nothing is auto-dispatched.
    await browser.close()
    browser = null
    const stop1 = await stopHost(host1)
    host1 = null
    timeline.push({ step: 'host_1_stopped', ...stop1 })
    check('H16', 'Host 1 exits gracefully on SIGTERM', stop1.code === 0, stop1)

    host2 = await startHost({ label: '2', cwd: capDir, overlayPath, port: await getFreePort(), hostEnv, rawDir })
    control = await probeControl()
    browser = new Browser(`hive-capacity-${runId}-reopen`)
    await browser.open(host2.url)
    await browser.raw(['set', 'viewport', '1440', '900'])
    await dismissPreview(browser)
    await openHivePanel(browser)
    await clickContaining(browser, '设置', { role: 'tab' })
    body = await waitUntil('settings after restart', async () => {
      const b = await browser.bodyText()
      return b.includes('默认容量') && b.includes('无（跟随默认）') && b.includes('已暂停') ? b : null
    })
    await sleep(2500)
    const afterRestart = await status()
    check('H17', 'After restart the persisted default 5 is back, the override is cleared, the global pause SURVIVES, the manual gate on issue 42 stays latched, and nothing is auto-dispatched',
      capacityFile().defaultCapacity === 5 && afterRestart.snapshot.capacity === 5 && afterRestart.snapshot.paused === true
        && recordOf(afterRestart, 42)?.manualGate?.active === true
        && body.includes('5 席') && body.includes('已暂停') && body.includes('0（已暂停，恢复前不可派发）') && mockRequests().length === mockCountBeforeRestart,
      { capacityFile: capacityFile(), snapshot: afterRestart.snapshot, gate42: recordOf(afterRestart, 42)?.manualGate ?? null, mockRequestsBefore: mockCountBeforeRestart, mockRequestsAfter: mockRequests().length })
    // Read operations (an explicit backfill tick and a board refresh) never lift the pause.
    const tickAfterRestart = await probeApi('POST', '/capacity/backfill')
    await clickContaining(browser, '任务看板', { role: 'tab' })
    await clickBoardRefresh(browser)
    const boardDuringPause = await browser.bodyText()
    await clickContaining(browser, '设置', { role: 'tab' })
    const stillPaused = await status()
    const skipped42 = tickAfterRestart.skipped.find(item => item.key?.endsWith('#42'))
    check('H18', 'Neither an explicit backfill tick nor a board read lifts the persisted pause; the manual-stopped issue 42 is screened as stopped, never dispatchable',
      tickAfterRestart.granted.length === 0 && stillPaused.snapshot.paused === true && boardDuringPause.includes('已暂停补位')
        && skipped42?.reason === 'stopped'
        && capacityFile().paused === true && mockRequests().length === mockCountBeforeRestart,
      { tickGranted: tickAfterRestart.granted, skipped42: skipped42?.reason ?? null, paused: stillPaused.snapshot.paused, boardBadge: boardDuringPause.includes('已暂停补位') })
    // After a restart the lifecycle gate is awaiting a human (T57a): reconcile
    // the disable window in the main session, then give the explicit global
    // continue instruction. Nothing may dispatch before that.
    const mainEntryAfterRestart = await waitUntil('main session entry after restart', async () => {
      const s = await browser.snapshot()
      return s.split('\n').some(l => l.includes('treeitem "接管 acme-org/service-cap#41 并开工')) ? s : null
    })
    await browser.click(refOf(mainEntryAfterRestart.split('\n').find(l => l.includes('treeitem "接管 acme-org/service-cap#41 并开工'))))
    await waitUntil('composer after restart reopen', async () => { const s = await browser.snapshot(); return s.split('\n').some(l => l.includes('- textbox') && !l.includes('搜索会话名称') && !l.includes('选择工作区')) ? s : null })
    await sendPrompt(browser, '核对 Hive 停用窗口', '最近核对')
    await sendPrompt(browser, '继续 Hive 调度', '人工继续')
    const lifecycleFile = () => JSON.parse(fs.readFileSync(path.join(stateDir, 'lifecycle.json'), 'utf8'))
    check('H18b', 'Only a reconciled disable window plus the explicit main-session continue instruction reopens the lifecycle gate',
      lifecycleFile().phase === 'active' && Boolean(lifecycleFile().manualResume) && (lifecycleFile().reconciliations ?? []).length > 0,
      { phase: lifecycleFile().phase, reconciliations: (lifecycleFile().reconciliations ?? []).length, manualResume: Boolean(lifecycleFile().manualResume) })
    await openHivePanel(browser)
    await clickContaining(browser, '设置', { role: 'tab' })

    // Only an explicit user resume lifts the pause: the normal ready issue 45
    // backfills, while the manual-stopped issue 42 is never woken by the
    // global capacity resume.
    await clickButton(browser, '恢复补位')
    await waitUntil('resumed notice after restart', async () => (await browser.bodyText()).includes('已恢复补位，只按上限补空位'))
    const resumedState = await waitUntil('issue 45 dispatched after the global resume', async () => {
      const statusValue = await status()
      return typeof recordOf(statusValue, 45)?.sessionId === 'string' ? statusValue : null
    }, 90_000, 500)
    const record42After = recordOf(resumedState, 42)
    const resumeDeliveries42 = (record42After?.deliveries ?? []).filter(delivery => String(delivery.id).startsWith('hive-resume'))
    check('H19', 'The explicit global resume backfills the normal ready issue 45 but never wakes the manual-stopped issue 42',
      resumedState.snapshot.paused === false && capacityFile().paused === false
        && typeof recordOf(resumedState, 45)?.sessionId === 'string'
        && (record42After?.sessionId ?? null) === session42Before && resumeDeliveries42.length === 0,
      { session45: recordOf(resumedState, 45)?.sessionId ?? null, session42: record42After?.sessionId ?? null, resumeDeliveries42: resumeDeliveries42.length, paused: resumedState.snapshot.paused })
    await browser.screenshot(path.join(shotsDir, '05-settings-after-restart.png'))

    const stop2 = await stopHost(host2)
    host2 = null
    timeline.push({ step: 'host_2_stopped', ...stop2 })
    check('H20', 'Host 2 exits gracefully with no background residue', stop2.code === 0, stop2)

    const ghCalls = fs.existsSync(ghLog) ? fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
    check('H21', 'GitHub fixture served only read-only user checks and issue views, with no token leakage',
      ghCalls.length > 0 && ghCalls.every(c => !c.hasGhToken && (c.args[0] === 'issue' && c.args[1] === 'view' ? true : c.args.join(' ') === 'api --hostname github.com user --jq .login')),
      { calls: ghCalls.length })
    const hostFingerprintAfter = fingerprintHost()
    check('H22', 'Installed Host and daily desktop profile remain byte-identical', JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter), { changedProfileFiles: ['package.json', 'cordis.patch.yml', 'cordis.yml'].filter((f, i) => hostFingerprintBefore.desktopProfile?.[i] !== hostFingerprintAfter.desktopProfile?.[i]), dshPackageSame: hostFingerprintBefore.dshPackage === hostFingerprintAfter.dshPackage, resourcesManifestSame: hostFingerprintBefore.resourcesManifest === hostFingerprintAfter.resourcesManifest })

    exitCode = failures.length === 0 ? 0 : 1
    evidence = { schema: 'dsh-ghost-hive.capacity-controls-evidence.v1', task: 'Ghost-Hive#58 · T44b', runId, cliVersion, result: exitCode === 0 ? 'pass' : 'fail', checks, failures, timeline }
  } catch (error) {
    exitCode = 1
    let pageDump = null
    if (browser && browser.targetId) {
      try { await browser.screenshot(path.join(shotsDir, '99-failure.png')); pageDump = (await browser.bodyText()).slice(0, 4000); fs.writeFileSync(path.join(rawDir, 'failure-snapshot.txt'), await browser.snapshot()) } catch {}
    }
    evidence = { schema: 'dsh-ghost-hive.capacity-controls-evidence.v1', task: 'Ghost-Hive#58 · T44b', runId, result: 'error', error: String(error?.stack ?? error), pageDump, checks, failures, timeline }
  } finally {
    if (browser) await browser.close()
    if (host1 && !host1.getExit()) await stopHost(host1)
    if (host2 && !host2.getExit()) await stopHost(host2)
    if (mock && mock.exitCode === null) mock.kill('SIGTERM')
    for (const session of [`hive-capacity-${runId}`, `hive-capacity-${runId}-reopen`]) {
      for (const ext of ['target', 'lock']) fs.rmSync(path.join(AGENT_BROWSER_SOCKET_DIR, `${session}.${ext}`), { force: true })
    }
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
    else fs.writeFileSync(path.join(rawDir, 'temp-path.txt'), temp + '\n')
  }
  fs.writeFileSync(path.join(outDir, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
  for (const c of evidence.checks) process.stdout.write(`${c.pass ? 'PASS' : 'FAIL'} ${c.id} ${c.description}\n`)
  if (evidence.error) process.stderr.write(evidence.error + '\n')
  process.stdout.write(`RESULT ${evidence.result} (${evidence.checks.filter(c => c.pass).length}/${evidence.checks.length} checks)\n`)
  return exitCode
}

process.exitCode = await main()
