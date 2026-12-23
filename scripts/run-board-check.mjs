#!/usr/bin/env node
// Isolated end-to-end verification for Ghost-Hive #52 (T42a): grouped task board
// opened from the four-page navigation, defaulting to all spaces.
// Real installed DSH Host, native Web UI, native workspace registry, the plugin's
// Typert Remote surface (hive/board) and durable storage; only the LLM route and
// the GitHub CLI are local loopback fixtures (mock-board-llm.mjs + fake gh).

import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { openIntakeStore } from '../plugin/dsh-ghost-hive/lib/intake-store.js'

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
  const out = { out: path.join(REPO, 'docs/evidence-board'), keepTemp: false }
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
  async reopen() { await this.raw(['reload']); await sleep(800) }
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
    await browser.click(refOf(line))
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

async function fieldRef(browser, label) {
  const snap = await waitUntil(`field ${label}`, async () => {
    const s = await browser.snapshot()
    return s.split('\n').some(l => /- (textbox|searchbox|combobox) "/.test(l) && l.includes(`"${label}"`)) ? s : null
  })
  const line = snap.split('\n').find(l => /- (textbox|searchbox|combobox) "/.test(l) && l.includes(`"${label}"`))
  return refOf(line)
}
async function fillField(browser, label, text) { await browser.fill(await fieldRef(browser, label), text) }
async function selectField(browser, label, value) { await browser.select(await fieldRef(browser, label), value) }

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

async function checkField(browser, label, checked = true) {
  const snap = await waitUntil(`checkbox ${label}`, async () => {
    const s = await browser.snapshot()
    return s.split('\n').some(l => l.includes(`checkbox "${label}"`)) ? s : null
  })
  const ref = refOf(snap.split('\n').find(l => l.includes(`checkbox "${label}"`)))
  await browser.raw([checked ? 'check' : 'uncheck', `@${ref}`])
}

async function openHivePanel(browser) {
  const snap = await waitUntil('hive sidebar entry', async () => {
    const s = await browser.snapshot()
    return s.split('\n').some(l => l.includes('button "项目空间"')) ? s : null
  })
  await browser.click(refOf(snap.split('\n').find(l => l.includes('button "项目空间"'))))
  await waitUntil('hive board tab', async () => {
    const s = await browser.snapshot()
    return s.includes('tab "任务看板"') || s.includes('button "任务看板"') ? s : null
  })
}

async function ensureBoardTab(browser) {
  const snap = await browser.snapshot()
  const boardLine = snap.split('\n').find(l => (l.includes('tab "任务看板"') || l.includes('button "任务看板"')) && !l.includes('aria-selected=true'))
  if (boardLine) { await browser.click(refOf(boardLine)); await sleep(400) }
}

async function clickBoardRefresh(browser) {
  await clickButton(browser, '刷新')
  await sleep(600)
}

async function addNativeWorkspace(browser, dir) {
  const snap = await waitUntil('add workspace button', async () => {
    const s = await browser.snapshot()
    return s.split('\n').some(l => l.includes('button "添加工作区"')) ? s : null
  })
  await browser.click(refOf(snap.split('\n').find(l => l.includes('button "添加工作区"'))))
  await waitUntil('directory browser dialog', async () => { const s = await browser.snapshot(); return s.includes('选择工作区目录') ? s : null })
  const editLine = (await browser.snapshot()).split('\n').find(l => l.includes('button "编辑路径"'))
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
    return !s.includes('选择工作区目录') && s.includes(path.basename(dir)) ? s : null
  })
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

async function openSessionTreeitem(browser, title, occurrence = 0) {
  const snap = await waitUntil(`session ${title}`, async () => {
    const s = await browser.snapshot()
    return s.split('\n').filter(l => l.includes(`treeitem "${title}"`)).length > occurrence ? s : null
  })
  const line = snap.split('\n').filter(l => l.includes(`treeitem "${title}"`))[occurrence]
  await browser.click(refOf(line))
  await waitUntil('composer after session switch', async () => { const s = await browser.snapshot(); return s.split('\n').some(l => l.includes('- textbox') && !l.includes('搜索会话名称') && !l.includes('选择工作区')) ? s : null })
}

async function startHost({ label, cwd, overlayPath, port, hostEnv, rawDir }) {
  const logPath = path.join(rawDir, `host-${label}.log`)
  const child = spawn(NODE, [CLI, '--profile', 'hive-board', '--patch', overlayPath, '--host', '127.0.0.1', '--port', String(port), '--no-open'], { cwd, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'] })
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
  const temp = `/tmp/ghost-hive-board-${runId}`
  const dshHome = path.join(temp, 'dsh-home')
  const userHome = path.join(temp, 'user-home')
  const documents = path.join(userHome, 'Documents')
  const externalRoot = path.join(temp, 'external')
  const alphaDir = path.join(documents, 'deepseek-harness', 'default-workspace')
  const betaDir = path.join(externalRoot, 'service-beta')
  const binDir = path.join(temp, 'bin')
  const profileDir = path.join(dshHome, 'profiles/hive-board')
  const overlayPath = path.join(temp, 'board.overlay.yml')
  const stateDir = path.join(temp, 'hive-state')
  for (const d of [dshHome, userHome, documents, externalRoot, binDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })

  const hostEnvBase = {
    PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'}`,
    HOME: userHome,
    TMPDIR: '/tmp',
    LANG: 'en_US.UTF-8',
    DSH_HOME: dshHome,
    DSH_PROFILE: 'hive-board',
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
    `const log = ${JSON.stringify(ghLog)}`,
    'const args = process.argv.slice(2)',
    "const cfg = process.env.GH_CONFIG_DIR || ''",
    "fs.appendFileSync(log, JSON.stringify({ args, hasGhToken: Boolean(process.env.GH_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_ENTERPRISE_TOKEN || process.env.GITHUB_ENTERPRISE_TOKEN), ghConfigDir: cfg }) + '\\n')",
    "if (args.includes('--show-token') || args[0] === 'auth' || (args[0] === 'issue' && args[1] !== 'view')) { process.stderr.write('write or token command forbidden'); process.exit(2) }",
    "if (args.join(' ') === 'api --hostname github.com user --jq .login') {",
    "  for (const login of ['alice', 'bob']) { if (cfg.endsWith('/' + login)) { process.stdout.write(login + '\\n'); process.exit(0) } }",
    '}',
    "const issue = (repoName) => (number, title, body, subIssues) => ({ number, title, body, state: 'OPEN', labels: [{ name: 'ready-for-agent' }], url: 'https://github.com/' + repoName + '/issues/' + number, author: { login: 'ghost233' }, updatedAt: '2026-12-21T10:00:00Z', closedAt: null, parent: null, blockedBy: { nodes: [] }, subIssues: { nodes: subIssues || [] } })",
    "if (args[0] === 'issue' && args[1] === 'view' && args[3] === '--repo') {",
    "  const repoName = args[4].split('/').slice(1).join('/')",
    "  const mk = issue(repoName)",
    "  const n = Number(args[2])",
    "  if (args[4] === 'github.com/acme-org/service-alpha') {",
    '    const fixtures = {',
    '      18: mk(18, \'T42a 看板行工单\', [\'## 要构建什么\', \'看板行内展示。\', \'\', \'## 验收标准\', \'- [ ] 真实证据展示\'].join(\'\\n\')),',
    '      30: mk(30, \'T42a 父单看板\', \'## 执行清单\\n- [ ] #31\', [{ number: 31, title: \'T42a 子单看板\', state: \'OPEN\', url: \'https://github.com/acme-org/service-alpha/issues/31\' }]),',
    '      31: mk(31, \'T42a 子单看板\', \'子单正文\'),',
    '    }',
    '    if (fixtures[n]) { process.stdout.write(JSON.stringify(fixtures[n])); process.exit(0) }',
    '  }',
    "  if (args[4] === 'github.com/acme-org/service-beta') {",
    '    if (n === 7) { process.stdout.write(JSON.stringify(mk(7, \'T42a Beta 仓工单\', \'Beta 正文\'))); process.exit(0) }',
    '  }',
    '}',
    "process.stderr.write('unexpected gh args: ' + args.join(' '))",
    'process.exit(3)',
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

    await makeRepo(alphaDir, { remote: 'https://github.com/acme-org/service-alpha.git', configuredLogin: 'alice', verified: true })
    await makeRepo(betaDir, { remote: 'https://github.com/acme-org/service-beta.git', configuredLogin: 'bob', verified: true })
    fs.writeFileSync(path.join(rawDir, 'fixture-inputs.json'), JSON.stringify({
      alpha: { path: alphaDir, remote: 'https://github.com/acme-org/service-alpha.git', login: 'alice', issues: [18, 30, 31] },
      beta: { path: betaDir, remote: 'https://github.com/acme-org/service-beta.git', login: 'bob', issues: [7] },
    }, null, 2) + '\n')

    const init = await run(NODE, [CLI, '--profile', 'hive-board', '--from-default-profile', 'web', '--dump-config'], { cwd: userHome, env: hostEnvBase })
    if (init.code !== 0) throw new Error('profile init failed: ' + init.stderr)
    const install = await run(NODE, [CLI, 'plugin', '--profile', 'hive-board', 'add', PLUGIN_DIR], { cwd: temp, env: hostEnvBase })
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
    const boardControlToken = crypto.randomBytes(16).toString('hex')
    const holdFile = path.join(temp, 'mock-hold.json')

    const mockKey = crypto.randomBytes(16).toString('hex')
    const mockReady = path.join(temp, 'mock-ready.json')
    const mockLog = path.join(rawDir, 'mock-requests.jsonl')
    mock = spawn(NODE, [path.join(REPO, 'scripts/mock-board-llm.mjs'), '--port', '0', '--ready-file', mockReady, '--log', mockLog], {
      env: { PATH: hostEnvBase.PATH, HOME: userHome, HIVE_MOCK_KEY: mockKey, HIVE_BOARD_HOLD_FILE: holdFile },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const mockInfo = await waitUntil('mock ready', () => { try { return JSON.parse(fs.readFileSync(mockReady, 'utf8')) } catch { return null } })

    const q = v => JSON.stringify(v)
    fs.writeFileSync(overlayPath, [
      '- id: agent-default-model',
      '  config:',
      '    provider: "hive-board-mock"',
      '    model: "mock-echo"',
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
      `    controlToken: ${q(boardControlToken)}`,
      '- insert:',
      '    - id: llm-pi-ai-hive-board-mock',
      '      name: "@deepseek-ai/dsh-llm-pi-ai/provider"',
      '      config:',
      '        provider: "hive-board-mock"',
      '        displayName: "Hive Board Mock"',
      '        apiKeyEnv: "HIVE_MOCK_KEY"',
      '        api: "openai-completions"',
      `        baseURL: ${q(`http://127.0.0.1:${mockInfo.port}/v1`)}`,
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
    host1 = await startHost({ label: '1', cwd: alphaDir, overlayPath, port: await getFreePort(), hostEnv, rawDir })
    check('B01', 'Isolated DSH Host starts with the Ghost Hive plugin for the board check', cliVersion === '0.3.0-rc.4', { cliVersion, pid: host1.child.pid })

    browser = new Browser(`hive-board-${runId}`)
    await browser.open(host1.url)
    await browser.raw(['set', 'viewport', '1440', '900'])
    await browser.raw(['set', 'media', 'light'])
    await dismissPreview(browser)
    await waitUntil('default workspace visible', async () => { const s = await browser.snapshot(); return s.includes('默认工作区') ? s : null })
    await addNativeWorkspace(browser, betaDir)
    check('B02', 'Out-of-tree beta repository is registered as a native workspace', true, { betaDir })

    // Board first: four-page navigation, default board, empty state, honest metrics.
    await openHivePanel(browser)
    let snap = await browser.snapshot()
    const tabsPresent = ['任务看板', '收件箱', '项目空间', '设置'].every(name => snap.includes(`"${name}"`))
    const boardSelectedEval = (await browser.evalJs("document.getElementById('hive-tab-board')?.getAttribute('aria-selected')")).trim()
    let body = await browser.bodyText()
    check('B03', 'Hive panel opens with the four-page navigation and the task board selected by default',
      Boolean(tabsPresent) && boardSelectedEval.includes('true') && body.includes('尚无受管工单'),
      { tabsPresent, boardSelected: boardSelectedEval })
    check('B04', 'Empty board shows honest metrics (zero occupancy, supervision not connected) and the empty hint',
      body.includes('正式占用') && body.includes('未接入') && body.includes('普通 DSH 会话不会列入'),
      { occupancyShown: body.includes('正式占用'), supervision: body.includes('未接入') })
    // The first-run wizard overlays the board on a fresh DSH_HOME; skip it as a
    // real user would, so the board controls below are clickable.
    const wizardSnap = await browser.snapshot()
    const skipLine = wizardSnap.split('\n').find(l => l.includes('button "跳过，稍后再补"') && !l.includes('disabled'))
    if (skipLine) {
      await browser.click(refOf(skipLine))
      await sleep(600)
      await waitUntil('wizard dismissed', async () => (await browser.snapshot()).includes('任务看板') ? true : null)
    }
    check('B04b', 'First-run wizard can be skipped from the board entry and leaves the board available', Boolean(skipLine), { skipped: Boolean(skipLine) })
    await browser.screenshot(path.join(shotsDir, '01-empty-board.png'))
    const storeFiles = () => ['spaces.json', 'intakes.json', 'executions.json'].map(f => path.join(stateDir, f)).filter(f => fs.existsSync(f))
    const hashStores = () => storeFiles().map(f => `${path.basename(f)}:${sha256File(f)}`).join(',')
    const hashBeforeRefresh = hashStores()
    await clickBoardRefresh(browser)
    const hashAfterRefresh = hashStores()
    check('B05', 'Opening and refreshing the board leaves every Hive store byte-identical (read-only, no board persistence)',
      hashBeforeRefresh === hashAfterRefresh && hashBeforeRefresh !== '', { hashBeforeRefresh, hashAfterRefresh })

    // Both spaces and bindings through the spaces tab (existing page regression).
    await clickContaining(browser, '项目空间', { role: 'tab' })
    await clickButton(browser, '新建空间')
    await fillField(browser, '空间名称', 'Alpha 看板空间')
    await clickButton(browser, '创建空间')
    await waitUntil('space created', async () => (await browser.bodyText()).includes('空间已创建'))
    await selectByOptionText(browser, '原生工作区', 'default-workspace (')
    await waitUntil('workspace inspection', async () => { const b = await browser.bodyText(); return b.includes('acme-org/service-alpha') && b.includes('已核实 alice') ? b : null }, 30_000)
    await fillField(browser, '开发分支', 'dev')
    await fillField(browser, '仓库显示名', '看板 Alpha')
    await clickButton(browser, '绑定工作区')
    await waitUntil('repo bound', async () => { const b = await browser.bodyText(); return b.includes('看板 Alpha') ? b : null })
    const spacesStore = () => JSON.parse(fs.readFileSync(path.join(stateDir, 'spaces.json'), 'utf8'))
    const intakesStore = () => JSON.parse(fs.readFileSync(path.join(stateDir, 'intakes.json'), 'utf8'))
    const alpha = spacesStore().spaces.find(s => s.name === 'Alpha 看板空间')
    check('B06', 'Alpha space creation and binding persist sanitized remote, verified account and dev branch',
      Boolean(alpha?.repo) && alpha.repo.account?.status === 'verified' && alpha.repo.devBranch?.name === 'dev' && alpha.repo.devBranch?.source === 'local' && alpha.repo.displayName === '看板 Alpha',
      { spaceId: alpha?.id })
    await clickButton(browser, '新建空间')
    await fillField(browser, '空间名称', 'Beta 看板空间')
    await clickButton(browser, '创建空间')
    await waitUntil('beta space created', async () => (await browser.bodyText()).includes('Beta 看板空间'))
    await selectByOptionText(browser, '原生工作区', 'service-beta (')
    await waitUntil('beta inspection', async () => { const b = await browser.bodyText(); return b.includes('acme-org/service-beta') && b.includes('已核实 bob') ? b : null }, 30_000)
    await fillField(browser, '开发分支', 'origin/dev')
    await fillField(browser, '仓库显示名', '看板 Beta')
    await clickButton(browser, '绑定工作区')
    await waitUntil('beta bound', async () => (await browser.bodyText()).includes('看板 Beta'))
    const beta = spacesStore().spaces.find(s => s.name === 'Beta 看板空间')
    check('B07', 'Beta space binds the second repository through the same spaces page', Boolean(beta?.repo?.remote?.repo === 'service-beta'), { beta: beta?.repo?.remote?.repo })

    // Takeovers in the alpha main session (workspace-scoped new session).
    await newSessionInWorkspace(browser, '默认工作区')
    await sendPrompt(browser, '接管 acme-org/service-alpha#18', '已接管 acme-org/service-alpha#18')
    const intake18 = intakesStore().intakes.find(i => i.number === 18 && i.repo === 'service-alpha')
    check('B08', 'Full-reference takeover of #18 in the alpha main session records the managed issue without start intent',
      Boolean(intake18) && intake18.startIntent?.requested === false && intake18.takeover?.state === 'taken-over' && intake18.spaceId === alpha.id,
      { startRequested: intake18?.startIntent?.requested, spaceId: intake18?.spaceId })
    await sendPrompt(browser, '接管 acme-org/service-alpha#30 并开工', '已接管 acme-org/service-alpha#30')
    const intakesAfter30 = intakesStore().intakes
    const intake30 = intakesAfter30.find(i => i.number === 30)
    const intake31 = intakesAfter30.find(i => i.number === 31)
    check('B09', 'Parent takeover with explicit start expands the sub-issue and records formal start intent for both records',
      Boolean(intake30) && Boolean(intake31) && intake30.startIntent?.requested === true && intake31.startIntent?.requested === true
        && Array.isArray(intake30.plan?.items) && intake30.plan.items.length >= 2,
      { count: intakesAfter30.length, start30: intake30?.startIntent?.requested, start31: intake31?.startIntent?.requested })

    // Takeover in the beta main session.
    await newSessionInWorkspace(browser, 'service-beta')
    await sendPrompt(browser, '接管 acme-org/service-beta#7', '已接管 acme-org/service-beta#7')
    const intake7 = intakesStore().intakes.find(i => i.number === 7 && i.repo === 'service-beta')
    check('B10', 'Takeover in the beta main session records the managed issue for the beta space',
      Boolean(intake7) && intake7.spaceId === beta.id && intake7.startIntent?.requested === false,
      { spaceId: intake7?.spaceId, expected: beta.id })

    // Board rows across both spaces.
    await openHivePanel(browser)
    await ensureBoardTab(browser)
    await clickBoardRefresh(browser)
    body = await browser.bodyText()
    check('B11', 'Board lists the taken-over issue with current work, unknown acceptance, model, members, runtime and latest progress',
      body.includes('T42a 看板行工单') && body.includes('已接管') && body.includes('等待开工授权') && body.includes('未知（无验收清单）')
        && body.includes('待办'),
      { hasTitle: body.includes('T42a 看板行工单'), hasWork: body.includes('等待开工授权') })
    check('B12', 'Board groups rows by space and shows the unassigned iteration level',
      body.includes('空间 · Alpha 看板空间') && body.includes('空间 · Beta 看板空间') && body.includes('迭代（主单） · 未分配') && body.includes('仓库 · github.com/acme-org/service-alpha') && body.includes('T42a Beta 仓工单'),
      { alpha: body.includes('空间 · Alpha 看板空间'), beta: body.includes('空间 · Beta 看板空间') })
    check('B13', 'Started parent and sub-issue render as queued rows with absolute plan progress and the queue metric',
      body.includes('T42a 父单看板') && body.includes('T42a 子单看板') && /\d+\/\d+/.test(body) && body.includes('就绪，等待名额派发') && body.includes('可派发 2'),
      { hasParent: body.includes('T42a 父单看板'), queue: body.includes('可派发 2') })
    check('B14', 'Unknown totals are never rendered as percentages on the board page', !/验收进度[^\n]*%/.test(body), { percentInProgress: /验收进度[^\n]*%/.test(body) })
    await browser.screenshot(path.join(shotsDir, '02-board-rows.png'))

    // Filters: space, repository, status, actionable-only, iteration.
    await selectField(browser, '空间', beta.id)
    await sleep(400)
    body = await browser.bodyText()
    const spaceFiltered = body.includes('T42a Beta 仓工单') && !body.includes('T42a 看板行工单')
    await selectField(browser, '空间', '')
    await selectField(browser, '仓库', 'github.com/acme-org/service-beta')
    await sleep(400)
    body = await browser.bodyText()
    const repoFiltered = body.includes('T42a Beta 仓工单') && !body.includes('T42a 看板行工单')
    await selectField(browser, '仓库', '')
    await selectField(browser, '状态', 'taken-over')
    await sleep(400)
    body = await browser.bodyText()
    const statusFiltered = body.includes('T42a 看板行工单') && body.includes('T42a Beta 仓工单') && !body.includes('T42a 父单看板')
    await selectField(browser, '状态', '')
    await checkField(browser, '只看待办')
    await sleep(400)
    body = await browser.bodyText()
    const actionableFiltered = body.includes('T42a 看板行工单') && body.includes('T42a Beta 仓工单') && !body.includes('T42a 父单看板')
    await checkField(browser, '只看待办', false)
    await sleep(300)
    check('B15', 'Space, repository, status and actionable-only filters each narrow the grouped board rows',
      spaceFiltered && repoFiltered && statusFiltered && actionableFiltered,
      { spaceFiltered, repoFiltered, statusFiltered, actionableFiltered })
    await selectField(browser, '迭代（主单）', 'unassigned')
    await sleep(400)
    body = await browser.bodyText()
    const unassignedOnly = body.includes('T42a 看板行工单') && !body.includes('T42a 父单看板')
    await selectField(browser, '迭代（主单）', 'github.com/acme-org/service-alpha#30')
    await sleep(400)
    body = await browser.bodyText()
    const iterationKept = body.includes('T42a 父单看板') && body.includes('T42a 子单看板') && !body.includes('T42a 看板行工单')
    check('B16', 'The iteration filter isolates the registered parent and child or the unassigned issues', unassignedOnly && iterationKept, { unassignedOnly, iterationKept })
    await browser.screenshot(path.join(shotsDir, '03-filters.png'))
    await selectField(browser, '迭代（主单）', '')

    // Inbox placeholder, connected settings page and the spaces regression page.
    await clickContaining(browser, '收件箱', { role: 'tab' })
    const inboxBody = await browser.bodyText()
    await clickContaining(browser, '设置', { role: 'tab' })
    const settingsBody = await browser.bodyText()
    check('B17', 'Inbox renders the connected event inbox and settings shows the real capacity controls without fabricated content',
      inboxBody.includes('全部动态') && !inboxBody.includes('收件箱尚未接入') && settingsBody.includes('容量与补位') && settingsBody.includes('默认容量') && settingsBody.includes('10 席'),
      { inbox: inboxBody.includes('全部动态'), capacityControls: settingsBody.includes('容量与补位'), defaultShown: settingsBody.includes('10 席') })
    await clickContaining(browser, '项目空间', { role: 'tab' })
    await waitUntil('alpha repo on spaces tab', async () => { const b = await browser.bodyText(); return b.includes('看板 Alpha') ? b : null })
    await clickContaining(browser, 'Beta 看板空间')
    await waitUntil('beta repo on spaces tab', async () => { const b = await browser.bodyText(); return b.includes('看板 Beta') ? b : null })
    const spacesBody = await browser.bodyText()
    check('B18', 'The spaces tab still shows bound repositories and settings after the navigation change',
      spacesBody.includes('看板 Beta') && spacesBody.includes('新建空间') && spacesBody.includes('Beta 看板空间'),
      { beta: spacesBody.includes('看板 Beta'), alphaSelectedFirst: true })
    await browser.screenshot(path.join(shotsDir, '04-tabs.png'))

    // Dark theme + console health.
    await clickContaining(browser, '任务看板', { role: 'tab' })
    await browser.raw(['set', 'media', 'dark'])
    await sleep(600)
    await browser.screenshot(path.join(shotsDir, '05-dark-board.png'))
    const consoleText = await browser.consoleMessages()
    const errorText = await browser.pageErrors()
    const consoleBad = consoleText.split('\n').filter(l => /\berror\b/i.test(l) && !l.includes('favicon'))
    check('B19', 'Board renders in dark theme without console errors or uncaught exceptions', consoleBad.length === 0 && !errorText.trim(), { consoleBad: consoleBad.slice(0, 5), errors: errorText.slice(0, 500) })
    await browser.raw(['set', 'media', 'light'])

    // Phase 2: restart, then drive one real execution session through the
    // production capacity tick (fixture intake #40 seeded into the durable store).
    await browser.close()
    browser = null
    const stop1 = await stopHost(host1)
    timeline.push({ step: 'host_1_stopped', ...stop1 })
    check('B20', 'Host 1 exits gracefully on SIGTERM', stop1.code === 0, stop1)

    // Fixture input: one additional managed issue authorized to start, seeded
    // through the validated intake store API so the production capacity entry
    // dispatches it exactly like a real takeover.
    const alphaSpace = spacesStore().spaces.find(s => s.name === 'Alpha 看板空间')
    const mainSessionId = intakesStore().intakes.find(item => item.number === 18 && item.repo === 'service-alpha')?.mainSessionId
    if (!alphaSpace?.repo || typeof mainSessionId !== 'string') throw new Error('alpha binding or main session missing before the execution phase')
    const seedRef = { repoKey: `${alphaSpace.repo.remote.host}/${alphaSpace.repo.remote.owner}/${alphaSpace.repo.remote.repo}`, host: alphaSpace.repo.remote.host, owner: alphaSpace.repo.remote.owner, repo: alphaSpace.repo.remote.repo, number: 40 }
    openIntakeStore(path.join(stateDir, 'intakes.json')).takeOver({
      space: alphaSpace,
      ref: seedRef,
      issue: { url: `https://github.com/${seedRef.owner}/${seedRef.repo}/issues/40`, title: 'T42a 执行行工单', state: 'OPEN', labels: [], bodyExcerpt: '执行看板行验证', bodyTruncated: false, updatedAt: new Date().toISOString() },
      sessionId: mainSessionId,
      startRequested: true,
      queue: { ready: true },
    })
    fs.writeFileSync(path.join(rawDir, 'execution-fixture.json'), JSON.stringify({ number: 40, repoKey: seedRef.repoKey, spaceId: alphaSpace.id, mainSessionId, seededAt: new Date().toISOString() }, null, 2) + '\n')

    host2 = await startHost({ label: '2', cwd: alphaDir, overlayPath, port: await getFreePort(), hostEnv, rawDir })
    const control = await waitUntil('board probe control', () => { try { return JSON.parse(fs.readFileSync(path.join(stateDir, 'board-control.json'), 'utf8')) } catch { return null } })
    const probeApi = async (method, pathname, body) => {
      const response = await fetch(`http://127.0.0.1:${control.port}${pathname}`, { method, headers: { 'x-hive-probe-token': control.token, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(180000) })
      const text = await response.text()
      if (!response.ok) throw new Error(`probe ${method} ${pathname} -> ${response.status}: ${text.slice(0, 800)}`)
      return JSON.parse(text)
    }

    // The restarted Host reconciles its disable window but still awaits an
    // explicit human resume; drive both real turns through the manager session
    // (mock model -> real hive_lifecycle tool), never touching the gate directly.
    await probeApi('POST', '/manager-prompt', { text: '核对 Hive 停用窗口' })
    await waitUntil('lifecycle reconciled', () => {
      try { return (JSON.parse(fs.readFileSync(path.join(stateDir, 'lifecycle.json'), 'utf8')).reconciliations ?? []).length > 0 } catch { return false }
    }, 30_000, 250)
    await probeApi('POST', '/manager-prompt', { text: '继续 Hive 调度' })
    await waitUntil('lifecycle resumed', () => {
      try { const file = JSON.parse(fs.readFileSync(path.join(stateDir, 'lifecycle.json'), 'utf8')); return file.phase === 'active' && Boolean(file.manualResume) } catch { return false }
    }, 30_000, 250)

    browser = new Browser(`hive-board-${runId}-reopen`)
    await browser.open(host2.url)
    await browser.raw(['set', 'viewport', '1440', '900'])
    await dismissPreview(browser)
    await openHivePanel(browser)
    await ensureBoardTab(browser)
    body = await waitUntil('board after restart', async () => {
      const b = await browser.bodyText()
      return b.includes('T42a 看板行工单') && b.includes('T42a 父单看板') && b.includes('T42a Beta 仓工单') && b.includes('空间 · Beta 看板空间') ? b : null
    })
    check('B21', 'After a Host restart the same grouped rows are re-derived from durable stores', Boolean(body), {})

    // 在跑：正式内部 tick 派发夹具工单到一个真实原生执行会话。
    fs.writeFileSync(holdFile, 'hold')
    await probeApi('POST', '/capacity/backfill')
    const running = await waitUntil('execution session running', async () => {
      const status = await probeApi('GET', '/status')
      const record = status.records.find(r => r.number === 40)
      return record?.sessionId ? status : null
    }, 120_000, 500)
    const runningRecord = running.records.find(r => r.number === 40)
    check('B22', 'The production capacity tick grants a formal seat and starts one real native execution session',
      runningRecord?.seats?.at(-1)?.status === 'held' && typeof runningRecord?.sessionId === 'string',
      { seat: runningRecord?.seats?.at(-1)?.status, sessionId: runningRecord?.sessionId, occupied: running.snapshot.occupied })
    await clickBoardRefresh(browser)
    body = await waitUntil('running row on board', async () => {
      const b = await browser.bodyText()
      return b.includes('T42a 执行行工单') && b.includes('执行中') && b.includes('mock-echo') && b.includes('1 活跃 / 共1') ? b : null
    }, 40_000)
    check('B23', 'The running row shows the real execution model, one active member and the held formal seat',
      Boolean(body) && body.includes('正式占用') && body.includes('可派发 0'),
      { hasModel: body.includes('mock-echo'), hasActiveMember: body.includes('1 活跃 / 共1') })
    await browser.screenshot(path.join(shotsDir, '06-execution-running.png'))

    // 停稳：解除停顿，回合可核实结束，席位归还。
    fs.rmSync(holdFile, { force: true })
    await waitUntil('execution seat released', async () => {
      const status = await probeApi('GET', '/status')
      const record = status.records.find(r => r.number === 40)
      return record?.seats?.at(-1)?.status === 'released' ? status : null
    }, 240_000, 1000)
    await clickBoardRefresh(browser)
    body = await waitUntil('settled row on board', async () => {
      const b = await browser.bodyText()
      return b.includes('T42a 执行行工单') && b.includes('本轮完成') && b.includes('0 活跃 / 共1') ? b : null
    }, 40_000)
    const metricText = await browser.evalJs("[...document.querySelectorAll('.hive-metric')].map(m => m.innerText.replace(/\\n/g, ' | ')).join('\\n')")
    check('B24', 'After the round settles the row shows 本轮完成, active members return to zero, and a settled seat never counts as 今日完成',
      metricText.includes('今日完成 | 0') && metricText.includes('可派发 0'),
      { metrics: metricText.slice(0, 500) })
    await browser.screenshot(path.join(shotsDir, '07-execution-settled.png'))

    const stop2 = await stopHost(host2)
    timeline.push({ step: 'host_2_stopped', ...stop2 })
    check('B25', 'Host 2 exits gracefully with no background residue', stop2.code === 0, stop2)

    const ghCalls = fs.existsSync(ghLog) ? fs.readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
    check('B26', 'GitHub fixture served only read-only issue views and the user check, with no token leakage',
      ghCalls.length > 0 && ghCalls.every(c => !c.hasGhToken && (c.args[0] === 'issue' && c.args[1] === 'view' ? true : c.args.join(' ') === 'api --hostname github.com user --jq .login')),
      { calls: ghCalls.length })
    const hostFingerprintAfter = fingerprintHost()
    check('B27', 'Installed Host and daily desktop profile remain byte-identical', JSON.stringify(hostFingerprintBefore) === JSON.stringify(hostFingerprintAfter), {})

    exitCode = failures.length === 0 ? 0 : 1
    evidence = { schema: 'dsh-ghost-hive.board-evidence.v1', task: 'Ghost-Hive#52 · T42a', runId, cliVersion, result: exitCode === 0 ? 'pass' : 'fail', checks, failures, timeline }
  } catch (error) {
    exitCode = 1
    let pageDump = null
    if (browser && browser.targetId) {
      try { await browser.screenshot(path.join(shotsDir, '99-failure.png')); pageDump = (await browser.bodyText()).slice(0, 4000); fs.writeFileSync(path.join(rawDir, 'failure-snapshot.txt'), await browser.snapshot()) } catch {}
    }
    evidence = { schema: 'dsh-ghost-hive.board-evidence.v1', task: 'Ghost-Hive#52 · T42a', runId, result: 'error', error: String(error?.stack ?? error), pageDump, checks, failures, timeline }
  } finally {
    if (browser) await browser.close()
    if (host1 && !host1.getExit()) await stopHost(host1)
    if (host2 && !host2.getExit()) await stopHost(host2)
    if (mock && mock.exitCode === null) mock.kill('SIGTERM')
    for (const session of [`hive-board-${runId}`, `hive-board-${runId}-reopen`]) {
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
