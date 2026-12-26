#!/usr/bin/env node
// Isolated end-to-end verification for Ghost-Hive #128 (M1 · bind an empty coordination repo).
// Uses the real installed DSH Host, native Web UI, native tool pipeline, native workspace
// registry and durable storage; only the loopback model route and gh facts are local fixtures.
// Evidence defaults to a fresh temp directory and never writes the repository or real GitHub.

import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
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

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex')
const sha256File = file => sha256(fs.readFileSync(file))

function parseArgs(argv) {
  const out = { out: path.join(os.tmpdir(), `ghost-hive-empty-evidence-${Date.now()}`), keepTemp: false }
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

async function makeRepo(dir, { remote, configuredLogin, verified, empty = false }) {
  fs.mkdirSync(dir, { recursive: true })
  for (const args of [['init', '-b', 'main'], ['config', 'user.name', 'Fixture Author'], ['config', 'user.email', 'author@example.invalid']]) {
    const r = await run('git', ['-C', dir, ...args])
    if (r.code !== 0) throw new Error(r.stderr)
  }
  if (!empty) fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n')
  const populate = empty ? [] : [['add', 'README.md'], ['commit', '-m', 'fixture'], ['update-ref', 'refs/remotes/origin/dev', 'HEAD']]
  for (const args of [['remote', 'add', 'origin', remote], ...populate]) {
    const r = await run('git', ['-C', dir, ...args])
    if (r.code !== 0) throw new Error(r.stderr)
  }
  if (configuredLogin) {
    await run('git', ['-C', dir, 'config', 'credential.https://github.com.username', configuredLogin])
    if (!empty) fs.writeFileSync(path.join(dir, '.ghswitch'), configuredLogin + '\n')
  }
  if (verified) {
    const profile = path.join(path.dirname(dir), 'gh-profiles', configuredLogin)
    fs.mkdirSync(profile, { recursive: true })
    const helper = `!env -u GH_TOKEN -u GITHUB_TOKEN -u GH_DEBUG GH_CONFIG_DIR=${profile} /nonexistent/repo-config/gh auth git-credential`
    const r = await run('git', ['-C', dir, 'config', 'credential.https://github.com.helper', helper])
    if (r.code !== 0) throw new Error(r.stderr)
  }
  const head = empty ? null : (await run('git', ['-C', dir, 'rev-parse', 'HEAD'])).stdout.trim()
  return { head }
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
  async check(ref) { await this.raw(['check', `@${ref}`]) }
  async select(ref, value) { await this.raw(['select', `@${ref}`, value, '--by', 'value']) }
  async evalJs(code) { return this.raw(['eval', code]) }
  async reopen() { await this.raw(['reload']); await sleep(800) }
  async bodyText() {
    const out = (await this.raw(['eval', 'document.body.innerText'])).trim()
    try { const v = JSON.parse(out); return typeof v === 'string' ? v : out } catch { return out }
  }
  async screenshot(file) { await this.raw(['screenshot', file]) }
  async close() { if (this.targetId) { try { await this.raw(['close']) } catch {} this.targetId = null } }
}

const refOf = line => { const m = /\bref=(e\d+)/.exec(line ?? ''); if (!m) throw new Error('no ref in ' + line); return m[1] }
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
async function checkField(browser, label) {
  const snap = await waitUntil(`checkbox ${label}`, async () => {
    const s = await browser.snapshot()
    return s.split('\n').some(l => l.includes(`checkbox "${label}"`)) ? s : null
  })
  await browser.check(refOf(snap.split('\n').find(l => l.includes(`checkbox "${label}"`))))
}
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
  let panel = await browser.snapshot()
  const skipLine = panel.split('\n').find(l => l.includes('button "跳过，稍后再补"') && !l.includes('disabled'))
  if (skipLine) { await browser.click(refOf(skipLine)); await sleep(600); panel = await browser.snapshot() }
  const tabLine = panel.split('\n').find(l => l.includes('tab "项目空间"'))
  if (tabLine) { await browser.click(refOf(tabLine)); await sleep(400) }
  await waitUntil('hive panel title', async () => {
    const s = await browser.snapshot()
    return s.includes('heading "项目空间"') ? s : null
  })
}
async function dismissPreview(browser) {
  let snap = await waitUntil('first paint', async () => { const s = await browser.snapshot(); return s.includes('预览版说明') || s.includes('添加工作区') ? s : null })
  let quiet = 0
  for (let i = 0; i < 20 && quiet < 3; i++) {
    const line = snap.split('\n').find(l => l.includes('button "继续"') || l.includes('button "关闭"'))
    if (!line) { quiet += 1; await sleep(350); snap = await browser.snapshot(); continue }
    quiet = 0
    // The intro/preview dialog can advance between the snapshot and the click; a
    // vanished button is not a test failure, just a stale reference.
    try { await browser.click(refOf(line)) } catch {}
    await sleep(800)
    snap = await browser.snapshot()
  }
  return snap
}
function composerRef(snap) {
  const line = snap.split('\n').find(l => l.includes('- textbox') && !l.includes('搜索会话名称') && !l.includes('选择工作区'))
  if (!line) throw new Error('composer not found:\n' + snap)
  return refOf(line)
}
async function waitComposer(browser) {
  return waitUntil('composer textbox', async () => {
    const s = await browser.snapshot()
    try { composerRef(s); return s } catch { return null }
  })
}
async function sendPrompt(browser, text, expectText, timeoutMs = 35_000) {
  let snap = await waitComposer(browser)
  await browser.fill(composerRef(snap), text)
  snap = await waitUntil('enabled send button', async () => {
    const s = await browser.snapshot()
    return s.split('\n').some(l => l.includes('button "发送消息"') && !l.includes('disabled')) ? s : null
  })
  await browser.click(refOf(snap.split('\n').find(l => l.includes('button "发送消息"') && !l.includes('disabled'))))
  process.stdout.write(`→ ${text.split(' ')[0]}\n`)
  return waitUntil(`reply for ${text}`, async () => {
    const body = await browser.bodyText()
    const current = await browser.snapshot()
    return body.includes(expectText) && current.includes('已完成') ? { body, snapshot: current } : null
  }, timeoutMs, 500)
}

async function addNativeWorkspace(browser, dir) {
  const snap = await waitUntil('add workspace button', async () => {
    const s = await browser.snapshot()
    return s.split('\n').some(l => l.includes('button "添加工作区"')) ? s : null
  })
  await browser.click(refOf(snap.split('\n').find(l => l.includes('button "添加工作区"'))))
  const dialog = await waitUntil('directory browser dialog', async () => {
    const s = await browser.snapshot()
    return (s.includes('选择工作区目录') || s.includes('选择文件夹')) ? s : null
  }).catch(async e => { throw new Error(e.message + '\nSNAPSHOT:\n' + await browser.snapshot()) })
  const editLine = dialog.split('\n').find(l => l.includes('button "编辑路径"'))
  if (editLine) await browser.click(refOf(editLine))
  const inputSnap = await waitUntil('path input', async () => {
    const s = await browser.snapshot()
    return s.split('\n').some(l => l.includes('- textbox "编辑路径"')) ? s : null
  })
  await browser.fill(refOf(inputSnap.split('\n').find(l => l.includes('- textbox "编辑路径"'))), dir)
  await browser.press('Enter')
  const openSnap = await waitUntil('open selected directory', async () => {
    const s = await browser.snapshot()
    return s.split('\n').some(l => l.includes('button "打开"') && !l.includes('disabled')) ? s : null
  })
  await browser.click(refOf(openSnap.split('\n').find(l => l.includes('button "打开"') && !l.includes('disabled'))))
  await waitUntil(`workspace ${path.basename(dir)} registered`, async () => {
    const s = await browser.snapshot()
    return !s.includes('选择工作区目录') && !s.includes('选择文件夹') && s.includes(path.basename(dir)) ? s : null
  })
}

async function startHost({ label, cwd, overlayPath, port, hostEnv, rawDir }) {
  const logPath = path.join(rawDir, `host-${label}.log`)
  const child = spawn(NODE, [CLI, '--profile', 'hive-empty', '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(port), '--no-open'], { cwd, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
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
  if (fs.existsSync(host.logPath)) {
    fs.writeFileSync(host.logPath, fs.readFileSync(host.logPath, 'utf8').replace(/token=[^\s]+/g, 'token=<redacted>'))
  }
  return result
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const { ensureEmptyOutputDirectory } = await import('./lib/reuse-output.mjs')
  const outDir = ensureEmptyOutputDirectory(args.out)
  const rawDir = path.join(outDir, 'raw')
  const shotsDir = path.join(outDir, 'screenshots')
  fs.mkdirSync(rawDir, { recursive: true })
  fs.mkdirSync(shotsDir, { recursive: true })

  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  const temp = path.join(os.tmpdir(), 'ghost-hive-empty-check-' + runId)
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const documents = path.join(userHome, 'Documents')
  const externalRoot = path.join(temp, 'external')
  const uiCoordDir = path.join(documents, 'deepseek-harness', 'default-workspace')
  const toolCoordDir = path.join(externalRoot, 'coord-tool')
  const unverifiedCoordDir = path.join(externalRoot, 'coord-unverified')
  const serviceToolDir = path.join(externalRoot, 'service-tool')
  const serviceUiDir = path.join(externalRoot, 'service-ui')
  const binDir = path.join(temp, 'bin')
  const profileDir = path.join(dshHome, 'profiles/hive-empty')
  const overlayPath = path.join(temp, 'empty.overlay.yml')
  const stateDir = path.join(temp, 'hive-state')
  const storeFile = path.join(stateDir, 'spaces.json')
  for (const d of [dshHome, userHome, documents, externalRoot, binDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })
  fs.mkdirSync(path.join(documents, 'deepseek-harness'), { recursive: true })

  const hostEnvBase = {
    PATH: binDir + ':' + (process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'),
    HOME: userHome,
    TMPDIR: '/tmp',
    LANG: 'en_US.UTF-8',
    DSH_HOME: dshHome,
    DSH_PROFILE: 'hive-empty',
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
    "const fs = require('node:fs')",
    'const log = ' + JSON.stringify(ghLog),
    'const args = process.argv.slice(2)',
    "const cfg = process.env.GH_CONFIG_DIR || ''",
    "fs.appendFileSync(log, JSON.stringify({ args, hasGhToken: Boolean(process.env.GH_TOKEN || process.env.GITHUB_TOKEN), ghConfigDir: cfg }) + '\\n')",
    "if (args.includes('--show-token')) { process.stderr.write('token flag forbidden'); process.exit(2) }",
    "if (args.join(' ') === 'api --hostname github.com user --jq .login') {",
    "  for (const login of ['alice', 'bob', 'carol', 'dave']) {",
    "    if (cfg.endsWith('/' + login)) { process.stdout.write(login + '\\n'); process.exit(0) }",
    '  }',
    '}',
    "if (args[0] === 'issue' && args[1] === 'view' && args[3] === '--repo') {",
    "  const repo = args[4]; const number = Number(args[2]);",
    "  const link = (repoName, n) => ({ number: n, title: '前置工单', state: 'OPEN', url: 'https://github.com/' + repoName + '/issues/' + n });",
    "  const issue = (n, title, labels, body, blockedBy = []) => ({ number: n, title, state: 'OPEN', body, labels: labels.map(name => ({ name })), url: 'https://' + repo + '/issues/' + n, author: { login: 'fixture' }, updatedAt: '2026-12-22T01:00:00Z', closedAt: null, parent: null, blockedBy: { nodes: blockedBy, totalCount: blockedBy.length }, subIssues: { nodes: [], totalCount: 0 } });",
    "  if (repo === 'github.com/acme-org/hive-coord' && number === 101) { process.stdout.write(JSON.stringify(issue(101, '结算接口扩展', ['business-change'], ['业务变更: 结算接口增加退款字段', '互斥资源: db-migration', '涉及文件: src/api.ts'].join('\\n'), [link('acme-org/service-alpha', 201)]))); process.exit(0) }",
    "  if (repo === 'github.com/acme-org/hive-coord' && number === 102) { process.stdout.write(JSON.stringify(issue(102, '队列实现替换', ['major-technical'], '涉及文件: src/api.ts'))); process.exit(0) }",
    "  if (repo === 'github.com/acme-org/service-alpha' && number === 201) { process.stdout.write(JSON.stringify(issue(201, '数据迁移脚本', [], ['互斥资源: db-migration', '涉及文件: src/migration.ts'].join('\\n')))); process.exit(0) }",
    "  if (repo === 'github.com/acme-org/service-alpha' && number === 202) { process.stdout.write(JSON.stringify(issue(202, '端口调整', [], '互斥资源: port-8080'))); process.exit(0) }",
    '}',
    "process.stdout.write(JSON.stringify({ hosts: {} }))",
  ].join('\n') + '\n', { mode: 0o755 })

  const checks = []
  const failures = []
  const check = (id, description, pass, detail) => { checks.push({ id, description, pass: Boolean(pass), detail }); if (!pass) failures.push(id) }
  const readStore = () => JSON.parse(fs.readFileSync(storeFile, 'utf8'))
  let mock = null, host1 = null, host2 = null, browser = null
  let exitCode = 1
  let evidence

  try {
    const hostFingerprintBefore = fingerprintHost()
    const cliVersion = (await run(NODE, [CLI, '--version'], { env: hostEnvBase })).stdout.trim()
    await makeRepo(uiCoordDir, { remote: 'https://github.com/acme-org/hive-coord.git', configuredLogin: 'alice', verified: true, empty: true })
    await makeRepo(toolCoordDir, { remote: 'https://github.com/acme-org/empty-coord-tool.git', configuredLogin: 'carol', verified: true, empty: true })
    await makeRepo(unverifiedCoordDir, { remote: 'https://github.com/acme-org/empty-coord-unverified.git', configuredLogin: 'eve', verified: true, empty: true })
    await makeRepo(serviceToolDir, { remote: 'https://github.com/acme-org/service.git', configuredLogin: 'bob', verified: true })
    await makeRepo(serviceUiDir, { remote: 'https://github.com/acme-org/service-alpha.git', configuredLogin: 'dave', verified: true })

    const init = await run(NODE, [CLI, '--profile', 'hive-empty', '--from-default-profile', 'web', '--dump-config'], { cwd: userHome, env: hostEnvBase })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const install = await run(NODE, [CLI, 'plugin', '--profile', 'hive-empty', 'add', PLUGIN_DIR], { cwd: temp, env: hostEnvBase })
    if (install.code !== 0) throw new Error('plugin add failed: ' + install.stdout + '\n' + install.stderr)

    const mockKey = crypto.randomBytes(16).toString('hex')
    const mockReady = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-llm.mjs'), '--port', '0', '--ready-file', mockReady, '--log', mockLog], {
      env: {
        PATH: hostEnvBase.PATH,
        HOME: userHome,
        HIVE_MOCK_KEY: mockKey,
        HIVE_WORKSPACE_PATHS: JSON.stringify({ coordA: toolCoordDir, serviceA: serviceToolDir, serviceUi: serviceUiDir, alpha: uiCoordDir, coord: toolCoordDir, service: serviceToolDir }),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const mockInfo = await waitUntil('mock ready', () => { try { return JSON.parse(fs.readFileSync(mockReady, 'utf8')) } catch { return null } })

    const q = value => JSON.stringify(value)
    const provider = 'hive-empty-mock'
    fs.writeFileSync(overlayPath, [
      '- id: agent-default-model',
      '  config:',
      '    provider: "' + provider + '"',
      '    model: "mock-echo"',
      '- id: session-title-llm',
      '  disabled: true',
      '- id: session-log-deepseek',
      '  disabled: true',
      '- id: workspace-controller',
      '  config:',
      '    documentsDirectory: ' + q(documents),
      '- id: dsh-ghost-hive',
      '  config:',
      '    stateDir: ' + q(stateDir),
      '- insert:',
      '    - id: llm-pi-ai-hive-empty-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "' + provider + '"',
      '        displayName: "Hive Empty Mock"',
      '        apiKeyEnv: "HIVE_MOCK_KEY"',
      '        api: "openai-completions"',
      '        baseURL: ' + q('http://127.0.0.1:' + mockInfo.port + '/v1'),
      '        models:',
      '          - id: "mock-echo"',
      '            name: "Mock Echo"',
      '            contextWindow: 65536',
      '            maxTokens: 1024',
      '            input: ["text"]',
      '            reasoningEfforts: false',
      '',
    ].join('\n'), { mode: 0o600 })

    const hostEnv = { ...hostEnvBase, HIVE_MOCK_KEY: mockKey }
    host1 = await startHost({ label: '1', cwd: uiCoordDir, overlayPath, port: await getFreePort(), hostEnv, rawDir })
    check('E01', 'Isolated DSH Host starts with this worktree plugin and an empty native workspace', Boolean(cliVersion) && Boolean(host1.url), { cliVersion, pid: host1.child.pid })

    browser = new Browser('hive-empty-' + runId)
    await browser.open(host1.url)
    await dismissPreview(browser)
    await waitUntil('default workspace visible', async () => { const s = await browser.snapshot(); return s.includes('默认工作区') ? s : null })
    let snap = await browser.snapshot()
    let newSession = snap.split('\n').find(l => l.includes('button') && l.includes('中新建会话'))
    if (!newSession) newSession = snap.split('\n').find(l => l.includes('button "新建会话"'))
    if (!newSession) throw new Error('new session button missing')
    await browser.click(refOf(newSession))
    await waitUntil('blank composer', () => waitComposer(browser))
    for (const dir of [toolCoordDir, unverifiedCoordDir, serviceToolDir, serviceUiDir]) await addNativeWorkspace(browser, dir)

    // Native tool path: real user session issues tool calls through the installed Host.
    await sendPrompt(browser, 'HIVE-MR-CREATE-A 创建工具多仓空间', '已创建多仓协作空间')
    const enabledTool = await sendPrompt(browser, 'HIVE-MR-ENABLE-A 用工具绑定无提交无分支的协调仓库', '主会话归属：协调仓 acme-org/empty-coord-tool', 60_000)
    let store = readStore()
    const toolSpace = store.spaces.find(s => s.name === 'Work A 多仓空间')
    const toolRepo = toolSpace && toolSpace.coordinationRepo
    check('E02', 'hive_enable_multi_repo binds an empty verified coordination repo without owner or branch',
      Boolean(toolRepo) && toolSpace.multiRepoMode === true && toolSpace.repo === null && toolRepo.owner === null && toolRepo.devBranch === null && toolRepo.account.status === 'verified' && toolRepo.account.login === 'carol' && toolRepo.remote.owner === 'acme-org' && toolRepo.remote.repo === 'empty-coord-tool' && toolRepo.workspacePath === fs.realpathSync(toolCoordDir) && enabledTool.body.includes('开发分支：不适用（空协调仓无需开发分支）') && enabledTool.body.includes('负责人：不设'),
      { coordinationRepo: toolRepo && { workspacePath: toolRepo.workspacePath, owner: toolRepo.owner, devBranch: toolRepo.devBranch, login: toolRepo.account.login } })
    const toolMain = await sendPrompt(browser, 'HIVE-MR-RESOLVE-MAIN-A 查询空协调仓主单归属', '主单 #17 归属', 60_000)
    check('E03', 'Main issue resolution returns the empty coordination repo with no owner identity', toolMain.body.includes('acme-org/empty-coord-tool') && toolMain.body.includes('负责人 不设（协调仓）'), { tail: toolMain.body.slice(-600) })
    const toolBiz = await sendPrompt(browser, 'HIVE-MR-BIND-A1 用工具绑定带分支的业务仓库', '已核实 bob', 60_000)
    store = readStore()
    const toolBound = store.spaces.find(s => s.id === toolSpace.id)
    check('E04', 'Business binding through the tool still requires and verifies its development branch and keeps an owner', toolBound.businessRepos.length === 1 && toolBound.businessRepos[0].devBranch.name === 'origin/dev' && toolBound.businessRepos[0].devBranch.source === 'remote' && toolBound.businessRepos[0].owner.role === 'repo-owner' && toolBound.coordinationRepo.owner === null && toolBiz.body.includes('acme-org/service'),
      { business: toolBound.businessRepos.map(r => ({ owner: r.owner.role, branch: r.devBranch.name, source: r.devBranch.source })) })
    const toolResolvedBiz = await sendPrompt(browser, 'HIVE-MR-RESOLVE-BIZ-A 查询业务单负责人', '业务单 #17 归属', 60_000)
    check('E05', 'Business issue resolution still returns its own owner identity', toolResolvedBiz.body.includes('acme-org/service') && toolResolvedBiz.body.includes('负责人 owner-'), { tail: toolResolvedBiz.body.slice(-600) })
    await browser.screenshot(path.join(shotsDir, '00-tool-empty-coord.png'))

    // Native Web UI path: first the verified empty repo, then rejection of an unverified empty repo.
    await openHivePanel(browser)
    await clickButton(browser, '新建空间')
    await fillField(browser, '空间名称', '空协调界面空间')
    await checkField(browser, '启用多仓协作模式')
    await clickButton(browser, '创建空间')
    await waitUntil('ui space created', async () => (await browser.bodyText()).includes('空协调界面空间'))
    await selectByOptionText(browser, '原生工作区', 'default-workspace (')
    await waitUntil('empty coordination facts', async () => { const b = await browser.bodyText(); return b.includes('acme-org/hive-coord') && b.includes('已核实 alice') && b.includes('空仓库无提交、无分支时可作为协调仓绑定') ? b : null }, 30_000)
    snap = await browser.snapshot()
    check('E06', 'UI recognizes the empty verified workspace and offers no development-branch field for coordination binding', !snap.split('\n').some(l => /- (textbox|combobox) "开发分支"/.test(l)) && !(await browser.bodyText()).includes('未配置 origin'), { facts: (await browser.bodyText()).slice(-500) })
    await clickButton(browser, '协调工作区')
    await waitUntil('ui coordination saved', async () => { const b = await browser.bodyText(); return b.includes('协调仓 1') && b.includes('不适用（协调仓无需开发分支）') && b.includes('不设（协调仓只承载主单与关联，不设负责人）') ? b : null }, 30_000)
    store = readStore()
    const uiSpace = store.spaces.find(s => s.name === '空协调界面空间')
    const uiRepo = uiSpace && uiSpace.coordinationRepo
    check('E07', 'UI binding persists verified empty coordination repo with owner null and devBranch null', Boolean(uiRepo) && uiSpace.multiRepoMode === true && uiRepo.owner === null && uiRepo.devBranch === null && uiRepo.account.status === 'verified' && uiRepo.account.login === 'alice' && uiRepo.remote.repo === 'hive-coord' && uiRepo.workspacePath === fs.realpathSync(uiCoordDir),
      { coordinationRepo: uiRepo && { owner: uiRepo.owner, devBranch: uiRepo.devBranch, login: uiRepo.account.login } })
    await browser.screenshot(path.join(shotsDir, '01-ui-empty-coord-bound.png'))

    await clickButton(browser, '绑定业务工作区')
    await selectByOptionText(browser, '原生工作区', 'service-ui (')
    await waitUntil('ui business facts', async () => { const b = await browser.bodyText(); return b.includes('acme-org/service-alpha') && b.includes('已核实 dave') && b.includes('开发分支') ? b : null }, 30_000)
    await fillField(browser, '开发分支', 'origin/dev')
    await fillField(browser, '仓库显示名', '界面业务仓')
    await clickButton(browser, '绑定工作区')
    await waitUntil('ui business bound', async () => (await browser.bodyText()).includes('界面业务仓'), 30_000)
    store = readStore()
    const uiBound = store.spaces.find(s => s.id === uiSpace.id)
    const uiBiz = uiBound.businessRepos[0]
    check('E08', 'UI business binding still requires a real dev branch and keeps the business owner while coordination stays ownerless', uiBound.businessRepos.length === 1 && uiBound.businessRepos[0].displayName === '界面业务仓' && uiBound.businessRepos[0].devBranch.name === 'origin/dev' && uiBound.businessRepos[0].owner.role === 'repo-owner' && uiBound.coordinationRepo.owner === null && uiBound.coordinationRepo.devBranch === null,
      { business: { owner: uiBound.businessRepos[0].owner.role, branch: uiBound.businessRepos[0].devBranch.name, login: uiBound.businessRepos[0].account.login } })
    await browser.screenshot(path.join(shotsDir, '02-ui-business-bound.png'))

    await clickButton(browser, '新建空间')
    await fillField(browser, '空间名称', '未核实协调空间')
    await checkField(browser, '启用多仓协作模式')
    await clickButton(browser, '创建空间')
    await waitUntil('unverified space created', async () => (await browser.bodyText()).includes('未核实协调空间'))
    await selectByOptionText(browser, '原生工作区', 'coord-unverified (')
    await waitUntil('unverified facts', async () => { const b = await browser.bodyText(); return b.includes('acme-org/empty-coord-unverified') && b.includes('配置值未验证 eve') ? b : null }, 30_000)
    await clickButton(browser, '协调工作区')
    const unverifiedBody = await waitUntil('ui identity rejection', async () => { const b = await browser.bodyText(); return b.includes('账号身份尚未核实') ? b : null }, 25_000)
    store = readStore()
    const unverifiedSpace = store.spaces.find(s => s.name === '未核实协调空间')
    check('E09', 'UI refuses to bind when coordination identity cannot be verified', unverifiedBody.includes('协调仓库账号身份尚未核实，未绑定') && unverifiedSpace.coordinationRepo === null && unverifiedSpace.repo === null, { coordinationRepo: unverifiedSpace.coordinationRepo })
    await browser.screenshot(path.join(shotsDir, '03-ui-unverified-rejected.png'))

    // Manager chat works in the empty coordination workspace and consults the business owner across repos.
    await clickContaining(browser, '空协调界面空间')
    await waitUntil('ui space detail selected', async () => { const b = await browser.bodyText(); return b.includes('空协调界面空间') && b.includes('与主管聊天') ? b : null })
    await clickButton(browser, '与主管聊天')
    await waitUntil('manager session opened', async () => {
      const s = await browser.snapshot()
      const b = await browser.bodyText()
      return !b.includes('heading "项目空间"') && s.split('\n').some(l => l.includes('- textbox') && !l.includes('搜索会话名称') && !l.includes('选择工作区')) ? s : null
    }, 35_000)
    store = readStore()
    const managerId = store.spaces.find(s => s.id === uiSpace.id).managerSessionId
    check('E10', 'Chat with manager creates a manager session in the empty coordination workspace without a branch or owner', typeof managerId === 'string' && managerId.length > 0 && store.spaces.find(s => s.id === uiSpace.id).coordinationRepo.owner === null, { managerSessionId: managerId })
    const took = await sendPrompt(browser, '接管 acme-org/hive-coord#101 并开工', '已接管 acme-org/hive-coord#101', 60_000)
    const intakeFile = path.join(stateDir, 'intakes.json')
    const intakeRaw = fs.existsSync(intakeFile) ? fs.readFileSync(intakeFile, 'utf8') : '{}'
    const intakeParsed = JSON.parse(intakeRaw)
    const intakeRecords = Array.isArray(intakeParsed.intakes) ? intakeParsed.intakes : []
    const mainIntake = intakeRecords.find(r => r.number === 101 && r.repo === 'hive-coord')
    check('E10b', 'Manager takes over the cross-repo main issue from the empty coordination workspace with start intent', Boolean(mainIntake) && mainIntake.mainSessionId === managerId && mainIntake.startIntent?.requested === true && took.body.includes('已接管 acme-org/hive-coord#101') && took.body.includes('已要求开工'), { intake: mainIntake && { key: mainIntake.key, mainSessionId: mainIntake.mainSessionId, startIntent: mainIntake.startIntent?.requested, title: mainIntake.title } })
    const managerList = await sendPrompt(browser, 'HIVE-MR-LIST 主管跟进：列出全部项目空间', 'Work A 多仓空间', 50_000)
    check('E11', 'Manager follows up from the empty coordination workspace and lists all bound spaces without a branch or owner', managerList.body.includes('Work A 多仓空间') && managerList.body.includes('空协调界面空间') && managerList.body.includes('负责人：不设（协调仓只承载主单与关联，无开发席位）'), { tail: managerList.body.slice(-900) })
    await browser.screenshot(path.join(shotsDir, '04-manager-before-restart.png'))

    // Business owner is usable: its UI card opens a draft in the business workspace, then routes the owner reply back.
    await openHivePanel(browser)
    await clickContaining(browser, '空协调界面空间')
    await waitUntil('business card visible', async () => { const b = await browser.bodyText(); return b.includes('界面业务仓') && b.includes('咨询负责人') ? b : null }, 25_000)
    await clickButton(browser, '咨询负责人')
    await waitUntil('business consult draft opens', async () => {
      const s = await browser.snapshot()
      const b = await browser.bodyText()
      return !b.includes('heading "项目空间"') && b.includes('hive_consult_owner') && b.includes('界面业务仓') && s.split('\n').some(l => l.includes('- textbox') && !l.includes('搜索会话名称') && !l.includes('选择工作区')) ? s : null
    }, 35_000)
    const consultPrefix = 'HIVE-SPACE-ID:' + uiSpace.id + ' HIVE-REPO-ID:' + uiBiz.workspaceId + ' HIVE-E2E-CONSULT-BIZ '
    const consulted = await sendPrompt(browser, consultPrefix + '业务仓负责人边界是什么？', '已收到 reply:consult-page-biz', 75_000)
    store = readStore()
    const afterConsult = store.spaces.find(s => s.id === uiSpace.id)
    const ledgerFile = path.join(stateDir, 'consults.json')
    const ledger = fs.existsSync(ledgerFile) ? JSON.parse(fs.readFileSync(ledgerFile, 'utf8')) : {}
    const consultRecord = ledger.consults && ledger.consults['consult-page-biz']
    const replyRecord = ledger.replies && ledger.replies['reply:consult-page-biz']
    check('E12', 'Business owner is available in its own workspace and its reply routes back while coordination stays ownerless',
      Boolean(consultRecord) && consultRecord.repositoryWorkspaceId === uiBiz.workspaceId && consultRecord.ownerId === uiBiz.owner.id && consultRecord.status === 'answered' && replyRecord && replyRecord.routed === true && typeof afterConsult.businessRepos[0].owner.sessionId === 'string' && afterConsult.businessRepos[0].owner.sessionId !== managerId && afterConsult.coordinationRepo.owner === null && afterConsult.coordinationRepo.devBranch === null && afterConsult.managerSessionId === managerId && consulted.body.includes('已收到 reply:consult-page-biz'),
      { consult: consultRecord && { id: consultRecord.consultId, repositoryWorkspaceId: consultRecord.repositoryWorkspaceId, ownerId: consultRecord.ownerId, status: consultRecord.status }, reply: replyRecord && { routed: replyRecord.routed }, ownerSessionId: afterConsult.businessRepos[0].owner.sessionId })
    const ownerId = afterConsult.businessRepos[0].owner.sessionId
    await browser.screenshot(path.join(shotsDir, '05-owner-consult-reply.png'))
    await browser.close()
    browser = null
    const stop1 = await stopHost(host1)
    check('E13', 'Host 1 exits gracefully after binding and owner consult', stop1.code === 0, stop1)

    // Host restart: same persisted store, same manager and business owner sessions continue.
    host2 = await startHost({ label: '2', cwd: uiCoordDir, overlayPath, port: await getFreePort(), hostEnv, rawDir })
    browser = new Browser('hive-empty-' + runId + '-reopen')
    await browser.open(host2.url)
    await dismissPreview(browser)
    await openHivePanel(browser)
    await clickContaining(browser, '空协调界面空间')
    await waitUntil('ui space detail after restart', async () => { const b = await browser.bodyText(); return b.includes('空协调界面空间') && b.includes('与主管聊天') ? b : null }, 30_000)
    await clickButton(browser, '与主管聊天')
    await waitUntil('same manager session reopened', async () => {
      const s = await browser.snapshot()
      const b = await browser.bodyText()
      return !b.includes('heading "项目空间"') && b.includes('主管跟进：列出全部项目空间') && s.split('\n').some(l => l.includes('- textbox') && !l.includes('搜索会话名称') && !l.includes('选择工作区')) ? s : null
    }, 35_000)
    const followed = await sendPrompt(browser, 'HIVE-MR-CREATE-B 重启后主管继续跟进并新建项目空间', 'Upgrade B 单仓空间', 50_000)
    store = readStore()
    const afterRestart = store.spaces.find(s => s.id === uiSpace.id)
    check('E14', 'After restart the same manager follows up in the original session and completes a new project-space action', afterRestart.managerSessionId === managerId && afterRestart.coordinationRepo.owner === null && afterRestart.coordinationRepo.devBranch === null && followed.body.includes('Upgrade B 单仓空间') && Boolean(store.spaces.find(s => s.name === 'Upgrade B 单仓空间')), { managerSessionId: afterRestart.managerSessionId, created: Boolean(store.spaces.find(s => s.name === 'Upgrade B 单仓空间')) })
    await browser.screenshot(path.join(shotsDir, '06-after-restart-manager.png'))

    await openHivePanel(browser)
    await clickContaining(browser, '空协调界面空间')
    await waitUntil('ui space detail after restart', async () => { const b = await browser.bodyText(); return b.includes('咨询负责人') && b.includes('界面业务仓') ? b : null }, 25_000)
    await clickButton(browser, '咨询负责人')
    await waitUntil('business owner native session opens', async () => {
      const s = await browser.snapshot()
      const b = await browser.bodyText()
      return !b.includes('heading "项目空间"') && s.split('\n').some(l => l.includes('- textbox') && !l.includes('搜索会话名称') && !l.includes('选择工作区')) && b.includes('负责人答复[consult-page-biz]') ? s : null
    }, 35_000)
    store = readStore()
    check('E15', 'Business owner remains usable after restart through its persisted native session', store.spaces.find(s => s.id === uiSpace.id).businessRepos[0].owner.sessionId === ownerId && store.spaces.find(s => s.id === uiSpace.id).coordinationRepo.owner === null, { ownerSessionId: ownerId })
    await browser.screenshot(path.join(shotsDir, '07-after-restart-owner.png'))

    const emptyFacts = []
    for (const dir of [uiCoordDir, toolCoordDir, unverifiedCoordDir]) {
      const refs = (await run('git', ['-C', dir, 'for-each-ref', '--format=%(refname)'])).stdout.trim()
      const count = (await run('git', ['-C', dir, 'rev-list', '--all', '--count'])).stdout.trim()
      const status = (await run('git', ['-C', dir, 'status', '--porcelain'])).stdout.trim()
      const worktrees = (await run('git', ['-C', dir, 'worktree', 'list', '--porcelain'])).stdout.split('\n').filter(l => l.startsWith('worktree '))
      emptyFacts.push({ dir, refs, count, status, linkedWorktrees: worktrees.length - 1 })
    }
    const stateNoDev = {}
    for (const name of ['worktrees.json', 'executions.json', 'execution-prs.json']) {
      const p = path.join(stateDir, name)
      const raw = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : ''
      stateNoDev[name] = { exists: fs.existsSync(p), mentionsCoordPath: raw.includes(fs.realpathSync(uiCoordDir)) || raw.includes(fs.realpathSync(toolCoordDir)) }
    }
    check('E16', 'Coordination repos still have zero commits and refs, no linked worktree, and no persisted coordination worktree or execution record',
      emptyFacts.every(f => f.refs === '' && f.count === '0' && f.status === '' && f.linkedWorktrees === 0) && Object.values(stateNoDev).every(v => !v.mentionsCoordPath), { emptyFacts, stateNoDev })
    const bizBranch = (await run('git', ['-C', serviceUiDir, 'branch', '--show-current'])).stdout.trim()
    const ghCalls = fs.existsSync(ghLog) ? fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
    const userCalls = ghCalls.filter(c => c.args.join(' ') === 'api --hostname github.com user --jq .login')
    const issueCalls = ghCalls.filter(c => c.args[0] === 'issue' && c.args[1] === 'view' && c.args[3] === '--repo' && c.args.includes('--json'))
    check('E17', 'Business checkout stays on main and every gh call is a read-only current-user or issue-view route without tokens',
      bizBranch === 'main' && userCalls.length >= 3 && issueCalls.length === 2 && ghCalls.length === userCalls.length + issueCalls.length && ghCalls.every(c => !c.hasGhToken) && issueCalls.some(c => c.args[2] === '101' && c.args[4] === 'github.com/acme-org/hive-coord') && issueCalls.some(c => c.args[2] === '201' && c.args[4] === 'github.com/acme-org/service-alpha'), { bizBranch, userCalls: userCalls.length, issueCalls: issueCalls.map(c => ({ number: c.args[2], repo: c.args[4], login: path.basename(c.ghConfigDir), readOnly: true })) })

    const stop2 = await stopHost(host2)
    check('E18', 'Host 2 exits gracefully after restart follow-up', stop2.code === 0, stop2)
    check('E19', 'Installed Host and daily desktop profile remain byte-identical', JSON.stringify(hostFingerprintBefore) === JSON.stringify(fingerprintHost()), {})
    exitCode = failures.length === 0 ? 0 : 1
    evidence = { schema: 'dsh-ghost-hive.empty-coordination-evidence.v1', task: 'Ghost-Hive#184 M1 #128', runId, cliVersion, result: exitCode === 0 ? 'pass' : 'fail', checks, failures, toolSpace: store.spaces.find(s => s.name === 'Work A 多仓空间'), uiSpace: store.spaces.find(s => s.id === uiSpace.id) }
  } catch (error) {
    exitCode = 1
    evidence = { schema: 'dsh-ghost-hive.empty-coordination-evidence.v1', runId, result: 'error', error: String(error && error.stack ? error.stack : error), checks, failures }
  } finally {
    if (browser) await browser.close()
    if (host1 && !host1.getExit()) await stopHost(host1)
    if (host2 && !host2.getExit()) await stopHost(host2)
    if (mock && mock.exitCode === null) mock.kill('SIGTERM')
    for (const session of ['hive-empty-' + runId, 'hive-empty-' + runId + '-reopen']) {
      for (const ext of ['target', 'lock']) fs.rmSync(path.join(AGENT_BROWSER_SOCKET_DIR, session + '.' + ext), { force: true })
    }
    if (!args.keepTemp) fs.rmSync(temp, { recursive: true, force: true })
    else fs.writeFileSync(path.join(rawDir, 'temp-path.txt'), temp + '\n')
  }
  fs.writeFileSync(path.join(outDir, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
  for (const c of evidence.checks) process.stdout.write((c.pass ? 'PASS ' : 'FAIL ') + c.id + ' ' + c.description + '\n')
  if (evidence.error) process.stderr.write(evidence.error + '\n')
  process.stdout.write('RESULT ' + evidence.result + ' (' + evidence.checks.filter(c => c.pass).length + '/' + evidence.checks.length + ' checks)\n')
  return exitCode
}

process.exitCode = await main()
